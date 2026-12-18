import type {
  FileHandle, FileMetaData, FilePutOptions, Filter, MediaStore, SortSpec, StoreQuery, Tool, ToolExecutor, ToolContext, ToolContract,
  ToolResultOf, MatbotPluginSpec, MatbotMachine, MimeType,
} from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, StoreQueryError, tryCurrentPrincipal, ItemChangeKind, collectBytes, decodeBase64, encodeBase64, findAttachment, listAttachments, textOf } from '@matatbread/matbot-plugin-api';
import { describeFiles } from './panel.js';

export { filesPanel } from './panel.js';

// Set in setup(); announces this tool's own writes and deletes. A file store's `watch` may also see a
// write (the filesystem one does) — a duplicate notification is harmless, since a consumer re-queries
// rather than applying a delta — but a DELETE is announced here or nowhere: the filesystem watch cannot
// express one, and a backend need not implement watch at all. No-op before setup.
let announceFile: (id: string, operation: 'saved' | 'deleted', name: string) => void = () => {};
let withdrawPanel: (() => void) | undefined;

// Where what a person attached is kept, which is not this tool's own store. Read per call, as it is swapped.
let mediaStore: () => MediaStore | undefined = () => undefined;

// The session a write is credited to, kept as the file's `sessionId` so a frontend can ask for a session's
// files. A file is replaced by name, so it is the LAST session to write it. A background run's own session is
// a throwaway nobody reads, so its writes go to the conversation it reports to, if any. A call with no
// conversation behind it (the HTTP tool door) is made on a session holding no messages, where a call from a
// turn always has at least the request; such a write is credited to none.
let writerSession: (ctx: ToolContext) => string | undefined = ctx => ctx.session.messages.length > 0 ? ctx.session.id : undefined;

/** A workspace file as `list` and `query` report it: its metadata, less what is the same for every one. */
export interface WorkspaceFile {
  name:          string;
  size:          number;
  mimeType:      string;
  createdAt:     string;
  sessionId?:    string;
  originalName?: string;
}

export interface WorkspaceQuery {
  where?:  Filter;
  sort?:   SortSpec[];
  limit?:  number;
  cursor?: string;
}

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    // One arm per action: a caller of `invokeTool(machine, 'workspace_action', { action: '…' })` gets the
    // matching result narrowed by the `action` it passed (see ToolContract / the multi-action note on ToolContracts).
    workspace_action:
      | ToolContract<string,                                { action: 'read';   name: string; encoding?: 'utf8' | 'base64' }>              // file contents (utf8 or base64)
      | ToolContract<{ name: string; mimeType: string; bytes: number }, { action: 'show'; name: string }>                                  // what was put in front of the model — metadata only; the bytes went to its eyes, not here
      | ToolContract<{ name: string; bytes: number; fileId: string }, { action: 'write'; name: string; content: string; encoding?: 'utf8' | 'base64' }>  // stored name, byte count and the store id it was minted under
      | ToolContract<{ name: string; bytes: number; fileId: string }, { action: 'copy'; from: string; name: string }>                      // as write: the stored name, byte count and store id
      | ToolContract<WorkspaceFile[],                       { action: 'list';   prefix?: string }>                                         // every matching file, by name
      | ToolContract<{ items: WorkspaceFile[]; total?: number; cursor?: string }, { action: 'query' } & WorkspaceQuery>                     // a page of the files a store query matches
      | ToolContract<{ name: string },                      { action: 'delete'; name: string }>;                                          // the removed name
  }
}

const WORKSPACE_NS = 'workspace';
const IN_WORKSPACE: Filter = { op: 'eq', field: 'namespace', value: WORKSPACE_NS };

export const QUERY_DEFAULT_LIMIT = 50;
export const QUERY_MAX_LIMIT     = 500;

