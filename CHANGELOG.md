# Changelog

All notable functional changes are documented here. Purely stylistic or
non-functional changes (CSS, refactoring, code tidying, docs-only merges) are
omitted.

Within each section, changes are grouped: **Breaking changes**, **API gaps
filled**, and **Bug fixes** cover `core` (the contract consumers depend on);
**Optional** covers new or updated plugins, frontends, and apps — more likely to
churn and less likely to affect a consumer who doesn't use them.

## 0.7.0

### Breaking changes

- **`EnvFileVault` leaves `host-node`** for `apps/cli`, the only user of `.env`. `host-node` holds no vault:
  where secrets come from is the application's choice, and core's `VaultImpl` holds them in memory.
  `parseEnvFile` and `readEnvFile` go with it.
- **`host-node`'s `nodePluginMembers(machine, baseDir)` is replaced by `createHost({ projectDir, … })`**, which
  returns what `assembleMachine` takes as `host` directly, and `nodeTypeScriptStripper` is renamed
  `typeScriptStripper`. `createHost` also takes `dataDir`, `workdir`, `isSubAgent`, a `resolver` to put
  over its own, and `acquire`, where a host that fetches or installs plugins puts that step.

- **The `browser` plugin is its storage backend alone.** `WebCryptoVault` is gone: its encryption helpers
  were never called, so it was core's `VaultImpl` under another name. `LocalStorageVault` moves into the
  web bundle, which is its only user, over `VaultImpl`. The `plugin` and `provider` tools move to core as
  `createPluginTool(extras)` and `createProviderTool(admin)` (were `createBrowserPluginTool` and
  `createBrowserProviderTool`); the browser ToolTypeIndex moves to `host-web`.
- **`discover_local` asks the host.** Core's `plugin` tool no longer reads the web bundle's baked list off a
  global: `ExtraPlugins` gains an optional `discover()`, which the web bundle supplies, and without which the
  action says the host has nothing to offer. Where plugins can be found is the host's to know.
- **The CLI's own `plugin` and `provider` tools are gone: it runs core's, over `matbot.yaml`.** One tool of
  each, whose only writer is the host's storage (the CLI's `matbot.yaml`, the web bundle's own). The CLI's
  `discover_local` is its `ExtraPlugins.discover`, over its own layout (`plugins/`, `.plugins/`): discovery
  stays the application's, not a `host-*` function. A provider `add` naming a module that is not loaded still
  loads it, without adding it to `plugins:`.
- **`plugin refresh` is its own action.** `reload` runs a plugin again from the copy here; `refresh` fetches
  it again first, and asks before loading changed upstream code or installing a dependency the new copy
  declares. `reload` no longer refreshes by default.
- **`ExtraPlugins` describes the host's whole install**, for core's `plugin` tool: optional `install`
  (a plan made before the approval, whose packages the approval lists, applied after it, and undone if the
  plugin can never load), `uninstall` on remove, `refetch` for `refresh`, `codeChanged` for reload's
  question, `explain` for a load failure, `listDetails`, and a `description` added to the tool's.
- **`ProviderAdmin` is where profiles are kept, and core's `provider` tool decides the rest.** It takes
  `providers` (the live set) and stores what it is given: `add(cfg)` and `update(next)` take the finished
  profile, its credential a `${NAME}` reference the tool has stored in the vault, and `list` and `get` are
  gone. Optional `adapter` (an adapter by any spelling the host knows), `probe` (an endpoint's
  reachability), `unstorable`, `updateNote` and `description`. `ProviderDraft` leaves core for the web bundle's
  setup wizard. Every host now asks before a profile is added, updated, removed or aliased, and takes
  `credentialEnvVar` and `credentialKey` on `add`.

### API gaps filled

- **`host-web`, a new package**: the browser's counterpart of `host-node`, with the same names.
  `installCarriers(principal?)`; `createHost({ known?, cdn?, sucrase?, onSources? })`, whose `loadPlugin`
  takes a plugin the page has, a URL, or an npm package name fetched from jsDelivr as TypeScript and
  stripped in the page; and **`dist/matbot-host-web.js`**, core, plugin-api and host-web as one script a page
  loads before its own modules, which then import matbot by package name. The web bundle is built on it.
