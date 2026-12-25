# Services

How plugins offer services to one another, how a service can be swapped while matbot runs, and how a session is written safely from outside its turns. For using services, see [SERVICES.md](../SERVICES.md). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Open-registry augmentation

**Six extension points, one technique** — the most distinctive thing about matbot's API, and previously explained five times in five places. Each is an empty (or near-empty) interface in `plugin-api` that a package adds a key to via `declare module`; declaration merging accumulates every loaded plugin's contribution, so `plugin-api` never changes and never learns that the package exists. Helper types derive the real shapes from the merged registry.

| Registry | Key | Value | Home |
|---|---|---|---|
| `MatbotServices` | interface name | `Foo?: Foo` | `plugin.ts` |
| `ToolContracts` | tool name | `ToolContract<Result, Params>` arms | `types/tools.ts` |
| `Notifications` | `<package-name>#<InterfaceName>` | the notification shape | `notify.ts` |
| `MarkerData` | marker creator | the `data` shape | `types/messages.ts` |
| `ProviderMeta` | the package's namespace | its round-trip state | `types/provider.ts` |
| `SessionTypes` | tool name | what the session being checked holds, for that tool | `types/tools.ts` |

`SessionTypes` is the one a package does not augment itself: its tool's `sessionType(session)` answers, and
the checker augments it under that tool's name for one check made on a session's behalf (`function-tools`'
`sessionContext`), so a tool fills its own key and no other. Otherwise it is the same technique, and a check
made for no session sees it empty — the "absence is a type" consequence below.

Four consequences follow from the technique, and account for most of the per-registry rules stated elsewhere in this document:

1. **The key is the type's identity** — there is no runtime type information at these boundaries, so the string *is* the erasure-time stand-in. Name it after the thing, never a role. `Notifications` qualifies with a package name because a `kind` is globally scoped and an importer cannot rename it out of a collision.
2. **Open at runtime** — a plugin this build never compiled against, or a bridged remote, can contribute a key. Always `default` a `switch`; exhaustiveness checking over these is unsound.
3. **Absence is a type** — `?:` is the whole mechanism by which "may not be loaded" reaches a call site. Degrade; never fall back to loading it (*Discovery vs. direct dependency*).
4. **Unregistered ⇒ loose, not broken** — an unknown tool name yields `unknown`, an unregistered marker creator `data: unknown`. Base types stay permissive so the unions still work.

The author-facing version is `docs/DEVELOPING.md` *Open-registry augmentation*; each of the six declarations points at it rather than restating it.


## Service registry

`MatbotMachine` is the runtime environment passed to every plugin's `setup()` — the intersection `MatbotServices & MatbotRuntime`. **`MatbotRuntime`** is the fixed plumbing (hooks, tools, singleTurn, settings, sessions, createStore, and the registry API itself): always present, never registerable. **`MatbotServices`** is the registry bucket — the services keyed by interface name (`StorageBackend?`, `Vault`, `KnowledgeIndex`, plus whatever plugins augment in). It is the surface third-party plugins augment, and its keys less the derived ones (*A derived key is named, not registered*, below) are what `register` takes, so `register('hooks', …)` and `register('FileStore', …)` are *type errors*. Optional services are advertised with `register` and consumed as **members** — one access surface:

```ts
// Providing:
await services.register('McpRemoteService', new RemoteMcpManager(store));

// Consuming:
services.McpRemoteService?.add(...);
```

Type safety via augmentation:
```ts
declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    McpRemoteService?: McpRemoteService;
  }
}
```

**Key is the interface name — no translation.** The registry holds interfaces; the string is the erasure-time stand-in for type identity. Name the key exactly after the interface it carries.

**Two implementations of one interface?** Alias, don't invent role names:
```ts
type SessionStore = Store<Session>;
type ScratchStore = Store<Session>;
```

