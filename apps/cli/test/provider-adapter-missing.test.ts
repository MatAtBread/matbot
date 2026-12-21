import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createSession, installPrincipalCarrier, runAs, type Principal } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost } from '@matatbread/matbot-host-node';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { nodePluginResolver } from '../../../host-node/src/plugin-resolver.js';

// #120: a profile whose adapter module is not installed failed its turn with `Unknown provider "p"`, which
// sends its reader looking for a misspelt profile, and the console blamed a missing `matbotRuntime`.

test('the node resolver says a package is not installed, rather than that it declares nothing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-resolver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // An enclosing package.json with a name: a walk up from a missing path would otherwise stop here.
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'enclosing-project' }));
  const resolver = nodePluginResolver(dir);

  await assert.rejects(resolver.runtimes!('@matatbread/no-such-adapter'),
    (e: unknown) => e instanceof Error && /not installed/.test(e.message) && (e as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND');
  await assert.rejects(resolver.runtimes!('./plugins/missing'), /nothing exists at/);
  await assert.rejects(resolver.runtimes!(pathToFileURL(join(dir, 'gone', 'index.js')).href), /nothing exists at/);
  assert.equal(await resolver.runtimes!('./'), undefined, 'a package that exists and declares nothing is still undefined');
});

test('a turn on a profile whose adapter will not load names the profile, the module and why', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-missing-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  installPrincipalCarrier(createAlsPrincipalCarrier());
  const module = '@matatbread/no-such-adapter';
  const { services, loaded, dispose } = assembleMachine({
    bootBackend: new MemoryStorageBackend(),
    vault:       new VaultImpl(),
    providers:   new ProviderRegistryImpl([['my-model', { name: 'my-model', module, model: 'm' }]]),
    version:     'test',
    host: createHost({ projectDir: dir }),
  });
  t.after(() => dispose());
  loaded();

  const principal: Principal = { id: 'repro', type: 'system' };
  const turn = (provider: string) => runAs(principal, async () => {
    const session = createSession();
    await services.sessions.set(session.id, session);
    const view = await services.run.open({
      sessionId: session.id, signal: new AbortController().signal, provider,
      principal, content: [{ type: 'text', text: 'hello' }],
    });
    for await (const ev of view.events) if (ev.type === 'error') return ev;
    return undefined;
  });

  const failed = await turn('my-model');
  assert.ok(failed);
  assert.match(failed.error, /Provider "my-model" is configured, but its adapter "@matatbread\/no-such-adapter" could not be loaded/);
  assert.match(failed.error, /not installed/);
  assert.doesNotMatch(failed.error, /Unknown provider|matbotRuntime/);

  const unknown = await turn('no-such-profile');
  assert.ok(unknown);
  assert.match(unknown.error, /Unknown provider "no-such-profile"/);

  await assert.rejects(services.singleTurn({ provider: 'my-model', prompt: 'hi' }), /is configured, but its adapter/);
});
