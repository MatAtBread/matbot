import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import { HookRegistry } from '../../../core/src/hooks.js';
import { onContextQuiesce, quiesced } from '../../../core/src/machine/context-switch.js';
import {
  createSession, installPrincipalCarrier, type Session, type Store, type Tool, type ToolRegistry, type ProviderAdapter,
  type ProviderConfig, type CompletionEvent, type Message, type PipelineEvent, type Principal, type MessageContent,
  type FileStore, type FileHandle, type MimeType,
} from '@matatbread/matbot-plugin-api';
import { MemoryFileStore } from '@matatbread/matbot-plugin-api/storage-base';
import { queryByListing } from '../../../core/src/storage/query-by-listing.js';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// `mode: 'parallel'`: a submission arriving mid-turn is answered at once on a copy of the session's
// completed turns, leaving the running turn alone, and its submission and whole span — thinking, tool
// calls, their results, whatever its own triggers settled on — come back, placed ahead of the running
// turn's own messages (where the copy ended) if it is still running, else appended after it.

const principal: Principal = { id: 'tester', type: 'user' };

// Holds the next store read or write until released, so a test can act while the pump is suspended there.
interface StoreHold { get?: () => Promise<void> | undefined; set?: () => Promise<void> | undefined }

function memStore(seed: Session, hold?: StoreHold): Store<Session> {
  const m = new Map<string, Session>([[seed.id, seed]]);
  // The version has to MOVE, or a lost compare is unreachable here: `placeNow` writes a settled parallel
  // pair with cas while the running turn commits the whole document with set, and the interleaving only
  // means anything if a write is observable in the version. Bumped on both paths, as a real store does.
  let v = 0;
  const bump = (doc: Session): Session => ({ ...doc, version: String(++v) });
  return {
    get: async id => { await hold?.get?.(); return m.get(id) ?? null; },
    set: async (id, val) => { await hold?.set?.(); m.set(id, bump(val)); },
    cas: async (id, expected, next) => {
      await hold?.set?.();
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

function slowTool(started: () => void, release: Promise<void>): Tool {
  return {
    name: 'slow',
    description: 'blocks until released',
    inputSchema: { type: 'object' },
    executor: {
      execute() {
        return (async function* () {
          started();
          await release;
          yield { type: 'result', value: { done: true } };
        })();
      },
    },
  };
}

function toolRegistry(tool: Tool): ToolRegistry {
  const map = new Map<string, Tool>([[tool.name, tool]]);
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

// One adapter serves both runners. The parallel turn is recognised by its framing (the running request,
// folded onto its message in the copy); the main turn calls `slow` once, then answers.
// A parallel turn's gate: one for all of them, or one per submission (chosen by its text).
type ParallelGate = Promise<void> | ((text: string) => Promise<void>);

function fakeProvider(seen: { main: Message[][]; parallel: Message[][] }, parallelGate: ParallelGate): ProviderAdapter {
  return {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      // The parallel submission is always 'Q…' — framed or not, so a test can see when framing is missing.
      const lastUser = textOf(messages.findLast(m => m.role === 'user') ?? { content: [] });
      const isParallel = lastUser.startsWith('Q');
      (isParallel ? seen.parallel : seen.main).push(messages);
      const afterTool = messages[messages.length - 1]?.role === 'tool';
      return (async function* () {
        if (isParallel) {
          await (typeof parallelGate === 'function' ? parallelGate(lastUser) : parallelGate);
          yield { type: 'text-delta', delta: 'A' };
        } else if (afterTool) {
          yield { type: 'text-delta', delta: 'main done' };
        } else {
          yield { type: 'tool-call', id: 'c1', name: 'slow', input: {} };
        }
        yield { type: 'done' };
      })();
    },
  };
}

function setup(parallelGate: ParallelGate, hooks?: HookRegistry, resolving?: Promise<void>, files?: FileStore, hold?: StoreHold) {
  const session = createSession();
  const store   = memStore(session, hold);
  const seen    = { main: [] as Message[][], parallel: [] as Message[][] };
  const started = gate();
  const release = gate();
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const runner  = createSessionRunner({
    store,
    resolveProvider: async () => { await resolving; return { adapter: fakeProvider(seen, parallelGate), config }; },
    tools: toolRegistry(slowTool(started.open, release.wait)),
    ...(hooks !== undefined ? { hooks } : {}),
    ...(files !== undefined ? { files } : {}),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });
  return { sid: session.id, store, seen, started, release, runner };
}

async function watch(view: { events: AsyncIterable<PipelineEvent> }, events: PipelineEvent[], on?: (ev: PipelineEvent) => void): Promise<void> {
  for await (const ev of view.events) { events.push(ev); on?.(ev); if (ev.type === 'idle') break; }
}

const submit = (text: string) => [{ type: 'text' as const, text }];

test('parallel reply lands ahead of the still-running turn, at a round boundary', { timeout: 10000 }, async () => {
  const { sid, store, seen, started, release, runner } = setup(Promise.resolve());

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;   // the main turn is inside `slow`
  const par = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  assert.equal(runner.status(sid).parallel, 1, 'counted while in flight');

  // Settled means its reply is waiting to be placed — after its own `done`, once its runner has idled.
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();       // only now can the main turn reach its next round boundary
  await collector;

  const announced = events.find(e => e.type === 'parallel');
  assert.ok(announced && announced.type === 'parallel' && announced.runningTraceId === main.traceId && announced.traceId === par.traceId,
    'announced against the running turn');
  const merged = events.find(e => e.type === 'merged');
  assert.ok(merged && merged.type === 'merged' && merged.traceId === par.traceId && merged.into === main.traceId,
    'merged INTO the running turn');
  assert.ok(events.some(e => e.type === 'text-delta' && e.traceId === par.traceId), 'parallel progress streamed under its own traceId');
  assert.equal(events.filter(e => e.type === 'idle').length, 1, 'one idle, at the very end');

  // The copy ran on completed turns only — here, none — with the running request as framing, not history.
  const parCall = seen.parallel[0]!;
  assert.ok(!parCall.some(m => m.role === 'user' && textOf(m) === 'do it'), 'running turn not in the copy');

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'tool', 'assistant']);
  assert.equal(textOf(final.messages[0]!), 'Q', 'submission persisted without its framing');
  assert.equal(textOf(final.messages[1]!), 'A', 'the reply came back (this turn made no tool call)');
  assert.equal(textOf(final.messages[2]!), 'do it');
  assert.equal(textOf(final.messages[5]!), 'main done');

  // The main turn's next round read the pair, ahead of its own request.
  const next = seen.main[1]!.map(m => textOf(m));
  assert.deepEqual(next.slice(0, 3), ['Q', 'A', 'do it']);
});

// A parallel reply is a COMPLETED turn, not a partial one — nothing about it is waiting to be finished.
// It used to sit in no store, no replay and no stream until the running turn reached its next round
// boundary, and a turn parked in one long tool call reaches none: a client that reconnected in that window
// could not see the pair at all. It is now written as it settles.
test('a parallel reply is in the store before the running turn reaches its next round', { timeout: 10000 }, async () => {
  const { sid, store, started, release, runner } = setup(Promise.resolve());

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;   // the main turn is inside `slow` and cannot reach another round boundary
  const par = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));

  const mid = (await store.get(sid))!;
  assert.deepEqual(mid.messages.map(m => textOf(m) || m.role), ['Q', 'A', 'do it'],
    'readable ahead of the running turn, while that turn is still in its tool call');
  assert.ok(events.some(e => e.type === 'merged' && e.traceId === par.traceId && e.into === main.traceId),
    'and announced then, naming the turn it went into');

  release.open();
  await collector;

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => textOf(m) || m.role), ['Q', 'A', 'do it', 'assistant', 'tool', 'main done'],
    'and the running turn commits on top of it rather than over it');
  assert.equal(events.filter(e => e.type === 'merged').length, 1, 'announced exactly once, not again by the turn');
});

