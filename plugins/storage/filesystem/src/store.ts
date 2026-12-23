import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import type { Store, StoreQuery, QueryResult, CASResult } from '@matatbread/matbot-plugin-api';
import { executeQuery } from '@matatbread/matbot-plugin-api/storage-base';
import { replaceFile, withFileLock } from './contention.js';

interface Parsed<T> { mtimeMs: number; size: number; doc: T }

// Cap on the source bytes held parsed. A store larger than this keeps the hottest documents and lets
// the rest fall back to a fresh read, rather than growing without bound.
const PARSE_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * The on-disk name for a document id. A `Store` id is an arbitrary string — skills are keyed
 * `scope:name`, user-scoped state by email address — but a filename cannot hold every string, so
 * anything outside `[A-Za-z0-9_.-]` is percent-escaped rather than rejected. `.` is left readable
 * and cannot traverse: `filePath` always appends `.json`, so an id of `..` is the file `...json`,
 * inside the directory.
 *
 * One-directional — nothing decodes. `query` reads each document's `id` from its own contents, and
 * the parse cache is keyed on the filename at both ends, so the inverse is never needed.
 *
 * The name set this replaced (`[\w-]+`) encodes to itself, so documents written before this keep
 * their filenames — no migration — and `%` cannot occur in one, so the two eras cannot collide.
 */
