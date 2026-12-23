import { PLUGIN_API_VERSION, migrateGateSubjects } from '@matatbread/matbot-plugin-api';
import { FUNCTION_MEMORY_MB, FUNCTION_SYNC_LIMIT_MS, createVmFunctionRunner, type WorkerFunctionRunner } from './runner.js';
import { createRunnerConfigTool, readRunnerConfig } from './config.js';
import { sharedModuleWrapperRegistry } from './module-wrapper.js';
import type { ImportedModuleWrapper, WrapperRef } from './module-wrapper.js';
import type { MatbotMachine, MatbotPluginSpec } from '@matatbread/matbot-plugin-api';

export {
  createVmFunctionRunner, FUNCTION_MEMORY_MB, FUNCTION_SYNC_LIMIT_MS,
  type ReadRunnerSettings, type VmRunSettings, type WorkerFunctionRunner,
} from './runner.js';
export { transformBody } from './body-transform.js';
export { ROUTE } from './globals.js';
export { createRunnerConfigTool, MEMORY_KEY, TIMEOUT_KEY, type RunnerConfig } from './config.js';
export {
  createModuleWrapperRegistry, sharedModuleWrapperRegistry,
  type ImportedModuleWrapper, type ModuleWrap, type ModuleWrapContext, type WrapperHandle, type WrapperRef,
} from './module-wrapper.js';

const DEFAULTS = { timeoutMs: FUNCTION_SYNC_LIMIT_MS, memoryMb: FUNCTION_MEMORY_MB };

/**
 * The runner this plugin registers: one object for the process, whose settings are READ per invocation
 * rather than baked in at setup. Whose settings they are depends on how the settings store is partitioned
 * — by principal, or not at all — which is the storage's business and not something to assume here, so
 * setup reads nothing: a boot read would answer for the boot principal for ever after. An invocation has
 * one principal throughout, so the consumer reads once at its start (`FunctionRunner.settings`) and holds
 * that answer for the whole run or check.
 *
 * The same function is what `function_runner_config` reports through, so the tool and the runner cannot
 * disagree about what a value means — and a change, from the tool, another process or a hand-edited
 * document, applies from the next invocation with nothing rebuilt.
 */
function createRunner(services: MatbotMachine): { runner: WorkerFunctionRunner; wrapper: ImportedModuleWrapper } {
  // Read per invocation, so a bad value would otherwise be reported on every call.
  const warned = new Set<string>();
  const warnOnce = (m: string): void => {
    if (warned.has(m)) return;
    warned.add(m);
    console.warn(`[matbot] function-runner-node: ${m}`);
  };
  // Named when a package a body asks for is not installed: it is where the user would install it. Absent
  // in a host that resolves packages from no directory of its own.
  const projectDir = services.projectDir;
  // The registry is keyed by the runner's canonical spelling, which `isBuiltin` decides; the runner reads
  // the registry at each import. One closure each way, filled once both exist.
  let list: (spec: string) => readonly WrapperRef[] = () => [];
  const runner = createVmFunctionRunner(
    DEFAULTS.timeoutMs,
    { ...(projectDir !== undefined ? { projectDir } : {}), wrappers: spec => list(spec), memoryMb: DEFAULTS.memoryMb },
    async () => {
      const { timeoutMs, memoryMb, problems } = await readRunnerConfig(services.settings(), DEFAULTS);
      for (const p of problems) warnOnce(p);
      if (timeoutMs === 0) {
        warnOnce('timeout_ms is 0 — a tool_function body that loops for ever keeps its worker thread busy until its call is stopped. The withheld globals and the import gate are unaffected.');
      }
      return { timeoutMs, memoryMb };
    },
  );
  const registry = sharedModuleWrapperRegistry(runner.canonicalImport ?? (spec => spec));
  list = registry.list;
  return { runner, wrapper: registry.service };
}

/**
 * The node {@link FunctionRunner}: runs each `tool_function` call in a worker thread of its own, so a body
 * that never yields stops itself and not every session, bounds that worker's time and memory, withholds the
 * globals that reach a capability without an import, and routes the body's `import(…)` onto the loader the
 * caller hands each call — so the gate is the only door to a module.
 *
 * A PLUGIN and not part of the host, which is the point: nothing in matbot requires any of this. Without
 * it a body is compiled with `new AsyncFunction` and runs unbounded, unshadowed and ungated, and the
 * declarations it is written against say so. Everything here is reachable through the `FunctionRunner`
 * seam alone, so an installation that wants different behaviour — a subprocess, another language —
 * replaces this package and touches nothing else.
 *
 * Its settings are its own, authored under `default_settings:` keyed by this package name, and readable
 * and writable at run time through `function_runner_config`. They are read at the start of each
 * invocation, so a change applies with no restart. What a body may IMPORT is not a setting here: it is
 * the permission gate's (`tool_function.import`), where a standing denial refuses a module outright.
 */
let current: WorkerFunctionRunner | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,

  async setup(services) {
    await migrateGateSubjects(services.PermissionGate, services.settings(), {
      'function_runner_config.set': legacy => legacy === '*' ? {} : { setting: legacy },
    });
    const { runner, wrapper } = createRunner(services);
    current = runner;
    await services.register('FunctionRunner', runner);
    await services.register('ImportedModuleWrapper', wrapper);
    services.tools.register(createRunnerConfigTool(services, DEFAULTS));
  },

  // A worker still running a body would otherwise outlive the runner that started it, and keep the
  // process from exiting.
  async teardown() {
    current?.close();
    current = undefined;
  },
};
