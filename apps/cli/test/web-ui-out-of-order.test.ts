import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createSession, type Message, type Session, type Store, type ToolContext, type TurnEntry } from '@matatbread/matbot-plugin-api';
import { makeSessionTools } from '@matatbread/matbot-sessions';
import { clientEvent } from '../../../plugins/frontend/web/src/client-event.js';

// A session's order changes under the page: a parallel or detached turn is placed ahead of one already drawn,
// a retraction removes an answer and puts another under a different traceId, and what a turn spent is written
// after its end. So what the page is sent, and what it keeps, names a message or a turn and never a position.

const msg = (id: string, role: Message['role'], traceId: string, activity?: TurnEntry[]): Message =>
  ({ id, role, traceId, createdAt: '2026-01-01T00:00:00.000Z', content: [{ type: 'text', text: id }], ...(activity ? { activity } : {}) });
const call = (traceId: string, inputTokens: number): TurnEntry =>
  ({ kind: 'call', traceId, provider: 'p', usage: { inputTokens, outputTokens: 0 } }) as unknown as TurnEntry;

test('a terminal carries its own turn\'s messages wherever they are, and not the session', () => {
  const session: Session = { ...createSession({ title: 'T' }), messages: [
    msg('old', 'user', 'a'), msg('old-reply', 'assistant', 'a'),
    msg('q', 'user', 'par'), msg('q-reply', 'assistant', 'par'),      // placed ahead of the running turn
    msg('ask', 'user', 'main'), msg('answer', 'assistant', 'main'),
    msg('note', 'marker', 'a'), msg('late', 'marker', 'main'),        // markers written after their turn's end
  ] };
  const ev = clientEvent({ type: 'done', session, traceId: 'main' });
  assert.ok(ev.type === 'done');
  assert.equal('session' in ev, false);
  assert.equal(ev.turn.title, 'T');
  assert.deepEqual(ev.turn.messages.map(m => m.id), ['ask', 'answer', 'late']);
  const other = { type: 'text-delta' as const, delta: 'x', traceId: 'main' };
  assert.equal(clientEvent(other), other, 'everything else goes as it is');
});

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const slice = (from: string, to: string): string => {
  const a = source.indexOf(from), b = source.indexOf(to, a);
  assert.ok(a > 0 && b > a, `found in app.js: ${from}`);
  return source.slice(a, b);
};

// `drawn`: the traceIds whose answer is on the page with a footer.
function footers(drawn: string[]) {
  const filled: Array<[string, number]> = [];
  const ctx = createContext({
    document: { querySelector: (sel: string) => drawn.find(t => sel.includes(`data-trace="${t}"`)) ?? null },
    fillTurnFooter: (footer: string, n: number) => { filled.push([footer, n]); },
    usageByProvider: ([m]: [{ activity: Array<{ usage: { inputTokens: number } }> }]) => m.activity.reduce((n, e) => n + e.usage.inputTokens, 0),
  });
  runInContext(`${slice('const turnAccounts = new Map();', '// ── Rendering ──')}
    this.note = noteAccounting; this.of = accountOf; this.fullest = fullestActivity;`, ctx);
  return {
    filled, drawn,
    note:    ctx.note    as (turns: Array<{ traceId: string; activity: TurnEntry[] }>) => void,
    of:      ctx.of      as (traceId: string) => TurnEntry[],
    fullest: ctx.fullest as (head: Message) => TurnEntry[],
  };
}

test('spend that arrives before its turn\'s footer is drawn is there for it', () => {
  const ui = footers([]);
  const activity = [call('t', 5)];
  ui.note([{ traceId: 't', activity }]);
  assert.deepEqual(ui.filled, []);
  assert.equal(ui.of('t'), activity);
  assert.equal(ui.of('unknown').length, 0);
});

test('a retracted turn\'s spend is drawn under the answer that replaced it, and includes both attempts', () => {
  const ui = footers(['redo']);           // the first answer, and its footer, went with the retraction
  const activity = [call('first', 100), call('redo', 200)];
  ui.note([{ traceId: 'first', activity }]);
  assert.deepEqual(ui.filled, [['redo', 300]]);
  assert.equal(ui.of('redo'), activity, 'and is found from the redo\'s `done`, if that is handled later');
});

test('each turn\'s spend goes to its own footer, whatever order the turns are in', () => {
  const ui = footers(['main', 'par']);
  ui.note([{ traceId: 'par', activity: [call('par', 1)] }, { traceId: 'main', activity: [call('main', 2)] }]);
  assert.deepEqual(ui.filled, [['par', 1], ['main', 2]]);
});

test('a re-read that missed a push does not lose it, and one that has more wins', () => {
  const ui = footers([]);
  const one = [call('t', 1)], two = [call('t', 1), call('t', 2)];
  ui.note([{ traceId: 't', activity: two }]);
  assert.equal(ui.fullest(msg('u', 'user', 't', one)), two);
  const three = [...two, call('t', 3)];
  assert.equal(ui.fullest(msg('u', 'user', 't', three)), three);
});

test('the page edits by message id, found by turn when the stream drew it', async () => {
  assert.doesNotMatch(source, /msgIndex/, 'no edit names a position');
  const calls: unknown[] = [];
  const ctx = createContext({
    currentSessionId: 's',
    callTool: async (_n: string, input: unknown) => { calls.push(input); return { messages: [{ index: 3, message: msg('r', 'assistant', 't') }, { index: 2, message: msg('u', 'user', 't') }] }; },
  });
  runInContext(`${slice('async function storedHead(el)', 'async function handleDividerAction')} this.head = storedHead;`, ctx);
  const head = ctx.head as (el: { dataset: Record<string, string> }) => Promise<{ message: Message } | undefined>;
  assert.equal((await head({ dataset: { trace: 't' } }))?.message.id, 'u');
  await head({ dataset: { trace: 't', msgId: 'u' } });
  assert.equal(await head({ dataset: {} }), undefined);
  // Through JSON: the objects are another realm's.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { action: 'messages', sessionId: 's', traceId: 't' }, { action: 'messages', sessionId: 's', messageIds: ['u'] }]);
});

test('session_action messages returns the ones named, each where it is now', async () => {
  let doc: Session = { ...createSession(), messages: [msg('ask', 'user', 'main'), msg('answer', 'assistant', 'main')] };
  const store = { get: async (id: string) => id === doc.id ? doc : null } as unknown as Store<Session>;
  const [tool] = makeSessionTools(store);
  const ask = async (input: object): Promise<unknown> => {
    for await (const ev of tool!.executor.execute({ action: 'messages', sessionId: doc.id, ...input }, {} as ToolContext)) {
      if (ev.type === 'result') return (ev.value as { messages: { index: number; message: Message }[] }).messages.map(m => [m.index, m.message.id]);
      if (ev.type === 'error') throw new Error(ev.message);
    }
    return undefined;
  };
  assert.deepEqual(await ask({ traceId: 'main' }), [[0, 'ask'], [1, 'answer']]);
  doc = { ...doc, messages: [msg('q', 'user', 'par'), msg('a', 'assistant', 'par'), ...doc.messages] };
  assert.deepEqual(await ask({ traceId: 'main' }), [[2, 'ask'], [3, 'answer']]);
  assert.deepEqual(await ask({ messageIds: ['answer', 'gone'] }), [[3, 'answer']]);
  assert.deepEqual(await ask({ messageIds: [] }), []);
  await assert.rejects(ask({}), /one of them/);
  await assert.rejects(ask({ messageIds: ['q'], traceId: 'par' }), /one of them/);
  await assert.rejects(ask({ sessionId: 'nope', traceId: 'x' }), /not found/);
});
