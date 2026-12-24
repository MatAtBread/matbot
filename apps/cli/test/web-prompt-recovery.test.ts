import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import {
  createSession, installPrincipalCarrier, createNotifier, type Session, type Store, type Tool, type ToolRegistry,
  type ProviderAdapter, type ProviderConfig, type CompletionEvent, type FormField, type Vault,
} from '@matatbread/matbot-plugin-api';
import { createWebServer } from '../../../plugins/frontend/web/src/server.js';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// Raising a prompt is ONE fire-and-forget SSE write, so it used to be lost outright whenever the
// session had no live stream at that instant — the user on another conversation, a reloading tab, or a
// socket killed by sleep that nobody had reaped. The turn then parked forever with no prompt anywhere
// on screen, and the "no viewers left" release answered it with the field's DEFAULT, which is an answer
// nobody gave. A prompt is state, not an event: it stays true until answered, so it is parked and
// re-sent to every stream that connects while it is outstanding.
//
// The same gap read the other way round is a turn that "never completes": a stream replays the RUNNING
// turn and nothing else, so one that began and ended during the gap is never mentioned again. That half
// is the client's to reconcile (`stream-resumed` → re-read committed history); what the server owes it
// is a heartbeat, so the drop is detectable at all.

const prompted: string[] = [];
let releaseTool: () => void = () => {};

const confirmTool: Tool = {
  name: 'confirm_install',
  description: 'asks the user out of band',
  inputSchema: { type: 'object', properties: {} },
  executor: {
    async *execute(_input, ctx) {
      const field: FormField = { name: 'confirm', label: 'Install plugin "x"?', type: 'confirm', default: 'no' };
      prompted.push(await ctx.prompt(field));
      yield { type: 'result', value: 'installed' };
    },
  },
};

const slowTool: Tool = {
  name: 'slow',
  description: 'the quiet middle of a long turn',
  inputSchema: { type: 'object', properties: {} },
  executor: {
    async *execute() {
      await new Promise<void>(r => { releaseTool = r; });
      yield { type: 'result', value: 'done' };
    },
  },
};

/** `pick` chooses which tool a turn calls from its submission's text; by default, the first. */
function boot(tool: Tool | Tool[], pick?: (text: string) => string) {
  const session = createSession();
  const docs = new Map<string, Session>([[session.id, session]]);
  const store = {
    get:    async (id: string) => docs.get(id) ?? null,
    set:    async (id: string, v: Session) => { docs.set(id, v); },
    cas:    async (id: string, _v: string, next: Session) => { docs.set(id, next); return { ok: true, doc: next }; },
    delete: async (id: string) => { docs.delete(id); },
  } as unknown as Store<Session>;

  const tools = Array.isArray(tool) ? tool : [tool];
  const registry = {
    register: () => {}, unregister: () => {},
    resolve: (n: string) => tools.find(t => t.name === n) ?? null,
    list: () => tools, has: (n: string) => tools.some(t => t.name === n),
  } as unknown as ToolRegistry;

  // By the history rather than a round count, so two turns at once (a parallel one) each get their own.
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      // Markers are the adapter's to elide, and a fake adapter sees them.
      const answered = messages.filter(m => m.role !== 'marker').at(-1)?.content.some(c => c.type === 'tool-result') ?? false;
      const asked = messages.findLast(m => m.role === 'user')?.content
        .map(c => c.type === 'text' ? c.text : '').join(' ') ?? '';
      const name = pick?.(asked) ?? tools[0]!.name;
      return (async function* () {
        if (!answered) yield { type: 'tool-call', id: `c-${name}`, name, input: {} };
        else           yield { type: 'text-delta', delta: 'the answer' };
        yield { type: 'done' };
      })();
    },
  };
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  // One notifier, as a machine has: the runner announces each busy edge on it, and the server pushes them.
  const notifier = createNotifier();
  const run = createSessionRunner({
    store, resolveProvider: async () => ({ adapter, config }), tools: registry, notifier: () => notifier,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
  });
  const web = createWebServer({
    store, run, notifier, tools: registry, heartbeatMs: 60,
    vault: { resolve: async (v: string) => v } as unknown as Vault,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
  });
  return { session, store, web, run };
}

/** One browser's persistent per-session stream, recording the event names it receives. */
function attach(base: string, sid: string) {
  const ac = new AbortController();
  const seen: string[] = [];
  const frames: string[] = [];
  const ready = (async () => {
    const res = await fetch(`${base}/events/sessions/${sid}`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    void (async () => {
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            frames.push(frame);
            const name = /^event: (.*)$/m.exec(frame)?.[1];
            if (name !== undefined) seen.push(name);
          }
        }
      } catch { /* aborted */ }
    })();
  })();
  return { ac, seen, frames, ready };
}