- **`host-node` reloads a plugin whole.** `@matatbread/matbot-host-node/register` now also carries a reloaded
  plugin's freshness stamp to the modules it imports, so an embedder that unloads and loads a plugin again
  runs its changed code throughout. Before, only the entry module re-evaluated, silently; only the CLI had
  the hook. It is also at `/freshness-hooks`, for a host composing hooks of its own.
- **`loadPlugins(…, bustCache: 'reimported')`** stamps only an entry this process has imported before (a
  load after an unload, which is a reload), and imports any other as it is. `createHost`'s `loadPlugin`
  uses it: a first load shares its module with whatever imported it already, and a cached remote plugin is
  not re-evaluated, while a reload still runs changed code.
- **`installCarriers(principal?)` in `host-node`** installs the AsyncLocalStorage principal and usage
  carriers and, given one, the process's own principal.
- **Plugin fetching moves into `host-node`** (`@matatbread/matbot-host-node/fetch`), from the CLI:
  `createAcquirer({ projectDir, cacheDir, appDir? })` acquires a path, an installed package or a plugin
  fetched over http, for `createHost`'s `acquire`, and the remote cache, provisioning and module hooks come
  with it; host-node's `register` now includes the fetch hooks. The cache can be any directory: it is known
  by being used, no longer by being called `.plugins`. The CLI keeps its `.plugins/` and edits
  `matbot.yaml`; it is otherwise built on the same functions.
- **`unloadPluginBySpecifier(specifier, machine)` in `core`**: a host's `unloadPlugin`, by the specifier a
  plugin was loaded with or by its name.

### Bug fixes

- **A plugin load the user asked for, in a browser, reports why it failed.** `loadPlugins(…, 'throw')` skipped a
  browser import that rejected, as it does in a startup batch, so `plugin add` reported only "No plugin loaded
  for specifier". It now throws with the reason, as on Node.
- **The web bundle loads a bundled plugin the user added by name.** One added by its package name was
  persisted under that name, which `host-web` did not know, so it failed at the next start as declaring no
  `matbotRuntime`.
- **`npm i @matatbread/matbot-cli` installs 0.7.0.** A package with no change of its own was left at its 0.6
  version, and the copy on npm carries a `^0.6.0` peer range, which on 0.x refuses core 0.7.0, so npm could
  not resolve the CLI's tree. The release script now counts a published range that refuses the release as a
  change, so every such package is released at 0.7.0. It also refuses to publish until an empty directory
  can run `npm i @matatbread/matbot-cli` and the CLI can add a plugin, against the registry as the release
  would leave it (`apps/cli/test/standalone-install.test.ts`, which the normal test run also runs, against
  local packs).

### Optional

- **cli: `matbot install <package>` is retired.** It wrote `plugins:` in `matbot.yaml` beside `plugin add`, and
  `plugin add` is now the only writer of that list. Ask matbot for the plugin instead: `plugin add` installs it,
  records it, and loads it without a restart. `matbot install` now stops with that advice, rather than sending
  "install" to the model as a prompt.
- **`host-node`'s resolver reads a package's `exports` as Node does**, with the matcher its fetching already
  used: conditions in the package's own order, arrays, and `null` excluding an entry. No first-party
  package resolves differently.
- **`function-runner-node`: a body outgrowing its memory bound no longer takes the process with it.** The
  worker's young generation is now bounded too (a quarter of `memoryMb`, 4–32MB). Left to V8, a body
  allocating fast could outrun the worker's out-of-memory stop, and V8 aborted the whole process instead
  of the call failing with `FUNCTION_MEMORY`: 7 in 120 runs at 64MB, none in 480 with it set.

---

Earlier releases: [v0.6 CHANGELOG](docs/CHANGELOG-v0.6.md), [v0.5 CHANGELOG](docs/CHANGELOG-v0.5.md), [v0.4 CHANGELOG](docs/CHANGELOG-v0.4.md).
