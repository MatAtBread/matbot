# Architecture

Moved unchanged from `CLAUDE.md`, which keeps the short form of these rules.

### Acquisition vs. management

Plugin **management is core's** — `loadPlugins` plus the registry own the whole lifecycle: the pre-import
runtime gate, the import, shape verification, identity stamping, register + setup, rollback, the failed
list, name↔specifier mapping. Nothing about that is in a plugin, and core depends on nothing but
`plugin-api`.

Plugin **acquisition is host-node's** (`@matatbread/matbot-host-node/fetch`): turning a specifier into
something importable — `classifySpecifier` (local / npm / http), materialising an http plugin into a cache
directory, provisioning a plugin's dependencies with npm, and the module hooks that fetch a fetched plugin's
imports as Node resolves them. It cannot live in core, because every line of it is `node:fs`,
`node:child_process`, `createRequire` and symlinks, and **core must run in the browser**. The browser's own
acquisition is `apps/web-bundle`'s bootstrap (fetch → type-strip → `blob:`), and both hosts hand the neutral
loader the same pre-resolved `{ spec, importSpec }`.

`createAcquirer({ projectDir, cacheDir, appDir? })` is the whole configuration: where specifiers resolve,
where fetched plugins are kept, and the application's own install. It knows nothing of `matbot.yaml`. It is
`createHost`'s `acquire`, and its `locate` the resolver's; an embedder that wants none of it leaves `acquire`
out and loads only what is already installed. What stays the CLI's is configuration: the `plugin` and
`provider` tools record what was acquired in `matbot.yaml`, and the CLI's cache is `.plugins/` beside it.

`PluginResolver.locate` (`plugin-api/src/plugin.ts`) is the half of acquisition that runs no code: where a
specifier's entry module is, by the host's own rules (the CLI's includes a checkout's `plugins/` scan, its
own install and a remote plugin already mirrored in its cache), for a plugin that takes a specifier as data.
A specifier that would have to be fetched or installed locates nothing.

### The `/host` boundary

`plugin-api`'s root answers exactly one question: **what does a plugin need in order to be a plugin?** Anything whose audience is an *embedder standing a machine up* lives behind `@matatbread/matbot-plugin-api/host` — carrier installers (`installPrincipalCarrier`, `installUsageCarrier` and the platform carrier factories), the capture-safe swap proxies (`forwardingProxy`, `makeSwappable`), the mount table's producer half (`createMountTable`, `MountTable`), the quiescent-edge machinery a host needs (`machineBusy`, `contextSwitch`, `quiesced`, `scheduleAtEdge`), `unifyServices`, `singleTurnRequest`, `HookRegistry`, `createNotifier`/`scopedNotifier`, and the `Broadcaster` primitive. `core` re-exports all of it, so an app depending on core needs no direct `/host` import — and no plugin in this repo imports any of it.

**It is a file boundary, not an export list**, so it cannot quietly erode: host assembly lives in `host-machine.ts`, and `index.ts` uses `export type *` plus a named value list for the two files that are deliberately split down the middle. Four subsystems are split rather than moved whole, because each has a real author-facing half:

| Subsystem | Root (plugin) | `/host` (embedder) |
|---|---|---|
| principal  | `runAs`, `currentPrincipal`, `tryCurrentPrincipal` | `installPrincipalCarrier`, `enterPrincipal`, `createConstantPrincipalCarrier` |
| notifications | `Notifier` type, `notifyingStore`, `ItemChangeKind`/`RegistryChangeKind` | `createNotifier`, `scopedNotifier`, `Broadcaster` |
| mount table | `Mounted`, `MountConsumeOptions`, `MountedMachine` (the contract of `services.mounted`) | `MountTable`, `createMountTable` (driven by register + the quiescent edge) |
| quiescent edge | `onContextQuiesce`, `Quiescer` — defer work to the next safe moment | `machineBusy`, `contextSwitch`, `quiesced`, `scheduleAtEdge` |

Fan-out is the one place the split implies a rule rather than just a location: a plugin that wants to publish an event uses the **`Notifier`**, which is why the raw broadcaster is host-side.

### Boot assembly

**`assembleMachine` (core) is the one expression of the boot graph**: the swap-members and their boot
defaults, the guarded store proxies, the deferred `StorageBackend` swap and the mount table,
`register`/`unregister`, `complete`, the session runner, and the core tools (`gate_action`,
`single_turn`, `about_matbot`). Both apps call it. It was two hand-kept copies, and a step added to one
was simply absent from the other with nothing to fail.

A host passes only what is genuinely its own: its carriers (installed first), its boot `StorageBackend`
(the CLI's filesystem one, the browser's IndexedDB + OPFS), its boot `Vault`, how a secret is resolved
(the browser prompts for a missing one), and the
members that acquire a plugin (`loadPlugin`, `unloadPlugin`, `resolver`). `preScanStorage` opens a
configured storage plugin's backend before any store exists, and `loaded()` runs the post-load checks.

**One machine per process at a time, and a second `assembleMachine` throws.** Core's plugin registry and
settings defaults are the module's, and a plugin is one module instance whatever machine loads it, holding
what it captured from the machine that set it up — so a second machine would half-share the first, with
nothing to say so. Isolation is a process (`background-jobs-node`); several principals are one machine.
`dispose()` frees the slot, which is what lets a test file build a machine per test.


## Plugin hot-reload

Reload from disk without restart (`plugin reload`; `loadPlugins(..., bustCache = true)`). Freshness all the way down:

- **Core stamps intent:** `toFreshUrl` adds `?mbfresh=<gen>` to plugin entry URL
- **Node resolve hook propagates:** host-node's `freshness-hooks.js` (registered by `@matatbread/matbot-host-node/register`) cascades stamp through first-party imports
- **Boundary stops at host-shared singletons** (`@matatbread/matbot-core`, `@matatbread/matbot-plugin-api`) — re-stamping these breaks `instanceof` and shared state

**Caveats:** every reload leaks its subtree (ESM module registry never evicts); acceptable because reloads are rare. Not for per-request/timer use. All shared state must go through `services`, not shared module imports.

