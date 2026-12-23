import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugins, getFailedPlugins, unloadPluginBySpecifier } from '@matatbread/matbot-core';
import { recordFailedPlugin } from '../../../core/src/registry.js';
import { isNotAPluginError, type MatbotMachine } from '@matatbread/matbot-plugin-api';
import { missingPackageOf } from '../src/plugins/cli-plugins.js';

// Regression guard for the boot crash-loop: a non-plugin entry in matbot.yaml (a bare library
// mistaken for a plugin) once threw out of the startup batch, exiting the process — which, under
// systemd Restart=always, is an unbreakable loop fixable only by hand-editing the config. The
// startup batch must skip such an entry; only an explicit, user-initiated load may throw.
const notAPlugin = new URL('./fixtures/not-a-plugin.ts', import.meta.url).href;

// loadPlugins fails this entry at shape verification, before any service is touched, so a bare stub
// (no resolver) is enough to reach the branch under test.
const stubServices = { resolver: undefined } as unknown as MatbotMachine;

test('startup mode (skip) logs and skips a non-plugin module rather than aborting', async () => {
  const loaded = await loadPlugins(
    [{ spec: notAPlugin, importSpec: notAPlugin }],
    stubServices,
    /* bustCache */ false,
    /* prompt */ undefined,
    'skip',
  );
  assert.deepEqual(loaded, []);
});

// The throw is a *typed* NotAPluginError, not a bare Error — that is the signal the `plugin add` flow
// keys on to roll the specifier back out of matbot.yaml (a permanent "this is a library" fault),
// distinct from a transient setup() failure left in config to retry.
test('interactive mode (throw) surfaces a typed NotAPluginError', async () => {
  await assert.rejects(
    loadPlugins(
      [{ spec: notAPlugin, importSpec: notAPlugin }],
      stubServices,
      /* bustCache */ false,
      /* prompt */ undefined,
      'throw',
    ),
    (e: unknown) => isNotAPluginError(e) && e.specifier === notAPlugin && /not a matbot plugin/.test(e.message),
  );
});

// Graceful failure must not be *silent*: a skipped load is recorded so the `plugin` tool + web UI can
// show it. A light services stub — the store is only touched lazily by settings, and rollback errors
// are caught by the loader, so no-op members suffice for setup() to run and, if it throws, roll back.
const validPlugin  = new URL('./fixtures/valid-plugin.ts', import.meta.url).href;
const throwsInSetup = new URL('./fixtures/throws-in-setup.ts', import.meta.url).href;
const noopServices = {
  resolver:   undefined,
  tools:      { register() {}, remove() {}, resolve: () => null, list: () => [], removeByPlugin() {} },
  Notifier:   { notify() {}, subscribe: () => (async function* () {})(), consume() {} },
  createStore: () => ({ get: async () => null, set: async () => {}, cas: async () => ({ ok: true }), delete: async () => {} }),
  mounted:    { consume() {} },
  hooks:      { register() {}, removeByPlugin() {} },
  systemContext: { register() {}, removeByPlugin() {}, build: async () => '', parts: async () => [] },
  register:   async () => {},
  unregister: () => {},
  registerFrontend: () => {},
  get: () => undefined,
} as unknown as MatbotMachine;

test('skip mode records the load failure so it can be surfaced (not swallowed)', async () => {
  await loadPlugins([{ spec: notAPlugin, importSpec: notAPlugin }], stubServices, false, undefined, 'skip');
  const failed = getFailedPlugins().find(f => f.specifier === notAPlugin);
  assert.ok(failed, 'the skipped non-plugin should be recorded');
  assert.match(failed.error, /not a matbot plugin/);
});

test('a setup() throw is rolled back and recorded in skip mode', async () => {
  const loaded = await loadPlugins([{ spec: throwsInSetup, importSpec: throwsInSetup }], noopServices, false, undefined, 'skip');
  assert.deepEqual(loaded, []);
  const failed = getFailedPlugins().find(f => f.specifier === throwsInSetup);
  assert.ok(failed, 'the plugin that threw in setup() should be recorded');
  assert.match(failed.error, /boom in setup/);
  assert.equal(failed.name, 'throws-in-setup');
});

