import type { FileHandle, FileMetaData, FileStore, QueryResult, StoreQuery } from '@matatbread/matbot-plugin-api';
import { executeQuery, validateQuery } from '@matatbread/matbot-plugin-api/storage-base';

// What core answers `FileStore.query` with for a store that leaves it out: every file's metadata, read by
// listing and queried in memory, as a backend that cannot search answers `Store.query`.
export async function queryByListing(files: Pick<FileStore, 'list'>, q: StoreQuery): Promise<QueryResult<FileMetaData>> {
  // Before the listing, which reads every file's metadata, rather than after it.
  validateQuery(q);
  const metas: FileMetaData[] = [];
  for await (const handle of files.list()) metas.push(metaOf(handle));
  return executeQuery(metas, q);
}

// Field by field rather than spreading the handle: a handle's fields may be getters, and its `stream` is
// not metadata.
function metaOf(h: FileHandle): FileMetaData {
  return {
    id:        h.id,
    version:   h.version,
    name:      h.name,
    mimeType:  h.mimeType,
    size:      h.size,
    createdAt: h.createdAt,
    ...(h.sessionId    !== undefined ? { sessionId:    h.sessionId }    : {}),
    ...(h.messageId    !== undefined ? { messageId:    h.messageId }    : {}),
    ...(h.namespace    !== undefined ? { namespace:    h.namespace }    : {}),
    ...(h.originalName !== undefined ? { originalName: h.originalName } : {}),
    ...(h.allowed      !== undefined ? { allowed:      h.allowed }      : {}),
  };
}
