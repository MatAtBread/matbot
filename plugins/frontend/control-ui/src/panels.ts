import type { Panel, SectionVerb, TypedCall } from './types.js';

// The panels of what every machine has: plugins, providers, the permission gate, and the panels themselves. A plugin's own panel is
// that plugin's (triggers, workspace and media-query describe theirs). `plugin` and `provider` are in
// plugin-api, so are typed; `single_turn` and `gate_action` are core's, which this plugin does not depend on,
// so those calls are named untyped and left to `check`.

const plugins: Panel<TypedCall> = {
  name: 'plugins', title: 'Plugins', icon: '🔌',
  refresh: ['plugins', 'tools'],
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
          { name: 'Reload', icon: '↻', do: 'Reload the plugin $selected' },
          { name: 'Remove', icon: '×', do: 'Remove the plugin $selected' },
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
// target's model and names the target; a profile names its aliases.
const providers: Panel<TypedCall<'single_turn'>> = {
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

// gate_action clears a set of ids at once, so a section clears its rows in one call.
const clearSection: SectionVerb<TypedCall<'gate_action'>>[] = [{ name: 'Clear all', icon: '×', do: { tool: 'gate_action', params: { action: 'clear', ids: '$rows' } }, result: 'message' }];

const gates: Panel<TypedCall<'gate_action'>> = {
  name: 'gates', title: 'Permissions', icon: '🛡️',
  groups: [{ list: { tool: 'gate_action', params: { action: 'list' } }, rows: 'entries',
    by: [{ path: 'gate', verbs: clearSection }, { path: 'effect', verbs: clearSection }],
    item: { id: 'id',
      fields: [
        { path: 'subject', as: 'label' },
        { path: 'gate', as: 'id' },
        { path: 'effect', as: ['badge', 'color: green'], when: 'effect=allow' },
        { path: 'effect', as: ['badge', 'color: red'], when: 'effect=deny' },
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

// The panel that hides and shows the others, so it cannot be hidden itself: its row is the one without
// `hidden`, on which neither verb's condition holds. The registry lists it last.
export const PANELS_PANEL = 'panels';

const panels: Panel<TypedCall> = {
  name: PANELS_PANEL, title: 'Panels', icon: '⚙️',
  refresh: ['panels'],
  groups: [{ list: { tool: 'control_ui', params: { action: 'list' } }, rows: 'panels',
    item: { id: 'name',
      fields: [
        { path: 'title', as: 'label', when: '!hidden' },
        { path: 'title', as: ['label', 'strike'], when: 'hidden' },
        { path: 'icon', as: 'id' },
        { path: 'hidden', as: 'badge', when: 'hidden', title: 'hidden' },
        { path: 'name', as: 'text', title: 'name' },
      ],
      verbs: [
        { name: 'Show', icon: '👁', when: 'hidden', do: { tool: 'control_ui', params: { action: 'show', panel: '$selected' } } },
        { name: 'Hide', icon: '⊘', when: 'hidden=false', do: { tool: 'control_ui', params: { action: 'hide', panel: '$selected' } } },
      ] } }],
};

export const OWN_PANELS: Panel[] = [plugins, providers, gates, panels];
