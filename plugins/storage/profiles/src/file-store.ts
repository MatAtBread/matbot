import type { FileFilter, FileHandle, FilePutOptions, ImplementationOf, MimeType } from '@matatbread/matbot-plugin-api';

/**
 * A {@link FileStore} that routes every op to a per-principal partition's file store, mirroring how
 * {@link ProfilesStorageBackend} routes `createStore`. Unlike document stores — which partition
 * per-namespace — files are ONE isolation axis (the pseudo-namespace `files`): the whole file area
 * moves together. Two reasons force this coarser grain:
 *   - `get(id)`/`delete(id)` carry no namespace, so a per-namespace route can't be resolved for them;
 *   - in the filesystem file store a file's namespace is a metadata *filter*, not a directory, so a
 *     namespace was never a partition boundary to begin with.
 * A profile that isolates `files` keeps its area under `profiles/<id>/files`; the default/unknown
 * principal and any profile that doesn't isolate it read the base area — byte-identical to the plain
 * filesystem backend, so existing files are untouched and visible.
 *
 * `pick()` resolves the current-principal file store per call via the backend's ambient router, so a
 * captured `ProfilesFileStore` reference always follows the principal in force (turn/request scope).
 */
export class ProfilesFileStore implements ImplementationOf<'MediaStore'> {
  private readonly pick: () => ImplementationOf<'MediaStore'>;
  constructor(pick: () => ImplementationOf<'MediaStore'>) { this.pick = pick; }

  put(
    name:     string | undefined,
    mimeType: MimeType,
    data:     AsyncIterable<Uint8Array>,
    meta?:    FilePutOptions,
  ): Promise<FileHandle> {
    return this.pick().put(name, mimeType, data, meta);
  }

  get(id: string): Promise<FileHandle | null> {
    return this.pick().get(id);
  }

  getByName(name: string, namespace?: string): Promise<FileHandle | null> {
    return this.pick().getByName(name, namespace);
  }

  delete(id: string): Promise<void> {
    return this.pick().delete(id);
  }

  list(filter?: FileFilter): AsyncIterable<FileHandle> {
    return this.pick().list(filter);
  }

  putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle> {
    return this.pick().putTemp(name, mimeType, data);
  }
}
