# Writing a storage backend plugin

For plugin authors writing a storage backend. The plugin contract is in [DEVELOPING.md](DEVELOPING.md); the design is [design/storage.md](design/storage.md).


```ts
import type { MatbotPluginSpec, StorageBackend, Store, FileStore } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, storageLocation } from '@matatbread/matbot-plugin-api';

class MyBackend implements StorageBackend {
  createStore<T extends { id: string; version: string }>(namespace: string): Store<T> { /* … */ }
  get fileStore(): FileStore { /* … */ }
  async close(): Promise<void> { /* … */ }
  static async open(dataDir: string): Promise<MyBackend> { return new MyBackend(); }
}

export const plugin: MatbotPluginSpec = {
  apiVersion:     PLUGIN_API_VERSION,
  storageBackend: {
    open:   (dataDir) => MyBackend.open(dataDir),
    // Optional: a store of this kind elsewhere. `storageLocation` refuses keys this backend does not know.
    openAt: (at) => MyBackend.open(storageLocation(at, 'my-backend')),
  },
  async setup(services) {
    if (services.StorageBackend instanceof MyBackend) return;
    // The host's data directory — the one the boot pre-scan passes `open()` too. Never derive one.
    if (services.dataDir === undefined) return;
    await services.register('StorageBackend', await MyBackend.open(services.dataDir));
  },
};
```

When listed in `matbot.yaml`, `open()` is called before any `setup()` runs. When
hot-loaded at runtime, `setup()` calls `register('StorageBackend', backend)`, which
transparently re-targets all existing `Store` and `FileStore` proxy references.

**Your `FileStore` holds attachments too.** An attachment is a file in the namespace `session-media`, so
there is no second interface: persist the `opts` you are handed (`sessionId`, `messageId`, `namespace`,
`allowed`) and report them, so `query` can find a session's files by `sessionId`. The one thing to get right is that `put(name, …)` and `put(undefined, …)` are
different operations — a named put is addressable and upserts, an anonymous one mints a fresh id — and
media always takes the anonymous path. See [MEDIA.md](MEDIA.md).

## `Store<T>` interface

```ts
interface Store<T extends { id: string; version: string }> {
  get(id: string): Promise<T | null>;
  set(id: string, value: T): Promise<void>;
  cas(id: string, expected: string, next: T): Promise<CASResult<T>>;
  delete(id: string, expectedVersion?: string): Promise<boolean>;
  query(q: StoreQuery): Promise<QueryResult<T>>;
}
```

A failure that may clear on its own (the medium is busy or unreachable) should be thrown as
`withFailure(e, 'unavailable')`, and one the caller may not do as `denied`. The runner passes the class on
in the turn's `error`, so a person or a model can decide whether to send it again; it never retries for
them. `storage-sqlite` classifies `SQLITE_BUSY` this way, in one wrapper rather than at every statement.

All writes are compare-and-swap where concurrent updates are possible — `cas(id, expectedVersion,
next)`, never a bare `set`. The **one place CAS is not sufficient** is a session with a turn in
flight: the runner commits its own in-memory copy with an unconditional `set`, so it clobbers a
correct CAS without ever comparing versions. A live session's document belongs to the runner; write
it from a hook, a UI route or a background job only through `SessionRunner.write`, which runs the write
between that session's turns (see [Persisting work computed after a turn](HOOKS.md#persisting-work-computed-after-a-turn)).

`StoreQuery` is a deliberately minimal grammar designed to translate to a real backend (SQL
`WHERE`, Elasticsearch `bool`, Mongo `find`, IndexedDB cursor) rather than be interpreted by an
embedded engine: a closed `Filter` AST (a union discriminated by `op` — `eq/neq/lt/lte/gt/gte`,
`in/nin`, `exists`, `stringContains`, `stringStartsWith`, `stringMatches`, `arrayContains`, composed with `and/or/not`), `sort`,
`limit`, and an opaque `cursor`. The cursor is **self-contained** — it carries the query, sort,
page size, and position, so a caller pages by sending only a previous result's `cursor` back; this
is what makes consecutive pages a disjoint cover (each page re-applies the same sort, so the total
order never shifts under you). A present `cursor` means more pages follow; an absent one means done.
**`limit: 0` is the count form** and every backend must honour it: run the filter, report `total`,
materialise no document and issue no cursor (a zero-length page never advances the offset, so a
cursor would page forever on the same empty slice). It is a page size of zero rather than a separate
`count` flag because that is already what the word means in a native query too — fetch no rows,
report how many there were — so a pushdown backend compiles it to `SELECT COUNT(*)` and an
in-memory one gets it for free from `executeQuery`. Comparisons are type-strict; null and absent are a single
"missing" state queried only via `exists`. The in-memory reference evaluator (`executeQuery` in
`@matatbread/matbot-plugin-api/storage-base`) compiles the AST to a composed-closure predicate; a backend may
instead compile the same AST to its native query. **`@matatbread/matbot-storage-sqlite` is the worked
example** (`plugins/storage/sqlite/src/query-sql.ts`): one `WHERE` fragment per `op`, `json_extract`
for the field and `json_type` for its type, the field path *bound* rather than interpolated, and
`limit: 0` compiled to `SELECT COUNT(*)`. Write that compiler against a conformance corpus — the same
queries run through both backends, asserting the same documents in the same order
(`apps/cli/test/query-sql-conformance.test.ts`) — because a native query language will disagree with
the grammar by default at four points, each of which silently returns plausible rows: SQL's
three-valued logic (`NOT NULL` is NULL, so a row *missing* the field is dropped from a negated
predicate the grammar says it matches), the erasure of a JSON boolean to 0/1 by a value accessor
(defeating type-strictness), NULL ordering being a property of the sort *direction* where the
grammar's missing-last is a property of the *value*, and the `id` tiebreaker that makes the order
total. Full-text and vector search are **not** part of
`Store` — they live on `KnowledgeIndex`. See `Filter`, `StoreQuery`, and `StoreQueryError` in the
API types (`plugin-api/src/store-query.ts`).
