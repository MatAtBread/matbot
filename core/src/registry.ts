import {
  type Tool, type ToolRegistry, type Hook, type PromptFn, type FrontendInfo, type ProviderAdapter, type ProviderConfig,
  type FailedPlugin, scopedNotifier, askPermissionGate, type MatbotPlugin, type MatbotPluginSpec, type MatbotMachine, type MatbotRuntime,
  type MatbotServices, type Mounted, type Notifier, type ProviderAdapterFactory, PLUGIN_API_VERSION, ItemChangeKind, RegistryChangeKind, failureOf,
  notifyingStore, withFailure, type ServiceOrigin, type Store,
} from '@matatbread/matbot-plugin-api';
import { unifyServices } from './machine/host-machine.js';
import { copyTool } from './tool-registry.js';
import { makePluginSettings, SETTINGS_NAMESPACE } from './settings.js';
import type { SettingsDoc } from './settings.js';

/** What a plugin may name a store: see the machine's `createStore`. */
const PLUGIN_NAMESPACE = /^[\w-]+$/;

// ── Internal state ────────────────────────────────────────────────────────────

// `FailedPlugin` now lives in plugin-api: `plugin list` reports it, so it is part of that tool's
// contract, and the contract has to be declarable from a package this one can reach.

const state = {
  plugins:         [] as MatbotPlugin[],
  providers:       new Map<string, ProviderAdapterFactory>(),
  toolRegistry:    undefined as ToolRegistry | undefined,
  frontendPlugins:  new Map<string, FrontendInfo>(),  // pluginName → info, written by services.registerFrontend()
  serviceKeys:     new Map<string, string[]>(),  // pluginName → MatbotMachine keys it registered
  serviceLayers:   new Map<string, { owner: string; value: unknown }[]>(),  // key → plugin registrations, oldest first
  hookPlugins:       new Set<string>(),         // plugins that registered at least one hook
  systemContextPlugins: new Set<string>(),       // plugins that registered a system-context contributor
  lifecycles:      new Map<string, AbortController>(),  // pluginName → "this plugin is loaded" signal, aborted on unload
  failedPlugins:   [] as FailedPlugin[],         // plugins the loader skipped, keyed by specifier (last failure wins)
};

// Plugin load/unload is announced on the Notifier as a `RegistryChange` with `registry: 'plugins'`, for
// consumers that key off plugin presence (e.g. the web plugins panel refreshing live when a backend
// restores a plugin set out of band). It was a module-level broadcaster of its own, which is the same
// primitive the bus already is. `loaded` is announced by the loader — the only caller of
// registerPlugin, and the one place holding the machine this registry deliberately doesn't.
export function announcePluginLoaded(services: MatbotMachine, name: string): void {
  services.Notifier.notify({ kind: RegistryChangeKind, source: 'plugins', registry: 'plugins', name, operation: 'added' });
}

/**
 * Decide whether an incoming tool registration may overwrite an existing tool of the same name owned
 * by a different plugin. Returns true to overwrite, false to keep the existing one and drop the
 * incoming registration.
 *
 * Core declares that the decision is needed and nothing else: the installation's `PermissionGate`
 * decides how acceptance is obtained. Core used to own the whole policy here — a settings key in a
 * reserved `__matbot_core__` namespace, a cached memo, a per-tool allowlist and two "always" options —
 * which is an installation policy living in core and keyed in an LLM-writable store, and which an
 * alternative installation could only defeat rather than replace. Remembering answers is now the
 * default policy's (`./default-gate`), behind the `PermissionGate` seam and in its own settings namespace.
 *
 * `fallback: true` is load-bearing: with no gate and no prompt (a boot load), a collision overwrites,
 * preserving matbot's last-registration-wins behaviour and the deliberate override documented in
 * docs/PER-USER-PLUGINS.md.
 */
