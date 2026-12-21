import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugins, ProviderRegistryImpl } from '@matatbread/matbot-core';
import { unloadPlugin } from '../../../core/src/registry.js';
import { unifyServices } from '../../../core/src/machine/host-machine.js';
import { MemoryStore } from '@matatbread/matbot-plugin-api/storage-base';
import type { MatbotMachine, ProviderConfig } from '@matatbread/matbot-plugin-api';

// A plugin contributing provider profiles from a store of its own registers them at setup, and its
// teardown reverts them, so unloading it leaves the host's boot set as it was.
const fixture = new URL('./fixtures/provider-store.ts', import.meta.url).href;

test('a plugin contributes a provider from its own store, and unloading it reverts the provider', async () => {
  const base: ProviderConfig = { name: 'base', module: '@x/adapter', model: 'm' } as ProviderConfig;
  const providers = new ProviderRegistryImpl([['base', base]]);
  const stores = new Map<string, MemoryStore<{ id: string; version: string }>>();
  const services = unifyServices({
    providers,
    mounted:      { observe: () => () => {}, consume: () => () => {} },
    tools:        { register() {}, remove() {}, resolve: () => null, list: () => [], removeByPlugin() {} },
    Notifier:     { notify() {}, subscribe: () => (async function* () {})(), consume() {} },
    createStore:  (ns: string) => { let s = stores.get(ns); if (!s) stores.set(ns, s = new MemoryStore()); return s; },
    hooks:        { register() {}, removeByPlugin() {} },
    systemContext:{ register() {}, removeByPlugin() {}, build: async () => '', parts: async () => [] },
    register:     async () => {},
    unregister:   () => {},
    registerFrontend: () => {},
  } as unknown as MatbotMachine, () => undefined);

  const warn = console.warn;
  console.warn = () => {};
  try {
    await loadPlugins([{ spec: fixture, importSpec: fixture }], services, false, undefined, 'skip');
    assert.deepEqual(providers.resolve('base-viastore'), { ...base, name: 'base-viastore' });
    await unloadPlugin('provider-store', services);
    assert.equal(providers.resolve('base-viastore'), undefined);
    assert.deepEqual(providers.resolve('base'), base, 'the configured provider is untouched');
  } finally { console.warn = warn; }
});
