# Services

For plugin authors: what `setup()` is handed, and the services plugins offer one another. The design is [design/services.md](design/services.md).

## Services available in `setup()`

`setup(services)` receives a `MatbotMachine` — the intersection of two interfaces. **`MatbotRuntime`**
is the fixed plumbing that is always present and never registerable (`singleTurn`, `createStore`, the
`hooks`/`tools`/`systemContext`/`providers` registries, plugin lifecycle, the registry API itself).
**`MatbotServices`** is the bucket of services keyed by interface name — the surface third-party plugins
augment (`StorageBackend?`, `KnowledgeIndex`, `Vault`, plus what plugins add), and, less its one derived key
(`FileStore`, which follows `StorageBackend`), what `register` takes. Both are read through one member surface:

```ts
type MatbotMachine = MatbotServices & MatbotRuntime;

// MatbotRuntime — the fixed runtime plumbing (never registerable):
interface MatbotRuntime {
  singleTurn(req: SingleTurnRequest): Promise<CompletionResponse>;   // one call to a provider, out of band
  settings(): PluginSettings;                       // the calling plugin's own scoped settings
  createStore<T extends { id: string; version: string }>(namespace: string): Store<T>;
  loadPlugin(specifier: string, prompt?: PromptFn, refresh?: boolean): Promise<MatbotPlugin>;
  unloadPlugin(specifier: string): Promise<boolean>;
  register<K extends RegistrableKey>(key: K, value: ImplementationOf<K>): Promise<void>;   // every key but FileStore
  registerFrontend(info: FrontendInfo): void;
  isSubAgent(): boolean;
  plugins(): readonly MatbotPlugin[];               // every plugin loaded now
  createPluginTool(extras: ExtraPlugins): Tool;     // core's `plugin` tool over a host's extra plugins
  createProviderTool(admin: ProviderAdmin): Tool;   // core's `provider` tool over a host's provider store
  onContextQuiesce(flush: Quiescer): () => void;    // run work at the next quiescent edge; returns its unregister

  readonly TypeScriptStripper: TypeScriptStripper;   // host-provided, per-platform TS type-stripper
  readonly mounted:         Mounted;                 // react to a registry service (re)mounting / unloading
  readonly providers:       ProviderRegistry;        // named provider profiles and aliases (a writable ReadonlyMap)
  readonly sessions?:       Store<Session>;
  readonly run?:            SessionRunner;            // per-session turn serialiser
  readonly self?:           PluginSelf;               // the calling plugin's loader-stamped identity
  readonly hooks:           HookRegistrar;       // register / removeByPlugin — not the host's dispatch surface
  readonly tools:           ToolRegistry;
  readonly systemContext:   SystemContextRegistry;
  readonly workdir?:        string;
  readonly projectDir?:     string;   // where the host resolves packages and relative plugin specifiers from
  readonly dataDir?:        string;   // where plugins keep state on disk
}

// MatbotServices — the registry bucket (registerable / swappable keys):
interface MatbotServices {
  readonly StorageBackend?:  StorageBackend | undefined;
  readonly FileStore:        FileStore;                   // derived: the backend's file area; implement as ImplementationOf<'FileStore'>
  readonly KnowledgeIndex:   KnowledgeIndex;
  readonly Vault:            Vault;
  readonly Notifier:         Notifier;                    // the one change-notification bus; always present
  readonly PermissionGate:   PermissionGate;              // the installation's policy for privileged operations; always present
  readonly ToolTypeIndex?:   ToolTypeIndex | undefined;    // the tool-types plugin (node) or tool-types-browser
  readonly ToolPresenter?:   ToolPresenter | undefined;    // per-turn tool-visibility policy (tool-router)
  readonly WatchVisibility?: WatchVisibility | undefined;  // per-connection notification visibility (a partitioning backend)
  readonly FilePartition?:   FilePartition | undefined;    // addresses the file area out of band, e.g. in a URL (same backend)
  readonly SteeringPolicy?:  SteeringPolicy | undefined;   // how a mid-turn submission is disposed (queue vs interrupt)
}
```

