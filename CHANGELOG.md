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

### Optional

- **`function-runner-node`: a body outgrowing its memory bound no longer takes the process with it.** The
  worker's young generation is now bounded too (a quarter of `memoryMb`, 4–32MB). Left to V8, a body
  allocating fast could outrun the worker's out-of-memory stop, and V8 aborted the whole process instead
  of the call failing with `FUNCTION_MEMORY`: 7 in 120 runs at 64MB, none in 480 with it set.

## 0.6.2

### Breaking changes

- **A gate's subject is named parts, not a string, and every gate is declared** (#138). `PermissionRequest`'s
  `subject` is an object of string parts — `{ function: 'probe', origin: 'https://api.x' }` — typed per gate
  by the new `PermissionGates` registry, which each gate's owner augments (`'tool_function.connect':
  { function: string; origin: string }`). A string subject was built by one routine per gate
  (`probe@<digest> https://api.x`, `<plugin> *`) that no caller could reliably reproduce, and a mistyped one
  matched nothing, silently. A standing answer leaves a part out for "any value of it", so `*` is gone, and
  `{}` is every subject of the gate (`true` is still read as `[{}]`).
  - `ctx.gate` takes the **full** gate id, `<tool>.<gate>`, not a suffix: the host checks that `<tool>` is the
    asking tool or one registered by the same plugin. `PermissionRequest` is the union over the declared
    gates; a `PermissionGate` receives the looser `PermissionAct`, and `PermissionSnapshot` takes one.
  - `separators` is replaced by `hierarchy: { part, separators }`, naming the one part whose values nest.
  - `standing` is only what a prompt offers to remember, narrowest first; the default policy no longer ranks
    by its order. Where answers disagree it ranks by nearness on the hierarchy part, then by the number of
    parts named, then scope, then deny before allow.
  - `PermissionDecision.subject` is parts; `refusalMessage` renders them.
  - `gate_action`'s `subject` (for `clear`, `deny`, `allow`) is the gate's parts, typed per declared gate;
    `list` entries carry `subject` as parts (`{}` for every subject) and a prose `label`; `match` searches
    each part's value.
  - The default policy stores and reads answers as lists of parts. A configured or stored subject still a
    string matches nothing and is warned about once; each gate's owner rewrites its own stored ones at boot
    (below). A `default_settings:` entry in the old format must be rewritten by hand.

### API gaps filled

- **`PermissionGates`, `GateId`, `GateParts`, `PermissionRequestFor<G>`, `PermissionAct`**, and
  **`describeSubject(parts)`**, which renders a subject as prose for a log line or a refusal.
- **`PermissionGate.forget(parts, namespace?)`**, optional: forgets the standing allows naming those parts, in
  every scope, of every gate in `namespace` or, with none, of every gate; denials are kept, and `{}` forgets
  nothing. For an owner whose subject has changed underneath an answer.
- **The call stack, and a gate's `caller`.** `ToolContext.callStack` is this call and the calls it is made
  inside, outermost first; the runner, `invokeTool` and the HTTP door build it, and `InvokeToolOptions`
  forwards it. `bindGate` passes the enclosing frames as `PermissionContext.callers`. `CallFrame.session`
  marks a turn tool's frame, and `callerName(frame)` names it (`<name>#<session>` for a turn tool). Every gate
  has the reserved part `CALLER_PART` (`caller`), which the policy fills from the nearest caller and a call
  site cannot state: the default policy offers each subject for that caller alone first, names the chain of
  calls in the prompt, and lets an answer naming a caller cover the act only when that is the nearest one.
  `gate_action`'s subjects accept it. A function that reaches the network through the `http` tool can now be
  allowed that origin alone, not every caller.
- **`PermissionGate.migrate(gate, convert)`**, optional, and **`migrateGateSubjects(gate, settings,
  converters)`**: an owner rewrites its gates' stored string subjects as parts, once, recording each gate under
  its own `GATE_SUBJECTS_MIGRATED` setting. The default policy migrates core's gates (`tools.*`, `plugin.*`,
  `provider.*`, `gate_action.*`) itself.
- **`ToolContext.turn`**: the turn a call is made in. The runner sets it, `InvokeToolOptions` forwards it, and
  `invokeTool` binds the callee's gate with it.

### Bug fixes

