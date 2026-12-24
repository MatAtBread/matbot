# @matatbread/matbot-plugin-api

## 1.0.0

## 0.6.2

### Patch Changes

- Release 0.6.2

## 0.5.3

## 0.5.2

## 0.5.0

See the [0.5.0 release notes](https://github.com/MatAtBread/matbot/blob/main/CHANGELOG.md#050).

## 0.4.19

## 0.4.15

### Patch Changes

- 7f75a37: Bound model-authored code: an optional `FunctionRunner` service (registered by the CLI over `node:vm`) stops a `tool_function` that does more than 10s of synchronous work without awaiting, instead of freezing the daemon. The limit is `function_timeout_ms` in `matbot.yaml`; `0` registers no runner. A stopped run rejects with `code: FUNCTION_TIMEOUT` and is logged by function-tools, naming the tool, session, call and definition. `invokeTool` refuses to start a tool on an aborted signal, and `runFunction` stops waiting when its call is aborted.

## 0.4.14

## 0.4.13

### Patch Changes

- 31bae3c: `provider update`: change `model`, `endpoint`, `parameters` or `maxRounds` on an existing profile
  without touching its credentials. Adds `ProviderPatch` to the `provider` tool contract and the
  `applyProviderPatch`/`patchedFields` policy to plugin-api (re-exported by core). Also fixes the block
  remover swallowing the top-level section that follows the last provider — a pre-existing
  `provider remove` bug.

## 0.4.11

### Patch Changes

- e06da0a: `runAs` no longer drops the principal when `fn` returns deferred work. An unpulled async iterator — the
  shape `ToolExecutor.execute()` returns — carried its body outside the scope, so a host wiring its own tool
  invocation established the identity for the construction only, and silently ran the work under whatever was
  ambient (a boot principal, not an error). The identity is now re-established around each pull, and a native
  promise is unwrapped to find an iterator behind an `async () => execute(…)`.

## 0.4.10

## 0.4.9

## 0.4.8

### Patch Changes

- b550d6a: `about_matbot` reports the system prompt in force, broken down by the plugin that contributed each part.

  **The model could not see its own system prompt.** It is assembled once per submit from every registered
  `SystemContextContributor` and never persisted, so there was nothing on the session to read back and no
  tool that reported it — asked "what are your instructions?" or "why do you keep doing that?", the model
  could only guess, while the answer sat in a registry it had no route to. `about_matbot` already answered
  the adjacent questions (which model, which provider, which harness version), so it answers this one too:
  `systemPrompt` is the joined text exactly as the turn received it, and `systemContext` is the same
  content kept apart, each part carrying the name of the plugin that registered it. Attribution is the
  half that makes it actionable — "the skills catalogue put that there" names the thing to change.

  **`SystemContextRegistry` gains `parts(ctx)`**, and `build()` now derives from it: one traversal and one
  filter, so the text sent and the breakdown reported cannot drift into disagreeing about what is in the
  prompt. Breaking for a host that hand-rolls the registry rather than constructing core's
  `SystemContextRegistryImpl` (nothing in this repo does); `build()`'s own signature and behaviour are
  unchanged, empty contributions dropped and `null` for none at all.

  **`createAboutMatbotTool(version)` is now `createAboutMatbotTool(version, services)`** — it needs the
  live machine to rebuild the prompt, the same second argument `createSingleTurnTool` already takes.
  Rebuilt rather than recorded: against the turn's own session it is the same text, and where a
  contributor's source moved mid-turn (a skill added, a plugin loaded) it correctly reports what the next
  call will carry rather than what the last one did.

  **The web UI puts it behind the version in the header.** Clicking `matbot vX.Y.Z` runs `about_matbot`
  over HTTP and shows the harness line, the provider, and the system prompt broken down per contributing
  plugin with a character count each — the one thing the UI had no window onto at all. Re-run on each open
  rather than reusing the copy taken at boot, because the interesting half changes while the page is up (a
  plugin loads, a skill is flagged for the catalogue) and a stale answer to "what are you being told?" is
  worse than none. It names the provider selected in the tab rather than the tool's `currentProvider`, which
  is absent here by construction: the direct tool endpoint builds a session-less context, so there is no
  turn to report — and the overlay says which it is showing rather than implying the tool answered.

## 0.4.7

## 0.4.6

## 0.4.5

### Patch Changes

## 0.4.4

## 0.4.3

### Patch Changes

- 99152f3: The quiescent edge is the drained queue, not the end of a turn.

  A deferred machine mutation — the `StorageBackend` swap, the mount table's batched notifications —
  landed whenever no _turn_ was in flight. But the pump does a great deal of store work outside a turn:
  it re-reads the committed document for `followup`, appends markers to it, rewrites it for a retract,
  and persists the next queued turn's user message before that turn opens. All of that was quiescent, so
  a mutation could land in the middle of it — the turn's write-back going to one backend and the
  followup marker appended to it in another, which is precisely the split the deferral exists to
  prevent. A two-turn queue reached the "idle" edge six times mid-flight.

  `machineBusy(fn)` is the new `/host` primitive: the half of a context switch that is not about
  identity. `contextSwitch(principal, fn)` keeps its meaning and signature and is now literally
  `machineBusy` + `runAs`. The pump holds the machine once around its whole queue and `runAs`es per
  item, each carrying its own submitter — the same boundary accounting already flushes at, for the same
  stated reason that the end of a turn is not a moment anything can be totalled or swapped at.

  It is a wrapper rather than a `begin`/`end` pair on purpose: the hold is released on every exit,
  including a synchronous throw and a rejected promise. A stranded counter would be unrecoverable —
  every later flush no-ops forever, and the only symptom is a deferred mutation that never happens.

  **A flusher may now be asynchronous.** `onContextQuiesce` takes `() => void | Promise<void>`, and
  returning a promise makes the edge wait rather than merely start the work; `quiesced()` is the other
  half, awaited by an operation that must not overlap deferred work. The pump awaits it before taking
  its copy of the session, so an edit deferred out of one turn has landed before the next turn reads it.
  Flushers are invoked in registration order and then settle together; the synchronous prefix still runs
  inline, so a mutation staged and landed with a bare `flushIfQuiescent()` is in effect before the call
  returns.

  The edge does not give exclusivity against the rest of the machine, and cannot: once any flusher
  awaits, an HTTP endpoint can accept a request and run a tool call inside that window — so serialising
  flushers against each other would remove one source of concurrent mutation and leave every other one.
  Contention over a service is the service's to resolve — a `Store` answers it with compare-and-swap —
  and the sweep's job is to make contention rare. A backend swap is staged, never applied, while a flush is
  settling, which narrows one further window: compare-and-swap answers "did this document change?", not
  "did the medium change?". That exposure is not new and is not the flushers' — an HTTP tool call has
  always been able to straddle a swap the same way — and the fix belongs in a `cas` that checks it is
  writing to the backend it read from.

  What an embedder observes is the timing: a `register()` from inside a turn now takes effect when the
  session's queue drains rather than at that turn's end, which for back-to-back turns (a `followup`
  resubmission, a retract-and-rerun) is later than before. The mount contract already promised only
  eventual, ordered delivery and explicitly not timing. Frontend entry points are unchanged: a web
  request or telegram message still uses `runAs` and deliberately does not hold the machine, its scope
  spanning a long-lived stream.

- 20d87fe: `StorageBackend.namespaces?(): Promise<string[]>` — a backend can now be enumerated, not only addressed.

  `createStore` is addressed BY name, so a caller could only ever read a namespace it already knew
  about. Nothing could traverse a backend: copy one into another, audit what is stored, or report on a
  `.data` directory. `namespaces()` supplies the missing half.

  **Optional, because absence is a type.** A backend over a medium with no listing operation cannot
  answer and must not guess — a caller that needs a complete list degrades to being told the namespaces
  explicitly. It is specifically NOT implemented as "the namespaces `createStore` happened to be called
  with this session": that is a lower bound wearing an answer's clothes, and a traversal built on it
  silently skips whatever no plugin has touched. Files are excluded — they are their own axis with
  their own enumeration (`FileStore.list`), not a namespace among the document stores. A namespace
  holding no documents may be omitted, and results are sorted so a diff of two backends is stable.

  Implemented by every backend, each of which reaches it differently:

  - **filesystem** — a directory is a namespace when it _directly_ holds at least one document. A
    content test, not a name test: `.data` is a shared root and anything may put a directory there, so
    naming exclusions would mean this backend carrying a list of other packages' directories. Falling
    out of "directly": a plugin's working state and a nested partition root are both excluded because
    neither holds documents of its own, which is true regardless of who created them.
  - **sqlite** — via a new `namespace_registry` table. The table name is derived by replacing every
    character outside `[A-Za-z0-9]` with `_`, which is not invertible (`a-b` and `a_b` both give
    `a_b_store`), so `sqlite_master` alone cannot answer. Databases written before the registry existed
    are backfilled on read by stripping the suffix — exact for any namespace whose characters survived
    the derivation, and self-correcting for the rest once their plugin calls `createStore` again.
  - **browser** — one IndexedDB database per namespace, so `indexedDB.databases()` is the enumeration.
    Where that API is missing (older Firefox) it throws rather than falling back to the namespaces
    opened this session, which would silently under-report.
  - **google-drive** — one folder listing under the root, excluding the blob folder.
  - **profiles** — the namespaces the CURRENT principal would actually read. Routing is per namespace,
    so candidates are gathered from every partition the principal can reach and each is kept only if
    its own route sends it to a partition that really holds it; listing the union unfiltered would
    report another profile's isolated namespace as present, which is what partitioning exists to
    prevent.
  - **CachingStorageBackend** — forwards only when the wrapped backend has it, assigned per instance so
    `'namespaces' in backend` stays truthful. A decorator that always declared the method would answer
    for backends that cannot, turning a degradable capability into a runtime failure.

- **Breaking (optional service).** `WatchVisibility.visible` takes a `VisibilityQuery` object and is
  consulted for **every** notification kind.

  The predicate could not see the `kind` it was deciding about, so a consumer could not express a per-kind
  delivery policy — the thing a partitioned deployment actually needs, since routing a namespace and
  addressing a fact to a recipient are different policies over the same stream. It could not see `kind`
  because the caller had already gated on it: `frontend-web`'s firehose consulted the predicate only for an
  `ItemChange` carrying a principal, which left every plugin-defined kind fanned out to every connection
  with no hook capable of stopping it. Harmless on the in-process bus, where one process is one user; wrong
  the moment a distributed `Notifier` bridges an addressed fact in from another instance, which these docs
  explicitly invite.

  So the gate is gone and the judgement moved behind the interface. A frontend hands over everything it
  knows and takes no position on policy; an implementation decides which kinds it filters and **fails
  open** on anything it cannot route.

  ```ts
  interface VisibilityQuery {
    viewer:     Principal;              // the connection asking
    kind:       keyof Notifications;    // NEW — selects which policy applies; open at runtime
    namespace?: string;                 // now optional: a kind may address no item
    id?:        string;
    origin?:    Principal;              // was the 4th positional param
  }

  visible(q: VisibilityQuery): boolean;
  ```

  An object rather than a fifth positional parameter because `kind`/`namespace`/`id` are three adjacent
  strings around two `Principal`s — an ordering an implementation could get wrong silently.

  No behaviour change. The profiles backend has exactly one policy, partition routing, which is meaningful
  only for an item-addressed change with an owner; it returns `true` when `namespace`, `id` or `origin` is
  absent, which is precisely what the caller's kind gate used to do. The filtered set and every answer are
  identical.

  Migration: a `WatchVisibility` implementation destructures the query instead of reading four positionals,
  and must fail open on kinds it has no policy for — it will now be asked about all of them.

## 0.4.2

### Patch Changes

- One shared contract for the `plugin` and `provider` tools, and named result shapes that can be augmented.

  Both tools have a node and a browser implementation, and each declared its own `ToolContracts` arm. A registry key is registered by declaration merging, so two declarations are legal only while identical — these were not, and `buildMatbotToolsDts` never read the Program's diagnostics, so one won on file order and its shape was emitted as the contract. In any tree containing `plugins/`, the browser shapes won, and node's generated code was graded against them: the check loop rejected `providers[].hasCredentials` (what node returns) and accepted `providers[].hasKey` (`undefined` at runtime).

  Both now declare `PluginToolContract` / `ProviderToolContract` from plugin-api. Node's names win, so the browser tool renames `hasKey` → `hasCredentials`, `adapter` → `module`, `ProviderRow` → `ProviderSummary`, and takes `ModelParameters` for `parameters`. `FailedPlugin` moves from core to plugin-api (still re-exported from core). Result shapes are named, exported interfaces, so a host overriding a builtin tool can augment them instead of being unable to describe its own return.

  Duplicate registry declarations are now reported rather than silently resolved.

## 0.4.1

### Patch Changes

- `CompletionRequest.parameters` and `SingleTurnRequest.parameters` are restored, and no longer
  `@deprecated`. The 0.4.0 removal argued that model parameters belong in the provider profile; that is
  right for durable model properties and wrong for transient per-call behaviour, where the alternative is a
  near-duplicate profile in global config for one differing field. Behaviour is unchanged from 0.3.x:
  shallow-merged over the profile's own `parameters` (request wins), forwarded verbatim by `singleTurn`.

### Minor Changes

- API surface reduction ahead of a stable line: the root now answers one question — what does a plugin need
  in order to be a plugin?

  **Breaking**

  - Host boot assembly moved to the `@matatbread/matbot-plugin-api/host` subpath: `installPrincipalCarrier`,
    `enterPrincipal`, `createConstantPrincipalCarrier`, `installUsageCarrier`, `createSerialUsageCarrier`,
    `recordUsage`, `currentUsageSink`, `withUsageScope`, `contextSwitch`, `onContextQuiesce`,
    `flushIfQuiescent`, `unifyServices`, `forwardingProxy`, `makeSwappable`, `createMountTable`,
    `singleTurnRequest`, `HookRegistry`, `createBroadcaster`, `subscribable`, `createNotifier`,
    `scopedNotifier`, and the types `SwapFn`, `MountTable`, `PrincipalCarrier`, `UsageCarrier`,
    `Subscribable`, `Broadcaster`, `Routed`, `RoutedFilter`. No plugin in the matbot repo imported any of
    them. `@matatbread/matbot-core` re-exports the whole subpath, so a host depending on core is unaffected.
    Three subsystems keep their author-facing half at the root: `runAs`/`currentPrincipal`/
    `tryCurrentPrincipal`, the `Notifier` type with `notifyingStore` and the two kinds, and
    `Mounted`/`MountConsumeOptions`/`MountedMachine`.
  - `MatbotRuntime.hooks` is typed `HookRegistrar` (`register` + `removeByPlugin`) rather than the
    `HookRegistry` class, which also carried the host's dispatch surface.
  - `Session.contexts` removed — required, written in three places, read nowhere. Old data keeps it as an
    excess property.
  - `CompletionRequest.parameters` / `SingleTurnRequest.parameters` removed. Both were `@deprecated`; no
    caller set them. **Reverted in 0.4.1 — do not act on this.**
  - `PLUGIN_API_VERSION` is `'0.4'`, and now means this package's `major.minor`. The gate is unchanged
    (major must match; a newer declared minor warns), so a plugin declaring `'0.1'` still loads.

  **Other**

  - `PipelineEvent` splits into `TurnEvent | SessionEvent`, making `idle`'s absent `traceId` a fact of the
    types rather than a comment. Both remain reachable through `PipelineEvent`.
  - New session helpers `foldOntoUserTurn` / `lastUserIndex`, and `bindPluginOps` for a `ToolContext`'s
    plugin ops.
  - `services.mounted.observe`'s `signal` is now optional-as-convenience: the host binds every
    plugin-scoped interest to that plugin's load extent, so an interest cannot outlive its owner.
  - `ToolContract`'s phantom fields use non-exported `unique symbol` keys, making the type uninhabitable.
  - `unifyServices` no longer traps `has`; `'Foo' in services` is structural.
  - `types.ts` is a barrel over `types/` (one file per domain). Every exported name and declaration is
    unchanged.

## 0.3.10

### Patch Changes

- Tool media, per-provider round ceiling, and recovery from a truncated tool call.

  - `model-content` ToolEvent: a tool can hand the model an image, PDF or audio clip to look at. Pinned
    after the tool message it answers, carried for the rest of the turn, never persisted.
  - `document` converts natively for Anthropic (base64 PDF, decoded `text/*`) and Gemini (`inlineData`,
    which also covers audio) instead of degrading to a text placeholder in every adapter.
  - `ProviderConfig.maxRounds`: a per-profile ceiling on tool rounds per turn. Replaces the removed
    `ProviderConfig.fallback`, which was declared, parsed, and read by nothing.
  - A tool call cut off mid-arguments is answered with an error result instead of throwing, so the model
    self-corrects; a response cut short is recorded as an LLM-invisible `matbot-truncation` marker.
  - Fixes: `complete()` folds usage events instead of last-event-wins; `followup` no longer runs after an
    aborted or errored turn; a `toolcall` abort commits the turn; `FilesystemStore` escapes store ids
    that are not filename-safe rather than rejecting them; the anthropic adapter no longer emits adjacent
    same-role messages; openai-compat terminates a stream with exactly one `done`.

## 0.3.9

## 0.3.8

### Patch Changes

- **`StoreQuery.immutable`** — the caller's promise not to mutate the documents a query returns,
  freeing a backend to hand back shared instances rather than freshly-materialised ones. A pure
  optimisation hint: a backend may ignore it and nothing changes, so it is never load-bearing for
  correctness. Set it only where the promise is kept — a read-modify-write path (pull a page, edit a
  document, `cas` it back) must not, since the instance it edits may be one another caller is still
  reading.

- **Breaking: the pre-bus `StoreChange` envelope is removed from `types.ts`.** The self-describing
  shape the partitioned CRUD streams passed around is superseded by `ItemChange` on the bus, which
  carries the same `namespace`/`id`/`operation`/`detail` plus attribution and ownership. Nothing reads
  the old envelope any more.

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

## 0.3.7

## 0.3.5

### Patch Changes

- 3e662d0: Mid-turn steering: a submission arriving while a turn runs can now **interrupt** it.

  - **API gaps filled.** `SubmitOpenOpts` gains `mode: 'queue' | 'interrupt' | 'auto'` (default `queue`,
    backward-compatible). `interrupt` stops the running turn — keeping its committed partial work (the
    agentic loop already commits coherently on abort, so no dangling tool-call) — and runs the new
    message next with a "keep going, noting the above" nudge, rather than waiting for the turn boundary.
    The decision is made inside the runner, synchronously against the running state, so an interrupt can
    never land on a later turn.
  - **New optional service `SteeringPolicy`** (`MatbotServices`): under `mode: 'auto'`, its `classify`
    (regex / semantic / LLM — not assumed to be an LLM) decides queue vs interrupt; its `nudge` supplies
    the continuation nudge. Both members optional; absent ⇒ host defaults (`DEFAULT_STEERING_POLICY`,
    `interrupt`, and a built-in nudge).
  - **New `PipelineEvent` variant `steer`** — announces an interrupt so a frontend places the new bubble
    and reads the imminent `aborted` (reason `'steer'`) as a yield, not a dead-end.
  - **Interrupted tool results are reframed.** A tool that errors while the turn is aborted (a steer, a
    cancel) no longer leaks the raw abort reason (`"Error: steer"`) into its result — the runner records a
    neutral "interrupted before completion" message, so a steer's continuation turn reads a clear signal
    and doesn't reflexively re-run a side-effecting tool.
  - **Optional (frontend/web).** `POST /sessions/:id/submit` accepts `mode`, defaulting to `auto` — the
    web frontend opts into steering (interrupt-by-default with no policy registered). Other frontends are
    unchanged (runner default `queue`). The web UI renders the `steer` event as its user bubble live, and
    no longer re-renders the session from the interrupted turn's `aborted` snapshot (which lacked the
    not-yet-persisted steer message and wiped the live bubble until a manual refresh).

