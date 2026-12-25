import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderRegistryImpl, VaultImpl, assembleMachine, loadPlugins } from '@matatbread/matbot-core';
import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';
import { plugin as filesystem } from '@matatbread/matbot-storage-filesystem';
import { plugin as sqlite } from '../../../plugins/storage/sqlite/src/index.ts';
import { contextSwitch, quiesced } from '../../../core/src/machine/context-switch.js';

// A storage swap waits for the turn to end, so a plugin unloaded and loaded again within one finds the backend it
// has just withdrawn still in force. Taking that for its own it registered nothing, and the turn's end then put
// the machine on the host's storage: the data gone from view, and new work written somewhere else. It showed where
// a reload reuses the module, as a page does for a plugin its bundle carries; here, by loading with no cache bust.

const appDir = fileURLToPath(new URL('..', import.meta.url));

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
}

const PLUGINS: readonly [string, MatbotPluginSpec, string][] = [
  ['@matatbread/matbot-storage-filesystem', filesystem, import.meta.resolve('@matatbread/matbot-storage-filesystem')],
  ['@matatbread/matbot-storage-sqlite', sqlite, new URL('../../../plugins/storage/sqlite/src/index.ts', import.meta.url).href],
];
for (const [name, plugin, importSpec] of PLUGINS) for (const atBoot of [true, false]) {
  test(`${name}, opened ${atBoot ? 'at startup' : 'by setup()'} and reloaded during a turn, still holds the storage after it`, { timeout: 30000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'matbot-reload-'));
    installCarriers();
    const { services, loaded, dispose } = assembleMachine({
      bootBackend: new MemoryStorageBackend(),
      vault:       new VaultImpl({}),
      providers:   new ProviderRegistryImpl([]),
      version:     'test',
      host:        createHost({ projectDir: appDir, dataDir: dir }),
      ...(atBoot ? { preScanned: { spec: name, backend: await plugin.storageBackend!.open!(dir) } } : {}),
    });
    t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
    const load = () => loadPlugins([{ spec: name, importSpec, name, runtimes: ['node'] }], services, false, undefined, 'throw');
    const mine = { plugin: name, specifier: name };

    await load();
    loaded();
    await settle();
    assert.deepEqual(services.registeredBy?.('StorageBackend'), mine);
    await services.createStore<{ id: string; version: string }>('notes').set('n', { id: 'n', version: '1' });

    await contextSwitch({ id: 'alice', type: 'user' }, async () => {
      await services.unloadPlugin(name);
      assert.equal(services.registeredBy?.('StorageBackend'), 'host', 'withdrawn, though still in force until the turn ends');
      await load();
    });
    await settle();
    assert.deepEqual(services.registeredBy?.('StorageBackend'), mine);
    assert.ok(await services.createStore('notes').get('n'), 'and what was stored is still there');
  });
}