// The window the final `interject` pull in `end` exists for. The pair is in the store, but the turn that
// was running never reaches another round boundary — so it never takes the pair into its own session, and
// its commit is a WHOLE-document write. Without that pull it wrote the pair straight back out of existence.
test('a turn aborted in the tool call it was parked in does not erase a placed parallel reply', { timeout: 10000 }, async () => {
  const { sid, store, started, release, runner } = setup(Promise.resolve());

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  assert.ok((await store.get(sid))!.messages.some(m => textOf(m) === 'A'), 'placed while parked');

  runner.abort(sid);
  release.open();
  await collector;

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => textOf(m) || m.role).slice(0, 3), ['Q', 'A', 'do it'],
    'the abort committed on top of the pair, not over it');
});

// The turn's rounds are over, so there is no round boundary left to place at, and `turnHead` has been
// cleared — but the reply captured the head its own copy was cut at, so it can still be placed against it.
// With LLM-judged trigger conditions on `followup` this window is seconds long, and the pair used to spend
// all of it in no store, no replay and no stream.
test('a parallel reply that settles during followup is placed before the hooks return', { timeout: 10000 }, async () => {
  const parallelGate  = gate();
  const inFollowup    = gate();
  const leaveFollowup = gate();
  const hooks = new HookRegistry();
  let judged = 0;
  // Only the main turn's is held; the parallel turn's nested runner shares the hooks.
  hooks.register({ on: 'followup', pluginName: 'judge', handler: async () => {
    if (judged++ > 0) return {};
    inFollowup.open();
    await leaveFollowup.wait;
    return {};
  } });
  const { sid, store, started, release, runner } = setup(parallelGate.wait, hooks);

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  // Submitted while the turn is running, so its copy is cut at that turn's head — the id it is placed
  // against later.
  const par = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  release.open();          // the tool returns, the turn commits, and followup takes over
  await inFollowup.wait;
  parallelGate.open();     // only now does the parallel turn answer
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));

  // Still inside the hook, which has not returned and so has not reached any of the pump's own writes.
  const mid = (await store.get(sid))!;
  assert.deepEqual(mid.messages.map(m => textOf(m) || m.role), ['Q', 'A', 'do it', 'assistant', 'tool', 'main done'],
    'placed ahead of the turn it ran beside, without waiting for the hooks');
  assert.ok(events.some(e => e.type === 'merged' && e.traceId === par.traceId && e.into === main.traceId),
    'and announced then');

  leaveFollowup.open();
  await collector;
  assert.equal(events.filter(e => e.type === 'merged').length, 1, 'announced exactly once');
});

