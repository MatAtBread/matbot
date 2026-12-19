import type { Store, ImplementationOf, StorageBackend } from '@matatbread/matbot-core';
import { withFailure }   from '@matatbread/matbot-plugin-api';
import { IDBStore }      from './idb-store.js';
import { OPFSFileStore } from './opfs-file-store.js';

/**
 * Refuse to run anywhere that isn't a browser realm. This plugin's whole contract — IndexedDB stores,
 * an OPFS file store — is browser-only, so if a node install accidentally lists it, the storage
 * pre-scan would otherwise swap in a backend that cannot work and brick the config. Throwing here
 * (and in setup) makes the host fall back to its real backend and skip the plugin instead.
 *
 * `process` is referenced via globalThis so this stays free of `@types/node` (the package is
 * platform-neutral); the IndexedDB check is the positive signal, the node check sharpens the message.
 */
export function assertBrowserRealm(): void {
  const node = (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node;
  if (typeof indexedDB === 'undefined' || node !== undefined) {
    throw new Error(
      '@matatbread/matbot-browser is a browser-only plugin (IndexedDB + OPFS backend) and cannot run under Node' +
      (node !== undefined ? ` (detected Node ${node})` : '') +
      '. Remove it from this installation — the node app already uses the filesystem storage backend by default.',
    );
  }
}

// One IndexedDB database per namespace; the prefix is what makes them enumerable as matbot's.
const DEFAULT_NAME = 'matbot';

// A store opened by name (`openAt`) keeps its databases under `matbot.<name>/`. A name cannot hold a `/`, so
// no two names share a prefix, and none of them starts with the default store's `matbot-`, whose
// enumeration would otherwise take another store's databases for namespaces of its own.
function prefixes(name: string): { db: string; files: string } {
  return name === DEFAULT_NAME
    ? { db: 'matbot-', files: 'matbot-files' }
    : { db: `matbot.${name}/`, files: `matbot.${name}-files` };
}

function checkedName(location: string): string {
  if (/[/\\\0]/.test(location) || location === '.' || location === '..') {
    throw withFailure(new Error(`matbot-browser: "${location}" cannot name a browser store (no "/", "\\" or NUL, and not "." or "..")`), 'invalid');
  }
  return location;
}

/**
 * Browser `StorageBackend`: document stores in IndexedDB, files in OPFS — the browser analogue of
 * the node filesystem backend. Each namespace gets its own IndexedDB database (`matbot-<ns>`) with a
 * single `docs` object store, sidestepping the version-1 upgrade race that opening many object
 * stores in one database would hit. Instances are cached per namespace so repeated `createStore`
 * calls reuse one connection.
 *
 * `open()` ignores its `dotData` argument — there is no filesystem path in the browser; the IDB
 * database names and the OPFS `matbot-files` directory are the durable locations. `openAt` names a
 * store, and a name other than `matbot` keeps its own databases and directory beside them.
 */
export class BrowserStorageBackend implements StorageBackend {
  private readonly stores = new Map<string, Store<{ id: string; version: string }>>();
  private readonly dbPrefix: string;
  readonly fileStore: ImplementationOf<'FileStore'>;

  constructor(name: string = DEFAULT_NAME) {
    const { db, files } = prefixes(name);
    this.dbPrefix  = db;
    this.fileStore = new OPFSFileStore(files);
  }

  createStore<T extends { id: string; version: string }>(namespace: string): Store<T> {
    let store = this.stores.get(namespace);
    if (store === undefined) {
      store = new IDBStore<{ id: string; version: string }>(`${this.dbPrefix}${namespace}`, 'docs');
      this.stores.set(namespace, store);
    }
    return store as Store<T>;
  }

  /**
   * Every namespace is its own IndexedDB database named `matbot-<ns>`, so enumerating databases IS
   * enumerating namespaces — no separate registry to keep in step.
   *
   * `indexedDB.databases()` is not universal (older Firefox has no implementation). Where it is
   * missing this **throws** rather than falling back to the namespaces created in this session: that
   * fallback is a lower bound — it omits every namespace no plugin has touched yet — and a caller
   * copying or auditing on the strength of it would silently miss data while reporting success.
   */
  async namespaces(): Promise<string[]> {
    const list = (indexedDB as { databases?: () => Promise<Array<{ name?: string }>> }).databases;
    if (typeof list !== 'function') {
      throw new Error('this browser cannot enumerate IndexedDB databases (indexedDB.databases is unavailable), so the stored namespaces cannot be listed');
    }
    return (await list.call(indexedDB))
      .map(d => d.name)
      .filter((n): n is string => n !== undefined && n.startsWith(this.dbPrefix))
      .map(n => n.slice(this.dbPrefix.length))
      .sort();
  }

  // IndexedDB connections close with the realm; nothing to flush. OPFS writes are durable on close.
  async close(): Promise<void> {}

  static async open(_dotData: string): Promise<BrowserStorageBackend> {
    assertBrowserRealm();
    return new BrowserStorageBackend();
  }

  /** The store named `location`: `matbot` is the one the bundle boots on, any other a store of its own. */
  static async openAt(location: string): Promise<BrowserStorageBackend> {
    assertBrowserRealm();
    return new BrowserStorageBackend(checkedName(location));
  }
}
