# Architecture

`CLAUDE.md` keeps the short form of these rules.

### Package placement

These rules say where every piece of code belongs. Code drifted between `plugin-api`, `core` and the
hosts while no written rule said where it should go and nothing checked. `scripts/check-placement.mjs`
(`pnpm check:placement`) checks them. A rule the code does not meet yet is reported as `pending`, and
fails only under `--strict`; the change that makes it true removes its `pending` flag.

#### The packages

1. **`core` implements the machine, for every platform.** The runtime, the registries, hook dispatch,
   boot assembly and the default policies, and nothing platform-specific. No plugin imports `core`.
2. **`plugin-api` describes the machine to plugins, and carries the stateless helpers they call.** Every
   plugin peer-depends on it, and it is the only matbot package a plugin needs. It never imports `core`.
   It has one entry point plus subpaths for one kind of plugin (provider and storage helpers).
3. **A host-support package holds platform-specific code that any embedder on that platform may want,
   and nothing else.** `host-node`: the AsyncLocalStorage carriers, the TypeScript module hooks, plugin
   loading and fetching from disk. `host-web`: the in-page loader and stripping. Platform-neutral code
   belongs in `core`, and environmental choices belong in the app. Everything a host package offers is
   optional: a standard implementation forces nothing on an embedder. It is not an app, not `core` and
   not a plugin, and no plugin imports it.
4. **An app owns its environmental choices.** Where configuration, secrets and the plugin list come from
   (`.env` and `matbot.yaml`; `localStorage`; a remote service) is the app's choice, with its setup, UI
   and the tools tied to its configuration. An embedder is an app in this sense: a web embedder may fetch
   keys and plugin configuration from a remote service before it starts the machine, and no host package
   assumes otherwise. App code that another embedder on the same platform would need, and that is not an
   environmental choice, belongs in that platform's host-support package.
5. **Plugins share code as ordinary dependencies.** Code used by one family of plugins lives in the plugin
   that owns it, and the others import it, as `mcp` imports `mcp-http`. Otherwise it is an ordinary npm
   package.
6. **A types-only package** (`-types`) exists only when a consumer needs the types without the code, as
   panel-describing plugins need `control-ui-types`.

#### The host contract

- `core` and `plugin-api` are platform-neutral and fully available to embedders. Neither uses a Node or
  browser API; `import.meta.resolve` in `core`'s loader exists on both platforms.
- `plugin-api` declares the machine and `core` implements it; they meet at `assembleMachine`. A plugin's
  calls that drive a model (`complete`, `singleTurn`, `ephemeral()`) reach `core` through the machine
  object `core` builds.
- What a host supplies is a contract in `core`: `AssembleOptions` (boot storage, vault, providers, gate,
  secret resolution, built-in tools, version) and `HostMembers` (plugin load and unload, resolver,
  TypeScript stripper, directories). No separate host-API package is needed.
- Each host-support package implements that contract in the same shape (`createHost(options)` returning
  the `HostMembers`, and `installCarriers(principal?)`), so an embedder writes the same assembly code on
  Node and in the browser.

#### Placing a piece of code

Ask in order, and stop at the first yes:

1. Does it hold machine state or assemble a machine, and is it platform-neutral? → `core`.
2. Is it an environmental choice: where configuration, secrets or the plugin list come from? → the app.
3. Is it platform-specific, and wanted by any embedder on that platform? → that platform's host-support
   package.
4. Is it used by one family of plugins that has an owner? → the owning plugin.
5. Is it stateless and of general use to plugins? → `plugin-api`.
6. Otherwise → the plugin that uses it.

#### Invariants

- **One import path per name.** No package re-exports another package's API.
- **Runtime state goes through the machine** (`services`), never a module import. State that must
  survive two copies of a package is anchored on `globalThis` (`global-state.ts`).
- **A package root exports what its audience uses.** A name used only inside its package and by its
  tests is not exported from the root; tests reach it by a deep path.

#### What the check enforces

It fails when `plugin-api` imports `core`; when a plugin imports `plugin-api/host` or a `host-*` package;
when a `host-*` package imports `plugin-api/host`; when an author-facing subpath (`providers-base`,
`storage-base`) imports the runtime; when a `standard` plugin depends on an `optional` or `example` one;
and when `matbotDisposition` is not one of those three or is on a package that is not a plugin. Pending
until the 1.0.0 restructuring: a plugin declaring `core` as a dependency or peer (a devDependency, for
tests that assemble a machine, is allowed), a plugin importing `core`, and a package re-exporting
another's names. It reports, and never fails on, the `core` and `host-*` root exports that nothing
outside their package uses except tests. `plugin-api`'s root is left out of that report: its audience is
every plugin author, so what this repository leaves unused says nothing about it.

#### Why `plugin-api`, and not `core` or a utilities package

- **`core` as the plugin's API.** A plugin importing `core`'s root loads the runtime, so the helpers need
  their own subpath and a script to keep it from reaching the runtime. `providers-base` and
  `storage-base` were separate packages until 2026-06-23, were merged into `core`, and needed a check to
  restore their boundary.
- **`plugin-api` as types and constants only.** About half its lines are runtime code that some 50
  plugins call. Moved to `core`, they would put a `core` dependency back on nearly every plugin, and
  separate each type from its own functions (`StoreQuery` from its evaluator, `XError` from `isXError`).
- **A utilities package beside `plugin-api`.** The helpers take `plugin-api`'s types, so `plugin-api`
  importing them makes a cycle. To avoid it, the package would take the types too, and then it is
  `plugin-api`.

The line falls between plugin authors and embedders.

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
acquisition is `host-web`'s `createHost` (fetch → type-strip → `blob:`), and both hosts hand the neutral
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