// Only a parallel turn can be stopped on its own: it runs on a nested runner with a stop of its own,
// where a queued submission has not started and the running turn is what `abort`/`cancelTurn` address.
// Stopping one must leave the turn it runs beside completely alone — and it still writes back its pair,
// because the submission was made and dropping it would lose that.
test('a parallel turn can be stopped on its own, leaving the running turn alone', { timeout: 10000 }, async () => {
  const parallelGate = gate();
  const { sid, store, started, release, runner } = setup(parallelGate.wait);

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  const par = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  assert.equal(runner.status(sid).parallel, 1);

  assert.equal(runner.abortParallel(sid, par.traceId), true);
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));

  assert.equal(runner.status(sid).running, true, 'the turn it ran beside is untouched');
  release.open();
  parallelGate.open();
  await collector;

  const final = (await store.get(sid))!;
  const texts = final.messages.map(m => textOf(m) || m.role);
  assert.ok(texts.includes('Q'), 'the submission is still recorded');
  const note = final.messages.find(m => textOf(m).startsWith('(No reply'));
  assert.ok(note && textOf(note).includes('was stopped'), 'with a note where the reply would have been');
  assert.ok(texts.includes('main done'), 'and the running turn answered as normal');
});

// A traceId that names nothing — a finished parallel turn, the running turn, a typo — must not become
// the blunt abort by accident.
test('abortParallel with an unknown traceId stops nothing', { timeout: 10000 }, async () => {
  const { sid, store, started, release, runner } = setup(Promise.resolve());

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  await started.wait;

  assert.equal(runner.abortParallel(sid, main.traceId), false);     // the RUNNING turn's traceId, not a parallel one
  assert.equal(runner.abortParallel(sid, 'nope'), false);
  assert.equal(runner.status(sid).running, true);

  release.open();
  await collector;
  assert.ok((await store.get(sid))!.messages.some(m => textOf(m) === 'main done'), 'it ran to completion');
});

test('parallel reply that outlives the running turn is appended after it', { timeout: 10000 }, async () => {
  const parallelGate = gate();
  const { sid, store, started, release, runner } = setup(parallelGate.wait);

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const mainDone = gate();
  const collector = watch(main, events, ev => { if (ev.type === 'done' && ev.traceId === main.traceId) mainDone.open(); });

  await started.wait;
  const par = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  release.open();
  await mainDone.wait;
  parallelGate.open();
  await collector;

  const merged = events.find(e => e.type === 'merged');
  assert.ok(merged && merged.type === 'merged' && merged.traceId === par.traceId && merged.into === undefined, 'appended, not interjected');
  const idleAt = events.findIndex(e => e.type === 'idle');
  assert.ok(idleAt > events.indexOf(merged), 'no idle while the parallel turn was still out');

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => textOf(m) || m.role), ['do it', 'assistant', 'tool', 'main done', 'Q', 'A']);
  assert.equal(runner.status(sid).busy, false);
});

test('parallel with nothing running degrades to an ordinary turn', { timeout: 10000 }, async () => {
  const { sid, store, release, runner } = setup(Promise.resolve());
  release.open();
  const view = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal, mode: 'parallel' });
  const events: PipelineEvent[] = [];
  await watch(view, events);
  assert.ok(!events.some(e => e.type === 'parallel'));
  assert.deepEqual((await store.get(sid))!.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant']);
});

