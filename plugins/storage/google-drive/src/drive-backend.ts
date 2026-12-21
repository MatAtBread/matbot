import type { ImplementationOf, StorageBackend, Store } from '@matatbread/matbot-plugin-api';
import type { DriveAuth } from './drive-auth.js';
import { DriveClient }    from './drive-client.js';
import { DriveStore }     from './drive-store.js';
import { DriveFileStore } from './drive-file-store.js';

const FILES_FOLDER = '__files';

/** OAuth scope: per-file access (`drive.file`) — matbot only ever sees files it created. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/**
 * `StorageBackend` that persists every document store and file blob to a folder in the user's Google
 * Drive. Layout mirrors the filesystem backend: `<rootFolder>/<namespace>/<id>.json` for documents,
 * `<rootFolder>/__files/` for blob + sidecar pairs. Auth is in-browser via Google Identity Services
 * (see DriveAuth) — no server, no client secret.
 *
 * The root and per-namespace folders are resolved (and created) lazily and memoised, so activating
 * the backend costs one OAuth popup and the folder structure materialises on first use of each store.
 */
export class GoogleDriveStorageBackend implements StorageBackend {
  private readonly drive:    DriveClient;
  private readonly rootId:   Promise<string>;
  private readonly stores = new Map<string, Store<{ id: string; version: string }>>();
  readonly fileStore: ImplementationOf<'FileStore'>;

  private constructor(drive: DriveClient, rootFolder: string) {
    this.drive  = drive;
    this.rootId = drive.ensureFolderPath([rootFolder]);
    this.fileStore = new DriveFileStore(drive, this.rootId.then(r => drive.ensureFolder(FILES_FOLDER, r)));
  }

  createStore<T extends { id: string; version: string }>(namespace: string): Store<T> {
    let store = this.stores.get(namespace);
    if (store === undefined) {
      const folderId = this.rootId.then(r => this.drive.ensureFolder(namespace, r));
      store = new DriveStore<{ id: string; version: string }>(this.drive, folderId);
      this.stores.set(namespace, store);
    }
    return store as Store<T>;
  }

  /**
   * The layout mirrors the filesystem backend, so a namespace is a folder directly under the root and
   * enumerating them is one folder listing. The blob area (`__files`) is excluded: files are their own
   * axis with their own enumeration, not a namespace.
   *
   * Unlike the filesystem backend this does not verify each folder holds a document — that would be
   * one Drive round-trip per namespace, and an empty folder here means a store was opened rather than
   * a directory of unrelated state, since nothing but `createStore` creates one.
   */
  async namespaces(): Promise<string[]> {
    const folders = await this.drive.list(await this.rootId, { foldersOnly: true });
    return folders
      .map(f => f.name)
      .filter(n => n !== FILES_FOLDER)
      .sort();
  }

  async close(): Promise<void> {}

  /**
   * Force the root folder to resolve — a real Drive round-trip. Throws if Drive is unreachable or
   * misconfigured (e.g. the Drive API isn't enabled for the project, or the token lacks scope). Used
   * as a connectivity probe *before* committing to this backend, so a broken Drive never gets swapped
   * in to brick every subsequent store operation.
   */
  async ready(): Promise<void> {
    await this.rootId;
  }

  /**
   * Build the backend from an already-authorised {@link DriveAuth}. Authorisation is the caller's job
   * (the setup overlay drives the GIS popup from a user gesture, or a cached token is reused) — the
   * backend itself does no interactive auth, so it can be constructed off the gesture path.
   */
  static fromAuth(auth: DriveAuth, rootFolder: string): GoogleDriveStorageBackend {
    if (typeof document === 'undefined') {
      throw new Error('@matatbread/matbot-storage-google-drive is browser-only (it authenticates via Google Identity Services).');
    }
    return new GoogleDriveStorageBackend(new DriveClient(auth), rootFolder);
  }
}
