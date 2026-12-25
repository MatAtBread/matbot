# Changelog

All notable functional changes are documented here. Purely stylistic or
non-functional changes (CSS, refactoring, code tidying, docs-only merges) are
omitted.

Within each section, changes are grouped: **Breaking changes**, **API gaps
filled**, and **Bug fixes** cover `core` (the contract consumers depend on);
**Optional** covers new or updated plugins, frontends, and apps — more likely to
churn and less likely to affect a consumer who doesn't use them.

## 1.0.1

### Bug fixes

- **`plugin list` and the startup warning report a second copy of `core` or `plugin-api` only if something
  imported it.** One that merely sat in a plugin's `node_modules` (`core` as a devDependency) was reported as in
  play. A host that does not register host-node's module hooks still reports what would be resolved, but no longer
  asks about `core` from a plugin's directory.
- **host-node's module hooks log, at debug level, each copy of `plugin-api` they pass over for the host's.**
- **`registeredBy('StorageBackend')` no longer names a plugin for the backend it opened at startup once it has been
  unloaded**, while the swap away from that backend waits for the turn to end.
- **matbot warns when a plugin is run outside [the lifecycle contract](docs/DEVELOPING.md#the-lifecycle-contract)**:
  when `setup()` runs on a module whose last `teardown()` failed, and when two loaded packages export the same
  `plugin` object. Both still load.

### Optional

- **cli**: `plugin add <npm name>` compares the version installed with the one it checked (#143). An older one
  that is no plugin for this host is refused naming both versions and the likely cause, the package manager's
  minimum release age, instead of as "not a matbot plugin"; one that is a plugin loads, and the difference is said.
- **cli**: an install that is rolled back leaves the project's lockfile as it was (pnpm 11.20's `remove` drops
  its `catalogs:` block).
- **cli**: the advice for a local plugin with missing dependencies no longer installs its devDependencies.
- **background-jobs**, **background-jobs-node**: each refuses to load while the other is loaded, saying why, where the
  second took over the first's tools and running state.
- **browser**, **storage-filesystem**, **storage-google-drive**, **storage-sqlite**: reloaded during a turn in a host that
  reuses the module (a plugin the web bundle carries), storage stays with the plugin, where it fell back to the
  host's own when the turn ended (#144).
- **storage-profiles**: set up again on the same module instance after a boot that opened it, it installs its
  backend instead of taking itself for already open.
- **frontend-telegram**, **frontend-web**, **media-query**, **tool-store**, **ts-validation**, **workspace**: `teardown()` resets module
  state it left. For telegram this closes a door left open to new users.

## 1.0.0

1.0.0 follows 0.6.2: 0.7.0 was never published, and its changes are listed here. Before moving an installation
to 1.0.0, run it once on 0.6.2; the steps are in [docs/UPGRADING.md](docs/UPGRADING.md).

### Breaking changes

- **`PLUGIN_API_VERSION` is `'1.0'`** (was `'0.5'`). A plugin declaring a `0.x` `apiVersion` is refused at
  load, naming both versions. A plugin declaring `apiVersion: PLUGIN_API_VERSION` reads the host's own copy
  and is unaffected; only one written as a literal must change.
- **A plugin declares itself in its `package.json` `keywords`**: `matbot-plugin-node`, `matbot-plugin-browser` or
  both, for where it runs, by which a registry's search finds it too. `matbotRuntime` is no
  longer read: a package with only that is refused as no plugin, naming the keywords. `plugin list`,
  `discover_local` and `MatbotPlugin` still report the runtimes as `matbotRuntime`. `runtimesOf(pkg)` in
  `plugin-api` reads them; `host-node` no longer exports `normalizeRuntimes`.
- **No plugin depends on `core`.** What a plugin needs of the machine is on what `setup()` is handed:
  `plugins()` (every plugin loaded now), `createPluginTool(extras)` and `createProviderTool(admin)` (core's
  `plugin` and `provider` tools, for a plugin offering its own over them) and `onContextQuiesce(flush)`.
  Their types (`ExtraPlugins`, `PluginInstall`, `PluginInstallPlan`, `PluginRefetch`, `ProviderAdmin`,
  `ProviderFactory`, `ResolvedAdapter`) and the built-in tools' contracts are `plugin-api`'s.
  `onContextQuiesce` leaves `plugin-api`'s root: call the member, `machine.onContextQuiesce(flush)`.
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
  `unloadPluginBySpecifier`, `createPluginTool`, `createProviderTool`, `ProviderRegistryImpl`, `VaultImpl`,
  `systemPrincipal`, the usage carrier, `usageByProvider`, `makePluginSettings` and `wireDescription`. It no
  longer re-exports `plugin-api`'s names: import each from `plugin-api`.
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
  longer migrated or warned about: it is not an answer.** 0.6.2 migrates the stored ones and warns about any
  in `default_settings:`.
- **`host-node` is what an embedder stands a Node machine up with, and its root exports only that**:
  `createHost`, `installCarriers`, `loadPluginsWithDescriptions`, `readPluginMeta`, `normalizeRuntimes` and
  the duplicate-singleton check.
  - `nodePluginMembers(machine, baseDir)` is replaced by `createHost({ projectDir, … })`, which returns what
    `assembleMachine` takes as `host` directly. It also takes `dataDir`, `workdir`, `isSubAgent`, a
    `resolver` to put over its own, and `acquire`, where a host that fetches or installs plugins puts that
    step.
  - `installCarriers(principal?)` installs the AsyncLocalStorage principal and usage carriers and, given
    one, the process's own principal. `createAlsPrincipalCarrier`, `createAlsUsageCarrier`,
    `nodePluginResolver`, `nodeTypeScriptStripper` and `backfillPluginDescription` leave the root.
  - `EnvFileVault` leaves `host-node` for `apps/cli`, the only user of `.env`, and `parseEnvFile` and
    `readEnvFile` go with it. `host-node` holds no vault: where secrets come from is the application's
    choice, and core's `VaultImpl` holds them in memory.
  - `host-node` reads no environment variable.
- **The `browser` plugin is its storage backend alone.** `WebCryptoVault` is gone: its encryption helpers
  were never called, so it was core's `VaultImpl` under another name. `LocalStorageVault` moves into the
  web bundle, which is its only user, over `VaultImpl`. The `plugin` and `provider` tools move to core as
  `createPluginTool(extras)` and `createProviderTool(admin)` (were `createBrowserPluginTool` and
  `createBrowserProviderTool`). The browser `ToolTypeIndex` is the new `tool-types-browser` plugin.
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
- **`StoreQueryError` is a branded error, not a class**, like `plugin-api`'s others: test with
  `isStoreQueryError(e)`, raise with `storeQueryError(message, pointer, code)`. With two copies of
  `plugin-api` loaded, `instanceof` missed it and a malformed query was reported as a general failure.
- **control-ui: a `Link`'s `where`, and the `where` of `view` and `run`, is a `Cond`** (a store-query
  `Filter`), not a map of paths to strings. Values compare type-strictly, so `"5"` no longer matches `5`.

