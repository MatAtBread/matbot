import type { MatbotPluginSpec, PluginSource, Runtime } from '../plugin.js';
import type { Message } from './messages.js';
import type { GateId, GateParts, PermissionGates } from './permission.js';
import type { ModelParameters, ProviderConfig, ProviderEntry } from './provider.js';
import type { SystemContextPart } from './system-context.js';
import type { NoParams, ToolContext, ToolContract } from './tools.js';

/*
 * Call contracts for core's builtin tools: the two admin tools, `plugin` and `provider`, each over storage its
 * host supplies, and `single_turn`, `about_matbot` and `gate_action`.
 *
 * They live here, rather than beside the implementation, for two reasons.
 *
 * NAMED SHAPES ARE AUGMENTABLE. These were inline object literals, which closed the one extension point
 * the rest of the API leans on: a host that overrides a builtin tool and returns a superset had no way
 * to say so (declaring its own arm is TS2717; declaring nothing inherits a shape it does not return).
 * Naming them applies the open-registry technique in DEVELOPING.md one level down — a host augments the
 * shape and never touches `ToolContracts`:
 *
 *   declare module '@matatbread/matbot-plugin-api' {
 *     interface LoadedPluginSummary { managedBy?: 'personal' | 'shipped' }
 *   }
 *
 * THE KEYS ARE DECLARED HERE TOO, not only the shapes. A host builds these tools itself rather than
 * loading them as plugins, so no loaded plugin's import graph reaches an implementation, and the
 * `ToolTypeIndex` scan — which roots at plugin-api and at what is loaded — found them only by globbing a
 * source checkout's `plugins/` tree. In an installed matbot there is no such tree, and the two tools a
 * model most needs to drive correctly were the two it was shown no contract for.
 *
 * Where hosts differ, the shape carries the superset and the member one host has nothing for is optional:
 * absence is the honest encoding of "this host has nothing to report".
 */

/** A tool as reported by `plugin`'s `list`/`builtinTools` — the name and blurb, not the schema. */
export interface ToolSummary {
  name:        string;
  description: string;
}

/**
 * A plugin the loader could not bring up — an incompatible runtime, an import that rejected, a module
 * that is not plugin-shaped, or a `setup()` throw. Recorded rather than discarded so the failure is
 * *graceful but not silent*: `plugin list` and the web plugins panel show which configured plugins
 * failed and why, instead of the failure vanishing into a boot-time console line. `error` is
 * pre-stringified (sidesteps the `unknown` catch-var); `name` is present only when it was known before
 * the failure.
 */
export interface FailedPlugin {
  specifier: string;
  name?:     string;
  error:     string;
}

/** One entry in `plugin list`'s `loaded`. */
export interface LoadedPluginSummary {
  name:       string;
  apiVersion: string;
  /** package.json `version`, read by the resolver at load. Absent ⇒ unreadable (no package.json, or a
   *  remote whose version isn't baked). */
  version?:   string;
  /** The stable URL the loader imported, minus any reload cache-bust stamp. Absent on a host that
   *  constructed the plugin by hand, and on runtimes with no meaningful URL to report. */
  resolvedUrl?: string;
  /** Every channel the plugin contributes through (`tools`, `hooks`, `storage`, registered service
   *  keys, …) — reflected from the registries, not declared. A service key appears only while this
   *  plugin's registration is the one in force. */
  types:      string[];
  /** Service keys this plugin registered that another plugin, or the host, now holds instead: a storage
   *  plugin whose backend another displaced. Absent ⇒ none, or a host that cannot tell. */
  displaced?: string[];
  tools:      ToolSummary[];
  specifier:  string;
  description?: string;
  matbotRuntime?: readonly Runtime[];
}

export interface PluginListResult {
  loaded:        LoadedPluginSummary[];
  configured:    string[];
  failed?:       FailedPlugin[] | undefined;
  /** Tools registered by the host rather than by any plugin. */
  builtinTools?: ToolSummary[] | undefined;
  /** Second copies of a host singleton that something imported. Absent ⇒ none, or a host that
   *  cannot tell (the browser resolves every specifier through one import map, so it cannot have two). */
  duplicateSingletons?: DuplicateSingleton[] | undefined;
}

