import { CURRENT_RUNTIME, invokeTool, toolResult } from '@matatbread/matbot-plugin-api';
import { compileFilter } from '@matatbread/matbot-plugin-api/storage-base';
import type { MatbotMachine, ToolContext } from '@matatbread/matbot-plugin-api';
import { bindCond, bindParams, bindPrompt, holds, resolve, scan, type Bindings } from './syntax.js';
import type {
  Call, Cond, FieldKind, FieldStyle, FieldView, Group, GroupBy, GroupByKeys, GroupView, InputView, Item, LinkView, Panel,
  PanelView, RowView, RunOutcome, SectionVerb, StoreVerbs, VerbView, ViewContext, Verb,
} from '@matatbread/matbot-control-ui-types';

// A panel resolved where its tools are: every list call made once, conditions and placeholders settled, and
// each row reduced to what is shown. A frontend draws a view; it parses no part of a description.

const STYLES: ReadonlySet<string> = new Set<FieldStyle>(['error', 'strike']);
const isStyle  = (h: string): h is FieldStyle => STYLES.has(h) || h.startsWith('color:');
const kindOf   = (as: Panel['groups'][number]['item']['fields'][number]['as']): FieldKind =>
  (Array.isArray(as) ? as.find(h => !isStyle(h)) : as) as FieldKind;
const stylesOf = (as: Panel['groups'][number]['item']['fields'][number]['as']): FieldStyle[] =>
  Array.isArray(as) ? as.filter(isStyle) : [];

const text = (v: unknown): string =>
  Array.isArray(v) && v.every(e => typeof e !== 'object') ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
const present = (v: unknown): boolean => v !== undefined && v !== null && v !== '';
const idOf = (row: unknown, item: Item): string => { const v = resolve(row, item.id); return v == null ? '' : String(v); };
// A resolved filter: its values are values, so none is read as a placeholder.
const matches = (row: unknown, where: Cond): boolean => compileFilter(where)(row);
const isKeys = (b: string | GroupBy | GroupByKeys): b is GroupByKeys => typeof b === 'object' && 'keys' in b;
// A key a path can name: one segment.
const isKey = (k: string): boolean => k !== '' && !/[.[\]\s$]/.test(k);

/** A grouping a group offers: its `by` entry `j`, and for a `keys` entry the key. */
interface Offer { path: string; j: number; key?: string }
// Each `by` entry's path, or for a `keys` entry one per key any row has there, in order of name.
function offers(g: Group, rows: unknown[]): Offer[] {
  return (g.by ?? []).flatMap((b, j): Offer[] => {
    if (!isKeys(b)) return [{ path: typeof b === 'string' ? b : b.path, j }];
    const keys = new Set<string>();
    for (const r of rows) {
      const o = resolve(r, b.keys);
      if (o !== null && typeof o === 'object' && !Array.isArray(o)) for (const k of Object.keys(o)) if (isKey(k)) keys.add(k);
    }
    return [...keys].sort().map(key => ({ path: `${b.keys}.${key}`, j, key }));
  });
}
// The section a row falls in when grouped by `path`: null for none.
const keyOf = (row: unknown, path: string): string | null => { const v = resolve(row, path); return present(v) ? text(v) : null; };
const eachOf = (item: Item | undefined, name: string): Verb | undefined => item?.verbs?.find(v => v.name === name);
// The stored item a row is, when its item says and the row has an id there.
function storeOf(item: Item, row: unknown, id: string): Bindings['store'] {
  if (!item.store) return undefined;
  const sid = item.store.id !== undefined ? resolve(row, item.store.id) : id;
  return present(sid) ? { namespace: item.store.namespace, id: String(sid) } : undefined;
}
// A store verb's ref: the item's place, then the set's name and the verb's index in it.
const STORE_REF = /^(groups\.\d+\.item(?:\.children\.item)*)\.store\.([^.]+)\.(\d+)$/;