**Swappable core members** (`StorageBackend`, `KnowledgeIndex`, `Vault`, `Notifier`; `PermissionGate` reverts the same way but is read per access rather than through a proxy — see *Permission gates*) use `register` to swap live impls behind capture-safe forwarding proxies. A captured reference keeps resolving to the current impl. On `unregister` (i.e. when the providing plugin is unloaded) a swap-member **reverts to the host's captured boot default** rather than dangling on the gone impl — the app decides its own base services (the CLI: the filesystem backend; the browser: IndexedDB + OPFS), and the registry only remembers and restores them. The host's boot default is captured **before** any storage-plugin pre-scan, so a config-supplied backend never poses as the base; a pre-scanned backend is recorded as plugin-owned, so unloading its plugin reverts to that base.

**What core supplies is said once, in `CoreMatbotImpls`.** `register(key, value)` takes an
`ImplementationOf<key>`: the service's contract, less the members `CoreMatbotImpls` lists for that key, each
still type-checked if present. A consumer sees the whole contract. The member is supplied in the key's
swap proxy (`supplyingProxy`), over the implementation in force, so it follows a swap and a store that has the
member answers it itself. Today the one member is `FileStore.query`: `queryByListing` lists and queries in memory, as a backend that cannot search
answers `Store.query`, and a store whose medium can search implements it. `CoreMatbotImpls` is a `type`, so
no plugin can add to it, and `CoreSupplies` makes core's side of it total. Nothing else in a contract is
optional to an implementer for core's sake, and nothing is cast to make it so. A file store is written as an
`ImplementationOf<'FileStore'>` — named for its interface, not for a role it may never play —
and `StorageBackend.fileStore` is typed so: a consumer reaches it through `services.FileStore`.