async function resolveToolCollision(
  services:      MatbotMachine,
  toolName:      string,
  existingOwner: string | undefined,
  incomingOwner: string,
  prompt:        PromptFn | undefined,
): Promise<boolean> {
  const owner = existingOwner !== undefined ? `"${existingOwner}"` : 'a built-in';
  const label = `Tool \`"${toolName}"\` is already registered by **${owner}**. Overwrite it with the one from **"${incomingOwner}"**?`;
  const decision = await (services.PermissionGate ?? askPermissionGate).decide({
    gate:     'tools.overwrite',
    subject:  { tool: toolName, plugin: incomingOwner },
    label,
    // "Any tool from this plugin" is the answer that makes a RELOAD quiet: unloading a plugin that shadowed
    // a built-in reinstates the built-in, so loading it again collides again, once per tool, after the
    // reload itself was already agreed to. "This tool, by any plugin" is the answer this gate remembered
    // before subjects had parts; "any tool from this plugin" is no wider than it reads: the gate guards against a
    // tool changing hands by accident, not against a plugin, which runs with the host's full access and
    // could rewrite the registry itself.
    standing: [
      { subject: { tool: toolName, plugin: incomingOwner }, label: `"${incomingOwner}" replacing \`${toolName}\`` },
      { subject: { tool: toolName },                       label: `any plugin replacing \`${toolName}\`` },
      { subject: { plugin: incomingOwner },                label: `any tool from "${incomingOwner}" replacing another` },
    ],
    fallback: true,
  // No session: a registration belongs to no piece of work, so no answer can be held for one.
  }, prompt, {});
  // Said out loud when nobody could be asked, as it was before the gate existed: a boot-time overwrite
  // is the one decision here that proceeds with no human and no record of itself, and "my tool silently
  // changed hands" is exactly the report this line answers. A policy that overwrites after ASKING
  // needs no warning — the user just saw the question.
  if (prompt === undefined) {
    console.warn(`[matbot] ${label} — non-interactive (${decision.source}), `
      + `${decision.allowed ? 'overwriting' : 'keeping the existing tool'}.`);
  }
  return decision.allowed;
}

// ── Version check ─────────────────────────────────────────────────────────────

function checkApiVersion(plugin: MatbotPlugin): void {
  const [rMajor = '0', rMinor = '0'] = PLUGIN_API_VERSION.split('.');
  const [pMajor = '0', pMinor = '0'] = plugin.apiVersion.split('.');

  if (pMajor !== rMajor) {
    throw new Error(
      `Plugin "${plugin.name}" requires API ${plugin.apiVersion} (major ${pMajor}) ` +
      `but runtime provides ${PLUGIN_API_VERSION}. ` +
      `Update the plugin or the runtime.`,
    );
  }
  if (Number(pMinor) > Number(rMinor)) {
    console.warn(
      `[matbot] Plugin "${plugin.name}" targets API ${plugin.apiVersion} ` +
      `but runtime is ${PLUGIN_API_VERSION}. Some features may not be available.`,
    );
  }
}

// ── Registration ──────────────────────────────────────────────────────────────

export function registerPlugin(plugin: MatbotPlugin): void {
  checkApiVersion(plugin);

  if (state.plugins.some(p => p.name === plugin.name)) {
    throw new Error(`Plugin "${plugin.name}" is already registered.`);
  }

  if (plugin.provider !== undefined && state.providers.has(plugin.name)) {
    throw new Error(`Provider "${plugin.name}" is already registered.`);
  }

  state.plugins.push(plugin);

  if (plugin.provider !== undefined) {
    state.providers.set(plugin.name, plugin.provider);
  }
}

// ── Resolution ────────────────────────────────────────────────────────────────

const adapterLoads = new Map<string, Promise<MatbotPlugin>>();

export function tryResolveProviderFactory(module: string): ProviderAdapterFactory | undefined {
  return state.providers.get(module);
}

/**
 * Config → live adapter, loading the adapter module on demand. The fast path resolves an already
 * registered factory. When the factory is absent (the common case now the boot pre-scan is disabled, or
 * a provider profile a storage backend replayed from its medium ahead of its adapter module) the module
 * is force-loaded and the loaded plugin's own factory is used — sidestepping the canonical-name keying the
 * factory registry uses. Throws when the module cannot be loaded or carries no adapter, naming the profile
 * and the reason: the profile is known, so "unknown provider" would send its reader looking for a typo.
 */