- Screen-phase classifier racing: a `screen` hook can race a verdict against the turn instead of gating the first token on it.

  - **API gaps filled.** `ScreenResult.deferred` — a new `DeferredScreen { claim(): DeferredCorrection | undefined }`
    lets a `screen` hook start expensive work (e.g. a classifier judging the user message) concurrently and
    return immediately, handing the runner a poll handle instead of blocking. The runner polls `claim()` —
    synchronously, never awaited — before each provider call, on every stream event, and just before commit;
    the first time it returns a correction, the runner **discards the uncommitted in-progress response and
    re-runs the loop with the correction folded in** (an in-situ redo: no store pop, no retraction marker).
    The mid-stream poll runs before each event is emitted, so a verdict faster than time-to-first-token is
    caught before any token reaches the frontend; a slower one aborts the in-flight provider request (a
    per-call `AbortController` linked to the turn signal) to stop backend generation. `claim()` is
    exactly-once, so a hook coordinates the in-situ path with its own post-commit fallback.
  - **`DeferredCorrection { ephemeral?, durable? }` and `FollowupResult.retractAndRerun.durable`.** A claimed
    correction — and a post-commit retract — can carry `durable` blocks folded onto the turn's user message
    (persisted, `origin: 'robo'`, carried live as a `robo-user` event) as well as, or instead of, `ephemeral`
    tail-fold blocks, so a durable-context correction keeps its persistence even when the verdict lands
    mid-turn or post-commit. `retractAndRerun.context` is correspondingly optional.
  - **Optional (triggers).** The user-phase classifier now races the turn instead of blocking the first token:
    `screen` kicks off classify+dispatch concurrently and hands the runner a `DeferredScreen`, and the
    correction is delivered on whichever path wins — a pre-first-token grace inject, the runner's in-situ
    restart, or the post-commit `followup` retract (`contextual` fires fold durably, `ephemeral` fires
    tail-fold, on all three). This removes the classifier round-trip from the critical path of the ~90% of
    turns where nothing fires. New `classifierGraceMs` setting (default `0`): `0` is a pure race (no added
    latency); a positive value holds the first token up to that long so a fast classifier injects cleanly
    before generation — one knob spanning fully-responsive to fully-clean. Raced verdicts are traced by a
    `user-insitu-fired` (clean path) or `user-retract-fired` (post-commit) marker.