test('a load the user asked for throws the error setup() did, with what the host noticed', async () => {
  await assert.rejects(
    loadPlugins([{ spec: throwsInSetup, importSpec: throwsInSetup, notes: ['noticed this'] }], noopServices, 'reimported', undefined, 'throw'),
    /boom in setup[^]*noticed this/,
  );
});

// The failure a load reports is downstream of its cause: a dependency the host could not satisfy
// arrives as ERR_MODULE_NOT_FOUND naming a file. Only the host saw the cause, so what it noticed
// while resolving has to survive into the entry the `plugin` tool and web UI read.
test('what the host noticed while resolving is folded into the recorded failure', async () => {
  const missing = new URL('./fixtures/does-not-exist.ts', import.meta.url).href;
  await loadPlugins(
    [{ spec: missing, importSpec: missing, notes: ['imports "left-pad", which resolves nowhere the host can see'] }],
    stubServices, false, undefined, 'skip',
  );
  const failed = getFailedPlugins().find(f => f.specifier === missing);
  assert.ok(failed, 'the failed load should be recorded');
  assert.match(failed.error, /left-pad/);
});

// …and must not outlive the load: a host cannot tell an unused declaration from a fatal one, so a
// plugin that loads anyway reports nothing.
test('notes are dropped when the plugin loads regardless', async () => {
  const loadsAnyway = new URL('./fixtures/loads-despite-notes.ts', import.meta.url).href;
  const loaded = await loadPlugins(
    [{ spec: loadsAnyway, importSpec: loadsAnyway, notes: ['declares a dependency on "left-pad"'] }],
    noopServices, false, undefined, 'skip',
  );
  assert.equal(loaded.length, 1);
  assert.equal(getFailedPlugins().some(f => f.specifier === loadsAnyway), false);
});

// `resolver.version(spec)` starts from the config specifier, and a bare name, a URL or a version range
// locates no manifest — so a plugin configured by name reported no version at all in `plugin list`,
// while the identical plugin configured by path reported one. The host read the package.json it
// imported; it just had no channel to say so. (`name` had one, which is why identity was unaffected.)
test('a version the host read is used, where resolving the specifier finds none', async () => {
  const bareName = '@fixtures/valid-plugin';
  const resolverServices = {
    ...noopServices,
    resolver: { identify: async () => bareName, version: async () => undefined },
  } as unknown as MatbotMachine;

  const [withHost] = await loadPlugins(
    [{ spec: bareName, importSpec: validPlugin, name: bareName, version: '0.4.5' }],
    resolverServices, false, undefined, 'throw',
  );
  assert.equal(withHost?.version, '0.4.5');
  await unloadPluginBySpecifier(bareName, resolverServices);

  const [without] = await loadPlugins(
    [{ spec: bareName, importSpec: validPlugin, name: bareName }],
    resolverServices, false, undefined, 'throw',
  );
  assert.ok(without);
  assert.equal(without.version, undefined, 'and nothing is invented when neither side knows');
});

// A page has no compiler to read a plugin's contracts with after the fact, so the host reads them as it
// loads it and the loader carries them onto the plugin, where a browser ToolTypeIndex finds them.
test('tool contracts the host read are stamped on the plugin', async () => {
  const toolContracts = { probe: { params: '{ q: string }', result: 'number' } };
  const [stamped] = await loadPlugins([{ spec: 'stamped', name: 'stamped', importSpec: validPlugin, toolContracts }], noopServices, false, undefined, 'throw');
  assert.deepEqual(stamped?.toolContracts, toolContracts);
  const [plain] = await loadPlugins([{ spec: 'unstamped', name: 'unstamped', importSpec: validPlugin }], noopServices, false, undefined, 'throw');
  assert.equal(plain !== undefined && 'toolContracts' in plain, false);
});

test('a successful load clears a prior recorded failure for the same specifier', async () => {
  recordFailedPlugin({ specifier: validPlugin, error: 'stale failure from a previous boot' });
  assert.ok(getFailedPlugins().some(f => f.specifier === validPlugin));

  const loaded = await loadPlugins([{ spec: validPlugin, importSpec: validPlugin }], noopServices, false, undefined, 'skip');
  assert.equal(loaded.length, 1);
  assert.equal(getFailedPlugins().some(f => f.specifier === validPlugin), false, 'a successful load must clear the stale failure');
});