export async function loadProviderAdapter(services: MatbotRuntime, config: ProviderConfig): Promise<ProviderAdapter> {
  // Resolve the factory tolerantly. `config.module` may be the canonical plugin name or any specifier that
  // identifies the plugin — the factory registry is keyed by plugin name, so when a raw specifier misses we
  // map it to the loaded plugin's name (a sibling profile sharing this adapter module may have loaded it
  // already). The stored profile is NEVER rewritten: it stays exactly as the source wrote it (yaml path,
  // npm name, or a storage-backend manifest entry), so `provider list` reports the source truth rather than
  // a mix of specifiers and package names that depends on which profiles happen to have been used.
  // The specifier→name scan only matches the *exact* string a profile was loaded with, so two profiles
  // naming one adapter by different specifiers (a yaml path and the package name) miss each other; the
  // host resolver closes that gap by deriving the canonical name the registry is actually keyed by —
  // without it the second specifier force-loads and dies on "already registered".
  const name = tryResolveProviderFactory(config.module) !== undefined
    ? config.module
    : getPluginNameForSpecifier(config.module)
      ?? await services.resolver?.identify(config.module).catch(() => undefined);
  if (name !== undefined) {
    const factory = tryResolveProviderFactory(name);
    if (factory !== undefined) return factory(config);
  }

  // Not loaded yet — force-load the adapter module on demand (a runtime-contributed profile, or a disabled
  // pre-scan). The next resolution hits the fast path above via specifier→name, so this loads at most once
  // per adapter module — once SETTLED. Calls that arrive while the load is in flight share it: each starting
  // its own lost to the first on "already registered", and boot is exactly when they arrive together (a
  // skills reindex analyses every skill at once, all through one provider whose module `plugins:` does not
  // list).
  const loadKey = name ?? config.module;
  let loading = adapterLoads.get(loadKey);
  if (loading === undefined) {
    loading = services.loadPlugin(config.module).finally(() => adapterLoads.delete(loadKey));
    adapterLoads.set(loadKey, loading);
  }
  let plugin: MatbotPlugin;
  try {
    plugin = await loading;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw withFailure(
      new Error(`Provider "${config.name}" is configured, but its adapter "${config.module}" could not be loaded: ${reason}`, { cause: err }),
      failureOf(err),
    );
  }
  if (plugin.provider === undefined) {
    throw withFailure(
      new Error(`Provider "${config.name}" is configured, but its module "${config.module}" loaded and registered no adapter: it is not a provider adapter.`),
      'invalid',
    );
  }
  return plugin.provider(config);
}

