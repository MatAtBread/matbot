import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VaultImpl, assembleMachine, installUsageCarrier, ProviderRegistryImpl } from '@matatbread/matbot-core';
import { describePlugins } from '../../../core/src/plugin-report.js';
import { quiesced } from '../../../core/src/machine/context-switch.js';
import { createSession, installPrincipalCarrier, type ToolContext } from '@matatbread/matbot-plugin-api';
import { createHost } from '@matatbread/matbot-host-node';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';
import { ProfilesStorageBackend } from '@matatbread/matbot-storage-profiles';

// The registry remembered which plugin registered each service key and said it nowhere: `plugin list` badged
// every plugin that had ever registered `StorageBackend`, so a model asked which backend was in use saw the
// filesystem profiles plugin (opened at startup, then displaced by SQLite) badged exactly like the one
// serving, read file timestamps to decide between them, and named the wrong plugin as a copy target.

const appDir = fileURLToPath(new URL('..', import.meta.url));
const PROFILES = '../../plugins/storage/profiles';
const SQLITE   = '../../plugins/storage/sqlite';

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) { await quiesced(); await new Promise(r => setTimeout(r, 10)); }
}

async function machine(t: { after(fn: () => Promise<void>): void }, preScan: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-origins-'));
  const dataDir = join(dir, '.data');
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  const assembled = assembleMachine({
    bootBackend: new FilesystemStorageBackend(dataDir),
    ...(preScan ? { preScanned: { spec: PROFILES, backend: await ProfilesStorageBackend.open(dataDir) } } : {}),
    vault:       new VaultImpl({}),
    providers:   new ProviderRegistryImpl([]),
    version:     'test',
    host: createHost({ projectDir: appDir, dataDir }),
  });
  t.after(async () => { await assembled.dispose(); await rm(dir, { recursive: true, force: true }); });
  return assembled;
}

const row = (name: string) => describePlugins().loaded.find(p => p.name === name)!;

test('a storage plugin opened at startup and then displaced is reported as displaced, and the one serving as holding it', { timeout: 30000 }, async t => {
  const { services, loaded } = await machine(t, true);
  await services.loadPlugin(PROFILES);
  loaded();
  const profiles = describePlugins().loaded.find(p => p.specifier === PROFILES)!.name;
  assert.deepEqual(services.registeredBy?.('StorageBackend'), { plugin: profiles, specifier: PROFILES }, 'the pre-scanned backend is its plugin\'s');
  assert.ok(row(profiles).types.includes('StorageBackend'));

  await services.loadPlugin(SQLITE);
  await settle();
  const sqlite = describePlugins().loaded.find(p => p.specifier === SQLITE)!.name;
  assert.deepEqual(services.registeredBy?.('StorageBackend'), { plugin: sqlite, specifier: SQLITE });
  assert.ok(row(sqlite).types.includes('StorageBackend'));
  assert.equal(row(profiles).types.includes('StorageBackend'), false, 'no longer badged as holding it');
  assert.deepEqual(row(profiles).displaced, ['StorageBackend']);
  assert.ok(row(profiles).types.includes('storage'), 'still a storage plugin');

  const about = services.tools.resolve('about_matbot')!;
  const ctx = { session: createSession(), signal: new AbortController().signal } as unknown as ToolContext;
  let value: { services: Record<string, string> } | undefined;
  for await (const ev of about.executor.execute({}, ctx)) if (ev.type === 'result') value = ev.value as never;
  assert.equal(value?.services.StorageBackend, sqlite);
  assert.equal(value?.services.Vault, '(host)');
  assert.equal(value?.services.MediaStore, undefined, 'attachments are files: no service of their own');
  assert.equal(value?.services.SessionAppender, '(host)', 'a registry-held service is listed too');

  // Withdrawn, the machine is back on the host's own backend, which profiles partitions again.
  await services.unloadPlugin(SQLITE);
  await settle();
  assert.deepEqual(services.registeredBy?.('StorageBackend'), { plugin: profiles, specifier: PROFILES });
  assert.equal(row(profiles).displaced, undefined);
});

test('the host\'s own services, and an embedder\'s direct register, are the host\'s; an absent key is nobody\'s', { timeout: 30000 }, async t => {
  const { services, loaded } = await machine(t, false);
  loaded();
  assert.equal(services.registeredBy?.('StorageBackend'), 'host');
  assert.equal(services.registeredBy?.('KnowledgeIndex'), 'host');
  assert.equal(services.registeredBy?.('WatchVisibility'), undefined);
  await services.register('StorageBackend', new FilesystemStorageBackend(join(tmpdir(), `matbot-origins-other-${crypto.randomUUID()}`)));
  await settle();
  assert.equal(services.registeredBy?.('StorageBackend'), 'host', 'registered by no plugin');
});