### API gaps filled

- **`PipelineEvent` has `accounting`**, a session-level event beside `idle`: the turns whose spend has just been
  written, each with all the `activity` its user message now carries. It comes after their terminals.
- **`host-web`, a new package**: the browser's counterpart of `host-node`, with the same names.
  `installCarriers(principal?)`; `createHost({ known?, cdn?, sucrase? })`, whose `loadPlugin` takes a plugin
  the page has, a URL, or an npm package name fetched from jsDelivr as TypeScript and stripped in the page,
  and stamps it with the tool contracts its source declares; and **`dist/matbot-host-web.js`**, core,
  plugin-api and host-web as one script a page loads before its own modules, which then import matbot by
  package name. The web bundle is built on it.
- **`MatbotPlugin.toolContracts`**, host-stamped like `resolvedUrl`: the tool contracts a plugin's source
  declares, for a host with no compiler. `loadPlugins` takes it on a request.
- **`host-node` reloads a plugin whole.** `@matatbread/matbot-host-node/register` now also carries a reloaded
  plugin's freshness stamp to the modules it imports, so an embedder that unloads and loads a plugin again
  runs its changed code throughout. Before, only the entry module re-evaluated, silently; only the CLI had
  the hook. It is also at `/freshness-hooks`, for a host composing hooks of its own.