// A date, size or number offered as a grouping orders the rows instead, largest or newest first: a section
// per value of one would be a section per row.
const ORDERED: ReadonlySet<FieldKind> = new Set(['date', 'size', 'number']);
function magnitude(v: unknown, kind: FieldKind): number {
  const n = kind === 'date' ? new Date(typeof v === 'number' ? v : String(v)).getTime() : Number(v);
  return Number.isNaN(n) ? -Infinity : n;
}

export class Resolver {
  // One call per distinct tool and params for the life of a request: Loaded and Failed both read `plugin list`.
  private readonly calls = new Map<string, Promise<unknown>>();
  private readonly machine: MatbotMachine;
  private readonly ctx: ToolContext;
  private readonly panels: (name: string) => Panel | undefined;
  private readonly storeVerbs: StoreVerbs[];
  private readonly base: Bindings;

  constructor(machine: MatbotMachine, ctx: ToolContext, panels: (name: string) => Panel | undefined, context: ViewContext = {}, storeVerbs: StoreVerbs[] = []) {
    this.machine = machine;
    this.ctx = ctx;
    this.panels = panels;
    this.storeVerbs = storeVerbs;
    this.base = {
      runtime: CURRENT_RUNTIME,                           // the machine's, where plugins load: this process
      ...(context.session !== undefined ? { session: context.session } : {}),
      ...(context.profile !== undefined ? { profile: context.profile } : {}),
    };
  }

  registered(tool: string): boolean { return this.machine.tools.resolve(tool) !== null; }
  private groupShown(g: Group): boolean { return this.registered(g.list.tool); }
  // `item`: a section's, whose verb `do: { each }` runs.
  private verbShown(v: Verb | SectionVerb, item?: Item): boolean {
    const d = v.do;
    if (typeof d === 'string' || 'session' in d || 'file' in d) return true;
    if ('each' in d) { const t = eachOf(item, d.each); return t !== undefined && this.verbShown(t); }
    return this.registered(d.tool);
  }
  shown(p: Panel): boolean { return p.groups.some(g => this.groupShown(g)) || p.absent !== undefined; }

  call(c: Call, b: Bindings): Promise<unknown> {
    const params = bindParams(c.params ?? {}, b);
    const key = c.tool + ' ' + JSON.stringify(params);
    let p = this.calls.get(key);
    if (!p) {
      p = toolResult(invokeTool(this.machine, c.tool, params, this.ctx));
      this.calls.set(key, p);
    }
    return p;
  }

  async rows(g: Group): Promise<unknown[]> {
    const listed = resolve(await this.call(g.list, this.base), g.rows);
    if (listed === undefined || listed === null) return [];
    if (!Array.isArray(listed)) throw new Error(`${JSON.stringify(g.rows)} is not a list in this result`);
    return g.when === undefined ? listed : listed.filter(r => holds(r, g.when, this.base));
  }

  /** A panel's top-level rows, for what a link counts and a choice offers. */
  private async panelRows(name: string): Promise<{ row: unknown; item: Item }[]> {
    const p = this.panels(name);
    if (!p) return [];
    const each = await Promise.all(p.groups.filter(g => this.groupShown(g)).map(g =>
      this.rows(g).then(rs => rs.map(row => ({ row, item: g.item })), () => [])));
    return each.flat();
  }

