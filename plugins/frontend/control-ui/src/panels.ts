import type { Panel, SectionVerb, TypedCall } from '@matatbread/matbot-control-ui-types';

// The panels of what every machine has: plugins, providers, the permission gate, and the panels themselves. A plugin's own panel is
// that plugin's (triggers, workspace and media-query describe theirs). `plugin` and `provider` are in
// plugin-api, so are typed; `single_turn` and `gate_action` are core's, which this plugin does not depend on,
// so those calls are named untyped and left to `check`.

const plugins: Panel<TypedCall> = {
  name: 'plugins', title: 'Plugins', icon: '🔌',
  refresh: ['plugins', 'tools', 'plugin-registry'],
  groups: [
    { label: 'Loaded', list: { tool: 'plugin', params: { action: 'list' } }, rows: 'loaded',
      item: { id: 'name',
        fields: [
          { path: 'name', as: 'label' },
          { path: 'version', as: 'badge' },
          { path: 'types', as: 'badge' },
          { path: 'displaced', as: ['badge', 'strike'], title: 'another plugin now provides' },
          { path: 'description', as: 'text' },
        ],
        verbs: [
          { name: 'Reload', icon: '↻', ephemeral: true, do: 'Reload the plugin $selected and say in one sentence what happened.' },
          { name: 'Remove', icon: '×', ephemeral: true, do: 'Remove the plugin $selected and say in one sentence what happened.' },
        ],
        children: { rows: 'tools', item: { id: 'name',
          fields: [{ path: 'name', as: 'id' }, { path: 'description', as: 'text' }] } } } },
    { label: 'Failed', list: { tool: 'plugin', params: { action: 'list' } }, rows: 'failed',
      item: { id: 'specifier',
        fields: [
          { path: 'name', as: ['label', 'error'] },
          { path: 'specifier', as: 'id' },
          { path: 'error', as: ['text', 'error'] },
        ],
        verbs: [
          { name: 'Retry', icon: '↻', ephemeral: true, do: 'Reload the plugin $selected and say in one sentence what happened.' },
          { name: 'Remove', icon: '×', ephemeral: true, do: 'Remove the plugin $selected and say in one sentence what happened.' },
        ] } },
    // A configured plugin is listed under Loaded or Failed already.
    { label: 'Available', list: { tool: 'plugin', params: { action: 'discover_local' } }, rows: '', when: { op: 'exists', field: 'configuredVia', value: false },
      item: { id: 'specifier',
        fields: [
          { path: 'name', as: 'label', when: { op: 'arrayContains', field: 'matbotRuntime', value: '$runtime' } },
          { path: 'name', as: ['label', 'strike'], when: { op: 'not', clause: { op: 'arrayContains', field: 'matbotRuntime', value: '$runtime' } }, title: 'cannot run here' },
          { path: 'version', as: 'badge' },
          { path: 'matbotRuntime', as: 'badge', when: { op: 'not', clause: { op: 'arrayContains', field: 'matbotRuntime', value: '$runtime' } } },
          { path: 'description', as: 'text' },
        ],
        verbs: [{ name: 'Add', icon: '+', when: { op: 'arrayContains', field: 'matbotRuntime', value: '$runtime' }, ephemeral: true,
          do: 'Add the plugin $selected and say in one sentence what happened.' }] } },
    // The tool leaves out what the groups above list, so a plugin is in the first that has it, as `add` finds it.
    // Searching takes seconds: the panel does not wait, and is redrawn when `plugin-registry` changes.
    { label: 'In the registry', list: { tool: 'plugin', params: { action: 'discover_remote', wait: false } }, rows: 'plugins',
      item: { id: 'name',
        fields: [
          { path: 'name', as: 'label' },
          { path: 'version', as: 'badge' },
          { path: 'publisher', as: 'badge', title: 'published by' },
          { path: 'description', as: 'text' },
        ],
        verbs: [{ name: 'Add', icon: '+', ephemeral: true, do: 'Add the plugin $selected and say in one sentence what happened.' }] } },
  ],
  verbs: [{ name: 'Install', icon: '+', input: { spec: { prompt: 'Package name, path or URL' } },
            ephemeral: true, do: 'Install the plugin $input.spec and say in one sentence what happened.' }],
};

