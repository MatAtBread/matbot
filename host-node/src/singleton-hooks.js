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
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { packageOf, recordImport, startImportRecord } from './import-record.js';

const API  = '@matatbread/matbot-plugin-api';
const CORE = '@matatbread/matbot-core';
const names = (specifier, pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`);

const apiPackageOf = file => packageOf(file, API);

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

// Each copy passed over is said once, at debug: harmless to a user, but someone developing plugin-api, whose
// build has the version number of the host's and other contents, would otherwise wonder why theirs is not running.
const said = new Set();
function sayRedirected(dir, importer) {
  const copy = apiPackageOf(join(dir, '_'));
  if (copy === undefined || said.has(copy.dir)) return;
  said.add(copy.dir);
  console.debug(`[matbot] ${importer} has its own ${API} ${copy.version} (${copy.dir}); it is given this host's ${host.version} (${host.dir}) instead.`);
}

export function singletonHooks() {
  try {
    const core = createRequire(import.meta.url).resolve(CORE);
    const api  = apiPackageOf(createRequire(core).resolve(API));
    if (api !== undefined) host = { ...api, from: pathToFileURL(core).href };
    const coreDir = packageOf(core, CORE)?.dir;
    startImportRecord({ ...(api !== undefined ? { [API]: api.dir } : {}), ...(coreDir !== undefined ? { [CORE]: coreDir } : {}) });
  } catch { /* no core beside this package: there is no host copy to give */ }

  return {
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      const pkg = names(specifier, API) ? API : names(specifier, CORE) ? CORE : undefined;
      if (host === undefined || pkg === undefined) return result;
      // `require.resolve` is how the duplicate check asks what a plugin would get, so it must hear the truth.
      if (context.conditions?.includes('require') || !result.url.startsWith('file:')) return result;
      const file = fileURLToPath(result.url);
      const redirected = pkg === API && !file.startsWith(host.dir + sep) && redirectsCopy(dirname(file));
      recordImport(pkg, file, context.parentURL, redirected);
      if (!redirected) return result;
      sayRedirected(dirname(file), context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : 'an import');
      return nextResolve(specifier, { ...context, parentURL: host.from });
    },
  };
}
