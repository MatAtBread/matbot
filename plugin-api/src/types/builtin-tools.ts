import type { PluginSource, Runtime } from '../plugin.js';
import type { ModelParameters } from './provider.js';
import type { ToolContract } from './tools.js';

/*
 * Call contracts for the two builtin admin tools that have BOTH a node and a browser implementation —
 * `plugin` (@matatbread/matbot-cli, @matatbread/matbot-browser) and `provider` (likewise).
 *
 * They live here, rather than beside either implementation, for three reasons.
 *
 * ONE DECLARATION, NOT TWO IDENTICAL ONES. A `ToolContracts` key is registered by declaration merging,
 * which requires every declaration of it to have the same type. Two implementations of one tool name
 * therefore cannot each describe themselves: the moment their shapes differ it is a TS2717, and since
 * the dts scan reads the checker rather than the Program's diagnostics, that error was invisible — one
 * declaration won on file order and its shape was emitted as the contract for whichever implementation
 * was actually loaded. Both tools now name the alias below, so the two declarations are the same
 * symbol and cannot drift; `buildMatbotToolsDts` reports it loudly if any pair ever does again.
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
 * Where the two runtimes genuinely differ, the shared shape carries the superset and the divergent
 * member is optional — absence is the honest encoding of "this runtime has nothing to report". Each
 * implementation's `inputSchema` is unchanged and still the enforcement point, per the multi-action
 * tool rule: loose schema, executor enforces.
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
  /** Second copies of a host singleton that something would resolve to. Absent ⇒ none, or a host that
   *  cannot tell (the browser resolves every specifier through one import map, so it cannot have two). */
  duplicateSingletons?: DuplicateSingleton[] | undefined;
}

/**
 * A second physical copy of `plugin-api` or `core`, found where something would actually resolve it.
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
  /** What resolves to it: plugin names, and/or the config directory. */
  reachedFrom: string[];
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

/** Result of the mutating `plugin` actions. `installationMessage` is the loaded plugin's own greeting. */
export interface PluginActionResult {
  message:              string;
  installationMessage?: string;
}

/**
 * The `plugin` tool's contract. Both implementations declare `plugin: PluginToolContract`.
 *
 * `reload`'s `refresh` is node-only in effect (it re-downloads a remote plugin's upstream source);
 * the browser resolves every specifier through its import map and ignores the flag.
 */
export type PluginToolContract =
  | ToolContract<PluginListResult,    { action: 'list' }>
  | ToolContract<DiscoveredPlugin[],  { action: 'discover_local' }>
  | ToolContract<PluginActionResult,  { action: 'add';       specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'remove';    specifier: string }>
  | ToolContract<PluginActionResult,  { action: 'reload';    specifier: string; refresh?: boolean }>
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
 * The `provider` tool's contract. Both implementations declare `provider: ProviderToolContract`.
 *
 * `add` is the superset of the two: `model` is optional because a self-contained browser adapter
 * supplies its own, while node's executor requires one; `credentialKey`/`credentialEnvVar` name where
 * node's vault should hold the secret, and the browser (which prompts and stores under its own key)
 * ignores them.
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
    plugin:   PluginToolContract;
    provider: ProviderToolContract;
  }
}

// Declared here rather than by either implementation, for the reason the contracts are: node's `plugin` and
// `provider` tools and the browser's raise the same gates, and one policy answers both.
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
