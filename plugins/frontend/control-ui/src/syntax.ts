import { StoreQueryError, type Filter } from '@matatbread/matbot-plugin-api';
import { compileFilter, validateQuery } from '@matatbread/matbot-plugin-api/storage-base';
import type { Cond } from '@matatbread/matbot-control-ui-types';

// A description's string syntaxes (paths and placeholders) and its conditions, for the checker and for any frontend
// written in TypeScript.

export function resolve(value: unknown, path: string): unknown {
  if (path === '') return value;
  let v = value;
  for (const key of path.split('.')) {
    if (v === null || typeof v !== 'object') return undefined;
    v = (v as Record<string, unknown>)[key];
  }
  return v;
}

export function validPath(path: string): boolean {
  return path === '' || path.split('.').every(k => k !== '' && !/[[\]\s$]/.test(k));
}

// A condition's value may be one of these: what the frontend knows without a row.
export const COND_TOKENS: ReadonlySet<TokenName> = new Set(['runtime', 'session', 'profile']);

type Leaf = Exclude<Filter, { op: 'and' | 'or' | 'not' }>;

// Each `value` with its placeholder bound, or undefined when one has nothing to bind.
export function bindCond(f: Filter, b: Bindings): Filter | undefined {
  switch (f.op) {
    case 'and': case 'or': {
      const clauses = f.clauses.map(c => bindCond(c, b));
      return clauses.every(c => c !== undefined) ? { op: f.op, clauses: clauses as Filter[] } : undefined;
    }
    case 'not': { const clause = bindCond(f.clause, b); return clause && { op: 'not', clause }; }
    default: {
      const one = (v: unknown): unknown => {
        if (typeof v !== 'string') return v;
        const t = wholeToken(v);
        return t ? bound(t, b) : v.startsWith('$$') ? v.slice(1) : v;
      };
      const value = Array.isArray(f.value) ? f.value.map(one) : one(f.value);
      if (value === undefined || value === null || (Array.isArray(value) && value.some(v => v === undefined || v === null))) return undefined;
      return { ...f, value } as Leaf;
    }
  }
}

/** Why `cond` is not a condition, `at` naming where in it; undefined when it is one. Its values may hold only
 *  the placeholders known without a row unless `anyToken`, where the caller checks them against its own scope. */
export function condProblem(cond: unknown, at: string, anyToken = false): { at: string; message: string } | undefined {
  try { validateQuery({ where: cond as Filter }); }
  catch (e) {
    if (!(e instanceof StoreQueryError)) throw e;
    return { at: at + e.pointer.replace(/^\/where/, '').replace(/\//g, '.'), message: e.message };
  }
  if (anyToken) return undefined;
  const stray = (f: Filter, here: string): { at: string; message: string } | undefined => {
    switch (f.op) {
      case 'and': case 'or': for (const [i, c] of f.clauses.entries()) { const p = stray(c, `${here}.clauses.${i}`); if (p) return p; } return undefined;
      case 'not': return stray(f.clause, `${here}.clause`);
      default: {
        const bad = (Array.isArray(f.value) ? f.value : [f.value]).find(v => {
          if (typeof v !== 'string' || !v.startsWith('$') || v.startsWith('$$')) return false;
          const t = wholeToken(v);
          return !t || !COND_TOKENS.has(t.name);
        });
        return bad === undefined ? undefined
          : { at: `${here}.value`, message: `${JSON.stringify(bad)}: a condition's value may be $runtime, $session or $profile, the placeholders known without a row` };
      }
    }
  };
  return stray(cond as Filter, at);
}

/** Whether a row satisfies the condition. One whose placeholder has nothing to bind does not hold. */
export function holds(row: unknown, cond: Cond | undefined, b: Bindings = {}): boolean {
  if (cond === undefined) return true;
  const f = bindCond(cond, b);
  return f !== undefined && compileFilter(f)(row);
}

export interface Bindings {
  selected?: string;
  row?:      unknown;
  session?:  string;
  profile?:  string;
  visible?:  string[];
  input?:    Record<string, string>;
  runtime?:  string;
  key?:      string | null;
  rows?:     string[];
  store?:    { namespace: string; id: string };
}

export type TokenName = 'selected' | 'row' | 'session' | 'profile' | 'runtime' | 'visible' | 'input' | 'key' | 'rows' | 'store';

export interface Token { name: TokenName; path?: string }

const TOKEN = /\$(\$|selected|session|profile|runtime|visible|key|rows|row\.[\w-]+(?:\.[\w-]+)*|input\.[\w-]+|store\.(?:namespace|id)\b)/g;
const WHOLE = new RegExp(`^${TOKEN.source}$`);

function token(body: string): Token {
  if (body.startsWith('row.'))   return { name: 'row',   path: body.slice(4) };
  if (body.startsWith('input.')) return { name: 'input', path: body.slice(6) };
  if (body.startsWith('store.')) return { name: 'store', path: body.slice(6) };
  return { name: body as TokenName };
}

/** The tokens in `text`, and each `$` that begins none. */
export function scan(text: string): { tokens: Token[]; stray: string[] } {
  const tokens: Token[] = [];
  const rest = text.replace(TOKEN, (_, body: string) => {
    if (body !== '$') tokens.push(token(body));
    return '';
  });
  const stray = rest.match(/\$\w*/g) ?? [];
  return { tokens, stray };
}

/** A whole-value placeholder in a call's params, or undefined for a literal. */
export function wholeToken(value: string): Token | undefined {
  const m = WHOLE.exec(value);
  return m && m[1] !== '$' ? token(m[1]!) : undefined;
}

function bound(t: Token, b: Bindings): unknown {
  switch (t.name) {
    case 'selected': return b.selected;
    case 'row':      return resolve(b.row, t.path ?? '');
    case 'session':  return b.session;
    case 'profile':  return b.profile;
    case 'runtime':  return b.runtime;
    case 'visible':  return b.visible;
    case 'input':    return b.input?.[t.path ?? ''];
    case 'key':      return b.key;
    case 'rows':     return b.rows;
    case 'store':    return b.store?.[t.path as 'namespace' | 'id'];
    default:         return undefined;
  }
}

/** A call's params with each whole-value placeholder replaced, keeping the value's type. */
export function bindParams(value: unknown, b: Bindings): unknown {
  if (typeof value === 'string') {
    const t = wholeToken(value);
    if (t) return bound(t, b);
    return value.startsWith('$$') ? value.slice(1) : value;
  }
  if (Array.isArray(value)) return value.map(v => bindParams(v, b));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bindParams(v, b)]));
  }
  return value;
}

/** A prompt with each placeholder inserted as a JSON literal: a stored name is data, never an instruction. */
export function bindPrompt(text: string, b: Bindings): string {
  return text.replace(TOKEN, (_, body: string) => body === '$' ? '$' : JSON.stringify(bound(token(body), b) ?? null));
}
