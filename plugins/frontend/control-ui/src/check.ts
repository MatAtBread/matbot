import type { ToolTypeIndex } from '@matatbread/matbot-plugin-api';
import type { CheckReport, Cond, Problem } from '@matatbread/matbot-control-ui-types';
import { condProblem, scan, validPath, wholeToken, type TokenName } from './syntax.js';

const KINDS  = new Set(['label', 'id', 'text', 'badge', 'date', 'size', 'number', 'code', 'session']);
const STYLES = new Set(['error', 'strike']);
// A CSS colour, and nothing that could be more than one: a name, a hex value or a colour function of numbers.
const COLOUR = /^color:\s*(?:[a-z]+|#[0-9a-f]{3,8}|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([0-9a-z.,%/+\s-]*\))$/i;
const isStyle = (h: string): boolean => STYLES.has(h) || COLOUR.test(h);

// Which placeholders a place may use: a panel verb has no row, an item verb has no $visible, a list call has
// neither, a section's verb has its $key and $rows alone, and $input only where the verb declares that input.
interface Scope { tokens: ReadonlySet<TokenName>; inputs: ReadonlySet<string> }
const LIST:  Scope = { tokens: new Set(['session', 'profile', 'runtime']), inputs: new Set() };
const PANEL: TokenName[] = ['session', 'profile', 'runtime', 'visible', 'input'];
const ITEM:  TokenName[] = ['selected', 'row', 'session', 'profile', 'runtime', 'input'];
const SECTION: TokenName[] = ['key', 'rows', 'session', 'profile', 'runtime', 'input'];
const STORE: TokenName[] = [...ITEM, 'store'];
// A key a ref can carry: one segment.
const isKey = (k: string): boolean => k !== '' && !/[.[\]\s$]/.test(k);
const ORDERED = new Set(['date', 'size', 'number']);
const kindOf = (as: unknown): unknown => Array.isArray(as) ? as.find(h => KINDS.has(h as string)) : as;
const LINK:  Scope = { tokens: new Set(['selected', 'row', 'session', 'profile', 'runtime']), inputs: new Set() };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v);

class Checker {
  readonly problems: Problem[] = [];
  readonly calls: { at: string; tool: string; params: unknown }[] = [];

  fail(at: string, message: string): void { this.problems.push({ at, message }); }

  str(o: Rec, key: string, at: string, required: boolean): string | undefined {
    const v = o[key];
    if (v === undefined) { if (required) this.fail(at, `"${key}" is required`); return undefined; }
    if (typeof v !== 'string') { this.fail(`${at}${at ? '.' : ''}${key}`, 'must be a string'); return undefined; }
    return v;
  }

  path(o: Rec, key: string, at: string, required: boolean, allowRoot = false): void {
    const v = this.str(o, key, at, required);
    if (v === undefined) return;
    if (!validPath(v) || (v === '' && !allowRoot)) this.fail(`${at}.${key}`, `${JSON.stringify(v)} is not a path: dot-separated keys, no [] or $`);
  }

  cond(o: Rec, at: string): void {
    if (o['when'] === undefined) return;
    const p = condProblem(o['when'], `${at}.when`);
    if (p) this.fail(p.at, p.message);
  }

  // Each placeholder a condition's values hold, where it sits.
  condTokens(f: Cond, at: string, scope: Scope): void {
    switch (f.op) {
      case 'and': case 'or': f.clauses.forEach((c, i) => this.condTokens(c, `${at}.clauses.${i}`, scope)); return;
      case 'not': this.condTokens(f.clause, `${at}.clause`, scope); return;
      default:
        if (Array.isArray(f.value)) f.value.forEach((v, i) => { if (typeof v === 'string') this.tokens(v, `${at}.value.${i}`, scope, true); });
        else if (typeof f.value === 'string') this.tokens(f.value, `${at}.value`, scope, true);
    }
  }

  tokens(text: string, at: string, scope: Scope, whole: boolean): void {
    const { tokens, stray } = whole
      ? (() => { const t = wholeToken(text); return t ? { tokens: [t], stray: [] } : { tokens: [], stray: text.startsWith('$') && !text.startsWith('$$') ? [text] : [] }; })()
      : scan(text);
    for (const s of stray) this.fail(at, `${JSON.stringify(s)} is not a placeholder (write $$ for a literal $)`);
    for (const t of tokens) {
      if (!scope.tokens.has(t.name)) this.fail(at, `$${t.name} cannot be used here`);
      else if (t.name === 'input' && !scope.inputs.has(t.path ?? '')) this.fail(at, `$input.${t.path} has no "input" named ${JSON.stringify(t.path)}`);
    }
  }

