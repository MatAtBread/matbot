import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import { isBuiltin, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import {
  FUNCTION_MEMORY, FUNCTION_TIMEOUT, importableByName,
  type FunctionCall, type FunctionRunSettings, type FunctionRunner, type ImportCaller, type PermissionSnapshot,
} from '@matatbread/matbot-plugin-api';
import { transformBody } from './body-transform.js';
import { BODY_FILE, HEARTBEAT_MS, SHADOWED, wrapperSource } from './globals.js';
import { CannotCross, decode, encode, type Borrower, type LentKind, type Lender } from './membrane.js';
import type { FromWorker, GrantReply, SyncRequest, SyncReply, ToWorker, WorkerData, WrapperRef } from './protocol.js';

// The default, when this plugin's `timeout_ms` setting is absent. Far past any legitimate stretch of
// computation, and short enough that whoever is waiting is told before they conclude it died.
export const FUNCTION_SYNC_LIMIT_MS = 10_000;
// The default heap ceiling of one call's worker, when `memory_mb` is absent.
export const FUNCTION_MEMORY_MB = 1024;

/** This runner's reading of its settings, which only it reads. */
export interface VmRunSettings extends FunctionRunSettings {
  readonly timeoutMs: number;
  readonly memoryMb:  number;
}

/** Where the settings come from, if not the fixed values the runner was built with. Called once per
 *  invocation ({@link FunctionRunner.settings}). */
export type ReadRunnerSettings = () => Promise<{ timeoutMs: number; memoryMb?: number }>;

/** What `import` hands the consumer's loader, for the worker that asked to perform: never a module, which
 *  is loaded where the body runs. */
class Grant {
  readonly target:    string;
  readonly canonical: string;
  readonly wrappers:  readonly WrapperRef[];
  readonly caller:    ImportCaller;
  constructor(target: string, canonical: string, wrappers: readonly WrapperRef[], caller: ImportCaller) {
    this.target = target;
    this.canonical = canonical;
    this.wrappers = wrappers;
    this.caller = caller;
  }
}

/** A node {@link FunctionRunner} with a `close()`, for whoever created it to stop its workers. */
export type WorkerFunctionRunner = FunctionRunner & { close(): void };

/**
 * A {@link FunctionRunner} that runs each top-level call in a `worker_thread` of its own, with every body
 * that call starts — a nested `tool.some_function()` — in the same worker. The main thread, where every
 * session's turns run, never executes a line of a body, so a body that never yields freezes nothing but
 * itself, before its first await or after it.
 *
 * ONE watchdog per worker, and it bounds the worker's event loop rather than any one call: the worker bumps a
 * shared counter from a timer, which stops moving whenever that loop does, and a worker whose counter has not
 * moved for `timeoutMs` is terminated, rejecting every call it was running with {@link FUNCTION_TIMEOUT}. A body
 * that awaits a tool for minutes is idle, not stuck, and is not stopped. `memory_mb` bounds its heap, past
 * which it dies with {@link FUNCTION_MEMORY} instead of taking the process with it.
 *
 * A worker is never reused for another call, so nothing one call leaves behind — a patched built-in, a
 * module's state — is seen by the next. One spare is kept started, so a call does not wait for a worker to
 * boot. A body that leaves timers or sockets running after it returns keeps its worker, and its polling, alive
 * until they end; it is not stopped for having returned. Stopping the call — the person's abort, a steer, or
 * the caller no longer reading — terminates the worker, with everything still running in it.
 *
 * What the body is handed crosses by message (`membrane.ts`): data is copied, and the live things — its tool
 * box, `context.progress`, a signal — are proxies that ask the main thread. So tools, gates, settings and the
 * permission store stay where they were, each request running in the async context of the call that made it:
 * under its principal, and charged to its turn.
 *
 * Inside the worker it narrows what a body can reach, as before. The worker's `process` is the real process,
 * so none of this is new:
 *
 *   - {@link SHADOWED} globals are bound to `undefined` in the wrapper. `process.getBuiltinModule('node:fs')`
 *     reaches every builtin with no import at all, so without this the import gate would be decorative.
 *   - a body's own `import(…)` is rewritten onto the gated loader each call is handed ({@link transformBody}).
 *     The gate is asked on the main thread; the worker loads only what it allowed, and applies whatever
 *     `ImportedModuleWrapper`s mediate it.
 *   - the function constructors and `process.getBuiltinModule` refuse a body, however it reaches them
 *     (`host-only.ts`).
 *
 * Still not a sandbox: a body can rewrite its worker's built-ins and the modules it was granted, and
 * whatever runs there reads what it wrote. It can no longer rewrite the main thread's.
 *
 * `limitMs` of `0` removes the TIME bound and nothing else; `memoryMb` of `0` leaves node's own heap limit.
 */
export function createVmFunctionRunner(
  limitMs = FUNCTION_SYNC_LIMIT_MS,
  options: {
    projectDir?: string;
    /** The wrappers registered for a canonical specifier (the `ImportedModuleWrapper` registry's `list`). */
    wrappers?: (canonicalSpec: string) => readonly WrapperRef[];
    memoryMb?: number;
  } = {},
  read?: ReadRunnerSettings,
): WorkerFunctionRunner {
  const { projectDir, wrappers } = options;
  const fixed: VmRunSettings = { timeoutMs: limitMs, memoryMb: options.memoryMb ?? FUNCTION_MEMORY_MB };
  // `isBuiltin` and not a `builtinModules` lookup, because a subpath counts (`fs/promises`) and the
  // prefix-only builtins do not (`test` is a package; only `node:test` is the builtin).
  const canonical = (spec: string): string => !spec.includes(':') && isBuiltin(spec) ? `node:${spec}` : spec;
  const pool = new Pool();
  return {
    async settings(): Promise<VmRunSettings> {
      if (read === undefined) return fixed;
      const got = await read();
      return { timeoutMs: got.timeoutMs, memoryMb: got.memoryMb ?? fixed.memoryMb };
    },
    // Reached only after the gate has allowed this specifier for this function, so it checks nothing of
    // the gate's. It does refuse a path or a URL, which the gate never passes: a body imports builtins and
    // installed packages by name, and placing or downloading code is a plugin install's job.
    //
    // It loads nothing: the module is loaded in the body's worker, which this tells what to load and how to
    // mediate it.
    async import(spec: string, caller: ImportCaller): Promise<unknown> {
      if (!importableByName(spec)) {
        throw new Error(`Cannot import "${spec}": a function body imports only node builtins and installed packages, by name.`);
      }
      // Resolved from HERE, which reaches the project's own `node_modules` whenever matbot is installed
      // inside it — a flat npm or yarn install — and matbot's own packages either way. Under pnpm this
      // file sits outside the project's tree, so a package the user installed beside their config is not
      // reachable; the alternatives are a CJS resolve rooted at the project, which refuses a package whose
      // `exports` offers only an `import` condition (most of them now), or performing the import from a
      // module written into the project, which is a lot of machinery for a package manager's layout.
      // `import.meta.resolve`'s second argument would settle it and is silently ignored, resolving against
      // the wrong base and reporting nothing.
      //
      // Resolved before importing so that "this specifier names nothing" is told apart from "the module
      // loaded and failed": both are ERR_MODULE_NOT_FOUND from an `import`, and a module whose OWN
      // dependency is missing would otherwise be reported as not installed itself.
      let target: string;
      try { target = import.meta.resolve(spec); }
      catch {
        throw new Error(`Cannot import "${spec}": it is not installed where matbot can see it.${
          projectDir !== undefined ? ` Install it in ${projectDir}.` : ''}`);
      }
      const name = canonical(spec);
      return new Grant(target, name, wrappers?.(name) ?? [], caller);
    },
    canonicalImport: canonical,
    withheldGlobals: SHADOWED,
    compile(source) {
      // Erasure and the import routing are both this runner's: it is handed a TypeScript expression and
      // what it does to get to something runnable is nobody else's business.
      const js = transformBody(source);
      // A syntax error is the caller's to hear now, at compile, not from inside a worker at the first call.
      // Compiled, never run: the worker compiles the same text for itself.
      new vm.Script(wrapperSource(js), { filename: BODY_FILE });
      pool.warm(fixed.memoryMb);
      return (call, ...args) => {
        // The bound this invocation read at its start. A value this runner did not produce — or none —
        // carries neither, and gets what the runner was built with.
        const s = call.settings as Partial<VmRunSettings> | undefined;
        const limit = typeof s?.timeoutMs === 'number' ? s.timeoutMs : limitMs;
        const memoryMb = typeof s?.memoryMb === 'number' ? s.memoryMb : fixed.memoryMb;
        // A body started by a body runs beside it: their tool calls already wait on each other, and a
        // worker each would spend a boot per nested call for nothing.
        const parent = serving.getStore();
        if (parent !== undefined && parent.alive) return parent.run(js, call, args, { nested: true });
        return pool.take(memoryMb).run(js, call, args, { nested: false, limit });
      };
    },
    close: () => pool.close(),
  };
}

// The worker whose request is being served: a body this starts runs there too.
const serving = new AsyncLocalStorage<Host>();

/** One spare worker, started ahead of the call that will take it, and every worker in use. */
class Pool {
  private spare: Host | undefined;
  private readonly live = new Set<Host>();
  private sweeping: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  warm(memoryMb: number): void {
    if (this.closed || (this.spare !== undefined && this.spare.alive && this.spare.memoryMb === memoryMb)) return;
    this.spare?.terminate();
    this.spare = new Host(memoryMb, h => this.live.delete(h));
  }

  take(memoryMb: number): Host {
    if (this.closed) throw new Error('function-runner-node: this runner was closed.');
    let host = this.spare;
    this.spare = undefined;
    if (host === undefined || !host.alive || host.memoryMb !== memoryMb) {
      host?.terminate();
      host = new Host(memoryMb, h => this.live.delete(h));
    }
    this.live.add(host);
    this.warm(memoryMb);
    this.sweeping ??= setInterval(() => { for (const h of this.live) h.watch(); }, HEARTBEAT_MS * 2).unref();
    return host;
  }

  close(): void {
    this.closed = true;
    if (this.sweeping !== undefined) clearInterval(this.sweeping);
    this.spare?.terminate();
    for (const h of [...this.live]) h.terminate();
  }
}

interface Invocation {
  readonly call: FunctionCall;
  // The async context the call was made in: every request of its body is served in it, so a tool call is
  // made as the call's principal and charged to the call's turn.
  readonly snap: <R>(fn: () => R) => R;
  settle?: { resolve(v: unknown): void; reject(e: unknown): void };
}

// plugin-state: a counter; only uniqueness matters.
let nextInv = 0;

/** The main thread's half of one worker. */
class Host {
  readonly memoryMb: number;
  alive = true;
  private readonly worker: Worker;
  private readonly sync: MessagePort;
  private readonly beat: Int32Array;
  private readonly flag: Int32Array;
  private ready = false;
  private assigned = false;
  private limit = 0;
  private lastBeat = 0;
  private lastSeen = 0;
  private readonly invocations = new Map<number, Invocation>();
  private unsettled = 0;
  // What this side lent the worker, and the worker's signals it lent this side.
  private readonly handles = new Map<number, unknown>();
  private readonly ids = new WeakMap<object, number>();
  private nextHandle = 0;
  private readonly mirrored = new Map<number, AbortController>();
  private readonly cleanups: Array<() => void> = [];

  private readonly gone: (h: Host) => void;

  constructor(memoryMb: number, gone: (h: Host) => void) {
    this.memoryMb = memoryMb;
    this.gone = gone;
    const sab = new SharedArrayBuffer(8);
    this.beat = new Int32Array(sab, 0, 1);
    this.flag = new Int32Array(sab, 4, 1);
    const { port1, port2 } = new MessageChannel();
    this.sync = port1;
    const data: WorkerData = { sab, port: port2 };
    this.worker = new Worker(new URL('./worker-boot.js', import.meta.url), {
      workerData: data,
      transferList: [port2],
      // Not the host's: a test runner's or an inspector's flags are about the main thread.
      execArgv: [],
      // The young generation is set as well as the old. Left to V8 to derive, a body allocating fast could
      // outrun the worker's out-of-memory stop and abort the whole process (measured: 7 in 120 runs at 64MB;
      // 0 in 480 with it set).
      ...(memoryMb > 0 ? { resourceLimits: {
        maxOldGenerationSizeMb:   memoryMb,
        maxYoungGenerationSizeMb: Math.min(32, Math.max(4, Math.ceil(memoryMb / 4))),
      } } : {}),
    });
    this.sync.on('message', (m: SyncRequest) => this.answer(m));
    this.worker.on('message', (m: FromWorker) => this.receive(m));
    this.worker.on('error', e => this.die(
      (e as { code?: unknown }).code === 'ERR_WORKER_OUT_OF_MEMORY'
        ? coded(FUNCTION_MEMORY, `Stopped: the function used more than ${memoryMb}MB of memory. Everything it was running is stopped with it.`)
        : e));
    this.worker.on('exit', () => this.die(new Error('function-runner-node: the function\'s worker exited before it finished.')));
    // After the listeners, which ref what they listen on: nothing waiting for a body, nothing keeps the
    // process alive.
    this.sync.unref();
    this.worker.unref();
  }

  run(js: string, call: FunctionCall, args: unknown[], how: { nested: boolean; limit?: number }): Promise<unknown> {
    if (!this.alive) return Promise.reject(new Error('function-runner-node: the function\'s worker had already stopped.'));
    const inv = nextInv++;
    if (!how.nested) {
      this.assigned = true;
      this.limit = how.limit ?? 0;
      this.lastSeen = Date.now();
      this.lastBeat = Atomics.load(this.beat, 0);
    }
    return new Promise((resolve, reject) => {
      const entry: Invocation = { call, snap: AsyncLocalStorage.snapshot(), settle: { resolve, reject } };
      let message: ToWorker;
      try {
        const lend = this.lender('lend');
        message = {
          t: 'run', inv, js, args: args.map(a => encode(a, lend)),
          ...(call.admit !== undefined ? { admit: encode(call.admit, lend) } : {}),
        };
      } catch (e) {
        reject(e);
        return;
      }
      this.invocations.set(inv, entry);
      this.unsettled++;
      this.worker.ref();
      const signal = call.signal;
      if (signal !== undefined) {
        // Only the call that owns the worker stops it: a nested call's caller stopping is its own business,
        // and the worker is still running the call that started it.
        const stop = (): void => {
          if (how.nested) { this.settle(inv, false, new Error('Cancelled.')); return; }
          this.die(new Error('Cancelled: the function call was stopped, and everything it was running with it.'));
        };
        if (signal.aborted) { stop(); return; }
        signal.addEventListener('abort', stop, { once: true });
        this.cleanups.push(() => signal.removeEventListener('abort', stop));
      }
      this.post(message);
    });
  }

  /** Called by the pool's sweep: stop a worker whose event loop has not turned for longer than its bound. */
  watch(): void {
    if (!this.alive || !this.ready || !this.assigned || this.limit <= 0) return;
    const b = Atomics.load(this.beat, 0);
    const now = Date.now();
    if (b !== this.lastBeat) { this.lastBeat = b; this.lastSeen = now; return; }
    if (now - this.lastSeen <= this.limit + 2 * HEARTBEAT_MS) return;
    const running = this.unsettled > 0;
    if (!running) console.warn(`[function-runner-node] stopped a function that had returned but was still computing: its worker went ${this.limit / 1000}s without getting back to its event loop.`);
    this.die(coded(FUNCTION_TIMEOUT,
      `Stopped after ${this.limit / 1000}s in which the function did not get back to its event loop — most likely a loop that never ends. `
      + 'Everything it was running, including any function it called, is stopped with it.'));
  }

  terminate(): void {
    this.die(new Error('function-runner-node: the runner was closed.'));
  }

  private die(error: unknown): void {
    if (!this.alive) return;
    this.alive = false;
    void this.worker.terminate();
    this.sync.close();
    for (const c of this.cleanups) c();
    this.cleanups.length = 0;
    for (const inv of [...this.invocations.keys()]) this.settle(inv, false, error);
    this.handles.clear();
    this.gone(this);
  }

  private settle(inv: number, ok: boolean, value: unknown): void {
    const entry = this.invocations.get(inv);
    const s = entry?.settle;
    if (entry === undefined || s === undefined) return;
    // The entry stays: a body that has returned may still import, or reach its context, from a timer.
    delete entry.settle;
    if (--this.unsettled === 0 && this.alive) this.worker.unref();
    if (ok) s.resolve(value); else s.reject(value);
  }

  private post(m: ToWorker): void {
    if (this.alive) this.worker.postMessage(m);
  }

  // ── what crosses ──────────────────────────────────────────────────────────────────────────────────────

  private lender(functions: Lender['functions']): Lender {
    return {
      functions,
      lend: (value: object, kind: LentKind): number => {
        let id = this.ids.get(value);
        if (id !== undefined) return id;
        id = this.nextHandle++;
        this.ids.set(value, id);
        this.handles.set(id, value);
        if (kind === 'signal') {
          const signal = value as AbortSignal;
          const sig = id;
          const onAbort = (): void => this.post({ t: 'abort', sig, reason: encode(signal.reason, this.lender('drop')) });
          signal.addEventListener('abort', onAbort, { once: true });
          this.cleanups.push(() => signal.removeEventListener('abort', onAbort));
        }
        return id;
      },
    };
  }

  private readonly borrower: Borrower = {
    borrow: () => { throw new CannotCross('a function body cannot hand over a function.'); },
    signal: (id, aborted, reason) => {
      let c = this.mirrored.get(id);
      if (c === undefined) { c = new AbortController(); this.mirrored.set(id, c); }
      if (aborted && !c.signal.aborted) c.abort(reason);
      return c.signal;
    },
  };

  private handle<T>(id: number): T {
    if (!this.handles.has(id)) throw new Error('function-runner-node: the worker named something it was never handed.');
    return this.handles.get(id) as T;
  }

  // ── requests ──────────────────────────────────────────────────────────────────────────────────────────

  private receive(m: FromWorker): void {
    // Any message is a sign of life.
    this.lastSeen = Date.now();
    switch (m.t) {
      case 'ready': this.ready = true; return;
      case 'done': {
        this.settle(m.inv, m.ok, decode(m.ok ? m.value : m.error, this.borrower));
        return;
      }
      case 'abort': {
        const c = this.mirrored.get(m.sig) ?? new AbortController();
        this.mirrored.set(m.sig, c);
        if (!c.signal.aborted) c.abort(decode(m.reason, this.borrower));
        return;
      }
      case 'call': case 'tool': case 'boxed': case 'import': case 'snapshot': {
        const entry = this.invocations.get(m.inv);
        const req = m.req;
        const reply = (ok: boolean, v: unknown): void => {
          let encoded: unknown;
          try { encoded = encode(v, this.lender(m.t === 'import' ? 'lend' : 'drop')); }
          catch (e) { ok = false; encoded = encode(e, this.lender('drop')); }
          this.post(ok ? { t: 'reply', req, ok: true, value: encoded } : { t: 'reply', req, ok: false, error: encoded });
        };
        if (entry === undefined) { reply(false, new Error('function-runner-node: a request from an unknown call.')); return; }
        let work: Promise<unknown>;
        try {
          work = entry.snap(() => serving.run(this, () => this.serve(m, entry)));
        } catch (e) {
          work = Promise.reject(e);
        }
        work.then(v => reply(true, v), e => reply(false, e));
        return;
      }
      default: return;
    }
  }

  private async serve(m: Extract<FromWorker, { req: number }>, entry: Invocation): Promise<unknown> {
    switch (m.t) {
      case 'call':
        return await this.handle<(...a: unknown[]) => unknown>(m.fn)(...m.args.map(a => decode(a, this.borrower)));
      case 'tool': {
        const tools = this.handle<Record<string, (p: unknown) => Promise<unknown>>>(m.target);
        return await tools[m.name]!(decode(m.params, this.borrower));
      }
      case 'boxed': {
        const box = this.handle<(o?: unknown) => Record<string, (p: unknown) => Promise<unknown>>>(m.box);
        return await box(decode(m.opts, this.borrower))[m.name]!(decode(m.params, this.borrower));
      }
      case 'import': {
        const got = await entry.call.importModule(m.spec, decode(m.options, this.borrower) as ImportCallOptions | undefined);
        if (!(got instanceof Grant)) throw new Error(`function-runner-node: the loader for "${m.spec}" did not come from this runner.`);
        const caller = got.caller;
        const out: GrantReply = {
          target: got.target, canonical: got.canonical, wrappers: got.wrappers,
          // Lent by identity, so every import one invocation makes names the same caller.
          caller: { id: this.lender('lend').lend(caller, 'fn'), fn: caller.fn, who: caller.who, gate: (req: Parameters<ImportCaller['gate']>[0]) => caller.gate(req) },
        };
        return out;
      }
      case 'snapshot': {
        const snapshot = await this.handle<ImportCaller>(m.caller).snapshot();
        return this.lender('lend').lend(snapshot, 'fn');
      }
      default: return undefined;
    }
  }

  // A blocking request: the worker waits on the flag until this has posted the answer. Answered here, on
  // this thread's loop, which a worker never blocks.
  private answer(m: SyncRequest): void {
    this.lastSeen = Date.now();
    let reply: SyncReply;
    try {
      switch (m.t) {
        case 'source': reply = { value: stripped(m.url) }; break;
        case 'snap': {
          const snapshot = this.handle<PermissionSnapshot>(m.snap);
          const entry = this.invocations.get(m.inv);
          reply = { value: entry !== undefined ? entry.snap(() => snapshot(m.req)) : snapshot(m.req) };
          break;
        }
        default: reply = { error: 'function-runner-node: an unknown blocking request.' };
      }
    } catch (e) {
      reply = { error: e instanceof Error ? e.message : String(e) };
    }
    this.sync.postMessage(reply);
    Atomics.store(this.flag, 0, 1);
    Atomics.notify(this.flag, 0);
  }
}

function coded(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

// TypeScript a worker loads, stripped here once rather than in every worker: matbot's packages are published
// as source. Keyed by what the file is now, so an edited plugin reloads stripped afresh.
// plugin-state: a cache, checked against the file's size and time.
const strippedCache = new Map<string, { key: string; js: string }>();
function stripped(url: string): string {
  const path = fileURLToPath(url.replace(/[?#].*$/, ''));
  const st = statSync(path);
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = strippedCache.get(path);
  if (hit !== undefined && hit.key === key) return hit.js;
  const js = stripTypeScriptTypes(readFileSync(path, 'utf8'), { mode: 'strip', sourceUrl: url });
  strippedCache.set(path, { key, js });
  return js;
}