**A derived key is named, not registered.** `FileStore` is the file area of the `StorageBackend` in force:
it changes only when the backend does, since files and documents are one system of record, and registering
a file area on its own would split it (and walk round a partitioning backend's `FilePartition`). Session media
is files in it too, under the namespace `session-media` (see Media): media that belongs on another medium is
the backend's to route, by namespace. It is a key so the interface has a name: for
`ImplementationOf`, for `mounted.observe` (a backend swap or an invalidation remounts it too) and for
`registeredBy` (its holder is the backend's). `DerivedKeys` (plugin-api) says which keys are derived and
what each follows; it is a `type`, kept at run time by `DERIVED_KEYS` (core's `machine/host-machine.ts`), which it types. `register`
takes a `RegistrableKey`, every key but a derived one, and refuses one cast past that.

**A plugin's unload withdraws its own registration, not the key.** The registry holds one value per key, but core remembers each plugin's registration in order, for every key. Withdrawing the current one reinstates the one it displaced; withdrawing a displaced one changes nothing; only the last one out reverts to the host (above). It was `unregister(key)`, which removed whatever was current, so where plugins stack by capturing what they displace (`ts-validation` over `json-validation`, a gate over a gate), unloading the one underneath took the one on top with it. `StorageBackend` is the exception on one side only: a displaced backend was closed by the swap, so withdrawing the live one reverts to the host's — but withdrawing a displaced one still leaves the live one alone.

**Who holds a key is reported, not inferred** (`services.registeredBy(key)`: the plugin, `'host'`, or
nothing). The holder is the registration whose value is the one in force, found by identity in the per-key
record above. The storage pre-scan's backend has no registration (it was opened before the loader knew the
plugin), so it is matched against the pre-scanned backend; anything else matching no plugin's registration
is the host's (its boot values, its seeds, an embedder's direct `register`). It reports what is IN FORCE, so a
staged `StorageBackend` swap is not reported until it lands. It exists because the record was there and
said nowhere: `plugin list` badged every plugin that had ever registered a key, so a storage plugin opened at
startup and then displaced looked exactly like the one serving, and a model asked which backend was in use
guessed from file timestamps. `plugin list` now puts a key in `types` only while that plugin holds it and
lists the rest as `displaced`; `about_matbot` reports every service in force and its plugin, the swap-members
and the registry's keys alike. A plain `Object.keys(services)` cannot: the services object resolves registry
keys through `get`, and lists only its own members. `registeredBy` is optional on `MatbotRuntime`, absent
from a host before 0.5.4.

**Tools draw the line at the host.** A tool name holds one tool, and a plugin's tool that displaced the
host's own (`plugin`, `provider`, a core tool — anything registered with no `pluginName`) is withdrawn back
to it, by `remove` or the plugin's unload. A plugin's tool that displaced *another plugin's* is not: that one
is replaced, not suspended. Plugins come and go independently — Y is installed over X, then X is removed —
so a stack would reinstate what nobody has loaded; what the host put there lasts as long as the machine,
which is the same line the swap-members' boot defaults draw. A tool's own fields are copied with their
accessors (`copyTool`), so a description built when read stays live through the host's wrappers.

**A reference captured from the registry is hard.** Unloading its provider changes what the registry resolves, not what a plugin already holds, so an object that outlives its plugin is that provider's to answer for — by failing with "service no longer active", not by working on half-torn-down state. Resolution through the registry is dynamic, so the removal of a dependency can only be relied on dynamically; nothing static can see it coming. A dependency that must hold is a real `package.json` import, which loads and unloads the two as a unit (*Discovery vs. direct dependency*).

### Context switch & the deferred StorageBackend swap

`StorageBackend` is the system of record: swapping it under a running turn would split a compare-and-swap across two backends. So `register('StorageBackend', …)` (and its `unregister` revert) is **deferred**, not immediate — it stages a last-write-wins pending slot and applies it at the next **quiescent edge** (nothing holding the machine — in practice, the pump's queue drained). The other swap-members (`KnowledgeIndex`, `Vault`) repoint immediately.

A **context switch** is the machine analogue of an OS one — "page in pending machine state, then set the owner." Two primitives, one per half: `runAs(principal, fn)` sets the owner (the principal carrier stays a pure identity primitive), and `machineBusy(fn)` holds the machine, running host-registered flushers (`onContextQuiesce`) at the release edge. `contextSwitch(principal, fn)` is simply both, for an operation that is both. The hold is a *wrapper*, never a `begin`/`end` pair: it releases on every exit including a throw, and a stranded counter is unrecoverable — every later flush would no-op forever, with no symptom but a deferred mutation that never happens.

**Scheduling edge work is one call.** `onContextQuiesce` registers *and announces*, so the barrier engages and the edge is guaranteed to arrive — a one-shot is `onContextQuiesce(un => { un(); work() })` (the closure holds the work; no pending flag), and a standing flusher is the same without the `un()`, which then MUST be idempotent since it runs at every edge. Repeated announcements that should collapse into **one** apply — the host's staged `StorageBackend` swap, a dirty mount key — use `scheduleAtEdge(work)`, a guarded one-shot: the guard coalesces the stagings and the work reads a last-write-wins slot, so three registers before an edge install one backend rather than three in turn. Continuous delivery is a *standing registration*, never a callback re-registering itself — registering means "I have work now", so a self-re-registering callback would announce fresh work from inside the sweep answering the last lot and re-enter forever; there is no independent clock to wait for. `onContextQuiesce` is a *subscription* (ask twice, run twice — each call carries its own work); `scheduleAtEdge` is a *dirty flag* (poke it N times, run once, reading a slot at fire time). `flushIfQuiescent` is private: announcing is what registering does, so exposing "force an edge" only offered callers a way to reason about firing that they should not need. Registering also schedules its own edge attempt on a microtask, never inline: a callback must not run before the statement registering it has returned.

**A flusher may suspend the edge.** `onContextQuiesce` takes `(un) => void | Promise<void>`; returning a promise makes the edge *wait*. Flushers are invoked in registration order and then settle together; the synchronous prefix runs inline, so synchronous work registered on an idle machine is in effect by the time the sweep returns. The host's own staged swap and mount flush are the exception: `scheduleAtEdge(…, { last: true })` runs them once the others have settled, still inside the barrier, because a flusher still reading the outgoing backend (a copy's final pass) must not have it closed under it. Serialising flushers against *each other* is deliberately not done — it would remove one source of concurrent mutation and leave every other, at the price of every flusher waiting on the slowest.

**The edge is a barrier, not a counter — for liveness, not for coherence.** `machineBusy` waits for staged work to land before taking the hold, so a flusher runs with the machine to itself for its whole extent (an entrant can no longer walk in through a flusher's `await`). The reason is *not* CAS coherence: that belongs to `mediumGuard`, which fails a write whose read came from another backend on the version stamp, and to the `Store`'s own CAS — contention over a service is the service's to resolve. It is that **a counter cannot force `depth` to reach zero**. Under continuously overlapping holds — several sessions on a busy server, each pump holding across its own queue — the edge never arrives, and a staged swap that never applies and a remount that is never announced are both failures with no symptom. Barring entry is the only way to make the drain reachable.

The wait lives *inside* `machineBusy` rather than at the call site, for the reason `runAs` is ambient and a mount interest is bound to its plugin's load extent: spelled outside, a second caller who omits it gets no error and no symptom, just work that stops landing. It is **bounded** (one constant, then it proceeds with a warning), because a counter cannot distinguish a nested entrant from a concurrent one — an LLM reaching a matbot HTTP endpoint through its own `http`/`bash` tool is inside its own turn's hold, and would otherwise wait on a drain that includes itself. Telling the two apart needs a hold-identity carrier and the platform split that implies; the bound degrades to the pre-barrier behaviour instead of hanging. `quiesced()` remains for an operation that needs deferred work complete without holding the machine; the pump no longer calls it.

**What holds the machine is the operation, not the turn.** The pump holds it across its **whole queue** and `runAs`es per item, because the pump's own store work does not stop at a turn's end: it reads the committed document back for `followup`, appends markers to it, rewrites it for a retract, and persists the next turn's user message before that turn opens. A per-turn hold declared all of that idle — six edges fell inside one two-turn queue — so a mutation could land in precisely the gap the deferral exists to close. The queue draining is the real boundary, and it is the one accounting already flushes at, for the same stated reason: "the end of a turn" is not a moment anything can be totalled or swapped at. Entry points that *receive* work without performing it — a web request holding an SSE stream open, a telegram message — stay `runAs` and are deliberately not busy; counting them would mean the machine never reaches an edge at all.

### Session writes (`SessionRunner.write`)

A turn works on an in-memory copy of its session and writes it back whole when it ends, so a write landing mid-turn is silently undone. Session writes used to wait for the machine edge, which waits for **every** turn on the machine rather than the one holding that session: a rename raised a machine-wide barrier, a long parallel turn or an in-process job held back every session's writes, and the admit bound fired for work that was never machine-wide. A session write is not machine work. **The runner is each session's one writer**: `SessionRunner.write(sessionId, attempt, lost)` runs `attempt` between that session's turns (`drainWrites`, at the top of the pump's loop, before the next turn reads), in arrival order, and no turn of the session starts until it is done. Other sessions' turns do not delay it. With no turn to wait for it runs at once — as the pump, so a submission arriving meanwhile queues behind it instead of reading under it.

**"Nothing is written mid-turn" is not the invariant; "the runner owns the session exclusively" is.**
Several writes during one turn are fine as long as the runner knows about all of them, and one case needs
it: a parallel turn's write-back is a *completed* turn, not a partial one, so it is placed in the store as it
settles (`placeNow`) rather than waiting for the running turn's next round boundary — which a turn parked
in one long tool call never reaches, leaving a finished reply in no store, no replay and no stream. The
span goes on `merges` as well, so the running turn takes it into its own in-memory session and its
whole-document write-back carries it instead of erasing it; `end` does a final `interject` pull, being the
funnel every exit passes through, for the turn that is aborted inside that same tool call and so reaches
no further boundary. The three placement paths — `placeNow`, `interjectInto`, `drainMerges` — are mutually
idempotent on its head's message id, and exactly one announces `merged`. A detached turn is the same parallel turn, placed the
same way; its anchor, and that of a parallel turn cut at a head since detached, is whichever turn runs when it
settles (turns.md, *Detach*). The turn's own partial output is
a different thing and stays unpersisted: it is genuinely incomplete, and a crash must not commit half a
turn.

**What crosses back is the turn's whole settled span**, not its final text: the submission (with the
framing block subtracted, but any `durable` fold a `contextual` trigger made KEPT), then every message the
turn produced — thinking, tool calls, their results, its markers, a retraction and the redo that
superseded it, a `followup` resubmit's robo turn. The session is the only record once the live stream is
gone, and one holding the answer alone makes a tool call a parallel turn genuinely made unrecoverable:
`determine_provenance` finds no invocation and reads a truthful report as fabricated. It is read after the
nested runner idles, so it is what that turn's own hooks settled on rather than its first draft, and it is
trimmed to the last point at which every tool-call has its result (`closedSpan`) — an unpaired call placed
into shared history is not valid wire for any provider and would break every later turn. Thinking rides
along persisted but unsubmitted (every adapter elides a historical block) and a foreign round-trip token
is the adapters' to drop by `providerName`, so none of this depends on which provider ran the turn.

