// The module hooks for plugins fetched over http, registered by register.js: above `typescriptHooks()`, which
// answers every `nextResolve`/`nextLoad` made here, and below `freshnessHooks()`, which stamps what they
// resolve with a reload's freshness. They do nothing until a plugin has been fetched into a cache.
//
// On-demand fetching (see remote-loader.js): a module inside `<cache>/<host>/…` gets its relative and root-relative imports resolved against where it CAME from and
// fetched if absent, so Node drives that graph instead of a regex predicting it. An absolute-URL import
// keeps its URL as its identity, served from the cache by the load hook. Bare imports mean host-provided,
// so they take the normal chain — and when that fails, one retry against this host's own module graph,
// which is what "bare = the host's copy" means once the symlink farm is gone.

import { stripTypeScriptTypes } from 'node:module';
import { resolveFetchedSync, bareAnchor, isFetched, loadStored, hostAnchor } from './remote-loader.js';

export function fetchHooks() {
  // `registerHooks()` also runs for `require()`, which `register()`'s hooks never saw, and CommonJS has rules
  // of its own for each of these: `require('/abs/x.json')` is a file, not a path on the plugin's origin,
  // a query string is not part of a file name, and a `.ts` it loads is not an ES module by fiat. Found in
  // the plugin tool's dependency notes, whose absolute-path require from inside a fetched tree became a fetch.
  // So a require passes through, as it always has.
  const isRequire = context => context.conditions?.includes('require') ?? false;

  function resolve(specifier, context, nextResolve) {
    if (isRequire(context)) return nextResolve(specifier, context);

    // A module fetched over http: resolve its non-bare imports against its origin, fetching on demand.
    // Answered here, never passed down, because the layer below asks the FILESYSTEM whether a `.js` or a
    // `.ts` exists, and for a module we have not fetched yet the answer is neither.
    const fetched = resolveFetchedSync(specifier, context.parentURL);
    if (fetched !== undefined) return { url: fetched, format: 'module', shortCircuit: true };

    // A module imported by URL has no directory for Node to walk up from, so its bare imports are looked up
    // from the cache instead.
    const anchor = bareAnchor(context.parentURL);
    const from = anchor === undefined ? context : { ...context, parentURL: anchor };

    try { return nextResolve(specifier, from); }
    catch (e) { return resolveAsHost(specifier, from, nextResolve, e, context.parentURL); }
  }

  function load(url, context, nextLoad) {
    if (isRequire(context)) return nextLoad(url, context);
    // A module imported by URL: its source is in the cache, under the URL it answered at.
    const stored = /^https?:/.test(url) ? loadStored(url) : undefined;
    if (stored !== undefined) {
      const ts = /\.m?ts$/.test(new URL(url).pathname);
      return { format: 'module', source: ts ? stripTypeScriptTypes(stored, { mode: 'strip', sourceUrl: url }) : stored, shortCircuit: true };
    }
    return nextLoad(url, context);
  }

  return { resolve, load };
}

// A bare import from inside a fetched plugin means "the host's copy". Node resolves it by walking up from
// the cache directory, which finds a sibling plugin's self-link and the host singletons linked in beside it
// (see linkHostSingletons in remote-cache.ts). This retry covers the rest: any other package the
// HOST has that the cache tree cannot see, resolved from the application's own install (`appDir`, given to
// `createAcquirer`), or failing that from this package, which reaches core.
//
// Deliberately NOT the mechanism for the singletons, which it cannot be: an application depends on `core`,
// not on `plugin-api`, so the retry could never reach the package it would most be needed for. A disk link
// can, and every resolver honours it.
//
// `importer` is passed rather than read from `context`, which for a module imported by URL is already the
// cache anchor it was looked up from — and `nextResolve` merges the context it is handed into the shared one,
// so reading `context.parentURL` after the retry reports OUR anchor (measured: this error used to name
// the hook as the file that imported the plugin's own dependency).
function resolveAsHost(specifier, context, nextResolve, original, importer) {
  if (!isFetched(importer)) throw original;
  try { return nextResolve(specifier, { ...context, parentURL: hostAnchor() ?? import.meta.url }); }
  catch {
    // Both attempts failed, which is the whole answer: it is not installed anywhere this plugin can see
    // and the host does not have it either. Said here rather than guessed from the source ahead of time —
    // the resolution actually happened, so there is no false positive to explain away, and the importer is
    // known. (`node:`-prefixed builtins never reach this path.)
    throw Object.assign(new Error(
      `Cannot resolve "${specifier}" imported by ${importer}: a bare import from a plugin fetched over http ` +
      `resolves from its cache directory, where what its package.json declares is installed, and then from the ` +
      `host — and neither has this one. If the plugin declares it, \`plugin reload\` offers to install it; ` +
      `otherwise install "${specifier}" alongside matbot, add it to \`plugins:\` if it is itself a matbot ` +
      `plugin, or import it by URL.`), { code: 'ERR_MODULE_NOT_FOUND' });
  }
}
