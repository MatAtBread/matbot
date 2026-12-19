import { checkedFileId } from '@matatbread/matbot-core';
import type { FileFilter, FileHandle, FilePutOptions, ImplementationOf, MimeType } from '@matatbread/matbot-core';

interface OPFSMeta {
  id:          string;
  version:     string;
  name:        string;
  mimeType:    MimeType;
  size:        number;
  createdAt:   string;
  sessionId?:  string;
  messageId?:  string;
  namespace?:  string;
  allowed?:    boolean;
  originalName?: string;
}

// An OPFS entry name cannot hold a `/`, which an id given to `put` may. Encoding leaves the UUIDs this
// store mints unchanged, so entries written before ids could be given are found where they were.
const META = '.meta.json';
const dataName = (id: string): string => `${encodeURIComponent(id)}.data`;
const metaName = (id: string): string => `${encodeURIComponent(id)}${META}`;

async function filesDir(name: string): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(name, { create: true });
}

function makeHandle(meta: OPFSMeta, dir: FileSystemDirectoryHandle): FileHandle {
  return {
    ...meta,
    async *stream(signal?: AbortSignal): AsyncIterable<Uint8Array> {
      const fh   = await dir.getFileHandle(dataName(meta.id));
      const file = await fh.getFile();
      const rs   = file.stream();
      const reader = rs.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || signal?.aborted) break;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

async function writeMeta(dir: FileSystemDirectoryHandle, meta: OPFSMeta): Promise<void> {
  const metaFh = await dir.getFileHandle(metaName(meta.id), { create: true });
  const metaW  = await metaFh.createWritable();
  await metaW.write(JSON.stringify(meta));
  await metaW.close();
}

async function writeData(dir: FileSystemDirectoryHandle, id: string, data: AsyncIterable<Uint8Array>): Promise<number> {
  const dataFh   = await dir.getFileHandle(dataName(id), { create: true });
  const writable = await dataFh.createWritable();
  let size = 0;
  for await (const chunk of data) {
    // Copy into a fresh Uint8Array<ArrayBuffer> — OPFS writable requires ArrayBuffer-backed views
    const safe = new Uint8Array(chunk.byteLength);
    safe.set(chunk);
    await writable.write(safe);
    size += chunk.byteLength;
  }
  await writable.close();
  return size;
}

/**
 * `FileStore` backed by the Origin Private File System (OPFS).
 * Requires a browser environment with `navigator.storage.getDirectory()`.
 */
export class OPFSFileStore implements ImplementationOf<'FileStore'> {
  private readonly dirName: string;

  constructor(dirName = 'matbot-files') { this.dirName = dirName; }

  async put(
    name:     string | undefined,
    mimeType: MimeType,
    data:     AsyncIterable<Uint8Array>,
    meta?:    FilePutOptions,
  ): Promise<FileHandle> {
    const dir = await filesDir(this.dirName);

    // An id given is the entry: replaced if held, created under that id if not.
    if (meta?.id !== undefined) {
      const id       = checkedFileId(meta.id);
      const existing = await this.get(id);
      const size     = await writeData(dir, id, data);
      const fileMeta: OPFSMeta = {
        id,
        version:   crypto.randomUUID(),
        name:      name ?? existing?.name ?? id,
        mimeType,
        size,
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
        ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
        ...(meta.namespace !== undefined ? { namespace: meta.namespace } : {}),
        ...(meta.allowed   !== undefined ? { allowed:   meta.allowed   } : {}),
        ...(meta.originalName !== undefined ? { originalName: meta.originalName } : {}),
      };
      await writeMeta(dir, fileMeta);
      return makeHandle(fileMeta, dir);
    }

    // Upsert when name is provided: find existing entry with matching name (+ namespace).
    if (name !== undefined) {
      const existing = await this.getByName(name, meta?.namespace);
      if (existing !== null) {
        const size = await writeData(dir, existing.id, data);
        const fileMeta: OPFSMeta = {
          id:        existing.id,
          version:   crypto.randomUUID(),
          name,
          mimeType,
          size,
          createdAt: existing.createdAt,
          ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
          ...(meta?.messageId !== undefined ? { messageId: meta.messageId } : {}),
          ...(meta?.namespace !== undefined ? { namespace: meta.namespace } : {}),
          ...(meta?.allowed   !== undefined ? { allowed:   meta.allowed   } : {}),
          ...(meta?.originalName !== undefined ? { originalName: meta.originalName } : {}),
        };
        await writeMeta(dir, fileMeta);
        return makeHandle(fileMeta, dir);
      }
    }

    const id   = crypto.randomUUID();
    const size = await writeData(dir, id, data);

    const fileMeta: OPFSMeta = {
      id,
      version:   crypto.randomUUID(),
      name:      name ?? id,
      mimeType,
      size,
      createdAt: new Date().toISOString(),
      ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
      ...(meta?.messageId !== undefined ? { messageId: meta.messageId } : {}),
      ...(meta?.namespace !== undefined ? { namespace: meta.namespace } : {}),
      ...(meta?.allowed   !== undefined ? { allowed:   meta.allowed   } : {}),
      ...(meta?.originalName !== undefined ? { originalName: meta.originalName } : {}),
    };
    await writeMeta(dir, fileMeta);

    return makeHandle(fileMeta, dir);
  }

  async get(id: string): Promise<FileHandle | null> {
    try {
      const dir    = await filesDir(this.dirName);
      const metaFh = await dir.getFileHandle(metaName(id));
      const file   = await metaFh.getFile();
      const meta   = JSON.parse(await file.text()) as OPFSMeta;
      return makeHandle(meta, dir);
    } catch {
      return null;
    }
  }

  async getByName(name: string, namespace?: string): Promise<FileHandle | null> {
    for await (const handle of this.list(namespace !== undefined ? { namespace } : {})) {
      if (handle.name === name) return handle;
    }
    return null;
  }

  async delete(id: string): Promise<void> {
    const dir = await filesDir(this.dirName);
    await Promise.allSettled([
      dir.removeEntry(dataName(id)),
      dir.removeEntry(metaName(id)),
    ]);
  }

  async *list(filter?: FileFilter): AsyncIterable<FileHandle> {
    const dir = await filesDir(this.dirName);
    // TypeScript DOM lib doesn't expose the async iterator methods on
    // FileSystemDirectoryHandle yet; cast to use the runtime-available protocol.
    // The default async iterator is entries() — it yields [name, handle] tuples.
    type IterableDir = AsyncIterable<[string, FileSystemHandle]>;
    for await (const [name] of dir as unknown as IterableDir) {
      if (!name.endsWith(META)) continue;
      let id: string;
      try { id = decodeURIComponent(name.slice(0, -META.length)); } catch { continue; }
      const fh  = await this.get(id);
      if (!fh) continue;
      if (filter?.namespace    && fh.namespace    !== filter.namespace)          continue;
      if (filter?.sessionId    && fh.sessionId    !== filter.sessionId)         continue;
      if (filter?.mimeType     && !fh.mimeType.startsWith(filter.mimeType))     continue;
      if (filter?.createdAfter  && fh.createdAt < filter.createdAfter)          continue;
      if (filter?.createdBefore && fh.createdAt > filter.createdBefore)         continue;
      yield fh;
    }
  }

  async putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle> {
    return this.put(name, mimeType, data);
  }
}
