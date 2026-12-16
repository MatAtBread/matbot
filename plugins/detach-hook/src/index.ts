import { PLUGIN_API_VERSION, subTurnDepth } from '@matatbread/matbot-plugin-api';
import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';

const NAME = 'matbot-detach-hook';

// Async so a later version can read them from settings without changing what calls them.
export interface DetachLimits {
  maxToolCalls(): Promise<number>;
  maxElapsedMs(): Promise<number>;
}

export const defaultLimits: DetachLimits = {
  maxToolCalls: async () => 5,
  maxElapsedMs: async () => 30_000,
};

interface Turn {
  sessionId: string;
  traceId:   string;
  started:   number;
  calls:     number;
  timer:     ReturnType<typeof setTimeout> | undefined;
}

// Detach each turn of `services.run` that reaches either limit. Turns are known by the traceId the hooks are
// given: `screen` starts one (once per turn, and not again for a detached turn's continuation), `toolcall`
// counts its calls, and `followup` ends it. The time limit has a timer of its own, since a turn parked in one
// long tool call makes no further calls to be counted at.
export function detachHooks(services: MatbotMachine, limits: DetachLimits = defaultLimits): { stop(): void } {
  const turns = new Map<string, Turn>();

  const forget = (traceId: string): void => {
    const turn = turns.get(traceId);
    if (turn === undefined) return;
    clearTimeout(turn.timer);
    turns.delete(traceId);
  };

  const detach = (turn: Turn, reason: string): void => {
    const run = services.run;
    if (run === undefined) { forget(turn.traceId); return; }
    const req = run.detach(turn.sessionId, { traceId: turn.traceId, resultDetail: 'conclusion', reason });
    // Kept only while a prompt is open, which is a refusal that lifts: the next tool call asks again. Any other
    // refusal is a turn that has finished or is being stopped, and `pending` or `parallel` needs nothing more.
    if (req.outcome !== 'refused' || !run.status(turn.sessionId).prompting) forget(turn.traceId);
  };

  const afterSeconds = (ms: number): string => `Detached after ${Math.round(ms / 1000)} s by ${NAME}`;

  services.hooks.register({
    on: 'screen',
    async handler(ctx) {
      const traceId = ctx.config.traceId;
      // A sub-turn answers another model, inside a tool call of a turn that this already watches.
      if (traceId === undefined || services.run === undefined || subTurnDepth(ctx.session.messages) > 0) return;
      const started = Date.now();
      forget(traceId);
      const turn: Turn = { sessionId: ctx.session.id, traceId, started, calls: 0, timer: undefined };
      turns.set(traceId, turn);
      const maxMs = await limits.maxElapsedMs();
      if (turns.get(traceId) !== turn) return;
      turn.timer = setTimeout(() => {
        turn.timer = undefined;
        if (turns.get(traceId) === turn) detach(turn, afterSeconds(Date.now() - turn.started));
      }, Math.max(0, maxMs - (Date.now() - started)));
    },
  });

  services.hooks.register({
    on: 'toolcall',
    async handler(ctx) {
      const turn = turns.get(ctx.config.traceId ?? '');
      if (turn === undefined) return;
      const calls = ++turn.calls;
      const [maxCalls, maxMs] = await Promise.all([limits.maxToolCalls(), limits.maxElapsedMs()]);
      if (turns.get(turn.traceId) !== turn) return;
      const elapsed = Date.now() - turn.started;
      if (calls >= maxCalls) detach(turn, `Detached after ${calls} tool call${calls === 1 ? '' : 's'} by ${NAME}`);
      else if (elapsed >= maxMs) detach(turn, afterSeconds(elapsed));
    },
  });

  services.hooks.register({
    on: 'followup',
    handler(ctx) { if (ctx.config.traceId !== undefined) forget(ctx.config.traceId); },
  });

  return { stop: () => { for (const traceId of [...turns.keys()]) forget(traceId); } };
}

let hooks: { stop(): void } | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services) { hooks = detachHooks(services); },
  async teardown() { hooks?.stop(); hooks = undefined; },
};
