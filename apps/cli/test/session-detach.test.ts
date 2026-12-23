import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import { HookRegistry } from '../../../core/src/hooks.js';
import {
  createSession, installPrincipalCarrier, type Session, type Store, type Tool, type ToolRegistry, type ProviderAdapter,
  type ProviderConfig, type CompletionEvent, type Message, type PipelineEvent, type Principal, type MessageContent,
  type PromptFn, type SessionRunner, type ToolContext, type SessionAppender,
} from '@matatbread/matbot-plugin-api';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { makeSessionTools } from '@matatbread/matbot-sessions';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// `SessionRunner.detach`: the running turn stops at its next round boundary, writes nothing back, and goes on
// as a parallel turn on a copy holding its work so far, under the same traceId; its work is placed into the
// session, as `resultDetail` says, when it settles.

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

function gate(): { open: () => void; wait: Promise<void> } {
  let open = (): void => {};
  const wait = new Promise<void>(r => { open = r; });
  return { open, wait };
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
const userText = (msgs: Message[]): string => textOf(msgs.findLast(m => m.role === 'user') ?? { content: [] });
const submit = (text: string) => [{ type: 'text' as const, text }];

interface Rig {
  sid:     string;
  store:   ReturnType<typeof memStore>;
  runner:  SessionRunner;
  events:  PipelineEvent[];
  // Each provider call's messages, by the request it answers.
  seen:    Map<string, Message[][]>;
  // The `work` turn's tool call has started, and is held until `release`.
  started: ReturnType<typeof gate>;
  release: ReturnType<typeof gate>;
  // Hold `work`'s answer after its tool call, `second`'s answer, and a parallel `Q`'s.
  workAnswer:   ReturnType<typeof gate>;
  secondAnswer: ReturnType<typeof gate>;
  qAnswer:      ReturnType<typeof gate>;
  hooks:   HookRegistry;
  until:   (pred: (ev: PipelineEvent) => boolean) => Promise<PipelineEvent>;
}

// `work…` calls a tool once (`slow`, or whichever its text names after a colon), then answers; `second`
// answers at once; `Q…` is a parallel submission. Every call books one unit of spend.
function rig(extraTools: Tool[] = []): Rig {
  const session = createSession();
  const store   = memStore(session);
  const seen    = new Map<string, Message[][]>();
  const started = gate(), release = gate(), workAnswer = gate(), secondAnswer = gate(), qAnswer = gate();
  const slow: Tool = {
    name: 'slow', description: 'blocks until released', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () {
      started.open();
      yield { type: 'marker' as const, creator: 'test-record', data: { kept: true } };
      await release.wait;
      yield { type: 'result' as const, value: { found: 'the answer' } };
    })(); } },
  };
  const provider: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages, _config, _tools, signal): AsyncIterable<CompletionEvent> {
      // A held answer gives up when the turn is stopped, as a real provider's stream does.
      const held = (g: Promise<void>): Promise<void> => Promise.race([g, new Promise<void>((_, reject) => {
        if (signal.aborted) reject(new Error('aborted'));
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })]);
      const asked = userText(messages);
      seen.set(asked, [...(seen.get(asked) ?? []), messages]);
      return (async function* () {
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 };
        if (asked.startsWith('work')) {
          // Markers reach an adapter, which is what elides them.
          if (messages.findLast(m => m.role !== 'marker')?.role === 'tool') {
            await held(workAnswer.wait);
            yield { type: 'text-delta', delta: 'work done' };
          } else {
            yield { type: 'tool-call', id: 'c1', name: /^work:(\w+)/.exec(asked)?.[1] ?? 'slow', input: {} };
          }
        } else if (asked.startsWith('pair')) {
          if (messages.findLast(m => m.role !== 'marker')?.role === 'tool') yield { type: 'text-delta', delta: 'pair done' };
          else {
            yield { type: 'tool-call', id: 'p1', name: 'slow', input: {} };
            yield { type: 'tool-call', id: 'p2', name: 'tick', input: {} };
          }
        } else if (asked.startsWith('second')) {
          await held(secondAnswer.wait);
          yield { type: 'text-delta', delta: 'second done' };
        } else {
          await held(qAnswer.wait);
          yield { type: 'text-delta', delta: 'A' };
        }
        yield { type: 'done' };
      })();
    },
  };
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const hooks  = new HookRegistry();
  const runner = createSessionRunner({
    store, hooks,
    resolveProvider: async () => ({ adapter: provider, config }),
    tools: registry(slow, ...extraTools),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });

  const events: PipelineEvent[] = [];
  const waiters: Array<{ pred: (ev: PipelineEvent) => boolean; resolve: (ev: PipelineEvent) => void }> = [];
  void (async () => {
    const view = await runner.open({ sessionId: session.id, signal: new AbortController().signal });
    for await (const ev of view.events) {
      events.push(ev);
      for (const w of waiters.splice(0)) { if (w.pred(ev)) w.resolve(ev); else waiters.push(w); }
    }
  })();
  const until = (pred: (ev: PipelineEvent) => boolean): Promise<PipelineEvent> => {
    const had = events.find(pred);
    return had !== undefined ? Promise.resolve(had) : new Promise(resolve => { waiters.push({ pred, resolve }); });
  };
  return { sid: session.id, store, runner, events, seen, started, release, workAnswer, secondAnswer, qAnswer, hooks, until };
}