/**
 * A second physical copy of `plugin-api` or `core` that something imported, or, on a host that does not record
 * imports, would resolve.
 *
 * Reported rather than repaired: duplication is survivable by design (singleton state lives on
 * `globalThis`, errors are brand-checked rather than `instanceof`'d — see docs/duplicate-singletons.md),
 * and replacing a package-manager-installed directory with a symlink invites the next `install` to undo it.
 */
export interface DuplicateSingleton {
  /** The singleton's package name. */
  package:     string;
  /** The version this host is running. */
  hostVersion: string;
  /** The version the other copy declares. */
  version:     string;
  /** The other copy's real directory — symlinks resolved, which is how a link to the host is excluded. */
  dir:         string;
  /** What was given it: plugins and other packages by name, the config directory, the application. */
  reachedFrom: string[];
  /** The host gives those importers its own copy instead, so this one is not loaded. Reported only when it is
   *  a newer minor than the host's, and so may export what the host's does not. */
  redirected?: boolean;
}

/** One installable plugin found by `plugin discover_local`. */
export interface DiscoveredPlugin {
  specifier:    string;
  name:         string;
  description:  string;
  version?:     string;
  /** `type` categorises the origin; `uri` is the concrete location as a scheme-qualified URI — `file://…`
   *  on disk, the `https://…` it was fetched from for a cached remote. Optional because it is the one
   *  member with no browser analogue: a baked-but-idle plugin was inlined into the artifact and has no
   *  location to name. Absent ⇒ nothing to resolve it back to, not "unknown origin". */
  source?:      { type: PluginSource; uri: string };
  matbotRuntime?: readonly Runtime[];
  /** Which config section already references this specifier, or `null` if none does. */
  configuredVia: 'plugins' | 'providers' | null;
}

/** One plugin a registry has, found by `plugin discover_remote`. Its `name` is what `add` takes. */
export interface RemotePlugin {
  name:          string;
  /** The latest version, as the registry's search has it: one that proxies another can be behind. */
  version?:      string;
  /** Its publisher's words, as is everything here. */
  description:   string;
  /** Always includes this host's: only those are looked for. */
  matbotRuntime: readonly Runtime[];
  /** The registry account that published it, where the registry says. */
  publisher?:    string;
}

/** What `plugin discover_remote` found, and where. */
export interface RemotePlugins {
  registry: string;
  /** Those not already here: neither loaded, failed nor configured, nor among what `discover_local` offers. */
  plugins:  RemotePlugin[];
  /** Set when the call did not wait (`wait: false`) and a search is running: `plugins` is what the last one found,
   *  if there was one. Its end is an `ItemChange` in the namespace `plugin-registry`. */
  searching?: true;
}

/** Result of the mutating `plugin` actions. `installationMessage` is the loaded plugin's own greeting. */
export interface PluginActionResult {
  message:              string;
  installationMessage?: string;
}

/**
 * The `plugin` tool's contract (core's `createPluginTool`, over each host's `ExtraPlugins`).
 *
 * `reload` runs a plugin again from the copy already here; `refresh` fetches it again first, ignoring any
 * cached copy. For a plugin nothing is cached of (a path, an installed package), refresh is a reload.
 */
export type PluginToolContract =
  | ToolContract<PluginListResult,    { action: 'list' }>
  | ToolContract<DiscoveredPlugin[],  { action: 'discover_local' }>
  | ToolContract<RemotePlugins,       { action: 'discover_remote'; wait?: boolean }>
  | ToolContract<PluginActionResult,  { action: 'add';       specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'remove';    specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'reload';    specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'refresh';   specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'store-key'; key: string }>;

/** One configured provider profile as reported by `provider list`. */
export interface ProviderSummary {
  name:           string;
  /** The adapter's module specifier — the `module:` key in matbot.yaml. */
  module:         string;
  model:          string;
  /** Whether a credential is on file. Never the credential itself. */
  hasCredentials: boolean;
  endpoint?:      string;
  parameters?:    ModelParameters;
  maxRounds?:     number;
  /** Present on an alias: the profile it runs on. The other fields are then that profile's, for
   *  information — `update` changes the profile under its own name, and a picker skips these rows. */
  alias?:         string;
  /** On a profile: the aliases that run on it. Absent ⇒ none. */
  aliases?:       string[];
}

/** An adapter a `provider add` could name, offered by runtimes that can enumerate them. */
export interface AvailableProvider {
  label:          string;
  module:         string;
  endpointHint?:  string;
  modelHint?:     string;
  /** Needs no endpoint/model/API key (e.g. a self-contained local adapter): the browser wizard hides
   *  those fields and submits just a name, using `modelHint` as the model. */
  selfContained?: boolean;
}