// The id, version and namespace are not reported: a file is addressed by name, a version is the store's, and
// the namespace is this one. `allowed` is always set by this tool.
function describe(m: FileMetaData): WorkspaceFile {
  return {
    name: m.name, size: m.size, mimeType: m.mimeType, createdAt: m.createdAt,
    ...(m.sessionId    !== undefined ? { sessionId:    m.sessionId }    : {}),
    ...(m.originalName !== undefined ? { originalName: m.originalName } : {}),
  };
}

// The caller's filter is the second clause of the one the store is asked, so a refusal is pointed back at the
// filter as they wrote it.
const refusal = (e: StoreQueryError): string =>
  `${e.message} (at ${e.pointer.replace(/^\/where\/clauses\/1(?=\/|$)/, '/where')}).`;

function putOptions(ctx: ToolContext): FilePutOptions {
  const sessionId = writerSession(ctx);
  return { namespace: WORKSPACE_NS, allowed: true, ...(sessionId !== undefined ? { sessionId } : {}) };
}

/**
 * Ceiling on one `show`. Tool media rides the outgoing copy for the REST OF THE TURN — it is re-sent on
 * every subsequent round — so the cost of showing something is paid once per round, not once. A refusal
 * here is visible (the model is told, and can pick something smaller); the alternative is invisible and
 * arrives as a bill.
 *
 * 8MB, the same number as `MEDIA_RESIDENCY_BYTES`, because it is the same question denominated the same
 * way: how many bytes may ride the outgoing copy. Reusing it rather than inventing a second number is
 * deliberate — and like that one, it is a first guess. One knob; measure before adding a second.
 */
const SHOW_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Which inline arm a stored file goes to the model as, or null if it must not go at all.
 *
 * Two refusals only, and neither is about capability: SVG is XML and `text/*` is prose or markup, and
 * for both `read` hands over the source, which is the more useful answer. Everything else — including a
 * type `MIME_MAP` never learned — is routed on the assumption that the endpoint takes it, and left to
 * the endpoint to reject.
 *
 * That way round because we hold no per-model mime capability table, so refusing here is guessing on the
 * model's behalf, and the guess was wrong in the obvious case: `MIME_MAP` had no audio extension at all,
 * so every workspace `.mp3` typed as `application/octet-stream`, `show` refused it, and the tool that
 * advertises audio sent the model to `read` — which hands back base64 it cannot hear. Being wrong the
 * other way is cheap: tool media is wire-only and dies with the turn.
 *
 * Contrast core's `armFor`, which MUST refuse an undecodable `image/*`. Not an inconsistency — a
 * different blast radius. There the refusal protects a PERSISTED `file-ref`, which resolves into every
 * subsequent outgoing copy and so fails every later turn too; here the worst case is one turn.
 */
function showArm(mimeType: string): 'image' | 'audio' | 'document' | null {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  if (base === 'image/svg+xml')     return null;
  if (base.startsWith('text/'))     return null;
  if (base.startsWith('image/'))    return 'image';
  if (base.startsWith('audio/'))    return 'audio';
  return 'document';
}

const OCTET_STREAM = 'application/octet-stream';

const MIME_MAP: Record<string, string> = {
  '.txt':  'text/plain; charset=utf-8',
  '.md':   'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.xml':  'application/xml; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.mp3':  'audio/mpeg',
  '.wav':  'audio/wav',
  '.m4a':  'audio/mp4',
  '.aac':  'audio/aac',
  '.ogg':  'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.pdf':  'application/pdf',
  '.zip':  'application/zip',
  '.sh':   'application/x-sh',
};

// Normalises to a flat store name. "." and empty segments drop out, so "./notes.md" and "notes.md"
// address the same file rather than two — names are stored verbatim, so leaving "." in forks the
// namespace on write. Returns null if a ".." segment would escape the workspace, "" for the root.
function normalise(input: string): string | null {
  const parts = input.replace(/\\/g, '/').split('/').filter(p => p && p !== '.');
  if (parts.some(p => p === '..')) return null;
  return parts.join('/');
}