const ask = (r: Rig, text: string, extra: { mode?: 'queue' | 'parallel' | 'interrupt'; prompt?: PromptFn; resultDetail?: 'full' | 'conclusion' } = {}) =>
  r.runner.open({ sessionId: r.sid, signal: new AbortController().signal, content: submit(text), provider: 'fake', principal, ...extra });

const settled = async (r: Rig): Promise<void> => {
  for (let i = 0; i < 200 && r.runner.status(r.sid).busy; i++) await new Promise(res => setTimeout(res, 5));
  assert.equal(r.runner.status(r.sid).busy, false, 'the session settles');
};

const roles = (s: Session | undefined): string[] => (s?.messages ?? []).map(m => `${m.role}:${textOf(m) || m.content.map(c => c.type).join(',')}`);

test('a detach lands while the tool call runs: the call goes on in the continuation, and nothing of the turn is written back', { timeout: 10000 }, async () => {
  const r = rig();
  let screens = 0, followups = 0;
  r.hooks.register({ on: 'screen',   pluginName: 'count', handler: async () => { screens++; return undefined; } });
  r.hooks.register({ on: 'followup', pluginName: 'count', handler: async () => { followups++; return undefined; } });

  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  assert.deepEqual(r.runner.detach(r.sid), { outcome: 'pending', traceId });
  // Asking again changes nothing.
  assert.deepEqual(r.runner.detach(r.sid, { traceId }), { outcome: 'pending', traceId });
  // Landed with the tool still held: it is not waited for.
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached' && ev.traceId === traceId);

  // The parent holds nothing of it, and is free: the next question runs at once, the tool call still running.
  assert.deepEqual(roles(r.store.peek(r.sid)), []);
  assert.equal(r.runner.status(r.sid).parallel, 1);
  assert.deepEqual(r.runner.detach(r.sid, { traceId }), { outcome: 'parallel', traceId });
  const second = await ask(r, 'second');
  await r.until(ev => ev.type === 'usage' && ev.traceId === second.traceId);

  // The call goes on in the continuation, which reads its result before it calls the model again.
  r.release.open();
  r.workAnswer.open();
  await r.until(ev => ev.type === 'merged' && ev.traceId === traceId);
  const cont = r.seen.get('work')!.at(-1)!;
  assert.equal(cont.findLast(m => m.role !== 'marker')!.role, 'tool');
  r.secondAnswer.open();
  await settled(r);

  // Placed ahead of the turn running when it settled — where the history it was generated against ends.
  assert.deepEqual(roles(r.store.peek(r.sid)), [
    'user:work', 'assistant:tool-call', 'tool:tool-result', 'marker:marker', 'assistant:work done',
    'user:second', 'assistant:second done',
  ]);
  // One screen and one followup per turn, detached or not.
  assert.equal(screens, 2);
  assert.equal(followups, 2);
  // The spend before the detach and after it both land on the head.
  const head = r.store.peek(r.sid)!.messages[0]!;
  assert.equal(head.traceId, traceId);
  assert.equal(head.activity?.filter(e => e.kind === 'call').length, 2);
  // The detach was no terminal: the turn has exactly one, its continuation's `done`, after it.
  const mine  = r.events.filter(ev => 'traceId' in ev && ev.traceId === traceId);
  const ends  = mine.filter(ev => ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error' || ev.type === 'cancelled');
  assert.deepEqual(ends.map(ev => ev.type), ['done']);
  assert.ok(mine.findIndex(ev => ev.type === 'detach' && ev.state === 'detached') < mine.indexOf(ends[0]!));
});

// A tool that runs until its turn is stopped, saying whether it was.
function untilStopped(): { tool: Tool; stopped: Promise<boolean> } {
  let stopped!: (yes: boolean) => void;
  const said = new Promise<boolean>(r => { stopped = r; });
  const tool: Tool = {
    name: 'endless', description: 'runs until stopped', inputSchema: { type: 'object' },
    executor: { execute(_input, ctx) { return (async function* () {
      await new Promise<void>(r => ctx.signal.addEventListener('abort', () => r(), { once: true }));
      stopped(true);
      yield { type: 'error' as const, message: 'stopped' };
    })(); } },
  };
  return { tool, stopped: said };
}

test('a detached turn\'s ■ stops the tool call it took over; the session\'s Stop does not', { timeout: 10000 }, async () => {
  const { tool, stopped } = untilStopped();
  const r = rig([tool]);
  const { traceId } = await ask(r, 'work:endless');
  await r.until(ev => ev.type === 'tool:start' && ev.traceId === traceId);
  r.runner.detach(r.sid);
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  // The conversation's Stop is for what runs in it, which this call no longer does.
  r.runner.stop(r.sid);
  const early = await Promise.race([stopped, new Promise<boolean>(res => setTimeout(() => res(false), 50))]);
  assert.equal(early, false);
  assert.equal(r.runner.abortParallel(r.sid, traceId), true);
  assert.equal(await stopped, true);
  await settled(r);
  const placed = r.store.peek(r.sid)!.messages;
  assert.equal(placed.at(-1)!.role, 'assistant');
  assert.match(textOf(placed.at(-1)!), /^\(No reply — this message's parallel turn was stopped/);
});

test('a round handed over mid-call finishes in the continuation: its later calls run once, its hooks once', { timeout: 10000 }, async () => {
  let ticks = 0;
  const tick: Tool = {
    name: 'tick', description: 'counts', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () { ticks++; yield { type: 'result' as const, value: ticks }; })(); } },
  };
  const r = rig([tick]);
  const results: string[] = [];
  r.hooks.register({ on: 'toolresult', pluginName: 'count', handler: ctx => { results.push(ctx.toolCall.name); return ctx.result; } });
  const { traceId } = await ask(r, 'pair');
  await r.started.wait;
  r.runner.detach(r.sid);
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached' && ev.traceId === traceId);
  assert.equal(ticks, 0, 'the round\'s second call has not run yet');
  r.release.open();
  await settled(r);
  assert.equal(ticks, 1);
  assert.deepEqual(results, ['slow', 'tick']);
  const tools = r.store.peek(r.sid)!.messages.filter(m => m.role === 'tool');
  assert.deepEqual(tools.map(m => m.content.map(c => c.type === 'tool-result' && c.id)), [['p1', 'p2']]);
  assert.equal(roles(r.store.peek(r.sid)).at(-1), 'assistant:pair done');
});

