import {
  type MatbotPlugin, type MatbotPluginSpec, type MatbotMachine, type PluginSource, type Runtime, type PromptFn,
  CURRENT_RUNTIME, UNDECLARED_PLUGIN, incompatibleRuntimeError, notAPluginError,
} from '@matatbread/matbot-plugin-api';
import { registerPlugin, recordSpec, setupPlugin, unloadPlugin, recordFailedPlugin, clearFailedPlugin, announcePluginLoaded } from './registry.js';


/**
 * Query-param marker appended to a plugin entry URL when `bustCache` is set.
 *
 * Core only *marks* the entry; it does not propagate. Interpretation is the job
 * of an optional node-side module-customization hook (see host-node's freshness-hooks.js),
 * which reads this marker off `context.parentURL` and re-stamps the plugin's
 * first-party imports so the whole subtree re-evaluates — "fresh all the way
 * down". Where no such hook is installed (browser builds; node without the hook)
 * the marker is an inert query string: only the entry module re-evaluates, and
 * a browser frontend reloads the whole realm instead.
 *
 * The name is namespaced so it cannot collide with a query a plugin URL might
 * legitimately carry. Keep it in sync with the hook.
 */
const FRESH_PARAM = 'mbfresh';

// Monotonic tie-breaker: two reloads inside the same millisecond would otherwise
// produce the same stamp and re-hit the cache.
let freshSeq = 0;
// Entries this process has imported, unstamped: what `bustCache: 'reimported'` re-evaluates.
const importedEntries = new Set<string>();

/**
 * One entry to load, for a host that has already done its own resolution — the object form of a plain
 * specifier string. Every field is documented on {@link loadPlugins}, which is the only consumer.
 *
 * Named, because it was written out twice: once in the parameter list and once again in the `as` cast
 * of the line that normalises the strings. Two spellings of one shape, where adding a field to the
 * wrong one narrows what the loader will read from a host that is already passing it.
 */
export interface LoadRequest {
  spec:        string;
  importSpec?: string;
  name?:       string;
  version?:    string;
  runtimes?:   readonly Runtime[];
  notes?:      readonly string[];
  toolContracts?: MatbotPlugin['toolContracts'];
}

