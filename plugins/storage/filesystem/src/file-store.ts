import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { checkedFileId, withFailure } from '@matatbread/matbot-plugin-api';
import type { FileFilter, FileHandle, FileMetaData, FilePutOptions, ImplementationOf, MimeType } from '@matatbread/matbot-plugin-api';

// Only what the filesystem cannot derive: semantic metadata.
interface FileMeta {
  mimeType:   MimeType;
  sessionId?: string;
  messageId?: string;
  namespace?: string;
  allowed?:   boolean;
  originalName?: string;
  // Set on new anonymous entries (UUID id, .data extension).
  // Absent on named entries — data path mirrors the id directly.
  dataFile?:  string;
}

function resolveDataPath(dir: string, id: string, meta: FileMeta): string {
  if (meta.dataFile !== undefined) return path.join(dir, meta.dataFile); // anonymous
  return path.join(dir, id);                                             // named
}

function metaFilePath(dir: string, id: string): string {
  return path.join(dir, `${id}.meta.json`);
}

async function makeHandle(id: string, meta: FileMeta, dir: string): Promise<FileHandle> {
  const dp = resolveDataPath(dir, id, meta);
  const mp = metaFilePath(dir, id);
  const [ds, ms] = await Promise.all([stat(dp), stat(mp)]);
  const born = ms.birthtimeMs > 0 ? ms.birthtimeMs : ms.ctimeMs;
  const fileMetaData: FileMetaData = {
    id,
    name:      id,
    version:   ds.mtimeMs.toString(),
    size:      ds.size,
    createdAt: new Date(born).toISOString(),
    mimeType:  meta.mimeType,
    ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
    ...(meta.messageId !== undefined ? { messageId: meta.messageId } : {}),
    ...(meta.namespace !== undefined ? { namespace: meta.namespace } : {}),
    ...(meta.allowed   !== undefined ? { allowed:   meta.allowed   } : {}),
    ...(meta.originalName !== undefined ? { originalName: meta.originalName } : {}),
  };
  return {
    ...fileMetaData,
    stream(signal?: AbortSignal): AsyncIterable<Uint8Array> {
      return nodeStreamToAsyncIterable(dp, signal);
    },
  };
}

async function *nodeStreamToAsyncIterable(
  filePath: string,
  signal?:  AbortSignal,
): AsyncIterable<Uint8Array> {
  const rs = createReadStream(filePath);
  signal?.addEventListener('abort', () => rs.destroy(), { once: true });
  for await (const chunk of rs) {
    yield chunk as Uint8Array;
  }
}

