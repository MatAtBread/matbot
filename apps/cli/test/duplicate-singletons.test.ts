import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findDuplicateSingletons, describeDuplicateSingleton } from '@matatbread/matbot-host-node';
import { probeSingletons } from '../../../host-node/src/singletons.js';
import { DIR_LINK } from './fixtures/dir-link.ts';

// Under the module hooks, which this suite runs with, what is reported is what was imported; a host without them
// asks what each place would resolve (`probeSingletons`), which most of these drive with fixtures nothing imports.
//
// `plugin-api` and `core` are shared across the plugin/host boundary, and a second copy is a different
// module object. matbot is hardened against that (state on `globalThis`, brand-checked errors), so the
// duplication is survivable — which is exactly why nothing would otherwise ever mention it.
//
// The whole difficulty is that most paths which LOOK like a duplicate are not: the symlink farm under
// `.plugins/node_modules`, a compiled plugin's scaffold link and a provisioned plugin dir all contain an
// entry named `@matatbread/matbot-plugin-api` pointing AT the host's copy. Hence realpath, not existence.

const API = '@matatbread/matbot-plugin-api';
const run = promisify(execFile);
const hostApiDir = fileURLToPath(new URL('../../../plugin-api/', import.meta.url));

/** A resolvable package under `<dir>/node_modules`, either a real copy or a link to the host's. */
async function install(dir: string, opts: { link?: boolean; version?: string }): Promise<string> {
  const at = join(dir, 'node_modules', API);
  await mkdir(join(at, '..'), { recursive: true });
  if (opts.link === true) { await symlink(hostApiDir.replace(/\/$/, ''), at, DIR_LINK); return at; }
  await mkdir(at, { recursive: true });
  await writeFile(join(at, 'package.json'), JSON.stringify({ name: API, version: opts.version, main: 'index.js' }));
  await writeFile(join(at, 'index.js'), 'export const PLUGIN_API_VERSION = "0.4";\n');
  return at;
}

async function scratch(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-dup-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test('nothing is reported when every path leads to the host copy', async () => {
  const { dir, cleanup } = await scratch();
  try {
    // a link, which is what the symlink farm and the compiled-plugin scaffold both write
    await install(dir, { link: true });
    assert.deepEqual(probeSingletons({ configDir: dir, plugins: [] }), []);

    // …and a plugin dir carrying the same link
    const pluginDir = join(dir, 'my-plugin');
    await mkdir(pluginDir, { recursive: true });
    await install(pluginDir, { link: true });
    const found = probeSingletons({
      configDir: dir,
      plugins: [{ name: 'my-plugin', resolvedUrl: pathToFileURL(join(pluginDir, 'index.ts')).href }],
    });
    assert.deepEqual(found, [], 'a link to the host is the mechanism, not a fault');
  } finally {
    await cleanup();
  }
});

// The shape the http route now writes: `.plugins/node_modules/@matatbread/matbot-plugin-api` → the host's
// own directory, which is how a fetched plugin's bare import reaches the host copy at all. It is the most
// duplicate-LOOKING thing in the tree and must stay silent, or the feature that makes that route work would
// report itself as the fault it exists to avoid.
test('the singleton link the remote cache writes is not a duplicate', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const fetched = join(dir, '.plugins', 'raw.githubusercontent.com', 'o', 'r', 'plugins', 'thing');
    await mkdir(fetched, { recursive: true });
    await install(join(dir, '.plugins'), { link: true });        // linkHostSingletons' output
    const found = probeSingletons({
      configDir: dir,
      plugins: [{ name: '@fixture/matbot-thing', resolvedUrl: pathToFileURL(join(fetched, 'index.ts')).href }],
    });
    assert.deepEqual(found, [], 'a link to the host is the mechanism, not a fault');
  } finally {
    await cleanup();
  }
});

test('a real second copy is reported, naming both versions and where it is', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const at = await install(dir, { version: '0.4.4' });
    const found = probeSingletons({ configDir: dir, plugins: [] });
    assert.equal(found.length, 1, `expected one duplicate, got ${JSON.stringify(found)}`);
    const dup = found[0]!;
    assert.equal(dup.package, API);
    assert.equal(dup.version, '0.4.4', "the other copy's version");
    assert.notEqual(dup.hostVersion, '0.4.4');
    assert.match(dup.hostVersion, /^\d+\.\d+\.\d+/, "and the host's, so a skew is visible");
    assert.equal(dup.dir, await realpath(at));
    // both versions and the location have to appear in the line a user actually reads
    const line = describeDuplicateSingleton(dup);
    assert.ok(line.includes('0.4.4') && line.includes(dup.hostVersion) && line.includes(dup.dir), line);
  } finally {
    await cleanup();
  }
});

test('a plugin resolving to the second copy is named as reaching it', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const pluginDir = join(dir, 'npm-installed-plugin');
    await mkdir(pluginDir, { recursive: true });
    await install(pluginDir, { version: '0.3.1' });
    const found = probeSingletons({
      configDir: dir,
      plugins: [{ name: '@vendor/matbot-thing', resolvedUrl: pathToFileURL(join(pluginDir, 'src', 'index.ts')).href }],
    });
    assert.equal(found.length, 1);
    assert.deepEqual(found[0]!.reachedFrom, ['@vendor/matbot-thing'],
      'attribution is the point: it says which plugin is holding the other copy');
    assert.equal(found[0]!.version, '0.3.1');
  } finally {
    await cleanup();
  }
});

