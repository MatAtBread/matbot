import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hostDirName, rememberCacheRoot } from '../../../host-node/src/fetch/cache-layout.js';

const execFileP = promisify(execFile);

// A fetched plugin's own imports are fetched as Node asks for them. The hooks now run in-thread and answer
// synchronously, so the fetch runs on a worker they wait on; this drives that through a real `import()`,
// which remote-import-hook.test.ts (calling `resolveFetched` directly) does not.
//
// The origin runs on a worker too: this thread is blocked while a fetch is in flight, so a server on it
// could never answer. Nor could it under `module.register()` since Node 24.12.
const ORIGIN = `
const { parentPort, workerData } = require('node:worker_threads');
const server = require('node:http').createServer((req, res) => {
  parentPort.postMessage({ asked: req.url });
  const body = workerData.files[req.url];
  if (body === undefined) { res.statusCode = 404; res.end(); return; }
  res.end(body);
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage({ origin: 'http://127.0.0.1:' + server.address().port }));
parentPort.on('message', () => parentPort.postMessage({ flushed: true }));
`;

async function serve(files: Record<string, string>) {
  const asked: string[] = [];
  let flushed: (() => void) | undefined;
  const worker = new Worker(ORIGIN, { eval: true, workerData: { files } });
  const origin = await new Promise<string>((resolve, reject) => {
    worker.on('message', (m: { asked?: string; origin?: string; flushed?: true }) => {
      if (m.asked !== undefined) asked.push(m.asked);
      if (m.origin !== undefined) resolve(m.origin);
      if (m.flushed) flushed?.();
    });
    worker.once('error', reject);
  });
  // The request log arrives as messages, which queue while this thread is blocked on a fetch; a reply sent
  // after them all is how to know they have landed.
  const requests = async () => {
    await new Promise<void>(resolve => { flushed = resolve; worker.postMessage('flush'); });
    return asked;
  };
  return { origin, requests, stop: () => worker.terminate() };
}