  // `group`: the path to section rows by, `''` for none. Absent, or one no shown group offers (the panel
  // changed since it was chosen), the first offered: the view always comes back, saying which it used.
  async view(panel: Panel, where?: Cond, group?: string): Promise<PanelView> {
    const groups = panel.groups.map((g, i) => ({ g, i })).filter(({ g }) => this.groupShown(g));
    // A `keys` grouping is offered per key the rows have, so those groups are listed first (once: calls are kept).
    const offered = new Map<Group, Offer[]>(await Promise.all(groups.map(async ({ g }) =>
      [g, offers(g, g.by?.some(isKeys) ? await this.rows(g).catch(() => []) : [])] as const)));
    const options: { path: string; label: string }[] = [];
    for (const { g } of groups) for (const { path, key } of offered.get(g) ?? []) {
      if (options.some(o => o.path === path)) continue;
      const f = g.item.fields.find(x => x.path === path);
      options.push({ path, label: f?.title ?? key ?? path, ...(f ? { kind: kindOf(f.as) } : {}) });
    }
    const current = group === '' ? null : options.some(o => o.path === group) ? group! : options[0]?.path ?? null;
    const view: PanelView = {
      name:   panel.name,
      title:  panel.title ?? panel.name,
      ...(panel.icon !== undefined ? { icon: panel.icon } : {}),
      verbs:  await this.verbs((panel.verbs ?? []).map((v, i) => ({ v, ref: `verbs.${i}` }))),
      groups: [],
      ...(where !== undefined ? { where } : {}),
      ...(options.length > 0 ? { grouping: { options, current } } : {}),
    };
    if (groups.length === 0 && panel.absent !== undefined) view.absent = panel.absent;
    view.groups = await Promise.all(groups.map(async ({ g, i }): Promise<GroupView> => {
      const label = g.label !== undefined ? { label: g.label } : {};
      let rows: unknown[];
      try { rows = await this.rows(g); }
      catch (e) { return { ...label, rows: [], error: e instanceof Error ? e.message : String(e) }; }
      const shown = where ? rows.filter(r => matches(r, where)) : rows;
      const at = `groups.${i}.item`;
      const offer = current !== null ? offered.get(g)?.find(o => o.path === current) : undefined;
      if (!offer) return { ...label, rows: await Promise.all(shown.map(r => this.row(g.item, r, at))) };
      const by = offer.path;
      const entry = g.by![offer.j];
      const field = g.item.fields.find(f => f.path === by);
      const fieldKind = field ? kindOf(field.as) : undefined;
      if (fieldKind !== undefined && ORDERED.has(fieldKind)) {
        const ordered = shown.map(r => ({ r, n: present(resolve(r, by)) ? magnitude(resolve(r, by), fieldKind) : -Infinity }))
          .sort((a, b) => b.n - a.n).map(x => x.r);
        return { ...label, rows: await Promise.all(ordered.map(r => this.row(g.item, r, at))) };
      }
      // Each value its own section, in the order its first row comes; rows without one come last.
      const parts = new Map<string | null, unknown[]>();
      for (const r of shown) {
        const key = keyOf(r, by);
        let part = parts.get(key);
        if (!part) { part = []; parts.set(key, part); }
        part.push(r);
      }
      const none = parts.get(null);
      parts.delete(null);
      if (none) parts.set(null, none);
      const kind = fieldKind !== undefined ? { kind: fieldKind } : {};
      // A `keys` grouping's verb carries its key in the ref, so `run` finds the same sections.
      const sat = `groups.${i}.by.${offer.j}` + (offer.key !== undefined ? `.key.${offer.key}` : '');
      const sverbs = typeof entry === 'object' ? (entry.verbs ?? []).map((v, k) => ({ v, ref: `${sat}.verbs.${k}` })) : [];
      const sections = await Promise.all([...parts].map(async ([key, part]) => ({
        key, ...kind,
        rows:  await Promise.all(part.map(r => this.row(g.item, r, at, by))),
        verbs: await this.verbs(sverbs.filter(({ v }) => holds({ key, count: part.length }, v.when, this.base)), g.item),
      })));
      return { ...label, rows: [], sections };
    }));
    return view;
  }

