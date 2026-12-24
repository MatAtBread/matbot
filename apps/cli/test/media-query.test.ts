import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryFileStore } from '@matatbread/matbot-plugin-api/storage-base';
import { queryByListing } from '../../../core/src/storage/query-by-listing.js';
import {
  ItemChangeKind, type ImplementationOf, type MatbotMachine, type MimeType, type Tool, type ToolContext,
  type ToolEvent,
} from '@matatbread/matbot-plugin-api';
import { supplyingProxy } from '../../../core/src/machine/host-machine.js';
import { createMediaActionTool } from '@matatbread/matbot-media-query';

// What people attached is found by a session through its messages' file-refs, so a file no message names any
// more (cut away, or stripped by an older compaction) could not be found at all. media_action asks the store.

const put = (store: ImplementationOf<'FileStore'>, mimeType: string, namespace: string, sessionId?: string, originalName?: string) =>
  store.put(undefined, mimeType as MimeType, (async function* () { yield new Uint8Array([1, 2, 3]); })(),
    { namespace, allowed: true, ...(sessionId !== undefined ? { sessionId } : {}), ...(originalName !== undefined ? { originalName } : {}) });

const tick = () => new Promise(r => setTimeout(r, 5));

type Page = { total?: number; cursor?: string; items: Array<{ id: string; mimeType: string; sessionId?: string; createdAt: string }> };

async function setup() {
  const media = new MemoryFileStore();
  const png  = await put(media, 'image/png', 'session-media', 's1', 'image.png');  await tick();
  const pdf  = await put(media, 'application/pdf', 'session-media', 's1');  await tick();
  const jpeg = await put(media, 'image/jpeg', 'session-media', 's2');
  const ws = await put(media, 'image/png', 'workspace');
  // As the machine presents it: the store has no query of its own, and core's is supplied.
  const FileStore = supplyingProxy<'FileStore'>(() => media, current => ({ query: q => queryByListing(current, q) }));
  const notified: unknown[] = [];
  const Notifier = { notify: (n: unknown) => { notified.push(n); } };
  const tool: Tool = createMediaActionTool({ FileStore, Notifier } as unknown as MatbotMachine);
  const run = async (input: unknown): Promise<ToolEvent[]> => {
    const out: ToolEvent[] = [];
    for await (const ev of tool.executor.execute(input, {} as ToolContext)) out.push(ev);
    return out;
  };
  const query = async (input: Record<string, unknown>): Promise<Page> => {
    const r = (await run({ action: 'query', ...input })).find(e => e.type === 'result');
    assert.ok(r, `a result for ${JSON.stringify(input)}`);
    return r.value as Page;
  };
  return { run, query, png, pdf, jpeg, ws, media, notified };
}

test('media_action query finds session media only, newest first by default, by any filter', async () => {
  const { query, png, pdf, jpeg } = await setup();
  const all = await query({});
  assert.equal(all.total, 3, 'the workspace file is not session media');
  assert.deepEqual(all.items.map(f => f.id), [jpeg.id, pdf.id, png.id]);
  assert.deepEqual(Object.keys(all.items[0]!).sort(), ['allowed', 'createdAt', 'id', 'mimeType', 'name', 'namespace', 'sessionId', 'size']);
  assert.ok(all.items.every(f => f.name === f.id && f.namespace !== undefined), 'what the file store finds it by, reported like any file\'s');
  assert.equal((all.items.find(f => f.id === png.id) as { originalName?: string }).originalName, 'image.png', 'what the person called it');

  const ids = async (where: unknown, more: Record<string, unknown> = {}) => (await query({ where, ...more })).items.map(f => f.id);
  assert.deepEqual(await ids({ op: 'eq', field: 'sessionId', value: 's1' }), [pdf.id, png.id]);
  assert.deepEqual(await ids({ op: 'stringStartsWith', field: 'mimeType', value: 'image/' }), [jpeg.id, png.id], 'a type prefix');
  assert.deepEqual(await ids({ op: 'stringMatches', field: 'mimeType', value: '^image/(png|gif)$' }), [png.id], 'a pattern');
  assert.deepEqual(await ids({ op: 'gte', field: 'createdAt', value: pdf.createdAt }), [jpeg.id, pdf.id]);
  assert.deepEqual(await ids({ op: 'eq', field: 'namespace', value: 'workspace' }), [], 'the namespace clause is ANDed, not replaced');
  assert.deepEqual(await ids(undefined, { sort: [{ field: 'createdAt', dir: 'asc' }] }), [png.id, pdf.id, jpeg.id]);

  const first = await query({ limit: 2 });
  assert.equal(first.total, 3, 'total counts every match');
  assert.deepEqual(first.items.map(f => f.id), [jpeg.id, pdf.id]);
  assert.ok(first.cursor);
  const next = await query({ cursor: first.cursor });
  assert.deepEqual(next.items.map(f => f.id), [png.id], 'the cursor carries the query, namespace clause and all');
  assert.deepEqual(await query({ limit: 0 }), { items: [], total: 3 }, 'the count form');
});

test('media_action refuses bad input where the caller wrote it', async () => {
  const { run } = await setup();
  const error = async (input: unknown) => (await run(input)).find(ev => ev.type === 'error') as { failure?: string; message: string } | undefined;
  for (const input of [{ action: 'list' }, { action: 'query', limit: 501 }, { action: 'query', filter: {} },
                       { action: 'query', where: { op: 'like', field: 'mimeType', value: 'image%' } }]) {
    assert.equal((await error(input))?.failure, 'invalid', JSON.stringify(input));
  }
  const bad = await error({ action: 'query', where: { op: 'stringMatches', field: 'mimeType', value: '(' } });
  assert.match(bad?.message ?? '', /at \/where\/value/, 'pointing into the query as written');
});

test('media_action delete removes a media file, and only a media file', async () => {
  const { run, query, png, ws, media, notified } = await setup();
  const ok = (await run({ action: 'delete', id: png.id })).find(e => e.type === 'result');
  assert.deepEqual(ok?.value, { id: png.id });
  assert.ok(!(await query({})).items.some(f => f.id === png.id), 'gone from the media');
  assert.deepEqual(notified, [{ kind: ItemChangeKind, source: 'media', operation: 'deleted', namespace: 'files', id: png.id,
    detail: { namespace: 'session-media', name: png.name } }], 'announced under files, which the Attachments panel refreshes on');

  const error = async (input: unknown) => (await run(input)).find(ev => ev.type === 'error') as { failure?: string; message: string } | undefined;
  assert.equal((await error({ action: 'delete', id: png.id }))?.failure, 'invalid', 'already gone');
  assert.equal((await error({ action: 'delete' }))?.failure, 'invalid', 'no id');
  assert.equal((await error({ action: 'delete', id: ws.id }))?.failure, 'invalid', 'a workspace file is not media');
  assert.ok(await media.get(ws.id), 'and is left alone');
  assert.equal(notified.length, 1, 'a refused delete announces nothing');
});
