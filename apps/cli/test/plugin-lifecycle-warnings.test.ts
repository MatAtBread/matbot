import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { assembleMachine, loadPlugins, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { PLUGIN_API_VERSION, type MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { installCarriers } from '@matatbread/matbot-host-node';
import { unloadPlugin } from '../../../core/src/registry.js';

// matbot warns when a plugin is run outside its lifecycle contract (docs/DEVELOPING.md), where that shows for
// certain, and loads it all the same.

declare global { var lifecycleFixture: Record<string, MatbotPluginSpec> | undefined }

/** A module exporting `spec` itself, so two URLs of it are two packages exporting one `plugin` object. */
function moduleOf(key: string, spec: MatbotPluginSpec, n = 0): string {
  (globalThis.lifecycleFixture ??= {})[key] = spec;
  return `data:text/javascript,export const plugin = globalThis.lifecycleFixture[${JSON.stringify(key)}]; // ${n}`;
}

function machine(t: TestContext) {
  installCarriers();
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new MemoryStorageBackend(), vault: new VaultImpl({}), providers: new ProviderRegistryImpl([]), version: 'test',
    host: () => ({
      loadPlugin: async () => { throw new Error('not used'); }, unloadPlugin: async () => false, isSubAgent: () => false,
    }),
  });
  loaded();
  t.after(dispose);
  const warned: string[] = [];
  const warn = t.mock.method(console, 'warn', (...a: unknown[]) => { warned.push(a.join(' ')); });
  t.after(() => warn.mock.restore());
  const load = (name: string, url: string) => loadPlugins([{ spec: name, importSpec: url, name, runtimes: ['node'] }], services, false, undefined, 'throw');
  return { services, load, contract: () => warned.filter(w => !/Unloading plugin/.test(w)) };
}

test('a plugin set up again after a clean teardown gives no warning', async t => {
  const { services, load, contract } = machine(t);
  const url = moduleOf('clean', { apiVersion: PLUGIN_API_VERSION, async setup() {}, async teardown() {} });
  for (let i = 0; i < 3; i++) { await load('clean', url); await unloadPlugin('clean', services); }
  assert.deepEqual(contract(), []);
});

test('setup() on a module whose teardown() threw is warned of once, naming the plugin', async t => {
  const { services, load, contract } = machine(t);
  let fail = true;
  const url = moduleOf('unclean', { apiVersion: PLUGIN_API_VERSION, async setup() {}, async teardown() { if (fail) throw new Error('socket stuck'); } });
  await load('unclean', url);
  await assert.rejects(unloadPlugin('unclean', services), /socket stuck/);
  fail = false;
  await load('unclean', url);
  assert.equal(contract().length, 1);
  assert.match(contract()[0]!, /"unclean".*last teardown\(\) failed \(socket stuck\).*Restart matbot/);
  await unloadPlugin('unclean', services);
  await load('unclean', url);
  assert.equal(contract().length, 1, 'once: the teardown since was clean');
  await unloadPlugin('unclean', services);
});

test('two packages exporting one plugin object are warned of, and both load', async t => {
  const { services, load, contract } = machine(t);
  const spec: MatbotPluginSpec = { apiVersion: PLUGIN_API_VERSION, async setup() {} };
  await load('first', moduleOf('shared', spec, 1));
  const [second] = await load('second', moduleOf('shared', spec, 2));
  assert.equal(second?.name, 'second');
  assert.equal(contract().length, 1);
  assert.match(contract()[0]!, /"second" exports the same `plugin` object as "first"/);
  await unloadPlugin('first', services);
  await unloadPlugin('second', services);
  await load('second', moduleOf('shared', spec, 2));
  assert.equal(contract().length, 1, 'alone, it is no longer shared');
  await unloadPlugin('second', services);
});

test('a setup() that fails is torn down, and trying again gives no warning', async t => {
  const { services, load, contract } = machine(t);
  let fail = true;
  const url = moduleOf('flaky', { apiVersion: PLUGIN_API_VERSION, async setup() { if (fail) throw new Error('no key'); }, async teardown() {} });
  t.mock.method(console, 'error', () => {});
  await assert.rejects(load('flaky', url), /no key/);
  fail = false;
  await load('flaky', url);
  assert.deepEqual(contract(), []);
  await unloadPlugin('flaky', services);
});