  params(v: unknown, at: string, scope: Scope): void {
    if (typeof v === 'string') this.tokens(v, at, scope, true);
    else if (Array.isArray(v)) v.forEach((e, i) => this.params(e, `${at}.${i}`, scope));
    else if (isRec(v)) for (const [k, e] of Object.entries(v)) this.params(e, `${at}.${k}`, scope);
  }

  call(v: unknown, at: string, scope: Scope): void {
    if (!isRec(v)) { this.fail(at, 'must be { tool, params }'); return; }
    const tool = this.str(v, 'tool', at, true);
    if (v.params !== undefined && !isRec(v.params)) this.fail(`${at}.params`, 'must be an object');
    else this.params(v.params, `${at}.params`, scope);
    if (tool !== undefined) this.calls.push({ at, tool, params: v.params ?? {} });
  }

  // `item`: for a section's verb, the item whose verb `do: { each }` names.
  verb(v: unknown, at: string, allowed: TokenName[], item?: Rec): void {
    if (!isRec(v)) { this.fail(at, 'must be an object'); return; }
    this.str(v, 'name', at, true);
    this.str(v, 'icon', at, false);
    this.cond(v, at);
    const inputs = new Set<string>();
    if (v.input !== undefined) {
      if (!isRec(v.input)) this.fail(`${at}.input`, 'must be an object of named inputs');
      else for (const [name, inp] of Object.entries(v.input)) {
        inputs.add(name);
        const ia = `${at}.input.${name}`;
        if (!isRec(inp)) { this.fail(ia, 'must be { prompt, choices?, default? }'); continue; }
        this.str(inp, 'prompt', ia, true);
        this.str(inp, 'default', ia, false);
        const c = inp.choices;
        if (isRec(c) && c.call !== undefined) {
          // Listed when the verb is shown, before any input is answered.
          this.call(c.call, `${ia}.choices.call`, { tokens: new Set(allowed.filter(t => t !== 'input')), inputs: new Set() });
          this.path(c, 'rows', `${ia}.choices`, true, true);
          this.path(c, 'value', `${ia}.choices`, true, true);
          this.path(c, 'text', `${ia}.choices`, false, true);
        } else if (c !== undefined && !(Array.isArray(c) && c.every(x => typeof x === 'string')) && !(isRec(c) && typeof c.panel === 'string')) {
          this.fail(`${ia}.choices`, 'must be a list of strings, { panel } or { call, rows, value, text? }');
        }
      }
    }
    const scope: Scope = { tokens: new Set(allowed), inputs };
    const forms = item ? 'a call, a prompt, { session }, { file } or { each }' : 'a call, a prompt, { session } or { file }';
    const d = v.do;
    if (typeof d === 'string') this.tokens(d, `${at}.do`, scope, false);
    else if (d === undefined) this.fail(at, `"do" is required: ${forms}`);
    else if (isRec(d) && 'session' in d) {
      const s = this.str(d, 'session', `${at}.do`, true);
      if (s !== undefined) this.tokens(s, `${at}.do.session`, scope, true);
      if (v.result !== undefined || v.url !== undefined) this.fail(at, 'a verb that opens a conversation has no "result" or "url"');
    } else if (isRec(d) && 'file' in d) {
      const f = d.file;
      if (!isRec(f)) this.fail(`${at}.do.file`, 'must be { namespace, name }');
      else for (const k of ['namespace', 'name']) {
        const s = this.str(f, k, `${at}.do.file`, true);
        if (s !== undefined) this.tokens(s, `${at}.do.file.${k}`, scope, true);
      }
      if (v.result !== undefined || v.url !== undefined) this.fail(at, 'a verb that opens a file has no "result" or "url"');
    } else if (isRec(d) && 'each' in d) {
      if (!item) { this.fail(`${at}.do`, `must be ${forms}: "each" is a section's`); return; }
      const name = this.str(d, 'each', `${at}.do`, true);
      if (v.input !== undefined || v.result !== undefined || v.url !== undefined) this.fail(at, 'a verb run on each row takes the inputs of the verb it names, and has no "result" or "url"');
      if (name === undefined) return;
      const target = Array.isArray(item.verbs) ? item.verbs.find(x => isRec(x) && x.name === name) : undefined;
      if (!isRec(target)) this.fail(`${at}.do.each`, `the item has no verb named ${JSON.stringify(name)}`);
      else if (!isRec(target.do) || typeof target.do.tool !== 'string' || target.url !== undefined)
        this.fail(`${at}.do.each`, `${JSON.stringify(name)} must call a tool, and open nothing, to be run on each row`);
    }
    else this.call(d, `${at}.do`, scope);
    if (v.ephemeral !== undefined && (v.ephemeral !== true || typeof d !== 'string')) {
      this.fail(`${at}.ephemeral`, 'must be true, on a prompt: only a prompt runs as a turn of its own');
    }
    this.path(v, 'result', at, false, true);
    this.path(v, 'url', at, false, true);
  }