const settle = (ms = 400): Promise<void> => new Promise(r => setTimeout(r, ms));

async function serve(tool: Tool | Tool[], pick?: (text: string) => string) {
  const b = boot(tool, pick);
  await new Promise<void>(r => b.web.server.listen(0, '127.0.0.1', r));
  const port = (b.web.server.address() as { port: number }).port;
  return { ...b, base: `http://127.0.0.1:${port}` };
}

const submit = (base: string, sid: string): Promise<Response> =>
  fetch(`${base}/sessions/${sid}/submit`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content: 'go', provider: 'fake', concatQueue: true, mode: 'auto' }),
  });

test('a prompt raised with no stream attached is delivered to the next one', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, base, web } = await serve(confirmTool);
  try {
    // Nobody is looking at this conversation when the tool asks.
    assert.equal((await submit(base, session.id)).status, 200);
    await settle();
    assert.deepEqual(prompted, [], 'nothing may answer on the user\'s behalf');

    // The user opens the conversation. The outstanding question is put to them.
    const tab = attach(base, session.id);
    await tab.ready;
    await settle();
    assert.ok(tab.seen.includes('prompt'), `expected the parked prompt; saw ${tab.seen.join(', ')}`);
    assert.match(tab.frames.find(f => f.startsWith('event: prompt'))!, /Install plugin/);

    await fetch(`${base}/sessions/${session.id}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 'yes' }) });
    await settle();
    assert.deepEqual(prompted, ['yes']);
    tab.ac.abort();
  } finally { await web.close(); }
});

test('a reload while a prompt is parked re-delivers it, and answers nothing itself', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, base, web } = await serve(confirmTool);
  try {
    // Two connections, so the server still counts the session as viewed after one goes: a second tab,
    // or the dead socket that made this unrecoverable in the first place.
    const zombie = attach(base, session.id);
    const tab    = attach(base, session.id);
    await zombie.ready; await tab.ready;

    await submit(base, session.id);
    await settle();
    assert.ok(tab.seen.includes('prompt'));

    tab.ac.abort();                       // the tab reloads
    await settle(200);
    assert.deepEqual(prompted, [], 'a viewer going away is not a decision');

    const reloaded = attach(base, session.id);
    await reloaded.ready;
    await settle();
    assert.ok(reloaded.seen.includes('prompt'), `reloaded tab must see the question; saw ${reloaded.seen.join(', ')}`);

    await fetch(`${base}/sessions/${session.id}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 'yes' }) });
    await settle();
    assert.deepEqual(prompted, ['yes']);
    reloaded.ac.abort(); zombie.ac.abort();
  } finally { await web.close(); }
});

test('abandoning a session cancels its prompt rather than answering it', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, store, base, web } = await serve(confirmTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    await submit(base, session.id);
    await settle();
    assert.ok(tab.seen.includes('prompt'));

    // Giving up is the one thing the user unambiguously did.
    await fetch(`${base}/sessions/${session.id}/abort`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    await settle();
    assert.deepEqual(prompted, [], 'a cancel is not an answer');
    const saved = await store.get(session.id);
    const results = saved!.messages.flatMap(m => m.content.filter(c => c.type === 'tool-result'));
    assert.ok(results.length > 0, 'the tool call is closed out');
    assert.ok(results.every(r => r.isError), 'as an error, not as though the default had been chosen');
    assert.doesNotMatch(JSON.stringify(results), /installed/, 'and the install did not happen');
    tab.ac.abort();
  } finally { await web.close(); }
});

test('the per-session stream heartbeats, so a dead socket is detectable', { timeout: 20000 }, async () => {
  const { session, base, web } = await serve(slowTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    await submit(base, session.id);
    await settle();
    // The comment written at open must not be the only traffic. Without a periodic one, neither end can
    // tell a quiet stream from a dead one: the server goes on reporting successful writes into a zombie
    // (which is how a prompt is lost), and the client's `reader.read()` stays pending, so its reconnect
    // loop never runs. This turn is parked in a tool, so a beat here is a beat with nothing else to send.
    const beats = () => tab.frames.filter(f => f.startsWith(': hb')).length;
    assert.ok(beats() >= 2, `expected keep-alive traffic on an idle stream, got ${beats()} beat(s)`);
    // The global stream carries session-busy and every notification; a zombie there freezes every panel.
    const globalTab = await fetch(`${base}/events`);
    const reader = globalTab.body!.getReader();
    const dec = new TextDecoder();
    let globalBuf = '';
    const readUntilBeat = async () => {
      for (let i = 0; i < 40; i++) {
        const { value, done } = await reader.read();
        if (done) break;
        globalBuf += dec.decode(value, { stream: true });
        if (globalBuf.split(': hb').length - 1 >= 2) return true;
      }
      return false;
    };
    assert.ok(await readUntilBeat(), 'GET /events must heartbeat too');
    await reader.cancel().catch(() => {});
    releaseTool();
    await settle();
    tab.ac.abort();
  } finally { await web.close(); }
});

