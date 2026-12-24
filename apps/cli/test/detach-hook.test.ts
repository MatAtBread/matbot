import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import { HookRegistry } from '../../../core/src/hooks.js';
import {
  createSession, installPrincipalCarrier, type Session, type Store, type Tool, type ToolRegistry, type ProviderAdapter,
  type ProviderConfig, type CompletionEvent, type Message, type PipelineEvent, type Principal, type MessageContent,
  type MatbotMachine,
} from '@matatbread/matbot-plugin-api';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { detachHooks, plugin as detachPlugin, type DetachLimits } from '@matatbread/matbot-detach-hook';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// matbot-detach-hook detaches a turn at its Nth tool call, or once it has run a set time, with a reason
// saying which; a turn inside both limits is left alone.

const principal: Principal = { id: 'tester', type: 'user' };

function memStore(seed: Session): Store<Session> & { peek(id: string): Session | undefined } {
  const m = new Map<string, Session>([[seed.id, seed]]);
  let v = 0;
  const bump = (doc: Session): Session => ({ ...doc, version: String(++v) });
  return {
    peek: id => m.get(id),
    get: async id => m.get(id) ?? null,
    set: async (id, val) => { m.set(id, bump(val)); },
    cas: async (id, expected, next) => {
      const cur = m.get(id) ?? null;
      if (cur === null || cur.version !== expected) return { ok: false, current: cur };
      const doc = bump(next);
      m.set(id, doc);
      return { ok: true, doc };
    },
    delete: async () => { throw new Error('delete unused'); },
    query: async () => { throw new Error('query unused'); },
  };
}

function registry(...tools: Tool[]): ToolRegistry {
  const map = new Map<string, Tool>(tools.map(t => [t.name, t]));
  return {
    register: t => { map.set(t.name, t); },
    remove: n => { map.delete(n); },
    resolve: n => map.get(n) ?? null,
    list: () => [...map.values()],
    removeByPlugin: () => {},
    watch: async function* () {},
  };
}

const textOf = (m: Pick<Message, 'content'>): string =>
  m.content.filter((c): c is Extract<MessageContent, { type: 'text' }> => c.type === 'text').map(c => c.text).join(' ');

// `calls:N` makes N calls to `quick`, one a round, then answers; `slow` makes one call to `slow`, which waits
// until released. With no `limits`, the plugin itself is set up, over in-memory settings, and its
// `detach_config` tool is what `configure` calls.
function rig(limits?: DetachLimits, onQuick: () => Promise<void> = async () => {}) {
  const session = createSession();
  const store   = memStore(session);
  let release = (): void => {};
  const released = new Promise<void>(r => { release = r; });
  const quick: Tool = {
    name: 'quick', description: 'returns at once', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () { await onQuick(); yield { type: 'result' as const, value: 'ok' }; })(); } },
  };
  const slow: Tool = {
    name: 'slow', description: 'returns when released', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () { await released; yield { type: 'result' as const, value: 'ok' }; })(); } },
  };
  const provider: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      const at    = messages.findLastIndex(m => m.role === 'user');
      const asked = textOf(messages[at]!);
      const made  = messages.slice(at + 1).filter(m => m.role === 'tool').length;
      const want  = asked === 'slow' ? 1 : Number(/^calls:(\d+)/.exec(asked)?.[1] ?? 0);
      return (async function* () {
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 };
        if (made < want) yield { type: 'tool-call', id: `c${made}`, name: asked === 'slow' ? 'slow' : 'quick', input: {} };
        else yield { type: 'text-delta', delta: `${asked} done` };
        yield { type: 'done' };
      })();
    },
  };
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const hooks  = new HookRegistry();
  const runner = createSessionRunner({
    store, hooks,
    resolveProvider: async () => ({ adapter: provider, config }),
    tools: registry(quick, slow),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });
  const stored = new Map<string, unknown>();
  let configTool: Tool | undefined;
  const services = {
    hooks, run: runner,
    settings: () => ({
      get: async (k: string) => stored.get(k), set: async (k: string, v: unknown) => { stored.set(k, v); },
      delete: async (k: string) => { stored.delete(k); },
    }),
    tools: { register: (t: Tool) => { configTool = t; } },
  } as unknown as MatbotMachine;
  const plugin = limits !== undefined ? detachHooks(services, limits) : { stop: () => { void detachPlugin.teardown?.(); } };
  const ready  = limits !== undefined ? Promise.resolve() : detachPlugin.setup!(services);

  const events: PipelineEvent[] = [];
  void (async () => {
    const view = await runner.open({ sessionId: session.id, signal: new AbortController().signal });
    for await (const ev of view.events) events.push(ev);
  })();
  const ask = (text: string) => runner.open({
    sessionId: session.id, signal: new AbortController().signal, content: [{ type: 'text', text }], provider: 'fake', principal,
  });
  const settled = async (): Promise<void> => {
    for (let i = 0; i < 400 && runner.status(session.id).busy; i++) await new Promise(res => setTimeout(res, 5));
    assert.equal(runner.status(session.id).busy, false, 'the session settles');
  };
  const detaches = () => events.filter((ev): ev is Extract<PipelineEvent, { type: 'detach' }> => ev.type === 'detach');
  const configure = async (input: unknown): Promise<{ type: string; value?: unknown; failure?: string }> => {
    await ready;
    let out: { type: string; value?: unknown; failure?: string } | undefined;
    for await (const ev of configTool!.executor.execute(input, {} as never) as AsyncIterable<{ type: string }>) {
      if (ev.type === 'result' || ev.type === 'error') out = ev;
    }
    return out!;
  };
  return { sid: session.id, store, ask, settled, detaches, release, plugin, configure, ready };
}