test('a fetched plugin\'s imports are fetched on demand through the in-thread hooks', { timeout: 30_000 }, async () => {
  const srv = await serve({
    '/p/lib/deep.ts': `export { leaf } from '../leaf.js';\nexport const deep: string = 'deep';\n`,
    '/p/leaf.ts': `export const leaf: string = 'leaf';\n`,
  });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-in-thread-fetch-')));
  rememberCacheRoot(join(dir, '.plugins'));   // as materialising into it would
  const hostDir = join(dir, '.plugins', hostDirName(new URL(srv.origin).host));
  try {
    // What a materialise leaves behind: the entry, and the scheme its host was fetched over.
    mkdirSync(join(hostDir, 'p'), { recursive: true });
    writeFileSync(join(hostDir, '.origin'), 'http:');
    writeFileSync(join(hostDir, 'p', 'index.ts'), `export { deep, leaf } from './lib/deep.js';\n`);

    const mod = await import(pathToFileURL(join(hostDir, 'p', 'index.ts')).href);
    assert.equal(mod.deep, 'deep');
    assert.equal(mod.leaf, 'leaf');
    assert.ok(existsSync(join(hostDir, 'p', 'lib', 'deep.ts')), 'fetched into the mirrored tree');
    assert.ok(existsSync(join(hostDir, 'p', 'leaf.ts')));
    // Each import asked for its preferred `.js` name, then the `.ts` that exists, and nothing else.
    assert.deepEqual(await srv.requests(), ['/p/lib/deep.js', '/p/lib/deep.ts', '/p/leaf.js', '/p/leaf.ts']);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Issue #89, end to end: a dependency written as a bare CDN URL, which answers with a module that re-exports a
// file beneath its own path. Mirrored, the first was the FILE `ms@2.1.3` and the second needed that name as a
// directory. The module keeps its URL instead — the `import.meta.url` it would have in a browser — and its
// bare imports reach what a mirrored file's would: the plugins and host singletons linked into the cache.
test('a URL import keeps its URL, and its own imports — root-relative, bare, typed — load', { timeout: 30_000 }, async () => {
  const srv = await serve({
    '/ms@2.1.3': `export { default } from "/ms@2.1.3/es2022/ms.mjs";\nexport { bare } from "fixture-bare";\nexport const self = import.meta.url;\n`,
    '/ms@2.1.3/es2022/ms.mjs': `export default () => '1m';\n`,
    '/typed.ts': `export const typed: string = 'stripped';\n`,
  });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-in-thread-fetch-')));
  rememberCacheRoot(join(dir, '.plugins'));   // as materialising into it would
  const dotPlugins = join(dir, '.plugins');
  const hostDir = join(dotPlugins, 'plugins.example.com');
  try {
    mkdirSync(join(hostDir, 'p'), { recursive: true });
    writeFileSync(join(hostDir, 'p', 'index.ts'),
      `export { default as ms, bare, self } from '${srv.origin}/ms@2.1.3';\nexport { typed } from '${srv.origin}/typed.ts';\n`);
    mkdirSync(join(dotPlugins, 'node_modules', 'fixture-bare'), { recursive: true });
    writeFileSync(join(dotPlugins, 'node_modules', 'fixture-bare', 'package.json'),
      JSON.stringify({ name: 'fixture-bare', type: 'module', exports: './index.js' }));
    writeFileSync(join(dotPlugins, 'node_modules', 'fixture-bare', 'index.js'), `export const bare = 'bare';\n`);

    const mod = await import(pathToFileURL(join(hostDir, 'p', 'index.ts')).href);
    assert.equal(mod.ms(), '1m');
    assert.equal(mod.self, `${srv.origin}/ms@2.1.3`);
    assert.equal(mod.bare, 'bare');
    assert.equal(mod.typed, 'stripped');
    assert.equal(existsSync(join(dotPlugins, hostDirName(new URL(srv.origin).host))), false, 'nothing mirrored under the CDN\'s name');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fetched plugin\'s import that nothing serves fails with the file that asked for it', { timeout: 30_000 }, async () => {
  const srv = await serve({});
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-in-thread-fetch-')));
  rememberCacheRoot(join(dir, '.plugins'));   // as materialising into it would
  const hostDir = join(dir, '.plugins', hostDirName(new URL(srv.origin).host));
  try {
    mkdirSync(join(hostDir, 'p'), { recursive: true });
    writeFileSync(join(hostDir, '.origin'), 'http:');
    writeFileSync(join(hostDir, 'p', 'index.ts'), `export * from './gone.js';\n`);
    await assert.rejects(import(pathToFileURL(join(hostDir, 'p', 'index.ts')).href), (e: NodeJS.ErrnoException) => {
      assert.equal(e.code, 'ERR_MODULE_NOT_FOUND');
      assert.match(e.message, /Cannot fetch "\.\/gone\.js" imported by .*\/p\/index\.ts/);
      return true;
    });
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A blocked thread runs nothing, not even a SIGINT handler, so an origin that takes the connection and never
// answers would freeze matbot for good. Run in a child, with a short timeout: this thread stays free to be the
// origin, and a regression hangs the child rather than the suite.
test('an origin that never answers fails the import instead of freezing the process', { timeout: 30_000 }, async () => {
  const held: import('node:http').ServerResponse[] = [];
  const server = createServer((_req, res) => { held.push(res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-in-thread-stall-')));
  const hostDir = join(dir, '.plugins', hostDirName(`127.0.0.1:${port}`));
  try {
    mkdirSync(join(hostDir, 'p'), { recursive: true });
    writeFileSync(join(hostDir, '.origin'), 'http:');
    writeFileSync(join(hostDir, 'p', 'index.ts'), `export * from './stalled.js';\n`);
    const layout = pathToFileURL(join(import.meta.dirname, '..', '..', '..', 'host-node', 'src', 'fetch', 'cache-layout.js')).href;
    const loader = pathToFileURL(join(import.meta.dirname, '..', '..', '..', 'host-node', 'src', 'fetch', 'remote-loader.js')).href;
    const importer = `(await import(${JSON.stringify(layout)})).rememberCacheRoot(${JSON.stringify(join(dir, '.plugins'))});` +
      `(await import(${JSON.stringify(loader)})).setFetchTimeout(300);` +
      `await import(${JSON.stringify(pathToFileURL(join(hostDir, 'p', 'index.ts')).href)})` +
      `.then(() => console.log('loaded'), e => console.log(e.code, e.message));`;
    const run = await execFileP(process.execPath,
      ['--import', pathToFileURL(join(import.meta.dirname, '..', 'register.js')).href, '--input-type=module', '-e', importer],
      { timeout: 20_000 });
    assert.match(run.stdout, /^ERR_MODULE_NOT_FOUND Cannot fetch "\.\/stalled\.js" .*no answer within 300 ms/);
  } finally {
    for (const res of held) res.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The in-thread hooks see `require()` too, which `register()`'s never did. From inside a fetched tree, a
// `/…` import means a path on the plugin's ORIGIN; a `require('/…')` means a file on this disk, and
// the plugin tool's dependency notes make exactly that call. Reading it as the former made it a fetch.
test('a require of an absolute path from inside a fetched tree reads the file, fetching nothing', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-in-thread-require-')));
  const tree = join(dir, '.plugins', hostDirName('127.0.0.1:9'), 'a');   // port 9 (discard): nothing would answer
  try {
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(dir, 'beside.json'), JSON.stringify({ name: 'beside' }));
    const req = createRequire(join(tree, '_'));
    assert.equal(req(join(dir, 'beside.json')).name, 'beside');
    assert.equal(req.resolve(join(dir, 'beside.json')), join(dir, 'beside.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Issue #116: a cold materialise prefetches the graph its source names, so the import that follows
// makes no request at all — nothing blocks the thread — and a module no hint could predict (a computed
// `import()`) is still fetched on demand by the hook, as before.
test('after a cold materialise, importing the plugin blocks on nothing it could predict', { timeout: 30_000 }, async () => {
  const { materializeRemote } = await import('../../../host-node/src/fetch/remote-cache.js');
  const srv = await serve({
    '/p/package.json': JSON.stringify({ name: '@fixture/matbot-prefetched', keywords: ['matbot-plugin-node'], exports: { '.': './src/index.ts' } }),
    '/p/src/index.ts': [
      `import { plugin } from './plugin.js';`,
      `import type { Shape } from './types.js';`,
      `export { plugin };`,
      `export const late = async (name: string): Promise<Shape> => (await import(name)).shape;`,
    ].join('\n'),
    '/p/src/plugin.ts': `import { helper } from './lib/helper.js';\nexport const plugin = { helper };\n`,
    '/p/src/lib/helper.ts': `export const helper: string = 'helped';\n`,
    '/p/src/types.ts': `export type Shape = string;\n`,
    '/p/src/computed.ts': `export const shape: string = 'computed';\n`,
  });
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'matbot-prefetched-')));
  try {
    const m = await materializeRemote(`${srv.origin}/p/`, join(dir, '.plugins'), dir);
    const before = (await srv.requests()).length;

    const mod = await import(pathToFileURL(m.entry).href);
    assert.equal(mod.plugin.helper, 'helped');
    assert.deepEqual((await srv.requests()).slice(before), [], 'the import fetched nothing: every module was on disk');

    // What the hint could not see is the hook's, as it always was.
    assert.equal(await mod.late('./computed.js'), 'computed');
    assert.deepEqual((await srv.requests()).slice(before), ['/p/src/computed.js', '/p/src/computed.ts']);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