/**
 * Load plugins from the given specifiers, register them, then run setup().
 *
 * Node: specifiers are npm package names (e.g. "matbot-anthropic") or
 *   file paths relative to the process working directory.
 *
 * Browser: specifiers must be URL paths served from the same origin
 *   (e.g. "/plugins/matbot-anthropic.js" or "./plugins/my-plugin.js").
 *   Bare package names are supported only if an import map is in scope.
 *   A failed import logs a warning and is skipped rather than aborting
 *   startup — the browser has no node_modules to fall back to.
 *
 * Each module must export either:
 *   export const plugin: MatbotPlugin  (named export, preferred)
 *   export default { plugin: MatbotPlugin }  (default export)
 *
 * A specifier is normally a string that is both imported and recorded as the plugin's
 * `specifier`. The object form decouples those concerns for a host that has already done its
 * own resolution:
 *   - `spec` — recorded as the plugin's `specifier` (the human/config-level identity).
 *   - `importSpec` — the URL actually imported, when it differs from `spec`. The browser
 *     fetches a remote plugin, type-strips it, and imports the resulting ephemeral `blob:`
 *     URL while recording the original source URL as `spec`; node imports a resolved
 *     `file://` path while recording the original `matbot.yaml` entry. Defaults to `spec`.
 *     `bustCache` still applies to a pre-set `importSpec`: a `file:` URL is stamped in place
 *     (the host owns resolution — re-resolving `spec` here would fail for `./…`-relative or
 *     remote specifiers — but the loader owns the freshness stamp). A `blob:` URL is left
 *     untouched (a `?${FRESH_PARAM}` query does not resolve to the blob, and the browser busts
 *     by reloading the whole realm anyway); any other scheme is passed through unstamped.
 *   - `name` — the canonical plugin name, when the host has already derived it (e.g. by
 *     reading the resolved package.json). Bypasses `resolver.identify(spec)` — necessary
 *     because `spec` (a remote URL, a versioned npm range) may not itself identify the name.
 *   - `version` — the package.json `version`, when the host has already read it. Same reason as
 *     `name`: `resolver.version(spec)` starts from `spec`, which for a bare name, a URL or a
 *     version range locates no manifest at all.
 *   - `runtimes` — the runtimes its package.json declares (`runtimesOf`), when the host has already read it; used
 *     for the pre-import gate in place of `resolver.runtimes(spec)`.
 *   - `notes` — what the host noticed while resolving that would explain a failure but does not
 *     itself cause one: a dependency it could not satisfy, an import shape it cannot fetch, a fetch
 *     that failed before the import was even attempted. Appended to any failure recorded for this
 *     spec, because the failure that surfaces is downstream of the cause (a missing dependency
 *     arrives as ERR_MODULE_NOT_FOUND naming a file) — and dropped entirely if the plugin loads,
 *     since a host cannot tell an unused declaration from a fatal one.
 *
 * @param bustCache `'reimported'` stamps only an entry this process has imported before — a load after
 *   an unload, which is a reload — and imports any other as it is, so a first load shares its module with
 *   whatever imported it already and a cached remote plugin is not re-evaluated for nothing. When true, the URL imported for each specifier gets a unique
 *   `${FRESH_PARAM}` query stamp appended before importing — either a host-pre-resolved
 *   `file:` `importSpec` stamped in place, or, absent one, the bare `spec` resolved via
 *   `import.meta.resolve` and then stamped. This forces the JS engine to bypass its module
 *   cache and re-evaluate the entry from disk. With the companion node resolve hook installed
 *   (host-node's freshness-hooks.js) the stamp propagates to the plugin's first-party imports too, so the
 *   entire subtree re-evaluates — necessary when reloading a plugin whose code, or whose own
 *   modules' code, changed since startup. When resolution is needed but `import.meta.resolve`
 *   is unavailable (or throws), it falls back to the original specifier — re-importing the
 *   cached module — and logs a warning. (Because the single-funnel node host always supplies a
 *   pre-resolved `importSpec`, forgetting to stamp it silently neuters every node reload —
 *   hence the stamp is applied here, in the loader, not left to the caller.)
 * @param prompt Optional host prompt used by setup() to resolve tool-name collisions
 *   interactively. Omitted by non-interactive hosts, in which case collisions overwrite
 *   silently (the historical default).
 * @param onLoadError What to do when an entry cannot become a plugin — an incompatible
 *   runtime, an import that rejects, a module that is not plugin-shaped (no `plugin`
 *   export, no `apiVersion`, a non-function lifecycle member), another API major, or a `setup()` that throws. `'skip'` (default, the startup
 *   batch) warns and moves on — one mis-targeted or non-plugin entry in the config must not abort
 *   the process, or, under a supervisor that restarts on exit (systemd `Restart=always`), a single
 *   bad `matbot.yaml` line becomes an unbreakable crash loop fixable only by hand-editing the
 *   config. `'throw'` is for an explicit, single, user-initiated load (the `plugin`/`provider`
 *   tools via `services.loadPlugin`): the user named *this* plugin, so a silent skip would surface
 *   only as a confusing empty-result error downstream — fail loudly with the reason instead.
 */
