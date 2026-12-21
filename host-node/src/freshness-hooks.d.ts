import type { ResolveHookSync } from 'node:module';

/** The package directories of core and plugin-api, which a reload must never duplicate. */
export function hostSharedDirs(): string[];

/** Carries a reloaded plugin's `?mbfresh` stamp onto the `file:` modules it imports, so the whole plugin
 *  re-evaluates. Register it above every other resolve hook. `exclude` adds directories never to re-evaluate. */
export function freshnessHooks(opts?: { exclude?: readonly string[] }): { resolve: ResolveHookSync };
