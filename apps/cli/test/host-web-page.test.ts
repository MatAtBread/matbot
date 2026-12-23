import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import http from 'node:http';
import { promisify } from 'node:util';
import { buildHostWeb } from '@matatbread/matbot-host-web/build';

// host-web's page script, as an embedding page uses it: loaded with a <script> before the page's own module,
// which then imports matbot by package name, assembles a machine and loads a plugin fetched by URL. Run in
// headless Chrome, because what is being tested is the page: the import map, the blob modules, and that the
// plugin's bare import of plugin-api is the page's one copy (its `PLUGIN_API_VERSION` is checked by the
// loader, and its tool answers through core's registry).

const CHROME = [
  process.env['CHROME_PATH'],
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(p => p !== undefined && existsSync(p));

// sucrase's own ESM build imports `./x` with no extension, which esm.sh adds in real use. The fetched plugin
// below is plain JavaScript, so only sucrase's parser is loaded (to rewrite its imports), and served from here.
const sucraseRoot = dirname(createRequire(import.meta.resolve('@matatbread/matbot-host-web/build')).resolve('sucrase/package.json'));

const page = `<!doctype html><html><head>
<script src="/matbot-host-web.js"></script>
<script type="module">
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createSession, invokeTool, toolResult } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-web';
try {
  installCarriers();
  const { services, loaded } = assembleMachine({
    bootBackend: new MemoryStorageBackend(),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'page',
    host:        createHost({ sucrase: location.origin + '/sucrase' }),
  });
  await services.loadPlugin(location.origin + '/plugin/');
  loaded();
  const answer = await toolResult(invokeTool(services, 'page_echo', { text: 'hi' }, { session: createSession(), signal: AbortSignal.timeout(5000) }));
  // A plugin that fails as it loads: a load the page asked for says why, not that nothing loaded.
  const broken = await services.loadPlugin(location.origin + '/broken/').then(() => 'loaded', e => String(e && e.message || e));
  document.body.dataset.result = JSON.stringify({ ...answer, broken });
} catch (e) {
  document.body.dataset.result = 'error: ' + (e && e.stack || e);
}
</script></head><body></body></html>`;

const plugin: Record<string, string> = {
  '/plugin/package.json': JSON.stringify({ name: 'page-echo', version: '1.0.0', keywords: ['matbot-plugin-browser'], exports: './index.js' }),
  '/plugin/index.js': `import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';\nimport { echo } from './echo.js';\n` +
                      `export const plugin = { apiVersion: PLUGIN_API_VERSION, tools: [echo] };\n`,
  '/broken/package.json': JSON.stringify({ name: 'page-broken', version: '1.0.0', keywords: ['matbot-plugin-browser'], exports: './index.js' }),
  '/broken/index.js':     `throw new Error('broken as it loads');\n`,
  '/plugin/echo.js':  `export const echo = { name: 'page_echo', description: 'echo', inputSchema: { type: 'object' },\n` +
                      `  executor: { async *execute(input) { yield { type: 'result', value: { echoed: input.text, from: import.meta.url } }; } } };\n`,
};

test('a page loads host-web\'s script, assembles a machine and loads a plugin fetched by URL', { skip: CHROME === undefined && 'no Chrome to run the page in', timeout: 60_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-host-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = await buildHostWeb(join(dir, 'matbot-host-web.js'));

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? '/').split('?')[0]!;
    const send = (body: string, type: string) => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (url === '/') return send(page, 'text/html');
    if (url === '/matbot-host-web.js') return send(await readFile(script, 'utf8'), 'text/javascript');
    if (plugin[url] !== undefined) return send(plugin[url], url.endsWith('.json') ? 'application/json' : 'text/javascript');
    if (url.startsWith('/sucrase/')) {
      const rel = url.slice('/sucrase/'.length);
      const base = join(sucraseRoot, rel);
      if ((await stat(base).catch(() => undefined))?.isFile()) return send(await readFile(base, 'utf8'), 'text/javascript');
      // To the file itself, so its own relative imports resolve from where it is.
      for (const [file, to] of [[base + '.js', url + '.js'], [join(base, 'index.js'), url + '/index.js']] as const) {
        if ((await stat(file).catch(() => undefined))?.isFile()) { res.writeHead(302, { location: to }).end(); return; }
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const { port } = server.address() as { port: number };

  const { stdout } = await promisify(execFile)(CHROME!, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${join(dir, 'chrome')}`, '--virtual-time-budget=20000', '--dump-dom', `http://127.0.0.1:${port}/`,
  ], { timeout: 45_000, maxBuffer: 16 * 1024 * 1024 });

  const result = /data-result="([^"]*)"/.exec(stdout)?.[1]?.replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  assert.ok(result !== undefined, `the page reported nothing:\n${stdout.slice(0, 2000)}`);
  const parsed = JSON.parse(result.startsWith('error') ? JSON.stringify(result) : result) as { broken?: string };
  assert.match(parsed.broken ?? '', /broken as it loads/, 'a failed load reports its reason');
  delete parsed.broken;
  assert.deepEqual(parsed, { echoed: 'hi', from: `http://127.0.0.1:${port}/plugin/echo.js` });
});
