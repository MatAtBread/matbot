import { ItemChangeKind, PLUGIN_API_VERSION, StoreQueryError, tryCurrentPrincipal } from '@matatbread/matbot-plugin-api';
import type {
  FileMetaData, Filter, MatbotMachine, MatbotPluginSpec, SortSpec, StoreQuery, Tool, ToolContext, ToolContract, ToolExecutor,
  ToolResultOf,
} from '@matatbread/matbot-plugin-api';
import { describeMedia } from './panel.js';

export { mediaPanel } from './panel.js';

export interface MediaFile {
  id:         string;
  // What the file store finds it by, as for any file: so a reader opens it without knowing how media is kept.
  namespace?: string;
  name:       string;
  mimeType:   string;
  size:       number;
  createdAt:  string;
  sessionId?: string;
  messageId?: string;
  allowed?:   boolean;
  originalName?: string;
}

export interface MediaQuery {
  where?:  Filter;
  sort?:   SortSpec[];
  limit?:  number;
  cursor?: string;
}

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    media_action:
      | ToolContract<{ items: MediaFile[]; total?: number; cursor?: string }, { action: 'query' } & MediaQuery>
      | ToolContract<{ id: string }, { action: 'delete'; id: string }>;                                         // the removed id
  }
}

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT     = 500;

// Where core writes what a person attached: a name by convention, like a store's.
const MEDIA_NAMESPACE = 'session-media';
const NEWEST_FIRST: SortSpec[] = [{ field: 'createdAt', dir: 'desc' }];

// What the person called it is `originalName`; `name` is the store's key, which is the id on every backend.
function describe(m: FileMetaData): MediaFile {
  return {
    id: m.id, name: m.name, mimeType: m.mimeType, size: m.size, createdAt: m.createdAt,
    ...(m.namespace !== undefined ? { namespace: m.namespace } : {}),
    ...(m.sessionId !== undefined ? { sessionId: m.sessionId } : {}),
    ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
    ...(m.allowed   !== undefined ? { allowed:   m.allowed   } : {}),
    ...(m.originalName !== undefined ? { originalName: m.originalName } : {}),
  };
}

// The caller's filter is the second clause of the one the store is asked, so a refusal is pointed back at the
// filter as they wrote it.
const refusal = (e: StoreQueryError): string =>
  `${e.message} (at ${e.pointer.replace(/^\/where\/clauses\/1(?=\/|$)/, '/where')}).`;

