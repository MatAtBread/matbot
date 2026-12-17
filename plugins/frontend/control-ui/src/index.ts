import { PLUGIN_API_VERSION, RegistryChangeKind } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec, Tool, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { checkPanel, checkStructure } from './check.js';
import { OWN_PANELS } from './panels.js';
import { PanelError, type CheckReport, type FrontendControlUI, type Panel, type Registration } from './types.js';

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

function controlUiTool(registry: FrontendControlUI, tools: MatbotMachine['tools']): Tool<ToolResultOf<'control_ui'>> {
  return {
    name: 'control_ui',
    description:
      'The panels a frontend shows beside the conversation, each a JSON description of how to list some ' +
      'tool\'s results and what can be done to a row. list: every registered panel, and which of the tools they ' +
      'call are registered now. check: whether a panel ' +
      'description is valid, its structure and, where the tool types are loaded, each tool call it makes.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'check'] },
        panel:  { type: 'object', description: 'check: the panel description' },
      },
    },
    executor: {
      async *execute(input) {
        const req = input as { action: 'list' } | { action: 'check'; panel: unknown };
        switch (req.action) {
          case 'list': {
            const panels = registry.list();
            const named = new Set(panels.flatMap(p => checkStructure(p).calls.map(c => c.tool)));
            yield { type: 'result', value: { panels, registered: [...named].filter(t => tools.resolve(t) !== null) } };
            return;
          }
          case 'check': yield { type: 'result', value: await registry.check(req.panel) }; return;
          default:      yield { type: 'error', message: `Unknown action ${JSON.stringify((req as { action: unknown }).action)}: use list or check` };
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
    services.tools.register(controlUiTool(registry, services.tools));
  },
};
