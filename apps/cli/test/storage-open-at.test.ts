import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultImpl, assembleMachine, installUsageCarrier, ProviderRegistryImpl } from '@matatbread/matbot-core';
import { quiesced } from '../../../core/src/machine/context-switch.js';
import { installPrincipalCarrier, type MatbotPluginSpec, type StorageBackend } from '@matatbread/matbot-plugin-api';
import { createHost } from '@matatbread/matbot-host-node';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { storageLocation } from '../../../plugin-api/src/storage-location.ts';
import { FilesystemStorageBackend, plugin as filesystem } from '@matatbread/matbot-storage-filesystem';
import { plugin as sqlite } from '../../../plugins/storage/sqlite/src/index.ts';
import { asProfileDirectory, plugin as profiles } from '@matatbread/matbot-storage-profiles';

// `openAt` opens a store of a backend's kind somewhere other than the one in use (a backup, the far side of
// a copy), so each one must reach only its own location, refuse what it does not understand, and leave the
// plugin as it found it.

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

const appDir = fileURLToPath(new URL('..', import.meta.url));

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-open-at-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function openAt(p: MatbotPluginSpec, location: string): Promise<StorageBackend> {
  const open = p.storageBackend?.openAt;
  assert.ok(open !== undefined, 'the plugin offers openAt');
  return open({ location });
}

const failureOf = (e: unknown): unknown => (e as { failure?: unknown }).failure;

test('storageLocation: a non-empty location, and only the options a backend names', () => {
  assert.equal(storageLocation({ location: '/x' }, 'b'), '/x');
  assert.equal(storageLocation({ location: '/x', file: 'y' }, 'b', ['file']), '/x');
  for (const bad of [null, 'x', ['x'], {}, { location: '' }, { location: '  ' }, { location: 3 }, { location: '/x', file: 'y' }]) {
    assert.throws(() => storageLocation(bad, 'b'), (e: unknown) => failureOf(e) === 'invalid', JSON.stringify(bad));
  }
});

for (const [label, p] of [['filesystem', filesystem], ['sqlite', sqlite], ['profiles', profiles]] as const) {
  test(`${label}: openAt reaches its own location only, and refuses an option it does not know`, async () => {
    await withTemp(async dir => {
      const a = await openAt(p, join(dir, 'a'));
      const b = await openAt(p, join(dir, 'b'));
      try {
        await a.createStore('things').set('one', { id: 'one', version: 'v1' });
        assert.notEqual(await a.createStore('things').get('one'), null);
        assert.equal(await b.createStore('things').get('one'), null, 'another location is another store');
      } finally {
        await a.close?.();
        await b.close?.();
      }
      await assert.rejects(async () => p.storageBackend?.openAt?.({ location: join(dir, 'c'), extra: 1 } as never),
        (e: unknown) => failureOf(e) === 'invalid');
    });
  });
}

test('sqlite: a location ending .db is the database file itself', async () => {
  await withTemp(async dir => {
    const file = join(dir, 'nested', 'backup.db');
    const b = await openAt(sqlite, file);
    try { await b.createStore('things').set('one', { id: 'one', version: 'v1' }); }
    finally { await b.close?.(); }
    assert.ok((await stat(file)).isFile());
    await assert.rejects(stat(join(dir, 'nested', 'matbot.db')));
  });
});

test('profiles: openAt does not make a later first load of the plugin take itself for boot-opened', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-open-at-profiles-'));
  const dataDir = join(dir, '.data');
  // Opened as a copy opens it, on the module a load of the package will find.
  await (await openAt(profiles, join(dir, 'backup'))).close?.();

  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: createHost({ projectDir: appDir, dataDir }),
  });
  t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
  loaded();

  await services.loadPlugin('@matatbread/matbot-storage-profiles');
  for (let i = 0; i < 5; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
  assert.notEqual(asProfileDirectory(services.StorageBackend), undefined, 'hot-loaded, profiles installs itself');
});