**A span is anchored on the head its OWN copy was cut at**, captured at submit and carried on the reply —
never on the session's current head. The two differ exactly where it matters: a parallel turn submitted
*during* a turn's `followup` ran on a copy that INCLUDED that finished turn, so its span belongs after it,
and the current head would put it in front of the very history it answered. A reply with no head of its
own belongs at the tail, which is the pump's to append and must wait for it — appended early it would
become the session's last user message, which is the turn a redo re-runs.

**The corollary is that post-commit writes compare.** `followup`'s marker append and its retract rewrite
were whole-document `set`s built from the session the hooks were handed before they ran, justified by the
pump being the only writer once a turn has committed. It no longer is, so both CAS against that snapshot
and rebuild from `current` if it moved, and the retraction enqueues its redo only if the write landed.
Rebuilding is safe because every landmark they use is "the last user message", which a pair placed ahead
of it does not move. They CAS rather than re-read because a re-read costs a round trip per turn and
consumes the next `store.get`, which is a thing a test legitimately holds.

**Ordering, not a lock — and CAS stays.** Nothing is held but the runner's own per-session state, the same map `status()` reads; there is no lock object, and nothing in `Session` or `Store`, which do not lock and must not (OPFS, IndexedDB, Drive). `attempt` still reads the document and compare-and-swaps it, and a lost CAS is read again (bounded). Within a process, writes of one session no longer race each other; the CAS still answers a writer outside the runner — another process on the same store, a swap `mediumGuard` refuses. Across processes this does nothing, any more than the edge did: a background job's process forwards over its channel instead.