function encodeId(id: string): string {
  if (id.length === 0) throw new Error('Invalid store id: ""');
  // encodeURIComponent leaves !'()*~ alone; `*` is a glob and illegal in a Windows filename.
  return encodeURIComponent(id).replace(/[!'()*~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export class FilesystemStore<T extends { id: string; version: string }> implements Store<T> {
  private initPromise: Promise<void> | undefined;

  /**
   * Parsed documents from previous `immutable` queries, keyed by file name. `Store` has no projection,
   * so a summary listing must read every document in the namespace whole: for `sessions` that is every
   * message of every conversation parsed to answer a question about four fields — 517ms for 52MB in one
   * real profile, on every sidebar refresh. The read is unavoidable; re-parsing what has not changed
   * is not.
   *
   * Validity is a fresh `stat` (mtime + size) on every query, never write-through invalidation — 3ms
   * for the same 213 files — so a document written by another process (a detached background job, an
   * editor) invalidates exactly like a local write, and a stale entry cannot outlive the stat that
   * disagrees with it. Writes through this store additionally drop their own entry, closing the window
   * where a rewrite of identical length within the same filesystem timestamp tick would look unchanged.
   *
   * Only `immutable` queries read or fill it, so a shared instance is never handed to a caller that
   * might edit it. Insertion order is the LRU order: a hit re-inserts.
   */
  private parsed = new Map<string, Parsed<T>>();
  private parsedBytes = 0;

  private readonly dir: string;
  constructor(dir: string) { this.dir = dir; }

  private remember(name: string, entry: Parsed<T>): void {
    const prev = this.parsed.get(name);
    if (prev !== undefined) this.parsedBytes -= prev.size;
    this.parsed.set(name, entry);
    this.parsedBytes += entry.size;
    for (const [key, value] of this.parsed) {
      if (this.parsedBytes <= PARSE_CACHE_BYTES) break;
      if (key === name) continue;
      this.parsed.delete(key);
      this.parsedBytes -= value.size;
    }
  }

  private forget(id: string): void {
    // Encoded: `remember` keys on the readdir entry, so the raw id would miss and strand the entry.
    const name = `${encodeId(id)}.json`;
    const prev = this.parsed.get(name);
    if (prev === undefined) return;
    this.parsed.delete(name);
    this.parsedBytes -= prev.size;
  }

  // ── Initialisation ───────────────────────────────────────────────────────────

  private init(): Promise<void> {
    return (this.initPromise ??= fs.mkdir(this.dir, { recursive: true }).then(() => undefined));
  }

  // ── Helpers ──────────────────────────────────────────────────────────────────

  private filePath(id: string): string {
    return join(this.dir, `${encodeId(id)}.json`);
  }

  // Safe within a single process; cross-process safety requires SQL/ES.
  private withLock<R>(id: string, fn: () => Promise<R>): Promise<R> {
    return withFileLock(this.filePath(id), fn);
  }

  // The temp name is unique per write, never `<file>.tmp`. Two writers of one document are expected
  // here — a parallel reply's `cas` races the running turn's whole-document `set`, and the CAS is how
  // the loser learns it lost — but a shared temp name means one writer renames it away and the other's
  // rename fails ENOENT before any CAS can answer, with its error path unlinking the winner's temp.
  private async writeAtomic(filePath: string, content: string): Promise<void> {
    const tmp = `${filePath}.${process.pid.toString(36)}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    await fs.writeFile(tmp, content, 'utf8');
    await replaceFile(tmp, filePath);
  }

  // ── Store<T> implementation ───────────────────────────────────────────────────

  async get(id: string): Promise<T | null> {
    return this.withLock(id, () => this.read(id));
  }

  // For a caller already holding the lock: `get` would wait on it.
  private async read(id: string): Promise<T | null> {
    try {
      return JSON.parse(await fs.readFile(this.filePath(id), 'utf8')) as T;
    } catch (e) {
      if ((e as { code?: string }).code === 'ENOENT') return null;
      throw e;
    }
  }

  // Locked, so two concurrent whole-document writes of one session land in a defined order rather than
  // interleaving their read-back. `cas` already holds the lock and calls `write` directly: taking it
  // again would wait on itself.
  async set(id: string, value: T): Promise<void> {
    return this.withLock(id, () => this.write(id, value));
  }

  private async write(id: string, value: T): Promise<void> {
    await this.init();
    await this.writeAtomic(this.filePath(id), JSON.stringify(value, null, 2));
    this.forget(id);
  }

  async cas(id: string, expected: string, next: T): Promise<CASResult<T>> {
    return this.withLock(id, async () => {
      const current = await this.read(id);
      if (current === null || current.version !== expected) {
        return { ok: false, current } satisfies CASResult<T>;
      }
      await this.write(id, next);
      return { ok: true, doc: next } satisfies CASResult<T>;
    });
  }

  async delete(id: string, expectedVersion?: string): Promise<boolean> {
    return this.withLock(id, async () => {
      if (expectedVersion !== undefined) {
        const current = await this.read(id);
        if (current === null || current.version !== expectedVersion) return false;
      }
      try {
        await fs.unlink(this.filePath(id));
        this.forget(id);
        return true;
      } catch {
        return false;
      }
    });
  }

  async query(q: StoreQuery): Promise<QueryResult<T>> {
    await this.init();

    let entries: string[];
    try {
      entries = await fs.readdir(this.dir);
    } catch {
      return { items: [], total: 0 };
    }

    // Collect into a mutable array to avoid Awaited<T> inference from Promise.all
    const pool: T[] = [];
    await Promise.all(
      entries
        // The names encodeId can produce. Still excludes writeAtomic's `<name>.json.<unique>.tmp` scratch files.
        .filter(e => /^[\w.%-]+\.json$/.test(e))
        .map(async e => {
          const path = join(this.dir, e);
          try {
            if (q.immutable !== true) {
              pool.push(JSON.parse(await withFileLock(path, () => fs.readFile(path, 'utf8'))) as T);
              return;
            }
            // The stat is under the lock too: on Windows a file being replaced can briefly not exist, and
            // the catch below would leave the document out of the listing.
            pool.push(await withFileLock(path, async () => {
              const stat = await fs.stat(path);
              const hit  = this.parsed.get(e);
              if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
                this.parsed.delete(e);          // re-insert: insertion order is the LRU order
                this.parsed.set(e, hit);
                return hit.doc;
              }
              const doc = JSON.parse(await fs.readFile(path, 'utf8')) as T;
              this.remember(e, { mtimeMs: stat.mtimeMs, size: stat.size, doc });
              return doc;
            }));
          } catch { /* skip corrupted, or vanished between readdir and read */ }
        }),
    );

    return executeQuery(pool, q);
  }
}
