import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, storageLocation } from '@matatbread/matbot-plugin-api';
import { SQLiteStorageBackend } from './backend.js';

// The pieces, for a backend that composes them differently (a partitioning one) over the same database.
export { SQLiteStorageBackend, openDatabase, isDatabaseFile } from './backend.js';
export { SQLiteStore, queryDocs, quoteIdent, TABLE_SUFFIX, PARTITION_SUFFIX } from './store.js';
export { SQLiteFileStore } from './file-store.js';
export { compileFilter, compileOrderBy, withPatterns, type Sql, type SqlParam } from './query-sql.js';
export { classified } from './failure.js';

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  storageBackend: {
    open:   (dataDir: string) => SQLiteStorageBackend.open(dataDir),
    openAt: at => SQLiteStorageBackend.openAt(storageLocation(at, 'storage-sqlite')),
  },
  async setup(services: MatbotMachine) {
    // Already this plugin's, opened by the pre-scan at startup: nothing to do. Asked of who holds it, not of what it
    // is: reloaded during a turn, the backend in force is still the one this plugin's unload withdrew, and taking it
    // for ours would leave the machine on the host's own once the turn ends.
    const holder = services.registeredBy?.('StorageBackend');
    if (holder !== undefined && holder !== 'host' && holder.plugin === services.self?.name) return;
    // Hot-loaded at runtime: activate now.
    if (services.dataDir === undefined) return;
    await services.register('StorageBackend', await SQLiteStorageBackend.open(services.dataDir));
  },
};
