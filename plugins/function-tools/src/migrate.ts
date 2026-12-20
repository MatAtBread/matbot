import { GATE_SUBJECTS_MIGRATED, migrateGateSubjects, type GateParts, type MatbotMachine, type PluginSettings } from '@matatbread/matbot-plugin-api';
import { EXECUTE_SUBJECT } from './compile.js';
import { parsePackage } from './package.js';

// Before subjects had parts, a function's grants were filed under `<name>@<digest>` of the text compiled, and an
// edit the user permitted to keep them linked the new digest to the first one (`lineage:<name>` in these
// settings), under which every grant stayed. A grant now names the function, and an edit not permitted to keep
// them forgets them. So a grant carries over to the name only where it was filed under the root its CURRENT
// text resolves to — what today's function would have been granted — and any other version's is dropped, to be
// asked about again. A one-off body's (`#execute`) and any function's (`*`) carry over as they are. A session
// function's grants were filed under a digest too, and are dropped: nothing says which session they were for.

const GATES = ['tool_function.import', 'tool_function.connect', 'tool_function.write-secret', 'tool_function.replace-secret', 'tool_function.edit'];

async function versioned(name: string, compiled: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(compiled)));
  return `${name}@${[...digest.subarray(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Each current function's (and package export's) defining text, by tool name. */
export type Definitions = ReadonlyMap<string, string>;

export async function migrateGrants(machine: MatbotMachine, settings: PluginSettings, definitions: () => Promise<Definitions>): Promise<void> {
  const done = await settings.get<unknown>(GATE_SUBJECTS_MIGRATED);
  if (Array.isArray(done) && GATES.every(g => done.includes(g))) return;

  const stored = await settings.entries();
  const roots = new Set<string>();
  for (const [name, compiled] of await definitions()) {
    const links = stored[`lineage:${name}`];
    const v = await versioned(name, compiled);
    const root = links !== null && typeof links === 'object' ? (links as Record<string, unknown>)[v] : undefined;
    roots.add(typeof root === 'string' ? root : v);
  }

  const convert = (part: string) => (legacy: string): GateParts | undefined => {
    const space = legacy.indexOf(' ');
    if (space <= 0) return undefined;
    const fn = legacy.slice(0, space), thing = legacy.slice(space + 1);
    if (fn === '*') return { [part]: thing };
    if (fn === EXECUTE_SUBJECT) return { function: fn, [part]: thing };
    return roots.has(fn) ? { function: fn.slice(0, fn.lastIndexOf('@')), [part]: thing } : undefined;
  };
  await migrateGateSubjects(machine.PermissionGate, settings, {
    'tool_function.import':         convert('module'),
    'tool_function.connect':        convert('origin'),
    'tool_function.write-secret':   convert('key'),
    'tool_function.replace-secret': convert('key'),
    'tool_function.edit':           legacy => ({ name: legacy }),
  });

  // Read by nothing now; gone once every gate they served has been rewritten.
  const after = await settings.get<unknown>(GATE_SUBJECTS_MIGRATED);
  if (Array.isArray(after) && GATES.every(g => after.includes(g))) {
    for (const key of Object.keys(stored)) if (key.startsWith('lineage:')) await settings.delete(key);
  }
}

/** The definitions {@link migrateGrants} resolves roots from: each function's own text, and each package's
 *  whole text for every export, as each was compiled. */
export function definitionsOf(functions: readonly { id: string; definition: string }[], packages: readonly { id: string; definition: string }[]): Definitions {
  const out = new Map<string, string>();
  for (const f of functions) out.set(f.id, f.definition);
  for (const p of packages) {
    try { for (const e of parsePackage(p.id, p.definition).exports) out.set(e.toolName, p.definition); }
    catch { /* a package that no longer parses exports nothing */ }
  }
  return out;
}