export interface ProviderListResult {
  /** Profiles and aliases, in configured order. */
  providers: ProviderSummary[];
  /** The adapters this runtime can offer. Present in the browser, where the set was baked into the
   *  artifact and is therefore knowable; absent on node, which discovers adapters through
   *  `plugin discover_local` instead of enumerating them here. */
  adapters?: AvailableProvider[];
}

export interface ProviderActionResult {
  message: string;
}

/**
 * The fields `provider update` can change on an existing profile, and the whole of them.
 *
 * `null` clears a field, absent leaves it alone — `undefined` cannot mean "clear", since it is already
 * what an unsupplied optional looks like. `model` takes no `null`: a profile without one is unrunnable.
 *
 * Two fields are deliberately absent. **`credentials`**, because it is the one member of a profile that
 * `provider list` does not report back (it projects to `hasCredentials`, and a secret must not ride the
 * transcript) — so a caller cannot read-modify-write it, and an `update` that accepted it would have to
 * guess between rewriting a `${NAME}` reference and replacing a literal. Credentials are
 * `plugin store-key`'s, which addresses the vault name directly. (An `endpoint` moved to another origin does
 * change them, by policy — see `applyProviderPatch`.) And **`module`**, because changing the
 * adapter re-opens every resolution question `add` answers (is it loaded, does it resolve by package
 * name, is it even a provider adapter); `remove` + `add` is the honest route for that.
 *
 * A named shape rather than an inline arm because the browser's `ProviderAdmin.update` takes the same
 * patch, and because it is the augmentable half — a host whose profiles carry an extra field adds it
 * here without touching `ToolContracts`.
 */
export interface ProviderPatch {
  model?:      string;
  endpoint?:   string | null;
  parameters?: ModelParameters | null;
  maxRounds?:  number | null;
}

/**
 * The `provider` tool's contract: core's, over the profiles each host keeps.
 *
 * `model` is optional on `add` because a self-contained adapter supplies its own. `credentialKey` names the
 * credential field, and `credentialEnvVar` a secret the vault already holds, to use instead of asking.
 *
 * `update` carries no credential of any kind — see {@link ProviderPatch}. It refuses an alias, whose one
 * field is its target and is set by `alias`; `remove` takes either.
 */
export type ProviderToolContract =
  | ToolContract<ProviderListResult,   { action: 'list' }>
  | ToolContract<ProviderActionResult, {
      action:            'add';
      name:              string;
      module:            string;
      model?:            string;
      endpoint?:         string;
      credentialKey?:    string;
      credentialEnvVar?: string;
      parameters?:       ModelParameters;
      maxRounds?:        number;
    }>
  | ToolContract<ProviderActionResult, { action: 'update'; name: string } & ProviderPatch>
  | ToolContract<ProviderActionResult, { action: 'remove'; name: string }>
  /** Create the alias `name`, or point it at another profile: `alias` names the profile it runs on. */
  | ToolContract<ProviderActionResult, { action: 'alias'; name: string; alias: string }>;

declare module './tools.js' {
  interface ToolContracts {
    plugin:       PluginToolContract;
    provider:     ProviderToolContract;
    single_turn:  ToolContract<SubTurnResult, SubTurn>;
    about_matbot: ToolContract<AboutMatbot, NoParams>;
  }
}

// Declared here, for the reason the contracts are: a host builds these tools, so no loaded plugin's import
// graph reaches core's declaration of them.
declare module './permission.js' {
  interface PermissionGates {
    /** Install a plugin, by the specifier as typed. */
    'plugin.add':                { specifier: string };
    /** Load a configured plugin that is not loaded. */
    'plugin.load':               { plugin: string };
    /** Load a plugin's changed code in place of what was approved. */
    'plugin.reload':             { plugin: string };
    'plugin.remove':             { plugin: string };
    /** Install the dependencies a refreshed remote plugin now declares. */
    'plugin.provision-deps':     { specifier: string };
    /** Uninstall the npm package adding a plugin installed. */
    'plugin.npm-uninstall':      { package: string };
    /** Delete what adding a plugin provisioned, in this directory. */
    'plugin.remove-provisioned': { directory: string };
    'provider.add':              { profile: string };
    'provider.add-unverified':   { profile: string };
    'provider.add-unlisted':     { profile: string };
    'provider.update':           { profile: string };
    'provider.update-unverified':{ profile: string };
    'provider.update-unlisted':  { profile: string };
    'provider.remove':           { profile: string };
    'provider.alias':            { profile: string };
  }
}