test('a detached turn\'s spend is pushed when it is placed, as all its message then carries', { timeout: 10000 }, async () => {
  const r = rig();
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid, { traceId });
  await r.until(e => e.type === 'detach' && e.state === 'detached');
  r.release.open(); r.workAnswer.open();
  await r.until(e => e.type === 'merged');
  await r.until(e => e.type === 'idle');
  const stored = (await r.store.get(r.sid))!.messages.find(m => m.role === 'user' && m.traceId === traceId)!.activity;
  const pushed = r.events.filter(e => e.type === 'accounting');
  assert.ok(pushed.every(e => e.turns.every(t => t.traceId === traceId)), 'its own turn, never another\'s');
  assert.deepEqual(pushed.at(-1)!.turns[0]!.activity, stored, 'the last says everything');
  assert.ok(r.events.findIndex(e => e.type === 'done' && e.traceId === traceId) < r.events.indexOf(pushed.at(-1)!), 'after its terminal');
});

test('resultDetail conclusion places the head, its markers, the trail wrapped, and the final reply', { timeout: 10000 }, async () => {
  const r = rig();
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid, { resultDetail: 'conclusion' });
  r.release.open();
  r.workAnswer.open();
  await settled(r);
  const msgs = r.store.peek(r.sid)!.messages;
  assert.deepEqual(roles(r.store.peek(r.sid)), ['user:work', 'marker:marker', 'marker:marker', 'assistant:work done']);
  const [record, trail] = [msgs[1]!.content[0]!, msgs[2]!.content[0]!];
  assert.equal(record.type === 'marker' && record.creator, 'test-record');
  assert.ok(trail.type === 'marker' && trail.creator === 'matbot-trail');
  const data = trail.data as { traceId: string; messages: Message[] };
  assert.equal(data.traceId, traceId);
  assert.deepEqual(data.messages.map(m => m.role), ['assistant', 'tool']);
});

