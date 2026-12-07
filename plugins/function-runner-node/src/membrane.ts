import { toolProxyKind } from '@matatbread/matbot-plugin-api';

/**
 * How a value crosses between the main thread and a body's worker. A structured clone copies data, but a
 * body is handed live things too — its `tool` proxy, `toolInContext`, `context.progress`, an `AbortSignal` —
 * and hands some back (a signal passed to `toolInContext`). Each of those is LENT: the side that owns it
 * keeps it under a number, and the other side gets a stand-in that sends a message instead. Everything else
 * is copied, with JSON's idea of what survives (a function in a result is dropped, a `URL` becomes its
 * `href`), because what crosses was always going to become JSON: a tool's params and result, a body's
 * result in the transcript.
 *
 * Errors are rebuilt with their own properties, which a clone drops: `failure`, `code`, a script's
 * `stdout`/`stderr` are what a caller decides on.
 *
 * A node is tagged with a key no JSON a model writes contains (a NUL), and an object that does hold that key
 * is carried as an entry list, so data can never be read as a tag.
 */

const TAG = '\u0000matbot';

type Tagged =
  | { [TAG]: 'fn' | 'box' | 'tools'; id: number }
  | { [TAG]: 'signal'; id: number; aborted: boolean; reason?: unknown }
  | { [TAG]: 'error'; name: string; message: string; stack?: string; props?: unknown; cause?: unknown }
  | { [TAG]: 'obj'; entries: [string, unknown][] }
  | { [TAG]: 'map'; entries: unknown }
  | { [TAG]: 'set'; values: unknown };

export type LentKind = 'fn' | 'box' | 'tools' | 'signal';

/** What a side does with a live value it is sending. */
export interface Lender {
  /** Lend it under a number the other side will name it by. */
  lend(value: object, kind: LentKind): number;
  /** What a function that is not a tool box becomes: lent, dropped as JSON drops it, or refused. */
  readonly functions: 'lend' | 'drop' | 'refuse';
}

/** What a side does with a number the other side lent it. */
export interface Borrower {
  borrow(id: number, kind: 'fn' | 'box' | 'tools'): unknown;
  signal(id: number, aborted: boolean, reason: unknown): AbortSignal;
}

/** A value that cannot be sent: said in terms a body's author can act on. */
export class CannotCross extends Error {}

export function encode(value: unknown, lender: Lender): unknown {
  return enc(value, lender, new Set());
}

function enc(value: unknown, lender: Lender, path: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case 'string': case 'number': case 'boolean': case 'bigint': return value;
    case 'symbol': return undefined;
    case 'function': {
      if (toolProxyKind(value) === 'box') return { [TAG]: 'box', id: lender.lend(value, 'box') };
      if (lender.functions === 'lend') return { [TAG]: 'fn', id: lender.lend(value, 'fn') };
      if (lender.functions === 'drop') return undefined;
      throw new CannotCross(`a function cannot be passed here (${value.name || 'anonymous'}): only data, and signals, can be.`);
    }
    default: break;
  }
  const obj = value as object;
  if (toolProxyKind(obj) === 'proxy') return { [TAG]: 'tools', id: lender.lend(obj, 'tools') };
  if (obj instanceof AbortSignal) {
    return { [TAG]: 'signal', id: lender.lend(obj, 'signal'), aborted: obj.aborted, ...(obj.aborted ? { reason: enc(obj.reason, dropping(lender), path) } : {}) };
  }
  if (path.has(obj)) throw new CannotCross('a value that contains itself cannot be passed here.');
  path.add(obj);
  try {
    if (obj instanceof Error) {
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(obj)) if (k !== 'message' && k !== 'stack') props[k] = (obj as unknown as Record<string, unknown>)[k];
      const cause = (obj as { cause?: unknown }).cause;
      return {
        [TAG]: 'error', name: obj.name, message: obj.message,
        ...(typeof obj.stack === 'string' ? { stack: obj.stack } : {}),
        ...(Object.keys(props).length > 0 ? { props: enc(props, dropping(lender), path) } : {}),
        ...(cause !== undefined ? { cause: enc(cause, dropping(lender), path) } : {}),
      };
    }
    if (Array.isArray(obj)) return obj.map(v => enc(v, lender, path));
    if (obj instanceof Date || obj instanceof RegExp || obj instanceof ArrayBuffer || ArrayBuffer.isView(obj)) return obj;
    if (obj instanceof URL) return obj.href;
    if (obj instanceof Map) return { [TAG]: 'map', entries: [...obj].map(e => enc(e, lender, path)) };
    if (obj instanceof Set) return { [TAG]: 'set', values: [...obj].map(v => enc(v, lender, path)) };
    // A plain object, or any other: its own enumerable properties, as JSON would read it.
    const keys = Object.keys(obj);
    if (keys.includes(TAG)) {
      return { [TAG]: 'obj', entries: keys.map(k => [k, enc((obj as Record<string, unknown>)[k], lender, path)]) };
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = enc((obj as Record<string, unknown>)[k], lender, path);
    return out;
  } finally {
    path.delete(obj);
  }
}

// For what can only be data (an error's own properties, an abort reason): a function there is dropped.
function dropping(lender: Lender): Lender {
  return { lend: (v, k) => lender.lend(v, k), functions: 'drop' };
}

export function decode(value: unknown, borrower: Borrower): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => decode(v, borrower));
  if (value instanceof Date || value instanceof RegExp || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value;
  const node = value as Partial<Tagged> & Record<string, unknown>;
  const tag = node[TAG];
  if (tag === undefined) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(node)) out[k] = decode(node[k], borrower);
    return out;
  }
  const t = node as Tagged;
  switch (t[TAG]) {
    case 'fn': case 'box': case 'tools': return borrower.borrow(t.id, t[TAG]);
    case 'signal': return borrower.signal(t.id, t.aborted, decode(t.reason, borrower));
    case 'error': {
      const e = new Error(t.message);
      e.name = t.name;
      if (t.stack !== undefined) e.stack = t.stack;
      if (t.props !== undefined) Object.assign(e, decode(t.props, borrower));
      if (t.cause !== undefined) Object.defineProperty(e, 'cause', { value: decode(t.cause, borrower), writable: true, configurable: true });
      return e;
    }
    case 'obj': return Object.fromEntries(t.entries.map(([k, v]) => [k, decode(v, borrower)]));
    case 'map': return new Map(decode(t.entries, borrower) as [unknown, unknown][]);
    case 'set': return new Set(decode(t.values, borrower) as unknown[]);
    default: return undefined;
  }
}