  item(v: unknown, at: string): void {
    if (!isRec(v)) { this.fail(at, 'must be an object'); return; }
    this.path(v, 'id', at, true);
    if (!Array.isArray(v.fields) || v.fields.length === 0) this.fail(at, '"fields" must list at least one field');
    else v.fields.forEach((f: unknown, i) => {
      const fa = `${at}.fields.${i}`;
      if (!isRec(f)) { this.fail(fa, 'must be { path, as }'); return; }
      this.path(f, 'path', fa, true, true);
      this.hints(f.as, `${fa}.as`);
      this.cond(f, fa);
      this.str(f, 'title', fa, false);
    });
    if (v.children !== undefined) {
      if (!isRec(v.children)) this.fail(`${at}.children`, 'must be { rows, item }');
      else { this.path(v.children, 'rows', `${at}.children`, true, true); this.item(v.children.item, `${at}.children.item`); }
    }
    if (v.store !== undefined) {
      if (!isRec(v.store)) this.fail(`${at}.store`, 'must be { namespace, id? }');
      else {
        const ns = this.str(v.store, 'namespace', `${at}.store`, true);
        if (ns === '') this.fail(`${at}.store.namespace`, 'must not be empty');
        this.path(v.store, 'id', `${at}.store`, false);
      }
    }
    this.list(v.verbs, `${at}.verbs`, (x, a) => this.verb(x, a, v.store !== undefined ? STORE : ITEM));
    this.list(v.links, `${at}.links`, (l, a) => {
      if (!isRec(l)) { this.fail(a, 'must be { panel, text?, id?, where? }'); return; }
      this.str(l, 'panel', a, true);
      this.str(l, 'text', a, false);
      const id = this.str(l, 'id', a, false);
      if (id !== undefined) this.tokens(id, `${a}.id`, LINK, true);
      if (l.where !== undefined) {
        const p = condProblem(l.where, `${a}.where`, true);
        if (p) this.fail(p.at, p.message);
        else this.condTokens(l.where as Cond, `${a}.where`, LINK);
      }
    });
  }

  hints(v: unknown, at: string): void {
    const kinds = `one of ${[...KINDS].join(', ')}`;
    if (v === undefined) { this.fail(at, '"as" is required'); return; }
    if (typeof v === 'string') { if (!KINDS.has(v)) this.fail(at, `must be ${kinds}`); return; }
    if (!Array.isArray(v)) { this.fail(at, `must be ${kinds}, or a list of one of them and styles`); return; }
    const bad = v.filter(h => typeof h !== 'string' || (!KINDS.has(h) && !isStyle(h)));
    if (bad.length) this.fail(at, `${bad.map(h => JSON.stringify(h)).join(', ')}: each must be ${kinds}, or a style: ${[...STYLES].join(', ')}, or "color: <a CSS colour>"`);
    else if (v.filter(h => KINDS.has(h as string)).length !== 1) this.fail(at, `must hold exactly one kind: ${[...KINDS].join(', ')}`);
    else if (v.filter(h => COLOUR.test(h as string)).length > 1) this.fail(at, 'must hold at most one colour');
  }

  list(v: unknown, at: string, each: (x: unknown, at: string) => void): void {
    if (v === undefined) return;
    if (!Array.isArray(v)) this.fail(at, 'must be a list');
    else v.forEach((x, i) => each(x, `${at}.${i}`));
  }