- 86fd3fe: Shared-item live watch: an owner's edit to an item shared **into** another profile now reaches the
  sharee's live view, and every partitioned CRUD stream is unified behind one self-describing change envelope.

  - **API gaps filled.** New `StoreChange` (plugin-api) — `{ operation: 'saved' | 'deleted'; namespace; id;
detail? }`, the payload half of a `Routed` event. It is the generic, self-describing shape every
    partitioned stream now emits (files, skills, future partitioned stores), carrying its own **routing**
    namespace (`'files'` / `'skills'` / a document namespace — not a file's content sub-namespace, which
    rides in `detail`) and item id. This is exactly what a per-connection visibility filter needs, so the
    frontend firehose no longer hardcodes a per-stream routing namespace.
  - **Breaking (optional service).** `WatchVisibility.visible` gains an `id` parameter —
    `visible(viewer, namespace, id, origin)` — and `watchFiles` now yields `Routed<StoreChange>` (was
    `Routed<FileEvent>`). `SkillManager.watch` yields `Routed<StoreChange>` (the bespoke `SkillEvent` type is
    removed). Only consumers of these newer surfaces (the profiles backend, the web firehose) are affected.
  - **Optional (storage-profiles).** `visible` now returns true not only when viewer and origin route the
    namespace to the same partition, but also when the item is **shared into** the viewer's partition — so an
    owner editing a shared-in item is seen live by every sharee, closing the live-update regression profiles
    introduced. Backed by a per-`(partition, namespace)` shared-in id-set built eagerly at open() (scanning
    partitions for symlinks) and maintained on every `share`/`unshare`, so `visible` stays synchronous with no
    `fs` stat on the hot per-connection path.
  - **Optional (frontend/web).** The `/events` firehose feeds `visible` straight from each self-describing
    `StoreChange` (no per-stream namespace constant); the in-process and HTTP transports both normalise file
    and skill events to the same `StoreChange` shape so the UI reads one shape whichever transport is live.

