import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assembleMachine, ProviderRegistryImpl, installPrincipalCarrier, createConstantPrincipalCarrier, quiesced, createSession,
  installUsageCarrier, onContextQuiesce, RegistryChangeKind,
} from '@matatbread/matbot-core';
import type { Vault, KnowledgeIndex, CompletionEvent, ProviderAdapter, MatbotPlugin } from '@matatbread/matbot-core';
import { createAlsUsageCarrier } from '@matatbread/matbot-host-node';
import { defaultGate } from '@matatbread/matbot-core';
import { MemoryFileStore } from '@matatbread/matbot-core/storage-base';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';

// Both hosts now stand their machine up through `assembleMachine`, so what used to be two hand-kept
// copies of the boot graph is asserted once, here: the storage swap waits for the edge and reverts to
// the host's own backend, seeded and swap-member services revert rather than vanish, and the core tools
// arrive with the machine.

installPrincipalCarrier(createConstantPrincipalCarrier({ id: 'tester', type: 'user' }));
installUsageCarrier(createAlsUsageCarrier());

async function* bytes(text: string): AsyncIterable<Uint8Array> { yield new TextEncoder().encode(text); }

const vault = (secrets: Record<string, string>): Vault => ({
  resolve: async (ref: string) => ref.replace(/\$\{(\w+)\}/g, (_, k: string) => secrets[k] ?? ''),
} as unknown as Vault);

async function machine(t: { after(fn: () => Promise<void>): void }, extra: { resolveSecret?: (ref: string, v: Vault) => Promise<string> } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-assemble-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const boot = new FilesystemStorageBackend(join(dir, 'boot'));
  const other = new FilesystemStorageBackend(join(dir, 'other'));
  const assembled = assembleMachine({
    bootBackend: boot,
    vault:       vault({ KEY: 'secret-value' }),
    providers:   new ProviderRegistryImpl(new Map()),
    version:     '9.9.9',
    ...extra,
    host: () => ({
      loadPlugin:   async () => { throw new Error('unused'); },
      unloadPlugin: async () => false,
      isSubAgent:   () => false,
      TypeScriptStripper: { strip: (s: string) => s },
    }),
  });
  t.after(assembled.dispose);
  return { ...assembled, boot, other };
}

test('a StorageBackend swap lands at the edge, and unregistering reverts to the boot backend', async t => {
  const { services, boot, other } = await machine(t);
  const store = services.createStore<{ id: string; version: string; v: string }>('things');
  await store.set('a', { id: 'a', version: '1', v: 'on boot' });

  await services.register('StorageBackend', other);
  await quiesced();
  assert.equal(await store.get('a'), null, 'a captured store follows the swap to the new backend');
  assert.ok(await boot.createStore('things').get('a'), 'and nothing was migrated off the old one');

  services.unregister('StorageBackend');
  await quiesced();
  assert.equal((await store.get('a'))?.v, 'on boot', 'back on the host\'s own backend');
});

test('the media store is a swap-member: a registered one is used, and unregistering reverts to the host file area', async t => {
  const { services } = await machine(t);
  const media = services.MediaStore;
  assert.ok(media, 'the host file area is the media store out of the box');
  await media.put(undefined, 'image/png', bytes('host'), { namespace: 'session-media' });

  const replacement = new MemoryFileStore();
  await replacement.put(undefined, 'image/png', bytes('elsewhere'), { namespace: 'session-media', sessionId: 's1' });
  await services.register('MediaStore', replacement);
  assert.deepEqual((await media.query({})).items.map(f => f.sessionId), ['s1'], 'the captured reference follows the registration');

  services.unregister('MediaStore');
  const back = (await media.query({})).items;
  assert.equal(back.length, 1);
  assert.equal(back[0]?.sessionId, undefined, 'back on the host\'s file area');
});

