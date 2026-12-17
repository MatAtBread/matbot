import { DatabaseSync } from 'node:sqlite';
import { checkedFileId } from '@matatbread/matbot-plugin-api';
import type { ImplementationOf, FileHandle, FileMetaData, FileFilter, FilePutOptions, MimeType, QueryResult, StoreQuery } from '@matatbread/matbot-plugin-api';
import type { SqlParam } from './query-sql.js';
import { queryDocs } from './store.js';

const file_table_name = 'file_meta';
// Not `file_meta` + PARTITION_SUFFIX: that is the partitioned table of a document namespace named
// `file_meta`. A fixed table must end in neither suffix.
const partitioned_file_table_name = 'partitioned_file_meta';

export class SQLiteFileStore implements ImplementationOf<'MediaStore'> {
  private readonly db:    DatabaseSync;
  private readonly tbl:   string;
  private readonly part:  string | undefined;
  // As SQLiteStore: every statement keys through `scope`, so a partitioned file store sees one partition.
  private readonly scope: string;
  private readonly scoped: SqlParam[];

  /**
   * The plain file table, or — with a `partition` — that partition's rows of the partitioned one, where
   * each partition holds its own ids.
   */
  constructor(db: DatabaseSync, partition?: string) {
    this.db     = db;
    this.part   = partition;
    this.tbl    = partition === undefined ? file_table_name : partitioned_file_table_name;
    this.scope  = partition === undefined ? '1' : 'part = ?';
    this.scoped = partition === undefined ? [] : [partition];
    const t = this.tbl;
    const columns = `
      name        TEXT    NOT NULL,
      mime_type   TEXT    NOT NULL,
      size        INTEGER NOT NULL,
      created_at  TEXT    NOT NULL,
      namespace   TEXT,
      session_id  TEXT,
      message_id  TEXT,
      allowed     INTEGER,
      original_name TEXT,
      data        BLOB    NOT NULL`;
    db.exec(partition === undefined
      ? `CREATE TABLE IF NOT EXISTS ${t} (
      id          TEXT    PRIMARY KEY NOT NULL,${columns}
    )`
      : `CREATE TABLE IF NOT EXISTS ${t} (
      part        TEXT    NOT NULL,
      id          TEXT    NOT NULL,${columns},
      PRIMARY KEY (part, id)
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_name      ON ${t} (name)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_namespace ON ${t} (namespace)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_session   ON ${t} (session_id)`);
    // Add `allowed` to tables created before this column existed; ignore the error if already present.
    if (partition === undefined) {
      try { db.exec(`ALTER TABLE ${t} ADD COLUMN allowed INTEGER`); } catch { /* column exists */ }
    }
    // `original_name` came after the partitioned table, so tables of both kinds may lack it.
    try { db.exec(`ALTER TABLE ${t} ADD COLUMN original_name TEXT`); } catch { /* column exists */ }
  }