test('one copy reached from several places is one finding, not several', async () => {
  const { dir, cleanup } = await scratch();
  try {
    await install(dir, { version: '0.4.4' });          // at the config dir, so everything below inherits it
    const a = join(dir, 'plugin-a'), b = join(dir, 'plugin-b');
    await mkdir(a, { recursive: true }); await mkdir(b, { recursive: true });
    const found = probeSingletons({
      configDir: dir,
      plugins: [
        { name: 'plugin-a', resolvedUrl: pathToFileURL(join(a, 'index.ts')).href },
        { name: 'plugin-b', resolvedUrl: pathToFileURL(join(b, 'index.ts')).href },
      ],
    });
    assert.equal(found.length, 1, 'deduped by copy, not multiplied by reader');
    assert.equal(found[0]!.reachedFrom.length, 3, 'and every reader is listed');
    assert.ok(found[0]!.reachedFrom.includes('plugin-a') && found[0]!.reachedFrom.includes('plugin-b'));
  } finally {
    await cleanup();
  }
});

test('a plugin with no local location is skipped, not guessed at', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const found = probeSingletons({
      configDir: dir,
      plugins: [{ name: 'built-by-hand' }, { name: 'fetched', resolvedUrl: 'https://esm.sh/x/index.ts' }],
    });
    assert.deepEqual(found, [], 'absence is not duplication');
  } finally {
    await cleanup();
  }
});

// This repo is the case that matters most: the checkout must be quiet, or the warning is noise everyone
// learns to ignore.
test('this workspace reports no duplication', async () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const found = findDuplicateSingletons({ configDir: repo, plugins: [] });
  assert.deepEqual(found, [], `a source checkout must be silent; got ${JSON.stringify(found)}`);
});

// The application's own install is probed through what it depends on: a copy nested under a bundled adapter is
// reached by no plugin anyone configured.
test('a copy nested under one of the application\'s dependencies is reported, naming it', async () => {
  const { dir, cleanup } = await scratch();
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'bundled-adapter': '*', [API]: '*' } }));
    const adapter = join(dir, 'node_modules', 'bundled-adapter');
    await mkdir(adapter, { recursive: true });
    await writeFile(join(adapter, 'package.json'), JSON.stringify({ name: 'bundled-adapter', version: '1.0.0', main: 'index.js' }));
    await writeFile(join(adapter, 'index.js'), '');
    await install(adapter, { version: '0.3.1' });
    const found = findDuplicateSingletons({ appDir: dir, plugins: [] });
    assert.deepEqual(found.map(d => [d.version, d.reachedFrom]), [['0.3.1', ['bundled-adapter']]]);
  } finally {
    await cleanup();
  }
});

// This suite runs under host-node's hooks, so a copy of the host's major is never loaded (singleton-hooks.js).
test('a copy the hooks replace is reported only when it is a newer minor than the host\'s', async () => {
  const hostVersion = (JSON.parse(await readFile(join(hostApiDir, 'package.json'), 'utf8')) as { version: string }).version;
  const [major, minor] = hostVersion.split('.').map(Number) as [number, number];
  const { dir, cleanup } = await scratch();
  try {
    await install(dir, { version: `${major}.${minor}.999` });
    assert.deepEqual(probeSingletons({ configDir: dir, plugins: [] }), []);

    await install(dir, { version: `${major}.${minor + 1}.0` });
    const [dup, ...rest] = probeSingletons({ configDir: dir, plugins: [] });
    assert.deepEqual(rest, []);
    assert.equal(dup?.redirected, true);
    assert.match(describeDuplicateSingleton(dup!), /newer than this host's .* given the host's instead/);
  } finally {
    await cleanup();
  }
});

test('a query error and a marker\'s call frames cross from one copy of plugin-api to another', async () => {
  const src = new URL('./src/', pathToFileURL(join(hostApiDir, '/')));
  const load = (file: string) => Promise.all(['a', 'b'].map(c => import(new URL(`${file}?copy=${c}`, src).href)));
  const [errA, errB] = await load('errors.ts');
  assert.notEqual(errA, errB, 'two module objects, or this proves nothing');
  assert.ok(errB.isStoreQueryError(errA.storeQueryError('bad', '/where', 'MALFORMED')));
  const [framesA, framesB] = await load('call-frames.ts');
  const ev = framesA.withCallFrames({ type: 'marker', creator: 'x', data: {} }, [{ tool: 't' }]);
  assert.deepEqual(framesB.callFramesOf(ev), [{ tool: 't' }]);
});

