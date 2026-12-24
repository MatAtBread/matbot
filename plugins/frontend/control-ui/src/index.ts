import { PLUGIN_API_VERSION, RegistryChangeKind } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec, Tool, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { checkPanel, checkStoreVerbs, checkStructure } from './check.js';
import { OWN_PANELS, PANELS_PANEL } from './panels.js';
import { PanelError } from './types.js';
import type {
  CheckReport, Cond, FrontendControlUI, ListedPanel, Panel, Registration, StoreVerbs, ViewContext,
} from '@matatbread/matbot-control-ui-types';
import { Resolver } from './view.js';
import { condProblem } from './syntax.js';

export * from './types.js';
export * from './syntax.js';
export { checkStoreVerbs, checkStructure } from './check.js';

export const PANELS_REGISTRY = 'panels';
export { PANELS_PANEL };

// The names of the hidden panels, as one list in this plugin's settings: an install hides some by default with
// `hidden: [...]` in default_settings, and showing one stores the list without it, which overrides that.
const HIDDEN_KEY = 'hidden';

// Per name, every registration in order: the last is current, and withdrawing it restores the one before.
class Stacks<T> {
  private readonly byName = new Map<string, T[]>();
  push(name: string, held: T, changed: (operation: 'added' | 'removed') => void): Registration {
    const stack = this.byName.get(name) ?? [];
    stack.push(held);
    this.byName.set(name, stack);
    changed('added');
    let withdrawn = false;
    return {
      withdraw: () => {
        if (withdrawn) return;
        withdrawn = true;
        const s = this.byName.get(name);
        if (!s) return;
        const i = s.indexOf(held);
        if (i < 0) return;
        const wasCurrent = i === s.length - 1;
        s.splice(i, 1);
        if (s.length === 0) this.byName.delete(name);
        if (wasCurrent) changed(s.length === 0 ? 'removed' : 'added');
      },
    };
  }
  current(): T[] { return [...this.byName.values()].map(s => s[s.length - 1]!); }
  get(name: string): T | undefined { const s = this.byName.get(name); return s?.[s.length - 1]; }
}

class Registry implements FrontendControlUI {
  private readonly panels = new Stacks<Panel>();
  private readonly stored = new Stacks<StoreVerbs>();

  private readonly services: MatbotMachine;
  constructor(services: MatbotMachine) { this.services = services; }

  register(panel: Panel): Registration {
    const { problems } = checkStructure(panel);
    if (problems.length > 0) throw new PanelError(typeof panel?.name === 'string' ? panel.name : '?', problems);
    const held = structuredClone(panel);
    return this.panels.push(held.name, held, op => this.changed(held.name, op));
  }

  // Announced as a change to the panels: what a row offers is part of what a frontend draws.
  addStoreVerbs(set: StoreVerbs): Registration {
    const { problems } = checkStoreVerbs(set);
    if (problems.length > 0) throw new PanelError(typeof set?.name === 'string' ? set.name : '?', problems);
    const held = structuredClone(set);
    return this.stored.push(held.name, held, op => this.changed(held.name, op));
  }

  storeVerbs(): StoreVerbs[] { return this.stored.current(); }

  list(): Panel[] {
    const all = this.panels.current();
    return [...all.filter(p => p.name !== PANELS_PANEL), ...all.filter(p => p.name === PANELS_PANEL)];
  }

  get(name: string): Panel | undefined { return this.panels.get(name); }

  check(panel: unknown): Promise<CheckReport> {
    return checkPanel(panel, this.services.ToolTypeIndex, t => this.services.tools.resolve(t) !== null);
  }

  async hidden(): Promise<Set<string>> {
    const names = await this.services.settings().get<unknown>(HIDDEN_KEY);
    return new Set(Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : []);
  }

  async hide(name: string): Promise<void> {
    if (name === PANELS_PANEL) throw new Error(`The ${JSON.stringify(PANELS_PANEL)} panel hides and shows the others, so cannot be hidden`);
    await this.setHidden(name, true);
  }

  show(name: string): Promise<void> { return this.setHidden(name, false); }

  private async setHidden(name: string, hidden: boolean): Promise<void> {
    if (!this.get(name)) throw new Error(`No panel ${JSON.stringify(name)}`);
    const names = await this.hidden();
    if (names.has(name) === hidden) return;
    if (hidden) names.add(name); else names.delete(name);
    await this.services.settings().set(HIDDEN_KEY, [...names]);
    this.changed(name, hidden ? 'removed' : 'added');
  }

