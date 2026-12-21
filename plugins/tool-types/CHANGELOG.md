# @matatbread/matbot-tool-types

## 1.0.0

### Patch Changes

- @matatbread/matbot-plugin-api@1.0.0

## 0.5.2

### Patch Changes

- 44bbf05: Installed from npm, source-declared tools are typed, validated and described again (#121). tool-types recognised plugin-api by a `/plugin-api/` path fragment, which an npm install (`node_modules/@matatbread/matbot-plugin-api`) never matches, and treated anything under `node_modules` as external, which in an npm install is every plugin. So `tool_function`, `single_turn`, `about_matbot`, `function_runner_config` and every installed plugin's tools got no ts-validation validator, no arm in the dts a function body is checked against, and no wire contract; with plugin-api found, an installed plugin's own result types would still have been `unknown` in the dts, its augmentations dropped, and named shapes left unexpanded on the wire. A file is now classified by the package the scan anchored on and the packages of its roots. A cached build from `caching-tool-types` is discarded on upgrade, its key including tool-types' source.

## 0.5.1

### Patch Changes

- 602f796: `tool_function` `define` type-checks when `tool-types` is installed from npm (#118). The checker's worker `require`d `src/parameters.cts` by path, and node refuses to strip types from a file under `node_modules`, so every checked `define` failed unless `noTypeCheck` was passed. The checker now strips the file itself and hands the worker the text.

## 0.5.0

See the [0.5.0 release notes](https://github.com/MatAtBread/matbot/blob/main/CHANGELOG.md#050).

## 0.4.15

### Patch Changes

- 58149f8: Tool-call validation names an undeclared key instead of reporting what else is missing: the typed validator reports `unexpected property` for a key no union arm declares, and the schema validator lists undeclared keys first when it is already refusing a call.
- Updated dependencies [7f75a37]
  - @matatbread/matbot-plugin-api@0.4.16
  - @matatbread/matbot-core@0.4.16

## 0.4.13

### Patch Changes

- tool-types: `checkProjectDir`/`checkSnippetAgainst` return a structured `ToolCheckReport` — findings
  as records (each carrying its own annotated `rendered` text), `total` stated separately from the capped
  `diagnostics`, and the overflow as `omitted` data rather than a prose element of the findings array. A
  cast-gate finding is labelled `CAST-GATE` in every renderer, including the overflow tally, which
  previously called it `TS90003` — a code tsc has no error for.
  - @matatbread/matbot-core@0.4.14
  - @matatbread/matbot-plugin-api@0.4.14

## 0.4.7

### Patch Changes

- @matatbread/matbot-core@0.4.7
- @matatbread/matbot-plugin-api@0.4.7

## 0.4.6

### Patch Changes

- 987e992: The derived tool dts survives two plugins declaring a same-named local type.

  Bundling flattens every referenced workspace type into one scope, but the bundle was keyed by declaration
  identity, so two file-local types sharing a name were emitted side by side. The artefact then failed to
  compile (`TS2300`) and both references resolved to an _error_ type — which is assignable to anything, so
  the narrowing the contract exists to provide was silently gone wherever a generator was graded against it.

  The colliding pair is real and deliberate: `background` and `edit-session` each declare a `SkipKind`, and
  `background` records why it is not shared ("two plugins agreeing on three words is not yet an abstraction
  worth a package"). Both plugins' comments then tell callers to branch on `kind` and never on the prose —
  exactly the affordance that was lost. Renaming either type in source would not have been a fix, only a
  deferral of the next collision, so the generator represents the case instead: the first symbol to claim a
  name keeps it, later ones are alpha-renamed (`SkipKind$1`), and every reference is rewritten to match.

  Keyed by SYMBOL rather than declaration, because a merged interface is several declarations of one symbol
  and renaming those apart would break the merge. Names already taken by a plugin-api import are reserved up
  front — which of those ends up imported is not known until the walk finishes, and a needless `$1` is
  cosmetic where a collision is fatal. Rewriting each reference also settles the local spelling of an
  `import { X as Y }`, which previously emitted a name the bundle never declared.

  Nothing in the repo compiled the generator's output, which is why this surfaced downstream rather than in
  CI: `typecheck` builds each plugin separately so two file-local types never meet, `check:contracts` never
  compiles the dts, and `checkSnippetAgainst` deliberately drops every diagnostic inside the ambient prefix
  on the grounds that a broken prefix is our bug and not the snippet's — true, and precisely why it was
  inaudible. A test now compiles the emitted dts as source, which is the assertion that separates "the
  contracts resolve" from "the contracts appear to resolve".

  - @matatbread/matbot-core@0.4.6
  - @matatbread/matbot-plugin-api@0.4.6

## 0.4.5

### Patch Changes

- Updated dependencies [99152f3]
- Updated dependencies [20d87fe]
- Updated dependencies [e65e2a3]
  - @matatbread/matbot-plugin-api@0.4.5
  - @matatbread/matbot-core@0.4.5

## 0.4.4

### Patch Changes

- @matatbread/matbot-core@0.4.4
- @matatbread/matbot-plugin-api@0.4.4

## 0.4.3

### Patch Changes

- c0bde90: The generated tool dts declares the live tool registry, not every plugin on disk.

  `buildMatbotToolsDts` roots its scan at each loaded plugin's `resolvedUrl` and then UNIONs a glob of the monorepo `plugins/` tree onto it, to catch host-constructed builtins (`plugin`, `provider`, `single_turn`, `about_matbot`) that have no `resolvedUrl`. Every `ToolContracts` key on the merged symbol was then emitted, so the dts declared tools from plugins nobody had loaded — in this repo, six of them (`telegram_send`, `telegram_provider`, `telegram_open_door` from the telegram frontend, `profile_action`/`share` from the profiles backend, `bash_config` from docker-bash), fully typed and indistinguishable from the real ones.

  That reached the model twice over: `tool_function { action: 'types' }` and every skills_compiler codegen prompt (which asserts "a tool not declared here does not exist"), and `ToolTypeIndex.check()` graded the generated code against the same text. So `await tool.telegram_send({ text })` typechecked clean and threw `Tool "telegram_send" is not registered` at runtime — the one failure the check gate exists to prevent, and one the repair loop cannot repair, because the code is correct against the types it was shown.

  `buildMatbotToolsDts` now takes the live tool names and emits only those keys (also filtering the wire contracts and the clash census); `ToolTypeIndex` and `skills_compiler` pass `tools.list()`. A scanned root may supply a tool's _contract_; only the registry says a tool _exists_. The glob is unchanged and host-constructed builtins keep their scanned types. Omitting the argument keeps the whole-tree behaviour, which is what the clash-census test wants. This brings node to the browser `ToolTypeIndex`'s behaviour, which already derived its dts from the live registry.

  Unchanged: the per-turn wire descriptions, which were always keyed by the live registry.

  - @matatbread/matbot-core@0.4.3
  - @matatbread/matbot-plugin-api@0.4.3

## 0.4.2

### Patch Changes

- One shared contract for the `plugin` and `provider` tools, and named result shapes that can be augmented.

  Both tools have a node and a browser implementation, and each declared its own `ToolContracts` arm. A registry key is registered by declaration merging, so two declarations are legal only while identical — these were not, and `buildMatbotToolsDts` never read the Program's diagnostics, so one won on file order and its shape was emitted as the contract. In any tree containing `plugins/`, the browser shapes won, and node's generated code was graded against them: the check loop rejected `providers[].hasCredentials` (what node returns) and accepted `providers[].hasKey` (`undefined` at runtime).

  Both now declare `PluginToolContract` / `ProviderToolContract` from plugin-api. Node's names win, so the browser tool renames `hasKey` → `hasCredentials`, `adapter` → `module`, `ProviderRow` → `ProviderSummary`, and takes `ModelParameters` for `parameters`. `FailedPlugin` moves from core to plugin-api (still re-exported from core). Result shapes are named, exported interfaces, so a host overriding a builtin tool can augment them instead of being unable to describe its own return.

  Duplicate registry declarations are now reported rather than silently resolved.

- Updated dependencies
  - @matatbread/matbot-plugin-api@0.4.2
  - @matatbread/matbot-core@0.4.2

## 0.3.10

### Patch Changes

- Updated dependencies
  - @matatbread/matbot-plugin-api@0.3.10
  - @matatbread/matbot-core@0.3.10

## 0.3.9

### Patch Changes

- @matatbread/matbot-core@0.3.9
- @matatbread/matbot-plugin-api@0.3.9

## 0.3.8

### Patch Changes

- Notification bus: one swappable service carrying every "something changed" fact.

  Five unrelated mechanisms used to tell a frontend something had changed — two core registry
  broadcasters, the SkillManager's own broadcaster, the file store's `fs.watch`, and a frontend-local
  busy broadcast — each with its own payload shape, its own SSE event name, and its own client
  plumbing in both transports. Adding a sixth kind meant editing four files, and several changes had
  no channel at all: a session created in one browser never appeared in another, a first share or an
  unshare never reached the sharee's list, and file deletions were structurally unrepresentable
  (`FileEvent` has no operation, and the filesystem watch drops them).

  - **`Notifier`** (`MatbotServices`, swappable, host boot default): `notify` / `subscribe` / `consume`
    over one `Notification` envelope. Within a plugin's `setup()` it is scoped, so published
    notifications carry that plugin's name.
  - **The envelope** discriminates on `kind` (the shape — `ItemChange`, `RegistryChange`, or an
    augmentation) _and_ carries attribution (`instance` / `plugin` / `source`) as separate fields, so a
    sink can filter on either or both. `principal` — whose data it is — stays distinct from
    attribution: it is what `WatchVisibility.visible` consumes. `kind` is **open at runtime**, so a
    `switch` over it must always have a `default`.
  - **A `kind` is `<package-name>#<InterfaceName>`** — `'@matatbread/matbot-plugin-api#ItemChange'`,
    `'@matatbread/matbot-plugin-api#RegistryChange'`. A `kind` is globally scoped and, unlike a type
    name, an importer cannot rename it out of a collision: two plugins picking the same bare word is an
    unfixable declaration-merge conflict in `Notifications`, and across a bridge a silent
    mis-narrowing. The package name — already unique — qualifies it, and names the package that
    _defines_ the shape, never the one emitting it (`plugin` is the emitter; four plugins emit
    `ItemChange`). `ItemChangeKind` / `RegistryChangeKind` are exported so consumers get a renameable
    handle back. An arm never declares `kind` itself: `NotificationBase` has no such field and
    `Notification` grafts each arm's `Notifications` key on, so the tag cannot disagree with the key it
    is registered under. `NotifyInput` rejects an unqualified key at the `notify` call, and
    `createNotifier` warns at runtime for producers TypeScript never saw (plain JS, a bridge).
  - **Identity, never value.** An `ItemChange` carries `namespace`/`id`/`operation`; `detail` is
    explicitly advisory. Consumers re-read through the store — an event is invalidation, not state. No
    persistence or replay: a sink re-queries on attach.
  - **New notifications**: every write to the `sessions` namespace (create, the turn pump's title
    derivation and persists, `session_action` rename/hide/unhide, `session_edit` fork/split) via a
    `notifyingStore` wrapper on that one store — the namespace has many writers, so one wrapper beats an
    explicit notify at each and cannot be forgotten by the next writer; `share` /
    `unshare` / `copy` landing in a profile (they mutate a partition's visible set without passing
    through a Store or the file watch, so nothing else could see them); a `background` job's captured
    output file completing.
  - **Distributed left open, not built**: an implementation registered over `Notifier` may forward
    off-box; `instance` is stamped on ingress and is the loop break. Nothing in core assumes one server.

  Two fixes the live list surfaced, both about an affordance that was previously unreachable:

  - **Deleting a shared-in item un-shares it.** The profiles backend now routes a `Store.delete` (and a
    `FileStore.delete`) of an item shared INTO the current partition through its own `unshare` path, instead
    of relying on the raw unlink happening to spare the owner's file: the shared-in cache is updated and the
    change is announced, where before both were stranded. No API changes — a delete is a delete to the
    caller, which may not have profiles loaded at all; only this layer can tell the two apart. The web
    session list's `×` on a shared-in session unshares rather than archiving it (an archive is a write, and
    raised `ReadOnlyError`); rename is withheld there for the same reason.
  - **An interactive prompt answered in another browser.** `prompt-resolved` is emitted on the session
    stream from the settle path every answer, cancel and abort funnels through, and the web UI retires a
    dialog on it. The UI's prompt case no longer _awaits_ the answer inside the turn's event loop: parking
    there stalled every later event of that turn in the other browsers — including the `prompt-resolved`
    that would have retired their dialog.

  The web frontend now consumes one `notification` SSE stream in place of `file-changed` /
  `skill-changed` / `tool-changed` / `plugin-changed`, with matching in-process wiring in the browser
  transport, and re-lists sessions live.

  **Breaking: `ToolRegistry.watch()` and `watchPlugins()` are removed**, along with
  `ToolRegistryEvent` and `PluginRegistryEvent`. Both registries were broadcasters over the same
  primitive the bus is, so keeping them was duplication rather than layering: they now publish a
  `RegistryChange` with `registry: 'tools' | 'plugins'` and consumers subscribe to the bus. `tools`
  notifications carry the registering plugin's name in the advisory `detail` (resolve the name for
  anything authoritative). Ported: `tool-router`, `tool-types`, the frontend's tool-resolve boot-grace
  wait, and the two bridges the frontend used to run. `SkillManager.watch()` went the same way.

  **Breaking: `FileStore.watch()` is removed**, with `FileEvent` and `WatchVisibility.watchFiles`.
  It existed to detect writes made outside matbot — but matbot writes `.data` and nothing else, and
  every in-process writer now announces itself, so no first-party feature depended on it. As a core
  interface it was actively misleading: only the filesystem store implemented it, sqlite re-broadcast
  its own writes (which the bus already carries), and Drive and OPFS returned a stream that yields
  nothing — making "this backend cannot watch" indistinguishable from "nothing has changed". Watching
  arbitrary filesystem activity is a plugin's job: it can watch whatever it likes and publish onto the
  bus, which any sink already understands. `GET /events/files/:ns/:name` goes with it (no first-party
  consumer); `/events` still carries every file notification. `WatchVisibility` keeps `visible()` — the
  part that was ever a contract rather than a transport.

  One channel deliberately remains outside the bus: `session-busy` is transient state replayed on
  connect, which the bus does not carry by design.

- Updated dependencies
  - @matatbread/matbot-plugin-api@0.3.8
  - @matatbread/matbot-core@0.3.8

## 0.3.7

### Patch Changes

- @matatbread/matbot-core@0.3.7
- @matatbread/matbot-plugin-api@0.3.7

## 0.3.5

### Patch Changes

- Updated dependencies [3e662d0]
- Updated dependencies

  - @matatbread/matbot-plugin-api@0.3.5
  - @matatbread/matbot-core@0.3.5

- Updated dependencies [86fd3fe]
  - @matatbread/matbot-plugin-api@0.3.5
  - @matatbread/matbot-core@0.3.5

## 0.3.4

### Patch Changes

- Updated dependencies [c3a1b00]
  - @matatbread/matbot-plugin-api@0.3.4
  - @matatbread/matbot-core@0.3.4

## 0.3.3

### Patch Changes

- Updated dependencies
  - @matatbread/matbot-plugin-api@0.3.3
  - @matatbread/matbot-core@0.3.3

## 0.3.2

### Patch Changes

- Typed, self-repairing codegen pipeline: ToolProxy trailing catch-all overload (sound `ReturnType`, better bad-call errors, dynamic union dispatch); one worker-hosted checker in tool-types with annotated diagnostics and a structural cast gate (no main-thread block, no fallback); skills_compiler embeds the tool-contract dts in every prompt, threads the interactive prompt channel into demonstrations, distils honestly, verifies installs, and repairs over 4 passes; function-tools enforces lambda's one-argument convention.
- Updated dependencies
  - @matatbread/matbot-plugin-api@0.3.2
  - @matatbread/matbot-core@0.3.2