Registered services and built-in members share one access surface: read them all as
`services.InterfaceName` — a member read of a key the object doesn't carry transparently falls back
to the registry. Assignment
(`services.X = …`) throws; `register()` is the only write path.

A few members worth calling out:

- **`run`** (`SessionRunner`) — the per-session turn serialiser. A frontend submits and observes
  turns through this rather than calling `runSession` directly, so concurrent submits queue instead
  of clobbering the session.
- **`self`** (`PluginSelf`) — the calling plugin's loader-stamped identity (`name`, `specifier`,
  `source`), bound per-plugin inside `setup()`.
- **`isSubAgent()`** — `true` when this process is a background sub-agent (spawned by another
  matbot), not a top-level interactive run. Use it to suppress work that must be singular per bot
  identity — e.g. a frontend's long-poll loop, which would otherwise contend with the foreground
  process on the same upstream connection. The signal is the host's (`createHost`'s `isSubAgent`, which
  the CLI answers from its environment); a host that gives none answers `false`.
- **`mounted`** (`Mounted`) — subscribe to a registry service (re)mounting or being unloaded. Only
  needed if your `setup()` reads another service's *current state* to build cached/derived state (e.g.
  skills/triggers caching the `StorageBackend`'s documents, cognition seeding from the `SkillManager`);
  a pure map that resolves its dependency per-invocation through the member/proxy subscribes to
  nothing. `mounted.invalidate?.(key)` is the producer's side: it says a service is the same object but
  what it holds changed wholesale (a restore into the live backend), and is delivered to that key's
  observers as a remount. See *the mount table* in [design/services.md](design/services.md) for the full contract.