  private changed(name: string, operation: 'added' | 'removed'): void {
    this.services.Notifier.notify({ kind: RegistryChangeKind, source: PANELS_REGISTRY, registry: PANELS_REGISTRY, name, operation });
  }
}

type Request =
  | { action: 'list' }
  | { action: 'show' | 'hide'; panel: string }
  | { action: 'check'; panel: unknown }
  | { action: 'view'; panel: string; where?: Cond; group?: string; context?: ViewContext }
  | { action: 'run'; panel: string; verb: string; selected?: string; input?: Record<string, string>; visible?: string[];
      key?: string | null; where?: Cond; context?: ViewContext };

function controlUiTool(registry: FrontendControlUI, machine: MatbotMachine): Tool<ToolResultOf<'control_ui'>> {
  return {
    name: 'control_ui',
    description:
      'The panels a frontend shows beside the conversation, each a JSON description of how to list some ' +
      'tool\'s results and what can be done to a row. list: every registered panel, saying which are hidden, which of ' +
      'the tools the others call are registered now, and which of them can be shown. hide, show: hide a panel, or show ' +
      'it again; a hidden panel is not offered, viewed, run or linked to. check: whether a panel ' +
      'description is valid, its structure and, where the tool types are loaded, each tool call it makes. ' +
      'view: a panel resolved for drawing, its tools called and each row reduced to what is shown. ' +
      'run: run one of a view\'s verbs by its ref, returning a prompt to submit, a URL, conversation or file to open, or a message.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action:   { type: 'string', enum: ['list', 'show', 'hide', 'check', 'view', 'run'] },
        panel:    { description: 'check: the panel description; view, run, show, hide: the panel\'s name' },
        where:    { type: 'object', description: 'view: only the rows this condition holds of, in the store query grammar (a Filter); run: the view\'s, for a section\'s verb' },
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
        // Read afresh each call: a hidden panel is not there for anything but `list`, and its tools are not called.
        const hidden = req.action === 'check' ? new Set<string>() : await registry.hidden();
        const visible = (name: string): Panel | undefined => hidden.has(name) ? undefined : registry.get(name);
        const named = (name: string): Panel => {
          const p = visible(name);
          if (!p) throw new Error(`No panel ${JSON.stringify(name)}`);
          return p;
        };
        switch (req.action) {
          case 'list': {
            const all = registry.list();
            const panels = all.filter(p => !hidden.has(p.name));
            const r = new Resolver(machine, ctx, visible);
            const tools = new Set([...panels.flatMap(p => checkStructure(p).calls), ...registry.storeVerbs().flatMap(v => checkStoreVerbs(v).calls)].map(c => c.tool));
            const listed: ListedPanel[] = all.map(p => p.name === PANELS_PANEL ? p : { ...p, hidden: hidden.has(p.name) });
            yield { type: 'result', value: { panels: listed, registered: [...tools].filter(t => r.registered(t)), shown: panels.filter(p => r.shown(p)).map(p => p.name) } };
            return;
          }
          case 'show': case 'hide':
            try {
              await registry[req.action](req.panel);
              yield { type: 'result', value: { panel: req.panel, hidden: req.action === 'hide' } };
            } catch (e) {
              yield { type: 'error', message: e instanceof Error ? e.message : String(e), failure: 'invalid' };
            }
            return;
          case 'check': yield { type: 'result', value: await registry.check(req.panel) }; return;
          // A failure here is the verb's or the listing's, for the frontend to show: reported, not thrown.
          case 'view': case 'run': {
            const bad = req.where !== undefined ? condProblem(req.where, 'where', true) : undefined;
            if (bad) { yield { type: 'error', message: `${bad.at}: ${bad.message}`, failure: 'invalid' }; return; }
            const r = new Resolver(machine, ctx, visible, req.context, registry.storeVerbs());
            try {
              yield { type: 'result', value: req.action === 'view' ? await r.view(named(req.panel), req.where, req.group) : await r.run(named(req.panel), req.verb, req) };
            } catch (e) {
              yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
            }
            return;
          }
          default: yield { type: 'error', message: `Unknown action ${JSON.stringify((req as { action: unknown }).action)}: use list, show, hide, check, view or run` };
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