// A followup hook's markers are written after the reply, so the reply is the last assistant message, not the
// span's last message. Taking the latter filed the reply into the trail and noted the turn as unanswered.
const lateMarker = (r: Rig): void => {
  r.hooks.register({ on: 'followup', pluginName: 'late', handler: async () =>
    ({ markers: [{ type: 'marker' as const, creator: 'late', data: {} }] }) });
};

test('resultDetail conclusion keeps the reply when a followup marker comes after it', { timeout: 10000 }, async () => {
  const r = rig();
  lateMarker(r);
  await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid, { resultDetail: 'conclusion' });
  r.release.open();
  r.workAnswer.open();
  await settled(r);
  assert.deepEqual(roles(r.store.peek(r.sid)), ['user:work', 'marker:marker', 'marker:marker', 'assistant:work done', 'marker:marker']);
  const msgs = r.store.peek(r.sid)!.messages;
  const late = msgs[4]!.content[0]!;
  assert.equal(late.type === 'marker' && late.creator, 'late');
});

test('a parallel reply followed by a followup marker is answered: no note is added', { timeout: 10000 }, async () => {
  const r = rig();
  lateMarker(r);
  r.release.open();
  r.workAnswer.open();
  const second = await ask(r, 'second');
  await r.until(ev => ev.type === 'usage' && ev.traceId === second.traceId);
  const w = await ask(r, 'work', { mode: 'parallel' });
  await r.until(ev => ev.type === 'merged' && ev.traceId === w.traceId);
  r.secondAnswer.open();
  await settled(r);
  const texts = r.store.peek(r.sid)!.messages.filter(m => m.role === 'assistant').map(textOf).filter(t => t !== '');
  assert.deepEqual(texts, ['work done', 'second done']);
});

test('a parallel submission with resultDetail conclusion is wrapped the same way', { timeout: 10000 }, async () => {
  const r = rig();
  r.release.open();
  r.workAnswer.open();
  const second = await ask(r, 'second');
  await r.until(ev => ev.type === 'usage' && ev.traceId === second.traceId);
  const w = await ask(r, 'work', { mode: 'parallel', resultDetail: 'conclusion' });
  await r.until(ev => ev.type === 'merged' && ev.traceId === w.traceId);
  r.secondAnswer.open();
  await settled(r);
  assert.deepEqual(roles(r.store.peek(r.sid)), [
    'user:work', 'marker:marker', 'marker:marker', 'assistant:work done', 'user:second', 'assistant:second done',
  ]);
});

test('stop cancels a pending detach: the turn stops and commits as any stopped turn', { timeout: 10000 }, async () => {
  const r = rig();
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid);
  r.runner.stop(r.sid);
  r.release.open();
  await settled(r);
  assert.ok(r.events.some(ev => ev.type === 'detach' && ev.state === 'dropped' && ev.traceId === traceId));
  assert.ok(!r.events.some(ev => ev.type === 'detach' && ev.state === 'detached'));
  assert.ok(r.events.some(ev => ev.type === 'aborted' && ev.traceId === traceId));
  assert.equal(roles(r.store.peek(r.sid))[0], 'user:work');
});

