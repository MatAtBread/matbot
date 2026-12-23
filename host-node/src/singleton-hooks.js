// One plugin-api per process. A plugin a package manager installed into a project, under a CLI installed
// elsewhere, has a copy of `@matatbread/matbot-plugin-api` of its own, and Node resolves its imports there. This
// hook answers them with the copy the host runs (the one core resolves), subpaths included.
//
// Only for a copy of the host's own major version. Any other is left alone, so that the plugin reads its own
// PLUGIN_API_VERSION and the loader refuses it by version, rather than its reading the host's and passing.
//
// Not a replacement for the links the fetch and provisioning routes make (`linkHostSingletons`), which
// `createRequire` and tsc honour too, nor for keeping a second copy harmless (docs/duplicate-singletons.md): an
// application need not register this.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = '@matatbread/matbot-plugin-api';

/** The directory and version of the plugin-api package `file` is in; undefined if it is in none. */
function apiPackageOf(file) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name === API) return { dir, version: String(pkg.version) };
    } catch { /* no package.json here, keep walking up */ }
    if (dirname(dir) === dir) return undefined;
  }
}

const majorOf = version => version.split('.')[0];
export const minorOf = version => Number(version.split('.')[1] ?? 0);

// Set by the hook's registration: the host's copy, and a module that resolves to it.
let host;

/** Whether an import that resolves into the plugin-api at `dir` is given the host's copy instead. */
export function redirectsCopy(dir) {
  if (host === undefined) return false;
  const copy = apiPackageOf(join(dir, '_'));
  return copy !== undefined && copy.dir !== host.dir && majorOf(copy.version) === majorOf(host.version);
}

export function singletonHooks() {
  try {
    const core = createRequire(import.meta.url).resolve('@matatbread/matbot-core');
    const api  = apiPackageOf(createRequire(core).resolve(API));
    if (api !== undefined) host = { ...api, from: pathToFileURL(core).href };
  } catch { /* no core beside this package: there is no host copy to give */ }

  return {
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (host === undefined || (specifier !== API && !specifier.startsWith(`${API}/`))) return result;
      // `require.resolve` is how the duplicate check asks what a plugin would get, so it must hear the truth.
      if (context.conditions?.includes('require') || !result.url.startsWith('file:')) return result;
      const file = fileURLToPath(result.url);
      if (file.startsWith(host.dir + sep) || !redirectsCopy(dirname(file))) return result;
      return nextResolve(specifier, { ...context, parentURL: host.from });
    },
  };
}