// A plugin whose own bare import cannot be resolved: the failure the `plugin` tool has to EXPLAIN, since
// an http-fetched plugin brings no dependency graph. The tool reads ERR_MODULE_NOT_FOUND off the error to
// name the missing package and offer to install it — and the rethrow used to build a bare
// `new Error(message)`, dropping the code, so that branch was dead for every http plugin. It failed
// silently, because the branch it fell through to still printed the underlying message.
const missingDep = new URL('./fixtures/imports-missing-dep.ts', import.meta.url).href;

test('an unresolvable import rethrows with the original code and cause intact', async () => {
  await assert.rejects(
    loadPlugins([{ spec: missingDep, importSpec: missingDep }], stubServices, false, undefined, 'throw'),
    (e: unknown) => {
      assert.ok(e instanceof Error);
      assert.equal((e as NodeJS.ErrnoException).code, 'ERR_MODULE_NOT_FOUND',
        'the code must survive the wrapper: the plugin tool keys its remedy on it');
      assert.ok((e as { cause?: unknown }).cause instanceof Error, 'the original error must be the cause');
      assert.match(e.message, /no-such-package-anywhere/);
      // The seam itself, end to end: what the loader throws must be what the tool can read.
      assert.equal(missingPackageOf(e), 'no-such-package-anywhere');
      return true;
    },
  );
});

// Its keywords are what make a package a plugin. A host that can read the declaration refuses a package
// that has none BEFORE importing it — a library has top-level code of its own — which is what lets a
// shared helper package sit beside the plugins without ever being mistaken for one.
const undeclared = { ...noopServices, resolver: { identify: async () => 'x', runtimes: async () => undefined } } as unknown as MatbotMachine;
const declared   = { ...noopServices, resolver: { identify: async () => 'declared-plugin', runtimes: async () => ['node'] } } as unknown as MatbotMachine;

test('a package whose keywords declare no plugin is refused unimported', async () => {
  // not-a-plugin would fail the shape check IF it were imported; the refusal must name the declaration instead.
  await loadPlugins([{ spec: notAPlugin, importSpec: notAPlugin }], undeclared, false, undefined, 'skip');
  const failed = getFailedPlugins().find(f => f.specifier === notAPlugin);
  assert.ok(failed);
  assert.match(failed.error, /does not declare a matbot plugin/);
  assert.doesNotMatch(failed.error, /does not export/);

  await assert.rejects(
    loadPlugins([{ spec: notAPlugin, importSpec: notAPlugin }], undeclared, false, undefined, 'throw'),
    (e: unknown) => isNotAPluginError(e) && /"matbot-plugin-node".* in its "keywords"/.test(e.message),
  );
  await assert.rejects(
    loadPlugins([{ spec: notAPlugin, importSpec: notAPlugin, runtimes: [] }], stubServices, false, undefined, 'throw'),
    (e: unknown) => isNotAPluginError(e), 'an empty declaration names no runtime either',
  );
});

// A resolver that finds no package at all says so, and that is a load failure carrying its reason and code
// — never "does not declare a matbot plugin", which reads as "this is a library" and has `plugin add` disown it.
test('a package the resolver cannot find is reported as not found, not as not a plugin', async () => {
  const spec = 'no-such-adapter-anywhere';
  const missing = {
    ...noopServices,
    resolver: {
      identify: async () => spec,
      runtimes: async () => { throw Object.assign(new Error(`Cannot find package "${spec}": it is not installed.`), { code: 'ERR_MODULE_NOT_FOUND' }); },
    },
  } as unknown as MatbotMachine;

  assert.deepEqual(await loadPlugins([spec], missing, false, undefined, 'skip'), []);
  const failed = getFailedPlugins().find(f => f.specifier === spec);
  assert.ok(failed);
  assert.match(failed.error, /not installed/);
  assert.doesNotMatch(failed.error, /does not declare/);

  await assert.rejects(
    loadPlugins([spec], missing, false, undefined, 'throw'),
    (e: unknown) => e instanceof Error && !isNotAPluginError(e) && /not installed/.test(e.message)
      && (e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND',
  );
});

// (A host with no way to read a declaration imports as before: every test above loads with no resolver.)
test('a declared plugin loads as before', async () => {
  assert.equal((await loadPlugins([{ spec: validPlugin, importSpec: validPlugin }], declared, false, undefined, 'skip')).length, 1);
});
