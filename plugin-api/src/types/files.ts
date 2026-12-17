import type { ISODate, MimeType } from './primitives.js';
import type { QueryResult, StoreQuery } from '../store-query.js';
import { withFailure } from '../errors.js';

// ── Files ─────────────────────────────────────────────────────────────────────

export interface FileMetaData {
  id:          string;
  version:     string;
  name:        string;
  mimeType:    MimeType;
  size:        number;
  createdAt:   ISODate;
  sessionId?:  string;
  messageId?:  string;
  namespace?:  string;
  /** What the file was called where it came from (a person's upload, say), for showing it. See
   *  {@link FilePutOptions.originalName}. */
  originalName?: string;
  /** Whether this file may be served at a public URL. Default-deny: absent ⇒ not servable. The
   *  flag rides in the file's own persisted metadata (no separate allow-list), so the same read that
   *  resolves a request also gates it. Producers opt in per put (the workspace tool sets it true). */
  allowed?:    boolean;
}

export interface FileHandle extends FileMetaData {
  stream(signal?: AbortSignal): AsyncIterable<Uint8Array>;
}

export interface FileFilter {
  sessionId?:     string;
  mimeType?:      string;
  namespace?:     string;
  createdAfter?:  ISODate;
  createdBefore?: ISODate;
}

/**
 * Where user-supplied session media lives — the bytes a person attached to a message, resolved back
 * onto the wire by the runner for as long as they stay inside the residency budget.
 *
 * Deliberately an ALIAS of {@link FileStore} rather than an interface of its own: `FileMetaData`
 * already carries `sessionId`/`messageId`/`namespace`/`allowed` and `FileFilter` already filters on
 * `sessionId`, so session-scoped lifetime, per-message attribution and a servable flag are in the
 * shape already. The consequence is the point — every existing FileStore (filesystem, SQLite, OPFS,
 * Drive) is a candidate media store unchanged, so putting media on one medium and everything else on
 * another is a *registration*, not a port. Two implementations of one interface get an alias, never an
 * invented role name (cf. `SessionStore`).
 */
export type MediaStore = FileStore;

/** What a {@link FileStore.put} may say about a file besides its name, type and bytes. */
export interface FilePutOptions {
  sessionId?: string;
  messageId?: string;
  namespace?: string;
  allowed?:   boolean;
  /**
   * What the file was called where it came from, kept to be shown and never used to find it. A file stored
   * without a `name` (an upload, which two people may both call "image.png") cannot carry it there: `name` is
   * the key an upsert matches, and on some stores the id. A store that does not keep it is still a
   * `FileStore`; its files are reported without one.
   */
  originalName?: string;
  /**
   * The id to keep the file under, for a caller that already has one it must keep — a copy between
   * backends, where a `file-ref` in a session names the file by id. A put with an id the store holds
   * REPLACES that file, whatever its name; nothing else is consulted. Absent, the store chooses, as it
   * always has. Where a store's name and id are one key (filesystem, SQLite, memory) the id is both, and
   * `name` is not kept. Refused, by every store, when {@link fileIdProblem} has a problem with it.
   */
  id?:        string;
}

/**
 * Why `id` cannot be a file id, or undefined if it can. Ids become paths and object names in most
 * stores, so one that could climb out of its directory, or that one medium could hold and another could
 * not address, is refused at the store's door rather than by each medium in its own way.
 */
export function fileIdProblem(id: string): string | undefined {
  if (id.length === 0)                         return 'it is empty';
  if (id.length > 1024)                        return 'it is longer than 1024 characters';
  if (/[\u0000-\u001f\u007f\\]/.test(id))       return 'it contains a control character or a backslash';
  if (id.startsWith('/'))                      return 'it is an absolute path';
  if (id.split('/').some(s => s === '' || s === '.' || s === '..')) return 'it has an empty, "." or ".." segment';
  return undefined;
}

/** `id` if it can be a file id, else a throw classified `invalid` naming the problem. */
export function checkedFileId(id: string): string {
  const problem = fileIdProblem(id);
  if (problem !== undefined) throw withFailure(new Error(`Invalid file id "${id}": ${problem}.`), 'invalid');
  return id;
}

export interface FileStore {
  /**
   * Store a file. With `meta.id`, writes that id (see {@link FilePutOptions.id}); otherwise, when `name`
   * is provided, upserts by (name + namespace), and without either always creates a new entry.
   */
  put(
    name:     string | undefined,
    mimeType: MimeType,
    data:     AsyncIterable<Uint8Array>,
    meta?:    FilePutOptions
  ): Promise<FileHandle>;
  get(id: string): Promise<FileHandle | null>;
  getByName(name: string, namespace?: string): Promise<FileHandle | null>;
  delete(id: string): Promise<void>;
  list(filter?: FileFilter): AsyncIterable<FileHandle>;
  /**
   * The files' metadata, by the grammar every `Store` answers (a file's metadata is a document: it has an id
   * and a version). Always present to a consumer; a store need not implement it, since core answers it from
   * `list` where it is absent (see `CoreMatbotImpls`), so an implementation is an `ImplementationOf<'FileStore'>`.
   * A store whose medium can search does, to search there.
   */
  query(q: StoreQuery): Promise<QueryResult<FileMetaData>>;
  putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle>;
}