// A parallel reply that settles after the running turn's last round, while a followup hook judges it, used
// to be appended between turns — after the retraction marker, ahead of the redo. The redo then took the
// parallel message for the turn to re-run, on a history ending in an assistant message (a prefill), and
// the retracted turn was never answered.
test('a retract-and-rerun re-runs the retracted turn, not a parallel reply that settled meanwhile', { timeout: 10000 }, async () => {
  const parallelGate = gate();
  const hooks = new HookRegistry();
  let retracted = false;
  let runner!: ReturnType<typeof setup>['runner'];
  let sid!: string;
  hooks.register({ on: 'followup', pluginName: 'retractor', handler: async () => {
    if (retracted) return {};
    retracted = true;
    parallelGate.open();
    while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
    return { retractAndRerun: {} };
  } });
  const t = setup(parallelGate.wait, hooks);
  ({ runner, sid } = t);
  const { store, seen, started, release } = t;

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  release.open();
  await collector;

  // The redo's first call reads the retracted request as its last message — not the parallel pair. (Markers
  // reach the adapter, which elides them.)
  const last = seen.main[2]!.findLast(m => m.role !== 'marker')!;
  assert.equal(last.role, 'user');
  assert.equal(textOf(last), 'do it');

  // The pair was placed where the copy it ran on ended: ahead of the turn it ran beside.
  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => m.role === 'marker' ? 'marker' : textOf(m) || m.role),
    ['Q', 'A', 'do it', 'marker', 'assistant', 'tool', 'main done']);
});

// The turn head (where a parallel copy is cut, and the request its framing names) was only set once the
// provider had resolved, after the user message was persisted. A parallel message arriving in between
// copied the whole session — ending [… 'do it', 'Q'], two user messages in a row — with no framing.
test('a parallel message arriving while the turn resolves its provider is cut and framed', { timeout: 10000 }, async () => {
  const resolving = gate();
  const { sid, store, seen, release, runner } = setup(Promise.resolve(), undefined, resolving.wait);
  release.open();

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  // The main turn's user message is persisted and its provider is resolving.
  while (!(await store.get(sid))!.messages.some(m => textOf(m) === 'do it')) await new Promise(r => setImmediate(r));
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  resolving.open();
  await collector;

  const parCall = seen.parallel[0]!;
  assert.ok(!parCall.some(m => m.role === 'user' && textOf(m) === 'do it'), 'the running turn is not in the copy');
  assert.ok(textOf(parCall.findLast(m => m.role === 'user')!).includes('<running-request>\ndo it\n</running-request>'), 'framed with the running request');
});

// Once a turn's rounds are over it has answered; a parallel message arriving while followup judges it was
// still told the turn "is still working", and its copy was cut ahead of the answer it could have seen.
test('a parallel message arriving during followup sees the finished turn, unframed', { timeout: 10000 }, async () => {
  const inFollowup = gate();
  const leaveFollowup = gate();
  const hooks = new HookRegistry();
  let judged = 0;
  // Only the main turn's is held: the parallel turn's nested runner shares the hooks.
  hooks.register({ on: 'followup', pluginName: 'judge', handler: async () => {
    if (judged++ > 0) return {};
    inFollowup.open();
    await leaveFollowup.wait;
    return {};
  } });
  const { sid, store, seen, release, runner } = setup(Promise.resolve(), hooks);
  release.open();

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  await inFollowup.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  leaveFollowup.open();
  await collector;

  const parCall = seen.parallel[0]!;
  assert.ok(!parCall.some(m => textOf(m).includes('<running-request>')), 'not told a turn is still working');
  assert.ok(parCall.some(m => m.role === 'assistant' && textOf(m) === 'main done'), 'the copy includes the finished answer');
  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => textOf(m) || m.role), ['do it', 'assistant', 'tool', 'main done', 'Q', 'A']);
});

// A turn's controller was only created after its preamble (the store read, the persist, the provider
// resolving), so a stop sent in that window found nothing to abort and the turn ran anyway.
test('a cancel sent while a turn resolves its provider stops that turn', { timeout: 10000 }, async () => {
  const resolving = gate();
  const { sid, store, seen, release, runner } = setup(Promise.resolve(), undefined, resolving.wait);
  release.open();

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  while (!(await store.get(sid))!.messages.some(m => textOf(m) === 'do it')) await new Promise(r => setImmediate(r));
  runner.cancelTurn(sid);
  resolving.open();
  await collector;

  const ended = events.find(e => e.type === 'aborted' && e.traceId === main.traceId);
  assert.ok(ended && ended.type === 'aborted' && ended.reason === 'user-cancel', 'aborted, by the cancel');
  assert.equal(seen.main.length, 0, 'the provider was never called');
});