export async function loadPlugins(
  specifiers: readonly (string | LoadRequest)[],
  services:   MatbotMachine,
  bustCache: boolean | 'reimported' = false,
  prompt?:    PromptFn,
  onLoadError: 'skip' | 'throw' = 'skip',
): Promise<MatbotPlugin[]> {
  const reqs: LoadRequest[] = specifiers.map(s => (typeof s === 'string' ? { spec: s } : s));

  // A reason reaching a user, decorated with what the host noticed while resolving this spec. The
  // failure a load reports is usually downstream of its cause, and the host is the only layer that
  // saw the cause.
  const notesBySpec = new Map(reqs.filter(r => r.notes !== undefined && r.notes.length > 0).map(r => [r.spec, r.notes!]));
  const withNotes = (spec: string, reason: string): string => {
    const notes = notesBySpec.get(spec);
    return notes === undefined ? reason : `${reason}\nNoted while resolving it:\n${notes.map(n => `  - ${n}`).join('\n')}`;
  };
  if (bustCache === true) {
    console.debug(
      `[matbot] cache-bust requested for ${specifiers.length} plugin(s); the entry is re-evaluated, ` +
      `and its first-party imports too IF the node resolve hook is installed (else only the entry).`,
    );
  }
  // Declarative pre-import gate. Its keywords are what make a package a plugin, and a plugin whose
  // declaration excludes this host is skipped *before* import() — its (possibly platform-specific)
  // top-level code never evaluates here, which is both the quick path and the only safe one for, e.g.,
  // a node-only plugin reached from a browser. A package that declares none is not a plugin, and is
  // refused unimported too: a library has top-level code of its own. Reading the declaration is the
  // host resolver's job (this module stays node-free); a host with no resolver for it has nothing to
  // check, and imports as before.
  // A resolver that rejects found nothing to read a declaration from (not installed, no such path), which
  // is a load failure with that reason, not a package declaring nothing.
  const canDeclare = services.resolver?.runtimes !== undefined;
  const declared = await Promise.all(
    reqs.map(({ spec, runtimes }): Promise<readonly Runtime[] | undefined | { missing: unknown }> =>
      runtimes !== undefined                     ? Promise.resolve(runtimes)
      : services.resolver?.runtimes !== undefined ? services.resolver.runtimes(spec).catch((missing: unknown) => ({ missing }))
      :                                             Promise.resolve(undefined),
    ),
  );

  // A load failure is either skipped (the startup batch — a bad entry must not abort the whole
  // boot) or rethrown (an explicit single load — the user named this plugin). One funnel so every
  // failure below — import rejection and each shape check — obeys the same mode. See @param onLoadError.
  // `kind: 'shape'` distinguishes a module that imported cleanly but is not plugin-shaped (a library)
  // from a `'load'` failure (import rejection — a bad path, a syntax error). Only the former is
  // permanently-not-a-plugin: it throws NotAPluginError so the `add` flow can roll back the config
  // write, where an import failure may be a fixable typo and is left in config.
  const failLoad = (spec: string, rawReason: string, kind: 'load' | 'shape' = 'load', cause?: unknown): void => {
    const reason = withNotes(spec, rawReason);
    if (onLoadError === 'throw') {
      if (kind === 'shape') throw notAPluginError(spec, reason);
      // The wrapper carries the original's `cause` AND its `code`. A caller that recognises the failure
      // is asking about what went wrong, not about this frame: the `plugin` tool reads
      // ERR_MODULE_NOT_FOUND to name the package an http plugin is missing and offer to install it, and a
      // bare `new Error(message)` dropped the code, so that branch was unreachable — silently, because
      // the wording it also matches on was still in the message.
      const err = new Error(reason, cause !== undefined ? { cause } : undefined);
      const code = (cause as { code?: unknown } | undefined)?.code;
      if (typeof code === 'string') (err as { code?: string }).code = code;
      throw err;
    }
    console.warn(`[matbot] Skipping plugin "${spec}": ${reason}`);
    recordFailedPlugin({ specifier: spec, error: reason });
  };


  const toLoad: { spec: string; importSpec: string; resolvedUrl: string; name?: string; version?: string; runtimes?: readonly Runtime[];
                  toolContracts?: MatbotPlugin['toolContracts'] }[] = [];
  for (let i = 0; i < reqs.length; i++) {
    const { spec, importSpec, name, version, toolContracts } = reqs[i]!;
    const answer = declared[i];
    if (answer !== undefined && 'missing' in answer) {
      const reason = answer.missing instanceof Error ? answer.missing.message : String(answer.missing);
      failLoad(spec, `Cannot load "${spec}": ${reason}`, 'load', answer.missing);
      continue;
    }
    const runtimes = answer;
    if ((runtimes === undefined || runtimes.length === 0) && (canDeclare || reqs[i]!.runtimes !== undefined)) {
      if (onLoadError === 'throw') throw notAPluginError(spec, `Cannot load "${spec}": ${UNDECLARED_PLUGIN}`);
      console.warn(`[matbot] Skipping "${spec}": ${UNDECLARED_PLUGIN}`);
      recordFailedPlugin({ specifier: spec, error: UNDECLARED_PLUGIN, ...(name !== undefined ? { name } : {}) });
      continue;
    }
    if (runtimes !== undefined && !runtimes.includes(CURRENT_RUNTIME)) {
      if (onLoadError === 'throw') {
        throw incompatibleRuntimeError(spec, runtimes, CURRENT_RUNTIME);
      }
      const reason = `runs on [${runtimes.join(', ')}], host runtime is "${CURRENT_RUNTIME}".`;
      console.warn(`[matbot] Skipping plugin "${spec}": ${reason}`);
      recordFailedPlugin({ specifier: spec, error: reason, ...(name !== undefined ? { name } : {}) });
      continue;
    }
    toLoad.push({
      spec,
      importSpec: freshImportSpec(spec, importSpec,
        bustCache === 'reimported' ? importedEntries.has(importSpec ?? spec) : bustCache),
      // The resolved location WITHOUT the reload cache-bust stamp — a stable `file:`/bare URL a
      // consumer can map back to source (e.g. skills_compiler building a types program over the
      // live plugin set). Falls back to the bare spec when the host pre-resolved nothing.
      resolvedUrl: importSpec ?? spec,
      ...(name     !== undefined ? { name }     : {}),
      ...(version  !== undefined ? { version }  : {}),
      ...(runtimes !== undefined ? { runtimes } : {}),
      ...(toolContracts !== undefined ? { toolContracts } : {}),
    });
  }

  // Imports run in parallel; registration remains sequential to preserve order.
  const results = await Promise.allSettled(
    toLoad.map(({ importSpec }) => import(/* @vite-ignore */ importSpec) as Promise<Record<string, unknown>>),
  );

  // A failed one too: a module that threw while evaluating stays failed until imported fresh.
  for (const { resolvedUrl } of toLoad) importedEntries.add(resolvedUrl);

  const loaded: MatbotPlugin[] = [];

  for (let i = 0; i < toLoad.length; i++) {
    const spec   = toLoad[i]!.spec;
    const result = results[i]!;

    if (result.status === 'rejected') {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      if (CURRENT_RUNTIME === 'browser' && onLoadError === 'skip') {
        // Browser: warn and skip — browser environments have no node_modules fallback. A load the user
        // asked for throws with its reason, as on node, rather than surfacing as no plugin at all.
        console.warn(`[matbot] Could not load plugin "${spec}" (browser: use a URL path or configure an import map): ${reason}`);
        recordFailedPlugin({ specifier: spec, error: reason });
        continue;
      }
      console.error(`[matbot] Failed to load plugin "${spec}":`, result.reason);
      failLoad(spec, `Could not load plugin "${spec}": ${reason}`, 'load', result.reason);
      continue;
    }

    const mod  = result.value;
    const spec_obj = (mod['plugin'] ?? (mod['default'] as Record<string, unknown> | undefined)?.['plugin']) as MatbotPluginSpec | undefined;

    // Shape verification: a loaded module is a matbot plugin only if it exports a `plugin` object
    // carrying `apiVersion`, and any lifecycle members it declares are functions. This is the
    // post-import half of the install guard (the pre-import half is the package.json keywords
    // check) — it is what stops an arbitrary fetched/installed module from being treated as a plugin.
    if (spec_obj === undefined || typeof spec_obj !== 'object') {
      failLoad(spec,
        `Plugin module "${spec}" does not export a \`plugin\` object — it is not a matbot plugin. ` +
        `Expected: export const plugin: MatbotPluginSpec`,
        'shape',
      );
      continue;
    }
    if (!('apiVersion' in spec_obj)) {
      failLoad(spec, `Plugin module "${spec}" exports a \`plugin\` object with no \`apiVersion\` — it is not a valid matbot plugin.`, 'shape');
      continue;
    }
    const lifecycle = spec_obj as { setup?: unknown; teardown?: unknown; installationMessage?: unknown };
    let lifecycleError: string | undefined;
    for (const fn of ['setup', 'teardown', 'installationMessage'] as const) {
      const v = lifecycle[fn];
      if (v !== undefined && typeof v !== 'function') {
        lifecycleError = `Plugin module "${spec}" exports \`plugin.${fn}\` that is not a function (got ${typeof v}).`;
        break;
      }
    }
    if (lifecycleError !== undefined) { failLoad(spec, lifecycleError, 'shape'); continue; }

    // The single boundary where an author's spec becomes a loaded plugin: identity is stamped here,
    // never declared by the author. The host-injected resolver derives the canonical name; absent a
    // resolver (e.g. a bare host) we fall back to platform-neutral string munging.
    const name     = toLoad[i]!.name ?? (services.resolver !== undefined ? await services.resolver.identify(spec) : defaultIdentify(spec));
    const source   = sourceOf(spec);
    const runtimes = toLoad[i]!.runtimes;
    const toolContracts = toLoad[i]!.toolContracts;
    // Like `name`: the host's own reading wins, because it read the package.json it actually
    // imported. `resolver.version(spec)` cannot — `spec` may be a bare name, a URL or a version
    // range, none of which locate a manifest, so a plugin configured by name reported no version.
    const version  = toLoad[i]!.version
      ?? (services.resolver?.version !== undefined ? await services.resolver.version(spec) : undefined);
    const plugin: MatbotPlugin = {
      ...spec_obj,
      name,
      specifier:   spec,
      resolvedUrl: toLoad[i]!.resolvedUrl,
      ...(source   !== undefined ? { source }                 : {}),
      ...(runtimes !== undefined ? { matbotRuntime: runtimes } : {}),
      ...(version  !== undefined ? { version }                 : {}),
      ...(toolContracts !== undefined ? { toolContracts } : {}),
    };

    // registered gates the rollback: only an attempt that *itself* registered the
    // plugin may unload it. A registerPlugin failure means the name/provider/storage
    // was already owned by a different, healthy plugin — unloading by name there would
    // tear down that innocent bystander.
    let registered = false;
    try {
      recordSpec(plugin, spec_obj);
      registerPlugin(plugin);
      registered = true;
      // Announced at registration, not after setup: a setup throw rolls back through unloadPlugin, which
      // announces the removal — so an observer sees a matched add/remove pair rather than a bare removal.
      announcePluginLoaded(services, plugin.name);
      await setupPlugin(plugin, services, prompt);
      loaded.push(plugin);
      // Successful (re)load: a fixed plugin drops off the failed list (reload runs this same path).
      clearFailedPlugin(spec);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[matbot] Ignoring plugin "${plugin.name}" from "${spec}" due to an error:`, reason);
      // Graceful but not silent: record the failure (skip mode — the boot batch) so the `plugin` tool and
      // web UI can show it. An explicit single load rethrows it below, and its caller records it if the
      // plugin stays configured.
      if (onLoadError === 'skip') recordFailedPlugin({ specifier: spec, name: plugin.name, error: withNotes(spec, reason) });
      // Roll back partial registration so a failed load leaves no ghost state. setupPlugin
      // can throw after the plugin is already in the registry with some of its tools / hooks /
      // services / provider / storage wired (a wrong-platform plugin touching a missing
      // primitive mid-setup is the common case). unloadPlugin is the exact inverse of
      // register + setup, so it removes precisely those contributions. We run it defensively:
      // a half-set-up plugin's own teardown() may throw, and a rollback failure must not abort
      // the remaining loads.
      if (registered) {
        try {
          await unloadPlugin(plugin.name, services);
        } catch (cleanupErr) {
          console.error(
            `[matbot] Cleanup after failed load of "${plugin.name}" did not fully complete; some state may linger:`,
            cleanupErr instanceof Error ? cleanupErr.message : cleanupErr,
          );
        }
      }
      if (onLoadError === 'throw') {
        // The error itself, not a wrapper: a caller recognises it by its type (a missing secret, say).
        if (err instanceof Error) err.message = withNotes(spec, reason);
        throw err;
      }
    }
  }

  return loaded;
}

/**
 * Classify how a specifier resolves to code, from its shape alone (platform-neutral; no fs).
 * github shorthand is only recognised via the explicit `github:` prefix — a bare `owner/repo`
 * is indistinguishable from a scoped npm package and is treated as npm.
 */
function sourceOf(spec: string): PluginSource | undefined {
  if (/^https?:\/\//.test(spec))                                    return 'cdn';
  if (spec.startsWith('github:'))                                   return 'github';
  if (spec.startsWith('file://') || spec.startsWith('./') ||
      spec.startsWith('../')     || spec.startsWith('/'))           return 'local';
  return 'npm';
}

/**
 * Degraded name derivation used only when no PluginResolver is injected. A bare package name is its
 * own identity; anything path/URL-shaped collapses to its last segment (query and extension
 * stripped). Real hosts inject a resolver that walks package.json (node) or parses the CDN URL
 * (browser); this exists so a resolver-less host still loads rather than crashing.
 */
function defaultIdentify(spec: string): string {
  if (sourceOf(spec) === 'npm') return spec;
  const noQuery = (spec.split('?')[0]) ?? spec;
  const last    = noQuery.replace(/\/+$/, '').split('/').pop() ?? noQuery;
  return last.replace(/\.[^.]+$/, '') || noQuery;
}

/**
 * Pick the URL to actually import, honouring a host-pre-resolved `importSpec` while still
 * applying the cache-bust stamp when requested.
 *
 * The host (its `acquire`: host-node's `createAcquirer` for the CLI) is the *only* place that can resolve a config
 * specifier (`./plugins/…`, a bare name, a remote URL) to an absolute file: URL — it reads the
 * package.json `exports`, materialises remotes into `.plugins/`, and resolves through node_modules.
 * So when an `importSpec` is supplied we must keep it (re-resolving the bare `spec` here against
 * *this* module's URL would fail). But "keep it" used to mean "skip the stamp entirely", which
 * silently neutered every node-side reload (the pre-set importSpec is never undefined under the
 * single-funnel host). We now stamp the pre-resolved file: URL directly.
 *
 * Carve-out: a `blob:` importSpec (the browser bundle's import-map entries) is left untouched — a
 * `?query` on a blob URL does not resolve to the blob, and the browser busts by reloading the whole
 * realm anyway. Any non-file:, non-blob: scheme is also passed through unstamped.
 */
function freshImportSpec(spec: string, importSpec: string | undefined, bustCache: boolean): string {
  if (!bustCache) return importSpec ?? spec;
  if (importSpec === undefined) return toFreshUrl(spec);
  if (importSpec.startsWith('file:')) {
    const fresh = stampFresh(importSpec);
    console.debug(`[matbot] cache-bust: "${spec}" -> ${fresh}`);
    return fresh;
  }
  return importSpec;
}

function stampFresh(url: string): string {
  const u = new URL(url);
  u.searchParams.set(FRESH_PARAM, `${Date.now()}.${++freshSeq}`);
  return u.href;
}

/**
 * Stamp a plugin entry URL with a unique `${FRESH_PARAM}` value to force a fresh evaluation (and, with
 * the node resolve hook, a fresh subtree — see FRESH_PARAM).
 *
 * Diagnostics: cache-busting silently degrades in two ways that are indistinguishable from "it worked"
 * at the call site, so both are logged.
 *   1. import.meta.resolve throws (e.g. a cwd-relative spec that does not resolve relative to *this*
 *      module's URL) — we fall back to the bare spec, which re-imports the *cached* module. No busting
 *      happens at all. Detected here.
 *   2. Resolution succeeds but no resolve hook is installed: only the entry is re-evaluated, while
 *      everything it statically imports stays cached. Noted at the call site.
 */
function toFreshUrl(spec: string): string {
  try {
    const fresh = stampFresh(import.meta.resolve(spec));
    console.debug(`[matbot] cache-bust: "${spec}" -> ${fresh}`);
    return fresh;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(
      `[matbot] cache-bust fallback: import.meta.resolve("${spec}") failed (${reason}); ` +
      `re-importing the CACHED module — changes on disk will NOT be picked up. ` +
      `(Specifiers must be resolvable relative to ${import.meta.url} or be bare package names.)`,
    );
    return spec;
  }
}
