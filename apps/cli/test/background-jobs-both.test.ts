import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderRegistryImpl, VaultImpl, assembleMachine } from '@matatbread/matbot-core';
import { runAs, type ToolContext } from '@matatbread/matbot-plugin-api';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';

// The two offer the same tools over the same stored jobs, and share the module holding the running state. The one
// loaded second took both over; refused, it must leave the first one's tools and jobs working.

const appDir = fileURLToPath(new URL('..', import.meta.url));
const IN_PROCESS  = { spec: '../../plugins/background-jobs',      name: '@matatbread/matbot-background-jobs' };
const OWN_PROCESS = { spec: '../../plugins/background-jobs-node', name: '@matatbread/matbot-background-jobs-node' };

// background-jobs-node offers its jobs only under a CLI, which says so with this.
process.env['MATBOT_CONFIG'] ??= '/nowhere/matbot.yaml';

for (const [first, second] of [[IN_PROCESS, OWN_PROCESS], [OWN_PROCESS, IN_PROCESS]] as const) test(`${second.name} refuses to load over ${first.name}, which goes on working`, { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-jobs-both-'));
  const dataDir = join(dir, '.data');
  installCarriers();
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host:        createHost({ projectDir: appDir, dataDir }),
  });
  t.after(async () => { await dispose(); await rm(dir, { recursive: true, force: true }); });
  loaded();

  const call = (name: string, input: unknown) => runAs({ id: 'alice', type: 'user' }, async () => {
    const ctx = { callId: 'c1', session: { id: 'stand-in', messages: [] }, signal: new AbortController().signal, provider: 'p' } as unknown as ToolContext;
    const events: Array<{ type: string; value?: unknown }> = [];
    for await (const ev of services.tools.resolve(name)!.executor.execute(input, ctx)) events.push(ev);
    return events;
  });
  const owner = () => services.tools.resolve('background_job')?.pluginName;

  await services.loadPlugin(first.spec);
  await assert.rejects(services.loadPlugin(second.spec), (e: Error) =>
    e.message.includes(`${first.name} is already loaded`) && e.message.includes(`remove ${first.name} first`));

  assert.equal(owner(), first.name);
  const made = await call('background_job', { prompt: 'p', at: '2h' });
  assert.ok(made.some(e => e.type === 'result'), JSON.stringify(made));

  await services.unloadPlugin(first.spec);
  await services.loadPlugin(second.spec);
  assert.equal(owner(), second.name, 'on its own it loads');
});