// runParallel wired the stop to its nested runner and then submitted to it; a stop landing in between —
// here, while the nested submission is at its media boundary — reached a runner with nothing queued yet.
test('a stop that lands while a parallel turn is being submitted stops it', { timeout: 10000 }, async () => {
  let fired = false;
  let runner!: ReturnType<typeof setup>['runner'];
  let sid!: string;
  // Listed at each submission's media boundary, to count the session's stored bytes. The first listing with
  // a parallel turn already registered is its nested submission's.
  class StoppingAtSubmission extends MemoryFileStore implements FileStore {
    query: FileStore['query'] = q => queryByListing(this, q);
    override list(): AsyncIterable<FileHandle> {
      if (!fired && runner.status(sid).parallel > 0) { fired = true; runner.abort(sid); }
      return super.list();
    }
  }
  const t = setup(Promise.resolve(), undefined, undefined, new StoppingAtSubmission());
  ({ runner, sid } = t);
  const { store, seen, started, release } = t;

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);
  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: [...submit('Q'), { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' as MimeType }], provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();
  await collector;

  assert.ok(fired, 'the stop landed during the nested submission');
  assert.equal(seen.parallel.length, 0, 'the parallel turn never called its provider');
  const reply = (await store.get(sid))!.messages.find(m => m.role === 'assistant' && textOf(m).startsWith('(No reply'));
  assert.ok(reply && textOf(reply).includes('was stopped'), 'its reply says it was stopped');
});

// A parallel turn's nested runner took the machine hold like any pump, and a parallel turn always starts
// inside the main pump's hold. So with any deferred work staged, it waited out the whole admit timeout
// (2s) and logged a warning, before answering a message whose point is being answered at once. It now
// runs inside the hold of the pump that admitted it, and takes none of its own.
test('a parallel turn does not wait at the barrier for work the running turn holds up', { timeout: 10000 }, async () => {
  const { sid, started, release, runner } = setup(Promise.resolve());
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
  try {
    const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
    const collector = watch(main, []);
    await started.wait;
    // Staged while the main pump holds the machine, so it cannot land until that turn's queue drains.
    let landed = false;
    onContextQuiesce(un => { un(); landed = true; });

    const t0 = Date.now();
    await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
    while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
    const took = Date.now() - t0;
    assert.equal(landed, false, 'the staged work is still held up by the running turn');

    release.open();
    await collector;
    await quiesced();
    assert.ok(took < 1000, `answered at once, not after the admit timeout (took ${took}ms)`);
    assert.ok(!warnings.some(w => w.includes('entering the machine after waiting')), 'no barrier warning');
    assert.equal(landed, true, 'and the staged work landed once the queue drained');
  } finally {
    console.warn = warn;
  }
});

// The other half: a parallel turn's tools use the live machine as much as the running turn's do, so
// deferred work must not land while it is still out, even once the turn it ran beside has committed and
// the queue is empty. The admitting pump keeps the hold until it settles.
test('staged work waits for a parallel turn that outlives the running one', { timeout: 10000 }, async () => {
  const parallelGate = gate();
  const { sid, started, release, runner } = setup(parallelGate.wait);
  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const mainDone = gate();
  const collector = watch(main, [], ev => { if (ev.type === 'done' && ev.traceId === main.traceId) mainDone.open(); });
  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  let landed = false;
  onContextQuiesce(un => { un(); landed = true; });

  release.open();
  await mainDone.wait;
  for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(landed, false, 'still held: the parallel turn is out');
  assert.equal(runner.status(sid).parallel, 1);

  parallelGate.open();
  await collector;
  await quiesced();
  assert.equal(landed, true, 'landed once the parallel turn had settled');
});

// Arm it and the next call waits until released; `reached` settles once that call is waiting.
function oneShot(): { arm: () => void; reached: Promise<void>; release: () => void; hold: () => Promise<void> | undefined } {
  let armed = false;
  const reached = gate();
  const release = gate();
  return {
    arm: () => { armed = true; },
    reached: reached.wait,
    release: release.open,
    hold: () => {
      if (!armed) return undefined;
      armed = false;
      reached.open();
      return release.wait;
    },
  };
}

// Two parallel turns outlive the running one. The first to settle wakes the waiting pump, which writes its
// reply; the second settled during that write, found no pump waiting to wake, and the pump — seeing nothing
// in flight once the write returned — went idle with the second reply unwritten and the session still
// reporting busy.
test('a parallel reply that settles while another is being written is written too', { timeout: 10000 }, async () => {
  const g1 = gate();
  const g2 = gate();
  const write = oneShot();
  const { sid, store, started, release, runner } = setup(text => (text.startsWith('Q1') ? g1.wait : g2.wait), undefined, undefined, undefined, { set: write.hold });

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const mainDone = gate();
  const collector = watch(main, events, ev => { if (ev.type === 'done' && ev.traceId === main.traceId) mainDone.open(); });
  await started.wait;
  const p1 = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q1'), provider: 'fake', principal, mode: 'parallel' });
  const p2 = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q2'), provider: 'fake', principal, mode: 'parallel' });
  release.open();
  await mainDone.wait;    // committed: the next write is the first parallel reply's

  write.arm();
  g1.open();
  await write.reached;    // the pump is writing Q1's reply
  g2.open();
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  write.release();
  await collector;

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => textOf(m) || m.role), ['do it', 'assistant', 'tool', 'main done', 'Q1', 'A', 'Q2', 'A']);
  const idleAt = events.findIndex(e => e.type === 'idle');
  for (const p of [p1, p2]) {
    const merged = events.findIndex(e => e.type === 'merged' && e.traceId === p.traceId);
    assert.ok(merged >= 0 && merged < idleAt, `${p.traceId} announced as merged before idle`);
  }
  assert.equal(runner.status(sid).busy, false, 'idle means idle');
});