// A single file must resolve to a non-empty name; the root addresses no file.
function safeName(input: string): string | null {
  return normalise(input) || null;
}

function mimeFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot !== -1 ? name.slice(dot).toLowerCase() : '';
  return MIME_MAP[ext] ?? OCTET_STREAM;
}

/**
 * The file `input` names: an attachment of this conversation, by the id the model is shown beside it, or a
 * workspace file. Only this session's attachments can be found, the id being an address within its messages.
 *
 * A name that is an attachment's and no file's is answered with the id, because the name is what a person
 * calls it and "not found" sends a model looking everywhere else for a file it has.
 */
async function openFile(input: string, ctx: ToolContext): Promise<{ name: string; handle: FileHandle } | { error: string }> {
  const attached = findAttachment(ctx.session.messages, input);
  if (attached !== undefined) {
    const handle = await mediaStore()?.get(attached.fileId) ?? null;
    return handle !== null ? { name: attached.name, handle }
      : { error: `The attachment "${attached.name}" is no longer stored.` };
  }
  const name = safeName(input);
  if (!name) return { error: `Invalid name "${input}": it must name a file inside the workspace.` };
  const handle = await ctx.files!.getByName(name, WORKSPACE_NS);
  if (handle !== null) return { name, handle };
  const ids = listAttachments(ctx.session.messages).filter(a => a.ref.name === input || a.ref.fileId === input).map(a => `"${a.id}"`);
  return { error: `File not found: "${name}"` + (ids.length > 0
    ? `. It is attached to this conversation, not in the workspace: use its attachment id, ${ids.join(' or ')}.` : '') };
}

// The precise per-action contract. JSON Schema can't express "content is required only for write"
// without an awkward oneOf the providers honour inconsistently, so the schema stays loose and the
// description below carries this TypeScript discriminated union — which LLMs read accurately — as
// the source of truth. The executor enforces it.
type WorkspaceInput =
  | { action: 'read';   name: string; encoding?: 'utf8' | 'base64' }
  | { action: 'show';   name: string }
  | { action: 'write';  name: string; content: string; encoding?: 'utf8' | 'base64' }
  | { action: 'copy';   from: string; name: string }
  | { action: 'list';   prefix?: string }
  | ({ action: 'query' } & WorkspaceQuery)
  | { action: 'delete'; name: string };