**`deferred` says who may wait.** It is true when a turn of the session is in progress (or a redo is next), so the write waits for that turn — which may be the caller's own, so awaiting `done` then deadlocks. Callers say "queued" when deferred and report the real outcome otherwise. `done` never rejects; a write logs its own failures. The write never starts before `write()` returns, so an attempt may read what its caller set from `deferred`. At a boundary, writes go before parallel replies (a cut queued by the turn just ended drops through to the end, and would take a reply appended before it), and neither goes ahead of a redo.

The machine edge keeps what is machine-wide: the `StorageBackend` swap and the mount table. A write runs inside the pump's hold, so a staged swap never lands under one.

### The mount table (`services.mounted`)

A plugin reacts to a registry service (re)mounting or being unloaded through **`services.mounted`** — a `Mounted` whose one method, `observe({ key, replay?, signal?, onUnmount? }, handler)`, is keyed on the service it cares about. The host batches mount notifications to the **quiescent edge**: `register`/`unregister` mark a key dirty; the edge computes each key's net presence transition and **multicasts** to that key's subscribers. A reload (unregister+register before the edge) collapses to a single **remount**; an unregister not replaced by the edge is a **committed unload**, delivered to `onUnmount`. The contract guarantees only *eventual, ordered* delivery per key — **it says nothing about timing** (a register is not observably inline, nor pinned to a turn boundary). `StorageBackend`'s swap also lands at the edge (CAS coherence); other keys repoint immediately but still notify at the edge.