  panel(v: unknown): void {
    if (!isRec(v)) { this.fail('', 'a panel must be an object'); return; }
    const name = this.str(v, 'name', '', true);
    if (name === '') this.fail('name', 'must not be empty');
    this.str(v, 'title', '', false);
    this.str(v, 'icon', '', false);
    this.str(v, 'absent', '', false);
    if (v.refresh !== undefined && !(Array.isArray(v.refresh) && v.refresh.every(r => typeof r === 'string'))) this.fail('refresh', 'must be a list of strings');
    if (!Array.isArray(v.groups) || v.groups.length === 0) this.fail('groups', 'must list at least one group');
    else v.groups.forEach((g: unknown, i) => {
      const ga = `groups.${i}`;
      if (!isRec(g)) { this.fail(ga, 'must be { list, rows, item }'); return; }
      this.str(g, 'label', ga, false);
      this.call(g.list, `${ga}.list`, LIST);
      this.path(g, 'rows', ga, true, true);
      this.cond(g, ga);
      if (g.by !== undefined) {
        if (!Array.isArray(g.by) || g.by.length === 0) this.fail(`${ga}.by`, 'must be a list of paths, { path, verbs } or { keys, verbs }, to group by, the first the default');
        else g.by.forEach((b: unknown, j) => {
          const ba = `${ga}.by.${j}`;
          const item = isRec(g.item) ? g.item : {};
          if (isRec(b) && b.keys !== undefined) {
            if (b.path !== undefined) this.fail(ba, 'groups by a path or by the keys at one, not both');
            else if (typeof b.keys !== 'string' || b.keys === '' || !validPath(b.keys)) this.fail(`${ba}.keys`, 'must be the path of an object');
            else if (b.verbs !== undefined) this.list(b.verbs, `${ba}.verbs`, (x, a) => this.verb(x, a, SECTION, item));
            return;
          }
          const path = typeof b === 'string' ? b : isRec(b) ? b.path : undefined;
          if (typeof path !== 'string' || path === '' || !validPath(path)) { this.fail(ba, 'must be a path, { path, verbs } or { keys, verbs }'); return; }
          if (!isRec(b) || b.verbs === undefined) return;
          const field = Array.isArray(item.fields) ? item.fields.find(f => isRec(f) && f.path === path) : undefined;
          if (isRec(field) && ORDERED.has(kindOf(field.as) as string)) this.fail(`${ba}.verbs`, 'a date, size or number orders the rows into no sections, so has no verbs');
          else this.list(b.verbs, `${ba}.verbs`, (x, a) => this.verb(x, a, SECTION, item));
        });
      }
      this.item(g.item, `${ga}.item`);
    });
    this.list(v.verbs, 'verbs', (x, a) => this.verb(x, a, PANEL));
  }
}

/** The structure alone: synchronous, so a registration is refused on the spot. */
export function checkStructure(panel: unknown): { problems: Problem[]; calls: Checker['calls'] } {
  const c = new Checker();
  c.panel(panel);
  return { problems: c.problems, calls: c.calls };
}

/** A set of verbs for every stored item, its structure alone. */
export function checkStoreVerbs(set: unknown): { problems: Problem[]; calls: Checker['calls'] } {
  const c = new Checker();
  if (!isRec(set)) c.fail('', 'must be { name, verbs }');
  else {
    const name = c.str(set, 'name', '', true);
    if (name !== undefined && !isKey(name)) c.fail('name', 'must be one segment: no dots, spaces, brackets or $');
    if (!Array.isArray(set.verbs) || set.verbs.length === 0) c.fail('verbs', 'must list at least one verb');
    else c.list(set.verbs, 'verbs', (x, a) => c.verb(x, a, STORE));
  }
  return { problems: c.problems, calls: c.calls };
}

// Each call becomes one line of `await tool[name](params)`, every placeholder a declared `any`, so the
// checker's line numbers lead back to the call. A cast would be refused by the checker's cast gate.
function source(v: unknown): string {
  if (typeof v === 'string') return wholeToken(v) ? '__placeholder' : JSON.stringify(v.startsWith('$$') ? v.slice(1) : v);
  if (Array.isArray(v)) return `[${v.map(source).join(', ')}]`;
  if (isRec(v)) return `{ ${Object.entries(v).map(([k, e]) => `${JSON.stringify(k)}: ${source(e)}`).join(', ')} }`;
  return JSON.stringify(v);
}

async function checkTypes(index: ToolTypeIndex, calls: Checker['calls']): Promise<{ typed: boolean; errors: Problem[] }> {
  if (calls.length === 0) return { typed: false, errors: [] };
  const header = ['declare const __placeholder: any;', 'export async function __panel(): Promise<void> {'];
  const lines = calls.map(c => `  await tool[${JSON.stringify(c.tool)}](${source(c.params)});`);
  const report = await index.check([...header, ...lines, '}'].join('\n'));
  const errors = report.diagnostics.map(d => {
    const call = d.line !== undefined ? calls[d.line - header.length - 1] : undefined;
    return { at: call?.at ?? '', message: `${d.label}: ${d.message}` };
  });
  if (report.omitted) errors.push({ at: '', message: `and ${report.omitted.count} more type errors` });
  return { typed: report.checked, errors };
}

/** A call to a tool not registered now cannot be type-checked: it is reported, but does not fail the check,
 *  since a panel may describe a plugin loaded later. */
export async function checkPanel(panel: unknown, index: ToolTypeIndex | undefined, known: (tool: string) => boolean): Promise<CheckReport> {
  const { problems, calls } = checkStructure(panel);
  if (problems.length > 0 || !index) return { ok: problems.length === 0, typed: false, problems };
  const unknown = calls.filter(c => !known(c.tool));
  const { typed, errors } = await checkTypes(index, calls.filter(c => known(c.tool)));
  const notes = unknown.map(c => ({ at: c.at, message: `tool ${JSON.stringify(c.tool)} is not registered now, so this call was not type-checked` }));
  return { ok: errors.length === 0, typed, problems: [...errors, ...notes] };
}
