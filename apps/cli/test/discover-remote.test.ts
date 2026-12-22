import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPluginTool } from '@matatbread/matbot-core';
import type { ExtraPlugins, RemotePlugins, ToolContext } from '@matatbread/matbot-plugin-api';
import { npmRegistry } from '@matatbread/matbot-host-node/fetch';

type Answer = { status?: number; body?: unknown };

/** A registry whose search answers each query with these names, and whose manifests are these. */
async function registry(search: (text: string) => string[] | number, manifests: Record<string, Answer>) {
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const send = ({ status = 200, body = {} }: Answer): void => { res.writeHead(status).end(JSON.stringify(body)); };
    if (url.pathname === '/npm/-/v1/search') {
      const found = search(url.searchParams.get('text')!);
      // The version a proxied index carries, which is not what the registry serves.
      send(typeof found === 'number' ? { status: found } : { body: { objects: found.map(name => ({ package: { name, version: '0.0.1' } })) } });
      return;
    }
    send(manifests[decodeURIComponent(url.pathname.slice('/npm/'.length)).replace(/\/latest$/, '')] ?? { status: 404 });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { host: `127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

async function discover(extras: Partial<ExtraPlugins>): Promise<RemotePlugins | string> {
  const tool = createPluginTool({ list: async () => [], add: async () => {}, remove: async () => {}, ...extras });
  for await (const ev of tool.executor.execute({ action: 'discover_remote' }, { signal: new AbortController().signal } as unknown as ToolContext)) {
    if (ev.type === 'result') return ev.value as RemotePlugins;
    if (ev.type === 'error') return ev.message;
  }
  throw new Error('discover_remote yielded nothing');
}

test('the search names candidates, and their manifests say which are plugins', async () => {
  const reg = await registry(
    text => text.startsWith('keywords:') ? ['oddly-named', '@x/matbot-a'] : ['@x/matbot-a', '@x/matbot-lib', '@x/matbot-old', '@x/matbot-web', '@x/matbot-broken'],
    {
      'oddly-named':      { body: { version: '3.0.0', matbotRuntime: ['node', 'browser'] } },
      '@x/matbot-a':      { body: { version: '1.0.0', description: 'A', matbotRuntime: ['node'], _npmUser: { name: 'x' },
                                    peerDependencies: { '@matatbread/matbot-plugin-api': '^1.0.0' } } },
      '@x/matbot-lib':    { body: { version: '1.0.0' } },
      '@x/matbot-old':    { body: { version: '1.0.0', matbotRuntime: ['node'], deprecated: 'gone' } },
      '@x/matbot-web':    { body: { version: '2.0.0', matbotRuntime: ['browser'] } },
      '@x/matbot-broken': { status: 500 },
    });
  try {
    assert.deepEqual(await discover({ registry: async () => `http://user:secret@${reg.host}/npm/` }), {
      registry: `http://${reg.host}/npm`,
      page:     `http://${reg.host}/npm/`,
      plugins: [
        { name: '@x/matbot-a', version: '1.0.0', description: 'A', matbotRuntime: ['node'], runsHere: true, pluginApi: '^1.0.0', publisher: 'x' },
        { name: '@x/matbot-web', version: '2.0.0', description: '', matbotRuntime: ['browser'], runsHere: false },
        { name: 'oddly-named', version: '3.0.0', description: '', matbotRuntime: ['node', 'browser'], runsHere: true },
      ],
      unread: ['@x/matbot-broken'],
    });
  } finally { reg.close(); }
});

test('a registry that refuses the search, and a host with none, are said to be', async () => {
  const reg = await registry(() => 401, {});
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