test('a turn that answers before its next round boundary is not detached; a finished one is refused', { timeout: 10000 }, async () => {
  const r = rig();
  let followups = 0;
  r.hooks.register({ on: 'followup', pluginName: 'count', handler: async () => { followups++; return undefined; } });
  // `second` answers in its first round, so it never reaches another boundary.
  const { traceId } = await ask(r, 'second');
  await r.until(ev => ev.type === 'usage' && ev.traceId === traceId);
  assert.deepEqual(r.runner.detach(r.sid), { outcome: 'pending', traceId });
  r.secondAnswer.open();
  await r.until(ev => ev.type === 'detach' && ev.state === 'dropped' && ev.traceId === traceId);
  await settled(r);
  assert.ok(!r.events.some(ev => ev.type === 'detach' && ev.state === 'detached'));
  assert.ok(r.events.some(ev => ev.type === 'done' && ev.traceId === traceId));
  assert.equal(followups, 1);
  assert.deepEqual(roles(r.store.peek(r.sid)), ['user:second', 'assistant:second done']);
  assert.deepEqual(r.runner.detach(r.sid, { traceId }), { outcome: 'refused', reason: 'That turn has already finished: only a running turn can be detached.' });
  assert.deepEqual(r.runner.detach(r.sid), { outcome: 'refused', reason: 'Nothing is running in this session to detach.' });
});

test('stop leaves parallel turns running; abort does not', { timeout: 10000 }, async () => {
  const r = rig();
  await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid);
  r.release.open();
  const det = await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  r.runner.stop(r.sid);
  assert.equal(r.runner.status(r.sid).parallel, 1);
  r.workAnswer.open();
  await r.until(ev => ev.type === 'merged' && ev.traceId === det.traceId);
  await settled(r);
  assert.equal(roles(r.store.peek(r.sid)).at(-1), 'assistant:work done');

  // `abort` stops it, and what it did is placed with a note where the reply would be.
  const r2 = rig();
  await ask(r2, 'work');
  await r2.started.wait;
  r2.runner.detach(r2.sid);
  r2.release.open();
  await r2.until(ev => ev.type === 'detach' && ev.state === 'detached');
  await r2.until(ev => ev.type === 'usage' && r2.events.filter(e => e.type === 'usage').length === 2);
  r2.runner.abort(r2.sid);
  await settled(r2);
  const tail = roles(r2.store.peek(r2.sid));
  assert.equal(tail[0], 'user:work');
  assert.match(tail.at(-1)!, /^assistant:\(No reply — this message's parallel turn was stopped/);
});

test('refused while the running turn has a prompt open, but not for one open in a parallel turn beside it', { timeout: 10000 }, async () => {
  const asking: Tool = {
    name: 'asker', description: 'asks', inputSchema: { type: 'object' },
    executor: { execute(_input, ctx) { return (async function* () {
      yield { type: 'result' as const, value: await ctx.prompt('ok?') };
    })(); } },
  };
  const r = rig([asking]);
  const answered = gate();
  let questions = 0;
  const prompt = (async () => { questions++; await answered.wait; return 'yes'; }) as unknown as PromptFn;
  await ask(r, 'work:asker', { prompt });
  for (let i = 0; i < 100 && questions === 0; i++) await new Promise(res => setTimeout(res, 5));
  assert.deepEqual(r.runner.detach(r.sid), { outcome: 'refused', reason: 'Answer the prompt before detaching this operation.' });
  answered.open();
  r.workAnswer.open();
  await settled(r);

  // A prompting parallel turn beside the running one does not block it.
  const r2 = rig([asking]);
  r2.qAnswer.open();
  const held = gate();
  const parallelPrompt = (async () => { await held.wait; return 'yes'; }) as unknown as PromptFn;
  const { traceId } = await ask(r2, 'work');
  await r2.started.wait;
  await ask(r2, 'work:asker', { mode: 'parallel', prompt: parallelPrompt });
  for (let i = 0; i < 100 && !r2.runner.status(r2.sid).prompting; i++) await new Promise(res => setTimeout(res, 5));
  assert.equal(r2.runner.status(r2.sid).prompting, true);
  assert.deepEqual(r2.runner.detach(r2.sid), { outcome: 'pending', traceId });
  r2.release.open();
  held.open();
  r2.workAnswer.open();
  await settled(r2);
});

test('a turn detaches itself from its own tool call, which finishes in the continuation', { timeout: 10000 }, async () => {
  let result: unknown;
  let rr: Rig | undefined;
  const self: Tool = {
    name: 'self', description: 'detaches its turn', inputSchema: { type: 'object' },
    executor: { execute(_input, ctx) { return (async function* () {
      const head = ctx.session.messages.findLast(m => m.role === 'user')!;
      result = rr!.runner.detach(ctx.session.id, { traceId: head.traceId });
      yield { type: 'result' as const, value: result };
    })(); } },
  };
  const r = rr = rig([self]);
  const { traceId } = await ask(r, 'work:self');
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  assert.deepEqual(result, { outcome: 'pending', traceId });
  assert.deepEqual(roles(r.store.peek(r.sid)), []);
  r.workAnswer.open();
  await settled(r);
  assert.equal(roles(r.store.peek(r.sid)).at(-1), 'assistant:work done');
});

test('an interrupt while a detach is pending waits for it, then runs as an ordinary submission', { timeout: 10000 }, async () => {
  const r = rig();
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid);
  const second = await ask(r, 'second', { mode: 'interrupt' });
  assert.ok(!r.events.some(ev => ev.type === 'steer'));
  r.release.open();
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached' && ev.traceId === traceId);
  r.secondAnswer.open();
  await r.until(ev => ev.type === 'done' && ev.traceId === second.traceId);
  r.workAnswer.open();
  await settled(r);
  // Nothing running when the detached turn settled, so it went at the tail.
  assert.deepEqual(roles(r.store.peek(r.sid)), [
    'user:second', 'assistant:second done',
    'user:work', 'assistant:tool-call', 'tool:tool-result', 'marker:marker', 'assistant:work done',
  ]);
});