## 0.3.4

### Patch Changes

- c3a1b00: New branded `ReadOnlyError` (`readOnlyError()` factory + `isReadOnlyError()` guard, alongside the other
  brand-based typed errors) for a `Store` write rejected because the current principal does not own the
  item — e.g. a session shared read-only from another profile's partition.

  The turn pump now catches it around the persist-at-turn-start write in `SessionRunner`: a read-only
  rejection is surfaced as a per-turn `error` event and the submission is dropped, instead of escaping the
  detached pump and crashing the host. Any other write failure stays fatal as before. Detection uses the
  brand guard, never `instanceof`, so it holds across a skewed/duplicated plugin-api install.

## 0.3.3

### Patch Changes

- Native Google Gemini provider + provider-agnostic round-trip metadata.

  - New `@matatbread/matbot-provider-google`: one `module:`, two wire formats chosen by endpoint path — native `generateContent` adapter, or the openai-compat adapter in `gemini` mode. Thought-signature round-trip, foreign/unsignable tool calls degraded to text context notes (not elided), and tool schemas sanitized to Gemini's strict OpenAPI subset.
  - `plugin-api`/`core`: replaced the tool-call `signature?: string` with an augmentable `meta?: ProviderMeta`. Providers declare their own namespaced slice from their own module, so core carries round-trip metadata opaquely and never changes when a provider adds its own.
  - `openai-compat`: opt-in `gemini` mode (thought-signature round-trip via `extra_content.google.thought_signature` + foreign-call degradation); homes the `ProviderMeta.google` augmentation.
  - `tool-router`: order the working set by adoption (first-seen) so it grows append-only, keeping the tools prefix byte-stable for prompt caching.

