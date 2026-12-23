import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';

// This plugin's panel, for a frontend that draws control-ui's descriptions. Registered when control-ui is
// loaded, so its icon comes and goes with this plugin.
export const triggersPanel: Panel<TypedCall> = {
  name: 'triggers', title: 'Triggers', icon: '⚡',
  refresh: ['triggers'],
  groups: [{ list: { tool: 'trigger_action', params: { action: 'list' } }, rows: 'triggers',
    item: { id: 'id', store: { namespace: 'triggers' },
      fields: [
        { path: 'invoke.tool', as: 'label' },
        { path: 'enabled', as: 'badge', when: { op: 'not', clause: { op: 'eq', field: 'enabled', value: true } }, title: 'disabled' },
        { path: 'id', as: 'id' },
        { path: 'conditions', as: 'code' },
        { path: 'invoke.params', as: 'code' },
        { path: 'updatedAt', as: 'date' },
      ],
      verbs: [
        { name: 'Disable', icon: '⏸', when: { op: 'eq', field: 'enabled', value: true },  do: { tool: 'trigger_action', params: { action: 'disable', id: '$selected' } } },
        { name: 'Enable',  icon: '▶', when: { op: 'not', clause: { op: 'eq', field: 'enabled', value: true } }, do: { tool: 'trigger_action', params: { action: 'enable',  id: '$selected' } } },
        { name: 'Remove',  icon: '×', do: { tool: 'trigger_action', params: { action: 'remove', id: '$selected' } } },
        { name: 'Change',  icon: '✎', input: { how: { prompt: 'What should change?' } },
          do: 'Change the trigger $selected (it calls $row.invoke.tool): $input.how' },
      ],
      links: [{ panel: 'plugins', text: 'Tool', id: '$row.invoke.tool' }] } }],
  verbs: [{ name: 'Add', icon: '+', input: { what: { prompt: 'When should what happen?' } },
            do: 'Add a trigger: $input.what' }],
};

/** Describe the panel to control-ui whenever it is mounted; the returned function withdraws it. */
export function describeTriggers(services: MatbotMachine): () => void {
  let reg: Registration | undefined;
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
    reg?.withdraw();
    reg = m.FrontendControlUI?.register(triggersPanel);
  });
  return () => { reg?.withdraw(); reg = undefined; };
}
