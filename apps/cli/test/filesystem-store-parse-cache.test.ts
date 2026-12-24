import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { FilesystemStore } from '../../../plugins/storage/filesystem/src/store.js';

interface Doc { id: string; version: string; text: string }

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

async function withStore(fn: (store: FilesystemStore<Doc>, dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'matbot-parse-cache-'));
  try { await fn(new FilesystemStore<Doc>(dir), dir); }
  finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
}
const list = async (store: FilesystemStore<Doc>) => (await store.query({ immutable: true })).items;

test('an unchanged document is parsed once; a changed or deleted one is not served from before', async () => {
  await withStore(async (store, dir) => {
    await store.set('a', { id: 'a', version: '1', text: 'one' });
    const [first] = await list(store);
    assert.equal((await list(store))[0], first, 'the same instance');

    await store.set('a', { id: 'a', version: '2', text: 'two' });
    assert.equal((await list(store))[0]!.text, 'two');

    await fs.writeFile(join(dir, 'a.json'), JSON.stringify({ id: 'a', version: '3', text: 'by another process' }));
    assert.equal((await list(store))[0]!.text, 'by another process');

    await store.delete('a');
    assert.deepEqual(await list(store), []);
  });
});

test('the cache does not keep a document alive, and one collected is read again', async () => {
  await withStore(async (store) => {
    await store.set('a', { id: 'a', version: '1', text: 'one' });
    const ref = new WeakRef((await list(store))[0]!);
    for (let i = 0; i < 20 && ref.deref() !== undefined; i++) {
      await new Promise(r => setTimeout(r, 5));
      gc();
    }
    assert.equal(ref.deref(), undefined, 'collected');
    assert.equal((await list(store))[0]!.text, 'one');
  });
});