## 0.3.2

### Patch Changes

- Typed, self-repairing codegen pipeline: ToolProxy trailing catch-all overload (sound `ReturnType`, better bad-call errors, dynamic union dispatch); one worker-hosted checker in tool-types with annotated diagnostics and a structural cast gate (no main-thread block, no fallback); skills_compiler embeds the tool-contract dts in every prompt, threads the interactive prompt channel into demonstrations, distils honestly, verifies installs, and repairs over 4 passes; function-tools enforces lambda's one-argument convention.

## 0.2.9

## 0.2.8

### Patch Changes

- Patch release.

## 0.2.7

## 0.2.6

### Patch Changes

- Thread the `ToolEvent<Result>` generic through the producer side and add per-call result discrimination for multi-action tools. `ToolExecutor<R>` / `Tool<R>` now carry the result type at the source; a tool declares it once by augmenting `ToolContracts` (the executor binds via `ToolExecutor<ToolResultOf<'name'>>`, so the two can't drift). Multi-action tools register a union of `ToolContract<Result, Args>` arms, and `invokeTool` narrows the result by the params it's called with. Type-level only — no behaviour change.

## 0.2.4

## 0.2.3

## 0.2.2

## 0.2.1

## 0.2.0

## 0.1.8

### Patch Changes

- 4891bf7: fix: prevent (and survive) duplicate plugin-api/core copies splitting the principal carrier

  Two layers of fix for the "No PrincipalCarrier installed" failure seen when a published
  install ends up with two physical copies of the host singletons:

  - **Caret dependency ranges.** Inter-package and peer deps were published as exact pins
    (`workspace:*` → `0.1.7`), so any version skew (e.g. an in-place CLI upgrade over an older
    tree) forced npm to nest a second copy of `plugin-api`/`core` — which `npm dedupe` cannot
    merge across exact-but-different requirements. They now publish as caret (`workspace:^` →
    `^0.1.7`), so a single highest copy satisfies the whole tree.

  - **Process-global principal carrier.** The carrier was a module-level `let`, so two copies of
    `plugin-api` each had their own — the host installed into one, a plugin read the other, and
    every principal read threw. It now lives on `globalThis` under `Symbol.for(...)`, so all
    copies share the single carrier the host installs at boot. Deduping is still preferred; this
    makes duplication harmless rather than fatal.

## 0.1.7

## 0.1.6

## 0.1.5

## 0.1.4

## 0.1.3

## 0.1.2

## 0.1.1
