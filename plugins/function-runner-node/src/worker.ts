import { parentPort, workerData } from 'node:worker_threads';
import vm from 'node:vm';
import { originGatedFetch, originGatedWebSocket, TOOL_PROXY, type ImportCaller, type PermissionRequest, type PermissionSnapshot } from '@matatbread/matbot-plugin-api';
import { BODY_FILE, hideFromBody, hostCall, inBody } from './host-only.js';
import { HEARTBEAT_MS, wrapperSource } from './globals.js';
import { CannotCross, decode, encode, type Borrower, type Lender } from './membrane.js';
import type { FromWorker, GrantReply, ToWorker, WorkerData } from './protocol.js';
import type { ModuleWrap, ModuleWrapContext } from './module-wrapper.js';
// @ts-expect-error -- plain JavaScript, with no declarations of its own
import { syncRequest } from './sync-channel.js';

// The worker half of the runner: one per top-level tool_function call, running that call's body and every
// body it starts. Nothing here decides anything: gates, tools and settings are the main thread's, reached
// over messages. What lives here is what must run where the body does — its compiled code, the modules it
// was granted and whatever mediates them, and its network connections, which die with it.

const port = parentPort!;
const { sab } = workerData as WorkerData;
const beat = new Int32Array(sab, 0, 1);
// The main thread's watchdog reads this; it stops moving whenever this thread's event loop does — a loop
// that never ends, before or after an await, or a microtask queue that never drains.
setInterval(() => { Atomics.add(beat, 0, 1); }, HEARTBEAT_MS).unref();

const send = (m: FromWorker): void => port.postMessage(m);