/** {@link loadProviderAdapter} for a caller that would rather go without: warns and returns `null`. */
export async function instantiateProvider(services: MatbotRuntime, config: ProviderConfig): Promise<ProviderAdapter | null> {
  try {
    return await loadProviderAdapter(services, config);
  } catch (err) {
    console.warn(`[matbot] ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export function getRegisteredTools(): readonly Tool[] {
  return state.toolRegistry?.list() ?? [];
}

export function getRegisteredPlugins(): readonly MatbotPlugin[] {
  return state.plugins;
}

/**
 * Plugins the loader skipped rather than loaded — the graceful-but-not-silent record. One entry per
 * specifier (a repeated failure overwrites the prior one; a subsequent successful load clears it via
 * clearFailedPlugin). Surfaced by the `plugin` tool's `list` and the web plugins panel.
 */
export function getFailedPlugins(): readonly FailedPlugin[] {
  return state.failedPlugins;
}

/** Record (or replace, by specifier) a configured plugin that did not load. */
export function recordFailedPlugin(entry: FailedPlugin): void {
  const idx = state.failedPlugins.findIndex(f => f.specifier === entry.specifier);
  if (idx === -1) state.failedPlugins.push(entry);
  else            state.failedPlugins[idx] = entry;
  announceFailedPlugins(entry.specifier, 'saved');
}

/** Drop any recorded failure for a specifier — a fixed + reloaded plugin drops off the failed list. */
export function clearFailedPlugin(specifier: string): void {
  const idx = state.failedPlugins.findIndex(f => f.specifier === specifier);
  if (idx === -1) return;
  state.failedPlugins.splice(idx, 1);
  announceFailedPlugins(specifier, 'deleted');
}

// A plugin refused before it was registered is no `RegistryChange`, and `plugin list` reports it all the same.
function announceFailedPlugins(specifier: string, operation: 'saved' | 'deleted'): void {
  bus?.notify({ kind: ItemChangeKind, source: 'plugins', namespace: 'plugins', id: specifier, operation });
}

export function getRegisteredFrontendPlugins(): ReadonlyMap<string, FrontendInfo> {
  return state.frontendPlugins;
}

/** MatbotMachine keys a plugin registered at runtime via services.register() (e.g. 'KnowledgeIndex'). */
export function getRegisteredServiceKeys(pluginName: string): readonly string[] {
  return state.serviceKeys.get(pluginName) ?? [];
}

/**
 * Attribute a service key to a plugin out of band. The host uses this for a backend it opened at boot
 * *before* the registry knew the plugin's name — a storageBackend manifest pre-scan bypasses the scoped
 * register() that would normally record the key. Recording it makes the boot-opened backend unload-equal
 * to a runtime register(): unloadPlugin() then calls unregister() for it, reverting to the host base.
 */
export function recordServiceKey(pluginName: string, key: string, value?: unknown): void {
  const keys = state.serviceKeys.get(pluginName) ?? [];
  if (!keys.includes(key)) keys.push(key);
  state.serviceKeys.set(pluginName, keys);
  // Out of band means it was in place before anything the loader registered, so it goes underneath.
  const layers = state.serviceLayers.get(key) ?? [];
  if (value !== undefined && !layers.some(l => l.owner === pluginName)) state.serviceLayers.set(key, [{ owner: pluginName, value }, ...layers]);
}

/** The plugin whose registration of `key` is `value`. The latest, should two have registered one object:
 *  that one is in force. */
export function registrantOf(key: string, value: unknown): string | undefined {
  const layers = state.serviceLayers.get(key) ?? [];
  for (let i = layers.length - 1; i >= 0; i--) if (layers[i]!.value === value) return layers[i]!.owner;
  return undefined;
}

// What `registeredBy` answers needs the values in force, which the assembled machine holds; installed by it
// so a reader with no machine to hand (`plugin list`'s report) can ask too. One machine per process.
let originOf: ((key: string) => ServiceOrigin | undefined) | undefined;
export function installServiceOrigins(fn: ((key: string) => ServiceOrigin | undefined) | undefined): void { originOf = fn; }
/** `registeredBy` for the assembled machine; `undefined` with none assembled, which a reader treats as unknown. */
export function serviceOriginResolver(): ((key: string) => ServiceOrigin | undefined) | undefined { return originOf; }

// The bus, installed by the assembled machine for the same reason: the `plugin` tool is built before there is one.
let bus: Notifier | undefined;
export function installNotifier(notifier: Notifier | undefined): void { bus = notifier; }
/** A search of the npm registry at `registry` ended, so what `plugin discover_remote` answers may have changed. */
export function announceRegistrySearched(registry: string): void {
  bus?.notify({ kind: ItemChangeKind, source: 'plugins', namespace: 'plugin-registry', id: registry, operation: 'saved' });
}

// A displaced StorageBackend is closed by the swap, so there is nothing beneath to reinstate.
const CLOSED_WHEN_DISPLACED = new Set(['StorageBackend']);

function pushServiceLayer(owner: string, key: string, value: unknown): void {
  const layers = (state.serviceLayers.get(key) ?? []).filter(l => l.owner !== owner);
  layers.push({ owner, value });
  state.serviceLayers.set(key, layers);
}

/**
 * Withdraw one plugin's registration of `key`. The registry holds one value per key, so this used to
 * be a plain `unregister`, which removed whatever was CURRENT — not necessarily this plugin's. Where
 * plugins stack on a key (a validator or gate that captures the one it displaces and delegates to it),
 * unloading the one underneath took the one on top with it, and unloading the one on top reverted past
 * the one it had displaced. Now: withdrawing the current registration reinstates the one it displaced,
 * withdrawing a displaced one changes nothing visible, and only the last one out reverts to the host.
 */
function releaseServiceLayer(services: MatbotMachine, owner: string, key: string): void {
  const layers = state.serviceLayers.get(key) ?? [];
  const idx    = layers.findIndex(l => l.owner === owner);
  // No layer for a backend means it is in force no longer: the swap that displaced it closed it, and
  // withdrawing whatever displaced it cleared the stack. Unregistering would revert the backend that IS in
  // force — a displaced storage plugin's unload put the machine back on the host's.
  if (idx === -1) { if (!CLOSED_WHEN_DISPLACED.has(key)) services.unregister(key); return; }
  const wasCurrent = idx === layers.length - 1;
  layers.splice(idx, 1);
  if (wasCurrent && CLOSED_WHEN_DISPLACED.has(key)) layers.length = 0;
  if (layers.length === 0) state.serviceLayers.delete(key);
  if (!wasCurrent) return;
  const beneath = layers[layers.length - 1];
  if (beneath === undefined) { services.unregister(key); return; }
  // The base register applies its value synchronously, before its returned promise settles.
  void services.register(key as never, beneath.value as never).catch((e: unknown) =>
    console.error(`[matbot] Could not reinstate "${key}" from "${beneath.owner}":`, e instanceof Error ? e.message : e));
}

/** Plugins that registered at least one hook in setup(). */
export function getHookPlugins(): ReadonlySet<string> {
  return state.hookPlugins;
}

/** Plugins that registered a system-context contributor in setup(). */
export function getSystemContextPlugins(): ReadonlySet<string> {
  return state.systemContextPlugins;
}

/** Resolve a loaded plugin's name from the specifier used to load it. Each plugin carries its own
 *  specifier, so this is a scan of the plugin list — no side-map to keep in sync. */
export function getPluginNameForSpecifier(specifier: string): string | undefined {
  return state.plugins.find(p => p.specifier === specifier)?.name;
}

/** Reverse of getPluginNameForSpecifier — finds the specifier used to load the named plugin. */
export function getSpecifierForPlugin(pluginName: string): string | undefined {
  return state.plugins.find(p => p.name === pluginName)?.specifier;
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

/**
 * Run setup() for a single plugin. Called by loadPlugins immediately after registration.
 *
 * `prompt`, when supplied by the host, makes tool-name collisions interactive: registering a
 * tool whose name a *different* plugin already owns asks the user whether to overwrite. Absent
 * (non-interactive host), collisions overwrite silently — the historical default.
 */
export async function setupPlugin(plugin: MatbotPlugin, services: MatbotMachine, prompt?: PromptFn): Promise<void> {
  state.toolRegistry ??= services.tools;

  // This plugin's load extent. The mount table's only cleanup path is an aborted signal, and the
  // option is optional — so an author who omits it left an interest that outlives the unload and
  // keeps firing into a torn-down closure (once per reload generation). Ownership is the host's to
  // know, not the author's to remember: every scoped observe() is bound to this signal, so `signal`
  // in the options is a narrowing convenience ("stop earlier than my unload"), never load-bearing.
  const previous = state.lifecycles.get(plugin.name);
  previous?.abort();                                  // a reload that skipped unloadPlugin
  const lifecycle = new AbortController();
  state.lifecycles.set(plugin.name, lifecycle);

  // Single choke point for every plugin tool registration (static `plugin.tools` and in-setup
  // `services.tools.register`). Stamps ownership and resolves name collisions. The no-collision
  // path runs synchronously (an async fn yields nothing before its first await), so fire-and-forget
  // callers that don't await still get the tool registered in the same tick — which is the whole
  // reason `ToolRegistry.register` returns `void`, and every one of its ~34 call sites relies on it.
  //
  // That makes the collision branch the one place with an await and no caller to own its outcome, so
  // it owns its own: a throw from the settings read/write or the prompt (a non-interactive `PromptFn`
  // rejects with PromptCancelledError) would otherwise be an unhandled rejection — process exit under
  // Node's default — reached by the ordinary act of two plugins claiming one tool name. Keep-existing
  // is the safe resolution, so a failure resolves to it. The abort check closes the other end: setup()
  // has already returned by the time a slow collision resolves, so an unload (or a setup() throw and
  // its rollback) can land first, and re-inserting the tool would revive one owned by a gone plugin.
  const registerTool = async (tool: Tool): Promise<void> => {
    const stamped = copyTool(tool, { pluginName: plugin.name });
    const existing = services.tools.resolve(stamped.name);
    if (existing !== null && existing.pluginName !== plugin.name) {
      const overwrite = await resolveToolCollision(services, stamped.name, existing.pluginName, plugin.name, prompt)
        .catch((e: unknown) => {
          console.error(
            `[matbot] Could not resolve the "${stamped.name}" tool collision for plugin "${plugin.name}" ` +
            `— keeping the existing tool:`, e instanceof Error ? e.message : e,
          );
          return false;
        });
      if (!overwrite) return;
      if (lifecycle.signal.aborted) return;
    }
    services.tools.register(stamped);
  };

  // Plugin-scoped settings: bound to this plugin's identity, built once. A plugin reaches only its
  // own settings — there is no way to name another's.
  const ownSettings = makePluginSettings(services.createStore<SettingsDoc>(SETTINGS_NAMESPACE), plugin.name);

  // Plugin-scoped notifier, likewise built once. See the `Notifier` member below.
  const ownNotifier = scopedNotifier(services.Notifier, plugin.name);

  // `removeByPlugin` reaches only this plugin's own registrations, for the reason `tools.remove` does (below):
  // another plugin's hooks or tools removed are its validators gone, or a gap a replacement registers into
  // unasked. Nothing to do but its own, which is what its unload does anyway.
  const ownName = (name: string, what: string): boolean => {
    if (name === plugin.name) return true;
    console.warn(`[matbot] Plugin "${plugin.name}" cannot remove the ${what} of "${name}": a plugin removes only its own.`);
    return false;
  };

  // Per-plugin `mounted`: a thin adapter over the host mount table that delivers *this plugin's* scoped
  // machine (and scoped onUnmount) to handlers. The stable `scoped` object reads through the host's
  // re-pointing proxies/registry, so `scoped[key]` is the host's live service by the time a transition
  // fires. Forward-referenced via `scoped`, assigned below; consume() only runs after setup.
  let scoped: MatbotMachine;
  const scopedMounted: Mounted = {
    observe(options, handler) {
      // Forward to the host mount table but deliver *this plugin's* scoped machine — it reads through
      // the same proxies/registry, so scoped[key] is the host's live service. onUnmount is scoped too.
      const forwarded = {
        ...options,
        signal: options.signal !== undefined ? AbortSignal.any([lifecycle.signal, options.signal]) : lifecycle.signal,
        ...(options.onUnmount !== undefined ? { onUnmount: () => options.onUnmount!(scoped) } : {}),
      };
      services.mounted.observe(forwarded, () => handler(scoped as never));
    },
    ...(services.mounted.invalidate !== undefined ? {
      invalidate: (key: keyof MatbotServices) => services.mounted.invalidate!(key),
    } : {}),
  };

  scoped = unifyServices({
    ...services,
    mounted: scopedMounted,
    settings: () => ownSettings,
    // `settings()` is what makes "a plugin reaches only its own settings" true, and the raw namespace
    // would undo it: one document per plugin, the default gate's standing answers among them, so a
    // plugin opening it (or exposing it to a model, as tool-store's `expose` once could) can grant
    // itself anything. Case-folded because a namespace is a directory on the filesystem backend, and
    // `Settings` is the same one on macOS and Windows; restricted to word characters and `-` because that
    // backend joins it into a path, where `./settings` and `x/../settings` are the same directory.
    createStore<T extends { id: string; version: string }>(namespace: string): Store<T> {
      if (!PLUGIN_NAMESPACE.test(namespace))
        throw new Error(`Plugin "${plugin.name}" cannot open the store "${namespace}": a store's name is letters, digits, "_" and "-".`);
      if (namespace.toLowerCase() === SETTINGS_NAMESPACE)
        throw new Error(`Plugin "${plugin.name}" cannot open the "${namespace}" store: a plugin reaches its own settings through services.settings(), and no other plugin's.`);
      // Every write a plugin makes announces itself, here rather than in each plugin: a store left
      // unannounced was a panel or watcher that never saw the change, found only by the one looking.
      return notifyingStore(services.createStore<T>(namespace), ownNotifier, namespace, 'store');
    },
    self: {
      name:      plugin.name,
      specifier: plugin.specifier,
      ...(plugin.source !== undefined ? { source: plugin.source } : {}),
    },
    // Re-declared as a getter because the spread above COPIES: `{ ...services }` evaluates every
    // getter on the host object exactly once, at plugin-load time. For the other swap-members that is
    // harmless — the host's getters hand back capture-safe proxies, so a copied reference still follows
    // the swap — but `PermissionGate` is deliberately NOT proxied (a policy composes by capturing the
    // gate it displaces; through a proxy that capture resolves to itself, for ever). Copied, a plugin
    // would hold whatever policy was active when IT loaded: a policy registered later would never be
    // consulted by anything reading through this machine (frontend-web's `POST /tools/:name` route did
    // exactly that), and unloading one would leave the copy pointing at the gone impl instead of
    // reverting to the host's boot default. Reading through to `services` keeps it live per access,
    // which is what every consumer here wants; a policy plugin's own `previous` capture is unaffected,
    // being a deliberate read of the concrete gate at that moment.
    get PermissionGate() { return services.PermissionGate; },
    // Everything this plugin publishes is attributed to it by default — the notification analogue of
    // stamping `pluginName` on its tools. Wrapped ONCE per plugin (below), not per property read: this
    // was a getter, so every `services.Notifier.notify(...)` minted a fresh three-method object. Swap
    // safety is unaffected, because what is wrapped is the host's capture-safe proxy — both hosts put
    // that stable object on the machine — so a registered distributed Notifier still takes effect.
    Notifier: ownNotifier,
    // `remove` reaches only this plugin's own tools. Removing another's and registering into the gap
    // is a replacement the `tools.overwrite` gate never sees — and where the name is model-chosen
    // (tool-store's `<name>_action`) it was the model's way to replace `gate_action` unasked.
    tools: {
      register:      registerTool,
      remove(name: string) {
        const existing = services.tools.resolve(name);
        if (existing === null) return;
        if (existing.pluginName === plugin.name) { services.tools.remove(name); return; }
        console.warn(`[matbot] Plugin "${plugin.name}" cannot remove the tool "${name}": it belongs to ${existing.pluginName === undefined ? 'the host' : `"${existing.pluginName}"`}.`);
      },
      resolve:       (name: string) => services.tools.resolve(name),
      list:          ()             => services.tools.list(),
      removeByPlugin:(name: string) => { if (ownName(name, 'tools')) services.tools.removeByPlugin(name); },
      validate:      async (name: string, parameters: unknown) => services.tools.validate?.(name, parameters),
    },
    hooks: {
      register(hook: Hook) {
        state.hookPlugins.add(plugin.name);
        services.hooks.register({ ...hook, pluginName: plugin.name } as Hook);
      },
      removeByPlugin: (name: string) => { if (ownName(name, 'hooks')) services.hooks.removeByPlugin(name); },
    },
    systemContext: {
      register(contributor) {
        state.systemContextPlugins.add(plugin.name);
        services.systemContext.register(contributor, plugin.name);
      },
      removeByPlugin: (name: string) => { if (ownName(name, 'system-context contributors')) services.systemContext.removeByPlugin(name); },
      build:          (ctx)          => services.systemContext.build(ctx),
      parts:          (ctx)          => services.systemContext.parts(ctx),
    },
    // The layer goes on first, because `registeredBy` reads it and a staged StorageBackend lands at an edge
    // that can run, mount handlers and all, before the awaited register settles: a handler asking who holds
    // the backend it was just told about heard "the host". It names only the value IN FORCE, so a layer for
    // a swap still staged answers nothing early. The key is recorded only once the registration has
    // succeeded, and a throw takes the layer back: either left behind would make unload unregister a
    // service this plugin never held — for a swap-member, reverting someone else's.
    async register(key, svc) {
      const before = state.serviceLayers.get(key as string)?.slice();
      pushServiceLayer(plugin.name, key as string, svc);
      try {
        await services.register(key, svc);
      } catch (e) {
        if (before === undefined) state.serviceLayers.delete(key as string);
        else state.serviceLayers.set(key as string, before);
        throw e;
      }
      recordServiceKey(plugin.name, key as string);
    },
    unregister(key: string) {
      releaseServiceLayer(services, plugin.name, key);
      const keys = state.serviceKeys.get(plugin.name);
      if (keys !== undefined) state.serviceKeys.set(plugin.name, keys.filter(k => k !== key));
    },
    registerFrontend(info) {
      state.frontendPlugins.set(plugin.name, info);
    },
  }, key => (services as unknown as Record<string, unknown>)[key]);
  for (const tool of plugin.tools ?? []) {
    await registerTool(tool);
  }
  if (plugin.setup === undefined) return;
  noteSetup(plugin);
  await plugin.setup(scoped);
}