/** A plugin directory whose entry imports `imports`, each a package of its own under its node_modules. */
async function pluginImporting(dir: string, name: string, copies: Record<string, string>, imports: readonly string[]): Promise<string> {
  const at = join(dir, name);
  for (const [pkg, version] of Object.entries(copies)) {
    const copy = join(at, 'node_modules', pkg);
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, 'package.json'), JSON.stringify({ name: pkg, version, type: 'module', exports: './index.js' }));
    await writeFile(join(copy, 'index.js'), 'export const copy = true;\n');
  }
  await writeFile(join(at, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module' }));
  await writeFile(join(at, 'index.js'), imports.map(i => `import '${i}';\n`).join(''));
  return pathToFileURL(join(at, 'index.js')).href;
}

const CORE = '@matatbread/matbot-core';

test('a copy passed over for the host\'s is logged once, and is no duplicate', async t => {
  const { version } = JSON.parse(await readFile(join(hostApiDir, 'package.json'), 'utf8')) as { version: string };
  const { dir, cleanup } = await scratch();
  t.after(cleanup);
  const url = await pluginImporting(dir, 'own-copy', { [API]: version }, [API]);
  const debug = t.mock.method(console, 'debug', () => {});
  await import(url);
  await import(`${url}?again`);
  const said = debug.mock.calls.map(c => String(c.arguments[0])).filter(l => l.includes('own-copy'));
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.match(said[0]!, /has its own @matatbread\/matbot-plugin-api .* is given this host's/);
  assert.deepEqual(findDuplicateSingletons({ plugins: [{ name: 'own-copy', resolvedUrl: url }] }).filter(d => d.dir.includes('own-copy')), []);
});

test('a copy of core a plugin has and does not import is not reported', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const url = await pluginImporting(dir, 'tested-plugin', { [CORE]: '0.9.0' }, []);
    await import(url);
    const plugins = [{ name: 'tested-plugin', resolvedUrl: url }];
    assert.deepEqual(findDuplicateSingletons({ plugins }), []);
    assert.deepEqual(probeSingletons({ plugins }), [], 'nor without the hooks: no plugin imports core');
  } finally {
    await cleanup();
  }
});

test('a copy that was imported is reported, naming the plugin, until the plugin is given the host\'s', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const url = await pluginImporting(dir, 'nested', { [CORE]: '0.9.0', [API]: '0.3.1' }, [CORE, API]);
    await import(url);
    const report = (name: string) => findDuplicateSingletons({ plugins: [{ name, resolvedUrl: url }] })
      .filter(d => d.dir.includes('nested')).map(d => [d.package, d.version, d.reachedFrom]);
    assert.deepEqual(report('as-configured'), [[CORE, '0.9.0', ['as-configured']], [API, '0.3.1', ['as-configured']]]);

    // Its own copies gone, and a link to the host's found above it: a reload records what it is given now.
    await rm(join(dir, 'nested', 'node_modules'), { recursive: true });
    await install(dir, { link: true });
    await writeFile(join(dir, 'nested', 'index.js'), `import '${API}';\n`);
    await import(`${url}?again`);
    assert.deepEqual(report('as-configured').map(d => d[0]), [CORE], 'core is no longer imported there, but its copy did load');
  } finally {
    await cleanup();
  }
});

// The case the duplicate is the CAUSE of: a plugin importing what its own older copy of plugin-api does not
// export fails to load, boot carries on past it, and only loaded plugins used to be probed, so the one directory
// holding the diagnosis was the one nobody looked in. It is a real boot, because that is the seam: boot is what
// knows which specifiers failed and where they resolved to.
test('a plugin that failed to load is probed too, so its nested copy is named beside the failure', async () => {
  const { dir, cleanup } = await scratch();
  try {
    const pluginDir = join(dir, 'skew');
    await mkdir(pluginDir, { recursive: true });
    await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
      name: 'skew-plugin', version: '1.0.0', type: 'module', exports: { '.': './index.js' }, keywords: ['matbot-plugin-node'],
    }));
    await writeFile(join(pluginDir, 'index.js'),
      `import { notInTheOldCopy } from '${API}';\nexport const plugin = { apiVersion: '1.0', async setup() {} };\n`);
    await install(pluginDir, { version: '0.3.1' });
    await writeFile(join(pluginDir, 'node_modules', API, 'package.json'), JSON.stringify({ name: API, version: '0.3.1', type: 'module', main: 'index.js' }));
    const config = join(dir, 'matbot.yaml');
    await writeFile(config, [
      'providers:', '  none:', "    module: '@matatbread/matbot-provider-chatjimmy'", '    endpoint: http://127.0.0.1:9', '    model: none',
      'plugins:', '  - ./skew', '',
    ].join('\n'));

    const cliDir = fileURLToPath(new URL('..', import.meta.url));
    const { stderr } = await run(process.execPath, [
      '--import', pathToFileURL(join(cliDir, 'register.js')).href, join(cliDir, 'src', 'index.ts'),
      '--config', config, '--dump-tools', join(dir, 'tools.json'),
    ], { cwd: dir, timeout: 60_000 });
    assert.match(stderr, /Skipping plugin "\.\/skew"/, 'the failure');
    assert.match(stderr, /Two copies of @matatbread\/matbot-plugin-api.*holds 0\.3\.1 \(reached from \.\/skew\)/, 'and why');
  } finally {
    await cleanup();
  }
});
