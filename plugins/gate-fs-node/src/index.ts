import { PLUGIN_API_VERSION, migrateGateSubjects } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import type { WrapperHandle } from '@matatbread/matbot-function-runner-node';

export { wrapFsModule, type HideFromBody } from './wrap.js';
export { wrapGranted } from './worker-wrap.js';
export { admit, admitSync, decisionsFor, fsRequest, LEGACY_SUBJECTS, type Decisions } from './gate.js';
import { LEGACY_SUBJECTS } from './gate.js';
export { caseInsensitiveAt, directoryOf, openAccesses, realResolve, type Access } from './paths.js';

/**
 * gate-fs-node — puts each path a `tool_function` body's `node:fs` names to the permission gate.
 *
 * The import gate asks whether a body may import `node:fs` at all; once it may, the module is granted
 * whole — every path matbot's user can reach, `.env` and `.data` included. This plugin registers an
 * {@link ImportedModuleWrapper} for `node:fs` and `node:fs/promises`, so the module a body receives asks
 * again per path: `tool_function.fs-read`, `fs-write` or `fs-access`, keyed by the function and the
 * path's realpath, through the same `PermissionGate` and the same store of standing answers as the import
 * itself. There is no list of its own — what a body may touch without being asked is a standing answer,
 * given at a prompt or configured under `default_settings:` for the gate.
 *
 * An asynchronous call asks (a prompt when nothing standing decides); a synchronous one cannot — it
 * blocks the very thread a prompt needs — so it consults the answers in force when the module was
 * imported, plus any given since, and throws when they do not allow it.
 *
 * **What it is.** A guardrail against an OVER-REACHING body: what a call opens is what was asked about,
 * whatever the body then changes of its own. It is NOT a sandbox against hostile code: a body can rewrite a
 * built-in the gate reads; a granted PACKAGE gets the raw `node:fs` (it is trusted as itself); and code can reach another IO module
 * (`node:child_process`). Bounding what the PROCESS may touch is the deployment's — the OS user matbot runs
 * as, a container, or node's `--permission` model. See the README and docs/SECURITY.md.
 *
 * Needs a `FunctionRunner` that offers `ImportedModuleWrapper` (the node runner does). Without one, the
 * `mounted.observe` never fires and the plugin does nothing.
 */
export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,

  async setup(services: MatbotMachine) {
    await migrateGateSubjects(services.PermissionGate, services.settings(), LEGACY_SUBJECTS);
    // Registered through the mount table so it follows the runner: replay seeds it against the runner
    // present now, and a remount replaces this plugin's registration rather than adding a second (a
    // reloaded runner keeps the wrappers it had). The handles are withdrawn in teardown(), since a wrapper
    // is not a host-tracked surface.
    for (const spec of ['node:fs', 'node:fs/promises'] as const) {
      services.mounted.observe({ key: 'ImportedModuleWrapper', replay: true }, m => {
        handles.get(spec)?.remove();
        // Loaded in the body's worker, where the module it wraps is: named, not handed over.
        handles.set(spec, m.ImportedModuleWrapper!.wrapModule(spec, { module: WRAPPER, export: 'wrapGranted' }));
      });
    }
  },

  async teardown() {
    for (const h of handles.values()) h.remove();
    handles.clear();
  },
};

const handles = new Map<string, WrapperHandle>();
const WRAPPER = new URL('./worker-wrap.js', import.meta.url).href;
