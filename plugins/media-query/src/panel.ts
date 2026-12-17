import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';

// This plugin's panel, for a frontend that draws control-ui's descriptions. Registered when control-ui is
// loaded, so its icon comes and goes with this plugin. `url_for_resource` is a frontend's tool, which this
// plugin must not depend on, so that call alone is untyped; it finds a media id in any namespace, so an
// attachment gets its /files/session-media/ path like a workspace file. Without it, Open is not offered.
const openRow     = { name: 'Open conversation', icon: '💬', when: 'sessionId', do: { session: '$row.sessionId' } };
const openSection = { name: 'Open conversation', icon: '💬', when: 'key', do: { session: '$key' } };

export const mediaPanel: Panel<TypedCall<'url_for_resource'>> = {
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
        { name: 'Open', icon: '↗', do: { tool: 'url_for_resource', params: { name: '$selected' } }, url: 'url' },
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
