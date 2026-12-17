// The three string syntaxes of a description, for the checker and for any frontend written in TypeScript.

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

export interface ParsedCond { path: string; negate: boolean; equals?: string }

// A condition's value may be one of these: what the frontend knows without a row.
export const COND_TOKENS: ReadonlySet<TokenName> = new Set(['runtime', 'session', 'profile']);

export function parseCond(cond: string): ParsedCond | undefined {
  const negate = cond.startsWith('!');
  const body = negate ? cond.slice(1) : cond;
  const eq = body.indexOf('=');
  const path = eq >= 0 ? body.slice(0, eq) : body;
  if (path === '' || !validPath(path)) return undefined;
  if (eq < 0) return { path, negate };
  const equals = body.slice(eq + 1);
  if (equals.startsWith('$') && !equals.startsWith('$$')) {
    const t = wholeToken(equals);
    if (!t || !COND_TOKENS.has(t.name)) return undefined;
  }
  return { path, negate, equals };
}

/** `path=value` is string equality, or membership when the path holds an array. */
export function holds(row: unknown, cond: string | undefined, b: Bindings = {}): boolean {
  if (cond === undefined) return true;
  const c = parseCond(cond);
  if (!c) return false;
  const v = resolve(row, c.path);
  if (c.equals === undefined) return c.negate ? !v : !!v;
  const t = wholeToken(c.equals);
  const want = t ? bound(t, b) : c.equals.startsWith('$$') ? c.equals.slice(1) : c.equals;
  const match = want !== undefined && want !== null
    && (Array.isArray(v) ? v.some(e => String(e) === String(want)) : v !== undefined && v !== null && String(v) === String(want));
  return c.negate ? !match : match;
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
}

export type TokenName = 'selected' | 'row' | 'session' | 'profile' | 'runtime' | 'visible' | 'input' | 'key' | 'rows';

export interface Token { name: TokenName; path?: string }

const TOKEN = /\$(\$|selected|session|profile|runtime|visible|key|rows|row\.[\w-]+(?:\.[\w-]+)*|input\.[\w-]+)/g;
const WHOLE = new RegExp(`^${TOKEN.source}$`);

function token(body: string): Token {
  if (body.startsWith('row.'))   return { name: 'row',   path: body.slice(4) };
  if (body.startsWith('input.')) return { name: 'input', path: body.slice(6) };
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