  // `at`: where this item is in the panel, so a verb's ref leads back to it. `by`: the path a section heading
  // shows, left out of the row.
  private async row(item: Item, row: unknown, at: string, by?: string): Promise<RowView> {
    const id = idOf(row, item);
    const store = storeOf(item, row, id);
    const b: Bindings = { ...this.base, selected: id, row, ...(store ? { store } : {}) };
    const fields: FieldView[] = [];
    for (const f of item.fields) {
      if (f.path === by) continue;
      const v = resolve(row, f.path);
      if (!present(v) || !holds(row, f.when, this.base)) continue;
      const kind = kindOf(f.as);
      const styles = stylesOf(f.as);
      const title = f.title !== undefined ? { title: f.title } : {};
      switch (kind) {
        case 'badge':
          for (const e of Array.isArray(v) ? v : [v]) fields.push({ kind, styles, value: typeof e === 'boolean' ? (f.title ?? f.path) : text(e), ...title });
          break;
        case 'code':
          fields.push({ kind, styles, value: typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v), ...title });
          break;
        case 'date': case 'size': case 'number':
          fields.push({ kind, styles, value: typeof v === 'number' ? v : text(v), ...title });
          break;
        default:
          fields.push({ kind, styles, value: text(v), ...title });
      }
    }
    const own = (item.verbs ?? []).map((v, i) => ({ v, ref: `${at}.verbs.${i}` }));
    const added = store ? this.storeVerbs.flatMap(set => set.verbs.map((v, i) => ({ v, ref: `${at}.store.${set.name}.${i}` }))) : [];
    const verbs = await this.verbs([...own, ...added].filter(({ v }) => holds(row, v.when, this.base)), undefined, b);
    const links: LinkView[] = [];
    for (const l of item.links ?? []) {
      const target = this.panels(l.panel);
      if (!target || !target.groups.some(g => this.groupShown(g))) continue;
      const shownText = l.text ?? target.title ?? l.panel;
      if (l.where) {
        // A placeholder this row has no value for leaves nothing to filter by, and so no link.
        const where = bindCond(l.where, b);
        if (where === undefined) continue;
        const count = (await this.panelRows(l.panel)).filter(r => matches(r.row, where)).length;
        links.push({ panel: l.panel, text: shownText, where, count });
      } else {
        const to = l.id !== undefined ? bindParams(l.id, b) : undefined;
        links.push({ panel: l.panel, text: shownText, ...(to !== undefined && to !== null ? { id: String(to) } : {}) });
      }
    }
    const kids = item.children ? resolve(row, item.children.rows) : undefined;
    const children = item.children && Array.isArray(kids)
      ? await Promise.all(kids.map(k => this.row(item.children!.item, k, `${at}.children.item`)))
      : [];
    return { id, fields, verbs, links, children };
  }

  // `ref`: the verb's place in the description, which `run` is given back. A verb run on each row asks the
  // inputs of the item's verb it names, once for them all. `b`: what a call listing an input's choices is bound to.
  private async verbs(vs: { v: Verb | SectionVerb; ref: string }[], item?: Item, b: Bindings = this.base): Promise<VerbView[]> {
    const out: VerbView[] = [];
    for (const { v, ref } of vs) {
      if (!this.verbShown(v, item)) continue;
      const asks = typeof v.do === 'object' && 'each' in v.do ? eachOf(item, v.do.each)?.input : v.input;
      const input = asks ? await this.inputs(asks, b) : undefined;
      // Nothing to choose from: the verb cannot be answered, so it is not offered.
      if (input && Object.values(input).some(i => i.choices !== undefined && i.choices.length === 0)) continue;
      const opens = typeof v.do === 'object' && 'session' in v.do ? 'session' as const
        : typeof v.do === 'object' && 'file' in v.do ? 'file' as const
        : v.url !== undefined ? 'url' as const : undefined;
      out.push({
        ref,
        name: v.name,
        ...(v.icon !== undefined ? { icon: v.icon } : {}),
        ...(opens ? { opens } : {}),
        ...(input ? { input } : {}),
      });
    }
    return out;
  }

  private async inputs(input: NonNullable<Verb['input']>, b: Bindings): Promise<Record<string, InputView>> {
    const out: Record<string, InputView> = {};
    for (const [name, inp] of Object.entries(input)) {
      let choices: InputView['choices'];
      if (Array.isArray(inp.choices)) choices = inp.choices.map(c => ({ value: c, text: c }));
      else if (inp.choices && 'call' in inp.choices) {
        const { call, rows, value, text: label } = inp.choices;
        const listed = await this.call(call, b).then(r => resolve(r, rows), () => undefined);
        choices = Array.isArray(listed)
          ? listed.flatMap(r => {
              const v = resolve(r, value);
              if (!present(v)) return [];
              const t = label !== undefined ? resolve(r, label) : undefined;
              return [{ value: String(v), text: present(t) ? String(t) : String(v) }];
            })
          : [];
      } else if (inp.choices && 'panel' in inp.choices) {
        choices = (await this.panelRows(inp.choices.panel)).map(({ row, item }) => {
          const value = idOf(row, item);
          const lf = item.fields.find(f => kindOf(f.as) === 'label' && holds(row, f.when, this.base));
          const l = lf ? resolve(row, lf.path) : undefined;
          return { value, text: l == null ? value : String(l) };
        });
      }
      out[name] = { prompt: inp.prompt, ...(choices ? { choices } : {}), ...(inp.default !== undefined ? { default: inp.default } : {}) };
    }
    return out;
  }

  /** Run the verb at `ref` in `panel`. A row's `$row` is read afresh, by listing the verb's group; so are a
   *  section's rows, those with `key` among the rows the view's `where` showed. */
  async run(panel: Panel, ref: string, req: {
    selected?: string; input?: Record<string, string>; visible?: string[]; key?: string | null; where?: Cond;
  }): Promise<RunOutcome> {
    const section = /^groups\.(\d+)\.by\.(\d+)(?:\.key\.([^.]+))?\.verbs\.(\d+)$/.exec(ref);
    const stored = section ? null : STORE_REF.exec(ref);
    const g = section ? panel.groups[Number(section[1])] : undefined;
    const entry = section ? g?.by?.[Number(section[2])] : undefined;
    const key = section?.[3];
    // The path the sections were made by: a `keys` entry's names the key, which only its ref says.
    const sectionPath = typeof entry !== 'object' ? undefined
      : isKeys(entry) ? (key !== undefined && isKey(key) ? `${entry.keys}.${key}` : undefined)
      : key === undefined ? entry.path : undefined;
    const verb = (section ? typeof entry === 'object' ? entry.verbs?.[Number(section[4])] : undefined
      : stored ? this.storeVerbs.find(s => s.name === stored[2])?.verbs[Number(stored[3])]
      : resolve(panel, ref)) as Verb | SectionVerb | undefined;
    if (!verb || typeof verb !== 'object' || typeof verb.name !== 'string' || verb.do === undefined || (section && sectionPath === undefined))
      throw new Error(`No verb at ${JSON.stringify(ref)} in panel ${JSON.stringify(panel.name)}`);
    if (!this.verbShown(verb, g?.item)) throw new Error(`${verb.name}: its tool is not registered`);
    // Unbound, `$visible` would pass a tool no list at all, which a tool may read as "every one".
    if (req.visible === undefined && uses(verb, 'visible')) throw new Error(`${verb.name}: no "visible" list of the rows shown`);
    const b: Bindings = {
      ...this.base,
      ...(req.selected !== undefined ? { selected: req.selected } : {}),
      ...(req.input !== undefined ? { input: req.input } : {}),
      ...(req.visible !== undefined ? { visible: req.visible } : {}),
    };
    if (g && sectionPath !== undefined) {
      if (req.key === undefined) throw new Error(`${verb.name}: no "key" to say which section`);
      b.key = req.key;
      const each = typeof verb.do === 'object' && 'each' in verb.do ? eachOf(g.item, verb.do.each) : undefined;
      if (each || uses(verb, 'rows')) {
        const rows = (await this.rows(g)).filter(r => (!req.where || matches(r, req.where)) && keyOf(r, sectionPath) === req.key);
        if (each) return this.each(verb.name, each, g.item, rows, req.input);
        b.rows = rows.map(r => idOf(r, g.item));
      }
    } else if (stored) {
      // The row is read afresh, for the id its item says the stored item has.
      const item = resolve(panel, stored[1]!) as Item | undefined;
      if (req.selected === undefined) throw new Error(`${verb.name}: no "selected" row`);
      const row = await this.findRow(panel, ref, req.selected);
      if (row === undefined || !item) throw new Error(`${verb.name}: no row ${JSON.stringify(req.selected)} any longer`);
      const store = storeOf(item, row, req.selected);
      if (!store) throw new Error(`${verb.name}: row ${JSON.stringify(req.selected)} is no stored item`);
      b.row = row;
      b.store = store;
    } else if (req.selected !== undefined && uses(verb, 'row')) {
      const row = await this.findRow(panel, ref, req.selected);
      if (row === undefined) throw new Error(`${verb.name}: no row ${JSON.stringify(req.selected)} any longer`);
      b.row = row;
    }
    return this.perform(verb, b);
  }

  private async perform(verb: Verb | SectionVerb, b: Bindings): Promise<RunOutcome> {
    const d = verb.do;
    if (typeof d === 'string') return { kind: 'prompt', text: bindPrompt(d, b), ...('ephemeral' in verb && verb.ephemeral === true ? { ephemeral: true as const } : {}) };
    if ('session' in d) {
      const id = bindParams(d.session, b);
      if (typeof id === 'string' && id) return { kind: 'session', id };
      throw new Error('Nothing to open.');
    }
    if ('file' in d) {
      const namespace = bindParams(d.file.namespace, b), name = bindParams(d.file.name, b);
      if (typeof namespace === 'string' && namespace && typeof name === 'string' && name) return { kind: 'file', namespace, name };
      throw new Error('Nothing to open.');
    }
    if ('each' in d) throw new Error(`${verb.name}: only a section's verb runs on each row`);
    const result = await toolResult(invokeTool(this.machine, d.tool, bindParams(d.params ?? {}, b), this.ctx));
    if (verb.url !== undefined) {
      const url = resolve(result, verb.url);
      if (typeof url === 'string' && url) return { kind: 'open', url };
      throw new Error('Nothing to open.');
    }
    const shown = verb.result !== undefined ? resolve(result, verb.result) : undefined;
    return { kind: 'done', ...(shown !== undefined ? { message: text(shown) } : {}) };
  }

  // One row at a time, so a gate asks of each in turn; a row that fails is reported and the rest still run.
  // A row the verb's `when` would not offer it on is passed over.
  private async each(name: string, target: Verb, item: Item, rows: unknown[], input?: Record<string, string>): Promise<RunOutcome> {
    let done = 0, skipped = 0;
    const failed: string[] = [];
    for (const row of rows) {
      if (!holds(row, target.when, this.base)) { skipped++; continue; }
      const id = idOf(row, item);
      try { await this.perform(target, { ...this.base, ...(input ? { input } : {}), selected: id, row }); done++; }
      catch (e) { failed.push(`${id}: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const counts = [`${done} done`, ...(skipped ? [`${skipped} passed over`] : []), ...(failed.length ? [`${failed.length} failed`] : [])];
    return { kind: 'done', message: `${name}: ${counts.join(', ')}` + (failed.length ? '\n' + failed.join('\n') : '') };
  }

  private async findRow(panel: Panel, ref: string, id: string): Promise<unknown> {
    const m = /^groups\.(\d+)\.item((?:\.children\.item)*)\./.exec(ref);
    const g = m ? panel.groups[Number(m[1])] : undefined;
    if (!m || !g) return undefined;
    let level: { row: unknown; item: Item }[] = (await this.rows(g)).map(row => ({ row, item: g.item }));
    for (let depth = m[2]!.length / '.children.item'.length; depth > 0; depth--) {
      level = level.flatMap(({ row, item }) => {
        const kids = item.children ? resolve(row, item.children.rows) : undefined;
        return Array.isArray(kids) ? kids.map(k => ({ row: k, item: item.children!.item })) : [];
      });
    }
    return level.find(({ row, item }) => idOf(row, item) === id)?.row;
  }
}

function uses(v: Verb | SectionVerb, name: 'row' | 'rows' | 'visible'): boolean {
  const strings: string[] = [];
  const walk = (x: unknown): void => {
    if (typeof x === 'string') strings.push(x);
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x !== null && typeof x === 'object') Object.values(x).forEach(walk);
  };
  const d = v.do;
  walk(typeof d === 'string' ? d : 'session' in d ? d.session : 'file' in d ? d.file : 'each' in d ? [] : d.params);
  return strings.some(s => scan(s).tokens.some(t => t.name === name));
}
