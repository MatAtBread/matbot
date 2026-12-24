import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import type { MatbotMachine, MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';
// Brings `session_action`'s contract into scope, so the panel's calls are typed against it. Type-only and a
// devDependency: nothing of sessions loads, and without it loaded the panel's group is simply not shown.
import type {} from '@matatbread/matbot-sessions';

// A panel over another plugin's tool. Registering under a name already registered (`providers`, say)
// would override that panel instead, until this one is withdrawn.
export const sessionsPanel: Panel<TypedCall> = {
  name: 'sessions', title: 'Conversations', icon: '💬',
  refresh: ['sessions'],
  groups: [{
    list: { tool: 'session_action', params: { action: 'list' } },
    rows: '',
    item: {
      id: 'id', store: { namespace: 'sessions' },
      fields: [
        { path: 'title',     as: 'label' },
        { path: 'preview',   as: 'text' },
        { path: 'updatedAt', as: 'date', title: 'updated' },
      ],
      verbs: [
        { name: 'Open',   icon: '↗', do: { session: '$selected' } },
        { name: 'Rename', icon: '✎', input: { title: { prompt: 'New title' } },
          do: { tool: 'session_action', params: { action: 'rename', sessionId: '$selected', title: '$input.title' } } },
        { name: 'Hide',   icon: '×', do: { tool: 'session_action', params: { action: 'hide', sessionId: '$selected' } } },
      ],
    },
  }],
};

// control-ui may be mounted after this plugin, or swapped: describe the panel whenever it is.
function describe(services: MatbotMachine): () => void {
  let reg: Registration | undefined;
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
    reg?.withdraw();
    reg = m.FrontendControlUI?.register(sessionsPanel);
  });
  return () => { reg?.withdraw(); reg = undefined; };
}

let withdraw: (() => void) | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  manifest: { description: "Example: a control-ui panel over another plugin's tool (sessions' session_action)." },
  async setup(services) { withdraw = describe(services); },
  async teardown() { withdraw?.(); withdraw = undefined; },
};