test('core supplies the query a file store leaves out, from its listing; a store\'s own query is its answer', async t => {
  const { services } = await machine(t);
  const files = services.files;
  assert.ok(files);
  await files.put('a.txt', 'text/plain', bytes('a'), { namespace: 'workspace' });
  await files.put(undefined, 'image/png', bytes('png'), { namespace: 'session-media', sessionId: 's1', originalName: 'cat.png' });
  await files.put(undefined, 'image/jpeg', bytes('jpg'), { namespace: 'session-media', sessionId: 's2' });

  const images = await files.query({ where: { op: 'eq', field: 'namespace', value: 'session-media' }, sort: [{ field: 'mimeType', dir: 'asc' }] });
  assert.deepEqual(images.items.map(f => f.mimeType), ['image/jpeg', 'image/png']);
  assert.equal(images.total, 2);
  assert.equal(images.items[1]?.originalName, 'cat.png');
  assert.equal('stream' in (images.items[0] ?? {}), false, 'metadata, not handles');
  assert.equal((await files.query({ limit: 0 })).total, 3, 'the count form');
  assert.ok('query' in files, 'the supplied member is a member');

  const own = { items: [], total: 42 };
  class Searching extends MemoryFileStore { async query() { return own; } }
  await services.register('MediaStore', new Searching());
  assert.equal(await services.MediaStore?.query({}), own);
});

// `FileStore` is derived: it names the file area of the backend in force, and changes only with it.
test('FileStore is the backend\'s file area: the same object as files, following a swap, and held by the backend\'s holder', async t => {
  const { services, other } = await machine(t);
  const files = services.FileStore;
  assert.equal(files, services.files, 'one object under both names');
  await files.put('a.txt', 'text/plain', bytes('boot'), { namespace: 'workspace' });
  assert.equal((await files.query({})).total, 1, 'with what core supplies');

  let remounts = 0;
  services.mounted.observe({ key: 'FileStore' }, () => { remounts++; });
  await services.register('StorageBackend', other);
  await quiesced();
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await files.query({})).total, 0, 'a captured reference follows the backend swap');
  assert.equal(remounts, 1, 'and its observers hear of it');
  assert.deepEqual(services.registeredBy?.('FileStore'), services.registeredBy?.('StorageBackend'));
});

test('FileStore is not registered on its own', async t => {
  const { services } = await machine(t);
  // @ts-expect-error — a derived key is not a RegistrableKey
  const refused = services.register('FileStore', new MemoryFileStore());
  await assert.rejects(refused, /follows StorageBackend/);
  assert.equal(services.FileStore, services.files, 'and nothing changed');
});

test('a swap-member is capture-safe and reverts to its boot impl', async t => {
  const { services } = await machine(t);
  const captured = services.KnowledgeIndex;
  const marker = [{ id: 'from the replacement' }];
  const replacement = { search: async () => marker, index: async () => {} } as unknown as KnowledgeIndex;

  await services.register('KnowledgeIndex', replacement);
  assert.equal(await captured.search([{ term: 'x' }], new AbortController().signal), marker, 'the captured reference follows the swap');
  services.unregister('KnowledgeIndex');
  assert.notEqual(await captured.search([{ term: 'x' }], new AbortController().signal), marker, 'and follows the revert');
});

test('the core tools arrive with a machine given no gate, the default gate\'s gate_action among them', async t => {
  const { services } = await machine(t);
  const names = services.tools.list().map(tool => tool.name);
  for (const name of ['gate_action', 'single_turn', 'about_matbot']) assert.ok(names.includes(name), name);
  assert.ok(services.run, 'with a session runner over the sessions store');
});

test('an ephemeral run keeps its sessions to itself', async t => {
  const { services } = await machine(t);
  const a = services.ephemeral!();
  const b = services.ephemeral!();
  const session = createSession();
  await a.sessions.set(session.id, session);

  assert.equal(await services.sessions!.get(session.id), null, 'nothing reaches the machine\'s store');
  assert.equal(await b.sessions.get(session.id), null, 'nor another ephemeral run\'s');
  assert.notEqual(a.run, services.run, 'and it has a runner of its own, so its queue is its own');
});

