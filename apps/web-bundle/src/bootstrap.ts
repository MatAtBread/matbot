import {
  getPluginNameForSpecifier, isMissingSecretError, loadPlugins,
  ProviderRegistryImpl, applyProviderPatch, movedCredentialKeys, assembleMachine, preScanStorage,
  aliasProblem, isProviderAlias, providerRows, createPluginTool, createProviderTool,
} from '@matatbread/matbot-core';
import type {
  ProviderAlias, ProviderConfig, ProviderEntry, Vault, Principal, Runtime, ProviderPatch,
} from '@matatbread/matbot-plugin-api';
import { BrowserStorageBackend } from '@matatbread/matbot-browser';
import { createHost, installCarriers, createBrowserToolTypeIndex, extractToolContracts, collectContractAliases } from '@matatbread/matbot-host-web';
import type { BrowserToolTypeIndexHandle, KnownPlugin } from '@matatbread/matbot-host-web';
import { LocalStorageVault } from './local-vault.js';
import { localExtraPlugins } from './extra-plugins.js';
import { runProviderSetup, type AvailableProvider, type ProviderDraft } from './setup.js';

/** Shape of the inlined config baked into the artifact (the browser analogue of matbot.yaml). */
export interface BrowserConfig {
  plugins:   string[];                                    // importable specifiers (synthetic ids)
  providers: Record<string, StoredProvider>; // a profile's module is already an importable specifier
  /** Adapter types the startup wizard can offer when no provider is configured. */
  availableProviders: AvailableProvider[];
  /** Baked-but-idle plugins (the browser analogue of node's on-disk packages): present in the
   *  artifact + import map but not auto-loaded, offered for on-demand load by package name. */
  availablePlugins?: { name: string; specifier: string; matbotRuntime?: readonly Runtime[]; description?: string }[];
  defaultProvider?: string;
  /** Boot identity for this single-principal realm. Absent ⇒ the anonymous web user.
   *  A user-associated bundle (served per-tenant) bakes the tenant's identity here. */
  principal?: Principal;
  /** Read-only floor for plugin settings, keyed by plugin NAME (the settings namespace) — the browser
   *  analogue of `default_settings:` in matbot.yaml, baked into the bundle. A stored value always wins
   *  and nothing writes back here, so a bundle rebuild is the only thing that changes a default. */
  defaultSettings?: Record<string, Record<string, unknown>>;
}

/** A provider entry as baked or persisted, keyed by its name: a profile, or an alias of one. */
export type StoredProvider = Omit<ProviderConfig, 'name'> | Omit<ProviderAlias, 'name'>;

const PROVIDERS_KEY = 'matbot.providers';

function loadPersistedProviders(): Record<string, StoredProvider> {
  try {
    const raw = globalThis.localStorage?.getItem(PROVIDERS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, StoredProvider>) : {};
  } catch { return {}; }
}

function savePersistedProvider(cfg: ProviderEntry): void {
  const cur = loadPersistedProviders();
  const { name, ...rest } = cfg;
  cur[name] = rest;
  try { globalThis.localStorage?.setItem(PROVIDERS_KEY, JSON.stringify(cur)); } catch { /* unavailable */ }
}

function removePersistedProvider(name: string): void {
  const cur = loadPersistedProviders();
  if (!(name in cur)) return;
  delete cur[name];
  try { globalThis.localStorage?.setItem(PROVIDERS_KEY, JSON.stringify(cur)); } catch { /* unavailable */ }
}

export interface BootEnv {
  config:    BrowserConfig;
  /** specifier → canonical plugin name, baked by the assembler so the resolver needn't walk a tree. */
  specNames: Record<string, string>;
  /** specifier → declared matbotRuntime, baked by the assembler; absent entry means "not declared". */
  specRuntimes?: Record<string, readonly Runtime[]>;
  /** specifier → package.json version, baked by the assembler; absent entry means "couldn't read". */
  specVersions?: Record<string, string>;
  /** The web-bundle's own package version, baked by the assembler — reported by `about_matbot`. */
  harnessVersion?: string;
  /** Per-tool wire contracts ({ params, result }) the assembler derived with the node TypeScript compiler
   *  at build time (the browser has no compiler/fs). Fed to the browser ToolTypeIndex so built-in tools
   *  carry the SAME real TS contracts in their wire descriptions as on node. */
  toolContracts?: Record<string, { params: string; result: string }>;
}