- **`loadPlugins(…, bustCache: 'reimported')`** stamps only an entry this process has imported before (a
  load after an unload, which is a reload), and imports any other as it is. `createHost`'s `loadPlugin`
  uses it: a first load shares its module with whatever imported it already, and a cached remote plugin is
  not re-evaluated, while a reload still runs changed code.
- **Plugin fetching moves into `host-node`** (`@matatbread/matbot-host-node/fetch`), from the CLI:
  `createAcquirer({ projectDir, cacheDir, appDir?, fetchTimeoutMs?, prefetchBudgetMs? })` acquires a path, an
  installed package or a plugin fetched over http, for `createHost`'s `acquire`, and the remote cache,
  provisioning, module hooks and plugin fingerprints come with it; host-node's `register` now includes the
  fetch hooks. The cache can be any directory: it is known by being used, no longer by being called
  `.plugins`. The CLI keeps its `.plugins/`, edits `matbot.yaml`, and still reads the two timeouts from
  `MATBOT_FETCH_TIMEOUT_MS` and `MATBOT_PREFETCH_BUDGET_MS`; it is otherwise built on the same functions.
- **`host-node` has what the CLI kept of plugin identity**: `findDuplicateSingletons`,
  `describeDuplicateSingleton` and `normalizeRuntimes` on its root.
- **`host-node` gives a plugin the host's `plugin-api`.** A plugin installed with a copy of its own (npm, into a
  project under a global CLI) now has its imports answered with the copy the host runs, if the major version
  is the same; another major is refused by version, as before. The start-up warning about two copies is gone
  for those, except where the plugin's is a newer minor. In `/register`, and at `/singleton-hooks` for a host
  composing hooks of its own.
- **`unloadPluginBySpecifier(specifier, machine)` in `core`**: a host's `unloadPlugin`, by the specifier a
  plugin was loaded with or by its name.
- **`queryFileNamespace(files, namespace, query)`** in `plugin-api`: a model's query over one namespace of the
  file store, as `workspace_action` and `media_action` answer it, with `FILTER_GRAMMAR` and
  `SCOPED_QUERY_PAGING`, the text a description states the grammar with.