- **`Notifier`** — the one fan-out for every "something changed" fact. Always present; see
  [Notifications](#notifications) below.

### Plugin-to-plugin services

Plugins advertise services to each other by augmenting `MatbotServices`. **The key is the
interface name** — name it exactly after the type it carries (`Analytics` holds an `Analytics`),
never a role-noun. The `?` makes absence the type-level signal that you must null-check it.

```ts
// In a types package, e.g. @matatbread/matbot-analytics-types:
declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    Analytics?: Analytics;   // optional: present only when the providing plugin is loaded
  }
}
```

```ts
// Advertising (providing plugin's setup()):
await services.register('Analytics', new AnalyticsImpl(store));

// Consuming (any plugin's setup()) — member access, `?.` is the null-check:
services.Analytics?.track(event);
```

The registry is for **loose negotiation between independent parties** — the consumer neither
knows nor cares who (if anyone) provides the capability, and degrades gracefully when it is
absent. When one plugin is a *specialization* of another (it depends on it by construction),
import and construct it directly with a hard `package.json` dependency instead. See
[design/services.md](design/services.md) for the full distinction and for the five swap-aware keys (`StorageBackend`, `KnowledgeIndex`,
`Vault`, `Notifier`, `PermissionGate`) — each carries a host boot default and reverts to it when the
plugin that registered one is unloaded. For any key, unloading a plugin withdraws only its own
registration: if another plugin had registered over it, that one stays; if it had displaced another
plugin's, that one is reinstated.

### Withholding triggers from a conversation (`TriggerFilter`)

`triggers` judges every enabled condition on every turn. A plugin with a reason to keep some triggers
out of one conversation registers a `TriggerFilter`, the type exported by `@matatbread/matbot-triggers`:

```ts
import type {} from '@matatbread/matbot-triggers';   // the `TriggerFilter` augmentation

await services.register('TriggerFilter', {
  admit: (triggers, { session, surface }) => triggers.filter(t => mayJudge(t, session, surface)),
});
```

It is asked at every evaluation, once per surface (`user` before the answer, `agent` after), with the
enabled triggers that have a condition on that surface. What it leaves out is never shown to the
classifier, so it cannot fire. Register it whenever you like: `triggers` reads `services.TriggerFilter`
when it evaluates, and your registration is withdrawn when your plugin unloads. Keep it cheap, since it
runs before the classifier on the turn's path. The answer can only withhold — a trigger you add is ignored
and the stored order is kept — and a filter that throws is skipped, with every trigger judged. The key holds
one filter; a second that should compose captures the one it displaces and intersects with its answer.

### Plugin settings

```ts
interface PluginSettings {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  entries(): Promise<Record<string, unknown>>;   // everything in force, layered like get()
}
```

Keys are scoped per plugin — two plugins can use the same key without collision — and `entries()` is
scoped the same way: your namespace, never another's.

**Reach for `entries()` rather than tracking your own keys.** A plugin holding per-key state (a
policy's standing answers, a per-item override) needs to answer "what is set?", and without
enumeration the only way is to maintain an index key beside the data — which cannot see a value the
*installation* configured, drifts if the write and the index-write are interrupted (state in force and
invisible to your own listing), and records what was ever written rather than what is set. `entries()`
costs exactly one `get`: a settings namespace is one document, so the medium hands over the values
with the names, which is also why there is no `keys()` — that plus N × `get` would be N+1 reads of the
document `entries()` returns in one.

The install can supply a **default** for any key, via `default_settings:` in `matbot.yaml`
(`BrowserConfig.defaultSettings` in the browser), keyed by your package name. It is read-through, so
you write nothing to support it:

- `get` returns the stored value if there is one, else the install's default, else `undefined` — so
  the familiar `(await settings.get(k)) ?? MY_DEFAULT` already prefers the install's value over your
  code's, which is the intended precedence;
- `set` persists only the key you set, and never materialises a default;
- `delete` means "revert to the default", which is what a `clear`/`reset` action should say it does. A
  caller wanting to override a configured default rather than revert to it stores a value (`null` is a
  value, and reads back as `null`);
- a default is not partitioned per principal — it is config, not data.

Nothing distinguishes a defaulted read from a stored one at this interface. If a `get`/`status` action
of yours reports settings back to the model, say "in effect" rather than "pinned".

### Calling LLMs directly

`services.singleTurn()` lets plugins call LLMs for classification, summarisation, or
inner-voice critique: no session, no tools, no turn.

```ts
type SingleTurnRequest = {
  provider:    string;
  system?:     string;
  parameters?: Partial<ModelParameters>;   // shallow-merged over the profile's own; request wins
  signal?:     AbortSignal;
} & (
  | { prompt: string | UserContent[] }     // one user message, without the Message fields it has no use for
  | { messages: Message[] }                // a conversation, as it stands
);
```

`parameters` is for **transient** model behaviour — a lower `temperature` to classify, `thinking` off
for a cheap sub-call, a tighter `maxTokens` on output you parse rather than show. The machine merges it
over the named profile's own `parameters` before the adapter sees the config, so you override only the
keys you name.

Durable properties of a model still belong in the provider profile, where they stay user-editable. The
line is *whose concern it is*: a profile describes the model, `parameters` describes one call. If the
same override appears at every call site of a provider, it was a profile all along — and if a provider
profile would differ from its sibling in exactly one field for one caller, it was `parameters` all along.

The `single_turn` *tool*, which core registers, does more than this function does. Without `tools` it is
the same single request. With `tools: true` it is a sub-turn: a full agent turn within the calling
session, which has that session's id, principal, tools and gate answers, writes nothing to the session,
and returns `{ text, toolCalls }` (`messages` too, with `transcript: true`). It runs one turn: several at
once are several calls, `Promise.all` in a body. Use the function when a plugin needs
a model's answer, and the tool when the work has to act.

## Notifications

`services.Notifier` is the one fan-out for every "something changed" fact — always present, and the
sanctioned way a plugin publishes an event. Do not build a private `watch()` stream over your own
broadcaster; matbot owns the envelope and the registration surface, and a registered distributed
`Notifier` can then forward everything off-box at once.

```ts
services.Notifier.notify({
  kind: ItemChangeKind, source: 'skill', operation: 'saved',
  namespace: 'skills', id, principal: currentPrincipal(),
});

services.Notifier.consume(n => { /* re-read through the store */ }, signal,
                          n => n.kind === ItemChangeKind);
```

`consume(handler, signal?, filter?)` is the fire-and-forget loop: it awaits each handler before
pulling the next, isolates a throwing one, and ends when `signal` aborts. `subscribe(signal?,
filter?)` is the same stream as a plain `AsyncIterable<Notification>` when you want to drive the
`for await` yourself. Both discriminants are filterable — `kind` selects the payload shape,
`instance`/`plugin`/`source` are attribution.

**Which kind do I publish?** `ItemChange` whenever the fact is "the thing addressed by
`(namespace, id)` is stale — re-read it", *whatever holds it*: a `Store` (automatic: core wraps every
store you open with `createStore` in `notifyingStore`), a file you write (announce it yourself), a
directory you watch. It is deliberately not named
`StoreChange` — the medium is an implementation concern. Define a kind of your own only when you
carry something a consumer **cannot** get by re-reading: progress, a measurement, an external event.
That is a new shape, not a new source; `detail` is not the place to smuggle one.

```ts
export interface JobProgress extends NotificationBase { done: number; total: number }
export const JobProgressKind = '@fnarr/jobs#JobProgress' satisfies keyof Notifications;

declare module '@matatbread/matbot-plugin-api' {
  interface Notifications { '@fnarr/jobs#JobProgress': JobProgress }
}
```

**`kind` is `<package-name>#<InterfaceName>`, and nothing declares it twice** — the `Notifications`
key *is* the tag, so an arm never declares a `kind` field. It is qualified because, unlike a type
name, a `kind` is globally scoped and an importer *cannot* rename it out of a collision: two plugins
picking the same bare word is an unfixable declaration-merge conflict in a file neither owns. The
prefix names the package that **defines** the shape, never the one emitting it — `plugin` is the
emitter, and it is stamped for you from your plugin's scope. Don't use the emitter/kind pair as a
compound discriminant: relaying rewrites `plugin`.

Four rules follow from how the bus is built:

- **Identity, never value.** Events are queued per subscriber and are stale the moment a concurrent
  writer lands, so a consumer re-reads through the store. `detail` is advisory at most.
- **Re-query on attach.** A sink attaching mid-flight has missed what preceded it; the bus refuses to
  replay, so never put current state on it.
- **Emit where the change happens**, not where a tool call happens — a detached child's completion
  and an HTTP-created session are both real changes with no tool executor in scope.
- **Always `default` a `switch` over `kind`.** A foreign plugin or a bridged remote can publish one
  this build has never seen (see *Open-registry augmentation*).

`namespace` is an **address space, not a plugin** — `files` is emitted by workspace and by the
profiles backend; `sessions` has no plugin at all. `principal` is **ownership** (whose
data changed), not attribution — never conflate it with `plugin`/`source`.

## Knowledge index

The knowledge index is always present at `services.KnowledgeIndex`. The default is
`LookupKnowledgeIndex`, an in-memory implementation that scores by term-occurrence
frequency. Replace it at any time with `services.register('KnowledgeIndex', impl)` — the
swap drains the old index's entries into the new one.

```ts
interface KnowledgeIndex {
  index(entry: KnowledgeEntry): Promise<void>;
  remove(id: string): Promise<void>;                 // idempotent; id is the sole primary key
  search(terms: Array<{ term: string; context?: string }>, signal: AbortSignal): Promise<KnowledgeEntry[]>;
  entries?(): Iterable<KnowledgeEntry>;               // when present, a swap drains these into the new index
}
```

`index` replaces by `id`, so retraction is by `id` alone — the index never inspects an entry's
opaque `source`. Whoever indexed an entry owns retracting it (the skill manager retracts a hidden or
deleted skill), rather than the index policing its tenants.

The `@matatbread/matbot-rumsfeld` plugin registers a `contextual_search` tool that
queries the knowledge index when the model encounters an unknown term.
`@matatbread/matbot-persist-ki-bge` replaces the default with a persistent,
Store-backed index with optional Cloudflare BGE reranker.
