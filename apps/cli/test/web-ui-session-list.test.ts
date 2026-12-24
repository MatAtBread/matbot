import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { createSession, type Session, type Store, type ToolContext } from '@matatbread/matbot-plugin-api';
import { makeSessionTools } from '@matatbread/matbot-sessions';

// The sidebar re-reads the session that changed and replaces its row. The whole list is read when what
// changed is unknown, and the two never overlap, or a list asked for earlier would undo a row read later.

test('list with sessionIds reads those sessions and no others', async () => {
  const docs = new Map<string, Session>();
  for (const [id, updatedAt, status] of [['a', '1', 'active'], ['b', '3', 'active'], ['c', '2', 'archived'], ['d', '4', 'active']] as const) {
    docs.set(id, { ...createSession({ title: id }), id, updatedAt, status });
  }
  const read: string[] = [];
  const store = {
    get:   async (id: string) => { read.push(id); return docs.get(id) ?? null; },
    query: async () => { throw new Error('read every session'); },
  } as unknown as Store<Session>;
  const tool = makeSessionTools(store).find(t => t.name === 'session_action')!;
  const list = async (input: object) => {
    for await (const ev of tool.executor.execute({ action: 'list', ...input }, {} as ToolContext)) {
      if (ev.type === 'result') return (ev.value as Array<{ id: string }>).map(s => s.id);
      if (ev.type === 'error') return ev.message;
    }
    return undefined;
  };
  assert.deepEqual(await list({ sessionIds: ['a', 'b', 'c', 'gone', 'a'] }), ['b', 'a']);
  assert.deepEqual(read, ['a', 'b', 'c', 'gone']);
  assert.deepEqual(await list({ sessionIds: ['a', 'c'], includeArchived: true }), ['c', 'a']);
  assert.deepEqual(await list({ sessionIds: [] }), []);
  assert.match(String(await list({ sessionIds: 'a' })), /must be an array/);
});

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const from = source.indexOf('/** The sessions named, or every one;'), to = source.indexOf('\n}\n', source.indexOf('function refreshSessions(')) + 3;
assert.ok(from > 0 && to > from, 'found in app.js');

type Row = { id: string; updatedAt: string };
const row = (id: string, updatedAt: string): Row => ({ id, updatedAt });

// `calls` is what was asked of the server, in order: the ids, or 'all'. `answer` stands in for the server.
function sidebar(answer: (ids: string[] | undefined) => Row[] | Promise<Row[]>) {
  const calls: Array<string[] | 'all'> = [], drawn: string[][] = [];
  const ctx = createContext({
    setTimeout, sessionsBanner: { style: {} }, profilesActive: false, sessionOwners: {},
    callTool: async (_: string, { sessionIds }: { sessionIds?: string[] }) => {
      calls.push(sessionIds ? [...sessionIds] : 'all');
      return answer(sessionIds);
    },
    renderSessions: (rows: Row[]) => { drawn.push(Array.from(rows, r => r.id)); },
  });
  runInContext(`${source.slice(from, to)}\nthis.refresh = refreshSessions;`, ctx);
  const refresh = ctx.refresh as (id?: string, delay?: number) => Promise<Row[]>;
  return { calls, drawn, refresh: (id?: string) => refresh(id, 1) };
}

test('a change to one session reads that one, and moves, adds or removes its row', async () => {
  let rows = [row('a', '3'), row('b', '2'), row('c', '1')];
  const ui = sidebar(ids => rows.filter(r => !ids || ids.includes(r.id)));
  await ui.refresh();
  rows = [row('a', '3'), row('b', '2'), row('c', '4')];
  await ui.refresh('c');
  rows = [row('a', '3'), row('c', '4'), row('d', '5')];
  const [listed] = await Promise.all([ui.refresh('b'), ui.refresh('d'), ui.refresh('d')]);
  assert.deepEqual(ui.calls, ['all', ['c'], ['b', 'd']]);
  assert.deepEqual(ui.drawn, [['a', 'b', 'c'], ['c', 'a', 'b'], ['d', 'c', 'a']]);
  assert.equal(listed!.length, 3, 'and whoever asked gets the whole list');
});

test('one whole-list request makes the read it joins a whole one', async () => {
  const ui = sidebar(() => [row('a', '1')]);
  await ui.refresh();
  await Promise.all([ui.refresh('a'), ui.refresh()]);
  assert.deepEqual(ui.calls, ['all', 'all']);
});

test('a row that changes while the whole list is being read is read after it', async () => {
  let release!: (rows: Row[]) => void;
  const slow = new Promise<Row[]>(resolve => { release = resolve; });
  const ui = sidebar(ids => ids ? [row('a', '9')] : slow);
  const whole = ui.refresh();
  await new Promise(r => setTimeout(r, 20));
  const one = ui.refresh('a');
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(ui.calls, ['all'], 'not alongside it');
  release([row('b', '5'), row('a', '1')]);
  await Promise.all([whole, one]);
  assert.deepEqual(ui.calls, ['all', ['a']]);
  assert.deepEqual(ui.drawn.at(-1), ['a', 'b']);
});

test('after a failure the next read is of everything', async () => {
  let down = false;
  const ui = sidebar(ids => { if (down) throw new Error('down'); return ids ? [row('a', '1')] : [row('a', '1'), row('b', '0')]; });
  await ui.refresh();
  down = true;
  await ui.refresh('a');
  down = false;
  await ui.refresh('a');
  assert.deepEqual(ui.calls, ['all', ['a'], 'all', 'all']);
  assert.deepEqual(ui.drawn.at(-1), ['a', 'b']);
});

test('a sessions plugin that ignores sessionIds costs nothing but the longer answer', async () => {
  const ui = sidebar(() => [row('b', '2'), row('a', '1')]);
  await ui.refresh();
  await ui.refresh('a');
  assert.deepEqual(ui.drawn.at(-1), ['b', 'a']);
});
