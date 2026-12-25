import type {
  FileStore, Principal, Vault, Message, ModelParameters,
  ProviderAdapter, ProviderConfig, ProviderRegistry, Tool, ToolRegistry, FrontendInfo,
  Store, Session, SystemContextRegistry, KnowledgeIndex, PromptFn, SessionRunner, Usage, HookRegistrar,
  TypeScriptStripper, FunctionRunner, ToolTypeIndex, ToolPresenter, SteeringPolicy, UserContent, PermissionGate,
  SessionAppender, SessionPrompter, EphemeralRun, ExtraPlugins, ProviderAdmin, ToolResultOf,
} from './types.js';
import type { Notifications, Notifier } from './notify.js';
import type { StorageLocation } from './storage-location.js';

/**
 * The plugin API contract version: this package's `major.minor`, and nothing else — it must track the
 * package, being the only thing every third-party plugin hardcodes.
 *
 * The gate (`checkApiVersion`, in core's registry) reads it as: **major must match exactly** — a
 * mismatch is a hard load failure — and a plugin declaring a *newer minor* than the runtime warns and
 * loads, since it may reach for something absent. Declare it as `apiVersion: PLUGIN_API_VERSION` and it
 * stays right for free; that is what every plugin in this repo does.
 *
 * It matters at 1.0.0, where a plugin still declaring `'0.x'` fails the major check loudly instead of
 * loading against a contract it was never built for.
 */
export const PLUGIN_API_VERSION = '1.0';

// ── Sub-runner types ──────────────────────────────────────────────────────────

/** One call to a provider, out of band: no session, no tools, no turn. */
export type SingleTurnRequest = {
  provider: string;
  system?:  string;
  /**
   * Per-call parameter overrides, shallow-merged over the named provider's own `parameters` (request
   * wins). For *transient* model behaviour — a lower `temperature` to classify, `thinking` off for a
   * cheap sub-call, a tighter `maxTokens` on a call whose output is parsed rather than shown.
   *
   * The alternative is a near-duplicate provider profile per behaviour, identical to its sibling but
   * for one field, which pushes a caller's transient concern into global, user-editable config and
   * multiplies the profiles a user has to understand. So: **durable properties of a model belong in
   * the provider profile; a single call's behaviour belongs here.** If the same override appears at
   * every call site of a provider, that is the signal it was a profile all along.
   *
   * The machine merges it before handing the config to the adapter; an unrecognised key is the
   * adapter's business, exactly as in a profile.
   */
  parameters?: Partial<ModelParameters>;
  signal?:  AbortSignal;
} & (
  /** The one user message. A plain string is the common case; a {@link UserContent}[] carries media
   *  alongside the text, for a one-shot that has to *look* at something. Any `file-ref` arm is passed
   *  through as-is — a one-shot has no session and no residency window, so the caller resolves bytes
   *  itself (as the `single_turn` tool's `attach` does) rather than guessing a store. */
  | { prompt: string | UserContent[]; messages?: never }
  /** A conversation to answer, as it stands. */
  | { messages: Message[]; prompt?: never }
);

export interface CompletionResponse {
  text:  string;
  usage: Usage;
}

// ── Plugin settings ───────────────────────────────────────────────────────────

/** Scoped key-value store for a single plugin's runtime settings. */
export interface PluginSettings {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /**
   * Everything in force for this plugin, as one map — layered exactly as {@link get} is: a stored key
   * wins, else the install's configured default. The only way to answer "what is set?", which a plugin
   * holding per-key state (a policy's standing answers, a per-item override) otherwise has to answer by
   * maintaining a second copy of its own keyspace — a duplicate that cannot see a configured default,
   * drifts when a write and its index-write are interrupted, and reports what was *ever* written
   * rather than what is set.
   *
   * A map rather than key/value tuples, and whole rather than a `keys()`: a settings namespace IS one
   * document, so the medium hands over the values with the names, and `keys()` + N × `get` would be
   * N+1 reads of the document this returns in one. Cost is therefore exactly one `get`.
   *
   * Scoped like every other method — a plugin enumerates its own namespace and cannot name another's.
   */
  entries(): Promise<Record<string, unknown>>;
}

// ── Plugin identity ─────────────────────────────────────────────────────────────

/** How a plugin specifier resolves to code. Loader-established, never author-declared. */
export type PluginSource = 'local' | 'npm' | 'cdn' | 'github';

/** The execution environments a plugin can run in, as its package.json `keywords` declare them (`runtimesOf`). */
export type Runtime = 'node' | 'browser';

/** The runtime this process is executing in: what a plugin's declared runtimes are compared with. */
// Through `globalThis`, because this ships as source and is compiled by its embedder, whose `lib` need not
// include the DOM.
export const CURRENT_RUNTIME: Runtime = typeof (globalThis as { window?: unknown }).window !== 'undefined' ? 'browser' : 'node';

