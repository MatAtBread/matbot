import { DatabaseSync } from 'node:sqlite';
import type { Store, StoreQuery, QueryResult, CASResult } from '@matatbread/matbot-plugin-api';
import { validateQuery, encodeCursor, decodeCursor, type PageState } from '@matatbread/matbot-core/storage-base';
import { compileFilter, compileOrderBy, withPatterns, type Sql, type SqlParam } from './query-sql.js';

// A namespace's table is its name verbatim, quoted. Every statement here already wraps the table in
// double quotes, so the old derivation — replace every character outside [A-Za-z0-9] with `_` — bought
// no safety and cost injectivity: `a-b` and `a_b` both produced `a_b_store` and SILENTLY SHARED ONE
// TABLE. A quoted identifier holds any namespace at all (spaces, punctuation, unicode, a `"` doubled
// per SQL), so the mangling is simply removed and the mapping is exact in both directions — which is
// also what lets `namespaces()` read `sqlite_master` with no registry to keep in step.
export const TABLE_SUFFIX = '_store';

// A PARTITIONED namespace (a store constructed with a `partition`) is one table holding every
// partition's rows, keyed by (part, id). Its suffix must not end in TABLE_SUFFIX, so that `namespaces()`,
// which lists `%_store`, never reports a partitioned table as a namespace of its own: the plain backend
// opening a database a partitioning one wrote sees exactly the unpartitioned data, and nothing else. For
// the same reason, and so no namespace's table can collide with one, no fixed table (`file_meta`, the
// partitioned file table, a partitioning backend's own) may end in either suffix.
export const PARTITION_SUFFIX = '_partition';

// SQL identifier quoting: the only escape inside a double-quoted identifier is a doubled quote.
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * One page of a StoreQuery, answered by SQLite. `source` is what the documents are read from — a quoted
 * table, or a parenthesised SELECT yielding `id` and `doc` columns — and it is aliased `v`, so the filter
 * and the order address `v.doc` and `v.id` whatever the source is. That is what lets a store reading a
 * UNION (its own rows and the rows shared into it) push the whole query down too, rather than merging
 * pages in memory, which no cursor can survive.
 *
 * The shape mirrors the in-memory reference exactly — validate the RAW query (so an unknown top-level
 * key is reported rather than silently dropped), resolve the page, validate a decoded cursor as the
 * untrusted input it is — and diverges only where the reference would filter and slice an array.
 */