const workspaceExecutor: ToolExecutor<ToolResultOf<'workspace_action'>> = {
  async *execute(input: unknown, ctx: ToolContext) {
    const args = input as Partial<WorkspaceInput> & { action?: string };
    if (!ctx.files) { yield { type: 'error', message: 'No file store is configured for this session.' }; return; }

    switch (args.action) {
      case 'read': {
        const { name: inputName, encoding = 'utf8' } = args as Extract<WorkspaceInput, { action: 'read' }>;
        if (!inputName) { yield { type: 'error', message: 'action "read" requires "name".' }; return; }
        const opened = await openFile(inputName, ctx);
        if ('error' in opened) { yield { type: 'error', message: opened.error }; return; }
        const { handle } = opened;

        let bytes: Uint8Array;
        try {
          bytes = await collectBytes(handle.stream(ctx.signal));
        } catch (e) {
          yield { type: 'error', message: String(e) };
          return;
        }

        yield {
          type:  'result',
          value: encoding === 'base64' ? encodeBase64(bytes) : new TextDecoder().decode(bytes),
        };
        return;
      }

      // The pull half of matbot's media model: the model asks to LOOK at a stored file, and the bytes go
      // to its eyes rather than into the transcript. `read` cannot do this and never could — its result
      // is a string, so base64 there is 4/3 of the file persisted into the session document and re-sent
      // every round thereafter, for something the model still cannot see.
      case 'show': {
        const { name: inputName } = args as Extract<WorkspaceInput, { action: 'show' }>;
        if (!inputName) { yield { type: 'error', message: 'action "show" requires "name".' }; return; }
        const opened = await openFile(inputName, ctx);
        if ('error' in opened) { yield { type: 'error', message: opened.error }; return; }
        const { handle, name: safe } = opened;

        const arm = showArm(handle.mimeType);
        if (arm === null) {
          yield { type: 'error', message:
            `"${safe}" is ${handle.mimeType}, which is better read than shown. Use action "read" ` +
            `instead — for text, markup and SVG it gives you the source, which is what you want.` };
          return;
        }
        // Refused BEFORE the read: the size is on the handle, so there is no reason to pull 40MB into
        // memory to discover it was too big.
        if (handle.size > SHOW_MAX_BYTES) {
          yield { type: 'error', message:
            `"${safe}" is ${(handle.size / (1024 * 1024)).toFixed(1)}MB, over the ` +
            `${SHOW_MAX_BYTES / (1024 * 1024)}MB limit for one shown file. Shown media is re-sent on ` +
            `every subsequent round of this turn, so a large file is expensive repeatedly. Show a ` +
            `smaller version, or read it another way.` };
          return;
        }

        let bytes: Uint8Array;
        try {
          bytes = await collectBytes(handle.stream(ctx.signal));
        } catch (e) {
          yield { type: 'error', message: String(e) };
          return;
        }

        // Text by content, whatever its type says: shown, it would be re-sent in full on every round left in
        // the turn, and `read` gives the model the same characters once.
        if (arm === 'document' && textOf(bytes, handle.mimeType) !== null) {
          yield { type: 'error', message: `"${safe}" is text, so there is nothing to look at. Use action "read" instead.` };
          return;
        }

        // No magic-byte check here, unlike the submission boundary. There, a bad file persists as a
        // `file-ref` and fails EVERY later turn; here the media is wire-only and turn-scoped, so a
        // provider that rejects it costs this turn and nothing after it.
        const data = encodeBase64(bytes);
        yield { type: 'model-content', content: [arm === 'document'
          ? { type: 'document', data, mimeType: handle.mimeType as MimeType, name: safe }
          : { type: arm,        data, mimeType: handle.mimeType as MimeType }] };

        // Metadata only. The transcript records that the file was shown, never the bytes it showed —
        // which is what keeps a session from accumulating base64 as the model looks at things.
        yield { type: 'result', value: { name: safe, mimeType: handle.mimeType, bytes: handle.size } };
        return;
      }

      case 'write': {
        const { name: inputName, content, encoding = 'utf8' } = args as Extract<WorkspaceInput, { action: 'write' }>;
        if (!inputName) { yield { type: 'error', message: 'action "write" requires "name".' }; return; }
        if (content === undefined) { yield { type: 'error', message: 'action "write" requires "content".' }; return; }
        const safe = safeName(inputName);
        if (!safe) { yield { type: 'error', message: `Invalid name "${inputName}": it must name a file inside the workspace.` }; return; }

        const bytes = encoding === 'base64'
          ? decodeBase64(content)
          : new TextEncoder().encode(content);

        async function* makeStream(): AsyncIterable<Uint8Array> { yield bytes; }

        let handle;
        try {
          handle = await ctx.files.put(safe, mimeFromName(safe), makeStream(), putOptions(ctx));
        } catch (e) {
          yield { type: 'error', message: String(e) };
          return;
        }

        announceFile(handle.id, 'saved', safe);
        // `fileId` too: a caller that just uploaded had no way to address what it wrote except by
        // guessing the name back, which is not the same question once a backend partitions or renames.
        yield { type: 'result', value: { name: safe, bytes: handle.size, fileId: handle.id } };
        return;
      }

      // Server-side, so the bytes never pass through the model: keeping an attachment by `read` then `write`
      // would put the whole file in the transcript twice.
      case 'copy': {
        const { from, name: inputName } = args as Extract<WorkspaceInput, { action: 'copy' }>;
        if (!from)      { yield { type: 'error', message: 'action "copy" requires "from".' }; return; }
        if (!inputName) { yield { type: 'error', message: 'action "copy" requires "name".' }; return; }
        const safe = safeName(inputName);
        if (!safe) { yield { type: 'error', message: `Invalid name "${inputName}": it must name a file inside the workspace.` }; return; }
        const opened = await openFile(from, ctx);
        if ('error' in opened) { yield { type: 'error', message: opened.error }; return; }

        let handle;
        try {
          // Collected first: `from` and `name` may be one file, which a stream would truncate as it read.
          const bytes = await collectBytes(opened.handle.stream(ctx.signal));
          const typed = mimeFromName(safe);
          handle = await ctx.files.put(safe, typed === OCTET_STREAM ? opened.handle.mimeType : typed,
            (async function* () { yield bytes; })(), putOptions(ctx));
        } catch (e) {
          yield { type: 'error', message: String(e) };
          return;
        }

        announceFile(handle.id, 'saved', safe);
        yield { type: 'result', value: { name: safe, bytes: handle.size, fileId: handle.id } };
        return;
      }

      case 'list': {
        const { prefix: inputPrefix = '' } = args as Extract<WorkspaceInput, { action: 'list' }>;
        // A plain string prefix: names are flat strings and the medium is anything, so "/" means nothing
        // here. Only a leading "./" or "/" is dropped, because `write` stores no name beginning with one,
        // so such a prefix could only ever match nothing.
        const prefix = inputPrefix.replace(/^(?:\.(?:\/|$)|\/)+/, '');

        const where: Filter = prefix === '' ? IN_WORKSPACE
          : { op: 'and', clauses: [IN_WORKSPACE, { op: 'stringStartsWith', field: 'name', value: prefix }] };
        try {
          const found = await ctx.files.query({ where, sort: [{ field: 'name', dir: 'asc' }] });
          yield { type: 'result', value: found.items.map(describe) };
        } catch (e) {
          yield { type: 'error', message: String(e) };
        }
        return;
      }

      case 'query': {
        const { action: _, ...asked } = args as Extract<WorkspaceInput, { action: 'query' }>;
        const limit = asked.limit ?? QUERY_DEFAULT_LIMIT;
        if (!(Number.isInteger(limit) && limit >= 0 && limit <= QUERY_MAX_LIMIT)) {
          yield { type: 'error', message: `"limit" is a whole number from 0 to ${QUERY_MAX_LIMIT}; got ${JSON.stringify(limit)}.`, failure: 'invalid' };
          return;
        }
        // A cursor carries its whole query, the namespace clause included, and the store ignores anything
        // beside it. Any other key is passed on, for the store to refuse by name.
        const q: StoreQuery = asked.cursor !== undefined ? { ...asked } : {
          ...asked,
          where: asked.where !== undefined ? { op: 'and', clauses: [IN_WORKSPACE, asked.where] } : IN_WORKSPACE,
          sort:  asked.sort ?? [{ field: 'createdAt', dir: 'desc' }],
          limit,
        };
        try {
          const found = await ctx.files.query(q);
          yield {
            type: 'result',
            value: {
              items: found.items.map(describe),
              ...(found.total  !== undefined ? { total:  found.total }  : {}),
              ...(found.cursor !== undefined ? { cursor: found.cursor } : {}),
            },
          };
        } catch (e) {
          if (!(e instanceof StoreQueryError)) throw e;
          yield { type: 'error', message: refusal(e), failure: 'invalid' };
        }
        return;
      }

      case 'delete': {
        const { name: inputName } = args as Extract<WorkspaceInput, { action: 'delete' }>;
        if (!inputName) { yield { type: 'error', message: 'action "delete" requires "name".' }; return; }
        const safe = safeName(inputName);
        if (!safe) { yield { type: 'error', message: `Invalid name "${inputName}": it must name a file inside the workspace.` }; return; }

        const handle = await ctx.files.getByName(safe, WORKSPACE_NS);
        if (!handle) { yield { type: 'error', message: `File not found: "${safe}"` }; return; }

        await ctx.files.delete(handle.id);
        announceFile(handle.id, 'deleted', safe);
        yield { type: 'result', value: { name: safe } };
        return;
      }

      default:
        yield { type: 'error', message: `Unknown action "${String(args.action)}". Expected one of: read, show, write, copy, list, query, delete.` };
    }
  },
};

