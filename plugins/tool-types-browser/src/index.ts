import { PLUGIN_API_VERSION, contractArms, splitContract } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec, ToolCheckReport, ToolTypeIndex } from '@matatbread/matbot-plugin-api';

// The browser's ToolTypeIndex. The node one (@matatbread/matbot-tool-types) runs the TypeScript compiler
// over each tool's source to recover its `ToolContracts` augmentation; the page has neither the compiler
// nor the source, so a tool's contract comes, in precedence order, from:
//   • its `toolContract` string — a tool built at run time (a function-tools function, a tool-store store);
//   • the contracts the host stamped on the plugins (`MatbotPlugin.toolContracts`): baked by a bundle's
//     build, which has the compiler, or read by host-web from a fetched plugin's source as it strips it;
//   • otherwise (an MCP proxy) nothing: `dts()` still writes its params from its `inputSchema` (schemaToTs)
//     so a composer sees real fields, but `wireContracts()` leaves it out rather than state an `unknown`
//     result, as node does.
// `check()` checks nothing: there is no compiler to grade a snippet against, so function-tools degrades to
// guess-and-run.

// Best-effort JSON-Schema → TypeScript type text. Deliberately shallow and total (never throws; anything
// unrecognised degrades to `unknown`) and purely structural (no named refs) so the dts stays self-contained.
function schemaToTs(schema: unknown, depth = 0): string {
  if (depth > 6 || schema === null || typeof schema !== 'object') return 'unknown';
  const s = schema as Record<string, unknown>;
  const lit = (v: unknown): string =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null ? JSON.stringify(v) : 'unknown';

  const union = s['anyOf'] ?? s['oneOf'];
  if (Array.isArray(union)) {
    const parts = [...new Set(union.map(u => schemaToTs(u, depth + 1)))];
    return parts.length ? parts.join(' | ') : 'unknown';
  }
  if (Array.isArray(s['enum'])) {
    const parts = [...new Set(s['enum'].map(lit))];
    return parts.length ? parts.join(' | ') : 'unknown';
  }
  const type = s['type'];
  if (Array.isArray(type)) return [...new Set(type.map(t => schemaToTs({ ...s, type: t }, depth)))].join(' | ') || 'unknown';
  switch (type) {
    case 'string':  return 'string';
    case 'integer':
    case 'number':  return 'number';
    case 'boolean': return 'boolean';
    case 'null':    return 'null';
    case 'array': {
      const items = Array.isArray(s['items']) ? 'unknown' : schemaToTs(s['items'], depth + 1);
      return /[ |&]/.test(items) ? `Array<${items}>` : `${items}[]`;
    }
  }
  const props = s['properties'] && typeof s['properties'] === 'object' ? s['properties'] as Record<string, unknown> : undefined;
  if (props && Object.keys(props).length > 0) {
    const required = new Set(Array.isArray(s['required']) ? s['required'] as unknown[] : []);
    const members = Object.entries(props).map(([k, v]) => {
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return `${key}${required.has(k) ? '' : '?'}: ${schemaToTs(v, depth + 1)}`;
    });
    return `{ ${members.join('; ')} }`;
  }
  if (type === 'object') {
    const ap = s['additionalProperties'];
    return ap !== null && typeof ap === 'object' ? `Record<string, ${schemaToTs(ap, depth + 1)}>` : 'Record<string, unknown>';
  }
  return 'unknown';
}

class BrowserToolTypeIndex implements ToolTypeIndex {
  private readonly machine: MatbotMachine;
  constructor(machine: MatbotMachine) { this.machine = machine; }

  // Read afresh each time: a plugin loaded or unloaded since changes what there is.
  private stamped(): Record<string, { params: string; result: string }> {
    return Object.assign({}, ...this.machine.plugins().map(p => p.toolContracts ?? {}));
  }

  async dts(): Promise<string> {
    const stamped = this.stamped();
    const { preamble, arms: armOf } = contractArms(this.machine.tools.list().map(t => {
      const emb = stamped[t.name];
      const contract = t.toolContract
        ?? (emb ? `ToolContract<${emb.result}, ${emb.params}>` : `ToolContract<unknown, ${schemaToTs(t.inputSchema)}>`);
      return { name: t.name, contract, types: t.toolContractTypes };
    }));
    const arms = [...armOf].map(([name, arm]) => `    ${JSON.stringify(name)}: ${arm};`);
    // `ToolContract` and the overloaded `tool` proxy resolve against plugin-api (textually — this dts is
    // shown to the model, not compiled here). A `toolContract` may name a plugin-api type (e.g. StoreQuery)
    // left bare; harmless in the shown text, which is enough for a composer to write `await tool.x(params)`.
    return `import type { ToolContract } from '@matatbread/matbot-plugin-api';\n${preamble}`
      + `declare module '@matatbread/matbot-plugin-api' {\n  interface ToolContracts {\n${arms.join('\n')}\n  }\n}\n`
      + `declare const tool: import('@matatbread/matbot-plugin-api').ToolProxy;\n`
      + `declare const toolInContext: import('@matatbread/matbot-plugin-api').ToolBox;\n`
      + `declare const context: import('@matatbread/matbot-plugin-api').ComposedCallContext;\n`
      + this.importNote();
  }

  /**
   * What a body can rely on about imports here, composed from what the registered {@link FunctionRunner}
   * states — the identifiers it does not bind. Derived rather than written as prose about "the browser",
   * so an install that registers a runner gets a note matching it. With no runner nothing is withheld and
   * no import is gated, and the note says only the one concrete thing a body here needs told: there are
   * no node builtins.
   */
  private importNote(): string {
    const withheld = this.machine.FunctionRunner?.withheldGlobals ?? [];
    return `// A body may import a URL or a package the page can load. There are no node builtins here:\n`
      + `//   'node:fs' and the rest do not exist.\n`
      + (withheld.length > 0 ? `// Not in scope: ${withheld.join(', ')}.\n` : '')
      + `// Imports are not type-checked here, so an import's shape is whatever it turns out to be.\n`;
  }

  // No TypeScript program here, so nothing can be checked. `checked: false` is what says so: reporting
  // `ok: true` alone would be a checker that passes everything while claiming success, and a caller
  // recording "this was verified" off the back of it would be recording something false.
  async check(): Promise<ToolCheckReport> { return { ok: true, checked: false, total: 0, diagnostics: [] }; }

  // Answered for the contract's sake, and never compared against anything: `check` reaches no verdict
  // here, so nothing stores a fingerprint to compare. It still names what it would be about — a
  // `FunctionRunner`, where this index would read one if a browser install ever registered one.
  async environment(): Promise<string> { return this.machine.FunctionRunner === undefined ? 'no-runner' : 'runner'; }

  async wireContracts(): Promise<Record<string, { params: string; result: string }>> {
    const stamped = this.stamped();
    const out: Record<string, { params: string; result: string }> = {};
    for (const t of this.machine.tools.list()) {
      if (t.toolContract !== undefined) out[t.name] = splitContract(t.toolContract);   // runtime source-less tool
      else if (stamped[t.name] !== undefined) out[t.name] = stamped[t.name]!;
    }
    return out;
  }
}

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(machine) {
    await machine.register('ToolTypeIndex', new BrowserToolTypeIndex(machine));
  },
};
