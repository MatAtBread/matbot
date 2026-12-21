import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleMachine, installUsageCarrier, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { quiesced } from '../../../core/src/machine/context-switch.js';
import { installPrincipalCarrier } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';

// A swap closes the backend it displaces. Two things escaped that: a backend staged and then superseded
// before the edge never landed, so nothing closed it (an open database handle for the process's life);
// and the host's boot backend was closed when displaced, though every revert goes back to it.

class Tracked extends MemoryStorageBackend {
  closed = 0;
  served = 0;
  override createStore<T extends { id: string; version: string }>(ns: string) { this.served++; return super.createStore<T>(ns); }
  async close(): Promise<void> { this.closed++; }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) { await quiesced(); await new Promise(r => setTimeout(r, 5)); }
}

test("a superseded staged backend is closed, and the host's own never is", async t => {
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  const boot = new Tracked();
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: boot,
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: () => ({
      loadPlugin:   async () => { throw new Error('no plugins here'); },
      unloadPlugin: async () => false,
      isSubAgent:   () => false,
    }),
  });
  t.after(dispose);
  loaded();
  services.createStore('probe');
  await settle();

  const a = new Tracked(), b = new Tracked();
  void services.register('StorageBackend', a);
  void services.register('StorageBackend', b);
  await settle();
  assert.equal(a.served, 0, 'a never landed');
  assert.equal(a.closed, 1, 'and is closed, being held by nothing');
  assert.ok(b.served > 0, 'b landed');
  assert.equal(boot.closed, 0, "the host's backend is displaced, not closed");

  services.unregister('StorageBackend');
  await settle();
  assert.equal(b.closed, 1, 'withdrawn, b is closed');
  assert.equal(boot.closed, 0, "and the machine is back on the host's, still open");
});