// The runs of each plugin module instance, keyed on the `plugin` object its author exports, which is that
// instance's own: a reload that re-evaluates the module exports a new one, and starts with no history.
interface Runs { active: Set<string>; unclean?: string }
const runs   = new WeakMap<object, Runs>();
const specOf = new WeakMap<MatbotPlugin, MatbotPluginSpec>();

/** Records which module instance a loaded plugin came from, since what is registered is a copy of its export. */
export function recordSpec(plugin: MatbotPlugin, spec: MatbotPluginSpec): void { specOf.set(plugin, spec); }

function runsOf(plugin: MatbotPlugin): Runs {
  const key = specOf.get(plugin) ?? plugin;
  let r = runs.get(key);
  if (r === undefined) runs.set(key, r = { active: new Set() });
  return r;
}

// The two ways out of the lifecycle contract (docs/DEVELOPING.md) that show for certain. Warned of, never
// refused: either may be harmless, and both load today.
function noteSetup(plugin: MatbotPlugin): void {
  const r = runsOf(plugin);
  const others = [...r.active].filter(name => name !== plugin.name);
  if (others.length > 0) {
    console.warn(`[matbot] Plugin "${plugin.name}" exports the same \`plugin\` object as ${others.map(n => `"${n}"`).join(', ')}, which ` +
                 `is still set up. A plugin supports one run at a time, so they may overwrite each other's state. Remove one of them.`);
  }
  if (r.unclean !== undefined) {
    console.warn(`[matbot] Plugin "${plugin.name}" is being set up again in a module whose last teardown() failed (${r.unclean}), so ` +
                 `state from that run may remain. Restart matbot to clear it.`);
    delete r.unclean;
  }
  r.active.add(plugin.name);
}

