import { CALLER_PART, callerName, type MatbotMachine, type ToolContext } from '@matatbread/matbot-plugin-api';
import { TOOL_NAME } from './compile.js';

// What a function was granted, across its redefinitions. A grant names the function by NAME, so a model that
// redefines a function — the one door it controls — would otherwise inherit what the reviewed text was
// allowed. So a redefinition FORGETS the function's grants (`PermissionGate.forget`), unless the user permits
// that edit to keep them: `tool_function.edit`, asked when the text being replaced could reach past itself,
// and rememberable for this SESSION only — the work in hand, which is what "I am developing this function"
// means; a new session asks again. A grant kept that way still holds when the finished function runs in a
// background job, outside any session.
//
// Only allows are forgotten. A standing denial for a function was a refusal the user chose, and outlives its
// edits; forgetting one is always theirs to agree to. Removing a function forgets its allows as well, so what
// is defined under that name next starts with nothing.
//
// Its grants are of two kinds, and both are forgotten: its own acts (`tool_function.*`, naming it as
// `function`), and what the tools it calls were allowed to do for it alone (any gate, naming it as `caller`).

/** Something a body can use to reach past itself, and so something a grant may have been given for — a tool
 *  call among them, whose gate may have been answered for this function alone. */
const CAPABILITY = /\bimport\s*\(|\bfetch\b|\bWebSocket\b|\bwriteSecret\b|\btool(?:InContext)?\b/;

/**
 * The name a SESSION function's grants are filed under: its own name, qualified by the session it is defined
 * in. Two conversations may each define a function of one name, and neither may inherit what the other's
 * was granted. `#` starts no function name, so no global function can be filed here.
 */
export const sessionGrants = (name: string, session: string): string => callerName({ tool: name, session });

/** One edited unit's before and after, by the name its grants are filed under. */
export interface Edit { tool: string; before: string | undefined; after: string }

export class Grants {
  private readonly machine: MatbotMachine;

  constructor(machine: MatbotMachine) {
    this.machine = machine;
  }

  /**
   * Ask whether a redefinition keeps the grants, and forget them if it may not. `what` names the unit asked
   * about (a function, or a package for all its exports). Returns `kept`, `reset` when it was asked and not
   * permitted, or `undefined` when there was nothing to ask: no edit, or a replaced text that reached for
   * nothing — whose grants, if any, were given for its name in advance, and are forgotten unasked.
   */
  async carry(ctx: ToolContext, what: { kind: 'function' | 'package'; name: string }, edits: readonly Edit[]): Promise<'kept' | 'reset' | undefined> {
    const changed = edits.filter(e => e.before !== undefined && e.before !== e.after);
    if (changed.length === 0) return undefined;
    const reached = changed.some(e => CAPABILITY.test(e.before!));
    if (reached) {
      const who = what.kind === 'function' ? `function "${what.name}"` : `package "${what.name}"`;
      const permit = await ctx.gate({
        gate: 'tool_function.edit', subject: { name: what.name }, fallback: false,
        label: `Keep the permissions given to ${who} — its module imports, network connections, and what the tools it calls may do for it — for this new version? ` +
               'If not, each is asked about again the first time the new version uses it.',
        standing: [{ subject: { name: what.name }, label: `keeping them across edits to ${who}` }],
        lifetimes: ['session'],
      });
      if (permit.allowed) return 'kept';
    }
    await this.forget(changed.map(e => e.tool));
    return reached ? 'reset' : undefined;
  }

  /** Forget the allows given to each of `tools` — a function removed, or redefined without keeping them. A
   *  machine with no policy, or one that cannot forget, holds no answers for it to take back. */
  async forget(tools: readonly string[]): Promise<void> {
    const gate = this.machine.PermissionGate as MatbotMachine['PermissionGate'] | undefined;
    for (const fn of tools) {
      await gate?.forget?.({ function: fn }, TOOL_NAME);
      await gate?.forget?.({ [CALLER_PART]: fn });
    }
  }
}

/** What a define's result says about the grants, when there was anything to say. */
export function carriedNote(outcome: 'kept' | 'reset' | undefined): string {
  if (outcome === 'kept')  return ' Its permissions were kept.';
  if (outcome === 'reset') return ' Its permissions were not kept: each import or connection it makes will be asked about again.';
  return '';
}