/**
 * Host-provided mapping from a load specifier to a plugin's canonical name.
 *
 * Identity is loader-established, not author-declared: the loader calls identify() at the single
 * boundary where a MatbotPluginSpec becomes a MatbotPlugin. Deriving a name walks package.json
 * (node) or parses a CDN URL (browser), so the implementation is host-specific and injected via
 * MatbotServices rather than living in the platform-neutral core.
 */
export interface PluginResolver {
  identify(specifier: string): Promise<string>;
  /**
   * The plugin's package.json `version`, or `undefined` when it can't be read (no package.json, or a
   * remote specifier whose version isn't baked). Read from the same nearest-named-package.json boundary
   * as {@link identify}, so it lives here (host-specific: fs walk on node, baked manifest in the browser)
   * rather than in the platform-neutral loader. Stamped onto {@link MatbotPlugin.version} at load.
   */
  version?(specifier: string): Promise<string | undefined>;
  /**
   * The runtimes a plugin declares support for in its package.json `keywords`, as `runtimesOf` reads
   * them, or `undefined` when they do not make it a plugin. The loader refuses a package *before*
   * importing it when this returns a list that excludes the current runtime, and when it returns none
   * at all: the keywords are what make a package a plugin. Reading the declaration is host-specific (walk package.json on node; consult
   * the baked manifest in the browser), so it lives here, not in the core loader — and a host that
   * supplies no `runtimes` has nothing to check, so its loads are imported as before.
   *
   * Rejects when the specifier locates no package at all (not installed, no such path), with an error
   * saying so: the loader reports it as the load's failure, where `undefined` would report a package
   * that is missing as one that is not a plugin.
   */
  runtimes?(specifier: string): Promise<readonly Runtime[] | undefined>;
  /**
   * Where the code a specifier names is, as this host would load it: the URL its entry module would be
   * imported from, or `undefined` when nothing on hand answers to it. For a plugin that takes a plugin
   * specifier as DATA — a package to open, compile against, or tell a person to install — and must read
   * it exactly as `plugins:` would rather than re-deriving the host's rules: a source checkout finds a
   * package under its own tree by the name it declares, an installed deployment through node_modules,
   * and the browser through its import map. A copy of those rules in a plugin would drift from the host's.
   *
   * Resolution only: nothing is loaded, fetched or installed, and no code runs. Acquisition — fetching a
   * remote plugin, installing a package — is the host's own business, so a specifier that would need it
   * is `undefined` here until the host has acquired it.
   *
   * Optional because a host may have no answer it can give without acquiring; a caller degrades to its
   * own lookup or to asking for a path.
   */
  locate?(specifier: string): Promise<string | undefined>;
}

/** A plugin's own loader-established identity, exposed to its setup() via scoped services. */
export interface PluginSelf {
  readonly name:      string;
  readonly specifier: string;
  readonly source?:   PluginSource;
}

// ── Services container ────────────────────────────────────────────────────────

/**
 * One of matbot's six open-registry augmentation points — same technique at each; see
 * docs/DEVELOPING.md *Open-registry augmentation* for the shared shape and the rules that follow from it.
 *
 * The registry bucket: the services, keyed by interface name, and the surface third-party plugins augment
 * (`declare module '@matatbread/matbot-plugin-api' { interface MatbotServices { Foo?: Foo } }`). The
 * swap-members (`StorageBackend`, `KnowledgeIndex`, `Vault`, `Notifier`, `PermissionGate`)
 * carry a host boot default and revert to it when unregistered; an augmented service is optional and simply
 * drops. A {@link DerivedKey} is read, observed and attributed like the rest, but its value is another
 * key's to decide, so {@link MatbotRuntime.register} takes a {@link RegistrableKey}. Read each as a member
 * (`services.KnowledgeIndex`); swap with register().
 */
