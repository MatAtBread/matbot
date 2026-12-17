import type { Panel, TypedCall } from './types.js';

// The panels this plugin describes itself, until the plugins they show describe their own. Only `plugin`'s
// contract is in plugin-api, so only that panel is typed by the compiler: the others name tools whose
// augmentations live in core and in optional plugins this one must not depend on, and are checked by `check`.

const plugins: Panel<TypedCall> = {
  name: 'plugins', title: 'Plugins', icon: '🔌',
  refresh: ['plugins', 'tools'],
  groups: [
    { label: 'Loaded', list: { tool: 'plugin', params: { action: 'list' } }, rows: 'loaded',
      item: { id: 'name',
        fields: [
          { path: 'name', as: 'label' },
          { path: 'version', as: 'id' },
          { path: 'types', as: 'badge' },
          { path: 'displaced', as: ['badge', 'strike'], title: 'another plugin now provides' },
          { path: 'description', as: 'text' },
        ],
        verbs: [
          { name: 'Reload', icon: '↻', do: 'Reload the plugin $selected' },
          { name: 'Remove', icon: '×', do: 'Remove the plugin $selected' },
        ],
        children: { rows: 'tools', item: { id: 'name',
          fields: [{ path: 'name', as: 'id' }, { path: 'description', as: 'text' }],
          links: [{ panel: 'triggers', text: 'Triggers', where: { 'invoke.tool': '$selected' } }] } } } },
    { label: 'Failed', list: { tool: 'plugin', params: { action: 'list' } }, rows: 'failed',
      item: { id: 'specifier',
        fields: [
          { path: 'name', as: ['label', 'error'] },
          { path: 'specifier', as: 'id' },
          { path: 'error', as: ['text', 'error'] },
        ],
        verbs: [
          { name: 'Retry', icon: '↻', do: 'Reload the plugin $selected' },
          { name: 'Remove', icon: '×', do: 'Remove the plugin $selected' },
        ] } },
    { label: 'Available', list: { tool: 'plugin', params: { action: 'discover_local' } }, rows: '',
      item: { id: 'specifier',
        fields: [
          { path: 'name', as: 'label', when: 'matbotRuntime=$runtime' },
          { path: 'name', as: ['label', 'strike'], when: '!matbotRuntime=$runtime', title: 'cannot run here' },
          { path: 'version', as: 'badge' },
          { path: 'configuredVia', as: 'badge', when: 'configuredVia', title: 'configured' },
          { path: 'matbotRuntime', as: 'badge', when: '!matbotRuntime=$runtime' },
          { path: 'description', as: 'text' },
        ],
        verbs: [{ name: 'Add', icon: '+', when: '!configuredVia', do: 'Add the plugin $selected' }] } },
  ],
  verbs: [{ name: 'Install', icon: '+', input: { spec: { prompt: 'Package name, path or URL' } },
            do: 'Install the plugin $input.spec' }],
};

// Grouped by adapter, the one long field. An alias's row is its target's, under its own name: it shows the
// target's model and names the target; a profile names its aliases. Untyped: `single_turn`'s contract is core's.
const providers: Panel = {
  name: 'providers', title: 'Providers', icon: '🤖',
  groups: [{ list: { tool: 'provider', params: { action: 'list' } }, rows: 'providers', by: ['module'],
    item: { id: 'name',
      fields: [
        { path: 'name', as: 'label' },
        { path: 'model', as: 'id' },
        { path: 'aliases', as: 'badge', title: 'alias' },
        { path: 'alias', as: 'badge', when: 'module', title: 'alias of' },
        { path: 'alias', as: ['badge', 'error'], when: '!module', title: 'alias of a missing profile' },
        { path: 'hasCredentials', as: 'badge', when: '!hasCredentials', title: 'no key' },
        { path: 'endpoint', as: 'text', title: 'endpoint' },
        { path: 'parameters', as: 'code', title: 'parameters' },
      ],
      verbs: [
        { name: 'Test', icon: '✓', do: { tool: 'single_turn', params: { prompt: "Respond 'OK' if you are working", provider: '$selected' } }, result: 'text' },
        { name: 'Alias', icon: '⌜', input: { name: { prompt: 'Alias name' } }, do: 'Make $input.name an alias of the provider $selected' },
        { name: 'Remove', icon: '×', do: 'Remove the provider $selected' },
      ] } }],
  verbs: [{ name: 'Add a provider', icon: '+', do: 'Help me add a provider profile' }],
};