test('a parallel turn cut at a turn that is then detached is placed where that turn\'s history now ends', { timeout: 10000 }, async () => {
  const r = rig();
  await ask(r, 'work');
  await r.started.wait;
  // Cut at `work`'s head, and settling only after `work` is detached and `second` is running.
  const q = await ask(r, 'Q?', { mode: 'parallel' });
  r.runner.detach(r.sid);
  r.release.open();
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  const second = await ask(r, 'second');
  await r.until(ev => ev.type === 'usage' && ev.traceId === second.traceId);
  r.qAnswer.open();
  await r.until(ev => ev.type === 'merged' && ev.traceId === q.traceId);
  r.secondAnswer.open();
  await r.until(ev => ev.type === 'done' && ev.traceId === second.traceId);
  r.workAnswer.open();
  await settled(r);
  // Without being moved, it would have waited for `second` to end and gone after it.
  assert.deepEqual(roles(r.store.peek(r.sid)), [
    'user:Q?', 'assistant:A',
    'user:second', 'assistant:second done',
    'user:work', 'assistant:tool-call', 'tool:tool-result', 'marker:marker', 'assistant:work done',
  ]);
});

// ── session_action detach ──

type Out = { type: 'result'; value: unknown } | { type: 'error'; message: string; failure?: string };
const call = async (tool: Tool, input: unknown, ctx: ToolContext): Promise<Out> => {
  let out: Out | undefined;
  for await (const ev of tool.executor.execute(input, ctx) as AsyncIterable<{ type: string }>) {
    if (ev.type === 'result' || ev.type === 'error') out = ev as Out;
  }
  return out!;
};
const sessionAction = (r: Rig, isSubAgent = false): Tool =>
  makeSessionTools(r.store, { run: () => r.runner, isSubAgent: () => isSubAgent })[0]!;
const outside = (sessionId: string, extra: Partial<ToolContext> = {}): ToolContext =>
  ({ session: { ...createSession(), id: sessionId }, ...extra }) as unknown as ToolContext;

test('session_action detach with no sessionId detaches the turn making the call', { timeout: 10000 }, async () => {
  let result: Out | undefined;
  let rr: Rig | undefined;
  const self: Tool = {
    name: 'self', description: 'calls session_action detach', inputSchema: { type: 'object' },
    executor: { execute(_input, ctx) { return (async function* () {
      result = await call(sessionAction(rr!), { action: 'detach', resultDetail: 'conclusion' }, ctx);
      yield { type: 'result' as const, value: null };
    })(); } },
  };
  const r = rr = rig([self]);
  const { traceId } = await ask(r, 'work:self');
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  assert.deepEqual(result, { type: 'result', value: { id: r.sid, traceId, status: 'detaching' } });
  r.workAnswer.open();
  await settled(r);
  // Placed as asked: the head, the trail folded into one marker, and the reply.
  assert.deepEqual(roles(r.store.peek(r.sid)).map(x => x.split(':')[0]), ['user', 'marker', 'assistant']);
});