export interface MatbotServices {
  readonly StorageBackend?: StorageBackend | undefined;
  /** The file area of the `StorageBackend` in force. Derived: it changes when the backend does, and is never registered on its own, since
   *  files and documents are one system of record. Name a file store's implementation
   *  `ImplementationOf<'FileStore'>`. */
  readonly FileStore: FileStore;
  /** Optional, node-only tool-type index (a `.d.ts` of what tool calls resolve to), used by code
   *  generators/composers so the model isn't guessing return shapes. Absent where no TS program can run
   *  (the browser); consumers must degrade. Provided by the `tool-types` plugin. See {@link ToolTypeIndex}. */
  readonly ToolTypeIndex?: ToolTypeIndex | undefined;
  /** The live vault — also the `register('Vault', impl)` swap key. Capture-safe behind a proxy, so a
   *  reference held across a swap keeps resolving to the live backend. Always present (boot default). */
  readonly Vault: Vault;
  readonly KnowledgeIndex: KnowledgeIndex;
  /** The installation's permission policy — consulted by every privileged call site (`ctx.gate`, and
   *  core's own tool-collision decision) and also the `register('PermissionGate', impl)` swap key.
   *  NOT optional: absence is not a sensible state, since the behaviour has to exist. The host boots a
   *  default that asks the user (or answers `req.fallback` when nobody is reachable), and unregistering
   *  a policy plugin reverts to it — "unload the policy ⇒ back to asking", for free. See
   *  {@link PermissionGate}. */
  readonly PermissionGate: PermissionGate;
  /** The notification bus — every "something changed" fact, one fan-out. Also the `register('Notifier',
   *  impl)` swap key: the host boots an in-process broadcaster, a plugin may swap in a distributed one
   *  (and unloading it reverts to the boot default). Capture-safe behind a proxy. Always present.
   *  Within a plugin's `setup()` this is scoped, so published notifications carry that plugin's name.
   *  See {@link Notifier}. */
  readonly Notifier: Notifier;
  /** Optional tool-presentation policy: chooses which tools are advertised to the model per provider
   *  call (a large-library search/deferral plugin registers one). Absent ⇒ the runner advertises the
   *  whole turn snapshot. A plain registered service (not a swap-member); consumed as a member. See
   *  {@link ToolPresenter}. */
  readonly ToolPresenter?: ToolPresenter | undefined;
  /** Optional partition-aware file-watch layer (cross-partition observation + per-connection visibility),
   *  registered by a partitioning storage backend. Absent ⇒ frontends use the plain `fileStore.watch()`.
   *  See {@link WatchVisibility}. */
  readonly WatchVisibility?: WatchVisibility | undefined;
  /** Optional file-partition addressing, registered by the same partitioning storage backend as
   *  {@link WatchVisibility}. Absent ⇒ one undivided file area. See {@link FilePartition}. */
  readonly FilePartition?: FilePartition | undefined;
  /** Optional steering policy: decides how a mid-turn submission under `mode: 'auto'` is disposed
   *  (queue vs interrupt) and supplies the nudge folded onto an interrupt's continuation. Absent ⇒ the
   *  runner uses its own defaults. A plain registered service, consumed by the runner as a member.
   *  See {@link SteeringPolicy}. */
  readonly SteeringPolicy?: SteeringPolicy | undefined;
  /** Optional: where model-authored code runs, and what bounds it (node's runner: a worker thread per
   *  call, stopped when it stops yielding). Registered by a plugin, `@matatbread/matbot-function-runner-node`;
   *  absent ⇒ such code runs unbounded on the host's own loop, as it must where nothing can interrupt it.
   *  See {@link FunctionRunner}. */
  readonly FunctionRunner?: FunctionRunner | undefined;
  /** Appends messages to a session once no turn holds it — and submits a user message as a turn (a
   *  robo-submit). The host seeds one wherever it holds the session store; a background job registers one
   *  that forwards to its parent. Absent ⇒ this process has no safe way to append (a job spawned without
   *  that channel), and a caller refuses rather than writing the store itself. See {@link SessionAppender}. */
  readonly SessionAppender?: SessionAppender | undefined;
  /** Where a robo-submit's turn asks its questions: registered by a frontend that can put them to whoever
   *  views the session. Absent ⇒ such a turn has nobody to ask. See {@link SessionPrompter}. */
  readonly SessionPrompter?: SessionPrompter | undefined;
}

/**
 * The members of a service that core answers itself when an implementation leaves them out — the one place
 * that says which. A consumer sees the whole contract, `query` included; an implementer may stop short of
 * it by exactly what is listed here. A `type` and not an interface, so nothing can add to it: each entry is
 * a promise core's runtime keeps, and a plugin cannot make it.
 */
export type CoreMatbotImpls = {
  readonly FileStore: Pick<FileStore, 'query'>;
};

/**
 * The keys whose value another key decides, each with the key it follows: `FileStore` is whatever the
 * `StorageBackend` in force holds. A derived key is remounted with the key it follows, and held by whoever
 * holds that. A `type`, so nothing can add to it: each entry is a promise core's runtime keeps.
 */
export type DerivedKeys = {
  readonly FileStore: 'StorageBackend';
};
export type DerivedKey = keyof DerivedKeys;

/** What `register` takes: every key but a {@link DerivedKey}. */
export type RegistrableKey = Exclude<keyof MatbotServices, DerivedKey>;

/** What `register(key, …)` accepts: the service's contract, less whatever {@link CoreMatbotImpls} says core
 *  supplies. A member that is supplied still has its own type checked. */
export type ImplementationOf<K extends keyof MatbotServices> = K extends keyof CoreMatbotImpls
  ? Omit<NonNullable<MatbotServices[K]>, keyof CoreMatbotImpls[K]> & Partial<CoreMatbotImpls[K]>
  : NonNullable<MatbotServices[K]>;

/** The assembled machine: registry services wired to the fixed runtime — what `setup()` receives. */
export type MatbotMachine = MatbotServices & MatbotRuntime;