export function createMediaActionTool(services: MatbotMachine): Tool<ToolResultOf<'media_action'>> {
  const executor: ToolExecutor<ToolResultOf<'media_action'>> = {
    async *execute(input: unknown, _ctx: ToolContext) {
      const { action, ...rest } = (input ?? {}) as { action?: unknown } & Record<string, unknown>;
      if (action !== 'query' && action !== 'delete') {
        yield { type: 'error', message: `Unknown action "${String(action)}". Expected: query, delete.`, failure: 'invalid' };
        return;
      }
      const store = services.FileStore;
      if (action === 'delete') {
        const { id } = rest as { id?: unknown };
        if (typeof id !== 'string' || id === '') {
          yield { type: 'error', message: 'action "delete" requires "id", a media file\'s id.', failure: 'invalid' };
          return;
        }
        // The store holds more than media, and an id names any file in it: only one in the media namespace is
        // this tool's to remove. Anything else is reported as not found, as a missing one is.
        const handle = await store.get(id);
        if (handle === null || handle.namespace !== MEDIA_NAMESPACE) {
          yield { type: 'error', message: `No session media file has the id "${id}".`, failure: 'invalid' };
          return;
        }
        await store.delete(id);
        const principal = tryCurrentPrincipal();
        services.Notifier.notify({
          kind: ItemChangeKind, source: 'media', operation: 'deleted', namespace: 'files', id,
          detail: { namespace: MEDIA_NAMESPACE, name: handle.name },
          ...(principal !== undefined ? { principal } : {}),
        });
        yield { type: 'result', value: { id } };
        return;
      }
      const asked = rest as StoreQuery;
      const limit = asked.limit ?? DEFAULT_LIMIT;
      if (!(Number.isInteger(limit) && limit >= 0 && limit <= MAX_LIMIT)) {
        yield { type: 'error', message: `"limit" is a whole number from 0 to ${MAX_LIMIT}; got ${JSON.stringify(limit)}.`, failure: 'invalid' };
        return;
      }

      // A cursor carries its whole query, the namespace clause included, and the store ignores anything beside
      // it. Any other key is passed on, for the store to refuse by name.
      const media: Filter = { op: 'eq', field: 'namespace', value: MEDIA_NAMESPACE };
      const q: StoreQuery = asked.cursor !== undefined ? { ...asked } : {
        ...asked,
        where: asked.where !== undefined ? { op: 'and', clauses: [media, asked.where] } : media,
        sort:  asked.sort ?? NEWEST_FIRST,
        limit,
      };
      try {
        const result = await store.query(q);
        yield {
          type: 'result',
          value: {
            items: result.items.map(describe),
            ...(result.total  !== undefined ? { total:  result.total }  : {}),
            ...(result.cursor !== undefined ? { cursor: result.cursor } : {}),
          },
        };
      } catch (e) {
        if (!(e instanceof StoreQueryError)) throw e;
        yield { type: 'error', message: refusal(e), failure: 'invalid' };
      }
    },
  };

  return {
    name: 'media_action',
    description:
`Query session media: the files people attached to their messages, across every session in your storage.
Workspace files are not session media and are never found here.

  query — a store query over each file's metadata; every key is optional, and with none you get the newest files.
    where    a filter (below). Fields: id, originalName, mimeType, size (bytes), createdAt, sessionId, messageId,
             allowed.
    sort     [{ field, dir: "asc" | "desc" }]; default newest first ([{ field: "createdAt", dir: "desc" }]).
    limit    how many to return (default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}); 0 returns only the count.
    cursor   a previous result's cursor, sent alone, for the next page.

  type Filter =
    | { op: 'eq' | 'neq'; field; value: string | number | boolean }
    | { op: 'lt' | 'lte' | 'gt' | 'gte'; field; value: string | number }
    | { op: 'in' | 'nin'; field; value: (string | number | boolean)[] }
    | { op: 'exists'; field; value: boolean }
    | { op: 'stringContains' | 'stringStartsWith'; field; value: string }
    | { op: 'stringMatches'; field; value: string }   // JS RegExp source, u flag, unanchored: use ^ and $
    | { op: 'and' | 'or'; clauses: Filter[] } | { op: 'not'; clause: Filter };

  Comparisons are type-strict and case-sensitive; an absent field matches only { op: 'exists', value: false }.
  Any image: { op: 'stringStartsWith', field: 'mimeType', value: 'image/' }. createdAt is an ISO 8601 UTC
  date-time, compared as a string, so a date alone sorts before every time on it: "on 1 December" is
  gte "2026-12-01" and lt "2026-12-02".

Returns { items, total, cursor? }: total is how many matched, items a page of them, each
{ id, originalName?, mimeType, size, createdAt, sessionId?, messageId?, allowed? }. originalName is what the
person called the file (absent for files stored before it was kept). A file is stored once and never changed,
so createdAt is also when it was last modified. sessionId is the session the file was attached in; a message
carrying it may since have moved to another session, or been removed.

  delete — { id }: removes one media file for good. A message that attached it keeps its reference, which from
    then on reaches the model as a note naming the file, not its contents. Returns { id }.`,
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['query', 'delete'] },
        id:     { type: 'string', description: 'delete: the media file\'s id.' },
        where:  { type: 'object', description: 'A filter over the files\' metadata; see the description.' },
        sort:   { type: 'array', items: { type: 'object' }, description: 'Default newest first.' },
        limit:  { type: 'number', description: `Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}; 0 counts only.` },
        cursor: { type: 'string', description: 'A previous result\'s cursor, sent alone.' },
      },
    },
    executor,
  };
}

let withdrawPanel: (() => void) | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services) {
    services.tools.register(createMediaActionTool(services));
    withdrawPanel = describeMedia(services);
  },
  async teardown() {
    withdrawPanel?.();
  },
};