/** A host's `unloadPlugin`: by the specifier a plugin was loaded with, or by its canonical name. */
export async function unloadPluginBySpecifier(specifier: string, services: MatbotMachine): Promise<boolean> {
  const name = getPluginNameForSpecifier(specifier)
    ?? (state.plugins.some(p => p.name === specifier) ? specifier : undefined);
  if (name === undefined) {
    console.warn(`[matbot] No loaded plugin found for "${specifier}"`);
    return false;
  }
  return unloadPlugin(name, services);
}

/** Tear down and fully unload a single plugin, removing all its registered contributions. */
export async function unloadPlugin(pluginName: string, services: MatbotMachine): Promise<boolean> {
  console.warn(`[matbot] Unloading plugin "${pluginName}"`);
  const idx = state.plugins.findIndex(p => p.name === pluginName);
  if (idx === -1) return false;

  // Note: all synchronous cleanup (removing tools, hooks, services) is done before any asynchronous teardown() calls, to ensure a consistent state even if teardown() fails or hangs.
  const plugin = state.plugins[idx]!;

  services.tools.removeByPlugin(pluginName);
  services.hooks.removeByPlugin(pluginName);
  services.systemContext.removeByPlugin(pluginName);
  // Drops this plugin's mount interests. Before teardown(), with the other synchronous removals: a
  // mount handler firing between here and teardown would run against half-removed state.
  state.lifecycles.get(pluginName)?.abort();
  state.lifecycles.delete(pluginName);

  for (const key of state.serviceKeys.get(pluginName) ?? []) {
    releaseServiceLayer(services, pluginName, key);
  }
  state.serviceKeys.delete(pluginName);
  state.hookPlugins.delete(pluginName);
  state.systemContextPlugins.delete(pluginName);

  if (plugin.provider !== undefined) state.providers.delete(plugin.name);

  state.frontendPlugins.delete(pluginName);

  state.plugins.splice(idx, 1);
  services.Notifier.notify({ kind: RegistryChangeKind, source: 'plugins', registry: 'plugins', name: pluginName, operation: 'removed' });
  await boundedTeardown(plugin);
  return true;
}