const workspaceTool: Tool<ToolResultOf<'workspace_action'>> = {
  name: 'workspace_action',
  description:
    'Read, show, write, copy, list, query and delete files in **matbot\'s cloud file storage** — the user\'s own files, kept ' +
    'in matbot\'s managed store (think a cloud drive, NOT the local disk), that the user has priority access ' +
    'to and direct visibility over (it backs the Workspace panel in the UI). PREFER this tool over shell/bash ' +
    'or any raw filesystem access whenever the user speaks of "a file", "the workspace", saving or reading ' +
    'output, uploads, downloads, generated artifacts (reports, charts, exports), or working notes and to-do ' +
    'lists — those live in this cloud store, visible to the user, not on the host disk. It is a scratch-and- ' +
    'transfer area, NOT a code workspace: files here are not executable. These files are publicly viewable; ' +
    'if a tool is available to mint a shareable link for a stored file, prefer it over guessing a URL. To ' +
    'share one of these files with another storage profile, use the share tool with namespace "files" and id ' +
    'set to the file\'s name.\n\n' +
    'A file is addressed by `name`, and a name is one flat string — there are no directories here, so ' +
    'there is nothing to create, change into or walk. A "/" inside a name is an ordinary character that ' +
    'names happen to share ("charts/data.csv"), which is why `list` always returns every matching file ' +
    'and its `prefix` is plain text the name begins with: "Pin" matches "Pin Coupler.step", "char" ' +
    'matches "charts/data.csv" and "charges.md", and omitting it lists the whole workspace. A complete ' +
    'name as the prefix selects that file (and any longer name beginning with it), so `list` can confirm ' +
    'a file exists. Listed names are complete names, ready to pass straight back as `name`. Each file is ' +
    '{ name, size (bytes), mimeType, createdAt, sessionId?, originalName? }: sessionId is the conversation that ' +
    'last wrote it (absent for a file written outside one), and createdAt is when it was first stored.\n\n' +
    '`query` finds files by those fields, with the store query grammar — every key optional:\n' +
    '  { action: "query", where?: Filter, sort?: [{ field, dir: "asc" | "desc" }], limit?: number, cursor?: string }\n' +
    '  type Filter =\n' +
    "    | { op: 'eq' | 'neq'; field; value: string | number | boolean }\n" +
    "    | { op: 'lt' | 'lte' | 'gt' | 'gte'; field; value: string | number }\n" +
    "    | { op: 'in' | 'nin'; field; value: (string | number | boolean)[] }\n" +
    "    | { op: 'exists'; field; value: boolean }\n" +
    "    | { op: 'stringContains' | 'stringStartsWith'; field; value: string }\n" +
    "    | { op: 'stringMatches'; field; value: string }   // JS RegExp source, u flag, unanchored: use ^ and $\n" +
    "    | { op: 'and' | 'or'; clauses: Filter[] } | { op: 'not'; clause: Filter };\n" +
    'Comparisons are type-strict and case-sensitive; an absent field matches only { op: "exists", value: false }. ' +
    'The files a conversation wrote: { op: "eq", field: "sessionId", value: "<its id>" }. createdAt is an ISO 8601 ' +
    'UTC date-time compared as a string, so "on 1 December" is gte "2026-12-01" and lt "2026-12-02". Newest first ' +
    `by default; limit ${QUERY_DEFAULT_LIMIT} by default, at most ${QUERY_MAX_LIMIT}, and 0 returns only the count. ` +
    'Returns { items, total, cursor? }: send the cursor back alone for the next page.\n\n' +
    'A FILE THE USER ATTACHED to this conversation is not in the workspace, but `read`, `show` and `copy` open ' +
    'it directly: pass the id shown beside it ([Attachment "part.step", id <id>]) where a name goes. To keep ' +
    'one here, use `copy` with `from` set to that id; the contents never pass through you, so it suits any ' +
    'size and any type.\n\n' +
    'TO LOOK AT AN IMAGE OR PDF, USE `show` — it puts the file in front of your own eyes, so ' +
    'you can see a photo, a screenshot, a chart or a scanned page and answer questions about what is in ' +
    'it. That is the ONLY way to see one: `read` returns text, so reading an image gives you base64 you ' +
    'cannot look at, and there is no need to fetch, convert or copy the file anywhere first. `show` takes ' +
    'images, PDFs, audio and any other binary format — whether a given model can decode one is its own ' +
    'business, and one it cannot take degrades to a note saying the file was there. For text, markup and ' +
    'SVG use `read`, which gives you the source.\n' +
    "Use encoding 'base64' with read/write to MOVE binary bytes (copying a file, storing something you " +
    "generated) — it is not a way to see a picture; 'utf8' (the default) is for text.",
  inputSchema: {
    type:       'object',
    required:   ['action'],
    properties: {
      action:    { type: 'string', enum: ['read', 'show', 'write', 'copy', 'list', 'query', 'delete'], description: 'The operation to perform. "show" displays a stored image, PDF, audio or other binary file to you so you can see/hear it; "read" returns file contents as text.' },
      name:      { type: 'string', description: 'The whole name of one file (e.g. "report.md", "charts/data.csv"). For read/show, an attachment id also works. For copy, the name to store the copy under.' },
      from:      { type: 'string', description: 'copy only: the attachment id or file name to copy.' },
      prefix:    { type: 'string', description: 'list only: restrict the listing to names beginning with this text (e.g. "charts/" or "Pin Coupler"). Omit it to list the whole workspace.' },
      where:     { type: 'object', description: 'query only: a filter over the files\' metadata; see the description.' },
      sort:      { type: 'array', items: { type: 'object' }, description: 'query only: default newest first.' },
      limit:     { type: 'number', description: `query only: default ${QUERY_DEFAULT_LIMIT}, at most ${QUERY_MAX_LIMIT}; 0 counts only.` },
      cursor:    { type: 'string', description: 'query only: a previous result\'s cursor, sent alone.' },
      content:   { type: 'string', description: 'File contents — required for action "write".' },
      encoding:  { type: 'string', enum: ['utf8', 'base64'], default: 'utf8', description: "Used by read/write only. 'base64' moves binary bytes in or out; it does NOT let you see an image — use action \"show\" for that. 'utf8' (default) for text." },
    },
  },
  executor: workspaceExecutor,
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  tools: [workspaceTool],
  async setup(services: MatbotMachine) {
    mediaStore = () => services.MediaStore;
    writerSession = ctx => {
      const throwaway = services.isSubAgent() || ctx.appender !== undefined;
      const reportsTo = (ctx.appender ?? services.SessionAppender)?.defaultSessionId;
      if (reportsTo !== undefined) return reportsTo;
      return throwaway || ctx.session.messages.length === 0 ? undefined : ctx.session.id;
    };
    announceFile = (id, operation, name) => {
      const principal = tryCurrentPrincipal();
      services.Notifier.notify({
        kind: ItemChangeKind, source: 'workspace', operation, namespace: 'files', id,
        // Advisory, and the file store's own watch supplies the same two fields when it has one: the
        // content namespace + name a frontend needs to place the row it is being told about. Without it a
        // consumer can only re-list, which is correct but loses the in-place update on backends that
        // cannot watch (sqlite, Drive) — i.e. exactly where this announcement is the only signal.
        detail: { namespace: WORKSPACE_NS, name },
        ...(principal !== undefined ? { principal } : {}),
      });
    };
    withdrawPanel = describeFiles(services);
  },
  async teardown() {
    withdrawPanel?.();
  },
};