- **A tool called through `invokeTool` (a function body's `tool.x()`) was never offered "for this turn"**, and
  read no turn answers: its gate was bound with no turn. It now runs in its caller's turn.

### Optional

- **`function-tools`: a function's grants name the function, not a version of its text.** The version digest
  is gone from every `tool_function.*` subject, so `gate_action allow` and `deny` can name a function by name.
  A redefinition the user does not permit to keep its grants (`tool_function.edit`, subject `{ name }`)
  forgets its allows through `PermissionGate.forget`, as removing it does; denials are kept. A session
  function's grants are filed under `<name>#<session>`. What a tool a function calls was allowed for it alone
  (answers naming it as `caller`) is forgotten with its own grants, and an edit of a text that calls tools now
  asks whether to keep them too. A body's tool calls carry the function's call stack. At boot, grants filed under a function's current
  version are rewritten under its name, older versions' dropped, and the `lineage:*` settings deleted.
  Subjects: `import` `{ function, module }`, `connect` `{ function, origin }`, `write-secret` /
  `replace-secret` `{ function, key }`.
- **`gate-fs-node`**: `fs-read` / `fs-write` / `fs-access` subjects are `{ function, path }`, `path` the
  hierarchy part; stored ones are migrated.
  A directory is named with its trailing separator, as itself and everything in it, so an answer for "anything
  in /x/" covers listing `/x` (it was asked again at every `readdir` of `/x`), and a denial of a subtree refuses
  listing it. The prompt no longer offers "the directory itself, not anything in it".
- **`http`**: `http.request` `{ origin }`, `http.secret` `{ origin, key }`; migrated.
- **`mcp-http` / `mcp`**: `mcp_action.add` / `remove` `{ server }`, `mcp_action.secret` `{ origin, key }`;
  migrated.
- **`function-runner-node`**, **`telegram`**, **`browser`**, the CLI's `plugin` and `provider` tools, and
  **`control-ui`**'s gate panel move to full gate ids and parts subjects.
- **`frontend-web`: a filter box over every sidebar list**: Conversations, Skills and each described panel.
  It filters what the page drew, calling nothing. Every word typed must appear; a word found in a row counts
  for the rows inside it, so `bash exec` finds the `exec` tool under the `bash` plugin. A panel row is
  searched by all its fields, including the tooltip's text and the code drawn only when it is open, and a row
  closed over a match is opened to show it. A section or group label that matches shows all its rows. Each
  view keeps its filter while the page is open, a link into a panel clears that panel's filter, and a verb
  given `$visible` gets only the rows the filter leaves.
- **`control-ui`: a grouping by each key of an object, `{ keys: '<path>', verbs? }` in a group's `by`**, for rows
  whose objects differ in shape. The view offers one grouping per key any listed row has there, by name,
  labelled with the key (or the title of a field at `<path>.<key>`); a row without the key is in the section
  without one. A section verb's ref names the key (`groups.0.by.2.key.origin.verbs.0`), so `run` finds the same
  sections and no frontend changes. The Permissions panel groups by each part its answers' subjects name
  (`function`, `origin`, `path`, `caller`…) after gate and effect, each section with Clear all.
- **Sharing wherever a row is a stored item** (#140). Sharing was offered only for the open conversation,
  from the chat header.
  - **`control-ui`**: an item may say which stored item its rows are, `store: { namespace, id? }`, and a plugin
    adds verbs for every such row with `FrontendControlUI.addStoreVerbs({ name, verbs })`, where `$store.namespace`
    and `$store.id` name the item. An input's choices may be listed by a tool, `{ call, rows, value, text? }`.
    A verb with an input that has no choices is no longer offered: before, it showed an empty list, and
    submitting it sent an empty answer.
  - **`storage-profiles`**: adds **Share** and **Copy to** to every such row, offering only the profiles that
    isolate the item's namespace, and registers a **Shared** panel: *Shared with me*, unshared from this
    profile's view, and *Shared by me*, unshared from the recipient's. The `share` tool gains `targets`
    (the profiles an item of a namespace can go to) and `shared` (both lists). `namespace` and `id` are no
    longer required by its schema, since neither of those actions names an item; each other action still
    refuses without them. `ProfileDirectory.sharedOut` is optional, so another profiles backend need not
    implement it.
  - **`workspace`**, **`media-query`**, **`triggers`** and **`more-panels`** (functions, packages and each
    tool-store store) declare `store` on their rows.
  - **`frontend-web`**: the chat header's share menu lists its profiles with `share targets`.

## 0.6.1

### Breaking changes

- **`register` takes a `RegistrableKey`: every `MatbotServices` key but a derived one** (`FileStore`, below).
  A call naming a key is unaffected; a generic forwarder typed `<K extends keyof MatbotServices>` narrows to
  `RegistrableKey`. A host that builds a `MatbotMachine` without `assembleMachine` adds `FileStore`.
- **`MediaStore` is removed: an attachment is a file in the `FileStore`, under the namespace `session-media`.**
  `services.MediaStore`, the `MediaStore` type and its `CoreMatbotImpls` entry are gone, and so is the
  `mediaStore` member of `SessionRunnerDeps` and `RunSessionOpts`: the runner writes and reads attachments
  through `files`, as tools do. `register('MediaStore', …)` no longer moves attachments anywhere; media on
  another medium is a storage backend's to route, by namespace. A file store written
  `ImplementationOf<'MediaStore'>` is renamed `ImplementationOf<'FileStore'>`, the same type. The two names
  could disagree: `GET /files/`, `url_for_resource` and control-ui's `file` verb read the `FileStore`, while
  core, `GET /media/` and media-query read the `MediaStore`, so a separate one would have left attachments
  unopenable from a panel or a link, and outside a partitioning backend's `FilePartition`. `no-store` now
  means a runner built with no `files`.

### API gaps filled

- **`services.FileStore`: the file area of the `StorageBackend` in force, under its interface's name.** The same
  object as `services.files`. A file store is now written `implements ImplementationOf<'FileStore'>`, as the
  in-repo backends are. `FileStore` is *derived* (`DerivedKeys`, kept at run time by `DERIVED_KEYS`
  in `/host`): it changes only with the backend, so `register('FileStore', …)` is refused. A backend swap or
  `mounted.invalidate('StorageBackend')` remounts it too, announcing `FileStore` on the bus beside
  `StorageBackend`, and `registeredBy('FileStore')` names the backend's holder.
- **`provider list` names each profile's aliases.** A profile's row carries `aliases`, the aliases that run on
  it, so a reader sees what removing it would break without pairing rows up. Every host gets it from
  `providerRows`.

- **`storageBackend.openAt({ location })`: a store of a backend's kind somewhere other than the one in use**
  (#131), for a backup or the far side of a copy. Present means the plugin can open such a store; absent means
  it has only its one instance, and a caller refuses rather than falling back to `open`, the boot hook. It
  registers nothing, runs no `setup()` and changes no state, and the caller closes what it returns.
  `location` is the backend's to define. The argument is an object so options can be added: `storageLocation`
  (plugin-api) checks it, refusing as `invalid` a missing or empty `location` and any key the backend does not
  name. `storageBackend.open` is now optional, so a plugin offering only `openAt` (google-drive) is passed over
  by the boot pre-scan.
- **Every question a turn asks leaves a `matbot-prompt` marker** (#135). The runner records the question
  and what came of it (`PromptRecord`: answered, cancelled, or `unattended` with what a gate's fallback
  decided). The marker is carried live as the question settles and is kept in the session, so the answer
  survives a reload, as the dialog does not. Only a pick is recorded, by its label: a `select` option
  (for `axes`, the label of each axis) or a `confirm`'s Yes or No. Anything typed, whether a `text` or
  `password` field, a free question or a select's "Other…", is recorded as answered, without the value.
  A question a sub-turn asks through its caller's channel is recorded once, in the caller's conversation.
- **`services.ephemeral({ transient: true })`: a run whose sessions are made for it** (#135). Its turns state
  `PermissionContext.transient` (through `SessionRunnerDeps.transient` and `RunSessionOpts.transient`), and the
  default policy offers no *for this session* lifetime there: the id never comes back, so the grant would be
  a one-time answer that left an entry behind. It is opt-in, because a sub-turn's run works under its
  caller's id, where a session answer is meant to hold. `runEphemeralTurn` takes a `traceId`, for a caller whose prompt
  carries it.
- **`gate_action allow`: a standing allow at a door, confirmed in a conversation.** `{ gate, subject, door }`
  (`door` defaults to `#http`) asks the user, every time, and stores the subject for that door alone. A
  dashboard calling a tool over `POST /tools/:name` was refused "nobody could be asked", while the conversation
  where the same act ran never asked, because an answer there already covered it, so no prompt anywhere could
  grant it to the door. It takes one subject and a `#` door only, never a session or everywhere, and refuses
  `gate_action`'s own gates.
- **`PermissionDecision.resolution`: what would change a decision, as the policy words it.** `refusalMessage`
  ends with it. The default policy gives one for a refusal at a door with nobody to ask: the `gate_action allow`
  call that would permit it there, with each subject the call site offers.

### Bug fixes

- **A provider dropping its connection mid-response says so, and is `unavailable`.** `parseSSE` reported
  it as fetch's bare `TypeError: terminated` (`network error` in a browser), unclassified, so a turn ended
  with an error that named neither the provider nor what happened. It is now "The provider dropped the
  connection before its response was complete (terminated: read ECONNRESET)", with the original as its
  `cause`. An abort still rejects with its reason, unchanged.
- **Every write through a store a plugin opened is announced as an `ItemChange`** (#134). The store a
  plugin's `createStore` returns is wrapped in `notifyingStore`, under its namespace and attributed to the
  plugin, so no plugin's store is silent: the Triggers panel and tool-store's per-store panels never
  refreshed, because neither store announced anything. A plugin that wrapped its own store in
  `notifyingStore` now announces each write twice, and should stop.
- **An attached file is announced**, as an `ItemChange` under `files` with `detail: { namespace:
  'session-media', name }`, as workspace announces its own files. The Attachments panel did not see a file
  attached in a turn. `ingestMedia` takes the `Notifier` to announce through.
- **A stand-in prompt handed on as a channel no longer answers a gate** (#133). A tool forwarding its `ctx`
  to `invokeTool` passes on its `prompt`. From an unattended turn (`defaultingPrompt`), a non-interactive
  `invokeTool` (`rejectingPrompt`) or frontend-web's `POST /tools/:name`, that prompt is a stand-in, and the
  callee's gate asked through it. Under the default policy the outcome was the site's fallback, but it was
  reported as a person's answer ("the user refused"), and the unattended log line never fired: the
  Permissions panel's **Clear** on a denial said the user had kept it. `bindGate` now reads a stand-in
  (`isStandInPrompt`, exported with `defaultingPrompt` and `rejectingPrompt` from core) as no channel, so
  the decision is the site's fallback and is reported as unattended. Two outcomes change: under the bare
  `askPermissionGate` (no `PermissionGate` registered), a `fallback: true` site was refused by the
  stand-in's "no" and is now allowed; and a gate reached through a nested call whose `prompt` was
  `rejectingPrompt` threw "cannot prompt" and now falls back. frontend-web's route uses the shared
  `defaultingPrompt` in place of its own copy.

### Optional

- **TypeScript 7.1: the repo and its compiler-using plugins move to the native compiler.** The catalog's
  `typescript` is `^7.1.2`, whose package has no in-process compiler API: it is a client of a native process,
  split into `typescript/sync`, `typescript/ast` and `typescript/fs`. TS@7 is about 7x times faster at typecheck the matbot repo and plugins, and similarly faster when generating types for the LLM.
  - **`tool-types`**: the tool dts build, the validator generator, the parameter schemas and the snippet and
    project checker run on that client, each starting a compiler and closing it when done. `generateValidator`
    and `buildToolValidator` take its `Checker` and `Type`s, and as `ts` the three modules in one object
    (`loadTypeScript()`), in place of the `typescript` namespace and a `TypeChecker`. A synthetic contract's
    parse is checked in one Program for all of them rather than one parse each.
  - **`function-runner-node`**: a body's `import(…)` sites are found by the native parser, its parse errors
    read from a one-file Program, a source file no longer carrying them.

- **The storage backends offer `openAt`** (#131).
  - **`storage-filesystem`**: `location` is a directory.
  - **`storage-sqlite`**: a directory holding `matbot.db`, or a database file named by its extension (`.db`,
    `.sqlite`, `.sqlite3`). `isDatabaseFile` is exported.
  - **`storage-profiles`**: a directory, showing the caller's own partition. Unlike `open`, it does not mark the
    module as boot-opened, which made a first `plugin add` of profiles after a copy had opened it skip
    installing itself.
  - **`matbot-browser`**: a store's name. `matbot` is the one the web bundle boots on; any other keeps its own
    IndexedDB databases (`matbot.<name>/<namespace>`) and OPFS directory (`matbot.<name>-files`).
    `BrowserStorageBackend` and `OPFSFileStore` take the name and directory in their constructors.
  - **`storage-google-drive`**: a root folder. It signs in with the cached token or the setup dialog (its
    folder fixed), never changes the folder the store in use lives in, and fails as `unavailable` outside a
    browser or when Drive cannot be reached, and as `denied` when the dialog is cancelled.

- **`control-ui` (new): panels as JSON descriptions, for any frontend.** The `FrontendControlUI` service holds
  descriptions of a panel beside the conversation: which tool call lists its rows (with the fields they can be
  grouped by), how each row's fields are
  shown (`label`, `id`, `badge` — one per element of an array —, `date`, `size`, …, with the styles `error` and
  `strike`, and a colour as a hint, `color: green`; permissions colour allow and deny), and what can be done to a row, to the panel, or to each section of a grouping: a tool call, a
  prompt submitted to the session, opening a conversation, opening a stored file by its namespace and name
  (`{ file: { namespace, name } }`, which each frontend opens its own way), or (for a section) a row's verb run
  on each of its rows. A frontend leaves out a verb that opens what it cannot. A description registered later under the same name replaces the earlier one
  until it is withdrawn. The `control_ui` tool lists them and checks one, its structure and, with tool-types
  loaded, each call against the tool's contract. `view` resolves a panel where its tools are (every call made
  once, conditions and placeholders settled, each row reduced to what is shown) and `run` runs one of its
  verbs, so a frontend draws views and implements none of the format. Its types are a package of their own,
  `control-ui-types`, which a plugin describing its own panel depends on by `import type`: types alone, never
  loaded, and not a plugin. A typed panel names any tool it calls whose contract is not in scope
  (`Panel<TypedCall<'some_tool'>>`), and every other call is held to its contract. A view is grouped as asked (a date, size or
  number orders the rows instead), and lists the groupings the panel offers. A field, verb or group has a
  condition, `when`, which is a store query's `Filter` tested against the row by core's own evaluator (so
  control-ui peer-depends on core); a group's leaves out the rows it does not hold for. A verb that uses
  `$visible` is refused when no list of the rows shown is given. It describes plugins (Available lists only
  those not configured), providers (by adapter or endpoint) and permissions itself; a section of permissions clears all of its own. Its last panel, Panels ⚙️, hides and
  shows the others (`control_ui hide` / `show`): a hidden panel is not offered, viewed, run, linked to or
  offered as choices, and its tools are not called; only `control_ui list` names it, as hidden. The names
  hidden are a list, `hidden`, in control-ui's settings.
- **`more-panels` (new): control-ui panels for other plugins' things.** A Functions panel lists what
  `tool_function` has defined (functions, packages, session functions), each with its source; and each store
  tool-store manages has a panel of its own, listing its documents, gained and lost as stores are created and
  removed. It needs neither plugin to run, showing a panel only while its tool is registered.
  `tool-store` exports its `StoreDef` and `StoreRecord` types.
- **`triggers`, `tool-workspace`, `media-query`: each describes its own control-ui panel** (Triggers, Files,
  Attachments), registered while control-ui is loaded and withdrawn when the plugin is. `media_action query`
  reports each file's `name` and `namespace`, what the file store finds it by, so a reader opens an attachment
  as it opens any file. A file or attachment
  opens the conversation it came from, as does a section of them by conversation; a section of files can also
  delete all of its rows.
  See plugins/frontend/control-ui/README.md.
- **`media-query`: no longer depends on core.** It reads attachments from `services.FileStore` and names
  their namespace itself, so it peer-depends on `plugin-api` alone.
- **`function-tools`: its two stores are no longer wrapped in `notifyingStore` here,** which core now does for
  every store a plugin opens.
- **`media-query`: `media_action delete` announces the removed file** under `files`, so the Attachments panel
  drops it.
- **`frontend-web`: an icon strip beside the sidebar, as VS Code's.** Conversations is the first icon and the
  default; Skills has its own, with the skill list and editor; and each panel the control-ui plugin describes
  has one, drawn from `control_ui view`: rows with their fields, badges on a second line coloured by their
  text, descriptions in the row's tooltip, the row's and a section's verbs on hover, inputs in a form, and links that open another panel filtered to the rows they count, or with one row selected. Without
  control-ui the strip holds Conversations and Skills, and a + that asks for control-ui to be added.
- **`frontend-web`: the built-in Workspace and Plugins sections are removed**, with the per-tool trigger
  modal, in favour of the Files, Plugins and Triggers panels (the workspace plugin's, control-ui's and the
  triggers plugin's). The page no longer re-lists the
  workspace after every turn, or lists plugins and triggers at boot. Uploading to the workspace from the
  sidebar and sharing a file with another profile go with them, for now (plugins/frontend/control-ui/README.md).
- **`frontend-web`: `url_for_resource` in the browser bundle.** In-process it answers with a `blob:` URL of
  the file, live while the page is open, so the model can give a link. A `blob:` link in a reply is kept by
  the sanitiser. A panel's file verb opens a file through the page's own transport (the `/files/` route, or its
  bytes in the bundle), and a file name with `#` or `?` in it now opens on the server.
- **`frontend-web`: a gated tool called by the browser bundle's page is decided, not broken.** The page's own
  tool calls had no `gate`, so any tool that asks one (`plugin add`, a panel's Delete) failed with
  "ctx.gate is not a function". They now meet the gate as the server's tool route does: nobody is asked, a
  standing answer decides, and the answer is held against the same `#http` session.
- **`control-ui`: a prompt verb can run as a turn of its own (`ephemeral: true`), and Permissions → Clear on a
  denial is one** (#135). `run` returns `{ kind: 'prompt', text, ephemeral: true }`, and a frontend submits
  the prompt on a session made for it, not to the open conversation, so its gate asks whoever clicked.
  Forgetting a denial asks (`gate_action.forget-denial`), and a tool call from a panel has nobody to ask, so
  Clear on a denial always said the denial was kept. Clear on an allow stays a direct call. The structure
  check refuses `ephemeral` on anything but a prompt.
  The Plugins panel's verbs (Reload, Retry, Remove, Add, Install) are ephemeral too, so acting on a plugin
  leaves nothing in whichever conversation happens to be open.
- **`frontend-web`: an `ephemeral` verb runs on `POST /ephemeral` with the provider selected**, its question
  floating over the page and its reply shown as the panel's status. A verb's button is disabled while its
  call is in flight, for every verb, so a second click starts nothing.
- **`frontend-web`: `POST /ephemeral` runs one turn on a session made for it** (#135). `{ content, provider }`
  starts the turn on `services.ephemeral()`: no conversation context, held in memory, gone when it ends. Its
  events, questions included, stream back on the request, starting with `{ type: 'ephemeral', sessionId }`.
  The questions are answered and the turn stopped through the usual `/sessions/:id/prompt` and `/abort`, and
  closing the stream stops it too. The transports gain `ephemeral(body, signal)`, in-process as well.
- **`frontend-web`: a question floats over the page** (#135). It is centred but not modal, so the conversation
  underneath, usually the tool call it asks about, stays visible and scrollable. Each has its own red ✕.
  Where it was asked, the conversation shows *Waiting for your answer…*, replaced by the answer's marker.
  A conversation's question is shown only while that conversation is open: opening another retires it
  unanswered, and it is asked again on return. An ephemeral turn's question shows wherever the user is.
- **`frontend-web`: an answered question stays in the conversation** (#135). The `matbot-prompt` marker is
  drawn where the dialog was, in its place once the question settles, showing the question and then the
  answer: the label picked, *answered* for something typed, *cancelled*, or, with nobody there, what was
  decided by default. A reload draws it the same way, where before the question and its answer were gone.
- **`frontend-web`: the open conversation is drawn first.** The session a link or reload names is the page's
  first request and is drawn as it arrives, no longer waiting on the session list; skills and panels are
  asked for after it. The sidebar stays on the view it was left on while the panels load, rather than
  showing Conversations and then switching. Opening a conversation no longer re-lists every session to mark
  it as the open one.
- **`frontend-web`: a hidden conversation says so, and can be put back.** One opened by a link carries a
  "hidden · restore" badge in its header; clicking it unhides the conversation, back into the list.
- **`web-bundle`: `more-panels` is bundled,** offered by `plugin` discover and loaded on demand like the others.
- **`cli`: `plugin discover_local` offers a local plugin by its package name.** Its `specifier` is the
  name `add` would record whenever that name resolves back to the same directory, and a path only when nothing
  else does; a cached remote plugin is still offered by its URL. The control-ui plugins panel's Add, which
  passes that specifier on, now adds by module name.

Fixes for Windows, each a path written with `\` where `/` was expected, or a name Windows does not allow:

- **`tool-types`: the tool-call checker checks on Windows.** It looked for its snippet under a `\`-separated
  name where TypeScript keeps `/`, found nothing, and so passed every call. The synthetic contracts file of
  the dts build had the same fault.
- **`tool-types`: a check no longer leaves a zombie `tsc` process behind.** TypeScript 7's sync API does not
  wait for the `tsc --api` child it stops, and the worker a check ran in could end first, so the child was
  never reaped: one `<defunct>` process per check, until the host exited (microsoft/TypeScript#66020). The
  worker now waits for the child to exit before it answers.
- **`storage-filesystem`: a file listed in a subdirectory has a `/`-separated id,** as it was put, not
  `sessions\abc\x.png`.
- **`skills_compiler`: a dangling `plugin-api` link in a compiled skill is replaced.** On Windows `access()`
  answers for a junction itself, so a link to a removed target read as present.
- **`cli`: a reloaded plugin shares the `plugin-api` singletons on Windows.** The hook that keeps them out of
  the reload compared URL paths with Windows paths, matched none, and reloaded them too, breaking
  `instanceof` across plugins.
- **`cli`: a remote plugin served from a port other than the default is cached on Windows.** Its cache
  directory was named `host:port`, which Windows refuses. There it is `host^port`; elsewhere unchanged.

## 0.6.0

### Breaking changes

- **Every package is 0.6.0, changed or not.** On 0.x a minor is outside every caret range: a plugin whose
  peer reads `^0.5.x` is refused (ERESOLVE) beside `plugin-api` 0.6.0. A plugin of your own widens or
  raises its range to `^0.6.0`, then checks the entries below against what it implements and calls.
- **`SessionRunner` gains `stop` and `detach`** (below), which another implementation of it must add.
- **`FileStore` gains `query`** (below). A class declared `implements FileStore` no longer compiles: declare
  it `implements ImplementationOf<'MediaStore'>`, which `StorageBackend.fileStore` now is, and which leaves
  `query` to core. A consumer holding a backend's `fileStore` directly sees `query` as optional; through
  `services.files` or `services.MediaStore` it is always there.
- **The `Filter` grammar gains two operators** (below): a backend that compiles a query by an exhaustive
  `switch` over `op` must add them, or refuse them.
- **`MediaStore` is a swap-member.** `services.MediaStore` is one proxy whatever is registered, so its identity no
  longer changes with a registration, and `services.get('MediaStore')` answers `undefined`, as for `Vault`.

### API gaps filled

- **An attached text file reaches the model whatever its type.** Text is recognised by content, not by
  declared type or extension, so a file the sender's OS had no type for (`.step`, `.ini`, a `.ts` sent as
  `video/mp2t`) is no longer reduced to `[Document: name]`. PDF, and anything that is not wholly UTF-8
  without control characters, is handled as before. `textOf(bytes, mimeType)` in plugin-api is the test.
- **A text attachment over 32KB is sent as an excerpt** (`TEXT_INLINE_BYTES`): its opening, and a note that it
  is cut and that its attachment id reads the rest. It was inlined whole up to the 8MB media budget and
  re-sent on every round. `single_turn` with `attach` and without `tools` still sends a file in full.
- **A tool can open an attachment.** `findAttachment(messages, id)` and `listAttachments(messages)` in
  plugin-api resolve the id a model is shown beside each attachment; core still exports `findAttachment` and
  `attachmentId`.
- **A file the model is not shown is said to be missing.** An attachment outside the media budget, and a
  document an adapter cannot send (`undeliveredDocument` in `matbot-core/providers-base`), were named with
  nothing to say their contents were absent.
- **`SessionRunner.detach(sessionId, { traceId?, resultDetail?, reason? })` moves the running turn out of the way.** It
  writes nothing back and goes on as a parallel turn on a copy holding its work so far; the session is free
  for the next question at once. Asked while tool calls run, it lands without waiting for them: they go on in
  the continuation, which has them answered before it calls the model again. It never
  waits, so a turn's own tool call can ask it, and is refused while the turn has a prompt open. Reported on the
  session's events as `detach` (`pending`, then `detached` or `dropped`). That is no terminal: the turn goes
  on under the same traceId and ends on its own `done`, `aborted` or `error`, so a consumer that knows
  nothing of detaching sees a turn that took longer. Screen hooks are not run again for the continuation,
  and followup runs once for the turn. `reason` is for a person and changes nothing: it rides on each
  `detach` event, and with `conclusion` in the `matbot-trail` marker.
- **`resultDetail: 'conclusion'`** on `detach` and on a `parallel` submission places only the head and the
  final reply (whole, its thinking included) as messages, with the rest of the span wrapped in one
  `matbot-trail` marker that no model is sent; markers in the span are placed in their own right. `full`
  (the default) is unchanged.
- **`SessionBusy` notification: the runner announces each session's busy↔idle edge.** Identity only
  (`sessionId`); a consumer re-reads `status()`. Raised by the machine's runner wherever busy can change, so
  every change is told, whatever caused it.
- **`SessionRunner.stop`** ends the running turn and the queue and leaves parallel turns running, where
  `abort` ends those too.
- **A permission can be given "for this turn"** (#127). `PermissionContext.turn` names the turn an act is
  made in (the runner states its `traceId`), and the default policy offers the `turn` lifetime there, beside
  *this session* and *always*: the answer holds for the rest of that turn, a detached one included, and is
  only ever kept in memory, whatever `#session-store` says. Reported as source `turn`. A body walking a tree
  answers "anything in it, for this turn" once. `gate_action` does not list these answers.
- **`FileMetaData.originalName` / `FilePutOptions.originalName`: what a file was called where it came from.**
  A file stored without a `name` cannot carry its display name there, since `name` is the key an upsert
  matches and on some stores the id: two uploads both called "image.png" would be one file. Optional, so a
  `FileStore` that does not keep it is still one, and reports its files without it. Core stores each upload's
  name in it (the same name its `file-ref` carries); uploads made before this have none.
- **`FileStore.query(q)`: the files' metadata by the `StoreQuery` grammar,** with the result every `Store`
  returns (`where`, `sort`, `limit`, `cursor`, `total`). A store need not implement it: core answers it from
  `list` for one that does not (`queryByListing` in `matbot-core/storage-base`), and a store whose medium can
  search implements it to search there. What core may supply is said in one type, `CoreMatbotImpls`, and
  `register(key, value)` takes `ImplementationOf<key>`: the contract less those members, each still
  type-checked if given.
- **`stringStartsWith` and `stringMatches` in the store query grammar.** A prefix of a string field, and an
  ECMAScript pattern under the `u` flag, unanchored (`^`/`$` anchor it). Both case-sensitive, and neither
  matches a non-string, as `stringContains`. A pattern that does not compile is refused at validation
  (`MALFORMED`, pointing at it).

### Bug fixes

- `plugin-api` type-checks under Node's types alone. The gated `WebSocket` (since 0.5.4) named `BinaryType`
  and `CloseEvent`, which only the DOM lib declares globally, so a node-only plugin checking it (`lib` without
  `DOM`, `types: ["node"]`) failed in plugin-api's own source.
- A write of a session from outside its turns (`SessionRunner.write`: a session marked read, a rename) no
  longer makes `status()` report it busy or running. It is no turn and nothing a Stop could stop, and a
  reader that caught one mid-way read busy.
- A parallel turn whose reply is followed by a marker (one a `followup` hook returned, say) is no longer
  placed with a "(No reply — …)" note after its answer: the reply is the span's last assistant message, not
  its last message. The same search keeps a `conclusion` reply out of the trail it would otherwise be
  wrapped into.

### Optional

- **`workspace`: `read` and `show` take an attachment's id, and `copy` keeps one.** What a person attached is
  not in the workspace and no tool could open it. `{ action: 'copy', from, name }` copies an attachment, or a
  workspace file, without its contents passing through the model. Asking for an attachment by its file name
  is answered with its id. `show` refuses a file that is text under an unknown type, as it does `text/*`.
- **`workspace`: `list`'s `prefix` is a plain prefix.** It matched whole `/`-separated segments, a leftover
  from when the workspace was a directory on disk, so `prefix: "Pin Coupler"` found neither
  `Pin Coupler (4).step` nor `Pin Coupler (4) grip.step`, and said so with an empty array that reads as
  "no such file". A workspace name is one flat string on any medium, so the prefix is now matched as text:
  `"char"` matches `charts/data.csv` and `charges.md`, and `"charts"` and `"charts/"` differ as any two
  prefixes do. A leading `./` or `/` is still dropped, as no name `write` stores begins with one; a `..`
  in a prefix is no longer an error, only a prefix that matches nothing.
- **`sessions`: `session_action` gains `detach`.** `{ action: 'detach' }` with no `sessionId` detaches the
  turn making the call, so a model that finds its work will be long can free the conversation and carry on;
  with `sessionId` (and optionally `traceId`) it detaches the turn running there. Answers `detaching`, or
  `already-detached` for a turn already running beside its session. With no `sessionId` it is refused for a
  call with no conversation of its own (the HTTP tool door, a background job, a sub-turn), and a job in its
  own process is refused outright, since its parent's runner holds the turns. An optional `reason` says
  why, for the person.
- **`sessions`, `background-jobs-node`: `append` takes `resultDetail`** with `submit: 'parallel'`
  (`AppendSubmit.resultDetail`), so a robo-submit can ask for only its conclusion to be placed.
- **`detach-hook` (new): detaches a turn at its 5th tool call or after 30 seconds**, with
  `resultDetail: 'conclusion'` and a `reason` naming the limit ("Detached after 5 tool calls by
  matbot-detach-hook"). `detach_config` (`get`, `set`, `clear`) changes `maxToolCalls` and
  `maxElapsedSeconds`, kept in the plugin's settings and read as each turn starts, so a change applies from
  the next turn. Not asked for a sub-turn; a turn waiting on a prompt is asked again at its next tool call.
- **`frontend-web`: Stop no longer stops parallel turns, and a long press on it detaches the running turn.**
  Stop calls `SessionRunner.stop` (`POST /sessions/:id/stop`, transport `stop`), leaving each parallel turn
  and its prompts to its own ■; `POST /sessions/:id/abort` with no `traceId` still stops everything. Held for
  500 ms (an amber ring, as Send's), Stop detaches the turn with `resultDetail: 'conclusion'` and the reason
  "Detached by UI request", shown on the turn's pane and on its "Working" block: the button
  shows "Detaching…" until it lands, and a click meanwhile stops the turn instead. Not while a prompt is
  showing. The detached turn moves into a parallel pane with its own ■, and when it settles the
  conversation is redrawn from the store, its work folded into a collapsed "Working" block.
- **`frontend-web`: busy is pushed at every change the runner announces, and the page never asks.** The
  server broadcasts `session-busy` from each `SessionBusy` rather than from the turns it submitted, so a turn
  started any other way (a robo-submit, a job's append, a detached turn landing) is shown busy and then idle.
  `/events` opens with one `{ snapshot: [...] }` frame of every busy session, which a page puts in place of
  what it held, so a reconnect clears what went idle meanwhile. The page applies each push as it comes; it no
  longer reads `GET /sessions/:id`, and the session list's busy and waiting dots follow the stream rather
  than the list's `state`. The transports lose `sessionBusy`. Stop stayed up on an idle session when a page
  read busy back mid-change.
- **`gate-fs-node`: a directory's own answer says it covers nothing in it** (#127). Asked about a directory,
  the choices for the path itself read "…the directory /home/me itself, not anything in it": "read /home/me"
  read as the files in it, so an answer meant for a walk allowed only the listing of its top, and every
  path below was asked about again.
- **`edit-session`: compaction keeps attachments and form answers.** `session_edit` `compact` and
  `compact_sessions` stripped `file-ref` and `form-response` blocks with the tool calls, and dropped a
  message that held nothing else. What a person supplied cannot be asked for again as a tool can be re-run,
  and the attachment's bytes stayed in the `MediaStore` with nothing naming them: an attachment id is an
  address within the messages, so neither the model nor the conversation view could reach the file again.
  Every ref of a message is kept, so attachment ids are unchanged by a compaction.
- **`media-query` (new): `media_action` `query` queries session media from the store's side.** What people
  attached is found by a session only through its messages' `file-ref`s, so a file no message names any more
  could not be found at all. `{ action: 'query', where?, sort?, limit?, cursor? }` is a store query over the
  `MediaStore`'s session media across every session (`FileStore.query`, with the media namespace ANDed in):
  newest first by default, `limit` 50 by default and at most 500, `0` to count. Each item is its store
  metadata: `id`, `originalName`, `mimeType`, `size`, `createdAt`, `sessionId`, `messageId`, `allowed`.
  `{ action: 'delete', id }` removes one media file, and only one in the media namespace; a message that
  attached it keeps its `file-ref`, which then reaches the model as a note naming the file.
- **`storage-sqlite`: a file query is answered in SQL.** `SQLiteFileStore.query` makes each row's metadata the
  document its query compiler queries, so a file query is pushed down as a document query is, plain table or
  partitioned.
- **`storage-sqlite`: compiles the new string operators.** `stringStartsWith` to `instr`; `stringMatches`
  runs the grammar's own pattern engine as a function on the connection (`withPatterns`, applied by
  `queryDocs`), so the dialect is the reference's exactly.
- **`sessions`, `tool-store`: the new string operators.** `store_action` lists them in the grammar it gives a
  model. `session_action` lowercases a `stringStartsWith` operand on its `user`/`assistant` text as it does a
  `stringContains` one; a `stringMatches` pattern is left as written, and the description says that text is
  lowercase.
- **`storage-filesystem`, `storage-sqlite`, `browser` (OPFS), `storage-google-drive`: keep `originalName`.**
  The filesystem, OPFS and Drive stores in each file's `.meta.json`; SQLite in an `original_name` column,
  added to an existing file table (plain or partitioned) when the store opens it.
- **`workspace`: a file written or copied records the session that wrote it** as its `sessionId`, so a
  frontend can list a session's files (`FileFilter.sessionId`). A file is replaced by name, so it is the last
  session to write it. A background run's writes go to the conversation it reports to; a call with no
  conversation (the HTTP tool door, as the web UI's file upload is) records none.
- **`workspace`: `list` reports each file's metadata, and `query` finds files by it.** A listed file was its
  name and size; it is now `{ name, size, mimeType, createdAt, sessionId?, originalName? }`, in name order.
  `{ action: 'query', where?, sort?, limit?, cursor? }` is a store query over the workspace's files
  (`FileStore.query`, the namespace ANDed in), so "the files this conversation wrote" is
  `{ op: 'eq', field: 'sessionId', value }`: newest first by default, `limit` 50 by default and at most 500, `0`
  to count, and a refusal points into the query as written.
- **`frontend-web`: the conversation's files, from the header.** A paperclip left of Share lists the workspace
  files a turn of the open conversation wrote (`workspace_action` `query`) and what was attached to it
  (`media_action` `query`), each by `sessionId`, an attached image with a thumbnail; a half whose tool is
  not loaded says "unavailable". A pick opens at the URL `url_for_resource` gives, in a tab opened on the
  click so no popup blocker stops it; in-process, where that tool is not registered, the transport's own
  `openFile` / `mediaUrl` open it. Hovering a file's size shows a red × that deletes it (`workspace_action`
  / `media_action` `delete`).

---

Earlier releases: [v0.5 CHANGELOG](docs/CHANGELOG-v0.5.md), [v0.4 CHANGELOG](docs/CHANGELOG-v0.4.md).