// A settled reply is placed between turns by a read and a write of the session. A failure of either was
// thrown out of the detached pump — an unhandled rejection, which exits the process — and the reply, taken
// off the list before the read, was lost with no word to anyone. Now it is reported against that reply, and
// not retried or kept: whoever sent it decides whether to send it again.
test('a parallel reply the store fails to take is reported, and the session goes idle', { timeout: 10000 }, async () => {
  const g1 = gate();
  let failNext = false;
  const read = { get: () => (failNext ? (failNext = false, Promise.reject(new TypeError('fetch failed'))) : undefined) };
  const { sid, store, started, release, runner } = setup(text => (text.startsWith('Q1') ? g1.wait : Promise.resolve()), undefined, undefined, undefined, read);

  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
    const events: PipelineEvent[] = [];
    const mainDone = gate();
    const collector = watch(main, events, ev => { if (ev.type === 'done' && ev.traceId === main.traceId) mainDone.open(); });
    await started.wait;
    const p1 = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q1'), provider: 'fake', principal, mode: 'parallel' });
    release.open();
    await mainDone.wait;  // committed: the pump now waits for the parallel turn, and its next read places the reply

    failNext = true;
    g1.open();
    await collector;
    await new Promise(r => setTimeout(r, 20));

    assert.deepEqual(unhandled, [], 'nothing escaped the pump');
    const err = events.find(e => e.type === 'error' && e.traceId === p1.traceId);
    assert.ok(err && err.type === 'error', `the reply's failure is reported against it: ${JSON.stringify(events.map(e => e.type))}`);
    assert.match(err.error, /could not be saved/);
    assert.ok(!events.some(e => e.type === 'merged' && e.traceId === p1.traceId), 'not announced as merged');
    assert.equal(runner.status(sid).busy, false, 'not left busy holding a reply it will never place');
    const final = (await store.get(sid))!;
    assert.ok(!final.messages.some(m => textOf(m) === 'Q1'), 'and not written');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// The turn head was set only after the turn's store read, but `runningTraceId` — which is what admits a
// parallel message — before it. One arriving during that read was admitted with no head: no framing, and a
// copy cut nowhere.
test('a parallel message arriving while the next turn reads its session is cut and framed', { timeout: 10000 }, async () => {
  const read = oneShot();
  const { sid, seen, started, release, runner } = setup(Promise.resolve(), undefined, undefined, undefined, { get: read.hold });

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const collector = watch(main, []);
  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('next'), provider: 'fake', principal });
  read.arm();
  release.open();
  await read.reached;     // 'do it' has committed; 'next' is dequeued and reading its session
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  read.release();
  await collector;

  const parCall = seen.parallel[0]!;
  assert.ok(!parCall.some(m => m.role === 'user' && textOf(m) === 'next'), 'the running turn is not in the copy');
  assert.ok(parCall.some(m => m.role === 'assistant' && textOf(m) === 'main done'), 'the completed turn is');
  assert.ok(textOf(parCall.findLast(m => m.role === 'user')!).includes('<running-request>\nnext\n</running-request>'), 'framed with the running request');
});

// The same window for a redo, whose head (the user message its retraction kept) was likewise found only by
// that read.
test('a parallel message arriving while a redo reads its session is cut and framed', { timeout: 10000 }, async () => {
  const read = oneShot();
  const hooks = new HookRegistry();
  let retracted = false;
  hooks.register({ on: 'followup', pluginName: 'retractor', handler: async () => {
    if (retracted) return {};
    retracted = true;
    read.arm();           // the next read is the redo's: the retraction is written just after this returns
    return { retractAndRerun: {} };
  } });
  const { sid, seen, release, runner } = setup(Promise.resolve(), hooks, undefined, undefined, { get: read.hold });
  release.open();

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const collector = watch(main, []);
  await read.reached;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  read.release();
  await collector;

  const parCall = seen.parallel[0]!;
  assert.ok(!parCall.some(m => m.role === 'user' && textOf(m) === 'do it'), 'the turn being re-run is not in the copy');
  assert.ok(textOf(parCall.findLast(m => m.role === 'user')!).includes('<running-request>\ndo it\n</running-request>'), 'framed with the request being re-run');
});