// Grouped by adapter, the one long field, or by endpoint. An alias's row is its target's, under its own name: it shows the
// target's model and names the target; a profile names its aliases.
const providers: Panel<TypedCall<'single_turn'>> = {
  name: 'providers', title: 'Providers', icon: '🤖',
  groups: [{ list: { tool: 'provider', params: { action: 'list' } }, rows: 'providers', by: ['module', 'endpoint'],
    item: { id: 'name',
      fields: [
        { path: 'name', as: 'label' },
        { path: 'model', as: 'id' },
        { path: 'aliases', as: 'badge', title: 'alias' },
        { path: 'alias', as: 'badge', when: { op: 'exists', field: 'module', value: true }, title: 'alias of' },
        { path: 'alias', as: ['badge', 'error'], when: { op: 'exists', field: 'module', value: false }, title: 'alias of a missing profile' },
        { path: 'hasCredentials', as: 'badge', when: { op: 'not', clause: { op: 'eq', field: 'hasCredentials', value: true } }, title: 'no key' },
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

// gate_action clears a set of ids at once, so a section clears its rows in one call.
const clearSection: SectionVerb<TypedCall<'gate_action'>>[] = [{ name: 'Clear all', icon: '×', do: { tool: 'gate_action', params: { action: 'clear', ids: '$rows' } }, result: 'message' }];

const gates: Panel<TypedCall<'gate_action'>> = {
  name: 'gates', title: 'Permissions', icon: '🛡️',
  groups: [{ list: { tool: 'gate_action', params: { action: 'list' } }, rows: 'entries',
    // Then by each part any answer's subject names (function, origin, path, caller…): the parts are each gate's own.
    by: [{ path: 'gate', verbs: clearSection }, { path: 'effect', verbs: clearSection }, { keys: 'subject', verbs: clearSection }],
    item: { id: 'id',
      fields: [
        { path: 'label', as: 'label' },
        { path: 'gate', as: 'id' },
        { path: 'effect', as: ['badge', 'color: green'], when: { op: 'eq', field: 'effect', value: 'allow' } },
        { path: 'effect', as: ['badge', 'color: red'], when: { op: 'eq', field: 'effect', value: 'deny' } },
        { path: 'session', as: 'badge', when: { op: 'exists', field: 'session', value: true }, title: 'this session' },
        { path: 'inMemory', as: 'badge', when: { op: 'eq', field: 'inMemory', value: true }, title: 'until restart' },
      ],
      verbs: [
        { name: 'Clear', icon: '×', when: { op: 'eq', field: 'effect', value: 'allow' },
          do: { tool: 'gate_action', params: { action: 'clear', ids: ['$selected'] } }, result: 'message' },
        // Forgetting a denial asks a person (`gate_action.forget-denial`), which a tool call from here cannot:
        // so the model makes the call, in a turn of its own, and its question is put to whoever clicked.
        { name: 'Clear', icon: '×', when: { op: 'eq', field: 'effect', value: 'deny' }, ephemeral: true,
          do: 'Call gate_action with { "action": "clear", "ids": [$selected] } and say in one sentence what it reported.' },
      ] } }],
  verbs: [
    { name: 'Clear shown', icon: '×', do: { tool: 'gate_action', params: { action: 'clear', ids: '$visible' } }, result: 'message' },
    { name: 'Session answers', icon: '⚙',
      input: { store: { prompt: 'Keep "for this session" answers in', choices: ['memory', 'settings'] } },
      do: { tool: 'gate_action', params: { action: 'session-store', store: '$input.store' } }, result: 'message' },
  ],
};

// The panel that hides and shows the others, so it cannot be hidden itself: its row is the one without
// `hidden`, on which neither verb's condition holds. The registry lists it last.
export const PANELS_PANEL = 'panels';

const panels: Panel<TypedCall> = {
  name: PANELS_PANEL, title: 'Panels', icon: '⚙️',
  refresh: ['panels'],
  groups: [{ list: { tool: 'control_ui', params: { action: 'list' } }, rows: 'panels',
    item: { id: 'name',
      fields: [
        { path: 'title', as: 'label', when: { op: 'not', clause: { op: 'eq', field: 'hidden', value: true } } },
        { path: 'title', as: ['label', 'strike'], when: { op: 'eq', field: 'hidden', value: true } },
        { path: 'icon', as: 'id' },
        { path: 'hidden', as: 'badge', when: { op: 'eq', field: 'hidden', value: true }, title: 'hidden' },
        { path: 'name', as: 'text', title: 'name' },
      ],
      verbs: [
        { name: 'Show', icon: '👁', when: { op: 'eq', field: 'hidden', value: true }, do: { tool: 'control_ui', params: { action: 'show', panel: '$selected' } } },
        { name: 'Hide', icon: '⊘', when: { op: 'eq', field: 'hidden', value: false }, do: { tool: 'control_ui', params: { action: 'hide', panel: '$selected' } } },
      ] } }],
};

export const OWN_PANELS: Panel[] = [plugins, providers, gates, panels];
