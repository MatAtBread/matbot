import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, storageLocation } from '@matatbread/matbot-plugin-api';
import { FilesystemStorageBackend } from './backend.js';

// FilesystemStorageBackend is exported for the host to construct its own boot base directly (apps/cli
// wires it as the zero-plugin default). The `plugin` export is the same backend, installable — made
// nameable so it can be asserted to override another backend rather than only reverted to by
// unregistering whatever is in force.
export { FilesystemStore } from './store.js';
export { FilesystemStorageBackend, FILESYSTEM_ROOT, filesystemRoot } from './backend.js';
export { FilesystemFileStore } from './file-store.js';

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  // `location` is a directory, as the data directory is.
  storageBackend: {
    open:   (dataDir: string) => FilesystemStorageBackend.open(dataDir),
    openAt: at => FilesystemStorageBackend.open(storageLocation(at, 'storage-filesystem')),
  },
  async setup(services: MatbotMachine) {
    // Already this plugin's, opened by the pre-scan at startup: nothing to do. Asked of who holds it, not of what it
    // is: reloaded during a turn, the backend in force is still the one this plugin's unload withdrew, and taking it
    // for ours would leave the machine on the host's own once the turn ends.
    const holder = services.registeredBy?.('StorageBackend');
    if (holder !== undefined && holder !== 'host' && holder.plugin === services.self?.name) return;
    // Hot-loaded at runtime: activate now.
    if (services.dataDir === undefined) return;
    await services.register('StorageBackend', await FilesystemStorageBackend.open(services.dataDir));
  },
};
