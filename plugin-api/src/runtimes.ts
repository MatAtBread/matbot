import type { Runtime } from './plugin.js';

// The build scripts import this file on its own, so it imports nothing at run time.

const RUNTIMES: readonly Runtime[] = ['node', 'browser'];

/** The `package.json` keyword that makes a package a plugin for this runtime. */
export const pluginKeyword = (runtime: Runtime): string => `matbot-plugin-${runtime}`;

/** Why a package that {@link runtimesOf} finds no runtime in is refused, to follow its name. */
export const UNDECLARED_PLUGIN =
  'its package.json does not declare a matbot plugin. A plugin has "matbot-plugin-node", "matbot-plugin-browser" ' +
  'or both in its "keywords", for where it runs (matbot 1.0.0 stopped reading "matbotRuntime").';

/**
 * Where a package's `keywords` say it runs, `matbot-plugin-node` and `matbot-plugin-browser` being what make it
 * a plugin: `undefined`, never empty, for a package with neither. Takes a package.json, or what a registry's
 * search says of a package.
 */
export function runtimesOf(pkg: unknown): readonly Runtime[] | undefined {
  const keywords = (pkg as { keywords?: unknown } | null | undefined)?.keywords;
  if (!Array.isArray(keywords)) return undefined;
  const runtimes = RUNTIMES.filter(r => keywords.includes(pluginKeyword(r)));
  return runtimes.length > 0 ? runtimes : undefined;
}

/** What a plugin's `package.json` description ends with, for a registry that searches descriptions and not
 *  keywords, as verdaccio does: the query for each of its runtimes, word for word. */
export const searchText = (runtimes: readonly Runtime[]): string =>
  runtimes.map(r => ` keywords:${pluginKeyword(r)}`).join('');

/** A plugin's `package.json` description as people read it, without its {@link searchText}. */
export const withoutSearchText = (description: string): string =>
  description.replace(/(?:(?:^|\s+)keywords:matbot-plugin-\w+)+\s*$/, '');
