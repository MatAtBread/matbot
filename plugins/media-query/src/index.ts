import {
  FILTER_GRAMMAR, ItemChangeKind, PLUGIN_API_VERSION, SCOPED_QUERY_DEFAULT_LIMIT, SCOPED_QUERY_MAX_LIMIT, SCOPED_QUERY_PAGING,
  queryFileNamespace, tryCurrentPrincipal,
} from '@matatbread/matbot-plugin-api';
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

// Where core writes what a person attached: a name by convention, like a store's.
const MEDIA_NAMESPACE = 'session-media';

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
      const found = await queryFileNamespace(store, MEDIA_NAMESPACE, rest as StoreQuery);
      if ('refused' in found) { yield { type: 'error', message: found.refused, failure: 'invalid' }; return; }
      yield {
        type: 'result',
        value: {
          items: found.items.map(describe),
          ...(found.total  !== undefined ? { total:  found.total }  : {}),
          ...(found.cursor !== undefined ? { cursor: found.cursor } : {}),
        },
      };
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
    sort     [{ field, dir: "asc" | "desc" }].
    limit, cursor: ${SCOPED_QUERY_PAGING}

${FILTER_GRAMMAR.replace(/^/gm, '  ')}

  Any image: { op: 'stringStartsWith', field: 'mimeType', value: 'image/' }. createdAt is an ISO 8601 UTC
  date-time, compared as a string, so a date alone sorts before every time on it: "on 1 December" is
  gte "2026-12-01" and lt "2026-12-02".

In a result, total is how many matched and items a page of them, each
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
        limit:  { type: 'number', description: `Default ${SCOPED_QUERY_DEFAULT_LIMIT}, at most ${SCOPED_QUERY_MAX_LIMIT}; 0 counts only.` },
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
    withdrawPanel = undefined;
  },
};
