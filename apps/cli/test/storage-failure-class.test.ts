import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { failureOf } from '@matatbread/matbot-plugin-api';
import { SQLiteStorageBackend } from '../../../plugins/storage/sqlite/src/backend.ts';

// A store says whether its failure is worth trying again, because only it can tell: another connection
// holding the database clears when it lets go; a malformed write never will.

test('sqlite: a database another connection holds past the busy timeout fails as unavailable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-sqlite-busy-'));
  const backend = await SQLiteStorageBackend.open(dir);
  const other = new DatabaseSync(join(dir, 'matbot.db'));
  try {
    const store = backend.createStore<{ id: string; version: string }>('things');
    await store.set('a', { id: 'a', version: '1' });

    other.exec('BEGIN IMMEDIATE');   // another process mid-write
    const e = await store.cas('a', '1', { id: 'a', version: '2' }).then(() => undefined, (err: unknown) => err);
    assert.ok(e instanceof Error, 'the write could not proceed');
    assert.match(e.message, /locked/);
    assert.equal(failureOf(e), 'unavailable');

    other.exec('ROLLBACK');
    assert.deepEqual(await store.cas('a', '1', { id: 'a', version: '2' }), { ok: true, doc: { id: 'a', version: '2' } }, 'and later it does');
  } finally {
    other.close();
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('sqlite: a write waits for another process to finish its own', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-sqlite-wait-'));
  const backend = await SQLiteStorageBackend.open(dir);
  try {
    const store = backend.createStore<{ id: string; version: string }>('things');
    await store.set('a', { id: 'a', version: '1' });

    // A background job's process, mid-write for 200ms.
    const holder = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('held\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      db.exec('COMMIT');
      db.close();
    `, join(dir, 'matbot.db')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const exited = new Promise(resolve => holder.on('exit', resolve));
    await new Promise<void>(resolve => holder.stdout.once('data', () => resolve()));

    assert.deepEqual(await store.cas('a', '1', { id: 'a', version: '2' }), { ok: true, doc: { id: 'a', version: '2' } });
    assert.equal(await exited, 0);
  } finally {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
});
