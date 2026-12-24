import { readFile }                 from 'node:fs/promises';
import { createRequire }            from 'node:module';
import { pathToFileURL }            from 'node:url';
import path                         from 'node:path';
import { readPluginMeta, type PluginLoadRequest } from '../plugin-description.js';
import { classifySpecifier, materializeRemote, mirroredRemoteEntry, remoteDependencyNotes, setPrefetchBudget,
         type MaterializedRemote } from './remote-cache.js';
import { exportsEntry }             from './package-exports.js';
import { setFetchTimeout, setHostAnchor } from './remote-loader.js';

type Require = ReturnType<typeof createRequire>;

export interface AcquirerOptions {
  /** Where relative specifiers and the project's own packages resolve: the CLI's is beside matbot.yaml. */
  projectDir: string;
  /** The plugin cache: where a plugin fetched over http is mirrored, and its declared dependencies installed. */
  cacheDir:   string;
  /** The application's own install, tried after `projectDir` for a package named by a bare specifier. A
   *  plugin the application depends on (the CLI's bundled provider adapters) is installed there, not in
   *  the project, so without it no turn could load one by name in a source checkout. */
  appDir?:    string;
  /** The bound on each request fetching a plugin's module (headers and body), during which the importing
   *  thread waits and runs nothing else. Default 30 s. */
  fetchTimeoutMs?:   number;
  /** How long a plugin's first fetch prefetches its import graph before leaving the rest to be fetched as
   *  it is imported. Default 20 s. */
  prefetchBudgetMs?: number;
}

export interface Acquirer {
  /** For `createHost`'s `acquire`: a path, an installed package, or a plugin fetched over http into the
   *  cache — `refresh` evicting and fetching it again. */
  acquire(specifier: string, refresh: boolean): Promise<PluginLoadRequest>;
  /** Several at once, for a boot: a fetched plugin's dependency may be another configured after it. */
  acquireAll(specifiers: readonly string[], refresh?: boolean): Promise<PluginLoadRequest[]>;
  /** For `PluginResolver.locate`: what `acquire` would import, fetching nothing. */
  locate(specifier: string): Promise<string | undefined>;
  /** Whether a package name resolves from the project or the application. */
  resolves(name: string): boolean;
}

/** Plugin acquisition for a Node host: local paths, installed packages, and plugins fetched over http. */
export function createAcquirer(opts: AcquirerOptions): Acquirer {
  const { projectDir, cacheDir } = opts;
  const appRequire = opts.appDir !== undefined ? createRequire(path.join(opts.appDir, '_')) : undefined;
  if (opts.appDir !== undefined) setHostAnchor(pathToFileURL(path.join(opts.appDir, '_')).href);
  if (opts.fetchTimeoutMs !== undefined) setFetchTimeout(opts.fetchTimeoutMs);
  if (opts.prefetchBudgetMs !== undefined) setPrefetchBudget(opts.prefetchBudgetMs);
  return {
    async acquire(specifier, refresh) {
      return (await resolvePluginSpecifiers([specifier], projectDir, cacheDir, appRequire, refresh))[0]!;
    },
    acquireAll: (specifiers, refresh = false) => resolvePluginSpecifiers(specifiers, projectDir, cacheDir, appRequire, refresh),
    locate:     spec => locateSpecifier(spec, projectDir, cacheDir, appRequire),
    resolves:   name => packageNameResolves(projectDir, appRequire, name),
  };
}

/** Resolve `spec` through `req`, returning the resolved path or undefined when it isn't installed. */
function tryResolve(req: Require, spec: string): string | undefined {
  try { return req.resolve(spec); } catch { return undefined; }
}

/*
 * Resolve config/human plugin specifiers into fully-formed load requests for the platform-neutral
 * loader. Each request keeps the original `spec` (recorded as `plugin.specifier`, so it matches the
 * matbot.yaml entry the user added) alongside the `importSpec` (a file: URL the loader actually
 * imports) and the `name`/`runtimes` read from the resolved package.json. Per the classifier:
 *  - local  → resolve package.json exports["."] so matbot.yaml can reference the package folder
 *             rather than a deep src/ path;
 *  - remote → fetch the module graph into `.plugins/` (idempotent; a restart loads from cache, but
 *             `forceRefresh` from a reload evicts the subtree first to re-download changed source) and
 *             point at the cached entry — bare imports then resolve up to the host's node_modules;
 *  - npm / tarball / git → resolved through the project's module graph (pnpm installs them); a bare
 *             name passes through if not yet on disk so loadPlugins can emit the warning.
 *
 * This is the single funnel for both startup and runtime (`plugin add` / hot-load) resolution.
 */
