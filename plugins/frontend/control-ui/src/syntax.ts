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

export function parseCond(cond: string): ParsedCond | undefined {
  const eq = cond.indexOf('=');
  if (eq >= 0) {
    const path = cond.slice(0, eq);
    return path !== '' && validPath(path) ? { path, negate: false, equals: cond.slice(eq + 1) } : undefined;
  }
  const negate = cond.startsWith('!');
  const path = negate ? cond.slice(1) : cond;
  return path !== '' && validPath(path) ? { path, negate } : undefined;
}

export function holds(row: unknown, cond: string | undefined): boolean {
  if (cond === undefined) return true;
  const c = parseCond(cond);
  if (!c) return false;
  const v = resolve(row, c.path);
  if (c.equals !== undefined) return v !== undefined && v !== null && String(v) === c.equals;
  return c.negate ? !v : !!v;
}

export interface Bindings {
  selected?: string;
  row?:      unknown;
  session?:  string;
  profile?:  string;
  visible?:  string[];
  input?:    Record<string, string>;
}

export type TokenName = 'selected' | 'row' | 'session' | 'profile' | 'visible' | 'input';

export interface Token { name: TokenName; path?: string }

const TOKEN = /\$(\$|selected|session|profile|visible|row\.[\w-]+(?:\.[\w-]+)*|input\.[\w-]+)/g;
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
    case 'visible':  return b.visible;
    case 'input':    return b.input?.[t.path ?? ''];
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
