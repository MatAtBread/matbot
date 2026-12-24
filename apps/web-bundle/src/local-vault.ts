import type { Vault } from '@matatbread/matbot-plugin-api';
import { VaultImpl } from '@matatbread/matbot-core';

const STORAGE_KEY = 'matbot.vault';

function load(): Record<string, string> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch { return {}; }
}

/**
 * The web bundle's vault: secrets kept in `localStorage`, so an API key entered once survives a reload.
 * Plaintext, readable by any script on the origin — for a personal page, not a shared machine. Where an
 * embedder keeps its secrets is its own choice; this is the bundle's.
 */
export class LocalStorageVault extends VaultImpl implements Vault {
  private readonly mirror: Record<string, string>;

  constructor() {
    const seed = load();
    super(seed);
    this.mirror = { ...seed };
  }

  override async writeSecret(name: string, value: string): Promise<void> {
    await super.writeSecret(name, value);
    if (value === '') delete this.mirror[name];
    else this.mirror[name] = value;
    try { globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(this.mirror)); } catch { /* storage full / unavailable */ }
  }
}
