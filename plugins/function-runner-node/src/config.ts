import { refusalMessage } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, PluginSettings, Tool, ToolContext, ToolContract, ToolExecutor, ToolResultOf } from '@matatbread/matbot-plugin-api';

/**
 * How long a call's worker may go without getting back to its event loop, in milliseconds — a loop that
 * never ends, before an await or after one. A body awaiting a tool is idle, not stuck, and is not bounded
 * by this. `0` removes the TIME bound and nothing else — not the withheld globals, not the import routing —
 * because a setting about how long a body may compute is not an answer to what a body may reach. Absent ⇒
 * `FUNCTION_SYNC_LIMIT_MS`.
 */
export const TIMEOUT_KEY = 'timeout_ms';
/** The heap a call's worker may use, in megabytes, past which it is stopped. `0` leaves node's own limit.
 *  Absent ⇒ `FUNCTION_MEMORY_MB`. Read when a call starts its worker. */
export const MEMORY_KEY = 'memory_mb';
/**
 * Retired in 0.5.0: an import restriction this runner carried, in front of the permission gate. The
 * gate says the same thing — a standing denial refuses a module outright — so it is not read. Still
 * NAMED, because an installation that authored it would otherwise have its restriction silently become
 * "ask at the call", which is a widening nobody chose. The warning goes in 0.6.0.
 */
const RETIRED_IMPORTS_KEY = 'permit_imports';

/** What is IN EFFECT, which is what a reader of this tool wants: the stored override if there is one,
 *  else the installation's `default_settings:` floor, else the coded default. Nothing distinguishes the
 *  three, deliberately — the question a caller is asking is what a body gets, not where it was written. */
export interface RunnerConfig {
  timeoutMs:        number;
  /** The coded default, so `timeoutMs` can be read against something. */
  timeoutMsDefault: number;
  memoryMb:         number;
  memoryMbDefault:  number;
  /** The identifiers the runner does not bind. Fixed, and reported so a reader need not guess. */
  withheldGlobals:  string[];
  /** A stored or configured value that could not be used, and what was used instead. */
  problems?:        string[];
}

/** The coded defaults a reading falls back to. */
export interface RunnerDefaults { timeoutMs: number; memoryMb: number }

/** Why `value` cannot be a `timeout_ms`, or `undefined` if it can. */
export function timeoutProblem(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
    ? undefined : 'must be a non-negative integer (0 removes the time bound)';
}

/** Why `value` cannot be a `memory_mb`, or `undefined` if it can. Below 16 a worker cannot start at all. */
export function memoryProblem(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isInteger(value) && (value === 0 || value >= 16)
    ? undefined : 'must be an integer of at least 16, or 0 for node\'s own limit';
}

/**
 * The settings as they will be USED. Checked here, and not only by `set`, because `default_settings:` and a
 * hand-edited document reach the runner without passing through the tool. A bad value falls back to the
 * coded default.
 */
export async function readRunnerConfig(settings: PluginSettings, defaults: RunnerDefaults):
    Promise<{ timeoutMs: number; memoryMb: number; problems: string[] }> {
  const problems: string[] = [];
  const read = async (key: string, problem: (v: unknown) => string | undefined, fallback: number, unit: string): Promise<number> => {
    const raw = await settings.get<unknown>(key);
    if (raw === undefined) return fallback;
    const why = problem(raw);
    if (why === undefined) return raw as number;
    problems.push(`${key} ${why}, but is ${JSON.stringify(raw)}; using ${fallback}${unit}.`);
    return fallback;
  };
  const timeoutMs = await read(TIMEOUT_KEY, timeoutProblem, defaults.timeoutMs, 'ms');
  const memoryMb = await read(MEMORY_KEY, memoryProblem, defaults.memoryMb, 'MB');
  if (await settings.get<unknown>(RETIRED_IMPORTS_KEY) !== undefined) {
    problems.push(`${RETIRED_IMPORTS_KEY} is no longer read, so it restricts nothing: every import is asked about at the call. `
      + 'Refuse a module outright with a standing denial in the permission gate instead — under default_settings: '
      + "'@matatbread/matbot-default-gate': { 'deny:tool_function.import': { '*': ['* node:child_process'] } } — and remove this key.");
  }
  return { timeoutMs, memoryMb, problems };
}

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    function_runner_config:
      | ToolContract<RunnerConfig, { action: 'get' }>
      | ToolContract<RunnerConfig, { action: 'set'; timeoutMs?: number | null; memoryMb?: number | null }>
      | ToolContract<RunnerConfig, { action: 'clear' }>;
  }
  interface PermissionGates {
    /** Change this runner's bounds: `setting` the one changed, absent for a change to several. */
    'function_runner_config.set': { setting?: string };
  }
}

/** Prose for the gate: a subject is a key and keys make terrible questions. */
function labelFor(now: RunnerConfig, keys: readonly string[]): string {
  const parts = keys.map(k => k === TIMEOUT_KEY
    ? `how long a \`tool_function\` body may compute without getting back to its event loop (currently ${now.timeoutMs === 0 ? 'unbounded' : `${now.timeoutMs}ms`})`
    : `how much memory a \`tool_function\` call may use (currently ${now.memoryMb === 0 ? 'node\'s own limit' : `${now.memoryMb}MB`})`);
  return `Change ${parts.join(' and ')}?`;
}

const SETTABLE = [
  { key: TIMEOUT_KEY, arg: 'timeoutMs', problem: timeoutProblem },
  { key: MEMORY_KEY,  arg: 'memoryMb',  problem: memoryProblem },
] as const;

