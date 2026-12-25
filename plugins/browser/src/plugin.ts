import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, storageLocation } from '@matatbread/matbot-plugin-api';
import { BrowserStorageBackend, assertBrowserRealm } from './storage-backend.js';

/**
 * The browser's IndexedDB + OPFS backend, installable. The web bundle already boots on it (it builds a
 * `BrowserStorageBackend` itself, with the `plugin` tool and the list of plugins a user added), so this
 * plugin's point is that the backend becomes nameable — something to assert over another backend,
 * rather than only reached by unloading whatever is in force. The browser analogue of `storage-filesystem`.
 */
export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  manifest:   { description: 'The browser IndexedDB + OPFS storage backend, as a plugin that can be asserted over another.' },

  storageBackend: {
    open:   (dataDir: string) => BrowserStorageBackend.open(dataDir),
    openAt: at => BrowserStorageBackend.openAt(storageLocation(at, 'matbot-browser')),
  },

  async setup(services: MatbotMachine): Promise<void> {
    // Browser-only: on node this throws, the loader logs and skips the plugin, and the host keeps its
    // own backend — no dead config.
    assertBrowserRealm();
    // Already this plugin's, opened by the pre-scan at startup: nothing to do. Asked of who holds it, not of what it
    // is: reloaded during a turn, the backend in force is still the one this plugin's unload withdrew, and taking it
    // for ours would leave the machine on the host's own once the turn ends.
    const holder = services.registeredBy?.('StorageBackend');
    if (holder !== undefined && holder !== 'host' && holder.plugin === services.self?.name) return;
    // Hot-loaded: activate now.
    await services.register('StorageBackend', await BrowserStorageBackend.open(''));
  },
};