// A parallel turn's whole span crosses back, not only its final text. The session is the only record of
// what ran once the live stream is gone: with the answer alone, a tool call a parallel turn genuinely
// made reads back as fabricated — `determine_provenance` finds no invocation and vetoes a truthful
// report. So the span is persisted, trimmed to the last point at which every tool-call has its result.
test('a parallel turn merges its whole span — thinking, tool calls and their results', { timeout: 10000 }, async () => {
  const session = createSession();
  const store   = memStore(session);
  const seen    = { main: [] as Message[][], parallel: [] as Message[][] };
  const started = gate();
  const release = gate();

  const quick: Tool = {
    name: 'quick', description: 'answers at once', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () { yield { type: 'result' as const, value: { temp: 17 } }; })(); } },
  };
  const tools = toolRegistry(slowTool(started.open, release.wait));
  tools.register(quick);

  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      const lastUser   = textOf(messages.findLast(m => m.role === 'user') ?? { content: [] });
      const isParallel = lastUser.startsWith('Q');
      (isParallel ? seen.parallel : seen.main).push(messages);
      const afterTool = messages[messages.length - 1]?.role === 'tool';
      return (async function* () {
        if (isParallel && !afterTool) {
          yield { type: 'thinking-block', thinking: 'which tool', signature: 'sig-1' };
          yield { type: 'tool-call', id: 'q1', name: 'quick', input: {} };
        } else if (isParallel) {
          yield { type: 'text-delta', delta: '17C' };
        } else if (afterTool) {
          yield { type: 'text-delta', delta: 'main done' };
        } else {
          yield { type: 'tool-call', id: 'c1', name: 'slow', input: {} };
        }
        yield { type: 'done' };
      })();
    },
  };
  const runner = createSessionRunner({
    store, tools,
    resolveProvider: async () => ({ adapter, config }),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });

  const main = await runner.open({ sessionId: session.id, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  await runner.open({ sessionId: session.id, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(session.id).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();
  await collector;

  const final = (await store.get(session.id))!;
  assert.deepEqual(final.messages.map(m => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant'],
    'the parallel span sits whole ahead of the turn it ran beside');

  const call = final.messages[1]!.content.find(c => c.type === 'tool-call');
  assert.ok(call && call.type === 'tool-call' && call.name === 'quick', 'the tool call it made is in the history');
  assert.ok(final.messages[1]!.content.some(c => c.type === 'thinking' && c.signature === 'sig-1'),
    'and its thinking, verbatim');
  const result = final.messages[2]!.content.find(c => c.type === 'tool-result');
  assert.ok(result && result.type === 'tool-result' && result.id === 'q1', 'paired with its result');
  assert.deepEqual((result as { result?: unknown }).result, { temp: 17 }, 'carrying what the tool returned');
  assert.equal(textOf(final.messages[3]!), '17C', 'and the reply after it');

  // The running turn took the span into its own copy, in order, ahead of its own request.
  const next = seen.main[1]!;
  assert.deepEqual(next.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool'],
    'the running turn sees the span, not just the answer');
});

// A parallel turn stopped between rounds has done real work — a tool call and its result — and no reply.
// The span crosses back whole, trimmed to what is paired, and the note closes it on an assistant message
// so the placement still alternates ahead of the turn it ran beside.
test('a parallel turn stopped after a tool result keeps the round and notes the missing reply', { timeout: 10000 }, async () => {
  const session = createSession();
  const store   = memStore(session);
  const started = gate();
  const release = gate();
  let stopPar: () => void = () => {};

  const tools = toolRegistry(slowTool(started.open, release.wait));
  tools.register({
    name: 'parquick', description: 'answers, then the turn is stopped', inputSchema: { type: 'object' },
    executor: { execute() { return (async function* () {
      yield { type: 'result' as const, value: { temp: 17 } };
      stopPar();   // lands between rounds: the tool message is committed, the next provider call is not
    })(); } },
  });

  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      const isParallel = textOf(messages.findLast(m => m.role === 'user') ?? { content: [] }).startsWith('Q');
      const afterTool  = messages[messages.length - 1]?.role === 'tool';
      return (async function* () {
        if (isParallel && !afterTool) yield { type: 'tool-call', id: 'p1', name: 'parquick', input: {} };
        else if (isParallel)          yield { type: 'text-delta', delta: 'never reached' };
        else if (afterTool)           yield { type: 'text-delta', delta: 'main done' };
        else                          yield { type: 'tool-call', id: 'c1', name: 'slow', input: {} };
        yield { type: 'done' };
      })();
    },
  };
  const runner = createSessionRunner({
    store, tools,
    resolveProvider: async () => ({ adapter, config }),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });

  const main = await runner.open({ sessionId: session.id, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  const par = await runner.open({ sessionId: session.id, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  stopPar = () => runner.abortParallel(session.id, par.traceId);
  while (runner.status(session.id).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();
  await collector;

  const final = (await store.get(session.id))!;
  assert.deepEqual(final.messages.map(m => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool', 'assistant'],
    'the tool round it completed is kept');
  assert.ok(final.messages[2]!.content.some(c => c.type === 'tool-result' && c.id === 'p1'), 'with its result');
  assert.match(textOf(final.messages[3]!), /^\(No reply —/, 'and a note where the reply would have been');
});

// A parallel turn is an ordinary turn on a nested runner that shares this one's hooks, so its triggers
// run on it — and the write-back is read only once that runner has idled, which is after `followup` and
// after anything `followup` enqueued. So what crosses back is the turn's SETTLED history: a retraction
// marker and the redo's answer, not the response the retract superseded.
test('a parallel turn obeys its own triggers, and merges what they settled on', { timeout: 10000 }, async () => {
  const hooks = new HookRegistry();
  let retracted = 0;
  hooks.register({ on: 'followup', pluginName: 'retract-once', handler: ctx => {
    // Only the parallel turn's, and only its first pass: the redo must be allowed to stand.
    const head = ctx.session.messages.findLast(m => m.role === 'user');
    if (head === undefined || !textOf(head).startsWith('Q') || retracted++ > 0) return {};
    return { retractAndRerun: { context: [{ type: 'text', text: 'try again' }] } };
  } });
  const { sid, store, seen, started, release, runner } = setup(Promise.resolve(), hooks);

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();
  await collector;

  assert.equal(retracted, 2, 'the hook saw the parallel turn twice — the original and its redo');
  assert.ok(seen.parallel[1]!.some(m => textOf(m).includes('try again')), 'the redo ran with the injected context');

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => m.role).slice(0, 4), ['user', 'marker', 'assistant', 'user'],
    'the retraction marker and the redo cross back, ahead of the turn it ran beside');
  const marker = final.messages[1]!.content.find(c => c.type === 'marker');
  assert.ok(marker && marker.type === 'marker' && marker.creator === 'matbot-retraction',
    'the retraction is in the shared history, not left behind in the copy');
  assert.equal(textOf(final.messages[2]!), 'A', 'and the answer is the redo\'s, written once');
});

// The other two trigger surfaces. A `followup` resubmit enqueues a robo turn on the nested runner, so it
// is part of the span by the time the runner idles. And a `contextual` correction is folded DURABLY onto
// the turn's head — which the write-back used to overwrite with the content as submitted, so the
// correction informed the answer and then vanished from the history the answer sits in.
test('a parallel turn merges a followup resubmit, and keeps a durable fold on its head', { timeout: 10000 }, async () => {
  const hooks = new HookRegistry();
  let followed = 0;
  hooks.register({ on: 'screen', pluginName: 'contextualise', handler: ctx => {
    const head = ctx.session.messages.findLast(m => m.role === 'user');
    if (head === undefined || !textOf(head).startsWith('Q')) return {};
    return { durable: [{ type: 'text', text: 'noted durably', origin: 'robo' }] };
  } });
  hooks.register({ on: 'followup', pluginName: 'follow-once', handler: ctx => {
    const head = ctx.session.messages.findLast(m => m.role === 'user');
    if (head === undefined || !textOf(head).startsWith('Q') || followed++ > 0) return {};
    return { resubmit: { content: [{ type: 'text', text: 'Q-again', origin: 'robo' }] } };
  } });
  const { sid, store, started, release, runner } = setup(Promise.resolve(), hooks);

  const main = await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('do it'), provider: 'fake', principal });
  const events: PipelineEvent[] = [];
  const collector = watch(main, events);

  await started.wait;
  await runner.open({ sessionId: sid, signal: new AbortController().signal, content: submit('Q'), provider: 'fake', principal, mode: 'parallel' });
  while (runner.status(sid).parallel > 0) await new Promise(r => setImmediate(r));
  release.open();
  await collector;

  const final = (await store.get(sid))!;
  assert.deepEqual(final.messages.map(m => m.role).slice(0, 5), ['user', 'assistant', 'user', 'assistant', 'user'],
    'the robo turn the followup enqueued crosses back with the rest of the span');
  assert.ok(textOf(final.messages[2]!).startsWith('Q-again'), 'as its own robo-user message');
  const head = final.messages[0]!.content;
  assert.ok(head.some(c => c.type === 'text' && c.text === 'noted durably'), 'the durable fold survived the write-back');
  assert.ok(!head.some(c => c.type === 'text' && c.text.includes('<running-request>')), 'and the framing did not');
});