/**
 * The fixed runtime — microcode, not a service: the agentic loop's primitives (`singleTurn`,
 * `createStore`), the registries you mutate but never swap wholesale (`hooks`, `tools`,
 * `systemContext`, `providers`), plugin lifecycle, and the registry API itself. Not augmentable, not registerable.
 */
export interface MatbotRuntime {
  /** Send a `prompt`, or `messages`, to a named provider and get its answer: no session, no tools. */
  singleTurn(req: SingleTurnRequest): Promise<CompletionResponse>;

  /** The calling plugin's own settings store. Scoped to the plugin — it cannot reach another's. */
  settings(): PluginSettings;

  /** Host-provided, per-platform TypeScript type-stripper. Always present (every execution environment
   *  supplies one); not registerable/swappable. Use it to erase types from source you compile at runtime
   *  rather than importing a platform-specific stripper. See {@link TypeScriptStripper}. */
  readonly TypeScriptStripper: TypeScriptStripper;

  /**
   * Hot-load a plugin by specifier into the running process. Returns the loaded plugin.
   * `prompt`, when supplied, resolves tool-name collisions interactively during the new
   * plugin's setup(); the runner injects the triggering session's prompt automatically.
   * `refresh` (default false) forces a remote (github/http) plugin's `.plugins/` cache subtree
   * to be evicted and re-downloaded — a reload of changed upstream source. Cache-first otherwise:
   * a programmatic loader gets the cached copy and stays offline-tolerant.
   */
  loadPlugin(specifier: string, prompt?: PromptFn, refresh?: boolean): Promise<MatbotPlugin>;

  /**
   * Hot-unload a plugin by specifier, removing its tools, hooks, and system context contributions.
   * Resolves `true` if a plugin was resident and unloaded, `false` if there was nothing to unload.
   */
  unloadPlugin(specifier: string): Promise<boolean>;

  /** The plugins loaded now, in load order. */
  plugins(): readonly MatbotPlugin[];

  /** Core's `plugin` tool over `extras`, the host's list of plugins added at run time. A plugin keeping that
   *  list somewhere of its own (google-drive) registers one over it, in place of the host's. */
  createPluginTool(extras: ExtraPlugins): Tool<ToolResultOf<'plugin'>>;
  /** Core's `provider` tool over `admin`, where a host keeps its provider profiles; as for the plugin tool. */
  createProviderTool(admin: ProviderAdmin): Tool<ToolResultOf<'provider'>>;

  /**
   * Create (or retrieve a cached) typed store for the given namespace.
   * The backing implementation is determined by the runtime (filesystem by default;
   * a storage plugin may substitute a database backend).
   * Namespaces are isolated: 'schedules' and 'settings' never share documents.
   */
  createStore<T extends { id: string; version: string }>(namespace: string): Store<T>;

  /** Mount-table notifications: react to a registry service (re)mounting or being unloaded. See
   *  {@link Mounted} for when a plugin needs this, the two idioms, and what the contract guarantees. */
  readonly mounted: Mounted;

  /**
   * Who put the service in force under `key`: the plugin whose registration it is, or `'host'` for the
   * host's own (its boot storage, an embedder's direct register). `undefined` when
   * nothing is registered under the key. The service IN FORCE, so a `StorageBackend` swap staged for the
   * next quiescent edge is not reported until it lands.
   *
   * The registry knew this and said it nowhere: a plugin's `register` is remembered per key, but a reader
   * could only see that a key had been registered, not by whom it is now held, and a plugin that had been
   * displaced looked exactly like the one serving.
   *
   * Optional because a host from before 0.5.4 has none.
   */
  registeredBy?(key: keyof MatbotServices): ServiceOrigin | undefined;

  /**
   * Register a service under a MatbotServices key (the key is the interface name it carries).
   * Well-known keys have dedicated behaviour:
   *   'StorageBackend' — replaces the active storage backend and re-wires all Store proxies.
   *   'KnowledgeIndex' — replaces the active KnowledgeIndex, draining entries from the old one.
   *   'Vault' — replaces the active vault backend and re-points the capture-safe vault proxy, so
   *             references to `services.Vault` / `ctx.vault` keep resolving to the live impl.
   * All other keys store the value in a per-plugin service registry, read back as a member.
   *
   * Third-party plugins advertise novel services by augmenting MatbotServices:
   *
   *   declare module '@matatbread/matbot-plugin-api' {
   *     interface MatbotServices { MemoryManager?: MemoryManager; }
   *   }
   *
   * Then register and read it as a member, with full type safety:
   *   await services.register('MemoryManager', new MemoryManagerImpl(store));
   *   const mem = services.MemoryManager; // MemoryManager | undefined
   */
  register<K extends RegistrableKey>(key: K, value: ImplementationOf<K>): Promise<void>;

  /**
   * Declare the calling plugin as a frontend. Being a frontend is an action taken in setup(),
   * symmetric with register() — not a static manifest flag. A frontend owns its own I/O; matbot
   * only records that it exists. Multiple frontends may be active at once. Auto-unregistered when
   * the plugin is unloaded.
   */
  registerFrontend(info: FrontendInfo): void;

