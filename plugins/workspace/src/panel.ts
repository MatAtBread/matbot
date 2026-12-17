import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';

// This plugin's panel, for a frontend that draws control-ui's descriptions. Registered when control-ui is
// loaded, so its icon comes and goes with this plugin. A file is opened by its namespace and name, and each
// frontend opens a file its own way.
const openRow     = { name: 'Open conversation', icon: '💬', when: 'sessionId', do: { session: '$row.sessionId' } };
const openSection = { name: 'Open conversation', icon: '💬', when: 'key', do: { session: '$key' } };

export const filesPanel: Panel<TypedCall> = {
  name: 'files', title: 'Files', icon: '📁',
  refresh: ['files'],
  groups: [{ list: { tool: 'workspace_action', params: { action: 'list' } }, rows: '',
    by: ['mimeType', { path: 'sessionId', verbs: [openSection, { name: 'Delete all', icon: '×', do: { each: 'Delete' } }] }, 'createdAt', 'size'],
    item: { id: 'name',
      fields: [
        { path: 'name', as: 'label' },
        { path: 'size', as: 'size', title: 'size' },
        { path: 'createdAt', as: 'date', title: 'date' },
        { path: 'mimeType', as: 'badge', title: 'type' },
        { path: 'sessionId', as: 'session', title: 'made in' },
        { path: 'originalName', as: 'text', when: 'originalName', title: 'uploaded as' },
      ],
      verbs: [
        { name: 'Open', icon: '↗', do: { file: { namespace: 'workspace', name: '$selected' } } },
        openRow,
        { name: 'Delete', icon: '×', do: { tool: 'workspace_action', params: { action: 'delete', name: '$selected' } } },
        { name: 'Describe', icon: '?', do: 'Look at the workspace file $selected and tell me what it is' },
      ] } }],
};

/** Describe the panel to control-ui whenever it is mounted; the returned function withdraws it. */
export function describeFiles(services: MatbotMachine): () => void {
  let reg: Registration | undefined;
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
    reg?.withdraw();
    reg = m.FrontendControlUI?.register(filesPanel);
  });
  return () => { reg?.withdraw(); reg = undefined; };
}
