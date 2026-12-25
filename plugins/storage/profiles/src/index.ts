import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, storageLocation } from '@matatbread/matbot-plugin-api';
import { filesystemRoot } from '@matatbread/matbot-storage-filesystem';
import { resolve } from 'node:path';
import { ProfilesStorageBackend } from './backend.js';
import { asProfileDirectory } from './directory.js';
import { installProfileServices } from './services.js';

export { ProfilesStorageBackend } from './backend.js';
// The medium-independent half, for a profiles backend over another medium (storage-sqlite-profiles).
export { asProfileDirectory, type Profile, type ProfileDirectory } from './directory.js';
export { ProfileRouter, BASE, FILES_NS, ALWAYS_BASE, DEFAULT_ISOLATED, PROFILE_REGISTRY_NS } from './router.js';
export { installProfileServices } from './services.js';
export { shareVerbs, sharedPanel } from './panel.js';
export { createProfileTool, createShareTool, type SkillCopier } from './tool.js';

// Per-module-instance flag, set when THIS module's storageBackend.open() runs — i.e. the boot pre-scan.
// A hot reload gives the plugin a fresh module (cache-busted URL) whose open() is NOT called (the
// pre-scan only runs at boot), so the flag stays false and setup() re-installs the backend. A setup() run
// again on this instance is in the same position, so teardown() clears it.
let openedByPreScan = false;
let uninstall: (() => void) | undefined;

// Profiles is not a medium of its own: it is a way of laying out the filesystem backend's directory, which
// it composes directly rather than wrapping whatever is active. So it belongs in force exactly when THAT
// backend — the filesystem one, over this installation's data directory — is the one selected, and over no
// other, which it would replace rather than partition.
function isOwnFilesystem(backend: unknown, dataDir: string): boolean {
  const root = filesystemRoot(backend);
  return root !== undefined && resolve(root) === resolve(dataDir);
}

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,

  // Boot storage backend: the pre-scan opens it before the services object exists (list it before any
  // plugin whose setup() calls createStore). On a hot load there is no pre-scan; setup() installs it.
  // `openAt` (a directory) leaves the flag alone: a copy opening one must not make a later first load of this
  // module take itself for boot-opened and skip installing. What it shows is the caller's own partition.
  storageBackend: {
    open:   async (dataDir: string) => { openedByPreScan = true; return ProfilesStorageBackend.open(dataDir); },
    openAt: at => ProfilesStorageBackend.open(storageLocation(at, 'storage-profiles')),
  },

  async setup(services: MatbotMachine) {
    // Make the profiles backend the active one if it isn't already. The boot pre-scan (openedByPreScan)
    // installs it before any setup; a reload where a profile backend is still active is likewise a no-op.
    // Otherwise we were HOT-LOADED at runtime: open and register it now, if the filesystem backend is the one
    // in force (see isOwnFilesystem) — mirroring the sqlite plugin. The
    // swap is deferred to the next quiescent edge (applied immediately when idle, at the turn's end when
    // loaded mid-turn), and unloadPlugin reverts it via the recorded service key. No restart needed. The
    // active-backend check is duck-typed, never `instanceof`: a hot reload gives this module a fresh class
    // identity, so an identity check would miss a still-active earlier instance.
    const dataDir = services.dataDir;
    if (!openedByPreScan && asProfileDirectory(services.StorageBackend) === undefined) {
      if (dataDir === undefined) {
        console.warn('[storage-profiles] the host gives no data directory, so the profiles backend has nowhere to keep its files.');
        return;
      }
      if (isOwnFilesystem(services.StorageBackend, dataDir)) {
        await services.register('StorageBackend', await ProfilesStorageBackend.open(dataDir));
      } else {
        console.warn(`[storage-profiles] the storage backend in use is not the filesystem one over ${dataDir}, the only ` +
                     'one profiles partitions, so profiles stays inactive until that backend is selected again.');
      }
    }

    // A swap displaces and CLOSES the profiles backend, and withdrawing whatever displaced it reverts to the
    // host's own backend, never to profiles — so removing another storage plugin left the machine on the
    // bare filesystem with every partition invisible. Whenever the filesystem backend comes back into force,
    // partition it again. `rewrapping` covers the window between staging the swap and the remount that
    // reports it; the remount clears it.
    let rewrapping = false;
    services.mounted.observe({ key: 'StorageBackend' }, async m => {
      if (asProfileDirectory(m.StorageBackend) !== undefined) { rewrapping = false; return; }
      if (rewrapping || dataDir === undefined || !isOwnFilesystem(m.StorageBackend, dataDir)) return;
      rewrapping = true;
      await services.register('StorageBackend', await ProfilesStorageBackend.open(dataDir));
    });

    uninstall = await installProfileServices(services);
  },

  async teardown() {
    uninstall?.();
    uninstall = undefined;
    openedByPreScan = false;
  },
};