const WEB_USER: Principal = { id: 'web-user', type: 'user' };

/** Resolve `${NAME}` placeholders, prompting (once, persisted) for any the vault is missing. */
async function resolveInteractive(ref: string, vault: Vault): Promise<string> {
  for (;;) {
    try {
      return await vault.resolve(ref);
    } catch (e) {
      if (!isMissingSecretError(e)) throw e;
      for (const name of e.missingKeys) {
        const val = globalThis.prompt?.(`matbot needs the secret "${name}" (e.g. an API key):`) ?? '';
        if (!val.trim()) throw new Error(`No value provided for required secret "${name}".`);
        await vault.writeSecret(name, val.trim());
      }
    }
  }
}

export async function boot(env: BootEnv): Promise<void> {
  const { config, specNames } = env;
  const specRuntimes = env.specRuntimes ?? {};
  const specVersions = env.specVersions ?? {};

  // One identity for the whole page; a per-tenant bundle bakes its tenant's.
  installCarriers(config.principal ?? WEB_USER);

  // The boot vault. A plugin may `register('Vault', impl)` over it (e.g. a Drive-backed one).
  const bootVault: Vault = new LocalStorageVault();

  // Store a wizard draft: key in the vault under a derived name, persist the config (with a ${ref},
  // never the raw key) to localStorage, and return the runnable config. A self-contained provider
  // (no endpoint/key — e.g. a local demo adapter) persists neither: only model + module.
  const persistDraft = async (draft: ProviderDraft, vault: Vault): Promise<ProviderConfig> => {
    let credentials: Record<string, string> | undefined;
    if (draft.apiKey) {
      const varName = 'APIKEY_' + draft.name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
      // createSecret, not writeSecret: the entered value may already be a key name (a vault
      // substitution the user typed instead of the secret) or a value already stored under another
      // name — reference whatever name it canonicalises to, only minting APIKEY_<NAME> for a genuinely
      // new value. Mirrors the node `provider` tool.
      const keyName = await vault.createSecret(varName, draft.apiKey);
      credentials = { apiKey: '${' + keyName + '}' };
    }
    const cfg: ProviderConfig = {
      name:   draft.name,
      module: draft.module,
      model:  draft.model,
      ...(draft.endpoint   ? { endpoint: draft.endpoint } : {}),
      ...(credentials      ? { credentials }              : {}),
      ...(draft.parameters && Object.keys(draft.parameters).length > 0
        ? { parameters: draft.parameters as NonNullable<ProviderConfig['parameters']> }
        : {}),
    };
    savePersistedProvider(cfg);
    return cfg;
  };

  // The live provider registry mirrors matbot.yaml's, name-keyed. Baked providers (if any) are overlaid
  // by anything the user configured in a previous session. Build the seed map first so the registry
  // snapshots it as the boot baseline (what `revert` restores to); its ReadonlyMap surface serves reads,
  // and register/remove/revert are the sanctioned write path.
  const providerSeed = new Map<string, ProviderEntry>();
  for (const [name, cfg] of Object.entries(config.providers))         providerSeed.set(name, { ...cfg, name });
  for (const [name, cfg] of Object.entries(loadPersistedProviders())) {
    if ('alias' in cfg) { providerSeed.set(name, { name, alias: cfg.alias }); continue; }
    // A provider persisted by an OLDER bundle may carry a build-specific synthetic `mbmod:` module id
    // that no longer exists in this build's import map. Left as-is it imports as an unknown-scheme URL
    // (the `mbmod:` CORS/ERR_FAILED boot failure). Repair a still-known synthetic id to its stable
    // package name (what the wizard now persists); drop a stale-across-builds one with a clear notice
    // rather than seeding a guaranteed-broken provider. A plain package name passes through untouched.
    let module = cfg.module;
    if (module.startsWith('mbmod:')) {
      const canonical = specNames[module];
      if (canonical === undefined) {
        console.warn(`[matbot] provider "${name}" was saved with a stale, build-specific module ("${module}") that this build can't resolve — skipping it. Re-add the provider to fix.`);
        continue;
      }
      module = canonical;
    }
    providerSeed.set(name, { ...cfg, name, module });
  }
  // An alias whose target is gone (a baked profile a newer bundle dropped, say) is skipped with a notice,
  // as a stale module is above: refusing the whole set would leave the page unable to boot at all.
  for (const e of [...providerSeed.values()]) {
    const problem = isProviderAlias(e) ? aliasProblem(providerSeed, e) : undefined;
    if (problem !== undefined) {
      console.warn(`[matbot] skipping provider alias "${e.name}": ${problem}`);
      providerSeed.delete(e.name);
    }
  }
  const providers = new ProviderRegistryImpl(providerSeed);

  // First run (or cleared storage): collect the full provider config — name, adapter, URL, model, key.
  if (providers.size === 0) {
    const cfg = await persistDraft(await runProviderSetup(config.availableProviders, { cancelable: false }), bootVault);
    providers.set(cfg.name, cfg);
  }

  const providerSpecs = [...new Set([...providers.values()].flatMap(p => isProviderAlias(p) ? [] : [p.module]))];
  const preScanned = await preScanStorage([...providerSpecs, ...config.plugins].map(spec => ({ spec, importSpec: spec })), '');

  // What the bundle was built with: its plugins by their synthetic ids and their package names.
  const known: Record<string, KnownPlugin> = {};
  for (const [spec, name] of Object.entries(specNames)) {
    const runtimes = specRuntimes[spec], version = specVersions[spec];
    known[spec] = { name, ...(runtimes !== undefined ? { runtimes } : {}), ...(version !== undefined ? { version } : {}) };
  }
  // Read when a plugin is fetched, which is after the index exists.
  let toolTypeIndex: BrowserToolTypeIndexHandle | undefined;
  const host = createHost({
    known,
    onSources(sources) {
      const aliases: Record<string, string> = {};
      for (const s of sources) Object.assign(aliases, collectContractAliases(s));
      for (const s of sources) toolTypeIndex?.addContracts(extractToolContracts(s, aliases));
    },
  });

  const bootBackend = new BrowserStorageBackend();
  // The browser has no matbot.yaml, so the plugins a user adds are listed in the boot backend instead —
  // pinned to it, so a backend a plugin swaps in (Google Drive) cannot take the list somewhere the next
  // boot does not look.
  // What the bundle offers to add is what it was built with, idle until asked for.
  const extras = localExtraPlugins(bootBackend, async () => (config.availablePlugins ?? []).map(p => ({
    specifier:     p.specifier,
    name:          p.name,
    description:   p.description ?? '',
    configuredVia: null,
    ...(p.matbotRuntime !== undefined ? { matbotRuntime: p.matbotRuntime } : {}),
  })));

  const { services, loaded } = assembleMachine({
    bootBackend,
    preScanned,
    vault:           bootVault,
    providers,
    defaultSettings: config.defaultSettings !== undefined ? new Map(Object.entries(config.defaultSettings)) : undefined,
    // A missing secret is asked for, once, and persisted — the browser has no .env to edit.
    resolveSecret:   resolveInteractive,
    version:         env.harnessVersion ?? '?',
    builtinTools:    [createPluginTool(extras)],
    host,
  });

  // Registry-driven ToolTypeIndex (the node tool-types plugin is node-only): derives a .d.ts from live
  // tools' toolContract/inputSchema so function-tools' `types` action returns real declarations. Seeded with
  // the assembler-baked contracts so built-in tools carry real params+result (not just `unknown`) — the same
  // wire TS as node. No tsc, so check() is a no-op (guess-and-run). function-tools reads it per-call.
  toolTypeIndex = createBrowserToolTypeIndex(services, env.toolContracts);
  void services.register('ToolTypeIndex', toolTypeIndex);

  // Apply a provider draft: persist it (config → localStorage, key → vault), load the adapter plugin
  // if new, canonicalise its module to the plugin name, and register it in the live providers map.
  // Shared by the wizard (UI), the runtime "+ Add provider" bridge, and the `provider` tool (LLM).
  const applyDraft = async (draft: ProviderDraft): Promise<string> => {
    const cfg = await persistDraft(draft, services.Vault);
    let name = getPluginNameForSpecifier(cfg.module);
    if (name === undefined) {
      await loadPlugins([cfg.module], services);
      name = getPluginNameForSpecifier(cfg.module);
    }
    providers.register(name !== undefined ? { ...cfg, module: name } : cfg);
    return cfg.name;
  };
  // Patch an existing profile: merge, persist, re-register. `update` carries no credential, so the stored
  // `${ref}` (or its absence) rides through untouched — unless the endpoint moves origin, when the vault is
  // asked only for a fresh key name (see applyProviderPatch). The adapter cannot change, so nothing needs
  // loading. A *baked* provider gets persisted to localStorage
  // by this, which is right: the seed overlay reads persisted profiles over baked ones, so the edit is
  // an override that survives a reload rather than one the next boot silently discards.
  const updateProvider = async (name: string, patch: ProviderPatch): Promise<readonly string[] | undefined> => {
    const cur = providers.get(name);
    if (cur === undefined || isProviderAlias(cur)) return undefined;
    const next = applyProviderPatch(cur, patch, services.Vault);
    savePersistedProvider(next);
    providers.register(next);
    return movedCredentialKeys(cur, next);
  };

  const removeProvider = async (name: string): Promise<boolean> => {
    if (!providers.has(name)) return false;
    providers.remove(name);
    removePersistedProvider(name);
    return true;
  };

  // Registered first, so a target the registry refuses is never persisted.
  const aliasProvider = async (name: string, target: string): Promise<void> => {
    providers.register({ name, alias: target });
    savePersistedProvider({ name, alias: target });
  };

  // The portable `provider` tool — list/add/remove over the same persistence the wizard uses.
  services.tools.register(createProviderTool({
    available: config.availableProviders,
    list: () => providerRows(providers, p => ({
      name: p.name, module: p.module, model: p.model,
      ...(p.endpoint   !== undefined ? { endpoint:   p.endpoint   } : {}),
      ...(p.parameters !== undefined ? { parameters: p.parameters } : {}),
      // Reported because `update` can set it: a field a caller can change but not read back is one it
      // cannot reason about, which is the whole reason `update` refuses to touch credentials.
      ...(p.maxRounds  !== undefined ? { maxRounds:  p.maxRounds  } : {}),
      hasCredentials: p.credentials?.['apiKey'] !== undefined,
    })),
    add:    applyDraft,
    update: updateProvider,
    remove: removeProvider,
    alias:  aliasProvider,
    get:    name => { const e = providers.get(name); return e === undefined || isProviderAlias(e) ? undefined : e; },
  }));

  // Let the frontend offer "add another provider" from the UI (runs the wizard form).
  (globalThis as unknown as Record<string, unknown>).__mbProviders = {
    add:  async () => applyDraft(await runProviderSetup(config.availableProviders, { title: 'Add a provider', cancelable: true })),
    // Profiles only: a picker offers what a person chooses to run on, and an alias is a role name for code.
    list: () => [...providers.values()].filter(p => !isProviderAlias(p)).map(p => p.name),
  };

  // Then the rest — frontends, tools, storage, knowledge, hooks. The frontend plugin mounts the UI.
  await loadPlugins(config.plugins, services);
  // Then what the user added in earlier sessions, as the CLI loads matbot.yaml's `plugins:`. A stale
  // specifier (a URL that 404s now) is warned about and skipped; it must not abort boot.
  for (const specifier of await extras.list()) {
    try {
      await services.loadPlugin(specifier);
    } catch (e) {
      console.warn(`[matbot] Could not load the added plugin "${specifier}":`, e);
    }
  }
  loaded();

  console.warn('[matbot] web runtime ready —', services.tools.list().length, 'tools,', providers.size, 'providers.');
}