async function resolvePluginSpecifiers(
  specifiers: readonly string[], configDir: string, dotPlugins: string, appRequire: Require | undefined, forceRefresh: boolean,
): Promise<PluginLoadRequest[]> {
  const req = createRequire(path.join(configDir, '_'));
  const results: PluginLoadRequest[] = [];
  // Deferred to after the loop: a remote plugin's dependency may be another remote plugin configured
  // LATER, whose files (and name link) do not exist while this one is being fetched.
  const materialized: { spec: string; m: MaterializedRemote }[] = [];

  for (const spec of specifiers) {
    const classified = await classifySpecifier(spec, configDir);
    let importSpec: string;

    if (classified.kind === 'http') {
      try {
        const m = await materializeRemote(spec, dotPlugins, configDir, forceRefresh);
        importSpec = pathToFileURL(m.entry).href;
        materialized.push({ spec, m });
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        console.warn(`[matbot] Could not fetch remote plugin "${spec}": ${reason}`);
        // Unresolved: loadPlugins reports the failure, but importing an http URL fails on the scheme
        // and says nothing about the fetch — so hand it the reason we already have.
        results.push({ spec, importSpec: spec, notes: [`could not be fetched: ${reason}`] });
        continue;
      }
    } else if (classified.kind === 'local' || classified.kind === 'missing-path') {
      importSpec = await localEntry(classified.kind === 'local' ? classified.dir : classified.resolved);
    } else {
      const entry = installedEntry(req, appRequire, spec);
      if (entry === undefined) {
        results.push({ spec, importSpec: spec });  // not on disk — let loadPlugins emit the warning
        continue;
      }
      importSpec = entry;
    }

    const meta = await readPluginMeta(importSpec, configDir);
    results.push({
      spec,
      importSpec,
      ...(meta.name     !== undefined ? { name:     meta.name }     : {}),
      ...(meta.version  !== undefined ? { version:  meta.version }  : {}),
      ...(meta.runtimes !== undefined ? { runtimes: meta.runtimes } : {}),
    });
  }

  // Every remote is now on disk, so an unsatisfied dependency really is unsatisfied. Warned here
  // because the plugin may well load anyway (an unused declaration, an import the regex over-collected);
  // carried as `notes` so that IF it does fail, the recorded failure says why rather than naming a file.
  for (const { spec, m } of materialized) {
    const notes = await remoteDependencyNotes(m);
    for (const note of notes) console.warn(`[matbot] Plugin "${spec}" ${note}`);
    if (notes.length === 0) continue;
    const entry = results.find(r => r.spec === spec);
    if (entry !== undefined) entry.notes = notes;
  }

  return results;
}

/** A local package directory's import URL: its `exports["."]` entry, else the directory itself. */
async function localEntry(absDir: string): Promise<string> {
  try {
    const pkg  = JSON.parse(await readFile(path.join(absDir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const main = exportsEntry(pkg['exports']);
    if (typeof main === 'string') return pathToFileURL(path.resolve(absDir, main)).href;
  } catch { /* no package.json or unparseable — import the directory */ }
  return pathToFileURL(absDir).href;
}

// npm / pnpm-url: installed in node_modules under the package name (the stored specifier). Prefer the
// config dir (a package the user installed in their own project); fall back to the CLI's own install so
// bundled adapters referenced by bare name still resolve in a source checkout.
function installedEntry(req: Require, appRequire: Require | undefined, spec: string): string | undefined {
  const entry = tryResolve(req, spec) ?? (appRequire !== undefined ? tryResolve(appRequire, spec) : undefined);
  return entry === undefined ? undefined : pathToFileURL(entry).href;
}

/**
 * `PluginResolver.locate` for the CLI: what `resolvePluginSpecifiers` would import for `spec`, by the same
 * classification — a path, a package under the checkout's `plugins/` that declares the name, a package
 * installed beside matbot.yaml or in the CLI's own install, a remote one already in `.plugins/` — with
 * acquisition left out. A remote specifier is never fetched to answer, so one not yet cached locates
 * nothing; neither does a path with nothing there.
 */
async function locateSpecifier(spec: string, configDir: string, dotPlugins: string, appRequire: Require | undefined): Promise<string | undefined> {
  const classified = await classifySpecifier(spec, configDir);
  switch (classified.kind) {
    case 'local':        return localEntry(classified.dir);
    case 'npm':          return installedEntry(createRequire(path.join(configDir, '_')), appRequire, spec);
    case 'http': {
      const entry = await mirroredRemoteEntry(spec, dotPlugins);
      return entry === undefined ? undefined : pathToFileURL(entry).href;
    }
    case 'missing-path': return undefined;
  }
}

// Whether an adapter's canonical package name is resolvable at load time — the same two-anchor
// resolution the loader uses (config dir, then the CLI's own install for a bundled adapter). Only
// the host can answer this, so the provider tool takes it as a predicate: it prefers the package
// name (location-independent) whenever it resolves, falling back to a path for a local-only adapter
// that has no resolvable name. Pure string resolution — independent of whether the adapter, which
// may load lazily on first use, is registered yet.
function packageNameResolves(configDir: string, appRequire: Require | undefined, name: string): boolean {
  return tryResolve(createRequire(path.join(configDir, '_')), name) !== undefined
    || (appRequire !== undefined && tryResolve(appRequire, name) !== undefined);
}
