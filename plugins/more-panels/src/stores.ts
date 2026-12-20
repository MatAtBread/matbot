import type { MatbotMachine, Notification, Store } from '@matatbread/matbot-plugin-api';
import { ItemChangeKind, RegistryChangeKind } from '@matatbread/matbot-plugin-api';
import type { Field, FrontendControlUI, Panel, Registration } from '@matatbread/matbot-control-ui-types';
import type { StoreDef } from '@matatbread/matbot-tool-store';

// One panel per store that tool-store manages, read from the record tool-store keeps of them (its own
// "store_tools" meta store) — never from a list taken once: the panels follow the stores that actually
// exist, gaining and losing a panel as a store is created or removed, with no reload. A store whose
// action tool is not registered now (a removed store, or one whose owner plugin is unloaded) shows no
// panel: a group is drawn only while the tool its list call names is registered.

// tool-store's meta store. Named here: importing the name would load tool-store's code, where its types cost nothing.
const META_NAMESPACE = 'store_tools';

// A document is arbitrary data, so there is one field to show and one to open: its id as the row's
// label, and the whole document as pretty-printed JSON in a code field, drawn when the row is opened.
// Nothing acts on a row: a store's documents are viewable from here, not operable.
const docFields: Field[] = [
  { path: 'id', as: 'label' },
  { path: '',   as: 'code', title: 'document' },
];

/** The panel describing one store: one unlabelled group listing its documents. */
export function storePanel(def: StoreDef): Panel {
  return {
    name: 'store-' + def.id,
    title: def.id,
    icon: '📑', // '🗄️',
    refresh: ['tools', def.namespace],
    groups: [{
      list: { tool: def.id + '_action', params: { action: 'query' } },
      rows: 'items',
      item: { id: 'id', store: { namespace: def.namespace }, fields: docFields },
    }],
  };
}

async function readDefs(services: MatbotMachine): Promise<StoreDef[]> {
  // No store_action tool means tool-store is not loaded, so it has no stores to describe.
  if (services.tools.resolve('store_action') === null) return [];
  try {
    const meta: Store<StoreDef> = services.createStore<StoreDef>(META_NAMESPACE);
    const page = await meta.query({});
    return [...page.items].sort((a, b) => a.id.localeCompare(b.id));
  } catch (e) {
    console.warn('[more-panels] could not read the tool-store definitions:', e);
    return [];
  }
}

/** Describe a panel per tool-store to control-ui whenever it is mounted and whenever the set of stores
 *  changes; the returned function withdraws them all and stops watching. */
export function describeStores(services: MatbotMachine): () => void {
  let ui: FrontendControlUI | undefined;
  const held = new Map<string, { sig: string; reg: Registration }>();
  const abort = new AbortController();
  let syncing = false;
  let again = false;

  const withdraw = (name: string): void => {
    held.get(name)?.reg.withdraw();
    held.delete(name);
  };
  const withdrawAll = (): void => { for (const name of [...held.keys()]) withdraw(name); };

  const sync = async (): Promise<void> => {
    if (syncing) { again = true; return; }
    syncing = true;
    try {
      do {
        again = false;
        const defs = await readDefs(services);
        if (ui === undefined) continue;
        const wanted = new Map(defs.map(def => {
          const panel = storePanel(def);
          return [panel.name, { panel, sig: JSON.stringify(panel) }] as const;
        }));
        for (const name of [...held.keys()]) if (!wanted.has(name)) withdraw(name);
        for (const [name, want] of wanted) {
          if (held.get(name)?.sig === want.sig) continue;
          withdraw(name);
          try {
            held.set(name, { sig: want.sig, reg: ui.register(want.panel) });
          } catch (e) {
            console.warn('[more-panels] control-ui refused the panel "' + name + '": ' + (e instanceof Error ? e.message : String(e)));
          }
        }
      } while (again);
    } finally {
      syncing = false;
    }
  };

  services.mounted.observe(
    { key: 'FrontendControlUI', replay: true, onUnmount: () => { withdrawAll(); ui = undefined; } },
    m => { withdrawAll(); ui = m.FrontendControlUI; void sync(); },
  );

  // tool-store announces every tool it registers (a store created or removed) as a RegistryChange on
  // "tools", and its meta store announces each definition saved or deleted as an ItemChange — either
  // can change the set of stores, so both re-read it.
  services.Notifier.consume(
    () => { void sync(); },
    abort.signal,
    (n: Notification) =>
      (n.kind === RegistryChangeKind && n.registry === 'tools') ||
      (n.kind === ItemChangeKind && n.namespace === META_NAMESPACE),
  );

  return () => { abort.abort(); withdrawAll(); ui = undefined; };
}
