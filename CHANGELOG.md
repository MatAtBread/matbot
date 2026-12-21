# Changelog

All notable functional changes are documented here. Purely stylistic or
non-functional changes (CSS, refactoring, code tidying, docs-only merges) are
omitted.

Within each section, changes are grouped: **Breaking changes**, **API gaps
filled**, and **Bug fixes** cover `core` (the contract consumers depend on);
**Optional** covers new or updated plugins, frontends, and apps — more likely to
churn and less likely to affect a consumer who doesn't use them.

## Unreleased

### Breaking changes

- **No plugin depends on `core`.** What a plugin needs of the machine is on what `setup()` is handed:
  `plugins()` (every plugin loaded now), `createPluginTool(extras)` and `createProviderTool(admin)` (core's
  `plugin` and `provider` tools, for a plugin offering its own over them) and `onContextQuiesce(flush)`.
  Their types (`ExtraPlugins`, `PluginInstall`, `PluginInstallPlan`, `PluginRefetch`, `ProviderAdmin`,
  `ProviderFactory`, `ResolvedAdapter`) and the built-in tools' contracts are `plugin-api`'s.
- **`@matatbread/matbot-plugin-api/host` is gone.** What holds machine state or assembles a machine (the swap
  proxies, the mount table, `unifyServices`, the usage carrier, the quiescent edge, `HookRegistry`) is core's
  own; the stateless pieces are on `plugin-api`'s root (`installPrincipalCarrier`, `enterPrincipal`,
  `createConstantPrincipalCarrier`, `createNotifier`, `scopedNotifier`, `broadcast`, `scopeIterator`,
  `callFrame`, `callFramesOf`, `withCallFrames`, `askPermissionGate`).
- **`providers-base` and `storage-base` are `plugin-api`'s subpaths**, `@matatbread/matbot-plugin-api/providers-base`
  and `/storage-base` (were core's). `MemoryStore`, `MemoryStorageBackend` and `MemoryFileStore` are in
  `/storage-base`. `createSession`, `appendMessage`, ephemeral turns, `humanBytes` and `withFailureNote` are
  on `plugin-api`'s root.
- **`core`'s root exports what a host stands a machine up with**, and nothing else: `assembleMachine` and
  its option types, `preScanStorage`, `loadPlugins`, the registry lookups, `teardownPlugins`,
  `createPluginTool`, `createProviderTool`, `ProviderRegistryImpl`, `VaultImpl`, `systemPrincipal`, the usage
  carrier, `usageByProvider`, `makePluginSettings` and `wireDescription`. It no longer re-exports
  `plugin-api`'s names: import each from `plugin-api`.
- **`MatbotRuntime` loses `get`, `files` and `complete`.** Read a service as a member (`services.<Key>`) and
  the file store as `services.FileStore`. `singleTurn` takes `messages` in place of `prompt` for what
  `complete` did, and `CompletionRequest` is gone.
- **`FileFilter` is gone: `FileStore.list()` takes no filter.** It enumerates; `query` filters, as for any
  store.
- **Stored answers in a 0.6.x format are no longer converted.** The gate-subject converters (core's, http's,
  mcp's, mcp-http's, function-runner-node's, gate-fs-node's, telegram's), function-tools' grant migration and
  background-jobs' warning about legacy schedules are removed. A store last written by 0.6.x is upgraded by
  running 0.6.2 on it once.
- **A permission answer in the format before scopes (a list or `true` straight under the gate id) is no
  longer migrated or warned about: it is not an answer.** Before moving to 1.0.0, run the installation once
  on 0.6.2 or later, which migrates the stored ones and warns about any in `default_settings:`. The steps are in
  [docs/UPGRADING.md](docs/UPGRADING.md).
- **`host-node`'s root exports what an embedder uses**: `createHost`, `installCarriers`,
  `loadPluginsWithDescriptions`, `readPluginMeta`, `normalizeRuntimes` and the duplicate-singleton check.
  `createAlsPrincipalCarrier`, `createAlsUsageCarrier`, `nodePluginResolver`, `loadRequest`,
  `resolveInstalledPlugin`, `typeScriptStripper` and `backfillPluginDescription` go: `installCarriers` installs
  the carriers, and `createHost` does the rest.
- **`host-node` reads no environment variable.** `createAcquirer` takes `fetchTimeoutMs` and
  `prefetchBudgetMs`; the CLI still reads them from `MATBOT_FETCH_TIMEOUT_MS` and `MATBOT_PREFETCH_BUDGET_MS`.
- **The browser `ToolTypeIndex` is a plugin**, `@matatbread/matbot-tool-types-browser`, and leaves `host-web`
  (`createBrowserToolTypeIndex`, `extractToolContracts` and `collectContractAliases` go). `createHost`'s
  `onSources` goes too: host-web reads a fetched plugin's tool contracts itself and stamps them on it.
- **control-ui: a `Link`'s `where`, and the `where` of `view` and `run`, is a `Cond`** (a store-query
  `Filter`), not a map of paths to strings. Values compare type-strictly, so `"5"` no longer matches `5`.

### API gaps filled

- **`MatbotPlugin.toolContracts`**, host-stamped like `resolvedUrl`: the tool contracts a plugin's source
  declares, for a host with no compiler. `loadPlugins` takes it on a request.
- **`queryFileNamespace(files, namespace, query)`** in `plugin-api`: a model's query over one namespace of the
  file store, as `workspace_action` and `media_action` answer it, with `FILTER_GRAMMAR` and
  `SCOPED_QUERY_PAGING`, the text a description states the grammar with.
- **`resolvePage(query)`** in `/storage-base`: the page a query or its cursor asks for, validated, for a
  backend answering `query` itself.
- **`host-node` has what the CLI kept of plugin identity**: `findDuplicateSingletons`,
  `describeDuplicateSingleton` and `normalizeRuntimes` on its root, and the plugin fingerprints on `./fetch`.

### Bug fixes

- **A trigger's params match whatever order their keys are in.** They were compared as JSON text, so a
  stored trigger whose keys came back in another order was a different one, and importing a seed again
  added it a second time.

### Optional

- **tool-types-browser** — new: the browser's `ToolTypeIndex`, from the contracts stamped on each plugin. The
  web bundle loads it, and bakes each built-in plugin's contracts into its entry.
- **workspace, media-query, tool-store** — one statement of the query grammar in their descriptions, which
  gives workspace and media `arrayContains`.
- **control-ui** — `view` and `run` refuse a `where` that is not a condition, naming where in it; a row with
  no value for a placeholder its link's `where` uses has no link.
- **more-panels is gone: function-tools describes the Functions panel, and tool-store a panel per store.**
  An installation listing `@matatbread/matbot-more-panels` removes it from its plugins; the panels come with
  the plugins whose tools they show.
- **panel-example** — new example: a control-ui panel over another plugin's tool (sessions' `session_action`).
- **Every plugin declares `matbotDisposition`** — `standard`, `optional` or `example`. The loader ignores it;
  the README's plugin table is generated from it, and each plugin's description is that table's text.
- **provider-store-test** is a test fixture (`apps/cli/test/fixtures/provider-store.ts`), run by a test, and
  no longer a package.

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
