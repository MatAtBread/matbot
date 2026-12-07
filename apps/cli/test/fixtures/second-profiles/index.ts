import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { installProfileServices, ProfilesStorageBackend, plugin as profiles } from '@matatbread/matbot-storage-profiles';
import { join } from 'node:path';

// A second profiles plugin over a medium of its own, as storage-sqlite-profiles is: it puts its backend in
// force when loaded and offers the profile services through the same installProfileServices.
let uninstall: (() => void) | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: profiles.apiVersion,
  async setup(services) {
    await services.register('StorageBackend', await ProfilesStorageBackend.open(join(services.dataDir!, 'second')));
    uninstall = await installProfileServices(services);
  },
  async teardown() {
    uninstall?.();
    uninstall = undefined;
  },
};