// A private store does not make a turn private to the machine: its tools use the live machine, so a storage
// swap or a deferred edit landing between two of their reads is what the hold exists to stop. An ephemeral
// run's turn holds the machine as any turn does — the background job's, and the demonstration's.
test('an ephemeral run\'s turn holds the machine while it runs', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-assemble-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let call = 0;
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(): AsyncIterable<CompletionEvent> {
      const n = call++;
      return (async function* () {
        if (n === 0) yield { type: 'tool-call', id: 'c0', name: 'stage_and_wait', input: {} };
        else         yield { type: 'text-delta', delta: 'done' };
        yield { type: 'done' };
      })();
    },
  };
  const { services, dispose } = assembleMachine({
    bootBackend: new FilesystemStorageBackend(join(dir, 'boot')),
    vault:       vault({}),
    providers:   new ProviderRegistryImpl([['fake', { name: 'fake', module: 'fake-adapter', model: 'fake' }]]),
    gate:        defaultGate,
    version:     '9.9.9',
    host: () => ({
      loadPlugin:   async () => ({ provider: () => adapter }) as unknown as MatbotPlugin,
      unloadPlugin: async () => false,
      isSubAgent:   () => false,
      TypeScriptStripper: { strip: (s: string) => s },
    }),
  });
  t.after(dispose);

  let landed = false;
  let landedDuringTurn: boolean | undefined;
  services.tools.register({
    name: 'stage_and_wait', description: 'stages deferred work and waits a while for it', inputSchema: { type: 'object' },
    executor: {
      execute() {
        return (async function* () {
          onContextQuiesce(un => { un(); landed = true; });
          for (let i = 0; i < 20 && !landed; i++) await new Promise(r => setTimeout(r, 10));
          landedDuringTurn = landed;
          yield { type: 'result' as const, value: { landed } };
        })();
      },
    },
  });

  const { sessions, run } = services.ephemeral!();
  const session = createSession();
  await sessions.set(session.id, session);
  const view = await run.open({
    sessionId: session.id, signal: new AbortController().signal, provider: 'fake',
    principal: { id: 'tester', type: 'user' }, content: [{ type: 'text', text: 'go' }],
  });
  for await (const ev of view.events) if (ev.type === 'idle') break;
  await quiesced();

  assert.equal(landedDuringTurn, false, 'held off while the turn ran');
  assert.equal(landed, true, 'and landed once it ended');
});

test('a provider\'s secrets resolve through the host\'s resolver when it supplies one', async t => {
  const seen: string[] = [];
  const { services } = await machine(t, { resolveSecret: async ref => { seen.push(ref); return 'asked'; } });
  services.providers.register({ name: 'p', module: 'no-such-adapter', model: 'm', credentials: { apiKey: '${KEY}' } });
  await assert.rejects(services.complete({ provider: 'p', messages: [] }), /is configured, but its adapter "no-such-adapter" could not be loaded/);
  assert.deepEqual(seen, ['${KEY}']);
});

test('a second machine in the process is refused while the first stands, and allowed once it is disposed', async t => {
  const first = await machine(t);
  await assert.rejects(machine(t), /already assembled in this process/);
  await first.dispose();
  const second = await machine(t);
  assert.ok(second.services.tools.resolve('gate_action'));
});

// A restore rewrites the live backend's documents through its stores: the backend is the same object,
// so nothing is swapped and no mount is marked, and a plugin that built a cache from it at setup keeps
// serving the old contents. `invalidate` announces that as a remount, without swapping anything.
test('mounted.invalidate re-fires a key\'s observers at the edge and announces it, swapping nothing', async t => {
  const { services } = await machine(t);
  const store = services.createStore<{ id: string; version: string; v: string }>('things');
  await store.set('a', { id: 'a', version: '1', v: 'kept' });
  const backend = services.StorageBackend;
  let closed = 0;
  const realClose = backend?.close?.bind(backend);
  if (backend !== undefined) backend.close = async () => { closed++; await realClose?.(); };

  const seen: string[] = [];
  services.mounted.observe({ key: 'StorageBackend' }, () => { seen.push('remount'); });
  const announced: string[] = [];
  const ac = new AbortController();
  t.after(() => ac.abort());
  services.Notifier.consume(n => { if (n.kind === RegistryChangeKind && n.registry === 'services') announced.push(`${n.name}:${n.operation}`); },
    ac.signal);

  assert.ok(services.mounted.invalidate, 'a host with an edge offers it');
  services.mounted.invalidate('StorageBackend');
  services.mounted.invalidate('StorageBackend');
  assert.deepEqual(seen, [], 'never inline');
  await quiesced();
  await new Promise(r => setTimeout(r, 10));

  assert.deepEqual(seen, ['remount'], 'two invalidations before an edge are one remount');
  assert.deepEqual(announced.sort(), ['FileStore:added', 'StorageBackend:added'], 'and announced on the bus as one, with the key derived from it');
  assert.equal(services.StorageBackend, backend, 'the backend is the same object');
  assert.equal(closed, 0, 'and was not closed');
  assert.equal((await store.get('a'))?.v, 'kept', 'a captured store still writes through to it');
});

test('invalidating an absent key delivers nothing', async t => {
  const { services } = await machine(t);
  let fired = 0;
  services.mounted.observe({ key: 'WatchVisibility' }, () => { fired++; });
  services.mounted.invalidate?.('WatchVisibility');
  await quiesced();
  assert.equal(fired, 0);
});
