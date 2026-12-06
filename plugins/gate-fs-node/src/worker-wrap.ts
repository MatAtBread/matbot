import type { ModuleWrapContext } from '@matatbread/matbot-function-runner-node';
import { wrapFsModule } from './wrap.js';
import { decisionsFor } from './gate.js';

/**
 * The wrapper as the runner calls it: in the body's worker, on the `node:fs` that worker loaded, with a
 * caller whose questions go to the main thread's gate. Registered by module URL (`index.ts`), which is why
 * it is a module of its own — importing it loads only what wrapping needs.
 */
export async function wrapGranted(mod: unknown, ctx: ModuleWrapContext): Promise<unknown> {
  return wrapFsModule(mod as object, ctx.specifier === 'node:fs' ? 'fs' : 'promises', await decisionsFor(ctx.caller), ctx.caller, ctx.hideFromBody);
}
