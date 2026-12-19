import { withFailure } from './errors.js';

/**
 * Where {@link MatbotPluginSpec.storageBackend}'s `openAt` opens a store. `location` means what the backend
 * says it means (a directory, a database file, a folder name), so a caller passes it through without
 * resolving or comparing it. An object so that options can be added: a backend refuses any key it does not
 * know (see {@link storageLocation}), since an option silently ignored would open a store other than the
 * one asked for. Options stay plain data, a secret among them a `${NAME}` for the Vault.
 */
export interface StorageLocation {
  readonly location: string;
}

/**
 * The location `at` names, refusing (as `invalid`) anything but a non-empty `location` and the `options`
 * this backend accepts besides. `at` is checked as `unknown` because it arrives from a tool call or a
 * config file.
 */
export function storageLocation(at: unknown, backend: string, options: readonly string[] = []): string {
  if (at === null || typeof at !== 'object' || Array.isArray(at)) {
    throw withFailure(new Error(`${backend}: openAt takes { location }, not ${at === null ? 'null' : typeof at}`), 'invalid');
  }
  const unknown = Object.keys(at).filter(k => k !== 'location' && !options.includes(k));
  if (unknown.length > 0) {
    throw withFailure(new Error(`${backend}: openAt does not accept ${unknown.map(k => `"${k}"`).join(', ')}` +
      ` (it takes location${options.map(o => `, ${o}`).join('')})`), 'invalid');
  }
  const { location } = at as { location?: unknown };
  if (typeof location !== 'string' || location.trim() === '') {
    throw withFailure(new Error(`${backend}: openAt needs a non-empty string location`), 'invalid');
  }
  return location;
}