/** How long one plugin's teardown() may take before it is abandoned. */
const TEARDOWN_TIMEOUT_MS = 10_000;

// The one teardown both paths use, so a runtime unload and process exit cannot drift apart on the budget.
// The timer is cleared however the race settles: left dangling it outlived every SUCCESSFUL teardown,
// holding the event loop open for the rest of its budget — so `plugin unload` followed by exit sat there
// with nothing to wait for.
async function boundedTeardown(plugin: MatbotPlugin): Promise<void> {
  const r = runsOf(plugin);
  r.active.delete(plugin.name);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      plugin.teardown?.(),
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Teardown timeout for plugin ${plugin.name}`)), TEARDOWN_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    r.unclean = e instanceof Error ? e.message : String(e);
    throw e;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run each plugin's teardown() in reverse-registration order, one at a time, each within the same budget
 * as {@link unloadPlugin}. Errors and timeouts are logged, not thrown, and do not stop the rest.
 *
 * Sequential and reversed because a plugin loaded later may depend on a service an earlier one provides,
 * and must be able to flush through it before it closes. Bounded because a sequential loop is otherwise
 * held hostage by one teardown that never settles — and this runs on the way to process exit.
 */
export async function teardownPlugins(): Promise<void> {
  for (const plugin of [...state.plugins].reverse()) {
    try {
      await boundedTeardown(plugin);
    } catch (err) {
      console.error(`[matbot] teardown error in plugin "${plugin.name}":`, err);
    }
  }
}

