import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Store, ImplementationOf } from '@matatbread/matbot-plugin-api';
import type { StorageBackend } from '@matatbread/matbot-plugin-api';
import { SQLiteStore, quoteIdent, TABLE_SUFFIX } from './store.js';
import { SQLiteFileStore } from './file-store.js';
import { classified } from './failure.js';

const BUSY_TIMEOUT_MS = 1_000;

/**
 * The database a backend over `dotData` keeps everything in, opened as this plugin opens it. Exported so a
 * backend composing these stores itself (a partitioning one) shares the file, and the plain backend can
 * be swapped for it and back over the same data.
 */
export function openDatabase(dotData: string): DatabaseSync {
  return openDatabaseFile(join(dotData, 'matbot.db'));
}

/** A location naming a database file rather than a directory, by its extension. */
export const isDatabaseFile = (location: string): boolean => /\.(db|sqlite3?)$/i.test(location);

function openDatabaseFile(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true });
  // Another process on the file (a background job, a second matbot) holds the write lock for a statement's
  // length. Without a busy timeout node's default is 0, so a write meeting one failed SQLITE_BUSY at once;
  // this waits for the lock and then runs the statement once, which is not a retry. Short, because the wait
  // is synchronous and blocks every session on this thread: a lock held longer is a stuck holder, and is
  // reported as `unavailable` rather than waited out.
  const db = new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS });
  // WAL mode: readers don't block writers and vice versa.
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  return db;
}

export class SQLiteStorageBackend implements StorageBackend {
  private readonly db: DatabaseSync;
  readonly fileStore:  ImplementationOf<'FileStore'>;

  private constructor(db: DatabaseSync) {
    this.db        = db;
    this.fileStore = classified(new SQLiteFileStore(db));
  }

  static open(dotData: string): Promise<SQLiteStorageBackend> {
    return Promise.resolve(new SQLiteStorageBackend(openDatabase(dotData)));
  }

  /** A directory holding `matbot.db`, or a database file named by its extension (`.db`, `.sqlite`, `.sqlite3`). */
  static openAt(location: string): Promise<SQLiteStorageBackend> {
    return Promise.resolve(new SQLiteStorageBackend(isDatabaseFile(location) ? openDatabaseFile(location) : openDatabase(location)));
  }

  createStore<T extends { id: string; version: string }>(namespace: string): Store<T> {
    return classified(new SQLiteStore<T>(this.db, namespace));
  }

  /**
   * Read straight from `sqlite_master`: a namespace's table is its name verbatim, so stripping the
   * suffix inverts exactly and there is no registry to keep in step (see {@link SQLiteStore}).
   *
   * A namespace holding no rows is omitted, matching the filesystem backend — `createStore` creates
   * the table eagerly, so counting rows is what separates "holds documents" from "was once opened".
   */
  async namespaces(): Promise<string[]> {
    const tables = this.db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'`,
    ).all(`%\\${TABLE_SUFFIX}`) as unknown as Array<{ name: string }>;

    const live: string[] = [];
    for (const { name } of tables) {
      const n = this.db.prepare(`SELECT EXISTS (SELECT 1 FROM ${quoteIdent(name)}) AS present`)
        .get() as unknown as { present: number };
      if (n.present === 1) live.push(name.slice(0, -TABLE_SUFFIX.length));
    }
    return live.sort();
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