- **`plugin discover_remote` lists the plugins the npm registry has** (#141), as `discover_local` does those the
  host has: those that run here, with each one's version, description, publisher and runtimes. It leaves out a plugin that is loaded, failed, configured or offered by `discover_local`, and keeps what
  a search found for five minutes; `wait: false` answers at once with what is known, and the end of the search is
  an `ItemChange` in the namespace `plugin-registry`. It asks the registry `add` installs from, on any runtime:
  the CLI's is the one npm is configured for in the project, the web bundle's npmjs. `ExtraPlugins` gains an
  optional `registry()`, without which the action says there is none to search. A registry that needs a login is
  not supported. verdaccio cannot search by keyword: for it, a plugin's description
  ends with the keywords too, which matbot leaves out where it shows one.
- **`resolvePage(query)`** in `/storage-base`: the page a query or its cursor asks for, validated, for a
  backend answering `query` itself.

### Bug fixes

- **A second copy of `plugin-api` or `core` under one of the application's own dependencies is found again**:
  `findDuplicateSingletons` takes `appDir`. It had looked for the CLI's `package.json` beside `host-node`'s
  since moving there.
- **A nested call's marker keeps its provenance when the plugin has its own copy of `plugin-api`.**
- **A trigger's params match whatever order their keys are in.** They were compared as JSON text, so a
  stored trigger whose keys came back in another order was a different one, and importing a seed again
  added it a second time.
- **The warning about a permission answer in the format before subjects had parts says to run 0.6.2**, which converts
  it. It said the gate's plugin would, and none does since 1.0.0.
- **The model is shown what `gate_action`'s `deny`, `allow` and `clear` take.** Its description named a type,
  `PerGate<…>`, that nothing there defined. `tool-types` now writes out the shape such a union shares; a call is still
  checked against each gate's own parts.
- **A plugin load the user asked for, in a browser, reports why it failed.** `loadPlugins(…, 'throw')` skipped a
  browser import that rejected, as it does in a startup batch, so `plugin add` reported only "No plugin loaded
  for specifier". It now throws with the reason, as on Node.
- **A plugin refused or failing as it starts says why, and is listed as failed.** When its API major was
  another's, or its `setup()` threw, `plugin add` and `reload` reported only "No plugin loaded for specifier", and
  the plugin, still configured, was in neither `loaded` nor `failed` of `plugin list`, so in no group of the Plugins
  panel. `loadPlugins(…, 'throw')` now throws that error, `plugin add`, `reload` and `refresh` record any failure
  of a plugin that stays configured, and the web bundle records one that fails as it restores what the user
  added. A change to the failed list is an `ItemChange` in the namespace `plugins`.
- **The web bundle loads a bundled plugin the user added by name.** One added by its package name was
  persisted under that name, which `host-web` did not know, so it failed at the next start as declaring no
  `matbotRuntime`.
- **`npm i @matatbread/matbot-cli` installs the release.** A package with no change of its own was left at its
  earlier version, and the copy on npm carried a peer range that refuses the new core, so npm could not
  resolve the CLI's tree. The release script now counts a published range that refuses the release as a
  change, so every such package is released at the release version. It also refuses to publish until an
  empty directory can run `npm i @matatbread/matbot-cli` and the CLI can add a plugin, against the registry
  as the release would leave it (`apps/cli/test/standalone-install.test.ts`, which the normal test run also
  runs, against local packs), and until the typecheck, the tests, `check:placement` and `check:reference`
  pass.

### Optional

- **tool-types-browser** — new: the browser's `ToolTypeIndex`, from the contracts stamped on each plugin. The
  web bundle loads it, and bakes each built-in plugin's contracts into its entry.
- **edit-session: compaction hides, it no longer deletes.** `session_edit compact` and `compact_sessions` move
  thinking, tool calls and tool results into `compacted` markers in the same session, which no model is sent
  and a later `summarise` re-reads. The model's context shrinks as before; the stored session does not. A
  session compacted by an earlier version stays as it is. A cutoff between a tool call and its result now
  moves back to the call: it left the result alone in the session, which a provider can refuse.
- **frontend-web** draws what a compaction hid as a collapsed block, filled in when first opened.
- **workspace, media-query, tool-store** — one statement of the query grammar in their descriptions, which
  gives workspace and media `arrayContains`.
- **provider-openai-compat, provider-google, provider-webllm, provider-chatjimmy** — a turn's injected context
  (an `ephemeral` trigger's output, a `retract` trigger's correction, an interrupt's note) reaches the model
  after a tool call too. They sent only the results of a tool message, which is what the context is folded
  onto, so it was lost from every request after the turn's first tool round.
- **storage-filesystem: listing sessions no longer re-parses most of a large store.** Parsed documents were kept
  up to 64 MB, and a listing reads every document in turn, so a store larger than that evicted what the next
  listing needed. They are now held weakly, with no limit: the garbage collector reclaims them.
- **sessions: opening a session already read to its end no longer reads it twice more** to find that there is no
  read mark to write.
- **frontend-web: a turn no longer downloads the conversation again.** The page fetched the whole session after
  every write of it, about five times a turn, and `done` carried it once more. A turn's spend is now pushed when it
  is written, and `done` and `aborted` on `GET /events/sessions/:id` and `POST /ephemeral` carry
  `turn: { title?, messages }`, the turn's own messages, in place of `session`. **A client that read `session` from
  them must change**: see [docs/SSE-CLIENTS.md](docs/SSE-CLIENTS.md).
- **frontend-web: Cut, Fork, Split, Compact, Summarise and editing a message act on the message they are used on.**
  The page addressed it by a position it had kept, which moved when a parallel reply was placed ahead of an
  answered turn, so the action landed on another message. It now names the message by id.
- **sessions: `session_action messages`** returns only the messages named by `messageIds`, or those of one turn
  (`traceId`), each with its current `index`.
- **frontend-web: a change to one conversation re-reads that conversation, not the whole list.** Each turn listed
  every session twice, which reads them all from the store. The page now asks for the session that changed
  (`session_action list` takes `sessionIds`) and replaces its row. It still reads the whole list when it opens, when
  tools, storage or profile change, and on reconnecting after its event stream drops, which it did not do before.
- **frontend-web: opening a long conversation no longer freezes the page while every message is drawn.** The
  messages in view are drawn at once, and the rest a few milliseconds at a time after. Drawing any message, live
  ones included, costs about half what it did.
- **frontend-web: `bind_address` and `allowed_hosts`**, set under `default_settings:`. The first is the address to
  listen on; without it the server still listens on every network interface, and now warns at start that anyone who
  can reach the machine can use it. The second is a comma-separated list of the hosts it answers to, against DNS
  rebinding; without it any is accepted, again with a warning at start. The blocks to use, alone or
  behind a reverse proxy, are in [its README](plugins/frontend/web/README.md#restricting-who-can-reach-it).
- **frontend-web: the + button opened in a new tab starts a new conversation**; it opened the latest one.
- **frontend-web: a long reply is drawn faster while it streams**, in a browser with its own HTML sanitiser (Chrome,
  Edge and Firefox): the whole reply is sanitised again on each frame, which that does about ten times quicker.
  Markdown goes to it; a message with raw HTML in it, and every message in other browsers, goes to DOMPurify as
  before. `pnpm --filter @matatbread/matbot-frontend-web check:sanitise` compares the two in a real browser.
- **frontend-web: a conversation slow to load is no longer drawn over one opened after it.** The page then showed
  the first one's messages and followed its events, while a message typed there went to the second.
- **sessions: `session_action mark_read`** records that a session has been shown without returning it. `frontend-web`
  uses it after each turn and on returning to the tab, where it fetched the whole session to do so.
- **frontend-web: a reply that lands after its new session has been left shows as unread.** The page creates a
  session as read (`POST /sessions` takes `read: true`); it was untracked until first marked, and so read as read.
- **frontend-web: a parallel or detached turn's pane can be resized**, by dragging its bottom-right corner.
- **storage-filesystem: on Windows, a write no longer fails because the document is being read.** Windows refuses
  to replace a file that is open, so a write that overlapped a read of the same document failed with `EPERM` and
  was lost: a session's messages, or its usage. There, replacing a document now waits for reads of it in progress,
  and up to two seconds for a file something else has open. Elsewhere reads are as they were.
- **control-ui** — the Plugins panel lists the plugins in the npm registry, each with Add, after those the host
  has. A plugin is in one group only: Loaded, Failed, Available, then In the registry, which is filled in when
  the search ends.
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
- **cli: `matbot install <package>` is retired.** It wrote `plugins:` in `matbot.yaml` beside `plugin add`, and
  `plugin add` is now the only writer of that list. Ask matbot for the plugin instead: `plugin add` installs it,
  records it, and loads it without a restart. `matbot install` now stops with that advice, rather than sending
  "install" to the model as a prompt.
- **cli: `plugin add` works in a directory with no `package.json`**, as `npx @matatbread/matbot-cli` leaves one.
  It creates a minimal `package.json` once the install is approved, and removes it if the install fails. It
  used to refuse, asking for `npm init -y`.
- **`host-node`'s resolver reads a package's `exports` as Node does**, with the matcher its fetching already
  used: conditions in the package's own order, arrays, and `null` excluding an entry. No first-party
  package resolves differently.
- **`function-runner-node`: a body outgrowing its memory bound no longer takes the process with it.** The
  worker's young generation is now bounded too (a quarter of `memoryMb`, 4–32MB). Left to V8, a body
  allocating fast could outrun the worker's out-of-memory stop, and V8 aborted the whole process instead
  of the call failing with `FUNCTION_MEMORY`: 7 in 120 runs at 64MB, none in 480 with it set.

---

Earlier releases: [v0.6 CHANGELOG](docs/CHANGELOG-v0.6.md), [v0.5 CHANGELOG](docs/CHANGELOG-v0.5.md), [v0.4 CHANGELOG](docs/CHANGELOG-v0.4.md).
