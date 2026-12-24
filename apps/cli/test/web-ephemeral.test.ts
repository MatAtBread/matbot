import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import {
  createSession, installPrincipalCarrier, createNotifier, type Session, type Store, type Tool, type ToolRegistry,
  type ProviderAdapter, type ProviderConfig, type CompletionEvent, type EphemeralRun, type Vault,
  type PermissionContext, type PermissionDecision,
} from '@matatbread/matbot-plugin-api';
import { MemoryStore } from '@matatbread/matbot-plugin-api/storage-base';
import { createWebServer } from '../../../plugins/frontend/web/src/server.js';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// POST /ephemeral (#135): one turn on a session made for it and gone when it ends, streamed back on the request
// that started it. Its questions come down that stream and are answered as any session's are.

const contexts: PermissionContext[] = [];
const gated: Tool = {
  name: 'gated',
  description: 'asks',
  inputSchema: { type: 'object', properties: {} },
  executor: { async *execute(_input, ctx) {
    const d: PermissionDecision = await ctx.gate({ gate: 'gated.act', subject: { thing: 's' }, label: 'Do it?', fallback: false, lifetimes: [] } as never);
    yield { type: 'result', value: d.allowed ? 'did it' : 'did not' };
  } },
};

function boot() {
  const docs = new Map<string, Session>();
  const store = {
    get: async (id: string) => docs.get(id) ?? null,
    set: async (id: string, v: Session) => { docs.set(id, v); },
  } as unknown as Store<Session>;
  const registry = {
    register: () => {}, unregister: () => {},
    resolve: (n: string) => n === gated.name ? gated : null,
    list: () => [gated], has: (n: string) => n === gated.name,
  } as unknown as ToolRegistry;
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      const last = messages.filter(m => m.role !== 'marker').at(-1);
      const result = last?.content.find(c => c.type === 'tool-result');
      return (async function* () {
        if (result === undefined) yield { type: 'tool-call', id: 'c1', name: 'gated', input: {} };
        else yield { type: 'text-delta', delta: String((result as { result: unknown }).result) };
        yield { type: 'done' };
      })();
    },
  };
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const deps = {
    resolveProvider: async () => ({ adapter, config }), tools: registry,
    permissionGate: () => ({
      decide: async (req: never, ask: ((f: unknown) => Promise<string>) | undefined, context: PermissionContext) => {
        contexts.push(context);
        if (ask === undefined) return { allowed: false, source: 'fallback' };
        const a = await ask({ name: 'gate', label: (req as { label: string }).label, type: 'confirm' });
        return { allowed: a === 'yes', source: 'user' };
      },
      snapshot: async () => () => ({ allowed: false, source: 'fallback' }),
    }) as never,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
  };
  const notifier = createNotifier();
  const run = createSessionRunner({ ...deps, store, notifier: () => notifier });
  const sessions: string[] = [];
  const ephemeral = (): EphemeralRun => {
    const own = new MemoryStore<Session>();
    const wrapped = Object.assign(Object.create(own) as Store<Session>, {
      set: async (id: string, v: Session) => { if (!sessions.includes(id)) sessions.push(id); return own.set(id, v); },
    });
    return { sessions: wrapped, run: createSessionRunner({ ...deps, store: wrapped, transient: true }) };
  };
  const web = createWebServer({
    store, run, notifier, tools: registry, heartbeatMs: 60, ephemeral,
    vault: { resolve: async (v: string) => v } as unknown as Vault,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
  });
  return { web, docs, sessions };
}

async function serve() {
  const b = boot();
  await new Promise<void>(r => b.web.server.listen(0, '127.0.0.1', () => r()));
  const { port } = b.web.server.address() as { port: number };
  return { ...b, base: `http://127.0.0.1:${port}` };
}

async function* frames(res: Response): AsyncIterable<{ type: string; [k: string]: unknown }> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, i); buf = buf.slice(i + 2);
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (data !== undefined) yield JSON.parse(data);
    }
  }
}

const post = (base: string, path: string, body: unknown): Promise<Response> =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('an ephemeral turn asks down its own stream, is answered as a session is, and leaves nothing behind', { timeout: 20000 }, async () => {
  contexts.length = 0;
  const { web, base, docs, sessions } = await serve();
  try {
    const before = docs.size;
    const res = await post(base, '/ephemeral', { content: 'clear it', provider: 'fake' });
    assert.equal(res.status, 200);
    const seen: { type: string; [k: string]: unknown }[] = [];
    let sessionId: string | undefined;
    for await (const ev of frames(res)) {
      seen.push(ev);
      if (ev.type === 'ephemeral') sessionId = ev['sessionId'] as string;
      if (ev.type === 'prompt') {
        const answered = await post(base, `/sessions/${sessionId}/prompt`, { promptId: ev['promptId'], answer: 'yes' });
        assert.equal(answered.status, 200);
      }
      if (ev.type === 'done' || ev.type === 'error' || ev.type === 'aborted') break;
    }
    assert.equal(seen[0]?.type, 'ephemeral', 'the session is named first');
    assert.ok(seen.some(e => e.type === 'prompt'), 'the question came down the stream');
    const marker = seen.find(e => e.type === 'marker');
    assert.deepEqual((marker?.['content'] as { data: unknown }[])[0]?.data, { question: 'Do it?', outcome: 'answered', answer: 'Yes' });
    assert.equal(seen.at(-1)?.type, 'done');
    assert.deepEqual(sessions, [sessionId], 'held in the run\'s own store');
    assert.equal(docs.size, before, 'nothing written to the machine\'s');
    assert.equal(contexts[0]?.transient, true, 'the gate is told the session will not come back');
  } finally { await web.close(); }
});

test('cancelling an ephemeral turn\'s question stops the turn', { timeout: 20000 }, async () => {
  const { web, base } = await serve();
  try {
    const res = await post(base, '/ephemeral', { content: 'clear it', provider: 'fake' });
    let sessionId: string | undefined;
    const seen: string[] = [];
    for await (const ev of frames(res)) {
      seen.push(ev.type);
      if (ev.type === 'ephemeral') sessionId = ev['sessionId'] as string;
      if (ev.type === 'prompt') await post(base, `/sessions/${sessionId}/prompt`, { promptId: ev['promptId'], cancel: true });
    }
    assert.ok(!seen.includes('done'), `stopped, not finished: ${seen.join(', ')}`);
  } finally { await web.close(); }
});

test('POST /ephemeral refuses a request it cannot run', { timeout: 20000 }, async () => {
  const { web, base } = await serve();
  try {
    assert.equal((await post(base, '/ephemeral', { content: '', provider: 'fake' })).status, 400);
    assert.equal((await post(base, '/ephemeral', { content: 'x' })).status, 400);
  } finally { await web.close(); }
});

test('an installation with no ephemeral runs says so', { timeout: 20000 }, async () => {
  const session = createSession();
  const store = { get: async () => session, set: async () => {} } as unknown as Store<Session>;
  const web = createWebServer({
    store, run: createSessionRunner({ store, resolveProvider: async () => null, loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false }),
    notifier: createNotifier(), vault: {} as Vault,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
  });
  await new Promise<void>(r => web.server.listen(0, '127.0.0.1', () => r()));
  try {
    const { port } = web.server.address() as { port: number };
    assert.equal((await post(`http://127.0.0.1:${port}`, '/ephemeral', { content: 'x', provider: 'fake' })).status, 501);
  } finally { await web.close(); }
});
