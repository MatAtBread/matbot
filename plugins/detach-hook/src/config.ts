import type { MatbotMachine, Tool, ToolContext, ToolContract, ToolExecutor, ToolResultOf } from '@matatbread/matbot-plugin-api';
import type { DetachLimits } from './index.js';

export const DEFAULT_MAX_TOOL_CALLS       = 5;
export const DEFAULT_MAX_ELAPSED_SECONDS  = 30;

const CALLS_KEY   = 'maxToolCalls';
const SECONDS_KEY = 'maxElapsedSeconds';

interface Limits { maxToolCalls: number; maxElapsedSeconds: number }

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    detach_config:
      | ToolContract<{ current: Limits; defaults: Limits }, { action: 'get' }>
      | ToolContract<{ current: Limits },                   { action: 'set'; maxToolCalls?: number; maxElapsedSeconds?: number }>
      | ToolContract<{ current: Limits },                   { action: 'clear' }>;
  }
}

const DEFAULTS: Limits = { maxToolCalls: DEFAULT_MAX_TOOL_CALLS, maxElapsedSeconds: DEFAULT_MAX_ELAPSED_SECONDS };

async function current(services: MatbotMachine): Promise<Limits> {
  const settings = services.settings();
  return {
    maxToolCalls:      await settings.get<number>(CALLS_KEY)   ?? DEFAULT_MAX_TOOL_CALLS,
    maxElapsedSeconds: await settings.get<number>(SECONDS_KEY) ?? DEFAULT_MAX_ELAPSED_SECONDS,
  };
}

// Read from settings at each turn's start, so what `detach_config` sets applies from the next turn.
export function settingsLimits(services: MatbotMachine): DetachLimits {
  return {
    maxToolCalls: async () => (await current(services)).maxToolCalls,
    maxElapsedMs: async () => (await current(services)).maxElapsedSeconds * 1000,
  };
}

export function createDetachConfigTool(services: MatbotMachine): Tool<ToolResultOf<'detach_config'>> {
  const executor: ToolExecutor<ToolResultOf<'detach_config'>> = {
    async *execute(input: unknown, _ctx: ToolContext) {
      const args     = input as { action?: string; maxToolCalls?: unknown; maxElapsedSeconds?: unknown };
      const settings = services.settings();
      switch (args.action) {
        case 'get':
          yield { type: 'result', value: { current: await current(services), defaults: DEFAULTS } };
          return;
        case 'set': {
          const { maxToolCalls, maxElapsedSeconds } = args;
          if (maxToolCalls === undefined && maxElapsedSeconds === undefined) {
            yield { type: 'error', message: '"set" takes "maxToolCalls", "maxElapsedSeconds" or both.', failure: 'invalid' };
            return;
          }
          if (maxToolCalls !== undefined && !(Number.isInteger(maxToolCalls) && (maxToolCalls as number) >= 1)) {
            yield { type: 'error', message: `"maxToolCalls" is a whole number of at least 1; got ${JSON.stringify(maxToolCalls)}.`, failure: 'invalid' };
            return;
          }
          if (maxElapsedSeconds !== undefined && !(typeof maxElapsedSeconds === 'number' && maxElapsedSeconds > 0 && Number.isFinite(maxElapsedSeconds))) {
            yield { type: 'error', message: `"maxElapsedSeconds" is a number of seconds above 0; got ${JSON.stringify(maxElapsedSeconds)}.`, failure: 'invalid' };
            return;
          }
          if (maxToolCalls !== undefined) await settings.set(CALLS_KEY, maxToolCalls);
          if (maxElapsedSeconds !== undefined) await settings.set(SECONDS_KEY, maxElapsedSeconds);
          yield { type: 'result', value: { current: await current(services) } };
          return;
        }
        case 'clear':
          await settings.delete(CALLS_KEY);
          await settings.delete(SECONDS_KEY);
          yield { type: 'result', value: { current: await current(services) } };
          return;
        default:
          yield { type: 'error', message: `Unknown action "${String(args.action)}". Expected one of: get, set, clear.`, failure: 'invalid' };
      }
    },
  };

  return {
    name: 'detach_config',
    description:
      'Configure when matbot-detach-hook detaches a turn, moving it beside the conversation so the conversation ' +
      `is free: at its Nth tool call ("maxToolCalls", default ${DEFAULT_MAX_TOOL_CALLS}) or once it has run a ` +
      `number of seconds ("maxElapsedSeconds", default ${DEFAULT_MAX_ELAPSED_SECONDS}), whichever comes first. ` +
      '"get" reports the values in force and the defaults; "set" changes either or both; "clear" restores the ' +
      'defaults. A change applies from the next turn: a turn already running keeps the limits it started with.',
    inputSchema: {
      type:       'object',
      required:   ['action'],
      properties: {
        action:            { type: 'string', enum: ['get', 'set', 'clear'], description: 'The operation to perform.' },
        maxToolCalls:      { type: 'integer', minimum: 1, description: 'set only: the tool call at which a turn is detached.' },
        maxElapsedSeconds: { type: 'number', exclusiveMinimum: 0, description: 'set only: the seconds a turn may run before it is detached.' },
      },
    },
    executor,
  };
}