// ── What a host supplies to core's plugin and provider tools (`MatbotRuntime.createPluginTool` and
//    `createProviderTool`) ──

/**
 * Where a host keeps the plugins added at run time, so they load again at its next start, and how it puts
 * one in place: the CLI's list is matbot.yaml's `plugins:` and it installs with npm; the web bundle's is a
 * list in its own storage and it installs nothing. `list()` is what was added; the host loads its own
 * baseline besides. The tool is the one writer of this list while the machine runs.
 *
 * Everything past `list`/`add`/`remove` is optional, for a host that has it to do.
 */
export interface ExtraPlugins {
  list(): Promise<string[]>;
  add(specifier: string): Promise<void>;
  remove(specifier: string): Promise<void>;
  /** What could be added: the host's own answer, since where plugins are (a directory, a bundle, a registry)
   *  is the host's. Absent, the tool says it has none to offer. */
  discover?(): Promise<readonly DiscoveredPlugin[]>;
  /** The URL of the npm registry `add` installs a package name from, which `discover_remote` searches. Absent,
   *  the tool says it has none to search. */
  registry?(): Promise<string>;
  /** What adding `specifier` takes here, worked out before the user is asked: anything refused is refused
   *  before then. Absent, the specifier is recorded and loaded as it is. */
  install?(specifier: string): Promise<PluginInstall>;
  /** After a remove: take back what installing put in place, asking through `ctx.gate` before anything the
   *  user may want kept. Yields progress. */
  uninstall?(specifier: string, ctx: ToolContext): AsyncIterable<string>;
  /** For `refresh`: what fetching the plugin again takes, or undefined when nothing it has is cached (a path,
   *  an installed package), and refresh is a reload. Absent, refresh loads through the host's own refresh. */
  refetch?(specifier: string): Promise<PluginRefetch | undefined>;
  /** Whether the code a reload would load is not the code that was approved: undefined when the plugin was
   *  not loaded in this process. Absent, a reload of a loaded plugin is not asked about. */
  codeChanged?(specifier: string): Promise<boolean | undefined>;
  /** What to say about a load that failed, when the host knows more than the loader's error. */
  explain?(specifier: string, error: unknown): string | undefined;
  /** More for `list` to report about the plugins this host has. */
  listDetails?(loaded: readonly LoadedPluginSummary[]): Promise<Partial<PluginListResult>>;
  /** The host's part of the tool's description: what a specifier may be here, and what add and remove do. */
  readonly description?: string;
}

/** What adding a plugin takes, as `ExtraPlugins.install` works it out. */
export type PluginInstall =
  | { readonly refused: string }
  | { readonly configured: string }
  | PluginInstallPlan;

export interface PluginInstallPlan {
  /** What is recorded and loaded: a host may record a package's name where it was asked for by its path. */
  readonly specifier:    string;
  /** The package's name, when it is known before loading: one already loaded is refused. */
  readonly name?:        string;
  readonly description?: string;
  /** What else installing it installs, listed in the approval. */
  readonly packages?:    readonly string[];
  /** Where those go, said after the count: " into its cache directory". */
  readonly where?:       string;
  /** Said before the question. */
  readonly notes?:       readonly string[];
  /** Approved: put everything in place. Throws, with what to tell the user, having left nothing behind. */
  apply?(): AsyncIterable<string>;
  /** Not approved: drop what working it out left. */
  discard?(): Promise<void>;
  /** The plugin can never load here: take back everything `apply` did. Yields progress. */
  undo?(): AsyncIterable<string>;
}

/** Fetching a plugin again, as `ExtraPlugins.refetch` sets it up: the cached copy is set aside first. */
export interface PluginRefetch {
  /** Fetch it. `changed` is whether its code is not what was approved (undefined: not loaded in this process);
   *  `packages`, what its new copy declares that is not yet installed. */
  fetch(): Promise<{ changed?: boolean; packages?: readonly string[] }>;
  /** Install `packages`. Throws with the reason. */
  apply(): AsyncIterable<string>;
  /** The new copy loaded: drop the one set aside. */
  keep(): Promise<void>;
  /** Put the copy set aside back, dropping anything planned. False when there was none. */
  restore(): Promise<boolean>;
}