const gates: Panel = {
  name: 'gates', title: 'Permissions', icon: '🛡️',
  groups: [{ list: { tool: 'gate_action', params: { action: 'list' } }, rows: 'entries', by: ['gate', 'effect'],
    item: { id: 'id',
      fields: [
        { path: 'subject', as: 'label' },
        { path: 'gate', as: 'id' },
        { path: 'effect', as: 'badge' },
        { path: 'session', as: 'badge', when: 'session', title: 'this session' },
        { path: 'inMemory', as: 'badge', when: 'inMemory', title: 'until restart' },
      ],
      verbs: [{ name: 'Clear', icon: '×', do: { tool: 'gate_action', params: { action: 'clear', ids: ['$selected'] } }, result: 'message' }] } }],
  verbs: [
    { name: 'Clear shown', icon: '×', do: { tool: 'gate_action', params: { action: 'clear', ids: '$visible' } }, result: 'message' },
    { name: 'Session answers', icon: '⚙',
      input: { store: { prompt: 'Keep "for this session" answers in', choices: ['memory', 'settings'] } },
      do: { tool: 'gate_action', params: { action: 'session-store', store: '$input.store' } }, result: 'message' },
  ],
};

const triggers: Panel = {
  name: 'triggers', title: 'Triggers', icon: '⚡',
  absent: 'Install the triggers plugin, @matatbread/matbot-triggers',
  refresh: ['triggers'],
  groups: [{ list: { tool: 'trigger_action', params: { action: 'list' } }, rows: 'triggers',
    item: { id: 'id',
      fields: [
        { path: 'invoke.tool', as: 'label' },
        { path: 'enabled', as: 'badge', when: '!enabled', title: 'disabled' },
        { path: 'id', as: 'id' },
        { path: 'conditions', as: 'code' },
        { path: 'invoke.params', as: 'code' },
        { path: 'updatedAt', as: 'date' },
      ],
      verbs: [
        { name: 'Disable', icon: '⏸', when: 'enabled',  do: { tool: 'trigger_action', params: { action: 'disable', id: '$selected' } } },
        { name: 'Enable',  icon: '▶', when: '!enabled', do: { tool: 'trigger_action', params: { action: 'enable',  id: '$selected' } } },
        { name: 'Remove',  icon: '×', do: { tool: 'trigger_action', params: { action: 'remove', id: '$selected' } } },
        { name: 'Change',  icon: '✎', input: { how: { prompt: 'What should change?' } },
          do: 'Change the trigger $selected (it calls $row.invoke.tool): $input.how' },
      ],
      links: [{ panel: 'plugins', text: 'Tool', id: '$row.invoke.tool' }] } }],
  verbs: [{ name: 'Add', icon: '+', input: { what: { prompt: 'When should what happen?' } },
            do: 'Add a trigger: $input.what' }],
};

const files: Panel = {
  name: 'files', title: 'Files', icon: '📁',
  absent: 'Install the workspace plugin, @matatbread/matbot-tool-workspace',
  refresh: ['files'],
  groups: [{ list: { tool: 'workspace_action', params: { action: 'list' } }, rows: '', by: ['mimeType', 'sessionId', 'createdAt', 'size'],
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
        { name: 'Open', icon: '↗', do: { tool: 'url_for_resource', params: { name: '$selected' } }, url: 'url' },
        { name: 'Delete', icon: '×', do: { tool: 'workspace_action', params: { action: 'delete', name: '$selected' } } },
        { name: 'Describe', icon: '?', do: 'Look at the workspace file $selected and tell me what it is' },
      ] } }],
};

const media: Panel = {
  name: 'media', title: 'Attachments', icon: '📎',
  absent: 'Install the media plugin, @matatbread/matbot-media-query',
  refresh: ['files'],
  groups: [{ list: { tool: 'media_action', params: { action: 'query' } }, rows: 'items', by: ['sessionId', 'mimeType', 'createdAt', 'size'],
    item: { id: 'id',
      fields: [
        { path: 'originalName', as: 'label', when: 'originalName' },
        { path: 'id', as: 'label', when: '!originalName' },
        { path: 'size', as: 'size', title: 'size' },
        { path: 'createdAt', as: 'date', title: 'date' },
        { path: 'mimeType', as: 'badge', title: 'type' },
        { path: 'sessionId', as: 'session', title: 'attached in' },
      ],
      // url_for_resource finds a name in any namespace, so a media id gets its /files/session-media/ path.
      verbs: [
        { name: 'Open', icon: '↗', do: { tool: 'url_for_resource', params: { name: '$selected' } }, url: 'url' },
        { name: 'Delete', icon: '×', do: { tool: 'media_action', params: { action: 'delete', id: '$selected' } } },
      ] } }],
};

export const OWN_PANELS: Panel[] = [plugins, providers, gates, triggers, files, media];
