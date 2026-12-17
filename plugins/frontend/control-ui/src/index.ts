import { PLUGIN_API_VERSION, RegistryChangeKind } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec, Tool, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { checkPanel, checkStructure } from './check.js';
import { OWN_PANELS } from './panels.js';
import { PanelError, type CheckReport, type FrontendControlUI, type Panel, type Registration, type ViewContext } from './types.js';
import { Resolver } from './view.js';

export * from './types.js';
export * from './syntax.js';
export { checkStructure } from './check.js';

export const PANELS_REGISTRY = 'panels';

class Registry implements FrontendControlUI {
  // Per name, every registration in order: the last is current, and withdrawing it restores the one before.
  private readonly byName = new Map<string, Panel[]>();

  private readonly services: MatbotMachine;
  constructor(services: MatbotMachine) { this.services = services; }

  register(panel: Panel): Registration {
    const { problems } = checkStructure(panel);
    if (problems.length > 0) throw new PanelError(typeof panel?.name === 'string' ? panel.name : '?', problems);
    const held = structuredClone(panel);
    const stack = this.byName.get(held.name) ?? [];
    stack.push(held);
    this.byName.set(held.name, stack);
    this.changed(held.name, 'added');
    let withdrawn = false;
    return {
      withdraw: () => {
        if (withdrawn) return;
        withdrawn = true;
        const s = this.byName.get(held.name);
        if (!s) return;
        const i = s.indexOf(held);
        if (i < 0) return;
        const wasCurrent = i === s.length - 1;
        s.splice(i, 1);
        if (s.length === 0) this.byName.delete(held.name);
        if (wasCurrent) this.changed(held.name, s.length === 0 ? 'removed' : 'added');
      },
    };
  }

  list(): Panel[] {
    return [...this.byName.values()].map(s => s[s.length - 1]!);
  }

  get(name: string): Panel | undefined {
    const s = this.byName.get(name);
    return s?.[s.length - 1];
  }

  check(panel: unknown): Promise<CheckReport> {
    return checkPanel(panel, this.services.ToolTypeIndex, t => this.services.tools.resolve(t) !== null);
  }

  private changed(name: string, operation: 'added' | 'removed'): void {
    this.services.Notifier.notify({ kind: RegistryChangeKind, source: PANELS_REGISTRY, registry: PANELS_REGISTRY, name, operation });
  }
}

type Request =
  | { action: 'list' }
  | { action: 'check'; panel: unknown }
  | { action: 'view'; panel: string; where?: Record<string, string>; group?: string; context?: ViewContext }
  | { action: 'run'; panel: string; verb: string; selected?: string; input?: Record<string, string>; visible?: string[];
      key?: string | null; where?: Record<string, string>; context?: ViewContext };

function controlUiTool(registry: FrontendControlUI, machine: MatbotMachine): Tool<ToolResultOf<'control_ui'>> {
  return {
    name: 'control_ui',
    description:
      'The panels a frontend shows beside the conversation, each a JSON description of how to list some ' +
      'tool\'s results and what can be done to a row. list: every registered panel, which of the tools they ' +
      'call are registered now, and which panels can be shown. check: whether a panel ' +
      'description is valid, its structure and, where the tool types are loaded, each tool call it makes. ' +
      'view: a panel resolved for drawing, its tools called and each row reduced to what is shown. ' +
      'run: run one of a view\'s verbs by its ref, returning a prompt to submit, a URL, conversation or file to open, or a message.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action:   { type: 'string', enum: ['list', 'check', 'view', 'run'] },
        panel:    { description: 'check: the panel description; view, run: the panel\'s name' },
        where:    { type: 'object', description: 'view: only the rows whose paths equal these values; run: the view\'s, for a section\'s verb' },
        group:    { type: 'string', description: 'view: the path to group rows by, one of the view\'s grouping options; "" for none' },
        verb:     { type: 'string', description: 'run: the verb\'s ref, as the view gave it' },
        selected: { type: 'string', description: 'run: the row\'s id, for a row\'s verb' },
        input:    { type: 'object', description: 'run: the answers to the verb\'s inputs' },
        visible:  { type: 'array', items: { type: 'string' }, description: 'run: the ids of the rows shown, for $visible' },
        key:      { type: ['string', 'null'], description: 'run: the section\'s key, for a section\'s verb' },
        context:  { type: 'object', description: 'view, run: { session, profile } as the frontend knows them' },
      },
    },
    executor: {
      async *execute(input, ctx) {
        const req = input as Request;
        const named = (name: string): Panel => {
          const p = registry.get(name);
          if (!p) throw new Error(`No panel ${JSON.stringify(name)}`);
          return p;
        };
        switch (req.action) {
          case 'list': {
            const panels = registry.list();
            const r = new Resolver(machine, ctx, n => registry.get(n));
            const tools = new Set(panels.flatMap(p => checkStructure(p).calls.map(c => c.tool)));
            yield { type: 'result', value: { panels, registered: [...tools].filter(t => r.registered(t)), shown: panels.filter(p => r.shown(p)).map(p => p.name) } };
            return;
          }
          case 'check': yield { type: 'result', value: await registry.check(req.panel) }; return;
          // A failure here is the verb's or the listing's, for the frontend to show: reported, not thrown.
          case 'view': case 'run': {
            const r = new Resolver(machine, ctx, n => registry.get(n), req.context);
            try {
              yield { type: 'result', value: req.action === 'view' ? await r.view(named(req.panel), req.where, req.group) : await r.run(named(req.panel), req.verb, req) };
            } catch (e) {
              yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
            }
            return;
          }
          default: yield { type: 'error', message: `Unknown action ${JSON.stringify((req as { action: unknown }).action)}: use list, check, view or run` };
        }
      },
    },
  };
}

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services) {
    const registry = new Registry(services);
    for (const panel of OWN_PANELS) registry.register(panel);
    await services.register('FrontendControlUI', registry);
    services.tools.register(controlUiTool(registry, services));
  },
};
