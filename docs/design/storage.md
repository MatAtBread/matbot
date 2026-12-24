# Storage

How stores and file stores are designed, including compare-and-swap writes and per-user partitioning. For writing a backend, see [STORAGE.md](../STORAGE.md). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Storage

`Store<T extends { id: string; version: string }>` — universal interface. All writes use compare-and-swap (`store.cas(id, expectedVersion, next)`). Never write without version check when concurrent updates are possible.

`createStore` is addressed BY name, so **`StorageBackend.namespaces?()`** is the other half: what a backend
currently holds, without which nothing can traverse one (copy, audit, report). Optional because absence
is a type — a medium with no listing operation must degrade, not guess. Never implement it as "the
namespaces `createStore` was called with this session": that is a lower bound wearing an answer's
clothes. Files are a separate axis (`FileStore.list`, and `FileStore.query` over their metadata), never a namespace.

**Exactly one backend is active.** The boot pre-scan opens the first configured plugin offering a
`storageBackend` and stops; a plugin registering one later displaces it at the quiescent edge. Nothing
is migrated between them, so a discarded backend has typically already created its file — the host
warns once, naming the plugin, because the failure is otherwise silent and reads as "my backend is
configured and does nothing".

**A second store of a backend's kind is opened by `storageBackend.openAt({ location })`** (issue #131), never
by `open`, which is the boot hook and may mark the module as boot-opened (profiles does, and a copy calling
it made a later first load of profiles skip installing itself). Present means the plugin can open a store
besides its one instance; absent means it cannot, and a caller refuses rather than falls back. `location` is
the backend's to define (a directory, a `.db` file, a Drive folder, a browser store's name), so a caller
passes it through and never compares it as a path: whether two stores are one is settled by writing to one
and reading the other. It is an object so options can be added, and a backend refuses a key it does not know
(`storageLocation`), since an option silently ignored opens a store other than the one asked for. Options
stay plain data, a secret a `${NAME}` for the Vault, so a store can be named from a tool call or config. It
registers nothing and changes no state; the caller closes what it opens. A store a backend cannot open in
this runtime, or without someone to sign in, is a classified failure, not a gap in the contract. Profiles'
`openAt` shows the caller's own partition, as every read through it does: a multi-tenant installation is
backed up beneath matbot.

**A write may not cross a swap** (`mediumGuard`, in `core/src/storage`, wrapped around each store
proxy by `assembleMachine`). Since nothing is migrated, a caller that read a document before a swap and writes
it after is addressing two media with one read-modify-write, and neither end can tell: `cas` asks "did
this document change?", which the new backend answers about a document it never issued — usually
"there is nothing here", whereupon an unconditional `set` recreates the old backend's document inside
its replacement and the session has silently migrated. The version is the only token tying a read to
its write, so it carries the medium: stamped on the way out, checked and stripped on the way in (a
stamp must never persist — most write-backs reuse the version they read). An unstamped version is
always accepted; that is a document the caller minted, and a create has no earlier medium to
contradict. A stale `cas` reports the loss callers already handle, a stale `set` throws, having no
other channel.

**Partitioning/ownership is a backend CAPABILITY, not a layer over backends.** How data is divided by
owner is medium-specific — nested directories, a table prefix, a partition column, row-level policies —
so there is no general wrapper that could impose one composition on every backend. `ProfileDirectory` is
the shared surface, and consumers reach it by duck-typing the *active* backend
(`asProfileDirectory(services.StorageBackend)`, method presence, never `instanceof`, so it survives hot
reload and follows swaps). The check takes `unknown` and is purely structural: **any** backend exposing
that shape is picked up, with no import and no plugin-api change — which is why the contract does not
need hoisting out of the plugin that currently implements it. `storage/profiles` is one implementation,
the filesystem one; it composes `FilesystemStorageBackend` directly rather than wrapping the active
service, and therefore does not combine with SQLite or any other backend.

**What is not the medium is exported, and a backend over another medium composes it.** `ProfileRouter`
(the registry, routing an operation to a partition, the shared-in index `visible` answers from, the
share/copy preconditions) and `installProfileServices` (the tools, `WatchVisibility`, `FilePartition`)
are the profiles plugin's; a backend supplies where a partition's documents and files are and what
sharing is. Every profiles plugin installs those, so they are offered only by the one whose backend is in
force (`registeredBy`) and move at a swap: two loaded at once otherwise left them with the later one, and
unloading it while idle took `profile_action` and `share` from the one serving. `matbot-storage-sqlite-profiles` (its own repository) is the SQLite one, built from
`storage-sqlite`'s stores, which take an optional `partition` (rows keyed by partition and id, in tables
the plain backend never lists), and its `queryDocs`, which pushes a StoreQuery down over any row source —
a partition's own rows UNIONed with those shared into it.

