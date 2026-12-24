import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultImpl, assembleMachine, installUsageCarrier, ProviderRegistryImpl } from '@matatbread/matbot-core';
import { describePlugins } from '../../../core/src/plugin-report.js';
import { quiesced } from '../../../core/src/machine/context-switch.js';
import { installPrincipalCarrier, type MatbotServices } from '@matatbread/matbot-plugin-api';
import { createHost } from '@matatbread/matbot-host-node';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';
import { ProfilesStorageBackend } from '@matatbread/matbot-storage-profiles';

// Every profiles plugin installs the profile tools and services, so with two loaded the later one held
// them whichever backend was in force: `about_matbot` named FilePartition's provider as a plugin whose
// backend was displaced, and since a tool that displaced another plugin's is replaced rather than stacked,
// unloading the idle one took `profile_action` and `share` with it while the serving one stayed loaded.
// They now follow the backend: offered by the plugin whose backend is in force, and by no other.

const appDir = fileURLToPath(new URL('..', import.meta.url));
const PROFILES = '../../plugins/storage/profiles';
const SECOND   = './test/fixtures/second-profiles';
const SQLITE   = '../../plugins/storage/sqlite';

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
}

async function machine(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-profile-holder-'));
  const dataDir = join(dir, '.data');
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  const assembled = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    preScanned:  { spec: PROFILES, backend: await ProfilesStorageBackend.open(dataDir) },
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: createHost({ projectDir: appDir, dataDir }),
  });
  t.after(async () => { await assembled.dispose(); await rm(dir, { recursive: true, force: true }); });
  await assembled.services.loadPlugin(PROFILES);
  assembled.loaded();
  await settle();
  return assembled.services;
}

const name = (spec: string) => describePlugins().loaded.find(p => p.specifier === spec)!.name;

test('the profile tools and services are held by the plugin whose backend is in force', { timeout: 30000 }, async t => {
  const services = await machine(t);

  const holder = (key: keyof MatbotServices) => { const o = services.registeredBy?.(key); return o === undefined || o === 'host' ? o : o.plugin; };
  const state = () => ({
    backend:   holder('StorageBackend'),
    partition: holder('FilePartition'),
    watch:     holder('WatchVisibility'),
    profile:   services.tools.resolve('profile_action')?.pluginName ?? null,
    share:     services.tools.resolve('share')?.pluginName ?? null,
  });
  const all = (p: string | null | undefined) => ({ backend: p, partition: p, watch: p, profile: p ?? null, share: p ?? null });

  const profiles = name(PROFILES);
  assert.deepEqual(state(), all(profiles), 'pre-scanned and in force, profiles offers them');

  await services.loadPlugin(SECOND);
  await settle();
  const second = name(SECOND);
  assert.deepEqual(state(), all(second), 'a second profiles backend in force takes them over');

  // Another storage plugin, not a profiles one: neither profiles plugin offers anything.
  await services.loadPlugin(SQLITE);
  await settle();
  assert.deepEqual(state(), { backend: name(SQLITE), partition: undefined, watch: undefined, profile: null, share: null });

  // Back on the filesystem, profiles partitions it again; the second plugin stays loaded and displaced.
  await services.unloadPlugin(SQLITE);
  await settle();
  assert.deepEqual(state(), all(profiles), 'the displaced profiles plugin holds nothing');

  await services.unloadPlugin(SECOND);
  await settle();
  assert.deepEqual(state(), all(profiles), 'unloading the displaced one takes nothing from the one serving');
});

// A displaced backend was closed by the swap, so its plugin's unload has nothing to withdraw. The
// pre-scanned plugin was attributed with no layer, and a plugin's layer goes when what displaced it is
// withdrawn; either way its unload fell through to unregister, which reverted the backend in force.
test('unloading a displaced storage plugin leaves the backend in force alone', { timeout: 30000 }, async t => {
  const services = await machine(t);
  const origin = () => { const o = services.registeredBy?.('StorageBackend'); return o === undefined || o === 'host' ? o : o.plugin; };

  await services.loadPlugin(SQLITE);
  await settle();
  assert.equal(origin(), name(SQLITE));
  await services.unloadPlugin(PROFILES);
  await settle();
  assert.equal(origin(), name(SQLITE), 'the pre-scanned plugin, displaced, takes nothing with it');

  await services.loadPlugin(SECOND);
  await settle();
  await services.unloadPlugin(SECOND);
  await settle();
  assert.equal(origin(), 'host', 'the one serving goes, and with nothing beneath, the host takes over');

  await services.loadPlugin(SECOND);
  await settle();
  const second = name(SECOND);
  await services.unloadPlugin(SQLITE);
  await settle();
  assert.equal(origin(), second, 'withdrawing sqlite, displaced by the second, changes nothing');
});
