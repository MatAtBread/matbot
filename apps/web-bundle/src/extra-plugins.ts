import type { DiscoveredPlugin, StorageBackend, ExtraPlugins } from '@matatbread/matbot-plugin-api';
import { makePluginSettings, type SettingsDoc } from '@matatbread/matbot-core';

// Where the user's own `plugin add`s are kept: the browser analogue of matbot.yaml's `plugins:`. The
// namespace is the browser plugin's package name, which held the list when the plugin kept it;
// browsers that installed plugins then are read from where they wrote.
const NAMESPACE = '@matatbread/matbot-browser';
const KEY       = 'extra-plugins';

/**
 * The persisted list of user-added plugins, over a concrete backend rather than the swappable store
 * proxy. A plugin may swap the StorageBackend during its own load (Google Drive, mid-`add`); through
 * the proxy, the post-load write would land in the new backend while the next boot reads the old one,
 * so the plugin would silently fail to persist itself, and `remove` would write to the wrong store too.
 * Pinned to the host's own backend, the list is where the next boot looks, whatever is swapped in.
 */
export function localExtraPlugins(
  backend: StorageBackend,
  bundledName: (specifier: string) => string | undefined,
  discover: () => Promise<readonly DiscoveredPlugin[]>,
): ExtraPlugins {
  const settings = makePluginSettings(backend.createStore<SettingsDoc>('settings'), NAMESPACE);
  return {
    discover,
    // npmjs whatever a registry elsewhere holds: a package name is fetched from jsDelivr, which serves npmjs's.
    registry: async () => 'https://registry.npmjs.org',
    // A plugin built into the bundle is recorded by its package name, which the import map answers on every
    // boot; its synthetic id names a per-load blob that does not survive one. A fetched plugin's URL is kept.
    async install(specifier: string) {
      const name = bundledName(specifier);
      return { specifier: name ?? specifier, ...(name !== undefined ? { name } : {}) };
    },
    description:
      'In this browser there is no config file and no package manager. A specifier is the package name of a ' +
      'plugin built into this page (`discover_local` lists them), a package name to fetch from npm through a CDN (`discover_remote` lists them), ' +
      'or a URL to raw source: a package.json, a directory containing one, or a code entry with one as its direct ' +
      'sibling. The package.json must declare a "name". Added plugins are kept in this browser\'s storage.',
    async list() {
      return (await settings.get<string[]>(KEY)) ?? [];
    },
    async add(specifier: string) {
      const cur = (await settings.get<string[]>(KEY)) ?? [];
      if (!cur.includes(specifier)) await settings.set(KEY, [...cur, specifier]);
    },
    async remove(specifier: string) {
      const cur = (await settings.get<string[]>(KEY)) ?? [];
      await settings.set(KEY, cur.filter(s => s !== specifier));
    },
  };
}