type Status = { sessionId: string; busy: boolean; prompting: boolean };
/** The global stream's `session-busy` changes in arrival order, and apart from them the snapshot it opens with. */
function attachStatus(base: string) {
  const ac = new AbortController();
  const statuses: Status[] = [];
  const snapshots: Status[][] = [];
  const ready = (async () => {
    const res = await fetch(`${base}/events`, { signal: ac.signal });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    void (async () => {
      let buf = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) !== -1) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            if (!frame.startsWith('event: session-busy')) continue;
            const data = JSON.parse(/^data: (.*)$/m.exec(frame)![1]!) as Status | { snapshot: Status[] };
            if ('snapshot' in data) snapshots.push(data.snapshot); else statuses.push(data);
          }
        }
      } catch { /* aborted */ }
    })();
  })();
  return { ac, statuses, snapshots, ready };
}

test('the sidebar status says a session is waiting on the user, and stops saying so once answered', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, base, web } = await serve(confirmTool);
  try {
    // Nobody is viewing the conversation — the case the sidebar is for.
    const sidebar = attachStatus(base);
    await sidebar.ready;
    await submit(base, session.id);
    await settle();
    assert.deepEqual(sidebar.statuses.at(-1), { sessionId: session.id, busy: true, prompting: true });

    // A sidebar opened after the question was asked is told too, in the snapshot it opens with.
    const late = attachStatus(base);
    await late.ready;
    await settle(100);
    assert.deepEqual(late.snapshots, [[{ sessionId: session.id, busy: true, prompting: true }]]);
    assert.deepEqual(late.statuses, []);

    await fetch(`${base}/sessions/${session.id}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer: 'yes' }) });
    await settle();
    assert.deepEqual(prompted, ['yes']);
    assert.ok(sidebar.statuses.every(s => s.sessionId === session.id));
    assert.equal(sidebar.statuses.at(-1)!.prompting, false);
    assert.equal(sidebar.statuses.at(-1)!.busy, false);
    sidebar.ac.abort(); late.ac.abort();
  } finally { await web.close(); }
});

test('cancelling a parked prompt clears the waiting status', { timeout: 20000 }, async () => {
  const { session, base, web } = await serve(confirmTool);
  try {
    const sidebar = attachStatus(base);
    await sidebar.ready;
    await submit(base, session.id);
    await settle();
    assert.equal(sidebar.statuses.at(-1)!.prompting, true);

    await fetch(`${base}/sessions/${session.id}/abort`, { method: 'POST', headers: { 'content-type': 'application/json' } });
    await settle();
    assert.deepEqual(sidebar.statuses.at(-1), { sessionId: session.id, busy: false, prompting: false });
    sidebar.ac.abort();
  } finally { await web.close(); }
});

// One turn asking twice at once — a body awaiting two gated `fetch`es together, parallel tool calls, a
// parallel turn. The server held ONE prompt per session, so the second overwrote the first, whose promise
// then never settled, and the turn waited on it for ever. They queue now, shown one at a time.
const both: string[][] = [];
const twiceTool: Tool = {
  name: 'ask_twice',
  description: 'asks two questions concurrently',
  inputSchema: { type: 'object', properties: {} },
  executor: {
    async *execute(_input, ctx) {
      const ask = (label: string) => ctx.prompt({ name: 'q', label, type: 'confirm', default: 'no' });
      const settled = await Promise.allSettled([ask('Reach first.example?'), ask('Reach second.example?')]);
      both.push(settled.map(s => s.status === 'fulfilled' ? s.value : 'cancelled'));
      yield { type: 'result', value: 'asked' };
    },
  },
};

const promptsIn = (frames: string[]) => frames
  .filter(f => f.startsWith('event: prompt\n'))
  .map(f => JSON.parse(/^data: (.*)$/m.exec(f)![1]!) as { promptId: string; question: string });
const answer = (base: string, sid: string, body: object): Promise<Response> =>
  fetch(`${base}/sessions/${sid}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('two prompts at once are both answered, one shown at a time, and the turn completes', { timeout: 20000 }, async () => {
  both.length = 0;
  const { session, base, web } = await serve(twiceTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    await submit(base, session.id);
    await settle();
    const [first, ...rest] = promptsIn(tab.frames);
    assert.match(first!.question, /first\.example/);
    assert.equal(rest.length, 0, 'the second waits until the first is settled');

    // A tab opening now is shown the same one question.
    const late = attach(base, session.id);
    await late.ready;
    await settle(100);
    assert.deepEqual(promptsIn(late.frames).map(p => p.promptId), [first!.promptId]);

    assert.equal((await answer(base, session.id, { promptId: first!.promptId, answer: 'no' })).status, 200);
    await settle();
    const second = promptsIn(tab.frames)[1]!;
    assert.match(second.question, /second\.example/);

    // The other tab's late answer to the FIRST question must not land on the second.
    assert.equal((await answer(base, session.id, { promptId: first!.promptId, answer: 'yes' })).status, 409);
    await settle(100);
    assert.deepEqual(both, [], 'still waiting on the second question');

    assert.equal((await answer(base, session.id, { promptId: second.promptId, answer: 'no' })).status, 200);
    await settle();
    assert.deepEqual(both, [['no', 'no']]);
    tab.ac.abort(); late.ac.abort();
  } finally { await web.close(); }
});

test('cancelling one of a turn\'s prompts cancels the rest, so nothing is left waiting', { timeout: 20000 }, async () => {
  both.length = 0;
  const { session, base, web } = await serve(twiceTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    await submit(base, session.id);
    await settle();
    const [first] = promptsIn(tab.frames);
    await answer(base, session.id, { promptId: first!.promptId, cancel: true });
    await settle();
    assert.equal(promptsIn(tab.frames).length, 1, 'the queued prompt is cancelled, never shown');
    assert.deepEqual(both, [['cancelled', 'cancelled']]);
    tab.ac.abort();
  } finally { await web.close(); }
});

// A tool — or a function body — can ask without waiting for the answer (a `fetch` nobody awaits), and its
// turn then ends with the question still parked. Queued, it would sit at the head for good and hold every
// later turn's prompts behind it. A turn that has ended waits on nothing, so its prompts go with it.
const strayTool: Tool = {
  name: 'ask_and_leave',
  description: 'raises a prompt and does not wait for it',
  inputSchema: { type: 'object', properties: {} },
  executor: {
    async *execute(_input, ctx) {
      ctx.prompt({ name: 'q', label: 'Reach stray.example?', type: 'confirm', default: 'no' }).then(a => both.push([a]), () => both.push(['cancelled']));
      yield { type: 'result', value: 'left' };
    },
  },
};

test('a prompt nobody waits on is released when its turn ends', { timeout: 20000 }, async () => {
  both.length = 0;
  const { session, base, web } = await serve(strayTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    await submit(base, session.id);
    await settle();
    assert.equal(promptsIn(tab.frames).length, 1);
    assert.ok(tab.seen.includes('prompt-resolved'), `the dialog is retired; saw ${tab.seen.join(', ')}`);
    assert.deepEqual(both, [['cancelled']], 'cancelled, never answered with its default');
    assert.equal((await answer(base, session.id, { answer: 'yes' })).status, 409, 'nothing is left at the head of the queue');
    tab.ac.abort();
  } finally { await web.close(); }
});

// A parallel turn shares its session, so its prompts queue with the running turn's — and giving up on
// one used to `cancelTurn` the SESSION, stopping the turn it was asked beside rather than its own.
test('cancelling a parallel turn\'s prompt stops that turn, not the one it runs beside', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, store, base, web, run } = await serve([slowTool, confirmTool], text => text.includes('side') ? confirmTool.name : slowTool.name);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    const { traceId: main } = await (await submit(base, session.id)).json() as { traceId: string };
    await settle();
    await fetch(`${base}/sessions/${session.id}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'side', provider: 'fake', mode: 'parallel' }),
    });
    await settle();
    assert.equal(run.status(session.id).parallel, 1);
    const [asked] = promptsIn(tab.frames);
    assert.ok(asked, 'the parallel turn is asking');

    assert.equal((await answer(base, session.id, { promptId: asked.promptId, cancel: true })).status, 200);
    await settle();
    assert.equal(run.status(session.id).parallel, 0);

    releaseTool();
    await settle();
    const ended = tab.frames.filter(f => f.startsWith('event: aborted\n'))
      .map(f => (JSON.parse(/^data: (.*)$/m.exec(f)![1]!) as { traceId?: string }).traceId);
    assert.ok(!ended.includes(main), 'the turn it ran beside was not stopped');
    const texts = (await store.get(session.id))?.messages.flatMap(m => m.content.map(c => c.type === 'text' ? c.text : '')) ?? [];
    assert.ok(texts.some(t => t.startsWith('(No reply') && t.includes('was stopped')), 'the parallel turn was');
    assert.ok(texts.includes('the answer'), 'and the running turn still answers');
    tab.ac.abort();
  } finally { await web.close(); }
});

// A person's Stop ends the running turn and the queue, and leaves the turns beside the session running —
// a detached one is long by design — so it leaves their questions standing too.
test('Stop cancels the running turn\'s prompt and leaves a parallel turn and its prompt', { timeout: 20000 }, async () => {
  prompted.length = 0;
  const { session, base, web, run } = await serve(confirmTool);
  try {
    const tab = attach(base, session.id);
    await tab.ready;
    const { traceId: main } = await (await submit(base, session.id)).json() as { traceId: string };
    await settle();
    const { traceId: side } = await (await fetch(`${base}/sessions/${session.id}/submit`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'side', provider: 'fake', mode: 'parallel' }),
    })).json() as { traceId: string };
    await settle();
    assert.equal(run.status(session.id).parallel, 1);

    assert.equal((await fetch(`${base}/sessions/${session.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    await settle();
    const ended = tab.frames.filter(f => f.startsWith('event: aborted\n'))
      .map(f => (JSON.parse(/^data: (.*)$/m.exec(f)![1]!) as { traceId?: string }).traceId);
    assert.ok(ended.includes(main), 'the running turn was stopped');
    assert.ok(!ended.includes(side), 'the parallel turn was not');
    assert.equal(run.status(session.id).parallel, 1);

    // Its question is still the one shown, and still answerable.
    const asked = (promptsIn(tab.frames) as Array<{ promptId: string; traceId?: string }>).findLast(p => p.traceId === side);
    assert.ok(asked, 'the parallel turn is still asking');
    assert.equal((await answer(base, session.id, { promptId: asked.promptId, answer: 'yes' })).status, 200);
    await settle();
    assert.deepEqual(prompted, ['yes'], 'only the parallel turn\'s question was answered; the running turn\'s was cancelled');
    assert.equal(run.status(session.id).busy, false);
    tab.ac.abort();
  } finally { await web.close(); }
});

// A detached turn's work is placed after its terminal, and only then is the session idle: the status stream
// ends on that, the runner's own edge.
test('a detached turn that settles leaves the session idle on the status stream', { timeout: 20000 }, async () => {
  const { session, base, web, run } = await serve(slowTool);
  try {
    const status = attachStatus(base);
    await status.ready;
    await submit(base, session.id);
    await settle(100);
    run.detach(session.id, { resultDetail: 'conclusion' });
    releaseTool();
    await settle();
    assert.equal(run.status(session.id).busy, false);
    assert.deepEqual(status.statuses.map(s => s.busy), [true, false]);
    status.ac.abort();
  } finally { await web.close(); }
});

// A page marks the session it shows as read, which is a write of the session. It is no turn: the page was
// told busy by its own write, mid-write, and nothing followed to say otherwise.
test('a write of the session is no busy period', { timeout: 20000 }, async () => {
  const { session, base, web, run, store } = await serve(slowTool);
  try {
    const status = attachStatus(base);
    await status.ready;
    let writing = (): void => {};
    const write = run.write(session.id, async () => {
      await new Promise<void>(r => { writing = r; });
      const cur = (await store.get(session.id))!;
      await store.set(session.id, { ...cur, title: 'read' });
      return true;
    }, 'lost');
    await settle(100);
    assert.equal(run.status(session.id).busy, false);
    writing();
    await write.done;
    await settle(100);
    assert.deepEqual(status.statuses, []);
    status.ac.abort();
  } finally { await web.close(); }
});

// The server once told of a busy period only when it had started it, by watching the submission's events. A
// turn started any other way (a tool's robo-submit, a job's append) made the session busy and idle unseen.
test('a turn this frontend did not start is pushed busy, then idle', { timeout: 20000 }, async () => {
  const { session, base, web, run } = await serve(slowTool);
  try {
    const status = attachStatus(base);
    await status.ready;
    await run.open({
      sessionId: session.id, signal: new AbortController().signal, content: [{ type: 'text', text: 'go' }],
      provider: 'fake', principal: { id: 'job', type: 'user' },
    });
    await settle(100);
    assert.deepEqual(status.statuses, [{ sessionId: session.id, busy: true, prompting: false }]);
    releaseTool();
    await settle();
    assert.deepEqual(status.statuses.map(s => s.busy), [true, false]);
    status.ac.abort();
  } finally { await web.close(); }
});
