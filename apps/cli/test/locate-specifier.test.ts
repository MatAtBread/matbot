import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import { nodePluginResolver } from '../../../host-node/src/plugin-resolver.js';
import { createAcquirer } from '@matatbread/matbot-host-node/fetch';
import { materializeRemote } from '../../../host-node/src/fetch/remote-cache.js';

// `PluginResolver.locate` answers "where is the code this specifier names" the way the host would load it,
// for a plugin that takes a specifier as data. The CLI's answer has to be its acquisition rules minus the
// acquiring: a storage-copy plugin asked for `@matatbread/matbot-storage-sqlite` in this checkout found
// nothing, while `plugin add` of the same name loaded it from `plugins/storage/sqlite`.

const repo = fileURLToPath(new URL('../../../', import.meta.url));
// As the CLI boots its acquirer: the cache beside the project, the CLI's own install after it.
const locateSpecifier = (spec: string, dir: string) =>
  createAcquirer({ projectDir: dir, cacheDir: join(dir, '.plugins'), appDir: join(import.meta.dirname, '..') }).locate(spec);
const sqliteEntry = pathToFileURL(join(repo, 'plugins/storage/sqlite/src/index.ts')).href;

test('the CLI locates a checkout plugin by name and by path, at one entry', async () => {
  assert.equal(await locateSpecifier('@matatbread/matbot-storage-sqlite', repo), sqliteEntry);
  assert.equal(await locateSpecifier('./plugins/storage/sqlite', repo), sqliteEntry);
  assert.equal(await locateSpecifier(join(repo, 'plugins/storage/sqlite'), repo), sqliteEntry);
});

test('the CLI locates nothing it would have to acquire, and nothing that is not there', async () => {
  assert.equal(await locateSpecifier('@matatbread/matbot-not-a-real-plugin', repo), undefined);
  assert.equal(await locateSpecifier('./plugins/no-such-plugin', repo), undefined);
  assert.equal(await locateSpecifier('github:MatAtBread/matbot-no-such-plugin', repo), undefined);
  assert.equal(await locateSpecifier('https://example.com/plugin/', repo), undefined);
});

// A remote plugin already in `.plugins/` needs no fetch, so it locates: at the file a warm boot would import,
// read from the mirrored tree with nothing asked of the server. Storage-copy offered a cached remote storage
// plugin (as `plugin discover_local` lists it) and could not open it.
test('the CLI locates a remote plugin already cached, and asks the network nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-locate-remote-'));
  const requests: string[] = [];
  const files: Record<string, string> = {
    '/p/package.json': JSON.stringify({ name: '@fixture/matbot-remote-store', keywords: ['matbot-plugin-node'], exports: { '.': './index.ts' } }),
    '/p/index.ts': 'export const plugin = {};\n',
  };
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? '');
    const body = files[req.url ?? ''];
    res.writeHead(body === undefined ? 404 : 200).end(body ?? '');
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const addr = server.address();
  const origin = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`;
  t.after(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(await locateSpecifier(`${origin}/p/`, dir), undefined, 'not cached: nothing to locate');
  assert.deepEqual(requests, [], 'and nothing was fetched to find out');

  const cached = await materializeRemote(`${origin}/p/`, join(dir, '.plugins'), dir);
  requests.length = 0;
  const entry = pathToFileURL(cached.entry).href;
  assert.equal(await locateSpecifier(`${origin}/p/`, dir), entry);
  assert.equal(await locateSpecifier(`${origin}/p/package.json`, dir), entry);
  assert.equal(await locateSpecifier(`${origin}/p/index.ts`, dir), entry);
  assert.equal(await locateSpecifier(`${origin}/elsewhere/`, dir), undefined);
  assert.deepEqual(requests, [], 'a cached plugin is located from disk alone');
});

test('the bare node resolver locates a path or an installed package, and nothing else', async t => {
  // Real path: node resolves through symlinks, and macOS's tmpdir is one (/var → /private/var).
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'matbot-locate-')));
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
