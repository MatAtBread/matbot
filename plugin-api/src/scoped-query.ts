import type { FileMetaData, FileStore } from './types/files.js';
import { type Filter, type QueryResult, type StoreQuery } from './store-query.js';
import { isStoreQueryError } from './errors.js';

export const SCOPED_QUERY_DEFAULT_LIMIT = 50;
export const SCOPED_QUERY_MAX_LIMIT     = 500;

/** The {@link Filter} grammar as a tool's description states it to a model, unindented. */
export const FILTER_GRAMMAR = [
  'type Filter =',
  "  | { op: 'eq' | 'neq'; field; value: string | number | boolean }",
  "  | { op: 'lt' | 'lte' | 'gt' | 'gte'; field; value: string | number }",
  "  | { op: 'in' | 'nin'; field; value: (string | number | boolean)[] }",
  "  | { op: 'exists'; field; value: boolean }   // true: present and not null; false: absent or null",
  "  | { op: 'stringContains' | 'stringStartsWith'; field; value: string }",
  "  | { op: 'stringMatches'; field; value: string }   // JS RegExp source, u flag, unanchored: use ^ and $",
  "  | { op: 'arrayContains'; field; value: string | number | boolean }   // an element of an array field",
  "  | { op: 'and' | 'or'; clauses: Filter[] } | { op: 'not'; clause: Filter };",
  '// field: one key, or an array of keys for a nested one ("a.b" is the key named "a.b").',
  '// Comparisons are type-strict (5 is not "5") and case-sensitive; a null or absent field matches only',
  "// { op: 'exists', value: false }, so never compare to null.",
].join('\n');

/** What {@link queryFileNamespace} does with `sort`, `limit` and `cursor`, as a description states it. */
export const SCOPED_QUERY_PAGING =
  `Newest first by default; limit ${SCOPED_QUERY_DEFAULT_LIMIT} by default, at most ${SCOPED_QUERY_MAX_LIMIT}, and 0 ` +
  'returns only the count. Returns { items, total, cursor? }: send the cursor back alone for the next page.';

/**
 * A model's query over the files of one namespace, as a tool answers it: the namespace is ANDed in, newest
 * first unless it sorts, and a page of at most {@link SCOPED_QUERY_MAX_LIMIT}. What is wrong with the query
 * comes back as `refused`, for the tool to report as `invalid`; any other failure is thrown.
 */
export async function queryFileNamespace(
  files: FileStore, namespace: string, asked: StoreQuery,
): Promise<QueryResult<FileMetaData> | { refused: string }> {
  const limit = asked.limit ?? SCOPED_QUERY_DEFAULT_LIMIT;
  if (!(Number.isInteger(limit) && limit >= 0 && limit <= SCOPED_QUERY_MAX_LIMIT)) {
    return { refused: `"limit" is a whole number from 0 to ${SCOPED_QUERY_MAX_LIMIT}; got ${JSON.stringify(limit)}.` };
  }
  // A cursor carries its whole query, the namespace clause included, and the store ignores anything beside
  // it. Any other key is passed on, for the store to refuse by name.
  const scope: Filter = { op: 'eq', field: 'namespace', value: namespace };
  const q: StoreQuery = asked.cursor !== undefined ? { ...asked } : {
    ...asked,
    where: asked.where !== undefined ? { op: 'and', clauses: [scope, asked.where] } : scope,
    sort:  asked.sort ?? [{ field: 'createdAt', dir: 'desc' }],
    limit,
  };
  try {
    return await files.query(q);
  } catch (e) {
    if (!isStoreQueryError(e)) throw e;
    // Pointed at the caller's own filter, not the clause it was wrapped in.
    return { refused: `${e.message} (at ${e.pointer.replace(/^\/where\/clauses\/1(?=\/|$)/, '/where')}).` };
  }
}