// Kept alive while it has work: a body running, or a request of one waiting for its answer. Before its first
// run it is the spare, and stays. After that it lives as long as a body's own timers and sockets do, which is
// how a function that polls goes on polling after it has returned, and then exits by itself.
// plugin-state: a worker thread's own, and gone with it.
let assigned = false;
// plugin-state: as above.
let running = 0;
// plugin-state: as above.
const pending = new Map<number, { inv: number; resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
const refresh = (): void => {
  if (!assigned || running > 0 || pending.size > 0) port.ref();
  else port.unref();
};

// Signals: this thread's own lent to the main thread, and the main thread's mirrored here.
// plugin-state: a worker thread's own, and gone with it.
let nextId = 0;
// plugin-state: as above.
const lentSignals = new WeakMap<AbortSignal, number>();
// plugin-state: as above.
const mirrored = new Map<number, AbortController>();

const lender = (functions: Lender['functions']): Lender => ({
  functions,
  lend(value, kind) {
    if (kind !== 'signal') throw new CannotCross('only data, and signals, can be passed out of a function body.');
    const signal = value as AbortSignal;
    let id = lentSignals.get(signal);
    if (id === undefined) {
      id = nextId++;
      lentSignals.set(signal, id);
      const sig = id;
      signal.addEventListener('abort', () => send({ t: 'abort', sig, reason: encode(signal.reason, lender('drop')) }), { once: true });
    }
    return id;
  },
});
const OUT = lender('refuse');
const RESULT = lender('drop');

const request = (inv: number, build: (req: number) => FromWorker): Promise<unknown> => {
  const req = nextId++;
  const made = new Promise((resolve, reject) => { pending.set(req, { inv, resolve, reject }); });
  // Marked handled: a body's `void tool.x()` must not become an unhandled rejection.
  made.catch(() => { /* handled where awaited */ });
  try { send(build(req)); }
  catch (e) { pending.delete(req); return Promise.reject(e); }
  refresh();
  return made;
};

function borrowerFor(inv: number): Borrower {
  return {
    borrow(id, kind) {
      switch (kind) {
        case 'tools': return toolProxy((name, params) => request(inv, req => ({ t: 'tool', inv, req, target: id, name, params })));
        case 'box': {
          const box = (opts?: unknown): unknown => {
            const sent = encode(opts, OUT);
            return toolProxy((name, params) => request(inv, req => ({ t: 'boxed', inv, req, box: id, opts: sent, name, params })));
          };
          Object.defineProperty(box, TOOL_PROXY, { value: 'box' });
          return box;
        }
        default:
          return (...args: unknown[]): Promise<unknown> => {
            let sent: unknown[];
            try { sent = args.map(a => encode(a, OUT)); } catch (e) { return Promise.reject(e); }
            return request(inv, req => ({ t: 'call', inv, req, fn: id, args: sent }));
          };
      }
    },
    signal(id, aborted, reason) {
      let c = mirrored.get(id);
      if (c === undefined) { c = new AbortController(); mirrored.set(id, c); }
      if (aborted && !c.signal.aborted) c.abort(reason);
      return c.signal;
    },
  };
}

function toolProxy(call: (name: string, params: unknown) => Promise<unknown>): object {
  return new Proxy({}, {
    get(_t, prop) {
      if (prop === TOOL_PROXY) return 'proxy';
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return (params?: unknown): Promise<unknown> => {
        let sent: unknown;
        try { sent = encode(params ?? {}, OUT); } catch (e) { return Promise.reject(e); }
        return call(prop, sent);
      };
    },
  });
}

// ── imports ────────────────────────────────────────────────────────────────────────────────────────────

// plugin-state: a worker thread's own, and gone with it.
const callers = new Map<number, ImportCaller>();

function callerFor(inv: number, c: GrantReply['caller']): ImportCaller {
  let got = callers.get(c.id);
  if (got !== undefined) return got;
  const gate = decode(c.gate, borrowerFor(inv)) as ImportCaller['gate'];
  got = {
    fn: c.fn,
    who: c.who,
    gate,
    // The snapshot is held on the main thread; a synchronous fs call queries it by blocking, which is the
    // one way a synchronous API here can have an answer.
    snapshot: async (): Promise<PermissionSnapshot> => {
      const snap = await request(inv, req => ({ t: 'snapshot', inv, req, caller: c.id })) as number;
      return ((req: PermissionRequest) => syncRequest({ t: 'snap', inv, snap, req })) as PermissionSnapshot;
    },
  };
  callers.set(c.id, got);
  return got;
}

async function importFor(inv: number, spec: unknown, options: unknown): Promise<unknown> {
  // The gate, and where the module resolves from, are the main thread's; it answers with what to load.
  const sentOptions = encode(options, OUT);
  const grant = await request(inv, req => ({ t: 'import', inv, req, spec: String(spec), options: sentOptions })) as GrantReply;
  // As host code: a module's own top-level may compile code, and it is not the body's.
  let mod: unknown = await hostCall(() => import(grant.target, options as ImportCallOptions | undefined));
  if (grant.wrappers.length === 0) return mod;
  const ctx: ModuleWrapContext = { specifier: grant.canonical, caller: callerFor(inv, grant.caller), hideFromBody };
  for (const w of grant.wrappers) {
    const wrap = (await hostCall(() => import(w.module)) as Record<string, unknown>)[w.export];
    if (typeof wrap !== 'function') throw new Error(`function-runner-node: ${w.module} has no function "${w.export}" to wrap ${grant.canonical} with.`);
    mod = await hostCall(() => (wrap as ModuleWrap)(mod, ctx));
  }
  return mod;
}

// ── running a body ─────────────────────────────────────────────────────────────────────────────────────

type Bound = (route: unknown, f: typeof fetch, ws: typeof WebSocket) => (...args: unknown[]) => Promise<unknown>;
// plugin-state: a worker thread's own, and gone with it.
const compiled = new Map<string, () => Bound>();

function run(m: Extract<ToWorker, { t: 'run' }>): void {
  assigned = true;
  running++;
  refresh();
  const borrower = borrowerFor(m.inv);
  const settle = (ok: boolean, v: unknown): void => {
    running--;
    try {
      send(ok ? { t: 'done', inv: m.inv, ok: true, value: encode(v, RESULT) }
              : { t: 'done', inv: m.inv, ok: false, error: encode(v, RESULT) });
    } catch (e) {
      send({ t: 'done', inv: m.inv, ok: false, error: encode(e, RESULT) });
    }
    refresh();
  };
  let started: Promise<unknown>;
  try {
    let outer = compiled.get(m.js);
    if (outer === undefined) {
      outer = vm.runInThisContext(wrapperSource(m.js), { filename: BODY_FILE }) as () => Bound;
      compiled.set(m.js, outer);
    }
    const args = m.args.map(a => decode(a, borrower));
    const admit = m.admit === undefined ? undefined : decode(m.admit, borrower) as (href: string) => Promise<void>;
    const net = admit === undefined
      ? { fetch, WebSocket }
      : { fetch: ((input, init) => originGatedFetch(url => admit(url.href), input, init)) as typeof fetch,
          WebSocket: originGatedWebSocket(url => admit(url.href)) };
    const fn = outer()((spec: unknown, options: unknown) => importFor(m.inv, spec, options), net.fetch, net.WebSocket);
    started = inBody(() => fn(...args));
  } catch (e) {
    settle(false, e);
    return;
  }
  started.then(v => settle(true, v), e => settle(false, e));
}

port.on('message', (m: ToWorker) => {
  switch (m.t) {
    case 'run': run(m); return;
    case 'reply': {
      const p = pending.get(m.req);
      if (p === undefined) return;
      pending.delete(m.req);
      if (m.ok) p.resolve(decode(m.value, borrowerFor(p.inv)));
      else p.reject(decode(m.error, borrowerFor(p.inv)));
      refresh();
      return;
    }
    case 'abort': {
      const c = mirrored.get(m.sig) ?? new AbortController();
      mirrored.set(m.sig, c);
      if (!c.signal.aborted) c.abort(decode(m.reason, borrowerFor(-1)));
      return;
    }
    default: return;
  }
});
refresh();
send({ t: 'ready' });