  /** @internal Remove a service entry — called by the runtime when the registering plugin is unloaded. */
  unregister(key: string): void;

  /** Host-injected plugin resolution: the loader stamps identity with it, and a plugin taking a specifier as
   *  data locates it with {@link PluginResolver.locate}. */
  readonly resolver?:       PluginResolver;
  /** The calling plugin's own loader-established identity. Bound per-plugin inside setup(). */
  readonly self?:           PluginSelf;

  readonly providers:       ProviderRegistry;
  readonly sessions?:       Store<Session>;
  /** Per-session turn serialiser. Frontends submit and observe through this rather than calling
   *  runSession directly, so concurrent submits queue instead of clobbering the session. */
  readonly run?:            SessionRunner | undefined;
  /**
   * A private runner over its own in-memory session store, for a turn that should leave no trace: a
   * background job's run, a demonstration whose transcript is analysed and thrown away. Nothing it holds
   * is persisted or announced, and nothing outlives the returned object — so create the session in
   * `sessions` before `run.open`, and drop both when done.
   *
   * Tools on this runner still reach the machine's real stores through what they captured at setup:
   * `session_action list` sees the user's conversations, and `session_edit` of the ephemeral session
   * refuses, finding nothing. `appender` is how such a turn reports somewhere real — it arrives as
   * `ToolContext.appender`, and its `defaultSessionId` is where an append naming no session goes.
   *
   * Its turns hold the machine as any turn does. Its tools use the live machine, so a storage swap or an
   * unload waits until the run ends. Its appends, and its edits of other sessions, do not: each waits only
   * for a turn of the session it writes (`SessionRunner.write`).
   */
  // `transient`: the sessions it holds are made for it, under ids nothing else holds, so the turns say so to the
  // permission policy (`PermissionContext.transient`), which offers no session lifetime there. Leave it off for a
  // run that works under a session id that does come back (a sub-turn runs under its caller's).
  ephemeral?(opts?: { appender?: SessionAppender; transient?: true }): EphemeralRun;
  /**
   * Run `flush` at the next quiescent edge: the next moment nothing holds the machine. A plugin that has
   * something to do after the current operation (a store edit the running turn would otherwise write
   * over) wants this. Returns an unregister fn, which `flush` is also passed.
   */
  onContextQuiesce(flush: Quiescer): () => void;
  readonly hooks:           HookRegistrar;
  readonly tools:           ToolRegistry;
  readonly systemContext:   SystemContextRegistry;
  /** Default working directory for tool execution. Plugins that create servers should forward this to tool contexts. */
  readonly workdir?:        string;
  /**
   * Where the host resolves packages and relative plugin specifiers from: a plugin that writes code for
   * the host to load (a compiled skill), types against what is installed, or tells a user where to install
   * a package uses this. Absent ⇒ the host has no such directory (a browser), and the plugin degrades.
   */
  readonly projectDir?:     string;
  /**
   * Where plugins keep state on disk of their own — a storage backend's files, a sandbox's mount. The host
   * chooses it; a plugin never derives one from anything else. Absent ⇒ no disk (a browser, an embedder
   * that gives none), and the plugin degrades.
   */
  readonly dataDir?:        string;

  /**
   * Whether this process is a background sub-agent (spawned by another matbot, not a top-level
   * interactive run). The signal is platform-sourced — the node entry reads it from the environment,
   * the browser realm has no sub-agent notion and returns false (a future WebWorker realm could
   * return true). Plugins use it to suppress work that must be singular per bot identity: e.g. a
   * frontend's long-poll loop, which would otherwise contend with the foreground process on the
   * same upstream connection.
   */
  isSubAgent(): boolean;
}

/** Who holds a service: see {@link MatbotRuntime.registeredBy}. `specifier` is the plugin as its host
 *  loaded it (a `plugins:` entry), `plugin` its name (the package name). */
export type ServiceOrigin = { plugin: string; specifier: string } | 'host';

// ── Mount table ─────────────────────────────────────────────────────────────────

/** The machine with one registry key narrowed to present — what a keyed mount handler receives. */
export type MountedMachine<K extends keyof MatbotServices> =
  MatbotMachine & { readonly [P in K]-?: NonNullable<MatbotServices[P]> };