  async put(
    name:     string | undefined,
    mimeType: MimeType,
    data:     AsyncIterable<Uint8Array>,
    opts?:    FilePutOptions,
  ): Promise<FileHandle> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of data) chunks.push(chunk);
    const blob = Buffer.concat(chunks);
    const size = blob.length;
    const id   = (opts?.id !== undefined ? checkedFileId(opts.id) : name) ?? crypto.randomUUID();
    const now  = new Date().toISOString();
    const t    = this.tbl;

    let createdAt: string;
    let prevMeta:  MetaRow | undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      prevMeta  = this.db.prepare(`${this.select()} AND id = ?`).get(...this.scoped, id) as unknown as MetaRow | undefined;
      createdAt = prevMeta?.created_at ?? now;
      const values: SqlParam[] = [id, id, mimeType, size, createdAt];
      const cols = 'id, name, mime_type, size, created_at, namespace, session_id, message_id, allowed, original_name, data';
      this.db.prepare(this.part === undefined
        ? `INSERT OR REPLACE INTO ${t} (${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        : `INSERT OR REPLACE INTO ${t} (part, ${cols}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(...this.scoped, ...values,
             opts?.namespace ?? null, opts?.sessionId ?? null, opts?.messageId ?? null,
             opts?.allowed ? 1 : null, opts?.originalName ?? null, blob);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }

    const nextRow: MetaRow = {
      id, name: id, mime_type: mimeType, size, created_at: createdAt,
      namespace:  opts?.namespace  ?? null,
      session_id: opts?.sessionId  ?? null,
      message_id: opts?.messageId  ?? null,
      allowed:    opts?.allowed ? 1 : null,
      original_name: opts?.originalName ?? null,
    };
    return this.buildHandle(nextRow);
  }

  async get(id: string): Promise<FileHandle | null> {
    const row = this.db.prepare(`${this.select()} AND id = ?`).get(...this.scoped, id) as unknown as MetaRow | undefined;
    return row !== undefined ? this.buildHandle(row) : null;
  }

  async getByName(name: string, namespace?: string): Promise<FileHandle | null> {
    const row = namespace !== undefined
      ? this.db.prepare(`${this.select()} AND name = ? AND namespace = ?`).get(...this.scoped, name, namespace) as unknown as MetaRow | undefined
      : this.db.prepare(`${this.select()} AND name = ?`).get(...this.scoped, name) as unknown as MetaRow | undefined;
    return row !== undefined ? this.buildHandle(row) : null;
  }

  async delete(id: string): Promise<void> {
    this.db.prepare(`DELETE FROM ${this.tbl} WHERE ${this.scope} AND id = ?`).run(...this.scoped, id);
  }

  async *list(filter?: FileFilter): AsyncIterable<FileHandle> {
    const rows = this.db.prepare(this.select()).all(...this.scoped) as unknown as MetaRow[];
    for (const row of rows) {
      const h = this.buildHandle(row);
      if (filter?.namespace     !== undefined && h.namespace  !== filter.namespace)       continue;
      if (filter?.sessionId     !== undefined && h.sessionId  !== filter.sessionId)       continue;
      if (filter?.mimeType      !== undefined && !h.mimeType.startsWith(filter.mimeType)) continue;
      if (filter?.createdAfter  !== undefined && h.createdAt  <  filter.createdAfter)     continue;
      if (filter?.createdBefore !== undefined && h.createdAt  >  filter.createdBefore)    continue;
      yield h;
    }
  }

  // Pushdown: each row's metadata is made the document `queryDocs` queries, so a file query is compiled to
  // SQL as a document query is, and answers what `buildHandle` would report. `json_patch` onto `{}` drops
  // the members that are NULL, so an absent field is absent, as on a handle, and not null.
  async query(q: StoreQuery): Promise<QueryResult<FileMetaData>> {
    return queryDocs<FileMetaData>(this.db, {
      text: `(SELECT id, json_patch('{}', json_object(
        'id', id, 'version', CAST(size AS TEXT), 'name', name, 'mimeType', mime_type, 'size', size,
        'createdAt', created_at, 'namespace', namespace, 'sessionId', session_id, 'messageId', message_id,
        'allowed', CASE WHEN allowed THEN json('true') END, 'originalName', original_name)) AS doc
        FROM ${this.tbl} WHERE ${this.scope})`,
      params: this.scoped,
    }, q);
  }

  async putTemp(name: string, mimeType: MimeType, data: AsyncIterable<Uint8Array>): Promise<FileHandle> {
    return this.put(name, mimeType, data);
  }

  // Every metadata column except the blob — data is fetched lazily in stream().
  private select(): string {
    return `SELECT id, name, mime_type, size, created_at, namespace, session_id, message_id, allowed, original_name FROM ${this.tbl} WHERE ${this.scope}`;
  }

  private buildHandle(row: MetaRow): FileHandle {
    const { db, tbl, scope, scoped } = this;
    const meta: FileMetaData = {
      id:        row.id,
      version:   row.size.toString(),
      name:      row.name,
      mimeType:  row.mime_type,
      size:      row.size,
      createdAt: row.created_at,
      ...(row.namespace  !== null ? { namespace:  row.namespace  } : {}),
      ...(row.session_id !== null ? { sessionId:  row.session_id } : {}),
      ...(row.message_id !== null ? { messageId:  row.message_id } : {}),
      ...(row.allowed                 ? { allowed: true } : {}),
      ...(row.original_name !== null ? { originalName: row.original_name } : {}),
    };
    return {
      ...meta,
      stream(_signal?: AbortSignal): AsyncIterable<Uint8Array> {
        const id = row.id;
        return (async function*() {
          const dataRow = db.prepare(`SELECT data FROM ${tbl} WHERE ${scope} AND id = ?`).get(...scoped, id) as unknown as { data: Buffer } | undefined;
          if (dataRow !== undefined) yield dataRow.data;
        })();
      },
    };
  }
}

interface MetaRow {
  id:         string;
  name:       string;
  mime_type:  string;
  size:       number;
  created_at: string;
  namespace:  string | null;
  session_id: string | null;
  message_id: string | null;
  allowed:    number | null;
  original_name: string | null;
}
