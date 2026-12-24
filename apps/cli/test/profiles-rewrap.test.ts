import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultImpl, assembleMachine, installUsageCarrier, ProviderRegistryImpl } from '@matatbread/matbot-core';
import { quiesced } from '../../../core/src/machine/context-switch.js';
import { installPrincipalCarrier } from '@matatbread/matbot-plugin-api';
import { createHost } from '@matatbread/matbot-host-node';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { FilesystemStorageBackend, filesystemRoot } from '@matatbread/matbot-storage-filesystem';
import { asProfileDirectory } from '@matatbread/matbot-storage-profiles';

// Profiles composes the filesystem layout rather than wrapping the active backend, and a swap closes what it
// displaces. So adding another storage plugin and then removing it left the machine on the host's bare
// filesystem backend, with the profiles plugin still loaded and every partition invisible. Profiles now
// partitions the filesystem backend again whenever it comes back into force — and only that backend.

const appDir = fileURLToPath(new URL('..', import.meta.url));
const SQLITE = '../../plugins/storage/sqlite';

// Each register lands at an edge, and profiles' re-wrap is itself a register made from the remount that
// edge reports, so it takes two.
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
}

const which = (b: unknown): string =>
  asProfileDirectory(b) !== undefined ? 'profiles' : filesystemRoot(b) !== undefined ? 'filesystem' : 'other';

test('removing another storage plugin puts profiles back over the filesystem; it never partitions another', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-profiles-rewrap-'));
  const dataDir = join(dir, '.data');
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: createHost({ projectDir: appDir, dataDir }),
  });
  t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
  loaded();

  await services.loadPlugin('../../plugins/storage/profiles');
  await settle();
  assert.equal(which(services.StorageBackend), 'profiles', 'hot-loaded over the filesystem, profiles partitions it');

  await services.loadPlugin(SQLITE);
  await settle();
  assert.equal(which(services.StorageBackend), 'other', 'another storage plugin displaces it, and profiles leaves it be');

  await services.unloadPlugin(SQLITE);
  await settle();
  assert.equal(which(services.StorageBackend), 'profiles', 'back on the filesystem, profiles partitions it again');

  // Profiles' own unload withdraws it for good: nothing is left to re-wrap.
  await services.unloadPlugin('../../plugins/storage/profiles');
  await settle();
  assert.equal(which(services.StorageBackend), 'filesystem');

  // Hot-loaded while another backend is in force, it stays out of the way instead of displacing it.
  await services.loadPlugin(SQLITE);
  await settle();
  await services.loadPlugin('../../plugins/storage/profiles');
  await settle();
  assert.equal(which(services.StorageBackend), 'other');
});