export interface MountConsumeOptions<K extends keyof MatbotServices> {
  /** The registry service whose mount transitions this subscription tracks. */
  readonly key:        K;
  /** Fire `handler` once on the next microtask against the *current* machine if `key` is present now
   *  (then on each later remount). Off by default — a cacher that did its initial load in setup() wants
   *  only future transitions; a deferred dependency wants the latch. */
  readonly replay?:    boolean;
  /** Ends the subscription *earlier* than the observing plugin's unload. Optional because it is a
   *  narrowing convenience, not the cleanup path: the host binds every plugin-scoped observe() to that
   *  plugin's load extent, so an interest can never outlive its owner. Pass one only when the
   *  subscription's life is shorter than the plugin's (a per-session cache, a one-shot latch). */
  readonly signal?:    AbortSignal;
  /** The *dependency's* teardown: fired when `key` is committed-unloaded (removed and not replaced by
   *  the quiescent edge) while this consumer lives on. The stream continues — a later remount re-fires
   *  `handler`. Drop any captured ref to the gone service here. */
  readonly onUnmount?: (machine: MatbotMachine) => void | Promise<void>;
}

/**
 * The mount-table consumer facet exposed on {@link MatbotRuntime.mounted}.
 *
 * A plugin needs this iff its `setup()` reads another service's *current state* to build cached/derived
 * state — skills/triggers cache the StorageBackend's documents; cognition seeds from the SkillManager. A
 * pure map (no setup data; data arrives later as a tool call or hook) needs nothing, and resolves the
 * service per-invocation through its proxy/member instead.
 *
 *   // cache the backend's documents; rebuild on every swap (own initial load was in setup())
 *   services.mounted.observe({ key: 'StorageBackend' }, () => this.load());
 *
 *   // depend on a peer service that may not be present yet; seed now if it is, and on each (re)mount
 *   services.mounted.observe({ key: 'SkillManager', replay: true }, m => seed(m));
 *
 * The contract guarantees only *eventual, ordered* delivery of each key's net presence transition, and
 * says nothing about timing — never assume a `register()` is observed inline or at a turn boundary. A
 * reload (unregister+register before the edge) collapses to a single remount; an unregister not replaced
 * by the edge is a committed unload, delivered to `onUnmount`. Handlers re-fire on a later remount, so
 * they must be idempotent.
 *
 * `observe`, not `consume`, so the verb `consume` means exactly one thing repo-wide — the detached
 * stream drain on {@link Subscribable}; this keyed, edge-batched delivery is its own paradigm.
 */
export interface Mounted {
  observe<K extends keyof MatbotServices>(
    options: MountConsumeOptions<K>,
    handler: (machine: MountedMachine<K>) => void | Promise<void>,
  ): void;
  /**
   * Announce that `key`'s service is the same object but what it holds has changed wholesale, so whatever
   * was built from it must be built again: a restore that rewrote many namespaces of the live
   * `StorageBackend` through its stores, where each write announces one item and nothing says "re-read
   * everything". Delivered as a remount, at the next quiescent edge, to that key's observers and on the
   * bus; a key that is absent then is not delivered. Costs a rebuild and nothing else, since a remount's
   * handlers must already be idempotent.
   *
   * Optional because a host may have no edge to deliver it at, and one built before it existed has none:
   * absent, nothing can be told, and a caller says what needs a restart instead.
   */
  invalidate?(key: keyof MatbotServices): void;
}



// ── Factory types ─────────────────────────────────────────────────────────────

export type ProviderAdapterFactory = (config: ProviderConfig) => ProviderAdapter;

// ── Plugin manifest ───────────────────────────────────────────────────────────

export interface PluginManifest {
  /** Human-readable description: what `plugin` lists and discovery offers */
  description?: string;
  /** matbot.yaml extensions.<pluginName> keys this plugin reads */
  config?: readonly string[];
}

// ── Storage backend ───────────────────────────────────────────────────────────

/**
 * A storage backend replaces both the document store factory and the file store.
 * Registered by a plugin's storageBackend.open() before the services object is built.
 */
export interface StorageBackend {
  createStore<T extends { id: string; version: string }>(namespace: string): Store<T>;
  /** A file store as a backend provides it, which may leave out what core supplies (see {@link CoreMatbotImpls}):
   *  a consumer reaches it through `services.FileStore`, which supplies it. */
  readonly fileStore: ImplementationOf<'FileStore'>;
  close?(): Promise<void>;
  /**
   * The namespaces this backend currently holds documents for — the `createStore` arguments that
   * would reach real data. `createStore` is addressed BY name, so without this a caller can only read
   * a namespace it already knows about; enumerating is what makes a backend traversable (copying one
   * backend into another, auditing what is stored, reporting on a `.data` directory).
   *
   * **Optional because absence is a type.** A backend addressing a medium with no listing operation
   * cannot answer, and must not guess: a caller that needs a complete list degrades to being told the
   * namespaces explicitly rather than silently working from a partial one. Do not implement this by
   * returning "the namespaces `createStore` happened to be called with this session" — that is a lower
   * bound masquerading as an answer, and a traversal built on it silently skips whatever no plugin
   * touched. If the medium cannot be listed, leave it off, or throw with a reason.
   *
   * Excludes the file store: files are a separate axis with their own enumeration
   * ({@link FileStore.list}), not a namespace among the document stores.
   *
   * A namespace holding no documents may be omitted — "empty" and "absent" are not usefully different
   * to a caller that is about to read it. Implementations return the list sorted, so a diff of two
   * backends is stable.
   */
  namespaces?(): Promise<string[]>;
}

