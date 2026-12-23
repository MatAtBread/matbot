import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPluginTool } from '@matatbread/matbot-core';
import { createNotifier, ItemChangeKind } from '@matatbread/matbot-plugin-api';
import type { ExtraPlugins, RemotePlugins, ToolContext } from '@matatbread/matbot-plugin-api';
import { recordFailedPlugin, clearFailedPlugin, installNotifier } from '../../../core/src/registry.js';
import { npmRegistry } from '@matatbread/matbot-host-node/fetch';

type Found = Record<string, Record<string, unknown>> | number;

/** A registry whose search finds these packages (or answers with this status), and which serves nothing else.
 *  `byKeyword`: what it answers the `keywords:` query with, by default nothing. */
async function registry(found: Found, byKeyword: Found = {}) {
  const searches: string[] = [];
  const others:   string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    if (url.pathname !== '/npm/-/v1/search') { others.push(url.pathname); res.writeHead(404).end('{}'); return; }
    const text = url.searchParams.get('text')!;
    searches.push(url.searchParams.has('local') ? `${text} local` : text);
    const answer = text.startsWith('keywords:') ? byKeyword : found;
    if (typeof answer === 'number') { res.writeHead(answer).end('{}'); return; }
    res.end(JSON.stringify({ objects: Object.entries(answer).map(([name, p]) => ({ package: { name, ...p } })) }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, searches, others, close: () => server.close() };
}

const PLUGIN = { version: '1.0.0', keywords: ['matbot', 'matbot-plugin-node'] };

const pluginTool = (extras: Partial<ExtraPlugins>) =>
  createPluginTool({ list: async () => [], add: async () => {}, remove: async () => {}, ...extras });

async function discover(extras: Partial<ExtraPlugins>, tool = pluginTool(extras), more: { wait?: boolean } = {}): Promise<RemotePlugins | string> {
  for await (const ev of tool.executor.execute({ action: 'discover_remote', ...more }, { signal: new AbortController().signal } as unknown as ToolContext)) {
    if (ev.type === 'result') return ev.value as RemotePlugins;
    if (ev.type === 'error') return ev.message;
  }
  throw new Error('discover_remote yielded nothing');
}

test('the plugins are the packages found with this runtime\'s keyword, as the search describes them', async () => {
  const reg = await registry({
    '@x/matbot-web':      { version: '2.0.0', keywords: ['matbot-plugin-browser'] },
    '@x/matbot-a':        { version: '1.0.0', description: 'A keywords:matbot-plugin-node keywords:matbot-plugin-browser', keywords: ['matbot-plugin-node', 'matbot-plugin-browser'], publisher: { username: 'x' } },
    // As verdaccio gives a package of its own.
    '@x/matbot-own':      { 'dist-tags': { latest: '3.0.0' }, keywords: ['matbot-plugin-node'], publisher: {} },
    '@x/matbot-old':      { version: '0.6.0', keywords: ['matbot-plugin'] },
    '@x/matbot-unmarked': { version: '1.0.0', keywords: ['matbot'] },
    '@x/matbot-bare':     { version: '1.0.0' },
  });
  try {
    assert.deepEqual(await discover({ registry: async () => `http://user:secret@${reg.host}/npm/` }), {
      registry: `http://${reg.host}/npm`,
      plugins: [
        { name: '@x/matbot-a', version: '1.0.0', description: 'A', matbotRuntime: ['node', 'browser'], publisher: 'x' },
        { name: '@x/matbot-own', version: '3.0.0', description: '', matbotRuntime: ['node'] },
      ],
    });
    assert.deepEqual(reg.searches.sort(), ['keywords:matbot-plugin-node', 'matbot local']);
    assert.deepEqual(reg.others, [], 'nothing is asked for each plugin');
  } finally { reg.close(); }
});

test('what the keyword and the word find is put together, and one of them refused is no failure', async () => {
  const cases: [Found, string[]][] = [
    [{ greeter: PLUGIN },      ['greeter', 'matbot-a']],
    [{ other: { keywords: ['unrelated'] } }, ['matbot-a']],
    [400,                      ['matbot-a']],
  ];
  for (const [byKeyword, names] of cases) {
    const reg = await registry({ 'matbot-a': PLUGIN }, byKeyword);
    try {
      const found = await discover({ registry: async () => `http://${reg.host}/npm` }) as RemotePlugins;
      assert.deepEqual(found.plugins.map(p => p.name), names);
    } finally { reg.close(); }
  }
});

test('a registry\'s own version of a package wins over the one it proxies', async () => {
  const reg = await registry({ 'matbot-a': { ...PLUGIN, version: '1.0.0' } }, { 'matbot-a': { ...PLUGIN, version: '0.9.0' }, 'far': PLUGIN });
  try {
    const found = await discover({ registry: async () => `http://${reg.host}/npm` }) as RemotePlugins;
    assert.deepEqual(found.plugins.map(p => [p.name, p.version]), [['far', '1.0.0'], ['matbot-a', '1.0.0']]);
  } finally { reg.close(); }
});

test('without waiting, the answer is what is known, and the end of the search is announced once', async () => {
  const bus = createNotifier();
  installNotifier(bus);
  const ac   = new AbortController();
  const seen: string[] = [];
  bus.consume(n => { if (n.kind === ItemChangeKind) seen.push(`${n.namespace} ${n.id}`); }, ac.signal);
  const until = async (n: number) => { while (seen.length < n) await new Promise(r => setTimeout(r, 5)); };
  const ok  = await registry({ 'matbot-a': PLUGIN });
  const bad = await registry(500, 500);
  try {
    const at = (host: string): [Partial<ExtraPlugins>, ReturnType<typeof pluginTool>] => {
      const extras = { registry: async () => `http://user:secret@${host}/npm/` };
      return [extras, pluginTool(extras)];
    };
    const [extras, tool] = at(ok.host);
    const first = { registry: `http://${ok.host}/npm`, plugins: [], searching: true };
    assert.deepEqual(await discover(extras, tool, { wait: false }), first, 'no credentials in it');
    assert.deepEqual(await discover(extras, tool, { wait: false }), first);
    await until(1);
    const found = await discover(extras, tool, { wait: false }) as RemotePlugins;
    assert.deepEqual([found.plugins.map(p => p.name), found.searching], [['matbot-a'], undefined]);
    assert.equal(ok.searches.length, 2, 'one search, of two queries');

    // A panel asks again when a search ends, so a failed one must not begin the next.
    const [badExtras, badTool] = at(bad.host);
    await discover(badExtras, badTool, { wait: false });
    await until(2);
    assert.match(await discover(badExtras, badTool, { wait: false }) as string, /HTTP 500/);
    assert.equal(bad.searches.length, 2);
    assert.deepEqual(seen, [`plugin-registry http://${ok.host}/npm`, `plugin-registry http://${bad.host}/npm`]);
  } finally { installNotifier(undefined); ac.abort(); ok.close(); bad.close(); }
});

test('a plugin already here is not offered from the registry, which is not searched again for each listing', async () => {
  const names = ['@x/matbot-failed', '@x/matbot-configured', '@x/matbot-local', '@x/matbot-new'];
  const reg = await registry(Object.fromEntries(names.map(n => [n, PLUGIN])));
  recordFailedPlugin({ specifier: './failed', name: '@x/matbot-failed', error: 'broken' });
  try {
    let configured = ['@x/matbot-configured'];
    const extras: Partial<ExtraPlugins> = {
      registry: async () => `http://${reg.host}/npm`,
      list:     async () => configured,
      discover: async () => [{ specifier: './local', name: '@x/matbot-local', description: '', configuredVia: null }],
    };
    const tool  = pluginTool(extras);
    const found = async () => (await discover(extras, tool) as RemotePlugins).plugins.map(p => p.name);
    assert.deepEqual(await found(), ['@x/matbot-new']);
    configured = [];
    assert.deepEqual(await found(), ['@x/matbot-configured', '@x/matbot-new'], 'what is here is read afresh');
    assert.equal(reg.searches.length, 2);
  } finally { clearFailedPlugin('./failed'); reg.close(); }
});

test('a registry that refuses the search, and a host with none, are said to be', async () => {
  const reg = await registry(401, 401);
  try {
    assert.match(await discover({ registry: async () => `http://${reg.host}/npm` }) as string, /answered its search with HTTP 401/);
  } finally { reg.close(); }
  assert.match(await discover({}) as string, /no registry to search/);
});

test('the registry is the one the project configures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-registry-'));
  // `pnpm test` exports its own registry, which npm puts above a project's .npmrc.
  const saved = Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'npm_config_registry');
  for (const [k] of saved) delete process.env[k];
  try {
    await writeFile(join(dir, 'package.json'), '{"name":"p"}');
    await writeFile(join(dir, '.npmrc'), 'registry=http://registry.example:4873/\n');
    assert.equal(await npmRegistry(dir), 'http://registry.example:4873/');
  } finally {
    for (const [k, v] of saved) process.env[k] = v;
    await rm(dir, { recursive: true, force: true });
  }
});
