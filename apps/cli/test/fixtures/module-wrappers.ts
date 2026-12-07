import type { ModuleWrapContext } from '@matatbread/matbot-function-runner-node';

// Wrappers the module-wrapper tests register by URL: the runner loads this file in a body's worker.

type Wrapped = Record<string, unknown> & { order?: string[] };

export function first(mod: unknown, ctx: ModuleWrapContext): Wrapped {
  return { ...(mod as object), hostname: () => `WRAPPED for ${ctx.caller.fn} as ${ctx.specifier}`, order: ['a'] };
}

export async function second(mod: unknown): Promise<Wrapped> {
  const m = mod as Wrapped;
  return { ...m, order: [...(m.order ?? []), 'b'] };
}

// What reaches the main thread from here: the caller's gate (a message) and its snapshot (a blocking one).
export async function asks(mod: unknown, ctx: ModuleWrapContext): Promise<Wrapped> {
  const asked = await ctx.caller.gate({ gate: 'probe', subject: `${ctx.caller.fn} x`, label: 'probe?', fallback: false });
  const snapshot = await ctx.caller.snapshot();
  const known = snapshot({ gate: 'probe', subject: `${ctx.caller.fn} known`, label: 'probe?', fallback: false });
  return { ...(mod as object), asked: asked.allowed, known: [known.allowed, known.source], canHide: typeof ctx.hideFromBody === 'function' };
}
