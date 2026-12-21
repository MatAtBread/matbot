import {
  createConstantPrincipalCarrier, installPrincipalCarrier, type MatbotMachine, type MatbotPlugin, type PluginResolver,
  type Principal, type PromptFn, type Runtime,
} from '@matatbread/matbot-plugin-api';
import {
  createSerialUsageCarrier, installUsageCarrier, loadPlugins, unloadPluginBySpecifier, type HostMembers, type LoadRequest,
} from '@matatbread/matbot-core';
import { createRemoteLoader } from './remote.js';
import { contractsOf } from './contracts.js';

const ANONYMOUS: Principal = { id: 'web-user', type: 'user' };
const SUCRASE = 'https://esm.sh/sucrase@3.35.1';

/**
 * The page's carriers: one principal for the whole page, which is one user's, and token accounting that
 * runs one turn's usage at a time. `principal` defaults to an anonymous web user.
 */
export function installCarriers(principal: Principal = ANONYMOUS): void {
  installPrincipalCarrier(createConstantPrincipalCarrier(principal));
  installUsageCarrier(createSerialUsageCarrier());
}

/** What the page knows about a plugin it already has, so nothing is fetched to find it out. */
export interface KnownPlugin {
  name:      string;
  version?:  string;
  runtimes?: readonly Runtime[];
  /** The tool contracts its source declares (`contractsOf`), stamped on it as `toolContracts` for a
   *  ToolTypeIndex, there being no compiler in the page: a bundle's build bakes them. */
  toolContracts?: MatbotPlugin['toolContracts'];
}

export interface HostOptions {
  /** Plugins the page already has, by the specifier that names them: a bundle's built-in ones. */
  known?:    Readonly<Record<string, KnownPlugin>>;
  /** Where a plugin named by its npm package name is fetched from, as `<cdn><name>/package.json`. */
  cdn?:      string;
  /** Where sucrase, which strips a fetched plugin's TypeScript, is imported from. */
  sucrase?:  string;
  isSubAgent?(): boolean;
}

const isUrlOrPath = (spec: string): boolean =>
  /^https?:\/\//.test(spec) || spec.startsWith('/') || spec.startsWith('./') || spec.startsWith('../');

// A bare name the page's import map answers is already here; `import.meta.resolve` throws for one it does not.
function mapped(spec: string): boolean {
  try { import.meta.resolve(spec); return true; } catch { return false; }
}

/**
 * The members of a machine only a browser host can supply, for `assembleMachine`'s `host`. A plugin is one
 * the page already has (in its import map, or `known`), a URL or path to a package, or an npm package name,
 * which is fetched from `cdn` — jsDelivr unless said otherwise — as TypeScript source and stripped in the page.
 */
export function createHost(opts: HostOptions = {}): (machine: () => MatbotMachine) => HostMembers {
  const cdn    = opts.cdn ?? 'https://cdn.jsdelivr.net/npm/';
  const known  = new Map(Object.entries(opts.known ?? {}));
  const remote = createRemoteLoader({ sucrase: opts.sucrase ?? SUCRASE });
  let transform: Promise<(src: string, o: Record<string, unknown>) => { code: string }> | undefined;

  const resolver: PluginResolver = {
    async identify(specifier) {
      const k = known.get(specifier);
      if (k !== undefined) return k.name;
      // A bare package name is its own identity; a URL or path is named by its last segment.
      if (!isUrlOrPath(specifier)) return specifier;
      const last = (specifier.split('?')[0] ?? specifier).replace(/\/+$/, '').split('/').pop() ?? specifier;
      return last.replace(/\.[^.]+$/, '') || specifier;
    },
    async runtimes(specifier) { return known.get(specifier)?.runtimes; },
    async version(specifier)  { return known.get(specifier)?.version; },
    async locate(specifier) {
      try { return import.meta.resolve(specifier); } catch { return undefined; }
    },
  };

  return machine => ({
    async loadPlugin(specifier: string, prompt?: PromptFn): Promise<MatbotPlugin> {
      let request: LoadRequest = { spec: specifier };
      if (isUrlOrPath(specifier) || (!known.has(specifier) && !mapped(specifier))) {
        const fetched = await remote.load(isUrlOrPath(specifier) ? specifier : `${cdn}${specifier}/package.json`);
        const toolContracts = contractsOf(fetched.sources);
        // Identified by the specifier it was asked for, so unloading by that finds it.
        known.set(specifier, { name: fetched.name, toolContracts, ...(fetched.runtimes !== undefined ? { runtimes: fetched.runtimes } : {}) });
        request = {
          spec: specifier, importSpec: fetched.importSpec, name: fetched.name, toolContracts,
          ...(fetched.runtimes !== undefined ? { runtimes: fetched.runtimes } : {}),
        };
      } else {
        const toolContracts = known.get(specifier)?.toolContracts;
        if (toolContracts !== undefined) request = { spec: specifier, toolContracts };
      }
      // A blob URL is not stamped fresh (it would no longer name the blob); a reload fetches again instead.
      const plugin = (await loadPlugins([request], machine(), /* bustCache */ false, prompt, /* onLoadError */ 'throw'))[0];
      if (plugin === undefined) throw new Error(`No plugin loaded for specifier "${specifier}"`);
      return plugin;
    },
    unloadPlugin: (specifier: string) => unloadPluginBySpecifier(specifier, machine()),
    resolver,
    isSubAgent: opts.isSubAgent ?? (() => false),
    TypeScriptStripper: {
      async strip(source: string): Promise<string> {
        transform ??= import(/* @vite-ignore */ opts.sucrase ?? SUCRASE).then(m => (m as { transform: never }).transform);
        return (await transform)(source, { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true }).code;
      },
    },
  });
}