/**
 * What a {@link WatchVisibility} predicate decides on. A named object rather than positional parameters
 * because `kind`/`namespace`/`id` are three adjacent strings around two `Principal`s — an ordering an
 * implementation could get wrong silently.
 *
 * Populated by whoever consults the predicate; a frontend firehose fills it from the notification it is
 * about to fan out.
 */
export interface VisibilityQuery {
  /** The principal asking — the owner of the connection this fan-out would reach. */
  viewer:     Principal;
  /** The notification's `kind`. Present so an implementation can apply a policy PER KIND: some kinds are
   *  global, some are checked against the recipient (`viewer`), some against the sender (`origin`). Typed
   *  as the registry key for narrowing, but **open at runtime** like every `kind` — a plugin outside this
   *  build, or a bridged remote, can supply one, so `default` your switch and never assume exhaustiveness. */
  kind:       keyof Notifications;
  /** Routing namespace of the changed item — the axis a profile isolates. Absent when the kind addresses
   *  no item (a `RegistryChange`, or a plugin kind carrying a measurement or an external event). */
  namespace?: string;
  /** Store id of the changed item; drives the shared-in check. Absent with `namespace`. */
  id?:        string;
  /** Whose data the fact is about — `NotificationBase.principal`, the ownership axis, NOT attribution.
   *  Absent ⇒ a global fact. */
  origin?:    Principal;
}

/**
 * The per-connection visibility layer, registered by a storage backend that partitions per principal (the
 * profiles backend). Consumed by a frontend firehose to decide, per SSE connection, whether a given
 * notification is visible to that connection's principal. Absent ⇒ no partitioning, and every connection
 * sees everything.
 *
 * **The predicate is consulted for EVERY kind, and decides for itself which it filters** — so a
 * plugin-defined kind cannot be fanned out unfiltered with no hook capable of stopping it. Routing a
 * partitioned namespace and addressing a notification to a recipient are two different policies, and only
 * the implementation knows which of its kinds want which. One with nothing to say about a kind returns
 * `true`.
 */
export interface WatchVisibility {
  /**
   * The per-connection visibility predicate for ANY partitioned event stream (files, skills, …): would a
   * connection owned by `q.viewer` see this change? For a partitioning backend, true iff the viewer routes
   * `q.namespace` to the same partition as `q.origin` — `route(viewer, ns) === route(origin, ns)` — OR the
   * item is shared INTO the viewer's partition (the owner edits a shared-in item: origin=owner ≠ the
   * viewer's route, yet the viewer holds a live link to it). That yields the intended behavior uniformly:
   * global/base events for namespaces the viewer has NOT isolated, own-partition events for those it has,
   * plus live updates to items shared in from another partition. `q.origin` may be a partition principal
   * (files, tagged by the merge) or the acting principal (skills, stamped at write) — routing both sides
   * makes either correct.
   *
   * Fail OPEN on anything you do not recognise: a kind you have no policy for, or a query with no
   * `namespace`/`origin` to route on. A predicate that guesses `false` silently drops another party's
   * events; one that returns `true` leaves them exactly as unfiltered as they were before it registered.
   */
  visible(q: VisibilityQuery): boolean;
}

/**
 * Addressing for the file area, registered by a storage backend that partitions it per principal (the
 * profiles backend). It exists so a caller that must name a file area OUT OF BAND — in a URL a plain
 * browser GET will replay, with no ambient principal and no header to carry one — can do so without
 * reimplementing the backend's routing.
 *
 * **The token is a partition, never a principal.** The two are not interchangeable: one principal may
 * hold several profiles, and a profile may alias a namespace onto a third profile's partition, so the
 * partition serving a principal's files is not derivable from the principal id. Minting the token from
 * the identity in force instead attaches an addressable partition to files that are in the shared base
 * area, and points at an empty partition the moment one is created under that name.
 *
 * `current` and `enter` are one round trip and must stay each other's inverse: whatever `current`
 * returns, `enter` puts a reader back into the area those bytes were written to. Both live here rather
 * than on the consumer because only the backend knows how a token resolves — a frontend that
 * synthesised a principal from the token would be guessing at the routing again, one layer up.
 */
export interface FilePartition {
  /** The partition the CURRENT principal's file area resolves to, as an opaque token — or `undefined`
   *  for the shared base area, which needs no addressing (a bare path already reaches it). Never
   *  interpret the token: it is the backend's, and only `enter` gives it meaning. */
  current(): string | undefined;
  /** Run `fn` reading the file area named by `token` — the inverse of `current`. An unknown token
   *  resolves to whatever that backend serves for one; it is an address, not a capability, so it grants
   *  no access the caller's own gating (a file's `allowed` flag) does not already permit. */
  enter<T>(token: string, fn: () => Promise<T>): Promise<T>;
}