const limits = (calls: number, ms: number): DetachLimits => ({ maxToolCalls: async () => calls, maxElapsedMs: async () => ms });

test('a turn is detached at its Nth tool call, and its conclusion placed when it settles', { timeout: 10000 }, async () => {
  const r = rig(limits(3, 60_000));
  const { traceId } = await r.ask('calls:5');
  await r.settled();
  assert.deepEqual(r.detaches().map(ev => [ev.state, ev.traceId, ev.reason]), [
    ['pending',  traceId, 'Detached after 3 tool calls by matbot-detach-hook'],
    ['detached', traceId, 'Detached after 3 tool calls by matbot-detach-hook'],
  ]);
  const msgs = r.store.peek(r.sid)!.messages;
  assert.deepEqual(msgs.map(m => m.role), ['user', 'marker', 'assistant']);
  const trail = msgs[1]!.content[0]!;
  assert.ok(trail.type === 'marker' && trail.creator === 'matbot-trail');
  assert.equal((trail.data as { reason?: string }).reason, 'Detached after 3 tool calls by matbot-detach-hook');
  assert.equal(textOf(msgs[2]!), 'calls:5 done');
  r.plugin.stop();
});

test('a turn parked in one long tool call is detached once it has run the time limit, without waiting for the call', { timeout: 10000 }, async () => {
  const r = rig(limits(5, 50));
  const { traceId } = await r.ask('slow');
  for (let i = 0; i < 200 && r.detaches().length < 2; i++) await new Promise(res => setTimeout(res, 5));
  assert.deepEqual(r.detaches().map(ev => [ev.state, ev.traceId]), [['pending', traceId], ['detached', traceId]]);
  assert.match(r.detaches()[0]!.reason ?? '', /^Detached after \d+ s by matbot-detach-hook$/);
  r.release();
  await r.settled();
  assert.equal(textOf(r.store.peek(r.sid)!.messages.at(-1)!), 'slow done');
  r.plugin.stop();
});

test('a turn inside both limits is not detached', { timeout: 10000 }, async () => {
  const r = rig(limits(5, 200));
  await r.ask('calls:2');
  await r.settled();
  // Past the time limit too: the turn's timer went with it.
  await new Promise(res => setTimeout(res, 300));
  assert.deepEqual(r.detaches(), []);
  assert.deepEqual(r.store.peek(r.sid)!.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  r.plugin.stop();
});

test('detach_config reports, sets and clears the limits, and refuses a bad one', { timeout: 10000 }, async () => {
  const r = rig();
  const defaults = { maxToolCalls: 5, maxElapsedSeconds: 30 };
  assert.deepEqual(await r.configure({ action: 'get' }), { type: 'result', value: { current: defaults, defaults } });
  assert.deepEqual(await r.configure({ action: 'set', maxElapsedSeconds: 90 }),
    { type: 'result', value: { current: { maxToolCalls: 5, maxElapsedSeconds: 90 } } });
  for (const bad of [{ maxToolCalls: 0 }, { maxToolCalls: 2.5 }, { maxElapsedSeconds: -1 }, { maxElapsedSeconds: '9' }, {}]) {
    assert.equal((await r.configure({ action: 'set', ...bad })).failure, 'invalid', JSON.stringify(bad));
  }
  assert.deepEqual(await r.configure({ action: 'clear' }), { type: 'result', value: { current: defaults } });
  r.plugin.stop();
});

test('a limit set while a turn runs applies from the next turn', { timeout: 10000 }, async () => {
  let midTurn = async (): Promise<void> => {};
  const r = rig(undefined, () => midTurn());
  await r.ready;
  let once = true;
  midTurn = async () => { if (once) { once = false; await r.configure({ action: 'set', maxToolCalls: 1 }); } };
  await r.ask('calls:3');
  await r.settled();
  assert.deepEqual(r.detaches(), [], 'the running turn keeps the limit it started with');
  const { traceId } = await r.ask('calls:2');
  await r.settled();
  assert.deepEqual(r.detaches().map(ev => [ev.state, ev.traceId, ev.reason]), [
    ['pending',  traceId, 'Detached after 1 tool call by matbot-detach-hook'],
    ['detached', traceId, 'Detached after 1 tool call by matbot-detach-hook'],
  ]);
  r.plugin.stop();
});
