import { PLUGIN_API_VERSION, subTurnDepth } from '@matatbread/matbot-plugin-api';
import type { MatbotPluginSpec, MatbotMachine } from '@matatbread/matbot-plugin-api';
import { createDetachConfigTool, settingsLimits } from './config.js';

export { DEFAULT_MAX_TOOL_CALLS, DEFAULT_MAX_ELAPSED_SECONDS, settingsLimits } from './config.js';

const NAME = 'matbot-detach-hook';

// Read once per turn, when it starts: a change reaches the next turn, not one already running.
export interface DetachLimits {
  maxToolCalls(): Promise<number>;
  maxElapsedMs(): Promise<number>;
}

interface Turn {
  sessionId: string;
  traceId:   string;
  started:   number;
  calls:     number;
  maxCalls:  number;
  timer:     ReturnType<typeof setTimeout> | undefined;
}

// Detach each turn of `services.run` that reaches either limit. Turns are known by the traceId the hooks are
// given: `screen` starts one (once per turn, and not again for a detached turn's continuation), `toolcall`
// counts its calls, and `followup` ends it. The time limit has a timer of its own, since a turn parked in one
// long tool call makes no further calls to be counted at.
export function detachHooks(services: MatbotMachine, limits: DetachLimits = settingsLimits(services)): { stop(): void } {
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
      const [maxCalls, maxMs] = await Promise.all([limits.maxToolCalls(), limits.maxElapsedMs()]);
      const turn: Turn = { sessionId: ctx.session.id, traceId, started, calls: 0, maxCalls, timer: undefined };
      turns.set(traceId, turn);
      turn.timer = setTimeout(() => {
        turn.timer = undefined;
        if (turns.get(traceId) === turn) detach(turn, afterSeconds(Date.now() - turn.started));
      }, Math.max(0, maxMs - (Date.now() - started)));
    },
  });

  services.hooks.register({
    on: 'toolcall',
    handler(ctx) {
      const turn = turns.get(ctx.config.traceId ?? '');
      if (turn === undefined) return;
      const calls = ++turn.calls;
      const elapsed = Date.now() - turn.started;
      if (calls >= turn.maxCalls) detach(turn, `Detached after ${calls} tool call${calls === 1 ? '' : 's'} by ${NAME}`);
      // The time limit's timer fired while a prompt was open, and was refused: ask again now.
      else if (turn.timer === undefined) detach(turn, afterSeconds(elapsed));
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
  async setup(services) {
    hooks = detachHooks(services);
    services.tools.register(createDetachConfigTool(services));
  },
  async teardown() { hooks?.stop(); hooks = undefined; },
};