// ── Plugin interface ──────────────────────────────────────────────────────────

/**
 * What a plugin author writes. No identity — that is loader-established, not the author's to assign.
 * The loader turns a MatbotPluginSpec into a MatbotPlugin by stamping name/specifier/source.
 */
export interface MatbotPluginSpec {
  readonly apiVersion:  string;
  readonly manifest?:   PluginManifest;
  readonly provider?:   ProviderAdapterFactory;
  readonly tools?:      readonly Tool[];
  /**
   * When present, the runtime calls open(dotData) before creating the services object and uses the
   * returned backend for all Store and FileStore creation. The plugin must be listed before any plugin
   * whose setup() calls createStore. The host treats a boot-opened backend as owned by this plugin (as
   * if it had `register('StorageBackend', …)` in setup), so unloading the plugin reverts storage to the
   * host's own base and closes the backend. A backend swapped in *later* via register() does not take
   * effect immediately — see {@link MatbotRuntime.mounted}: it lands at the next quiescent edge so it
   * never splits a turn's compare-and-swap across two backends.
   *
   * `openAt` opens a store of this kind somewhere other than the one in use: a backup, or the far side of
   * a copy. Present means the plugin can open such a store, absent that it has only its one instance (a
   * caller must not fall back to `open`, which is the boot hook). It registers nothing, runs no `setup()`
   * and changes no module state, so it may be called any number of times, for any location, beside the
   * backend in use; the caller owns what it returns and closes it. A backend that cannot open here (wrong
   * runtime, no one to sign in) rejects with a classified failure. Where a plugin has both, `open` is
   * `openAt` over the data directory plus whatever marks a boot open.
   */
  readonly storageBackend?: {
    open?(dotData: string): Promise<StorageBackend>;
    openAt?(at: StorageLocation): Promise<StorageBackend>;
  };
  /**
   * Starts the plugin's one active run. May be called again after `teardown()`, on this module instance or on a
   * new one, so state belongs in here rather than in module variables. Plugins are set up one at a time, in the
   * order they load. The whole contract is docs/DEVELOPING.md, "The lifecycle contract".
   */
  setup?(services: MatbotMachine): Promise<void>;
  /**
   * Ends the run: on unload, reload and shutdown, and after a load that failed, when `setup()` may not have
   * finished or started. Resets whatever another `setup()` would create or depend on (timers, connections, module
   * variables); what was registered with the machine is removed for it. Abandoned after 10 seconds.
   */
  teardown?(): Promise<void>;
  installationMessage?(): Promise<string>;
}

/**
 * A loaded plugin: the author's spec plus the provenance the loader stamps at load time.
 * Every consumer (registry, tools, UI) sees this type and reads `.name` / `.specifier` off it.
 */
export interface MatbotPlugin extends MatbotPluginSpec {
  readonly name:      string;   // resolver.identify(specifier)
  readonly specifier: string;   // how it was loaded (config entry / pre-resolved)
  /** The stable URL the loader actually imported, minus any reload cache-bust stamp — a `file:` URL
   *  for local/remote-cached plugins, the bare specifier when nothing was pre-resolved. Lets a consumer
   *  map a loaded plugin back to its on-disk source without re-running specifier resolution (e.g.
   *  skills_compiler builds a types program over the live plugin set). Set by the loader; absent only
   *  on hosts that construct MatbotPlugin by hand. */
  readonly resolvedUrl?: string;
  readonly source?:   PluginSource;
  // The runtimes its package.json `keywords` declare, captured at load from the same value used for the pre-import
  // gate (the host reads it once; downstream just reads this). Absent ⇒ undeclared. Stored rather
  // than re-derived so `list` can report it offline and for remote plugins, whose config-entry
  // specifier (a github:/https URL) can't be resolved back to a package.json after the fact.
  readonly matbotRuntime?: readonly Runtime[];
  // The plugin's package.json `version`, read by the resolver at load (fs walk on node; baked manifest
  // in the browser). Absent ⇒ couldn't be read (no package.json, or a remote whose version isn't baked).
  // Loader-established provenance, like `name`/`matbotRuntime` — not the author's to declare.
  readonly version?: string;
  /** Each tool contract this plugin's source declares, by tool name, where the host has no compiler to
   *  read them with: a browser host reads them as it strips a fetched plugin, or a bundle's build bakes
   *  them. A browser ToolTypeIndex reads them here. Host-stamped, like `resolvedUrl`. */
  readonly toolContracts?: Readonly<Record<string, { params: string; result: string }>>;
}

/**
 * A machine-update flush. Returning a promise makes the edge *wait*: the deferred work is no longer
 * merely started at the edge but finished before the machine is handed to whoever asked to be
 * quiesced first. That matters for work that reads and rewrites a document the
 * next operation is about to read — a store edge deferred out of a turn lands in the window before
 * the next turn takes its copy, or not at all.
 */
export type Quiescer = (unregister: () => void) => void | Promise<void>;
