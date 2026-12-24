import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plugin as workspacePlugin } from '../../../plugins/workspace/src/index.js';
import type { MimeType, Tool, ToolContext, ToolEvent } from '../../../plugin-api/src/index.js';
import { MemoryFileStore } from '@matatbread/matbot-plugin-api/storage-base';
import { queryByListing } from '../../../core/src/storage/query-by-listing.js';
import { supplyingProxy } from '../../../core/src/machine/host-machine.js';

// `prefix` is plain text a name begins with. It used to be a whole-segment match (`prefix + '/'`), carried
// over from when the workspace was a directory on disk, so "Pin Coupler" found neither
// "Pin Coupler (4).step" nor "Pin Coupler (4) grip.step" and said so with an empty array —
// indistinguishable from "no such file".

const ENTRIES = [
  { name: 'dream_runs/90m_log.txt', size: 10 },
  { name: 'llm-is-an-alu-v2.md',    size: 20 },
  { name: 'self test.md',           size: 30 },
  { name: 'charts/data.csv',        size: 40 },
  { name: 'charges.md',             size: 50 },
  { name: 'Pin Coupler (4).step',   size: 60 },
  { name: 'Pin Coupler (4) grip.step', size: 70 },
];

// As the machine presents a store: one with no query of its own, and core's supplied over it.
const store = new MemoryFileStore();
const files = supplyingProxy<'FileStore'>(() => store, current => ({ query: q => queryByListing(current, q) }));
for (const e of ENTRIES) {
  await store.put(e.name, 'text/plain' as MimeType, (async function* () { yield new Uint8Array(e.size); })(),
    { namespace: 'workspace', allowed: true, ...(e.name.endsWith('.md') ? { sessionId: 's1' } : {}) });
}
// Not a workspace file, so never listed or found.
await store.put(undefined, 'image/png' as MimeType, (async function* () { yield new Uint8Array(1); })(), { namespace: 'session-media' });

const ctx = { files, signal: new AbortController().signal } as unknown as ToolContext;

const workspaceTool = (workspacePlugin.tools ?? [])[0] as Tool;

async function call(input: Record<string, unknown>): Promise<ToolEvent<unknown>[]> {
  const events: ToolEvent<unknown>[] = [];
  for await (const ev of workspaceTool.executor.execute(input, ctx)) events.push(ev);
  return events;
}
async function result(input: Record<string, unknown>): Promise<unknown> {
  const events = await call(input);
  const r = events.find(e => e.type === 'result');
  assert.ok(r && r.type === 'result', `expected a result, got ${JSON.stringify(events)}`);
  return r.value;
}
async function list(prefix?: string): Promise<string[]> {
  const rows = await result(prefix === undefined ? { action: 'list' } : { action: 'list', prefix });
  return (rows as Array<{ name: string }>).map(f => f.name);
}

test('a prefix equal to a complete file name selects that one file', async () => {
  assert.deepEqual(await list('self test.md'),           ['self test.md']);
  assert.deepEqual(await list('dream_runs/90m_log.txt'), ['dream_runs/90m_log.txt']);
  assert.deepEqual(await list('llm-is-an-alu-v2.md'),    ['llm-is-an-alu-v2.md']);
});

test('a prefix matches the start of a name, wherever a "/" falls', async () => {
  assert.deepEqual(await list('Pin Coupler'), ['Pin Coupler (4) grip.step', 'Pin Coupler (4).step']);
  assert.deepEqual(await list('Pin'),         ['Pin Coupler (4) grip.step', 'Pin Coupler (4).step']);
  assert.deepEqual(await list('char'),        ['charges.md', 'charts/data.csv']);
  assert.deepEqual(await list('charts'),      ['charts/data.csv']);
  assert.deepEqual(await list('charts/'),     ['charts/data.csv']);
  assert.deepEqual(await list('dream_runs/9'), ['dream_runs/90m_log.txt']);
  assert.deepEqual(await list('pin'),         []);
});

test('a leading "./" or "/" is dropped, since no stored name begins with one', async () => {
  assert.deepEqual(await list('./charts'), ['charts/data.csv']);
  assert.deepEqual(await list('/charts'),  ['charts/data.csv']);
  assert.deepEqual(await list('.'),  ENTRIES.map(e => e.name).sort());
  assert.deepEqual(await list('./'), ENTRIES.map(e => e.name).sort());
});

test('an omitted prefix lists the whole workspace, by name', async () => {
  assert.deepEqual(await list(), ENTRIES.map(e => e.name).sort());
});

test('a listed file carries its metadata, and the session that wrote it', async () => {
  const [row] = await result({ action: 'list', prefix: 'charges.md' }) as Array<Record<string, unknown>>;
  assert.deepEqual(Object.keys(row!).sort(), ['createdAt', 'mimeType', 'name', 'sessionId', 'size']);
  assert.equal(row!.size, 50);
  assert.equal(row!.sessionId, 's1');
});

test('query finds workspace files by any field, a page at a time, and points a refusal at what was written', async () => {
  type Page = { items: Array<{ name: string }>; total?: number; cursor?: string };
  const names = async (q: Record<string, unknown>) => ((await result({ action: 'query', ...q })) as Page).items.map(f => f.name);
  assert.deepEqual(await names({ where: { op: 'eq', field: 'sessionId', value: 's1' }, sort: [{ field: 'name', dir: 'asc' }] }),
    ['charges.md', 'llm-is-an-alu-v2.md', 'self test.md'], 'a conversation\'s files');
  assert.deepEqual(await names({ where: { op: 'stringMatches', field: 'name', value: '\\.step$' }, sort: [{ field: 'size', dir: 'desc' }] }),
    ['Pin Coupler (4) grip.step', 'Pin Coupler (4).step']);
  assert.deepEqual(await names({ where: { op: 'eq', field: 'namespace', value: 'session-media' } }), [], 'ANDed with the workspace');
  assert.equal(((await result({ action: 'query', limit: 0 })) as Page).total, ENTRIES.length);

  const first = await result({ action: 'query', limit: 4, sort: [{ field: 'name', dir: 'asc' }] }) as Page;
  assert.ok(first.cursor);
  const rest = await result({ action: 'query', cursor: first.cursor }) as Page;
  assert.deepEqual([...first.items, ...rest.items].map(f => f.name), ENTRIES.map(e => e.name).sort());

  for (const [input, at] of [
    [{ where: { op: 'stringMatches', field: 'name', value: '(' } }, '/where/value'],
    [{ where: { op: 'and', clauses: [{ op: 'like', field: 'name', value: 'x' }] } }, '/where/clauses/0/op'],
    [{ filter: {} }, '/filter'],
  ] as const) {
    const e = (await call({ action: 'query', ...input })).find(ev => ev.type === 'error') as { message: string; failure?: string } | undefined;
    assert.equal(e?.failure, 'invalid', JSON.stringify(input));
    assert.ok(e?.message.includes(`(at ${at})`), `${e?.message} names ${at}`);
  }
});
