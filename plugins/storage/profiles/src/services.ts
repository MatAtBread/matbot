import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import { onContextQuiesce } from '@matatbread/matbot-plugin-api';
import { asProfileDirectory } from './directory.js';
import { createProfileTool, createShareTool, type SkillCopier } from './tool.js';
import { describeSharing } from './panel.js';

/**
 * What a profiles plugin offers the machine, whatever medium its backend partitions: the
 * `profile_action` and `share` tools, the `WatchVisibility` predicate and `FilePartition` addressing, and
 * the bus handed to the backend. Each resolves the {@link ProfileDirectory} on the ACTIVE backend per call
 * (duck-typed, swap-safe), so it follows any later StorageBackend swap and never pins a stale or
 * hot-reloaded instance.
 *
 * Offered only while this plugin's backend is the one in force. Every profiles plugin calls this, so with
 * two loaded (one a backup, or a storage_copy target) the later one's registrations displaced the earlier's
 * whichever backend served: `plugin list` and `about_matbot` named a plugin whose backend was not in use,
 * and since a tool that displaced another PLUGIN's is not stacked, unloading the idle one took
 * `profile_action` and `share` with it while the serving one was still loaded.
 *
 * Returns the undo, for the plugin's teardown.
 */
export async function installProfileServices(services: MatbotMachine): Promise<() => void> {
  const dir = () => asProfileDirectory(services.StorageBackend);

  // Share/unshare/copy are the only mutations that change a partition's visible set without a Store write
  // the partition announces — give the backend the bus so they can announce themselves. Via the mount
  // table, not a bare call: on a hot load the plugin's own register() is deferred to the next quiescent
  // edge, so the backend isn't live yet at this point. `replay` covers the boot pre-scan (already
  // mounted), and a later swap re-attaches.
  services.mounted.observe({ key: 'StorageBackend', replay: true }, m => {
    asProfileDirectory(m.StorageBackend)?.attachNotifier(services.Notifier);
  });

  // SkillManager is read loosely (offer loosely) — the `copy` action routes skills through it so the
  // duplicate is indexed + evented; absent, copy falls back to a structural doc copy. Resolved live per
  // call so a skills plugin (un)loaded after this setup is picked up without re-registering the tool.
  const skills = () => (services as { SkillManager?: SkillCopier }).SkillManager;
  const tools = [createProfileTool(dir), createShareTool(dir, skills)];

  // A host from before 0.5.4 cannot say who holds the backend, so there every profiles plugin offers,
  // as before; the services resolve the active backend per call either way.
  const self = services.self?.name;
  const inForce = (): boolean => {
    if (services.registeredBy === undefined || self === undefined) return true;
    const holder = services.registeredBy('StorageBackend');
    return holder !== undefined && holder !== 'host' && holder.plugin === self;
  };

  let offered = false;
  let stopped = false;
  // Sharing's verbs and panel go with its tools.
  const ui = describeSharing(services, () => offered);
  const offer = async (): Promise<void> => {
    if (offered || stopped || !inForce()) return;
    offered = true;
    for (const tool of tools) services.tools.register(tool);
    // The per-connection visibility predicate, so a frontend firehose filters each SSE connection by its
    // principal. Fail-open if the facet has gone.
    await services.register('WatchVisibility', {
      visible: q => dir()?.visible(q) ?? true,
    });
    // Addressing for the file area, so a frontend minting an out-of-band file URL asks the router which
    // partition the bytes went to instead of inferring one from the principal (they are different
    // questions — see FilePartition). Fails to "base" if the facet has gone, which is the only answer a
    // non-partitioning deployment could give anyway.
    await services.register('FilePartition', {
      current: ()          => dir()?.filePartition(),
      enter:   (token, fn) => dir()?.enterFilePartition(token, fn) ?? fn(),
    });
    ui.update();
  };
  const withdraw = (): void => {
    if (!offered) return;
    offered = false;
    ui.withdraw();
    for (const tool of tools) services.tools.remove(tool.name);
    services.unregister('WatchVisibility');
    services.unregister('FilePartition');
  };

  // At a swap between two profiles backends both plugins hear the same remount. The one leaving withdraws
  // at once; the one arriving offers at the next edge, after every handler of this one has run, so its
  // tools never land on the leaver's — which would be a collision put to the `tools.overwrite` gate.
  services.mounted.observe({ key: 'StorageBackend', replay: true }, () => {
    if (!inForce()) { withdraw(); return; }
    if (!offered) onContextQuiesce(un => { un(); return offer(); });
  });
  if (services.registeredBy === undefined || self === undefined) await offer();

  return () => {
    stopped = true;
    withdraw();
  };
}
