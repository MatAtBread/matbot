import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { queryByListing } from '@matatbread/matbot-core/storage-base';
import { StoreQueryError } from '@matatbread/matbot-core';
import type { FilePutOptions, MimeType, StoreQuery } from '@matatbread/matbot-plugin-api';
import { SQLiteFileStore } from '../../../plugins/storage/sqlite/src/file-store.ts';

// SQLite answers `FileStore.query` itself, by making each row's metadata the document its query compiler
// already queries. What it answers must be what core's fallback answers over the same store's listing, so
// this is one corpus run against both — the fields a handle omits when absent (allowed, sessionId,
// originalName) being where a translation could disagree.

const bytes = (n: number): AsyncIterable<Uint8Array> => (async function *() { yield new Uint8Array(n); })();

const files: Array<[name: string | undefined, mime: string, size: number, opts: FilePutOptions]> = [
  [undefined, 'image/png',       3,  { namespace: 'session-media', sessionId: 's1', allowed: true, originalName: 'Cat.png' }],
  [undefined, 'image/jpeg',      40, { namespace: 'session-media', sessionId: 's2', allowed: true, originalName: 'dog.jpeg' }],
  [undefined, 'application/pdf', 7,  { namespace: 'session-media', sessionId: 's1', allowed: true, messageId: 'm1' }],
  ['notes.md', 'text/markdown',   12, { namespace: 'workspace', allowed: true }],
  ['plain.txt', 'text/plain',     1,  {}],
];

const queries: Array<[string, StoreQuery]> = [
  ['everything',                 {}],
  ['a namespace',                { where: { op: 'eq', field: 'namespace', value: 'session-media' } }],
  ['a type prefix',              { where: { op: 'stringStartsWith', field: 'mimeType', value: 'image/' } }],
  ['a pattern',                  { where: { op: 'stringMatches', field: 'originalName', value: '^[a-z]+\\.(png|jpe?g)$' } }],
  ['a pattern is case-sensitive', { where: { op: 'stringMatches', field: 'originalName', value: '^cat' } }],
  ['allowed true',               { where: { op: 'eq', field: 'allowed', value: true } }],
  ['allowed absent',             { where: { op: 'exists', field: 'allowed', value: false } }],
  ['no session',                 { where: { op: 'exists', field: 'sessionId', value: false } }],
  ['not in a session',           { where: { op: 'not', clause: { op: 'eq', field: 'sessionId', value: 's1' } } }],
  ['size is a number',           { where: { op: 'gt', field: 'size', value: 5 } }],
  ['version is a string',        { where: { op: 'eq', field: 'version', value: '40' } }],
  ['a type in a set',            { where: { op: 'in', field: 'mimeType', value: ['text/plain', 'application/pdf'] } }],
  ['by size, descending',        { sort: [{ field: 'size', dir: 'desc' }] }],
  ['by original name',           { sort: [{ field: 'originalName', dir: 'asc' }] }],
  ['a page',                     { sort: [{ field: 'size', dir: 'asc' }], limit: 2 }],
  ['the count form',             { where: { op: 'eq', field: 'sessionId', value: 's1' }, limit: 0 }],
];

async function stores() {
  const db = new DatabaseSync(':memory:');
  const plain = new SQLiteFileStore(db);
  const part  = new SQLiteFileStore(db, 'p1');
  for (const [name, mime, size, opts] of files) {
    await plain.put(name, mime as MimeType, bytes(size), opts);
    await part.put(name, mime as MimeType, bytes(size), opts);
  }
  // Another partition's file, which neither query may see.
  await new SQLiteFileStore(db, 'p2').put(undefined, 'image/png', bytes(2), { namespace: 'session-media' });
  return { db, plain, part };
}

test('SQLite answers a file query as core\'s listing fallback does, in each partition', async () => {
  const { db, plain, part } = await stores();
  try {
    for (const [label, store] of [['plain', plain], ['partitioned', part]] as const) {
      for (const [name, q] of queries) {
        const native   = await store.query(q);
        const fallback = await queryByListing(store, q);
        assert.deepEqual(native.items, fallback.items, `${label}: ${name}`);
        assert.equal(native.total, fallback.total, `${label}: ${name} (total)`);
        assert.equal(native.cursor !== undefined, fallback.cursor !== undefined, `${label}: ${name} (cursor)`);
      }
      assert.equal((await store.query({})).total, files.length, `${label}: nothing from another partition`);
    }
  } finally { db.close(); }
});

test('a SQLite file query pages by cursor, and refuses a malformed one', async () => {
  const { db, plain } = await stores();
  try {
    const seen: string[] = [];
    let page = await plain.query({ sort: [{ field: 'size', dir: 'asc' }], limit: 2 });
    for (;;) {
      seen.push(...page.items.map(f => f.id));
      if (page.cursor === undefined) break;
      page = await plain.query({ cursor: page.cursor });
    }
    assert.equal(new Set(seen).size, files.length, 'every file once');
    await assert.rejects(plain.query({ where: { op: 'stringMatches', field: 'mimeType', value: '[' } }),
      (e: unknown) => e instanceof StoreQueryError && e.code === 'MALFORMED');
  } finally { db.close(); }
});
