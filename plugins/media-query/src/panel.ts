import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';

// This plugin's panel, for a frontend that draws control-ui's descriptions. Registered when control-ui is
// loaded, so its icon comes and goes with this plugin. A row is opened by the key the file store has for it,
// as the row reports it, and each frontend opens a file its own way.
const openRow     = { name: 'Open conversation', icon: '💬', when: 'sessionId', do: { session: '$row.sessionId' } };
const openSection = { name: 'Open conversation', icon: '💬', when: 'key', do: { session: '$key' } };

export const mediaPanel: Panel<TypedCall> = {
  name: 'media', title: 'Attachments', icon: '📎',
  refresh: ['files'],
  groups: [{ list: { tool: 'media_action', params: { action: 'query' } }, rows: 'items',
    by: [{ path: 'sessionId', verbs: [openSection, { name: 'Delete all', icon: '×', do: { each: 'Delete' } }] }, 'mimeType', 'createdAt', 'size'],
    item: { id: 'id',
      fields: [
        { path: 'originalName', as: 'label', when: 'originalName' },
        { path: 'id', as: 'label', when: '!originalName' },
        { path: 'size', as: 'size', title: 'size' },
        { path: 'createdAt', as: 'date', title: 'date' },
        { path: 'mimeType', as: 'badge', title: 'type' },
        { path: 'sessionId', as: 'session', title: 'attached in' },
      ],
      verbs: [
        { name: 'Open', icon: '↗', when: 'namespace', do: { file: { namespace: '$row.namespace', name: '$row.name' } } },
        openRow,
        { name: 'Delete', icon: '×', do: { tool: 'media_action', params: { action: 'delete', id: '$selected' } } },
      ] } }],
};

/** Describe the panel to control-ui whenever it is mounted; the returned function withdraws it. */
export function describeMedia(services: MatbotMachine): () => void {
  let reg: Registration | undefined;
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
    reg?.withdraw();
    reg = m.FrontendControlUI?.register(mediaPanel);
  });
  return () => { reg?.withdraw(); reg = undefined; };
}
