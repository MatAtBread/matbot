import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nodePluginResolver } from '@matatbread/matbot-host-node';
import { locateSpecifier } from '../src/specifiers.js';

// `PluginResolver.locate` answers "where is the code this specifier names" the way the host would load it,
// for a plugin that takes a specifier as data. The CLI's answer has to be its acquisition rules minus the
// acquiring: a storage-copy plugin asked for `@matatbread/matbot-storage-sqlite` in this checkout found
// nothing, while `plugin add` of the same name loaded it from `plugins/storage/sqlite`.

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const sqliteEntry = pathToFileURL(join(repo, 'plugins/storage/sqlite/src/index.ts')).href;

test('the CLI locates a checkout plugin by name and by path, at one entry', async () => {
  assert.equal(await locateSpecifier('@matatbread/matbot-storage-sqlite', repo), sqliteEntry);
  assert.equal(await locateSpecifier('./plugins/storage/sqlite', repo), sqliteEntry);
  assert.equal(await locateSpecifier(join(repo, 'plugins/storage/sqlite'), repo), sqliteEntry);
});

test('the CLI locates nothing it would have to acquire, and nothing that is not there', async () => {
  assert.equal(await locateSpecifier('@matatbread/matbot-not-a-real-plugin', repo), undefined);
  assert.equal(await locateSpecifier('./plugins/no-such-plugin', repo), undefined);
  assert.equal(await locateSpecifier('github:MatAtBread/matbot-email', repo), undefined);
  assert.equal(await locateSpecifier('https://example.com/plugin/', repo), undefined);
});

test('the bare node resolver locates a path or an installed package, and nothing else', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-locate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules', '@x', 'store');
  await mkdir(join(pkg, 'src'), { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@x/store', type: 'module', exports: './src/index.js' }));
  await writeFile(join(pkg, 'src', 'index.js'), 'export const plugin = {};');
  const entry = pathToFileURL(join(pkg, 'src', 'index.js')).href;

  const resolver = nodePluginResolver(dir);
  assert.equal(await resolver.locate?.('@x/store'), entry);
  assert.equal(await resolver.locate?.('./node_modules/@x/store'), entry);
  assert.equal(await resolver.locate?.('@x/absent'), undefined);
  assert.equal(await resolver.locate?.('./absent'), undefined);
});
