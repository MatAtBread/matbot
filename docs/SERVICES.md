# Services

When matbot calls your plugin's `setup()`, it hands over the whole machine. This page is a tour of what
is on it, and of how plugins offer things to one another. It covers:

- [what `setup()` is given](#services-available-in-setup), and which parts are always there;
- [plugin-to-plugin services](#plugin-to-plugin-services): offering a capability, and using one that
  may or may not be loaded;
- [plugin settings](#plugin-settings): your plugin's own configuration;
- [calling an LLM directly](#calling-llms-directly), outside any conversation;
- [notifications](#notifications): announcing that something changed, and hearing about it;
- [the knowledge index](#knowledge-index): searchable entries any plugin can add.

It's for plugin authors. The reasoning behind the design is in [design/services.md](design/services.md).

---

## Services available in `setup()`

`setup(services)` receives a `MatbotMachine`. It is made of two halves, and the difference between them
is worth understanding:

- **`MatbotRuntime` is the fixed plumbing.** It is always there, and nothing can replace it: running a
  one-off model call (`singleTurn`), opening stores (`createStore`), the registries for hooks, tools,
  system context and providers, loading and unloading plugins, and the registry API itself.
- **`MatbotServices` is the replaceable part.** Each service is filed under the name of its interface:
  `StorageBackend`, `KnowledgeIndex`, `Vault` and so on, plus anything plugins add. A plugin can
  `register` a new implementation of any of them except `FileStore`, which always follows
  `StorageBackend`.

You read both halves the same way, as members of `services`:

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
`services.InterfaceName`. Reading a key the object doesn't carry falls back to the registry
automatically. Assigning (`services.X = …`) throws: `register()` is the only way to write.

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

Plugins often want to offer something to other plugins: a skill manager, an analytics sink, a search
index. matbot's way of doing that is deliberately loose. The plugin offering it registers it under a
well-known name, and a plugin wanting it looks it up and copes if it isn't there. Neither has to know
about the other.

It takes three steps.

**1. Declare the service**, by adding it to `MatbotServices`. **The key is the interface name**: name it
exactly after the type it carries (`Analytics` holds an `Analytics`), never after a role. The `?` says
the service may be absent, so the compiler makes every user check:

```ts
// In a types package, e.g. @matatbread/matbot-analytics-types:
declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    Analytics?: Analytics;   // optional: present only when the providing plugin is loaded
  }
}
```

**2. Offer it**, in the providing plugin's `setup()`:

```ts
await services.register('Analytics', new AnalyticsImpl(store));
```

**3. Use it**, from any plugin, with `?.` as the check:

```ts
services.Analytics?.track(event);
```

The registry is for **loose arrangements between independent plugins**. The plugin using a service
neither knows nor cares who (if anyone) provides it, and carries on without it when it is absent. It
never loads the provider itself.

When one plugin is a *specialised version* of another (it is built on the other's code), that's a
different relationship. Import the other plugin and construct what you need, with an ordinary
`package.json` dependency. In short: **offer loosely, depend tightly.** See
[design/services.md](design/services.md) for the full distinction.

**What happens on unload.** Unloading a plugin withdraws only its own registration. If another plugin had
registered over it, that one stays; if it had replaced another plugin's, that one comes back. Five keys
(`StorageBackend`, `KnowledgeIndex`, `Vault`, `Notifier` and `PermissionGate`) always have a default
supplied by the host at startup, and go back to it when the plugin that replaced it is unloaded.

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

Each plugin gets a small settings store of its own, from `services.settings()`. It's the place for
configuration that can change while matbot runs: which provider to use for some job, a list to ignore, a
tuning value.

```ts
interface PluginSettings {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  entries(): Promise<Record<string, unknown>>;   // everything in force, layered like get()
}
```

Keys are scoped per plugin, so two plugins can use the same key without colliding, and `entries()` is
scoped the same way: your settings, never another plugin's.

**Use `entries()` rather than keeping track of your own keys.** A plugin holding per-key state (a
policy's standing answers, a per-item override) needs to answer "what is set?". Without a way to list
settings, the only option is an index key kept beside the data, and that goes wrong in three ways: it
can't see a value the *installation* configured; it drifts if the write and the index write are
interrupted (leaving a setting in force that your own listing can't see); and it records what was ever
written rather than what is set now. `entries()` costs the same as one `get`, because a plugin's
settings are stored as one document. That is also why there's no `keys()`: it plus a `get` for each key
would read the same document many times over.

The install can supply a **default** for any key, with `default_settings:` in `matbot.yaml`
(`BrowserConfig.defaultSettings` in the browser), keyed by your package name. You don't need to write
anything to support it:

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

Sometimes a plugin needs a model's judgement for a job of its own: classifying a message, summarising a
document, critiquing an answer. `services.singleTurn()` makes one call to a model for that, outside any
conversation: no session, no tools, no turn.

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

`parameters` is for settings that apply to **this one call**: a lower `temperature` for classifying,
`thinking` off for a cheap side call, a smaller `maxTokens` for output you'll parse rather than show.
They are merged over the named profile's own `parameters` before the adapter sees them, so you override
only the keys you name.

Lasting properties of a model belong in the provider profile, where the user can still change them. The
question is *whose concern it is*: a profile describes the model, and `parameters` describes one call. If
you find the same override at every call to a provider, it should have been part of the profile. If a
profile would differ from another in exactly one field, for one caller, it should have been `parameters`.

The `single_turn` *tool*, which core registers, can do more than this function. Without `tools` it is
the same single request. With `tools: true` it is a *sub-turn*: a full agent turn inside the calling
session, with that session's id, principal, tools and permission answers. It writes nothing to the
session, and returns `{ text, toolCalls }` (and `messages` too, with `transcript: true`). Each call runs
one turn; to run several at once, make several calls (`Promise.all` in a function body).

So: use the function when a plugin needs a model's *answer*, and the tool when the work has to *act*.

## Notifications

When something changes (a file is written, a skill is saved, a session is renamed), other parts of
matbot often need to know: a panel in the web UI, a cache, a plugin that reacts to new files.
`services.Notifier` is the one channel for all of these "something changed" facts. It is always present,
and it is the way a plugin should publish an event.

Don't build a private `watch()` stream of your own. Because everything goes through one channel, matbot
can filter it per user, relay it to a web page, and (with a distributed `Notifier` registered) forward
all of it to other machines at once.

Publishing and listening look like this:

```ts
services.Notifier.notify({
  kind: ItemChangeKind, source: 'skill', operation: 'saved',
  namespace: 'skills', id, principal: currentPrincipal(),
});

services.Notifier.consume(n => { /* re-read through the store */ }, signal,
                          n => n.kind === ItemChangeKind);
```

`consume(handler, signal?, filter?)` is the simple loop: it waits for each handler before taking the
next notification, keeps one handler's exception from affecting the rest, and ends when `signal` aborts.
`subscribe(signal?, filter?)` gives you the same stream as a plain `AsyncIterable<Notification>`, when
you want to write the `for await` yourself. You can filter on either kind of field: `kind` selects the
shape of the notification, and `instance`, `plugin` and `source` say where it came from.

**Which kind should I publish?** Usually `ItemChange`. Use it whenever the fact is "the thing at
`(namespace, id)` has changed: read it again", *whatever holds it*: a `Store`, a file you write, a
directory you watch. For stores you don't even have to do it yourself: every store you open with
`createStore` announces its own changes. (It is deliberately not called `StoreChange`, because where the
thing is kept doesn't matter to whoever is listening.)

Define a kind of your own only when you carry something a listener **can't** get by reading the thing
again: progress, a measurement, an outside event. That is a new *shape* of information, not a new
*source* of it, and `detail` isn't the place to smuggle one in.

```ts
export interface JobProgress extends NotificationBase { done: number; total: number }
export const JobProgressKind = '@fnarr/jobs#JobProgress' satisfies keyof Notifications;

declare module '@matatbread/matbot-plugin-api' {
  interface Notifications { '@fnarr/jobs#JobProgress': JobProgress }
}
```

**A `kind` is `<package-name>#<InterfaceName>`, and it is declared once.** The `Notifications` key *is*
the tag, so the shape itself never declares a `kind` field. It includes a package name because, unlike a
type name, a `kind` is global, and nobody importing it can rename it to avoid a clash: two plugins
picking the same bare word would be a conflict nobody could fix. The prefix names the package that
**defines** the shape, never the one sending it. The sender is recorded separately, in `plugin`, which is
filled in for you. Don't use the sender and kind together as a combined key: relaying a notification
rewrites `plugin`.

Four rules follow from how the channel works:

- **Send identity, never value.** Notifications are queued for each listener, so by the time one is
  read, another write may already have landed. A listener reads the thing again from the store. `detail`
  is a hint at most.
- **Read the current state when you start listening.** A listener that joins late has missed what came
  before, and the channel doesn't replay, so never use it to carry current state.
- **Send from where the change happens**, not from where a tool call happens. A detached job finishing
  and a session created over HTTP are both real changes with no tool involved.
- **Always give a `switch` over `kind` a `default`.** Another plugin, or a remote machine bridged in, can
  publish a kind this build has never seen (see
  [Open-registry augmentation](DEVELOPING.md#open-registry-augmentation)).

Two fields are easy to misread. `namespace` is **where the thing lives, not which plugin** owns it:
`files` is sent both by workspace and by the profiles backend, and `sessions` belongs to no plugin at
all. `principal` is **whose data changed**, not who changed it; don't confuse it with `plugin` or
`source`.

## Knowledge index

The knowledge index is a searchable collection of entries (skills, documents, facts) that any plugin can
add to, and that tools like `contextual_search` look things up in. It is always present at
`services.KnowledgeIndex`.

The default is `LookupKnowledgeIndex`, an in-memory index that scores entries by how often the search
terms occur. You can replace it at any time with `services.register('KnowledgeIndex', impl)`, and the old
index's entries are moved into the new one.

```ts
interface KnowledgeIndex {
  index(entry: KnowledgeEntry): Promise<void>;
  remove(id: string): Promise<void>;                 // idempotent; id is the sole primary key
  search(terms: Array<{ term: string; context?: string }>, signal: AbortSignal): Promise<KnowledgeEntry[]>;
  entries?(): Iterable<KnowledgeEntry>;               // when present, a swap drains these into the new index
}
```

`index` replaces an entry with the same `id`, so removing one needs only its `id`; the index never
looks inside an entry's `source`. Whoever added an entry is responsible for removing it (the skill
manager removes a skill that is hidden or deleted). The index doesn't police what is in it.

The `@matatbread/matbot-rumsfeld` plugin registers a `contextual_search` tool that
queries the knowledge index when the model encounters an unknown term.
`@matatbread/matbot-persist-ki-bge` replaces the default with a persistent,
Store-backed index with optional Cloudflare BGE reranker.
