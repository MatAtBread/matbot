import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupPlugin } from '../../../core/src/registry.js';
import { ingestMedia } from '../../../core/src/media.js';
import {
  ItemChangeKind, PLUGIN_API_VERSION, type MatbotMachine, type MatbotPlugin, type Notification, type Notifier,
  type Store, type StoreQuery,
} from '@matatbread/matbot-plugin-api';
import { MemoryFileStore, executeQuery } from '@matatbread/matbot-plugin-api/storage-base';
import { queryByListing } from '../../../core/src/storage/query-by-listing.js';

// A panel or watcher learns that a document changed from an ItemChange. Core announces every write a plugin
// makes through a store it opened, so no plugin can leave its store silent (the triggers and tool-store
// panels never refreshed), and the files people attach are announced by core, which writes them.

type Doc = { id: string; version: string; v?: string };

function memoryStore(): Store<Doc> {
  const map = new Map<string, Doc>();
  return {
    async get(id)    { return map.get(id) ?? null; },
    async set(id, v) { map.set(id, v); },
    async cas(id, expected, next) {
      if ((map.get(id)?.version ?? null) !== expected) return { ok: false as const, current: map.get(id) ?? null };
      map.set(id, next); return { ok: true as const, doc: next };
    },
    async delete(id) { return map.delete(id); },
    async query(q)   { return executeQuery([...map.values()], q); },
  } as Store<Doc>;
}

function recorder(): { notifier: Notifier; seen: Notification[] } {
  const seen: Notification[] = [];
  return { seen, notifier: { notify: (n: Notification) => { seen.push(n); }, subscribe: () => (async function* () {})(), consume() {} } as unknown as Notifier };
}

async function scopedFor(name: string): Promise<{ scoped: MatbotMachine; seen: Notification[] }> {
  const { notifier, seen } = recorder();
  const stores = new Map<string, Store<Doc>>();
  const machine = {
    tools:         { register() {}, remove() {}, resolve: () => null, list: () => [], removeByPlugin() {} },
    Notifier:      notifier,
    createStore:   (ns: string) => { let s = stores.get(ns); if (!s) { s = memoryStore(); stores.set(ns, s); } return s; },
    mounted:       { observe() {} },
    hooks:         { register() {}, removeByPlugin() {} },
    systemContext: { register() {}, removeByPlugin() {}, build: async () => '', parts: async () => [] },
    register:      async () => {},
    unregister:    () => {},
    registerFrontend: () => {},
    get: () => undefined,
  } as unknown as MatbotMachine;
  let scoped!: MatbotMachine;
  await setupPlugin({ apiVersion: PLUGIN_API_VERSION, name, specifier: name, async setup(s: MatbotMachine) { scoped = s; } } as unknown as MatbotPlugin, machine);
  return { scoped, seen };
}

const changes = (seen: Notification[]) => seen.flatMap(n => n.kind === ItemChangeKind ? [`${n.plugin}:${n.namespace}/${n.id}:${n.operation}`] : []);

test('every write through a store a plugin opened is announced, attributed to that plugin', async () => {
  const { scoped, seen } = await scopedFor('writer');
  const store = scoped.createStore<Doc>('triggers');
  await store.set('a', { id: 'a', version: '1' });
  await store.cas('a', '1', { id: 'a', version: '2' });
  await store.delete('a');
  assert.deepEqual(changes(seen), ['writer:triggers/a:saved', 'writer:triggers/a:saved', 'writer:triggers/a:deleted']);
});

test('a write that did not happen is not announced, and a read never is', async () => {
  const { scoped, seen } = await scopedFor('writer');
  const store = scoped.createStore<Doc>('notes');
  await store.set('a', { id: 'a', version: '1' });
  seen.length = 0;
  assert.equal((await store.cas('a', 'stale', { id: 'a', version: '2' })).ok, false);
  assert.equal(await store.delete('missing'), false);
  await store.get('a');
  await store.query({});
  assert.deepEqual(changes(seen), []);
});

test('two handles on one namespace each announce their own writes, once', async () => {
  const { scoped, seen } = await scopedFor('writer');
  await scoped.createStore<Doc>('store_tools').set('x', { id: 'x', version: '1' });
  await scoped.createStore<Doc>('store_tools').set('y', { id: 'y', version: '1' });
  assert.deepEqual(changes(seen), ['writer:store_tools/x:saved', 'writer:store_tools/y:saved']);
});

test('an attached file is announced under files, where the media it is lives in detail', async () => {
  const { notifier, seen } = recorder();
  const memory = new MemoryFileStore();
  const files = Object.assign(memory, { query: (q: StoreQuery) => queryByListing(memory, q) });
  const [ref] = await ingestMedia([{ type: 'document', data: btoa('id,name\n1,ada\n'), mimeType: 'text/csv', name: 'rows.csv' } as never], 's1', files, notifier);
  assert.equal(ref?.type, 'file-ref');
  const fileId = (ref as { fileId: string }).fileId;
  const held = await files.get(fileId);
  assert.deepEqual(seen.map(n => n.kind === ItemChangeKind ? { source: n.source, namespace: n.namespace, id: n.id, operation: n.operation, detail: n.detail } : n.kind),
    [{ source: 'media', namespace: 'files', id: fileId, operation: 'saved', detail: { namespace: 'session-media', name: held?.name } }]);
});
