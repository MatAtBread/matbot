import { type Filter, type SortSpec, type StoreQuery } from '../../store-query.js';
import { storeQueryError } from '../../errors.js';
import { validateQuery } from './validate.js';

// Everything needed to reproduce the next page deterministically: the query, its sort, the page
// size, and the position. The cursor is opaque and self-contained — a caller pages by sending only
// a previous result's cursor back. The in-memory reference backend carries the literal query and an
// offset; a pushdown backend would carry its own keyset under the same opaque contract.
export interface PageState {
  where?:  Filter;
  sort?:   SortSpec[];
  limit?:  number;
  offset:  number;
}

export function encodeCursor(state: PageState): string {
  return JSON.stringify(state);
}

export function decodeCursor(cursor: string): PageState {
  let parsed: unknown;
  try { parsed = JSON.parse(cursor); } catch { parsed = undefined; }
  const offset = (parsed as { offset?: unknown } | undefined)?.offset;
  if (parsed === null || typeof parsed !== 'object' || typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0)
    throw storeQueryError('unreadable cursor — pass back a cursor from a previous result verbatim', '/cursor', 'MALFORMED');
  return parsed as PageState;
}

/**
 * The page `q` asks for: a fresh query's, from the start, or the one its cursor carries, which fully
 * determines it (anything passed beside a cursor is ignored). The RAW query is validated first, so an unknown
 * top-level key is reported rather than dropped, and a decoded cursor again, being untrusted input.
 */
export function resolvePage(q: StoreQuery): PageState {
  validateQuery(q);
  if (q.cursor === undefined) return { offset: 0, ...queryOf(q) };
  const page = decodeCursor(q.cursor);
  validateQuery(queryOf(page));
  return page;
}

function queryOf(p: StoreQuery | PageState): Pick<PageState, 'where' | 'sort' | 'limit'> {
  return {
    ...(p.where !== undefined ? { where: p.where } : {}),
    ...(p.sort  !== undefined ? { sort:  p.sort  } : {}),
    ...(p.limit !== undefined ? { limit: p.limit } : {}),
  };
}
