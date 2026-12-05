import type { MatbotPluginSpec, MatbotMachine, ToolRegistry } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import { filesystemRoot } from '@matatbread/matbot-storage-filesystem';
import { resolve } from 'node:path';
import { ProfilesStorageBackend, asProfileDirectory } from './backend.js';
import { createProfileTool, createShareTool, type SkillCopier } from './tool.js';

export { ProfilesStorageBackend, asProfileDirectory } from './backend.js';
export type { Profile, ProfileDirectory } from './backend.js';

// Per-module-instance flag, set when THIS module's storageBackend.open() runs — i.e. the boot pre-scan.
// A hot reload gives the plugin a fresh module (cache-busted URL) whose open() is NOT called (the
// pre-scan only runs at boot), so the flag stays false and setup() re-installs the backend.
let openedByPreScan = false;
let toolRegistry: ToolRegistry | undefined;
let machine: MatbotMachine | undefined;
let watchRegistered = false;
let filePartitionRegistered = false;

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
  storageBackend: {
    open: async (dataDir: string) => { openedByPreScan = true; return ProfilesStorageBackend.open(dataDir); },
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

    // The tools + WatchVisibility resolve their directory live (duck-typed, swap-safe) on each call, so
    // they follow any later StorageBackend swap and work the moment a deferred hot-load swap lands — even
    // if that is after this setup() returns — and never pin a stale or hot-reloaded instance.
    const dir = () => asProfileDirectory(services.StorageBackend);
    // Share/unshare/copy are the only mutations that change a partition's visible set without passing
    // through a Store or the file watch — give the backend the bus so they can announce themselves.
    // Via the mount table, not a bare call: on a hot load our own register() above is deferred to the
    // next quiescent edge, so the backend isn't live yet at this point. `replay` covers the boot
    // pre-scan (already mounted), and a later swap re-attaches.
    services.mounted.observe({ key: 'StorageBackend', replay: true }, m => {
      asProfileDirectory(m.StorageBackend)?.attachNotifier(services.Notifier);
    });
    // SkillManager is read loosely (offer loosely) — the `copy` action routes skills through it so the
    // duplicate is indexed + evented; absent, copy falls back to a structural doc copy. Resolved live per
    // call so a skills plugin (un)loaded after this setup is picked up without re-registering the tool.
    const skills = () => (services as { SkillManager?: SkillCopier }).SkillManager;
    services.tools.register(createProfileTool(dir));
    services.tools.register(createShareTool(dir, skills));
    toolRegistry = services.tools;
    machine = services;

    // Advertise the per-connection visibility predicate so a frontend firehose filters each SSE
    // connection by its principal. Delegates live to the active backend (swap-safe), fail-open if the
    // facet has gone.
    await services.register('WatchVisibility', {
      visible: q => dir()?.visible(q) ?? true,
    });
    watchRegistered = true;

    // Addressing for the file area, so a frontend minting an out-of-band file URL asks the router which
    // partition the bytes went to instead of inferring one from the principal (they are different
    // questions — see FilePartition). Same live `dir()` resolution, and fails to "base" if the facet has
    // gone, which is the only answer a non-partitioning deployment could give anyway.
    await services.register('FilePartition', {
      current: ()          => dir()?.filePartition(),
      enter:   (token, fn) => dir()?.enterFilePartition(token, fn) ?? fn(),
    });
    filePartitionRegistered = true;
  },

  async teardown() {
    toolRegistry?.remove('profile_action');
    toolRegistry?.remove('share');
    toolRegistry = undefined;
    if (watchRegistered && machine) { machine.unregister('WatchVisibility'); watchRegistered = false; }
    if (filePartitionRegistered && machine) { machine.unregister('FilePartition'); filePartitionRegistered = false; }
    machine = undefined;
  },
};
