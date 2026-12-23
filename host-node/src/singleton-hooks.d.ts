import type { ResolveHookSync } from 'node:module';

/** Answers an import of plugin-api that resolves to a second copy of the host's major version with the host's
 *  own. Register it above `fetchHooks()` and below `freshnessHooks()`. */
export function singletonHooks(): { resolve: ResolveHookSync };

/** Whether an import that resolves into the plugin-api at `dir` is given the host's copy instead; false until
 *  {@link singletonHooks} has been called. */
export function redirectsCopy(dir: string): boolean;

export function minorOf(version: string): number;