export type ProviderFactory = NonNullable<MatbotPluginSpec['provider']>;

/** An adapter as a host found it: what to store as the profile's `module`, and its factory where core could
 *  not import one by that name (a path relative to the host's project, say). */
export interface ResolvedAdapter extends AvailableProvider {
  readonly provider?: ProviderFactory;
}

/**
 * Where a host keeps its provider profiles, for core's `provider` tool, which decides everything else: what
 * is asked, what is checked, and what a change means. Each method persists one change and registers it
 * live; none of them asks anyone.
 */
export interface ProviderAdmin {
  /** The live set: what is listed, and what every change is checked against before it is asked about. */
  readonly providers: ReadonlyMap<string, ProviderEntry>;
  /** The adapters a profile can be added on. Read each time the tool is described or called. */
  readonly available: readonly AvailableProvider[];
  /** Persist a new profile — its credentials are `${NAME}` references the vault holds — and register it. */
  add(cfg: ProviderConfig): Promise<void>;
  /** Persist and register a changed profile. Throws, with a message for the caller, when it cannot. */
  update(next: ProviderConfig): Promise<void>;
  /** `false` ⇒ no such entry. Throws, with a message for the caller, when it cannot be removed. */
  remove(name: string): Promise<boolean>;
  /** Create or repoint the alias `name` so it runs on the profile `target`, and persist it. Absent, this
   *  host stores no aliases, and the tool's `alias` action says so. */
  alias?(name: string, target: string): Promise<void>;
  /** The adapter `module` names, by any spelling this host knows, loading it if need be. Absent or
   *  undefined, it is looked for in `available` by module, label or index. */
  adapter?(module: string, ctx: ToolContext): Promise<ResolvedAdapter | undefined>;
  /** Why `endpoint` cannot be reached, or undefined when it can. Absent where a probe means nothing (a page,
   *  which CORS keeps from reaching most endpoints). */
  probe?(endpoint: string): Promise<string | undefined>;
  /** Why `cfg` cannot be stored as it is, or undefined when it can. */
  unstorable?(cfg: ProviderEntry): string | undefined;
  /** What an update costs here beyond the change itself, shown with its approval so it is seen before it
   *  happens (a regenerated block losing its comments, say). */
  readonly updateNote?: string;
  /** This host's part of the tool's description: where profiles are kept, and what that means. */
  readonly description?: string;
}

// ── single_turn, about_matbot and gate_action: core's own tools, declared here for the same reason ──

/** A turn as a model and the validators see it. `system` is for a turn without tools and `transcript` for one
 *  with them; the executor refuses either on the other kind. */
export interface SubTurn {
  prompt:      string;
  context?:    string;
  tools?:      boolean;
  provider?:   string;
  system?:     string;
  attach?:     string[];
  transcript?: boolean;
}

/** What a turn says. A turn with tools adds the calls it made, and its own messages when it asked for a
 *  `transcript`. Every name here is spelt out in every tool description of every turn. */
export interface SubTurnResult {
  text:       string;
  toolCalls?: { name: string; input: unknown; isError: boolean }[];
  messages?:  Message[];
}

/** What `about_matbot` reports. */
export interface AboutMatbot {
  version:         string;
  about:           string;
  currentProvider: string | undefined;
  /** The system prompt in force, exactly as the model receives it — the joined `systemContext`
   *  texts. `null` when no contributor produced anything (there is then no system message at all). */
  systemPrompt:    string | null;
  /** The same text kept apart and attributed, so a contribution can be traced to its plugin. */
  systemContext:   SystemContextPart[];
  /** Each service in force (`StorageBackend`, `Vault`, …) and the plugin providing it, by package
   *  name; `(host)` for the host's own. Absent when the tool was built with no way to enumerate them. */
  services?:       Record<string, string>;
}

