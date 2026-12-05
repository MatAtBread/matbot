import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import { asProfileDirectory } from './directory.js';
import { createProfileTool, createShareTool, type SkillCopier } from './tool.js';

/**
 * What a profiles plugin offers the machine, whatever medium its backend partitions: the
 * `profile_action` and `share` tools, the `WatchVisibility` predicate and `FilePartition` addressing, and
 * the bus handed to the backend. Each resolves the {@link ProfileDirectory} on the ACTIVE backend per call
 * (duck-typed, swap-safe), so it follows any later StorageBackend swap and works the moment a deferred
 * hot-load swap lands — even after this returns — and never pins a stale or hot-reloaded instance.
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
  services.tools.register(createProfileTool(dir));
  services.tools.register(createShareTool(dir, skills));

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

  return () => {
    services.tools.remove('profile_action');
    services.tools.remove('share');
    services.unregister('WatchVisibility');
    services.unregister('FilePartition');
  };
}
