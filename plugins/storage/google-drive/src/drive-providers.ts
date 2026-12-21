import type { Store, MatbotMachine, ProviderConfig, ProviderEntry } from '@matatbread/matbot-plugin-api';
import type { ProviderAdmin, AvailableProvider } from '@matatbread/matbot-core';

const DOC_ID = 'manifest';

interface ManifestDoc {
  id:        string;
  version:   string;
  providers: ProviderEntry[];
}

/**
 * The Drive-synced provider set, persisted as one doc in the active StorageBackend's `provider-manifest`
 * namespace (Drive, once this plugin is active). Holds each profile exactly as stored — module/model/
 * endpoint/parameters plus a `${NAME}` credential *placeholder*, never the secret (that lives in the
 * DriveVault, keyed independently). Symmetric with {@link DrivePluginSet}: each loader restores its own
 * set on boot, so provider profiles added once Drive is connected reappear on every browser.
 */
export class DriveProviderSet {
  private readonly store: Store<ManifestDoc>;

  constructor(store: Store<ManifestDoc>) {
    this.store = store;
  }

  async list(): Promise<ProviderEntry[]> {
    return (await this.store.get(DOC_ID))?.providers ?? [];
  }

  async add(config: ProviderEntry): Promise<void> {
    const cur = (await this.list()).filter(p => p.name !== config.name);
    await this.store.set(DOC_ID, { id: DOC_ID, version: crypto.randomUUID(), providers: [...cur, config] });
  }

  async remove(name: string): Promise<void> {
    const cur = await this.list();
    await this.store.set(DOC_ID, { id: DOC_ID, version: crypto.randomUUID(), providers: cur.filter(p => p.name !== name) });
  }
}

function bakedAvailableProviders(): AvailableProvider[] {
  const mb = (globalThis as unknown as { __MB__?: { config?: { availableProviders?: AvailableProvider[] } } }).__MB__;
  return mb?.config?.availableProviders ?? [];
}

/**
 * A {@link ProviderAdmin} backed by Drive, so core's `provider` tool ({@link createProviderTool}) syncs
 * profiles across machines: each change is written to the Drive manifest — a profile's credential as the
 * `${NAME}` placeholder core stored the secret under, in the (already Drive-swapped) vault — and registered
 * live. The adapter catalogue comes from the baked `__MB__.config`, exactly as the browser plugin tool reads
 * its own.
 */
export function driveProviderAdmin(driveSet: DriveProviderSet, services: MatbotMachine): ProviderAdmin {
  return {
    providers: services.providers,
    available: bakedAvailableProviders(),
    async add(config: ProviderConfig): Promise<void> {
      await driveSet.add(config);
      services.providers.register(config);
    },
    // `driveSet.add` is an upsert keyed on name, so persisting a changed profile is the same write as adding one.
    async update(next: ProviderConfig): Promise<void> {
      await driveSet.add(next);
      services.providers.register(next);
    },
    // The registry first: it refuses a profile an alias points at, and the manifest must not lose what
    // the live set kept.
    async remove(name: string): Promise<boolean> {
      const removed = services.providers.remove(name);
      await driveSet.remove(name);
      return removed;
    },
    async alias(name: string, target: string): Promise<void> {
      services.providers.register({ name, alias: target });
      await driveSet.add({ name, alias: target });
    },
    description: 'Profiles are kept in the Google Drive manifest, so every browser signed in to it has them, and the key in the Drive-synced vault.',
  };
}