/** The standing answers in force for one gate in one scope: the subjects they cover, each the parts it names —
 *  `{}` is every subject. There is no row for "no answer" — a gate with none simply is not reported, because
 *  an absent key says nothing about the behaviour. It is not "this will ask": what happens then is the call
 *  site's `fallback` when nobody is reachable, and whatever policy is registered when someone is. Reporting a
 *  row there would be inventing a fact.
 *
 *  `session` absent means everywhere; present, the answer holds only in that session (or at that door, for a
 *  `#` sentinel such as `#http`). `inMemory` marks a session answer kept in this process, which a restart
 *  forgets.
 *
 *  What is *in effect*, never what is pinned — a stored answer and an installation's
 *  `default_settings:` floor read identically, because the question a caller has is "will this prompt
 *  appear?" and the two are the same answer to it. */
export interface GateAnswer {
  gate:      string;
  subjects:  readonly GateParts[];
  session?:  string;
  inMemory?: true;
}

/** One standing answer, addressable on its own: what `list` reports and `clear` takes back by `id`.
 *  `subject` is the parts it names (`{}`: every subject of the gate), `label` the same as one line of prose;
 *  `session` and `inMemory` as for {@link GateAnswer}.
 *
 *  The id is a digest of what the entry IS (allow or deny, gate, scope, subject, where it is kept), not a
 *  position or a handle this tool keeps: so it needs no state between the two calls, the same entry has the
 *  same id on every listing, and an id that no longer matches anything is an entry that has since gone —
 *  never a different one that took its place. */
export interface GateEntry {
  id:        string;
  gate:      string;
  effect:    'allow' | 'deny';
  subject:   GateParts;
  label:     string;
  session?:  string;
  inMemory?: true;
}

/** A declared gate's parts, and the `caller` every gate has (CALLER_PART) — any of them left out for "any". */
type SubjectOf<G extends GateId> = Partial<PermissionGates[G] & { caller: string }>;

/** An arm per declared gate, so the subject a call names is that gate's parts. */
type PerGate<A extends string, Required extends boolean, Extra> = {
  [G in GateId]: { action: A; gate: G } & (Required extends true ? { subject: SubjectOf<G> } : { subject?: SubjectOf<G> }) & Extra
}[GateId];

/** `gate_action`'s arms, by action. Named, as the `plugin` and `provider` contracts are, so the tool-type index
 *  refers to it rather than copying the local types it is built from. */
export type GateActionContract =
  // `denials` is the same shape for what is refused unasked: present only when there is one.
  | ToolContract<{ answers: GateAnswer[]; denials?: GateAnswer[] }, { action: 'get'; gate?: string }>
  | ToolContract<{ entries: GateEntry[] }, { action: 'list'; gate?: string; match?: string }>
  | ToolContract<{ cleared: string[]; message: string }, { action: 'clear'; ids: string[] }>
  // Every gate, or one gate whole.
  | ToolContract<{ cleared: string[]; message: string }, { action: 'clear'; gate?: string }>
  | ToolContract<{ cleared: string[]; message: string }, PerGate<'clear', true, {}>>
  // A standing denial, everywhere, once the user confirms it. `subject` absent denies every subject of the
  // gate. `denied` is the entry as "list" reports it, absent when nothing was stored.
  | ToolContract<{ denied?: GateEntry; message: string }, PerGate<'deny', false, {}>>
  // A standing allow at a DOOR nobody stands behind (`#http`, the default), once the user confirms it.
  // `allowed` is the entry as "list" reports it, absent when nothing was stored.
  | ToolContract<{ allowed?: GateEntry; message: string }, PerGate<'allow', true, { door?: string }>>
  // Where a "for this session" answer is kept. `store` absent reports it; `null` reverts to the
  // installation's configured default (memory, unless configured otherwise).
  | ToolContract<SessionStoreReport, { action: 'session-store'; store?: SessionStore | null }>;

declare module './tools.js' {
  interface ToolContracts {
    gate_action: GateActionContract;
  }
}

declare module './permission.js' {
  interface PermissionGates {
    /** Forget a standing denial: `gate` the gate it refuses, `answer` what it refuses, as prose. Asked every time. */
    'gate_action.forget-denial': { gate: string; answer: string };
    /** Store a standing denial. Asked every time. */
    'gate_action.deny':          { gate: string; answer: string };
    /** Store a standing allow at a door. Asked every time. */
    'gate_action.allow':         { gate: string; door: string; answer: string };
  }
}

/** Where the default policy keeps an answer given "for this session". */
export type SessionStore = 'memory' | 'settings';

export interface SessionStoreReport {
  store:   SessionStore;
  /** Answers moved from memory into settings by switching to `settings` — present only when some were. */
  moved?:  number;
  message: string;
}