**The table is the in-process half; the bus is the other.** Each transition is *also* published as a
`RegistryChange` on the `services` registry (`name` = the `MatbotServices` key, a remount reading as
`added`) — because a swapped `StorageBackend` writes nothing, so `notifyingStore` announces nothing, and
every document in every namespace silently starts coming from somewhere else. No `ItemChange` can say
that: it addresses one item. It is published **after** that key's handlers settle and **whether or not
any exist** — the handlers are how the caches a remote reader queries *through* get rebuilt (announcing
first invites the stale read the announcement exists to end), and the interests map holds this process's
plugins, which says nothing about who is listening on the bus.

**Litmus — does a plugin need it?** Only if its `setup()` reads another service's *current state* to build cached/derived state. A pure map (no setup data; data arrives later as a tool call or hook) resolves its dependency per-invocation through the proxy/member and subscribes to nothing.

```ts
// cache the backend's documents; rebuild on every swap (initial load was in setup(), so no replay)
await manager.load();
services.mounted.observe({ key: 'StorageBackend' }, () => void manager.load());

// depend on a peer service that may arrive later; seed now if present (replay) and on each remount
services.mounted.observe({ key: 'SkillManager', replay: true }, m => seed(m));   // m.SkillManager narrowed present
```

**A service can be remounted without being replaced** (`mounted.invalidate(key)`): the same object, but
what it holds changed wholesale, so what was built from it must be built again. The case is a restore into
the live `StorageBackend` (`matbot-storage-copy`): it writes through the stores, each write announcing one
item, and nothing says "re-read everything" to a plugin that cached a namespace at setup. Re-registering
the backend could not say it: an identical register is a no-op (`swapStorage` compares), and a wrapper
would close the live backend and leave the registration the restoring plugin's, to be withdrawn at its
unload. It marks the key exactly as a register does, so the edge reads present→present and delivers a
remount — handlers and the bus — and an absent key nothing. Any plugin may call it, as it costs a rebuild
and handlers are already idempotent. Optional on `Mounted`, because a host must have an edge to deliver it
at: `createMountTable` offers it only when handed a scheduler, and a host from before 0.5.4 not at all, so a
caller says what needs a restart instead. It does not reach a background job's parent, whose channel
relays `ItemChange` only.

`replay` fires the handler on the next microtask against the current machine if the key is present (the deferred-dependency latch); handlers must be idempotent (a remount re-fires). A cacher that reads straight through a store proxy on each call (e.g. `persist-ki-bge`) needs no subscription — the proxy already follows the swap.

**An interest cannot outlive its owner.** The host binds every plugin-scoped `observe()` to that plugin's load extent, so `unloadPlugin` drops its interests with its tools and hooks. `signal` is therefore a *narrowing* option — "end this subscription earlier than my unload" (a per-session cache, a one-shot latch) — not the cleanup path. It was the cleanup path, and optional, which meant an author who omitted it left a live handler firing into a torn-down closure, one per reload generation, silently (the table logs and swallows a handler throw). Lifetime the host can know is the host's to enforce.

### Discovery vs. direct dependency

Registry is for **negotiation between independent parties** — consumer neither knows nor cares who provides a capability. Use `services.x` (with `?:` optional) only when absence is genuinely acceptable; degrade gracefully (`if (!services.x) return;`), no fallback.

When one plugin **specializes** another ("B *is* A, but broader"), that's an `extends` relationship — express it with a plain `import` + construct and hard `package.json` dependency. The moment you write `services.x ?? loadPlugin(x)`, the dependency isn't optional. **Offer loosely; depend tightly.**

A direct import is a **library**, not a running plugin: it runs the other plugin's module code, and neither registers it nor calls its `setup()`. So what a plugin exports for others works without its `setup()` and uses none of its running state, and an importer may hold the loaded plugin's module instance or one of its own, which the install layout decides and a reload can change. The contract is `docs/DEVELOPING.md` *The lifecycle contract*.


## Knowledge subsystem

`KnowledgeIndex` is a **core** service. Default: `LookupKnowledgeIndex` (in-memory, term frequency). `persist-ki-bge` replaces it with `Store<KnowledgeEntry>`-backed persistence + optional BGE reranker. `rumsfeld` registers `contextual_search` tool — the primary consumption path. `register('KnowledgeIndex', impl)` swaps at runtime.

