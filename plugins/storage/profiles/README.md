# @matatbread/matbot-storage-profiles

A profile-aware `StorageBackend` for Node. It composes the filesystem storage primitive and partitions
**selected namespaces** per web principal, so each profile has its own isolated slice of the datastore.

## What it does

- Registers as the boot `StorageBackend` (list it before any plugin whose `setup()` calls `createStore`).
- Routes each store operation on the ambient `currentPrincipal()`:
  - the **default/unknown principal** — and always `settings` — resolve to the **base layout**, byte-identical
    to the plain filesystem backend, so existing data stays put and visible;
  - a **named profile** whose `private` set includes the namespace resolves to `profiles/<id>/<namespace>`.
- Ships a `profile_action` tool (`list` / `create` / `delete`). Its presence is what makes the web UI show its
  profile selector; **selecting** the active profile is a per-browser concern (the web UI stores it locally
  and sends it as the `x-matbot-principal` request header — see `@matatbread/matbot-frontend-web`).

## Lifecycle

A storage backend is the system of record, so at boot the host pre-scan opens it before the services object
exists (list this plugin **first** in `matbot.yaml`, before any plugin whose `setup()` calls `createStore`).

It can also be **hot-added at runtime** — no restart. When loaded after boot, `setup()` opens the backend
and `register('StorageBackend', …)`s it (mirroring the sqlite backend); the swap lands at the next quiescent
edge (immediately when the machine is idle, at the end of the current turn when loaded mid-turn), and
`unloadPlugin` reverts to the host base via the recorded service key. The `profile_action`/`share` tools and
the `WatchVisibility` watch layer resolve the backend live per call, so they start working the moment the
swap lands. Existing data is untouched (the profiles base layout is byte-identical to the plain filesystem).

`storageBackend.openAt({ location })` opens a profiles store in another directory (a backup, the far side of
a copy) and registers nothing. Like every read through this backend, it shows the caller's own partition:
backing one up copies that profile, not every profile. A multi-tenant installation is backed up beneath
matbot, by copying the directory.

## Why this is a backend, not a wrapper

It **composes `FilesystemStorageBackend` directly** — one instance rooted at the base layout, one per
profile rooted at `profiles/<id>/` — rather than wrapping whatever `StorageBackend` is active. That is
deliberate, and it is the answer to "why can't I use profiles with SQLite?"

How data is divided by owner is medium-specific. The filesystem expresses it as nested directories; a SQL
backend might use a table prefix, a partition column, or row-level policies; Drive could use folders or
real Drive permissions. There is no general wrapper that could impose one of those compositions on every
backend, so partitioning is a **capability a backend implements**, not a layer over backends.

The shared surface is `ProfileDirectory`, and consumers reach it by duck-typing the *active* backend —
`asProfileDirectory(services.StorageBackend)`, method presence, never `instanceof`, so it survives hot
reload and follows swaps. The check takes `unknown` and is purely structural, so **any** backend exposing
that shape is picked up by the existing `profile_action`/`share` tools and the `WatchVisibility` layer,
with no import from this package and no change to `plugin-api`.

What is not the medium is exported for exactly that: `ProfileRouter` (the registry, routing, the shared-in
index and the share/copy preconditions) and `installProfileServices` (the tools, `WatchVisibility`,
`FilePartition`). This plugin is the filesystem's half over them; `@matatbread/matbot-storage-sqlite-profiles`
is SQLite's, partitioning rows of one database and sharing by a row instead of a symlink.

**Consequence: this plugin does not combine with another storage backend.** Only one backend is ever
active. Configure this alongside (say) `matbot-storage-sqlite` and whichever loses still opens its
database before being discarded, so you get an orphaned `matbot.db` and every write on the filesystem.
The host warns once, naming the displaced plugin — but configure exactly one storage plugin.

## Granularity

The unit of isolation is one whole `createStore(namespace)` bucket. A profile's `private` list is a subset
of the store-backed namespaces (`sessions`, `skills`, `triggers`, `knowledge`, `remembered_facts`, …).
Fresh profiles default to `['sessions']`. `settings` cannot be profiled (it is one shared bucket keyed by
plugin name above the store). Files (`fileStore`) are a separate axis and are not partitioned yet.

## Sharing

`Profile.sharedFrom` maps a namespace to another profile's id (or `''` for base), so two profiles can point
at one namespace's data. It is honoured by the router today; no UI/tooling exposes it yet.

Items are shared one at a time with the `share` tool: `share` (a live, read-only link), `copy`, `unshare`,
`owner`, and two for a UI. `targets` lists the profiles an item of a namespace can go to: those isolating it,
other than the asker. `shared` lists what is shared into this profile, with each owner, and what it has shared
out, with each recipient. The shared-out list reads the same in-memory index as `owner`, which holds every
partition's links; it is the optional `ProfileDirectory.sharedOut`, so a profiles backend without it still
works and lists only what was shared in.

With `@matatbread/matbot-control-ui` loaded, the plugin adds **Share** and **Copy to** to every panel row that
says which stored item it is (`store` in its description: files, triggers, functions, tool-store documents),
offering only the profiles `targets` names, and neither when there are none. It also registers a **Shared**
panel with two groups, *Shared with me* and *Shared by me*, each row unshared from where it stands: from this
profile's view, or from the recipient's. Both go with the tools when this plugin's backend is not the one in
force. An item that cannot be shared from here (one itself shared in) is still offered Share, and the tool
refuses it with the reason.

Sharing an item with the `share` tool is not gated. It is the item's owner using their own authority over
it, not matbot widening what a permission gate allows (see [docs/SECURITY.md](../../../docs/SECURITY.md)).
That is this implementation's choice: another profiles backend could ask before an item leaves its owner.

## Not in scope

Real security (any client may assert any profile via the header), files/workspace partitioning, and
authentication on profile selection.