export function queryDocs<T>(db: DatabaseSync, source: Sql, q: StoreQuery): QueryResult<T> {
  validateQuery(q);

  const page: PageState = q.cursor !== undefined
    ? decodeCursor(q.cursor)
    : {
        offset: 0,
        ...(q.where !== undefined ? { where: q.where } : {}),
        ...(q.sort  !== undefined ? { sort:  q.sort  } : {}),
        ...(q.limit !== undefined ? { limit: q.limit } : {}),
      };

  if (q.cursor !== undefined) validateQuery({
    ...(page.where !== undefined ? { where: page.where } : {}),
    ...(page.sort  !== undefined ? { sort:  page.sort  } : {}),
    ...(page.limit !== undefined ? { limit: page.limit } : {}),
  });

  withPatterns(db);
  const where = page.where !== undefined ? compileFilter(page.where, 'v.doc') : { text: '1', params: [] as SqlParam[] };
  const order = compileOrderBy(page.sort, 'v.doc', 'v.id');
  const from  = `${source.text} AS v`;

  // COUNT and the page are two statements, so they are read inside one transaction — otherwise a
  // concurrent writer between them could yield a `total` that does not describe the page returned.
  // Placeholders bind by position, and the source precedes WHERE, which precedes ORDER BY.
  let total: number;
  let rows:  Array<{ doc: string }>;
  db.exec('BEGIN');
  try {
    total = (db.prepare(`SELECT COUNT(*) AS n FROM ${from} WHERE ${where.text}`)
      .get(...source.params, ...where.params) as unknown as { n: number }).n;

    // `limit: 0` is the count form — the filter runs and `total` answers, but no row is fetched.
    // SQLite reads a negative LIMIT as unbounded, which is what an absent `limit` means here.
    rows = page.limit === 0 ? [] : db.prepare(
      `SELECT v.doc AS doc FROM ${from} WHERE ${where.text} ORDER BY ${order.text} LIMIT ? OFFSET ?`,
    ).all(...source.params, ...where.params, ...order.params, page.limit ?? -1, page.offset) as unknown as Array<{ doc: string }>;
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  // The count form issues no cursor: a zero-length page never advances the offset, so a caller
  // paging on one would loop forever on the same empty slice.
  const next = page.offset + rows.length;
  return {
    items: rows.map(r => JSON.parse(r.doc) as T),
    total,
    ...(page.limit !== 0 && next < total ? { cursor: encodeCursor({ ...page, offset: next }) } : {}),
  };
}

export class SQLiteStore<T extends { id: string; version: string }> implements Store<T> {
  private readonly db:   DatabaseSync;
  private readonly tbl:  string;                             // already quoted — interpolate directly
  // The rows this store sees: `id = ?` alone, or that and one partition's `part`. Every statement keys
  // through these two, so a partitioned store cannot read or write another partition's row by forgetting
  // a clause in one of them.
  private readonly key:  string;
  private readonly keyOf: (id: string) => SqlParam[];
  private readonly part: string | undefined;

  /**
   * A store over `namespace`. With a `partition`, over that partition's rows of the namespace's
   * partitioned table (see {@link PARTITION_SUFFIX}): each partition holds its own ids, and none sees
   * another's. Without one, the plain layout — one table per namespace — unchanged.
   */
  constructor(db: DatabaseSync, namespace: string, partition?: string) {
    this.db   = db;
    this.part = partition;
    if (partition === undefined) {
      this.tbl   = quoteIdent(`${namespace}${TABLE_SUFFIX}`);
      this.key   = 'id = ?';
      this.keyOf = id => [id];
      db.exec(`CREATE TABLE IF NOT EXISTS ${this.tbl} (
        id      TEXT PRIMARY KEY NOT NULL,
        version TEXT NOT NULL,
        doc     TEXT NOT NULL
      )`);
    } else {
      this.tbl   = quoteIdent(`${namespace}${PARTITION_SUFFIX}`);
      this.key   = 'part = ? AND id = ?';
      this.keyOf = id => [partition, id];
      db.exec(`CREATE TABLE IF NOT EXISTS ${this.tbl} (
        part    TEXT NOT NULL,
        id      TEXT NOT NULL,
        version TEXT NOT NULL,
        doc     TEXT NOT NULL,
        PRIMARY KEY (part, id)
      )`);
    }
  }

  async get(id: string): Promise<T | null> {
    const row = this.db.prepare(`SELECT doc FROM ${this.tbl} WHERE ${this.key}`).get(...this.keyOf(id)) as unknown as { doc: string } | undefined;
    return row !== undefined ? JSON.parse(row.doc) as T : null;
  }

  async set(id: string, value: T): Promise<void> {
    if (this.part === undefined) {
      this.db.prepare(`INSERT OR REPLACE INTO ${this.tbl} (id, version, doc) VALUES (?, ?, ?)`)
        .run(id, value.version, JSON.stringify(value));
    } else {
      this.db.prepare(`INSERT OR REPLACE INTO ${this.tbl} (part, id, version, doc) VALUES (?, ?, ?, ?)`)
        .run(this.part, id, value.version, JSON.stringify(value));
    }
  }

  async cas(id: string, expected: string, next: T): Promise<CASResult<T>> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row     = this.db.prepare(`SELECT version, doc FROM ${this.tbl} WHERE ${this.key}`).get(...this.keyOf(id)) as unknown as { version: string; doc: string } | undefined;
      const current = row !== undefined ? JSON.parse(row.doc) as T : null;
      if (current === null || current.version !== expected) {
        this.db.exec('ROLLBACK');
        return { ok: false, current };
      }
      this.db.prepare(`UPDATE ${this.tbl} SET version = ?, doc = ? WHERE ${this.key}`)
        .run(next.version, JSON.stringify(next), ...this.keyOf(id));
      this.db.exec('COMMIT');
      return { ok: true, doc: next };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  async delete(id: string, expectedVersion?: string): Promise<boolean> {
    if (expectedVersion !== undefined) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.db.prepare(`SELECT version FROM ${this.tbl} WHERE ${this.key}`).get(...this.keyOf(id)) as unknown as { version: string } | undefined;
        if (row === undefined || row.version !== expectedVersion) {
          this.db.exec('ROLLBACK');
          return false;
        }
        this.db.prepare(`DELETE FROM ${this.tbl} WHERE ${this.key}`).run(...this.keyOf(id));
        this.db.exec('COMMIT');
        return true;
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
    const result = this.db.prepare(`DELETE FROM ${this.tbl} WHERE ${this.key}`).run(...this.keyOf(id));
    return result.changes > 0;
  }

  // Pushdown, not interpretation: the query is compiled to SQL and SQLite answers it (see queryDocs).
  async query(q: StoreQuery): Promise<QueryResult<T>> {
    const source: Sql = this.part === undefined
      ? { text: this.tbl, params: [] }
      : { text: `(SELECT id, doc FROM ${this.tbl} WHERE part = ?)`, params: [this.part] };
    return queryDocs<T>(this.db, source, q);
  }
}
