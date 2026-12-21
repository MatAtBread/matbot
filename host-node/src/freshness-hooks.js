// Hot-reload freshness. When a plugin is reloaded, core's loader stamps its entry URL with `?mbfresh=<gen>`
// (FRESH_PARAM in core/src/loader.ts). On its own that re-evaluates only the entry: its static imports stay
// cached, and an embedder reloading a plugin would get the old code for everything but one file, with no
// warning. This hook copies a stamped parent's stamp onto each `file:` module it imports, so the whole
// subtree re-evaluates.
//
// The stamp stops at the host-shared singletons: core and plugin-api carry runtime identity (a registry,
// `instanceof MissingSecretError`), and a second copy of either breaks it silently. Those package directories
// are excluded; `exclude` adds more.
//
// Registered ABOVE every other resolve hook, so it stamps whatever they resolved, including a fetched
// plugin's mirrored files.
import { createRequire } from 'node:module';
import { dirname, resolve as resolvePath, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRESH = 'mbfresh';

function freshOf(url) {
  try { return new URL(url).searchParams.get(FRESH) ?? undefined; }
  catch { return undefined; }
}

// Resolved from this package, whose peer dependency core is, and plugin-api from core's own context: a
// package root is two levels above its entry (…/<pkg>/src/index.ts).
export function hostSharedDirs() {
  const dirs = [];
  const here = createRequire(import.meta.url);
  const pkgRoot = (req, name) => {
    try { return dirname(dirname(req.resolve(name))); }
    catch { return undefined; }
  };
  const coreRoot = pkgRoot(here, '@matatbread/matbot-core');
  if (coreRoot === undefined) return dirs;
  dirs.push(coreRoot);
  const apiRoot = pkgRoot(createRequire(here.resolve('@matatbread/matbot-core')), '@matatbread/matbot-plugin-api');
  if (apiRoot !== undefined) dirs.push(apiRoot);
  return dirs;
}

export function freshnessHooks({ exclude = [] } = {}) {
  // Compared as file paths with a trailing separator: a Windows URL's pathname is `/C:/…`, and `…/plugin-api`
  // must not match `…/plugin-api-extra`.
  const prefixes = [...hostSharedDirs(), ...exclude].map(p => {
    const s = resolvePath(String(p));
    return s.endsWith(sep) ? s : s + sep;
  });
  const isExcluded = url => {
    let file;
    try { file = fileURLToPath(url); }
    catch { return false; }
    return prefixes.some(prefix => file.startsWith(prefix));
  };

  return {
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      const parent = context.parentURL;
      // The stamp exists only during a reload, so nearly every resolution leaves on this string test.
      if (parent === undefined || !parent.includes(FRESH)) return result;
      if (context.conditions?.includes('require')) return result;
      const stamp = freshOf(parent);
      if (stamp === undefined || !result.url.startsWith('file:')) return result;
      if (freshOf(result.url) !== undefined || isExcluded(result.url)) return result;
      const url = new URL(result.url);
      url.searchParams.set(FRESH, stamp);
      return { ...result, url: url.href };
    },
  };
}
