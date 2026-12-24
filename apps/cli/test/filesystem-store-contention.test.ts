import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';

// Windows refuses to rename over a file that anything has open (EPERM), where POSIX replaces it. A write that
// overlapped a read of the same document was therefore lost there. Elsewhere the read tests pass regardless.

interface Doc { id: string; version: string; n: number; pad?: string }

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-fs-contention-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

for (const [how, read] of [
  ['get',   (s: ReturnType<typeof stores>[1]) => s.get('a')],
  ['query', (s: ReturnType<typeof stores>[1]) => s.query({ immutable: true })],
] as const) {
  test(`a write survives another store's ${how} of the same document`, { timeout: 30000 }, () => withDir(async dir => {
    const [writer, reader] = stores(dir);
    const pad = 'x'.repeat(100_000);
    await writer.set('a', { id: 'a', version: '0', n: 0, pad });
    let done = false;
    const reading = Array.from({ length: 3 }, async () => {
      while (!done) { assert.ok(await read(reader)); await new Promise(r => setImmediate(r)); }
    });
    try {
      for (let n = 1; n <= 100; n++) await writer.set('a', { id: 'a', version: String(n), n, pad });
    } finally { done = true; await Promise.all(reading); }
    assert.equal((await reader.get('a'))!.n, 100);
    assert.deepEqual(await readdir(join(dir, 'docs')), ['a.json'], 'no scratch file is left');
  }));
}

function stores(dir: string) {
  const backend = new FilesystemStorageBackend(dir);
  return [backend.createStore<Doc>('docs'), backend.createStore<Doc>('docs')] as const;
}

test('two stores over one directory cannot both win a cas', { timeout: 30000 }, () => withDir(async dir => {
  const pair = stores(dir);
  await pair[0].set('a', { id: 'a', version: '0', n: 0 });
  let wins = 0;
  await Promise.all(pair.map(async (s, who) => {
    for (let i = 0; i < 100; i++) {
      const cur = (await s.get('a'))!;
      if ((await s.cas('a', cur.version, { id: 'a', version: `${who}-${i}`, n: cur.n + 1 })).ok) wins++;
    }
  }));
  assert.equal((await pair[0].get('a'))!.n, wins, 'every win is in the document');
}));

test('a write waits for a handle this process does not control', { timeout: 30000 }, () => withDir(async dir => {
  const [store] = stores(dir);
  await store.set('a', { id: 'a', version: '0', n: 0 });
  const held = await open(join(dir, 'docs', 'a.json'), 'r');
  const release = setTimeout(() => void held.close(), 200);
  try { await store.set('a', { id: 'a', version: '1', n: 1 }); }
  finally { clearTimeout(release); await held.close().catch(() => undefined); }
  assert.equal((await store.get('a'))!.n, 1);
}));

// Opening a conversation is a read. Queued behind the writes of a long one, it was noticeably slower.
test('a read does not wait for the writes queued before it', { timeout: 30000 }, () => withDir(async dir => {
  const [store] = stores(dir);
  const pad = 'x'.repeat(2_000_000);
  await store.set('a', { id: 'a', version: '0', n: 0, pad });
  let written = 0;
  const writes = Array.from({ length: 20 }, (_, i) => store.set('a', { id: 'a', version: String(i + 1), n: i + 1, pad }).then(() => { written++; }));
  assert.ok(await store.get('a'));
  const before = written;
  await Promise.all(writes);
  assert.ok(before < 10, `the read waited for ${before} of 20 writes`);
  assert.equal((await store.get('a'))!.n, 20);
}));