test('session_action detach naming a session detaches the turn running there; a parallel one is already detached', { timeout: 10000 }, async () => {
  const r = rig();
  const tool = sessionAction(r);
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  assert.deepEqual(await call(tool, { action: 'detach', sessionId: r.sid }, outside('#http')),
    { type: 'result', value: { id: r.sid, traceId, status: 'detaching' } });
  r.release.open();
  await r.until(ev => ev.type === 'detach' && ev.state === 'detached');
  assert.deepEqual(await call(tool, { action: 'detach', sessionId: r.sid, traceId }, outside('#http')),
    { type: 'result', value: { id: r.sid, traceId, status: 'already-detached' } });
  r.workAnswer.open();
  await settled(r);
});

test('a detach\'s reason rides on each detach event and in the conclusion\'s trail, and changes nothing else', { timeout: 10000 }, async () => {
  const r = rig();
  const tool = sessionAction(r);
  const reason = 'Detached after 1 tool call by a test';
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  assert.deepEqual(await call(tool, { action: 'detach', sessionId: r.sid, resultDetail: 'conclusion', reason }, outside('#http')),
    { type: 'result', value: { id: r.sid, traceId, status: 'detaching' } });
  // Asked again with another reason, the pending detach keeps its own.
  r.runner.detach(r.sid, { reason: 'another' });
  r.release.open();
  r.workAnswer.open();
  await settled(r);
  const detaches = r.events.filter(ev => ev.type === 'detach' && ev.traceId === traceId);
  assert.deepEqual(detaches.map(ev => ev.type === 'detach' && [ev.state, ev.reason]), [['pending', reason], ['detached', reason]]);
  assert.deepEqual(roles(r.store.peek(r.sid)), ['user:work', 'marker:marker', 'marker:marker', 'assistant:work done']);
  const trail = r.store.peek(r.sid)!.messages[2]!.content[0]!;
  assert.equal(trail.type === 'marker' && (trail.data as { reason?: string }).reason, reason);
});

test('a dropped detach says the reason it was asked with', { timeout: 10000 }, async () => {
  const r = rig();
  const { traceId } = await ask(r, 'work');
  await r.started.wait;
  r.runner.detach(r.sid, { reason: 'why' });
  r.runner.stop(r.sid);
  r.release.open();
  await settled(r);
  const dropped = r.events.find(ev => ev.type === 'detach' && ev.state === 'dropped' && ev.traceId === traceId);
  assert.equal(dropped?.type === 'detach' && dropped.reason, 'why');
});

test('session_action detach refuses a reason that is not a string', { timeout: 10000 }, async () => {
  const r = rig();
  const out = await call(sessionAction(r), { action: 'detach', sessionId: r.sid, reason: 5 }, outside('#http'));
  assert.equal(out.type === 'error' && out.failure, 'invalid');
});

test('session_action detach refusals', { timeout: 10000 }, async () => {
  const r = rig();
  const tool = sessionAction(r);
  const err = async (input: unknown, ctx: ToolContext, t = tool): Promise<string> => {
    const out = await call(t, input, ctx);
    assert.equal(out.type, 'error', JSON.stringify(out));
    return (out as { message: string }).message;
  };
  // Nothing to address without a session of the caller's own.
  assert.match(await err({ action: 'detach' }, outside('#http')), /name the session/);
  const appender = { append: async () => { throw new Error('unused'); } } as SessionAppender;
  assert.match(await err({ action: 'detach' }, outside(r.sid, { appender })), /name the session/);
  assert.match(await err({ action: 'detach', traceId: 'x' }, outside(r.sid)), /give both/);
  // A job in its own process, even naming the session.
  assert.match(await err({ action: 'detach', sessionId: r.sid }, outside('#http'), sessionAction(r, true)), /background job/);
  assert.match(await err({ action: 'detach', sessionId: r.sid, resultDetail: 'brief' }, outside('#http')), /"full" or "conclusion"/);
  assert.match(await err({ action: 'detach', sessionId: 'nope' }, outside('#http')), /not found/);
  // The runner's own refusals come back as errors, classified.
  const out = await call(tool, { action: 'detach', sessionId: r.sid }, outside('#http'));
  assert.deepEqual(out, { type: 'error', message: 'Nothing is running in this session to detach.', failure: 'invalid' });
  // `resultDetail` on append only with a parallel submit.
  assert.match(await err({ action: 'append', sessionId: r.sid, text: 'hi', submit: 'queue', resultDetail: 'conclusion' }, outside('#http')), /only with "submit": "parallel"/);
});
