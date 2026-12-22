# Writing a storage backend plugin

A storage backend decides where matbot keeps everything it saves: conversations, plugin settings,
skills, files. The CLI uses the filesystem by default, the browser build uses IndexedDB and the browser's
private file system, and plugins offer SQLite and Google Drive. You'd write a new backend to keep matbot's
data somewhere else, such as a database you already run.

A backend provides two things:

- **Stores**: named collections of JSON documents (one for sessions, one for each plugin's settings, and
  so on), each with get, set, compare-and-swap, delete and query.
- **A file store**: for files the model or the user works with, including attachments.

The rest of matbot only ever sees those two interfaces, so a backend can be swapped while matbot runs and
nothing else needs to notice.

This page is for plugin authors. The plugin contract is in [DEVELOPING.md](DEVELOPING.md); the design is
in [design/storage.md](design/storage.md).

---

## Step 1: The backend and its plugin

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

## Step 2: Understand the two ways it is loaded

A backend can arrive at two different moments, which is why the plugin has both `open()` and `setup()`:

- **Listed in `matbot.yaml`:** matbot calls `open()` *before any plugin's `setup()` runs*, so that every
  plugin starts on your backend from the beginning.
- **Added while matbot runs:** there is no "before" any more, so `setup()` opens the backend itself and
  calls `register('StorageBackend', backend)`. Every existing `Store` and `FileStore` reference other
  plugins hold is a proxy, so they all switch to your backend at once, without noticing.

The `instanceof` check in `setup()` avoids opening a second copy when `open()` already ran.

## Step 3: The file store, attachments included

**Your `FileStore` holds attachments too.** An attachment is just a file in the `session-media`
namespace, so there is no second interface to write. Save the `opts` you are given (`sessionId`,
`messageId`, `namespace`, `allowed`) and report them back, so that `query` can find a session's files by
`sessionId`.

The one thing to get right: `put(name, …)` and `put(undefined, …)` are different operations. A named
put can be addressed by name and replaces what was there. An anonymous put creates a new file with a
fresh id. Media always uses the anonymous form. See [MEDIA.md](MEDIA.md).

## Step 4: The `Store<T>` interface

```ts
interface Store<T extends { id: string; version: string }> {
  get(id: string): Promise<T | null>;
  set(id: string, value: T): Promise<void>;
  cas(id: string, expected: string, next: T): Promise<CASResult<T>>;
  delete(id: string, expectedVersion?: string): Promise<boolean>;
  query(q: StoreQuery): Promise<QueryResult<T>>;
}
```

### Compare-and-swap

Every document has a `version`. `cas(id, expectedVersion, next)` writes only if the document is still at
the version the caller read, and reports a conflict otherwise. Anything that might be written by two
parties at once must be written with `cas`, never a bare `set`, so that one write can't silently undo
another.

There's **one place where `cas` isn't enough**: a session while a turn is running. The runner saves its
own in-memory copy of the session with an unconditional `set`, which overwrites even a correct `cas`
write without comparing versions. So a running session's document belongs to the runner. Write it from a
hook, a UI route or a background job only through `SessionRunner.write`, which runs the write between
that session's turns (see
[Saving work you computed after a turn](HOOKS.md#saving-work-you-computed-after-a-turn)).

### Reporting failures

When a failure might clear up on its own (the medium is busy or unreachable), throw it as
`withFailure(e, 'unavailable')`. When the caller isn't allowed to do what it asked, use `denied`. The
runner passes the class on in the turn's `error`, so a person or a model can decide whether to try
again; matbot never retries on their behalf. `storage-sqlite` classifies `SQLITE_BUSY` this way, in one
wrapper rather than at every statement.

## Step 5: Queries

`StoreQuery` is a deliberately small query language. It is designed to be *translated* into a real
backend's own queries (SQL `WHERE`, an Elasticsearch `bool`, a Mongo `find`, an IndexedDB cursor), rather
than interpreted by an engine of matbot's own. You can do either:

- **Evaluate it in memory.** `executeQuery` in `@matatbread/matbot-plugin-api/storage-base` is the
  reference implementation. It compiles a query into a predicate and does everything below for you.
- **Compile it to your backend's native queries**, so the database does the filtering. That is faster,
  and harder to get exactly right.

### What a query contains

- **A filter**: a closed set of operations, distinguished by `op`: `eq`, `neq`, `lt`, `lte`, `gt`,
  `gte`, `in`, `nin`, `exists`, `stringContains`, `stringStartsWith`, `stringMatches` and
  `arrayContains`, combined with `and`, `or` and `not`.
- **`sort`**, **`limit`**, and an opaque **`cursor`** for paging.

Comparisons are type-strict: `1` doesn't equal `"1"`. `null` and an absent field are the same single
"missing" state, and can only be tested with `exists`. Full-text and vector search are **not** part of
`Store`; they belong to the `KnowledgeIndex`. See `Filter`, `StoreQuery` and `StoreQueryError` in the API
types (`plugin-api/src/store-query.ts`).

### Paging

The cursor is **self-contained**: it carries the query, the sort, the page size and the position. A
caller gets the next page by sending back only the previous result's `cursor`. Because each page applies
the same sort again, the order can't shift between pages, so consecutive pages never overlap and never
skip anything. A `cursor` in a result means there are more pages; no `cursor` means that was the last.

### Counting: `limit: 0`

**`limit: 0` asks for a count**, and every backend must support it: apply the filter, report `total`,
return no documents and no cursor. (A cursor on an empty page would never move forward, and would page
for ever over the same nothing.) It is a page size of zero rather than a separate `count` flag because
that is already what it means in a native query: fetch no rows, say how many there were. So a backend
that compiles queries turns it into `SELECT COUNT(*)`, and an in-memory one gets it for free from
`executeQuery`.

### Compiling queries for a real database

**`@matatbread/matbot-storage-sqlite` is the worked example** (`plugins/storage/sqlite/src/query-sql.ts`).
It generates one `WHERE` fragment per `op`, uses `json_extract` for the field and `json_type` for its
type, *binds* the field path rather than pasting it into the SQL, and turns `limit: 0` into
`SELECT COUNT(*)`.

Write such a compiler against a **conformance suite**: the same queries run through both your backend
and the in-memory one, checking that they return the same documents in the same order
(`apps/cli/test/query-sql-conformance.test.ts` does this for SQLite). That matters because a native query
language disagrees with the grammar, by default, in four places, and each one quietly returns plausible
but wrong results:

1. **SQL's three-valued logic.** `NOT NULL` is `NULL`, so a row *missing* the field is dropped from a
   negated condition that the grammar says it matches.
2. **Booleans turned into numbers.** A value accessor can turn a JSON boolean into 0 or 1, which defeats
   type-strict comparison.
3. **Where missing values sort.** In SQL, where `NULL`s go depends on the sort *direction*; in the
   grammar, missing values always sort last.
4. **Ties.** The grammar breaks ties by `id`, so the order is always complete. A native sort without that
   tiebreaker can return equal rows in any order, and paging over them goes wrong.
