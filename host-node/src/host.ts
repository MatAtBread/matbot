import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  enterPrincipal, installPrincipalCarrier, type MatbotMachine, type MatbotPlugin, type PluginResolver, type Principal,
  type PromptFn,
} from '@matatbread/matbot-plugin-api';
import { installUsageCarrier, unloadPluginBySpecifier, type HostMembers } from '@matatbread/matbot-core';
import { loadPluginsWithDescriptions, readPluginMeta, type PluginLoadRequest } from './plugin-description.js';
import { nodePluginResolver } from './plugin-resolver.js';
import { installedEntry, packageEntry } from './package-entry.js';
import { createAlsPrincipalCarrier } from './principal-als.js';
import { createAlsUsageCarrier } from './usage-als.js';

/**
 * AsyncLocalStorage carriers, so concurrent requests and turns each keep their own principal and token
 * accounting, and the process's own identity when one is given. Call it before anything reads a principal;
 * an entry point (a request handler, a message) then scopes its own with `runAs`.
 */
export function installCarriers(principal?: Principal): void {
  installPrincipalCarrier(createAlsPrincipalCarrier());
  installUsageCarrier(createAlsUsageCarrier());
  if (principal !== undefined) enterPrincipal(principal);
}

export interface HostOptions {
  /** Where a relative specifier, and a package named by a bare one, resolve from. */
  projectDir: string;
  /** Where plugins keep state of their own on disk, when the host has such a place. */
  dataDir?:   string;
  /** The working directory a tool that runs commands starts in. */
  workdir?:   string;
  isSubAgent?(): boolean;
  /**
   * Acquisition: what to import for a specifier. Absent, a plugin must already be where `projectDir`
   * resolves it — a path, or an installed package — and nothing is fetched or installed. `refresh` asks a
   * host that fetches to fetch again rather than reuse what it has.
   */
  acquire?(specifier: string, refresh: boolean): Promise<PluginLoadRequest>;
  /** Members to put over the resolver's own, for a host whose acquisition puts plugins elsewhere. */
  resolver?:  Partial<PluginResolver>;
}

/** A load request for `importSpec`, carrying the name, version and runtimes its package.json declares. */
async function loadRequest(spec: string, importSpec: string, baseDir: string): Promise<PluginLoadRequest> {
  const meta = await readPluginMeta(importSpec, baseDir);
  return {
    spec,
    importSpec,
    ...(meta.name     !== undefined ? { name:     meta.name }     : {}),
    ...(meta.version  !== undefined ? { version:  meta.version }  : {}),
    ...(meta.runtimes !== undefined ? { runtimes: meta.runtimes } : {}),
  };
}

/** A plugin already on disk: a path (relative to `baseDir`), or a package installed where `baseDir`
 *  resolves. One that resolves to nothing passes through, so the loader reports it. */
async function resolveInstalledPlugin(spec: string, baseDir: string): Promise<PluginLoadRequest> {
  const bare = (spec.split('?')[0]) ?? spec;
  if (bare.startsWith('file://') || bare.startsWith('./') || bare.startsWith('../') || path.isAbsolute(bare)) {
    const dir = bare.startsWith('file://') ? fileURLToPath(bare) : path.resolve(baseDir, bare);
    return loadRequest(spec, await packageEntry(dir), baseDir);
  }
  const entry = installedEntry(spec, [baseDir]);
  return entry !== undefined ? loadRequest(spec, entry, baseDir) : { spec, importSpec: spec };
}

/** Node's own type stripper: blanks types in place, so line numbers survive. */
const typeScriptStripper: NonNullable<HostMembers['TypeScriptStripper']> = {
  strip: (source: string) => stripTypeScriptTypes(source),
};

/**
 * The members of a machine only a Node host can supply, for `assembleMachine`'s `host`. A plugin's first
 * load imports it as it is, sharing the module with anything that imported it already; loading it again
 * (a reload) re-evaluates it — and with `@matatbread/matbot-host-node/register`, everything it imports too.
 */
export function createHost(opts: HostOptions): (machine: () => MatbotMachine) => HostMembers {
  const { projectDir } = opts;
  const acquire = opts.acquire ?? ((spec: string) => resolveInstalledPlugin(spec, projectDir));
  return machine => ({
    async loadPlugin(specifier: string, prompt?: PromptFn, refresh = false): Promise<MatbotPlugin> {
      const request = await acquire(specifier, refresh);
      const plugin  = (await loadPluginsWithDescriptions([request], machine(), projectDir, /* bustCache */ 'reimported', prompt, /* onLoadError */ 'throw'))[0];
      if (plugin === undefined) throw new Error(`No plugin loaded for specifier "${specifier}"`);
      return plugin;
    },
    unloadPlugin: (specifier: string) => unloadPluginBySpecifier(specifier, machine()),
    resolver:     { ...nodePluginResolver(projectDir), ...opts.resolver },
    isSubAgent:   opts.isSubAgent ?? (() => false),
    TypeScriptStripper: typeScriptStripper,
    projectDir,
    ...(opts.dataDir !== undefined ? { dataDir: opts.dataDir } : {}),
    ...(opts.workdir !== undefined ? { workdir: opts.workdir } : {}),
  });
}