export class FilesystemFileStore implements ImplementationOf<'FileStore'> {
  private readonly dir: string;
  constructor(dir: string) { this.dir = dir; }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private async writeData(targetPath: string, data: AsyncIterable<Uint8Array>): Promise<void> {
    const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
    const fh = await open(tmpPath, 'w');
    try {
      for await (const chunk of data) {
        await fh.write(chunk);
      }
      await fh.close();
    } catch (err) {
      await fh.close().catch(() => {});
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
    await rename(tmpPath, targetPath);
  }

  private async getRawMeta(id: string): Promise<FileMeta | null> {
    try {
      return JSON.parse(await readFile(metaFilePath(this.dir, id), 'utf8')) as FileMeta;
    } catch {
      return null;
    }
  }

  async put(
    name:     string | undefined,
    mimeType: MimeType,
    data:     AsyncIterable<Uint8Array>,
    opts?:    FilePutOptions,
  ): Promise<FileHandle> {
    // A named file's key is a path under the file area, so a name is checked like an id: `../x` wrote
    // outside it, and `x.meta.json` would be read back as another file's metadata.
    const key = opts?.id ?? name;
    if (key !== undefined && checkedFileId(key).endsWith('.meta.json')) {
      throw withFailure(new Error(`Invalid file id "${key}": this store keeps a file's metadata under that suffix.`), 'invalid');
    }
    await this.ensureDir();
    const extras = {
      ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
      ...(opts?.messageId !== undefined ? { messageId: opts.messageId } : {}),
      ...(opts?.namespace !== undefined ? { namespace: opts.namespace } : {}),
      ...(opts?.allowed   !== undefined ? { allowed:   opts.allowed   } : {}),
      ...(opts?.originalName !== undefined ? { originalName: opts.originalName } : {}),
    };

    if (key !== undefined) {
      // Named files: id = name, disk layout mirrors the logical name. An explicit id is the same key.
      const prior = await this.getRawMeta(key);
      const dp = path.join(this.dir, key);
      await mkdir(path.dirname(dp), { recursive: true });
      await this.writeData(dp, data);
      const meta: FileMeta = { mimeType, ...extras };
      // writeFile on existing file preserves inode → birthtime survives upserts.
      await writeFile(metaFilePath(this.dir, key), JSON.stringify(meta));
      // An id an anonymous put minted kept its bytes at `<id>.data`; the replacement is at `<id>`.
      if (prior?.dataFile !== undefined) await rm(path.join(this.dir, prior.dataFile), { force: true });
      return makeHandle(key, meta, this.dir);
    }

    // Anonymous: UUID id, data at `<id>.data`.
    const id = crypto.randomUUID();
    await this.writeData(path.join(this.dir, id + '.data'), data);
    const meta: FileMeta = { mimeType, dataFile: id + '.data', ...extras };
    await writeFile(metaFilePath(this.dir, id), JSON.stringify(meta));
    return makeHandle(id, meta, this.dir);
  }

  async get(id: string): Promise<FileHandle | null> {
    const meta = await this.getRawMeta(id);
    if (!meta) return null;
    try {
      return await makeHandle(id, meta, this.dir);
    } catch {
      // Data file missing or unreadable.
      return null;
    }
  }

  async getByName(name: string, namespace?: string): Promise<FileHandle | null> {
    // Direct O(1) lookup for named files (id === name).
    const direct = await this.get(name);
    if (direct !== null && (namespace === undefined || direct.namespace === namespace)) return direct;
    // An anonymous entry's id is a UUID, not its name, so only a scan finds it.
    for await (const handle of this.list(namespace !== undefined ? { namespace } : {})) {
      if (handle.name === name) return handle;
    }
    return null;
  }

  async delete(id: string): Promise<void> {
    const meta = await this.getRawMeta(id);
    const dp = meta ? resolveDataPath(this.dir, id, meta) : path.join(this.dir, id + '.data');
    await Promise.all([
      rm(metaFilePath(this.dir, id), { force: true }),
      rm(dp,                          { force: true }),
    ]);
  }

  async *list(filter?: FileFilter): AsyncIterable<FileHandle> {
    await this.ensureDir();
    for await (const mfp of this.findMetaFiles(this.dir)) {
      // An id is written with `/` whatever the platform, so it reads back as written on Windows too.
      const rel = path.relative(this.dir, mfp).split(path.sep).join('/');
      const id  = rel.slice(0, -'.meta.json'.length);
      const fh  = await this.get(id);
      if (!fh) continue;
      if (filter?.namespace     && fh.namespace  !== filter.namespace)                   continue;
      if (filter?.sessionId     && fh.sessionId  !== filter.sessionId)                   continue;
      if (filter?.mimeType      && !fh.mimeType.startsWith(filter.mimeType))             continue;
      if (filter?.createdAfter  && fh.createdAt  <  filter.createdAfter)                 continue;
      if (filter?.createdBefore && fh.createdAt  >  filter.createdBefore)                continue;
      yield fh;
    }
  }

  private async *findMetaFiles(dir: string): AsyncIterable<string> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        yield* this.findMetaFiles(path.join(dir, entry.name));
      } else if (entry.name.endsWith('.meta.json')) {
        yield path.join(dir, entry.name);
      }
    }
  }

  async putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle> {
    return this.put(name, mimeType, data);
  }
}
