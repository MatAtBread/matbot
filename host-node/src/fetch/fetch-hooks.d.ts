import type { ResolveHookSync, LoadHookSync } from 'node:module';

/** Resolve and load a fetched plugin's imports against where it came from, fetching on demand. Register it
 *  above `typescriptHooks()` and below `freshnessHooks()`. */
export function fetchHooks(): { resolve: ResolveHookSync; load: LoadHookSync };
