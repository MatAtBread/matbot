import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Input, Panel, Registration, SectionVerb, StoreVerbs, TypedCall, Verb } from '@matatbread/matbot-control-ui-types';

// What this plugin adds to a frontend that draws control-ui's descriptions: Share and Copy on every row that
// says which stored item it is, and a panel of what is shared in and out. The `share` tool refuses what cannot
// be shared; the destinations offered are already only those that can take the item's namespace, and with none
// a frontend offers neither verb.

const target = (prompt: string): Input => ({
  prompt,
  choices: { call: { tool: 'share', params: { action: 'targets', namespace: '$store.namespace' } }, rows: 'targets', value: '' },
});

export const shareVerbs: StoreVerbs<TypedCall> = {
  name: 'share',
  verbs: [
    { name: 'Share', icon: '⇪', input: { target: target('Share with (they read it, only you change it)') },
      do: { tool: 'share', params: { action: 'share', namespace: '$store.namespace', id: '$store.id', target: '$input.target' } } },
    { name: 'Copy to', icon: '⧉', input: { target: target('Copy to (theirs to change)') },
      do: { tool: 'share', params: { action: 'copy', namespace: '$store.namespace', id: '$store.id', target: '$input.target' } } },
  ],
};

const list = { tool: 'share', params: { action: 'shared' } } as const;
const isSession = { op: 'eq', field: 'namespace', value: 'sessions' } as const;
const fields = (who: 'owner' | 'target', title: string): Panel['groups'][number]['item']['fields'] => [
  { path: 'id', as: 'label' },
  { path: 'namespace', as: 'badge', title: 'kind' },
  { path: who, as: 'badge', title },
  { path: 'id', as: 'session', when: isSession, title: 'conversation' },
];
const open: Verb<TypedCall> = { name: 'Open conversation', icon: '💬', when: isSession, do: { session: '$row.id' } };
const unshareAll: SectionVerb<TypedCall>[] = [{ name: 'Unshare all', icon: '×', do: { each: 'Unshare' } }];

// A panel has one grouping in force, so both groups are by kind first: by owner, the second, the other group's
// rows are not sectioned, having none.
export const sharedPanel: Panel<TypedCall> = {
  name: 'shared', title: 'Shared', icon: '🔗',
  // A share or unshare announces the item's namespace to the profile it changed; these are the usual ones.
  refresh: ['sessions', 'files'],
  groups: [
    { label: 'Shared with me', list, rows: 'in', by: [{ path: 'namespace', verbs: unshareAll }, { path: 'owner', verbs: unshareAll }],
      item: { id: 'key', fields: fields('owner', 'shared by'),
        verbs: [open,
          // From this profile's view: the owner's item stays, and stays shared with anyone else.
          { name: 'Unshare', icon: '×', do: { tool: 'share', params: { action: 'unshare', namespace: '$row.namespace', id: '$row.id', target: '$profile' } } }] } },
    { label: 'Shared by me', list, rows: 'out', by: [{ path: 'namespace', verbs: unshareAll }, { path: 'target', verbs: unshareAll }],
      item: { id: 'key', fields: fields('target', 'shared with'),
        verbs: [open,
          { name: 'Unshare', icon: '×', do: { tool: 'share', params: { action: 'unshare', namespace: '$row.namespace', id: '$row.id', target: '$row.target' } } }] } },
  ],
};

/** Describe both to control-ui whenever it is mounted and `offered()` holds; call the result again when that
 *  changes. Its `withdraw` takes both back. */
export function describeSharing(services: MatbotMachine, offered: () => boolean): { update(): void; withdraw(): void } {
  let regs: Registration[] = [];
  const withdraw = (): void => { for (const r of regs) r.withdraw(); regs = []; };
  const update = (): void => {
    withdraw();
    const ui = services.FrontendControlUI;
    if (!ui || !offered()) return;
    regs = [ui.addStoreVerbs(shareVerbs), ui.register(sharedPanel)];
  };
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { regs = []; } }, update);
  return { update, withdraw };
}