/**
 * `function_runner_config` — read and change this runner's settings at run time.
 *
 * The settings are the plugin's own, so an installation authors them under `default_settings:` keyed by
 * the package name, exactly as it would any other plugin's; this tool writes the ordinary per-principal
 * OVERRIDE above that floor, which is the write path a running actor has for every other setting in
 * matbot. The usual consequence of an override applies: a stored value beats the configured default, so
 * this can WIDEN a floor an installation authored. That is why the write is gated, and why an
 * installation needing a bound nothing in-process can lift replaces the runner package, which is what the
 * `FunctionRunner` seam is for.
 *
 * Whose settings a change is depends on how the settings store is partitioned, which is the storage's
 * business: by principal (a profiles backend), so a change is that principal's environment alone, or not
 * at all, so it is every principal's. The runner reads them at the start of each invocation, under that
 * invocation's principal, so either way a change applies from the next run or check — made here, by
 * another process, or in a hand-edited document — with nothing rebuilt and no restart.
 */
export function createRunnerConfigTool(
  services: MatbotMachine,
  defaults: RunnerDefaults,
): Tool<ToolResultOf<'function_runner_config'>> {
  const current = async (): Promise<RunnerConfig> => {
    const { timeoutMs, memoryMb, problems } = await readRunnerConfig(services.settings(), defaults);
    return {
      timeoutMs,
      timeoutMsDefault: defaults.timeoutMs,
      memoryMb,
      memoryMbDefault:  defaults.memoryMb,
      withheldGlobals:  [...(services.FunctionRunner?.withheldGlobals ?? [])],
      ...(problems.length > 0 ? { problems } : {}),
    };
  };

  const executor: ToolExecutor<ToolResultOf<'function_runner_config'>> = {
    async *execute(input: unknown, ctx: ToolContext) {
      const args = input as { action?: string; timeoutMs?: unknown; memoryMb?: unknown };
      const settings = services.settings();
      switch (args.action) {
        case 'get':
          yield { type: 'result', value: await current() };
          return;

        case 'set':
        case 'clear': {
          // `null` is "revert to the installation's default", which is what `delete` means on a layered
          // setting. `clear` is that for both.
          const changes = new Map<string, number | null>();
          for (const { key, arg, problem } of SETTABLE) {
            if (args.action === 'clear') { changes.set(key, null); continue; }
            const v = args[arg];
            if (v === undefined) continue;
            const why = v === null ? undefined : problem(v);
            if (why !== undefined) {
              yield { type: 'error', message: `"${arg}" ${why}, or null to revert to the installation default.` };
              return;
            }
            changes.set(key, v as number | null);
          }
          if (changes.size === 0) {
            yield { type: 'error', message: 'action "set" requires "timeoutMs", "memoryMb" or both. Use "clear" to revert both to the installation default.' };
            return;
          }

          const keys = [...changes.keys()];
          // One question, about exactly what changes: a standing answer for one key does not cover both.
          const one = keys.length === 1 ? keys[0]! : undefined;
          const permit = await ctx.gate({
            gate: 'function_runner_config.set', subject: one !== undefined ? { setting: one } : {},
            label: labelFor(await current(), keys), fallback: false,
            standing: [
              ...(one !== undefined ? [{ subject: { setting: one }, label: `changing \`${one}\`` }] : []),
              { subject: {}, label: 'changing this runner\'s settings' },
            ],
          });
          if (!permit.allowed) {
            yield { type: 'error', message: `${refusalMessage(permit)} ${keys.map(k => `\`${k}\``).join(' and ')} ${keys.length === 1 ? 'was' : 'were'} not changed.` };
            return;
          }

          for (const [key, value] of changes) {
            if (value === null) await settings.delete(key);
            else await settings.set(key, value);
          }
          // A stored override of the retired key is otherwise unremovable through any tool, and keeps its
          // warning alive; one in `default_settings:` is the yaml's to drop.
          if (args.action === 'clear') await settings.delete(RETIRED_IMPORTS_KEY);
          // Nothing to rebuild: the runner reads these at the start of every invocation, so the next run
          // sees them. Reported as read back, which is what that invocation will get.
          yield { type: 'result', value: await current() };
          return;
        }

        default:
          yield { type: 'error', message: `Unknown action "${String(args.action)}". Expected one of: get, set, clear.` };
      }
    },
  };

  return {
    name: 'function_runner_config',
    description:
      'Read or change how `tool_function` bodies are run by this installation (the node FunctionRunner, which '
      + 'runs each call in a worker thread of its own). `timeoutMs` is how long that worker may go without '
      + 'getting back to its event loop — a loop that never ends, before or after an await; a body waiting on '
      + 'a tool is not counted. 0 removes that bound and nothing else (the withheld globals and the import gate '
      + 'are unaffected). `memoryMb` is the heap the worker may use, 0 for node\'s own limit. `get` reports '
      + 'what is in effect, the coded defaults, and the globals the runner does not bind. `set` takes either '
      + 'or both, null reverting one to the installation default; `clear` reverts both (and forgets a stored '
      + '`permit_imports`, a retired setting). A change applies from the next run, and asking to make one '
      + 'requires permission. What a body may import is not set here: each import is a permission decision '
      + 'at the call (`gate_action` lists the standing answers).',
    inputSchema: {
      type:       'object',
      required:   ['action'],
      properties: {
        action:    { type: 'string', enum: ['get', 'set', 'clear'], description: 'The operation to perform.' },
        timeoutMs: { type: ['integer', 'null'], description: 'For "set": the bound in ms on a body going without getting back to its event loop, 0 for none, or null to revert to the installation default.' },
        memoryMb:  { type: ['integer', 'null'], description: 'For "set": the heap a call may use in MB (at least 16), 0 for node\'s own limit, or null to revert to the installation default.' },
      },
    },
    executor,
  };
}
