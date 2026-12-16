import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { failureOf, fileIdProblem } from '@matatbread/matbot-core';
import { MemoryFileStore } from '@matatbread/matbot-core/storage-base';
import type { FileStore } from '@matatbread/matbot-core';
import { FilesystemFileStore } from '@matatbread/matbot-storage-filesystem';
import { SQLiteFileStore } from '../../../plugins/storage/sqlite/src/file-store.ts';
import { DriveFileStore } from '../../../plugins/storage/google-drive/src/drive-file-store.ts';
import type { DriveClient } from '../../../plugins/storage/google-drive/src/drive-client.ts';

// A copy between backends has to keep each file's id, because a `file-ref` in a session names its file by
// id. Two stores mint their own ids (OPFS, Drive) and three use the name as the id, so neither "pass the id
// as the name" nor "accept what was minted" carried a file across. `put` now takes the id outright.

const bytes = (s: string): AsyncIterable<Uint8Array> => (async function *() { yield new TextEncoder().encode(s); })();
async function text(store: FileStore, id: string): Promise<string | undefined> {
  const h = await store.get(id);
  if (h === null) return undefined;
  let out = '';
  for await (const c of h.stream()) out += new TextDecoder().decode(c);
  return out;
}

// A Drive folder in a Map: enough of the client for the store's own reads and writes.
function fakeDrive(): DriveClient {
  const files = new Map<string, { name: string; body: Blob | string }>();
  let n = 0;
  return {
    async list() { return [...files].map(([id, f]) => ({ id, name: f.name })); },
    async readText(id: string) { const b = files.get(id)!.body; return typeof b === 'string' ? b : b.text(); },
    async readBytes(id: string) { const b = files.get(id)!.body; return new Uint8Array(typeof b === 'string' ? new TextEncoder().encode(b) : await b.arrayBuffer()); },
    async createFile(name: string, _parent: string, body: Blob | string) { const id = `d${n++}`; files.set(id, { name, body }); return id; },
    async updateFile(id: string, body: Blob | string) { files.get(id)!.body = body; },
    async deleteFile(id: string) { files.delete(id); },
  } as unknown as DriveClient;
}

const stores: [string, () => Promise<{ store: FileStore; done: () => Promise<void> }>][] = [
  ['memory', async () => ({ store: new MemoryFileStore(), done: async () => {} })],
  ['filesystem', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'matbot-put-id-'));
    return { store: new FilesystemFileStore(dir), done: () => rm(dir, { recursive: true, force: true }) };
  }],
  ['sqlite', async () => {
    const db = new DatabaseSync(':memory:');
    return { store: new SQLiteFileStore(db), done: async () => db.close() };
  }],
  ['drive', async () => ({ store: new DriveFileStore(fakeDrive(), Promise.resolve('folder')), done: async () => {} })],
];

for (const [kind, make] of stores) {
  test(`${kind}: a put with an id keeps that id, and a second put of it replaces the file`, async t => {
    const { store, done } = await make();
    t.after(done);
    const id = 'sessions/abc/photo.png';
    const first = await store.put('photo.png', 'image/png', bytes('one'), { id, namespace: 'media', sessionId: 'abc' });
    assert.equal(first.id, id);
    assert.equal(await text(store, id), 'one');
    assert.equal((await store.get(id))?.sessionId, 'abc');

    const second = await store.put(undefined, 'image/png', bytes('two'), { id });
    assert.equal(second.id, id);
    assert.equal(await text(store, id), 'two');
    const all = []; for await (const h of store.list()) all.push(h.id);
    assert.deepEqual(all, [id], 'replaced, not added beside');
  });

  test(`${kind}: originalName is kept beside the id, and is no key`, async t => {
    const { store, done } = await make();
    t.after(done);
    const a = await store.put(undefined, 'image/png', bytes('a'), { namespace: 'media', originalName: 'image.png' });
    const b = await store.put(undefined, 'image/png', bytes('b'), { namespace: 'media', originalName: 'image.png' });
    assert.notEqual(a.id, b.id, 'two uploads of one name are two files');
    assert.equal(a.originalName, 'image.png', 'on the handle put returns');
    assert.equal((await store.get(b.id))?.originalName, 'image.png', 'and on one read back');
    const plain = await store.put(undefined, 'image/png', bytes('c'), { namespace: 'media' });
    assert.equal('originalName' in (await store.get(plain.id))!, false, 'absent when none was given');
  });

  test(`${kind}: an id that could leave its directory is refused before anything is written`, async t => {
    const { store, done } = await make();
    t.after(done);
    for (const id of ['', '../x', 'a/../../x', '/etc/passwd', 'a//b', 'a\\b', 'a\nb']) {
      await assert.rejects(store.put('x', 'text/plain', bytes('no'), { id }),
        (e: unknown) => failureOf(e) === 'invalid', `refused: ${JSON.stringify(id)}`);
    }
    const all = []; for await (const h of store.list()) all.push(h.id);
    assert.deepEqual(all, []);
  });

  test(`${kind}: an id replaces a file a put without one created`, async t => {
    const { store, done } = await make();
    t.after(done);
    const minted = await store.put(undefined, 'text/plain', bytes('old'));
    await store.put(undefined, 'text/plain', bytes('new'), { id: minted.id });
    assert.equal(await text(store, minted.id), 'new');
    const all = []; for await (const h of store.list()) all.push(h.id);
    assert.deepEqual(all, [minted.id]);
  });
}

test('filesystem: a name is a path, so it is held to the same rule as an id', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-put-name-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FilesystemFileStore(join(dir, 'files'));
  await assert.rejects(store.put('../escaped', 'text/plain', bytes('x')), (e: unknown) => failureOf(e) === 'invalid');
  await assert.rejects(store.put('a.meta.json', 'text/plain', bytes('x')), (e: unknown) => failureOf(e) === 'invalid');
  assert.ok(!(await readdir(dir)).includes('escaped'));
});

test('fileIdProblem accepts the ids stores mint and names as written', () => {
  for (const ok of [crypto.randomUUID(), 'notes/today.md', 'a.b/c-d_e f']) assert.equal(fileIdProblem(ok), undefined, ok);
});

test('sqlite: a file table from before original_name gains the column, plain and partitioned alike', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const [table, partition] of [['file_meta', undefined], ['partitioned_file_meta', 'p1']] as const) {
      new SQLiteFileStore(db, partition);
      db.exec(`ALTER TABLE ${table} DROP COLUMN original_name`);
      const store = new SQLiteFileStore(db, partition);
      const h = await store.put(undefined, 'image/png', bytes('x'), { originalName: 'image.png' });
      assert.equal((await store.get(h.id))?.originalName, 'image.png', table);
    }
  } finally { db.close(); }
});
