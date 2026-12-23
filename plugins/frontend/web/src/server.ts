import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  type MatbotPlugin, type Principal, type Session, type Store, type Tool, type ToolRegistry, type FileStore,
  type Vault, type FormField, type PromptFn, type SessionRunner, type WatchVisibility, type VisibilityQuery,
  type FilePartition, type SteeringMode, type Notifier, type Notification, type UserContent, type MimeType,
  type MediaRejectedError, type PermissionGate, type PipelineEvent, type SessionPrompter, type EphemeralRun,
  promptCancelledError, runAs, tryCurrentPrincipal, ItemChangeKind, RegistryChangeKind, isMediaRejectedError,
  failureOf, FAILURE_STATUS, bindGate, defaultingPrompt, HTTP_TOOL_SESSION, SessionBusyKind, createSession,
  runEphemeralTurn,
} from '@matatbread/matbot-plugin-api';
import { clientEvent } from './client-event.js';
import { sseComment, sseEvent } from './sse-writer.js';
import { makeWebEnvTool } from './web-env.js';
import { trackOwnConnections } from './own-connections.js';
import { isAllowedHost } from './allowed-hosts.js';
import { promises } from "node:fs";
const { readFile } = promises;

export interface WebServerDeps {
  store:          Store<Session>;
  /** Per-session turn serialiser — submits queue instead of running concurrently. */
  run:            SessionRunner;
  vault:          Vault;
  loadPlugin:     (specifier: string) => Promise<MatbotPlugin>;
  unloadPlugin:   (specifier: string) => Promise<boolean>;
  tools?:         ToolRegistry;
  /** An origin other than this server's own that may call it from a browser (`Access-Control-Allow-Origin`).
   *  Absent ⇒ same-origin only. It was `*`, which on an installation walled off by its network rather than
   *  by a login let any page a user on that network visited read and drive the whole API. */
  cors?:          string;
  /** The hostnames a request's `Host` may name, besides `localhost` and any IP address (`parseAllowedHosts`).
   *  Absent ⇒ not checked. */
  allowedHosts?:  ReadonlySet<string>;
  /** Refuse every request arriving on a connection this process opened. The model acts on the network
   *  from inside this process — the `http` tool, a body's `fetch` — and the UI's endpoints answer prompts,
   *  including the gate prompts that exist so a human decides what the model cannot. Off unless asked,
   *  because a test that drives the server with `fetch` is exactly such a connection. */
  refuseOwnProcess?: boolean;
  workdir?:       string;
  files?:         FileStore;
  /** Optional partition-aware file-watch layer. Resolved lazily (a thunk, not a captured value) because a
   *  partitioning storage backend may register it *after* frontend-web sets up — capturing a value here
   *  would snapshot `undefined` and silently fall back to base-only watching. When present, the firehose
   *  observes file events across every partition (origin-stamped) and filters each SSE connection by its
   *  principal; absent ⇒ the plain single-stream `files.watch()` with no filter (the non-partitioned default). */
  watchVisibility?: () => WatchVisibility | undefined;
  /** Optional file-area addressing, from the same partitioning backend and lazily for the same reason:
   *  resolves the `~<partition>` segment of a `GET /files/` URL back to the area those bytes were written
   *  to. Absent ⇒ one undivided file area, and the segment (if any) is moot. */
  filePartition?: () => FilePartition | undefined;
  /** The notification bus this frontend both publishes to (a session created over HTTP) and subscribes
   *  to (the firehose). */
  notifier:       Notifier;
  /** The installation's permission policy, for the ToolContext this server builds. A thunk for the same
   *  reason as the stores above — a policy plugin may register after this frontend sets up. This door is
   *  non-interactive, so a privileged tool reached through it gets whatever the policy decides with no
   *  `ask` channel: a standing answer, or the call site's own `fallback`. */
  permissionGate?: () => PermissionGate | undefined;
  /** Derives the security principal for each request. Defaults to {@link defaultWebPrincipal}. */
  resolvePrincipal?: WebPrincipalResolver;
  /** How often to write a keep-alive comment on each SSE stream, in ms. Default 20s — comfortably inside
   *  the 60s that proxies and load balancers commonly idle a quiet connection out at. Lower it behind a
   *  more aggressive intermediary; it is not a tuning knob for anything else. Safe to change: the client
   *  reads it from `GET /ui-config` and derives its own idle deadline, rather than hardcoding a number
   *  that had to be kept consistent with this one by hand. */
  heartbeatMs?:   number;
  /** A private run for `POST /ephemeral` (`MatbotRuntime.ephemeral`, `transient`: each session is made for its
   *  turn). Absent ⇒ that route answers 501. */
  ephemeral?:     () => EphemeralRun | undefined;
}

/**
 * Derives the security principal for an incoming HTTP request. The default ({@link defaultWebPrincipal})
 * returns one constant placeholder; a plugin can register its own under `services.WebPrincipalResolver` to
 * derive a real identity from the request — typically auth headers. It is resolved once at the
 * request entry and established ambiently via `runAs()` for the whole request, so every downstream
 * store/file/vault access (and the submitted turn) reads it via `currentPrincipal()`.
 */
export type WebPrincipalResolver = (req: IncomingMessage) => Principal | Promise<Principal>;

declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    /** Registered by @matatbread/matbot-frontend-web: derive the per-request principal (default: a constant placeholder). */
    WebPrincipalResolver?: WebPrincipalResolver;
  }
}

interface SubmitBody {
  /** A bare string is the common case. An array is a submission with media: the inline arms carry
   *  base64 the runner rewrites to `file-ref`s at its boundary before anything is enqueued. Validated
   *  below rather than trusted — the type is what a well-behaved client sends, not what arrives. */
  content:      string | UserContent | UserContent[];
  provider:     string;       // opaque name passed to deps.resolveProvider
  sessionId?:   string;
  traceId?:     string;
  concatQueue?: boolean;      // true (default): merge into the running turn's batch; false: own turn
  mode?:        SteeringMode; // disposition for a mid-turn submit; default 'auto' (see SteeringPolicy)
}

// Last-resort anonymous identity, used only when no boot principal is established and no resolver
// override is registered (e.g. tests, or a realm with no carrier).
const ANONYMOUS_WEB_USER: Principal = {
  id:   'web-user',
  type: 'user',
};

// A generic per-request identity hint: an `x-matbot-principal` header names the identity this browser is
// acting as (type 'user'), or undefined when absent. The frontend learns only "identity header," never
// any particular feature's notion of it — whatever backend/service interprets the principal does the
// rest (e.g. the profile selector stores its choice locally and sends it here). It takes precedence over
// a registered WebPrincipalResolver (see the composition in plugin.ts), so an explicitly-asserted
// identity is an override, not something a resolver can shadow. There is no auth here by design.
export function headerPrincipal(req: IncomingMessage): Principal | undefined {
  const hinted = req.headers['x-matbot-principal'];
  const id     = (Array.isArray(hinted) ? hinted[0] : hinted)?.trim();
  return id ? { id, type: 'user' } : undefined;
}

// The same identity hint carried in the URL as `?principal=<id>`, for a request that cannot set a header —
// notably an `EventSource` (SSE), whose browser API has no header option. The global `/events` firehose now
// carries per-connection-filtered file events, so its EventSource passes the chosen profile this way. Ranked
// below the header (an explicit XHR header still wins) and, like it, is routing not auth — client-asserted.
export function urlPrincipal(req: IncomingMessage): Principal | undefined {
  const q = req.url?.indexOf('?') ?? -1;
  if (q < 0) return undefined;
  const id = new URLSearchParams(req.url!.slice(q + 1)).get('principal')?.trim();
  return id ? { id, type: 'user' } : undefined;
}

// The default request identity when no header and no override resolver apply: the process boot principal
// (the pod/sandbox/system identity established at the entry), keeping web sessions attributed to the same
// identity as the rest of the app. The header still wins here too, for when this default is used directly.
export const defaultWebPrincipal: WebPrincipalResolver = (req) =>
  headerPrincipal(req) ?? urlPrincipal(req) ?? tryCurrentPrincipal() ?? ANONYMOUS_WEB_USER;

/**
 * Body ceiling for `POST /sessions/:id/submit`, the one route that may carry attachments. Sized off the
 * per-SESSION cap (50MB) plus base64's third, since one submission may legitimately carry up to that —
 * not off the per-file cap, which is the smaller of the two. Every other route keeps `readBody`'s 1MB
 * default — this is not a general raise.
 */
const SUBMIT_BODY_LIMIT = 64 * 1024 * 1024;

/**
 * Body ceiling for `POST /tools/:name` and `POST /stream/tools/:name`. The Files panel uploads by calling
 * `workspace_action write` with the file as base64 in the params, so at 1MB anything over ~750KB was
 * refused. A stopgap until the panel has an upload route that streams bytes into the `FileStore`.
 */
const TOOL_BODY_LIMIT = 64 * 1024 * 1024;

/**
 * Validate one submitted content block. `SubmitBody` says what a well-behaved client sends; this is what
 * actually arrives. The list is deliberately a WHITELIST of the {@link UserContent} arms rather than a
 * blacklist of the dangerous ones: `MessageContent` also carries `tool-result`, `thinking` and `marker`,
 * and a client able to post those could write forged tool output or an opaque marker straight into
 * persisted history. Anything not named here is rejected, including an arm a later plugin-api adds.
 */
function validateUserContent(c: unknown): UserContent | string {
  if (typeof c !== 'object' || c === null) return 'each content block must be an object';
  const b = c as Record<string, unknown>;
  const origin = b['origin'] === 'robo' ? { origin: 'robo' as const } : {};
  switch (b['type']) {
    case 'text':
      if (typeof b['text'] !== 'string') return 'a text block needs a string "text"';
      return { type: 'text', text: b['text'], ...origin };
    case 'image': case 'document': case 'audio': {
      if (typeof b['data'] !== 'string')     return `a ${b['type']} block needs base64 "data"`;
      if (typeof b['mimeType'] !== 'string') return `a ${b['type']} block needs a "mimeType"`;
      return {
        type: b['type'], data: b['data'], mimeType: b['mimeType'] as MimeType,
        ...(typeof b['name'] === 'string' ? { name: b['name'] } : {}), ...origin,
      };
    }
    case 'file-ref':
      if (typeof b['fileId'] !== 'string' || typeof b['name'] !== 'string' || typeof b['mimeType'] !== 'string') {
        return 'a file-ref block needs "fileId", "name" and "mimeType"';
      }
      return { type: 'file-ref', fileId: b['fileId'], name: b['name'], mimeType: b['mimeType'] as MimeType, ...origin };
    case 'form-response':
      if (typeof b['values'] !== 'object' || b['values'] === null) return 'a form-response block needs "values"';
      return { type: 'form-response', values: b['values'] as Record<string, string>, ...origin };
    default:
      return `content blocks of type "${String(b['type'])}" cannot be submitted`;
  }
}

async function readBody(req: IncomingMessage, maxBytes = 1_048_576): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxBytes) { reject(new Error('Request body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type':   'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isJsonRequest(req: IncomingMessage): boolean {
  return (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() === 'application/json';
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin':  origin,
    'access-control-allow-headers': 'content-type, authorization',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    // Without this a cross-origin page cannot read the version header at all (it isn't CORS-safelisted),
    // so the client's staleness check would silently never fire.
    'access-control-expose-headers': 'x-matbot-version',
  };
}

// The single interactive prompt implementation is the SSE round-trip built per turn (see the
// `/sessions/:id/submit` and `/ephemeral` handlers): it parks on `pendingPrompts` and is answered via
// `POST /sessions/:id/prompt`. The direct tool-invocation endpoints (`/tools/:name`,
// `/stream/tools/:name`) have no session and no answer channel, so they CANNOT prompt
// interactively. A UI flow that needs to ask the user something drives the tool through a turn instead:
// `/submit` for one in a conversation, `/ephemeral` for one that belongs to none (a panel's `ephemeral` verb). This fallback makes that boundary
// explicit: take the default if one was offered, otherwise fail loudly rather than hang. It is the shared
// `defaultingPrompt`, not a copy, because that identity is how a gate further down knows nobody is here: a
// tool forwarding this context to another (`control_ui run`) hands it on as the callee's channel.
interface ParkedPrompt { traceId: string; event: string; resolve: (answer: string) => void; cancel: () => void }

export function createWebServer(deps: WebServerDeps) {
  const origin = deps.cors;
  const cors = (): Record<string, string> => origin !== undefined ? corsHeaders(origin) : {};
  const resolvePrincipal = deps.resolvePrincipal ?? defaultWebPrincipal;
  const own = deps.refuseOwnProcess ? trackOwnConnections() : undefined;

  // Boot race guard for the /tools endpoints. This server starts listening inside frontend-web's
  // setup(), which runs before the plugins configured after it — and before the core tools registered
  // once loading finishes — have populated the tool registry. So a tool call arriving during boot can
  // outrun its tool's registration (the UI's bootstrap fires several: session_action, provider,
  // about_matbot, skill_action…), and a plain resolve() would 404 a tool that is merely late. Within a
  // grace window from server start we wait for the name to register instead; after it, an unknown name
  // is a genuine 404 returned at once, so a bad name never hangs. Measured from server construction
  // (== frontend-web setup == boot start); 30s comfortably covers a slow/cold boot.
  const BOOT_TOOL_GRACE_MS = 30_000;
  const bootGraceUntil = Date.now() + BOOT_TOOL_GRACE_MS;

  // ...but the ceiling is not the wait. A name that will NEVER register — the UI probing for an optional
  // capability, `profile_action` when the profiles backend is not configured — used to park for the whole
  // remaining window and then 404, because the grace expired on a CLOCK rather than on the thing it was
  // actually waiting for. It waited out 30 seconds even when every plugin had loaded and the registry was
  // final seconds earlier; there was simply no signal saying so.
  //
  // The tool registry going quiet IS that signal. Boot registers tools in a dense burst (each plugin's
  // setup(), then core's own), so a gap this long means the burst is over and an unknown name is genuinely
  // unknown. A heuristic, deliberately: "loading has finished" is not a fact this plugin can be told, and
  // inventing a notification for it would put a boot-sequencing concern into core to save a frontend a
  // couple of seconds. Generous enough to sit well clear of a slow plugin import, and the 30s ceiling still
  // backstops the case where it guesses wrong.
  //
  // Nothing's CORRECTNESS rests on the guess, which is the part that matters — because a `setup()` may
  // itself call `loadPlugin()` (google-drive, per-user bootstrap plugins), so tools can register long after
  // the burst and no deadline chosen here can outlast a slow enough nested load. A 404 is therefore not a
  // verdict: it means "not registered when you asked". A client that cares whether an optional capability
  // exists re-reads on `RegistryChange`, which is the same "identity, never value — re-query" rule the
  // whole bus works by. This window only exists to spare the common case a spurious 404 during the burst.
  const TOOL_REGISTRY_QUIET_MS = 2_500;
  let lastToolChangeAt = Date.now();

  // Persistent per-session event subscribers (the GET /events/sessions/:id SSE streams). Submits are
  // fire-and-forget — all turn output, and interactive prompts, reach clients over these. Holding one
  // connection per session (not per submission) is what keeps queued submits off the browser's
  // ~6-socket-per-host limit, which otherwise starved both the `queued` signal and POST /prompt.
  const sessionConns = new Map<string, Set<ServerResponse>>();
  // Last-broadcast status per session; absent = idle. `prompting` is a busy session parked on a question
  // for the user, so a sidebar can say "waiting on you" for a conversation nobody is looking at.
  const busyState    = new Map<string, 'busy' | 'prompting'>();
  // Sessions with a live server-owned tracker (see the submit handler): one per busy period, releasing the
  // prompts its turns leave behind and keeping its parallel lanes.
  const busyTrackers = new Set<string>();
  // session ID → its parked prompts, by prompt id, oldest first. `resolve` delivers an answer (applying
  // the default fallback); `cancel` rejects it with PromptCancelledError — the "give up" path.
  //
  // `event` is the serialised `prompt` frame, kept so the prompt can be RE-SENT to a stream that
  // arrives later. Raising a prompt is one fire-and-forget write, and a stream can be absent (the user
  // is on another conversation) or dead-but-unreaped; either way the write reached nobody, nothing
  // replayed it, and the turn parked forever with no prompt anywhere on screen. The prompt is state,
  // not an event: it stays true until answered, so every new viewer of the session is told about it.
  //
  // A QUEUE per session, by prompt id, oldest first, of which only the head is shown. Turns are
  // serialised but a turn is not — a body awaiting two gated `fetch`es at once, parallel tool calls and
  // a parallel turn all ask concurrently. This was one slot per session, so the second prompt
  // overwrote the first, whose promise then never settled, and the turn waited on it for ever.
  //
  // Queued rather than shown together, so a client sees one question at a time — which keeps the
  // frontend contract what it always was (SSE-CLIENTS.md) and the screen quiet. The id is what makes
  // that safe: an answer names the prompt it answers, and an answer for any but the head is refused.
  // Without it, a second browser's late answer to a settled prompt would land on the next one — a
  // different question, given an answer nobody gave to it.
  const pendingPrompts = new Map<string, Map<string, ParkedPrompt>>();
  // Newest first, so cancelling them in this order never promotes one only to cancel it.
  const parkedIn = (sessionId: string, traceId?: string): ParkedPrompt[] =>
    [...pendingPrompts.get(sessionId)?.values() ?? []].filter(p => traceId === undefined || p.traceId === traceId).reverse();
  const shownIn = (sessionId: string): ParkedPrompt | undefined => pendingPrompts.get(sessionId)?.values().next().value;
  // The turns running beside each session — submitted `parallel`, or detached since — by the traceId their
  // prompts carry, as the busy tracker sees them announced. A Stop ends the running turn and the queue and
  // leaves these running, so it leaves their questions standing too.
  const lanes = new Map<string, Set<string>>();

  // Neither end of an SSE stream can tell quiet from dead without traffic on it. A socket killed by
  // sleep, a network change, a proxy's idle timeout or a frozen background tab stays `writable` here
  // and pending in the client's `reader.read()` — so the server never reaps it (and goes on reporting
  // successful writes into it) while the client never errors, so never reconnects. A periodic comment
  // fixes both: the write eventually fails and closes this connection, and the client's own idle
  // watchdog fires. Well inside the 60s that proxies and load balancers typically idle out at.
  const HEARTBEAT_MS = deps.heartbeatMs ?? 20_000;
  const heartbeat = (res: ServerResponse): () => void => {
    const timer = setInterval(() => {
      if (res.writable) res.write(sseComment('hb'));
      else clearInterval(timer);
    }, HEARTBEAT_MS);
    // A heartbeat must never be the reason the process stays up.
    timer.unref();
    return () => clearInterval(timer);
  };
  // call ID → settlers for an in-flight web_user_environment round-trip. Keyed by the tool call's
  // `callId` (not session id) because a turn can issue parallel tool calls; the answer arrives via
  // POST /sessions/:id/env-result carrying that callId. See evalInBrowser below.
  const pendingEvalCalls = new Map<string, { resolve: (value: unknown) => void; reject: (e: Error) => void }>();

  // One multiplexed event stream (GET /events) carries every global, non-session event — session
  // busy/idle, file changes, and tool/skill/plugin CRUD — each tagged by name and demuxed client-side.
  // Browsers cap HTTP/1.1 at ~6 sockets per host; a separate SSE connection per panel would exhaust
  // that and starve ordinary fetches (the sidebar load, tool calls), so the whole UI shares one socket.
  // Each listener carries its connection's principal, so file events can be filtered per connection when
  // storage partitions them (see the WatchVisibility path below). Non-partitioned deployments ignore it.
  const globalListeners = new Map<ServerResponse, Principal>();

  const broadcast = (msg: string, visible?: (principal: Principal) => boolean): void => {
    for (const [res, principal] of globalListeners) {
      if (visible !== undefined && !visible(principal)) continue;
      if (res.writable) res.write(msg); else globalListeners.delete(res);
    }
  };

  const watchAc = new AbortController();

  // The tool-registry activity clock behind TOOL_REGISTRY_QUIET_MS. Subscribed here rather than inside
  // startFirehose, which is deliberately lazy: a /tools call can (and at boot does) arrive before any
  // client opens an event stream, which is exactly when this needs to have been counting.
  deps.notifier.consume(
    () => { lastToolChangeAt = Date.now(); },
    watchAc.signal,
    n => n.kind === RegistryChangeKind && n.registry === 'tools',
  );

  // ── The firehose ────────────────────────────────────────────────────────────
  //
  // ONE subscription to the notification bus feeds every global SSE listener. Producers publish onto
  // the bus from wherever the change actually happens (a skill saved mid-turn, a session minted over
  // HTTP, a share landing in another profile); this frontend is purely a sink, with exactly one path
  // from "something changed" to a connected browser.
  //
  // Filtering is per (connection × notification), and the registered predicate decides EVERY kind — this
  // used to gate on `kind === ItemChangeKind && principal !== undefined` and consult the predicate only
  // then, which meant every plugin-defined kind was fanned out to every browser with no hook able to stop
  // it. Harmless for the in-process bus (one process, one user); wrong the moment a distributed Notifier
  // bridges an addressed fact in from another instance. So the gate is gone and the judgement moved behind
  // the interface: this frontend hands over everything it knows and takes no position on policy. A
  // partitioning backend's predicate fails open on what it cannot route, so the filtered set is unchanged.
  let firehoseStarted = false;
  function startFirehose(): void {
    if (firehoseStarted) return;
    firehoseStarted = true;
    // Resolved on first connect, not at construction: a partitioning backend may register
    // WatchVisibility *after* frontend-web sets up, and snapshotting undefined would silently
    // downgrade every connection to unfiltered.
    const wv = deps.watchVisibility?.();
    const visibleTo = (n: Notification): ((principal: Principal) => boolean) | undefined => {
      if (wv === undefined) return undefined;
      // Built once per notification, not per connection: `broadcast` iterates every listener, and only
      // `viewer` varies across them. `namespace`/`id` exist on an ItemChange and nowhere else.
      const q: Omit<VisibilityQuery, 'viewer'> = {
        kind: n.kind,
        ...(n.kind === ItemChangeKind    ? { namespace: n.namespace, id: n.id } : {}),
        ...(n.principal !== undefined    ? { origin: n.principal }              : {}),
      };
      return viewer => wv.visible({ viewer, ...q });
    };

    deps.notifier.consume(n => broadcast(sseEvent('notification', n), visibleTo(n)), watchAc.signal);
  }

  function sendToSession(sessionId: string, msg: string): void {
    const conns = sessionConns.get(sessionId);
    if (conns === undefined) return;
    for (const res of conns) { if (res.writable) res.write(msg); else conns.delete(res); }
  }

  // Round-trip the `web_user_environment` tool to the session's attached browser: push the expression
  // down the session's SSE stream, park the settlers on pendingEvalCalls, and resolve when the client
  // POSTs back to /sessions/:id/env-result. Fails fast with no browser attached, and backstops a hung
  // or disconnected client with a timeout (the client runs its own, shorter, Worker timeout too).
  const EVAL_TIMEOUT_MS = 10_000;
  function evalInBrowser(sessionId: string, callId: string, expression: string, signal: AbortSignal): Promise<unknown> {
    const conns = sessionConns.get(sessionId);
    if (!conns || conns.size === 0) {
      return Promise.reject(new Error('No browser is attached to this session, so the user environment cannot be read.'));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingEvalCalls.delete(callId);
        signal.removeEventListener('abort', onAbort);
        reject(new Error('The browser did not return a result in time.'));
      }, EVAL_TIMEOUT_MS);
      const onAbort = () => {
        pendingEvalCalls.delete(callId);
        clearTimeout(timer);
        reject(new Error('Aborted.'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      pendingEvalCalls.set(callId, {
        resolve: (value) => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(value); },
        reject:  (e)     => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(e); },
      });
      sendToSession(sessionId, sseEvent('web-env-eval', { type: 'web-env-eval', callId, expression }));
    });
  }

  const webEnvTool = makeWebEnvTool(evalInBrowser);

  // The harness version stamped on every response as `x-matbot-version`, so a browser can notice it is
  // running against a server that has since been restarted on a different build and reload itself. The
  // single source is `about_matbot` — the same tool the UI already calls at bootstrap to fill
  // #matbot-version, which is what the client compares this header against; deriving it from this
  // package's own package.json instead would compare two unrelated version lines. Resolved once, in the
  // background (the tool registers after this server starts listening — see the boot grace note above),
  // and left undefined on failure: no header, so the client's check stays inert rather than false-firing.
  let harnessVersion: string | undefined;
  void (async () => {
    const tool = await resolveToolReady('about_matbot', watchAc.signal);
    if (!tool) return;
    const ac = new AbortController();
    try {
      for await (const ev of tool.executor.execute({}, makeToolCtx(ac, tool))) {
        if (ev.type === 'result') {
          const v = (ev.value as { version?: unknown }).version;
          if (typeof v === 'string') harnessVersion = v;
          return;
        }
      }
    } catch { /* no version header; the client simply doesn't check */ }
  })();

  // The turns of `POST /ephemeral`, by session id, each stopped through its controller: they run on a run of
  // their own, which `deps.run` cannot reach.
  const ephemerals = new Map<string, AbortController>();

  // The prompt for one turn of a session: it parks on `pendingPrompts`, is shown to every browser attached to
  // the session, and is answered via POST /sessions/:id/prompt.
  function makePrompt(targetId: string, traceId: string): PromptFn {
    // Fire-and-forget: we enqueue and return immediately. The turn's output — and this prompt —
    // reach the client over its persistent GET /events/sessions/:id stream, not this request.
    // Answered via POST /sessions/:id/prompt, naming the prompt by its `promptId`.
    return ((p: string | FormField, defaultValue?: string): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        const def = typeof p === 'string' ? defaultValue : p.default;
        const promptId = crypto.randomUUID();
        // Every settle path funnels through these two, so announcing here covers all of them: an answer
        // from any viewer, an abort, and the no-viewers-left release. The dialog is drawn in EVERY
        // browser attached to the session but can only be answered once — without this the other
        // browsers would sit on a dead prompt forever. False when already settled, so a second answer
        // racing the first is not announced twice.
        // Only the shown prompt was ever drawn, so only it is retired — and the next in the queue is
        // shown in its place.
        const settled = (): boolean => {
          const parked = pendingPrompts.get(targetId);
          const shown  = shownIn(targetId) === parked?.get(promptId);
          if (parked?.delete(promptId) !== true) return false;
          if (shown) {
            sendToSession(targetId, sseEvent('prompt-resolved', { type: 'prompt-resolved', traceId, promptId }));
            const next = shownIn(targetId);
            if (next !== undefined) sendToSession(targetId, next.event);
          }
          if (parked.size === 0) pendingPrompts.delete(targetId);
          updateBusy(targetId);
          return true;
        };
        // Built once and kept, so a stream that connects later is told about it (see pendingPrompts).
        const event = sseEvent('prompt', {
          type: 'prompt',
          traceId,
          promptId,
          question: typeof p === 'string' ? p : p.label,
          ...(def !== undefined ? { defaultValue: def } : {}),
          ...(typeof p === 'string' ? {} : { field: p }),
        });
        let parked = pendingPrompts.get(targetId);
        if (parked === undefined) { parked = new Map(); pendingPrompts.set(targetId, parked); }
        parked.set(promptId, {
          traceId,
          event,
          resolve: answer => { if (settled()) resolve(answer || def || ''); },
          cancel:  ()     => { if (settled()) reject(promptCancelledError()); },
        });
        if (parked.size === 1) sendToSession(targetId, event);
        updateBusy(targetId);
      })) as PromptFn;
  }

  // Server-owned tracker. Busy itself is the runner's to announce (`SessionBusy`, below); this drains the
  // submission's own view for what only the frontend holds: the prompts a turn leaves behind, and which
  // turns run beside the session (a Stop leaves their prompts). A client's GET /events/sessions/:id
  // consumer may not be attached (user switched away), so it cannot be left to that. The view was
  // subscribed (the `events` getter) before pump can run, so it can't miss even a fast/erroring turn;
  // one tracker per busy period, so cost is bounded by concurrent running turns, nothing on idle sessions.
  function track(targetId: string, events: AsyncIterable<PipelineEvent>, trackAc: AbortController): void {
    void (async () => {
      try {
        for await (const ev of events) {
          // A turn that has ended waits on nothing, so its prompts are released at its terminal.
          // A turn cannot end while a tool awaits a prompt, but a tool or a body can ask without
          // awaiting (a `fetch` nobody awaits), and its question then outlives the turn — at the
          // head of the queue, holding every later turn's prompts behind it for good.
          if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error' || ev.type === 'cancelled') {
            for (const parked of parkedIn(targetId, ev.traceId)) parked.cancel();
            lanes.get(targetId)?.delete(ev.traceId);
          }
          if (ev.type === 'parallel' || (ev.type === 'detach' && ev.state === 'detached')) {
            const lane = lanes.get(targetId) ?? new Set<string>();
            lanes.set(targetId, lane.add(ev.traceId));
          }
          // Tear down only on a *genuine* idle. `idle` fires after `running` flips false, so
          // status() is authoritative here: if a back-to-back submit has already re-armed the
          // session (running again, or freshly queued), keep tracking — this same view stays
          // subscribed across pump restarts and will see the next idle. Nothing runs then, so a
          // prompt still parked has nobody waiting on it.
          if (ev.type === 'idle' && !deps.run.status(targetId).busy) {
            for (const parked of parkedIn(targetId)) parked.cancel();
            break;
          }
        }
      } catch { /* stream torn down */ }
      // The next tracker's view replays every turn still beside the session, so it rebuilds the set.
      finally { busyTrackers.delete(targetId); lanes.delete(targetId); trackAc.abort(); }
    })();
  }

  // A turn nobody submitted from here — a robo-submit — asks through this, so its questions are put to
  // whoever views the session, as a submitter's would be. A tracker is armed as for a submission, since no
  // submit handler is here to do it, and lets go at the next real idle.
  function promptFor(sessionId: string, traceId: string): PromptFn {
    const prompt = makePrompt(sessionId, traceId);
    if (!busyTrackers.has(sessionId)) {
      busyTrackers.add(sessionId);
      const trackAc = new AbortController();
      void deps.run.open({ sessionId, signal: trackAc.signal })
        .then(view => track(sessionId, view.events, trackAc), () => { busyTrackers.delete(sessionId); });
    }
    return prompt;
  }

  // Broadcast a session's busy/idle/prompting transition to the global status listeners, deduped against
  // the last value. Busy is read from the runner, called at each edge it announces; prompting is this
  // frontend's own, called as a prompt is parked or settled. Pushed in order over one stream, the last a
  // page applies is the state now, so it never asks.
  function updateBusy(sessionId: string): void {
    const busy = deps.run.status(sessionId).busy;
    const state = !busy ? undefined : pendingPrompts.has(sessionId) ? 'prompting' : 'busy';
    if (busyState.get(sessionId) === state) return;
    if (state !== undefined) busyState.set(sessionId, state); else busyState.delete(sessionId);
    broadcast(sseEvent('session-busy', { sessionId, busy, prompting: state === 'prompting' }));
  }
  deps.notifier.consume(n => { if (n.kind === SessionBusyKind) updateBusy(n.sessionId); }, watchAc.signal);

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    // Path only for routing; the query string (e.g. ?principal= on the SSE EventSource) is read off the
    // raw req.url by the principal resolvers, never by a route match.
    const rawUrl = req.url ?? '/';
    const url    = rawUrl.includes('?') ? rawUrl.slice(0, rawUrl.indexOf('?')) : rawUrl;

    // A dead socket — client gone, or the server torn down mid-stream while this plugin unloads —
    // makes a pending `res.write` (e.g. the SSE loop below) emit an async 'error' on a later tick.
    // That escapes the handler's try/catch and, with no listener, is an unhandled 'error' event that
    // exits the process. Writing to a dead socket is never fatal, so absorb it on both streams.
    req.on('error', () => {});
    res.on('error', () => {});

    if (own?.opened(req.socket)) {
      json(res, 403, { error: 'This server does not accept requests from matbot\'s own process. Call the tool directly instead.' });
      return;
    }

    if (deps.allowedHosts !== undefined && !isAllowedHost(req, deps.allowedHosts)) {
      json(res, 421, { error: `This server does not answer to the host "${req.headers.host ?? ''}". Add it to frontend-web's allowed_hosts setting if it should.` });
      return;
    }

    for (const [k, v] of Object.entries(cors())) res.setHeader(k, v);
    // Every response carries the serving build, including the SSE streams and the static assets. Routes
    // that writeHead their own header object keep this one — writeHead merges over what setHeader set.
    if (harnessVersion !== undefined) res.setHeader('x-matbot-version', harnessVersion);

    if (method === 'OPTIONS') { res.writeHead(204).end(); return; }

    // Every POST must say it is JSON, body or none. A cross-origin page may send a `text/plain` or form
    // POST without asking first, and every body here was parsed as JSON whatever it claimed to be; a JSON
    // content type makes the browser ask (a preflight), which is refused unless `cors` grants that origin.
    if (method === 'POST' && !isJsonRequest(req)) {
      json(res, 415, { error: 'POST requests must be sent with Content-Type: application/json.' });
      return;
    }

    try {
      // Establish the request's security principal at the entry, so every store/file/vault access
      // made while handling it (not just the submitted turn, which pump scopes separately) can read
      // it via currentPrincipal(). The resolver derives it from the request (default: one constant
      // placeholder); a plugin can register `services.WebPrincipalResolver` to read real identity off headers.
      const principal = await resolvePrincipal(req);
      await runAs(principal, () => handleRequest(req, res, method, url, principal));
    } catch (e) {
      if (!res.headersSent) json(res, 500, { error: String(e) });
      else if (res.writable)  res.end();
    }
  });

  // A controller that aborts when the caller disconnects before the reply is sent, for a tool's
  // `ctx.signal` — how a tool learns nobody is waiting (a query hands it to the database, which cancels).
  // The RESPONSE's `close`, not the request's: an IncomingMessage closes once its body is consumed, so a
  // `req.on('close')` attached after reading the body never runs on a disconnect (Node 16+). The response
  // also closes after a normal reply, hence `writableEnded`: a tool that succeeded was not cancelled.
  function abortOnDisconnect(res: ServerResponse): AbortController {
    const ac = new AbortController();
    res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    return ac;
  }

  function makeToolCtx(ac: AbortController, tool: Pick<Tool, 'name' | 'pluginName'>) {
    const now = new Date().toISOString();
    // One fixed id rather than one per request: it is what a permission answer for this door is held
    // against (`#http` under a gate id in the default policy's settings), and a fresh id per request would be
    // a session nobody could ever have answered for.
    const stubSession: Session = {
      id: HTTP_TOOL_SESSION, version: crypto.randomUUID(),
      status: 'active', messages: [],
      createdAt: now, updatedAt: now,
    };
    return {
      callId:     crypto.randomUUID(),
      session:    stubSession,
      signal:     ac.signal,
      vault:      deps.vault,
      loadPlugin:   deps.loadPlugin,
      unloadPlugin: deps.unloadPlugin,
      prompt:       defaultingPrompt,
      // `undefined`, never `defaultingPrompt`: the stand-in answers with a field's own default, so a
      // gate handed it could not tell "nobody is here" from "a human answered". This route has no human.
      ...bindGate(deps.permissionGate?.(), tool, undefined, { session: stubSession.id }, deps.tools),
      callStack:  [{ tool: tool.name, ...(tool.pluginName !== undefined ? { plugin: tool.pluginName } : {}) }],
      ...(deps.workdir    !== undefined ? { workdir:    deps.workdir    } : {}),
      ...(deps.files      !== undefined ? { files:      deps.files      } : {}),
    };
  }

  // Resolve a tool by name against the *live registry* — never the ToolPresenter (which only culls what
  // the model is shown; HTTP references tools by name). If absent during the boot grace window, wait for
  // its `registered` event rather than 404 a tool that hasn't loaded yet. The subscription is taken
  // before re-checking so a registration landing in that gap can't be missed.
  async function resolveToolReady(name: string, signal: AbortSignal): Promise<Tool | null> {
    const reg = deps.tools;
    const immediate = reg?.resolve(name) ?? null;
    if (immediate || reg === undefined || Date.now() >= bootGraceUntil) return immediate;

    const ac = new AbortController();
    const onAbort = () => ac.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    // Give up at whichever comes first: the registry settling, or the hard ceiling. Re-armed rather than
    // polled — every wake-up either finds the registry quiet (and stops) or finds it moved on and waits
    // for the new deadline, so a boot that keeps registering keeps its grace.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armGiveUp = (): void => {
      const settleAt = Math.min(lastToolChangeAt + TOOL_REGISTRY_QUIET_MS, bootGraceUntil);
      const wait     = settleAt - Date.now();
      if (wait <= 0) { ac.abort(); return; }
      timer = setTimeout(armGiveUp, wait);
    };
    armGiveUp();
    const stream = deps.notifier.subscribe(ac.signal,
      n => n.kind === RegistryChangeKind && n.registry === 'tools' && n.operation === 'added' && n.name === name);
    const it = stream[Symbol.asyncIterator]();
    try {
      const first = it.next();                     // subscribes synchronously (before the first await)
      const raced = reg.resolve(name);             // catch a register() landing between the check above and subscribe
      if (raced) return raced;
      let r = await first;
      while (r.done !== true) {
        const t = reg.resolve(name);               // filtered to this tool's registration — just re-read it
        if (t) return t;
        r = await it.next();
      }
      return reg.resolve(name);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      await it.return?.();                          // end the watch subscription
    }
  }

  function static200(res: ServerResponse, contentType: string, path: string) {
    return async () => {
      try {
        // `no-cache` so the version-mismatch reload actually re-fetches the UI rather than replaying the
        // cached copy whose staleness triggered it.
        const body = await readFile(new URL(path, import.meta.url), "utf-8");
        res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache', 'content-length': Buffer.byteLength(body) });
        res.end(body);
      } catch (e: any) {
        json(res, e.code === 'ENOENT' ? 404 : 500, { error: String(e) });
      }
    };
  }
  async function handleRequest(
    req: IncomingMessage, res: ServerResponse, method: string, url: string, principal: Principal,
  ): Promise<void> {

    // --- Static UI ---
    const staticRoutes: Record<string, () => Promise<void>> = {
      '/': static200(res, 'text/html; charset=utf-8', "../static/index.html"),
      '/indx.html': static200(res, 'text/html; charset=utf-8', "../static/index.html"),
      '/app.js': static200(res, 'application/javascript; charset=utf-8', "../static/app.js"),
      '/http-transport.js': static200(res, 'application/javascript; charset=utf-8', "../static/http-transport.js"),
      '/favicon.ico': static200(res, 'image/svg+xml', "../static/favicon.svg"),
      // Hack - this exposes the web-bundle for testing purposes. In production, the web-bundle is served from the CDN.
      '/matbot.html': static200(res, 'text/html; charset=utf-8', "../../../../apps/web-bundle/dist/matbot.html"),
    };
    if (method === 'GET' && url in staticRoutes) {
      staticRoutes[url]?.();
      return;
    }

    // --- GET /health ---
    if (method === 'GET' && url === '/health') {
      json(res, 200, { status: 'ok' }); return;
    }

    // --- GET /ui-config ---
    // Values the server and its UI have to AGREE on, so that agreement is data rather than a comment in
    // each of them saying what the other assumes. `heartbeatMs` is the whole of it today: the client needs
    // to know how long silence has to last to mean "dead", and it cannot know that without knowing how
    // often this server speaks. It used to be a constant in each half kept consistent by hand, where
    // changing one silently made the other wrong.
    //
    // Deliberately narrow, or it becomes a dumping ground. Only numbers the two ends must share, and in
    // particular NOT feature flags: whether a capability exists is answered by the tool registry, which
    // can change while the page is up, and baking that into a boot-time config would be the one-way latch
    // this UI just stopped using. Nothing here is per-principal or sensitive, which is why it needs no
    // more authentication than /health — keep it that way, or it needs the resolver like everything else.
    if (method === 'GET' && url === '/ui-config') {
      json(res, 200, { heartbeatMs: HEARTBEAT_MS }); return;
    }

    // --- GET /events --- (one multiplexed SSE stream: session busy/idle plus every notification,
    // demuxed client-side by event name. One socket for the whole UI — see globalListeners.)
    if (method === 'GET' && url === '/events') {
      res.writeHead(200, {
        'content-type':  'text/event-stream',
        'cache-control': 'no-cache',
        'connection':    'keep-alive',
      });
      res.write(sseComment('event stream open'));
      // Every busy session, as one frame a page puts in place of what it holds: the frames after it carry
      // only changes, so a session that went idle while the page was away is told so by its absence here.
      res.write(sseEvent('session-busy', {
        snapshot: [...busyState].map(([sessionId, state]) => ({ sessionId, busy: true, prompting: state === 'prompting' })),
      }));
      // Started on first connect, not at construction: a partitioning backend may register
      // WatchVisibility after frontend-web's setup, and the firehose must resolve it live.
      startFirehose();
      globalListeners.set(res, principal);
      const stopGlobalHeartbeat = heartbeat(res);
      req.on('close', () => { stopGlobalHeartbeat(); globalListeners.delete(res); });
      return; // keep connection open
    }

    // --- GET /sessions/:id --- (status only — busy is server-internal state, not session data)
    const sessionStatusMatch = /^\/sessions\/([^/]+)$/.exec(url);
    if (method === 'GET' && sessionStatusMatch) {
      json(res, 200, { busy: deps.run.status(sessionStatusMatch[1]!).busy }); return;
    }

    // --- POST /sessions ---
    if (method === 'POST' && url === '/sessions') {
      // An empty body is the original form and still means a plain active session.
      let body: { status?: unknown; read?: unknown };
      try {
        const raw = await readBody(req);
        body = raw.trim() === '' ? {} : JSON.parse(raw) as { status?: unknown; read?: unknown };
      } catch { json(res, 400, { error: 'Invalid JSON' }); return; }
      const { status, read } = body;
      if (status !== undefined && status !== 'active' && status !== 'archived' && status !== 'pinned') {
        json(res, 400, { error: `"status" must be "active", "archived" or "pinned".` }); return;
      }
      if (read !== undefined && typeof read !== 'boolean') { json(res, 400, { error: '"read" must be a boolean.' }); return; }
      const created = createSession(status !== undefined ? { status } : {});
      // `readAt` is the sessions plugin's: absent, a session is not tracked, and never shows as unread.
      const session = read === true ? { ...created, readAt: created.createdAt } : created;
      await deps.store.set(session.id, session);
      json(res, 201, { id: session.id });
      return;
    }

    // --- POST /sessions/:id/submit ---
    const submitMatch = /^\/sessions\/([^/]+)\/submit$/.exec(url);
    if (method === 'POST' && submitMatch) {
      const sessionId = submitMatch[1]!;

      // A submission may carry attachments by value, so this route alone reads a body big enough for
      // them: a session may hold 50MB and base64 inflates by a third. Every other route keeps 1MB.
      // Buffered rather than streamed because the runner's boundary rewrite wants the bytes anyway —
      // and matbot is a single-tenant harness, not a service sizing itself for concurrent uploads.
      let raw: string;
      try { raw = await readBody(req, SUBMIT_BODY_LIMIT); }
      catch (e) { json(res, 413, { error: String(e) }); return; }

      let body: SubmitBody;
      try { body = JSON.parse(raw) as SubmitBody; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }

      const targetId  = body.sessionId ?? sessionId;
      const session   = await deps.store.get(targetId);
      if (!session) { json(res, 404, { error: 'Session not found' }); return; }

      const traceId = body.traceId ?? crypto.randomUUID();

      // Normalise content into UserContent[], validating every block that is not a plain string. The
      // runner appends + persists the user message when this submission's turn actually starts
      // (persist-at-turn-start) — never here — so a mid-turn submit queues behind the running turn
      // instead of clobbering session state. Inline media is rewritten to `file-ref`s at that same
      // boundary, so nothing base64 reaches the store even though it reached this handler.
      const contentArr: UserContent[] = [];
      {
        const blocks = typeof body.content === 'string'
          ? [{ type: 'text' as const, text: body.content }]
          : Array.isArray(body.content) ? body.content : [body.content];
        for (const b of blocks) {
          const checked = validateUserContent(b);
          if (typeof checked === 'string') { json(res, 400, { error: checked }); return; }
          contentArr.push(checked);
        }
        if (contentArr.length === 0) { json(res, 400, { error: 'A submission must carry at least one content block.' }); return; }
      }

      const promptFn = makePrompt(targetId, traceId);

      // The first submit of a busy period anchors the server-owned tracker on its OWN view
      // (claimed synchronously here, before any await, so two near-simultaneous submits can't both
      // become trackers). Concat/queued submits arriving mid-turn reuse it and don't tap their events.
      const isTracker = !busyTrackers.has(targetId);
      if (isTracker) busyTrackers.add(targetId);
      const trackAc = new AbortController();
      try {
        const view = await deps.run.open({
          sessionId:   targetId,
          signal:      isTracker ? trackAc.signal : new AbortController().signal,
          content:     contentArr,
          provider:    body.provider,
          principal,
          prompt:      promptFn,
          traceId,
          concatQueue: body.concatQueue ?? false, // per-submission; conservative default (own turn) when unspecified
          mode:        body.mode ?? 'auto',        // the web frontend opts into steering; 'auto' defers to the SteeringPolicy (else host default)
        });
        json(res, 200, { queued: view.queued, traceId: view.traceId });

        if (isTracker) track(targetId, view.events, trackAc);
      } catch (e) {
        if (isTracker) busyTrackers.delete(targetId);
        // A refused attachment is the CLIENT's problem to fix (drop the file, attach a smaller one), not
        // a server fault — and nothing was enqueued, so there is no turn to clean up.
        //
        // A total Record rather than a ternary chain with a fall-through: adding a `reason` is exactly
        // when this gets forgotten, and 413 is an active lie about a wrong type or an unknown ref. Spelt
        // this way a new arm is a compile error here instead.
        if (isMediaRejectedError(e)) {
          const STATUS: Record<MediaRejectedError['reason'], number> = {
            'no-store':         501,
            'unreadable':       400,
            'unsupported-type': 415,
            'too-large':        413,
            'session-quota':    413,
            'unknown-ref':      404,
          };
          const status = STATUS[e.reason];
          json(res, status, { error: e.message, reason: e.reason, ...(e.file !== undefined ? { file: e.file } : {}) });
          return;
        }
        // Nothing was queued: `open()` throws only before it queues a submission. Its class says whether
        // sending it again could help, and the status says the same to a client that reads only that.
        const failure = failureOf(e);
        json(res, failure !== undefined ? FAILURE_STATUS[failure] : 500, { error: String(e), ...(failure !== undefined ? { failure } : {}) });
      }
      return;
    }

    // --- GET /events/sessions/:id --- (persistent per-session SSE: ALL turn output for the session)
    const eventsMatch = /^\/events\/sessions\/([^/]+)$/.exec(url);
    if (method === 'GET' && eventsMatch) {
      const sId = eventsMatch[1]!;
      res.writeHead(200, {
        'content-type':  'text/event-stream',
        'cache-control': 'no-cache',
        'connection':    'keep-alive',
      });
      res.write(sseComment('events stream open'));
      const stopHeartbeat = heartbeat(res);

      let conns = sessionConns.get(sId);
      if (conns === undefined) { conns = new Set(); sessionConns.set(sId, conns); }
      conns.add(res);

      // A prompt outstanding on this session, to a viewer that was not here when it was raised (or was
      // a socket nobody had reaped yet). Sent before this turn's replay, and that placement is sound
      // rather than lucky: `renderTurn` creates its assistant wrap lazily on first activity, and the
      // running turn's user message is already in the committed history the client renders before
      // connecting — so the wrap lands after that bubble whichever event arrives first. Order *within*
      // the wrap is cosmetic and only differs on a resumed stream.
      const parked = shownIn(sId);
      if (parked !== undefined) res.write(parked.event);

      const ac = new AbortController();
      req.on('close', () => {
        stopHeartbeat();
        ac.abort();
        const set = sessionConns.get(sId);
        if (set) {
          set.delete(res);
          if (set.size === 0) sessionConns.delete(sId);
        }
        // A pending prompt is deliberately LEFT pending. This used to resolve it with '', which the
        // promptFn turns into the field's default — an answer nobody gave, for a question nobody saw.
        // Harmless-looking on a confirm (it declines) and destructive on `plugin store-key`, whose
        // default is '' and where blank REMOVES the key. Nothing about a viewer going away is a
        // decision, and the prompt now survives to be re-sent to the next one; a user who really is
        // finished with it has POST /abort, which cancels rather than invents.
      });

      const view = await deps.run.open({ sessionId: sId, signal: ac.signal });
      void (async () => {
        try {
          for await (const ev of view.events) {
            if (!res.writable) break;
            // Pump bookkeeping, not turn content (app.js has no case for it).
            if (ev.type === 'idle') continue;
            res.write(sseEvent(ev.type, clientEvent(ev)));
          }
        } catch { /* stream torn down */ }
      })();
      return;
    }

    // --- POST /ephemeral --- (one turn on a session nobody else holds, streamed to this request)
    // For an act that belongs to no conversation, a panel's: the session is made for the turn, held in memory
    // and gone when it ends, so the turn starts with no context and nothing of it is kept or shown elsewhere.
    // Its id comes first, so the caller can answer its questions (POST /sessions/:id/prompt) and stop it
    // (POST /sessions/:id/abort). Its questions come down this stream, registered as the session's only
    // viewer. Closing the stream stops the turn.
    if (method === 'POST' && url === '/ephemeral') {
      const run = deps.ephemeral?.();
      if (run === undefined) { json(res, 501, { error: 'This installation offers no ephemeral runs.' }); return; }
      let body: { content?: unknown; provider?: unknown };
      try { body = JSON.parse(await readBody(req)) as typeof body; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }
      if (typeof body.content !== 'string' || body.content.trim() === '') { json(res, 400, { error: '"content" must be a non-empty string.' }); return; }
      if (typeof body.provider !== 'string' || body.provider === '') { json(res, 400, { error: '"provider" must name a provider.' }); return; }

      const ac = abortOnDisconnect(res);
      const sessionId = crypto.randomUUID();
      const traceId   = crypto.randomUUID();
      ephemerals.set(sessionId, ac);
      sessionConns.set(sessionId, new Set([res]));
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'connection': 'keep-alive' });
      res.write(sseEvent('ephemeral', { type: 'ephemeral', sessionId, traceId }));
      const stopHeartbeat = heartbeat(res);
      try {
        const turn = runEphemeralTurn(run, {
          content: [{ type: 'text', text: body.content }], provider: body.provider, principal, signal: ac.signal,
          prompt: makePrompt(sessionId, traceId), sessionId, traceId,
        });
        for await (const ev of turn) {
          if (!res.writable) break;
          res.write(sseEvent(ev.type, clientEvent(ev)));
        }
      } catch (e) {
        if (res.writable) res.write(sseEvent('error', { type: 'error', error: String(e), traceId }));
      } finally {
        stopHeartbeat();
        for (const parked of parkedIn(sessionId)) parked.cancel();
        ephemerals.delete(sessionId);
        sessionConns.delete(sessionId);
        res.end();
      }
      return;
    }

    // --- POST /sessions/:id/abort ---
    const abortMatch = /^\/sessions\/([^/]+)\/abort$/.exec(url);
    if (method === 'POST' && abortMatch) {
      const sId    = abortMatch[1]!;
      // Release any pending prompt first so a turn parked on ctx.prompt() can observe the abort
      // rather than hang, then drop the queue + abort the running turn. Cancel, not resolve('') —
      // giving up is the one thing the user unambiguously did, and PromptCancelledError is how a tool
      // is told so; resolving would hand it the field's default as though it had been chosen.
      // A traceId names ONE parallel turn: stop that and nothing else, its prompts included — each
      // prompt carries the trace that raised it, so the running turn's are left standing.
      // An empty body is the ordinary "stop everything" abort, so a parse failure is not an error here.
      let abortBody: { traceId?: unknown } = {};
      try { abortBody = JSON.parse(await readBody(req)) as { traceId?: unknown }; } catch { /* no body */ }
      const traceId = typeof abortBody.traceId === 'string' ? abortBody.traceId : undefined;
      for (const parked of parkedIn(sId, traceId)) parked.cancel();
      const ephemeral = ephemerals.get(sId);
      if (ephemeral !== undefined)    ephemeral.abort();
      else if (traceId !== undefined) deps.run.abortParallel(sId, traceId);
      else                            deps.run.abort(sId);
      json(res, 200, { ok: true });
      return;
    }

    // --- POST /sessions/:id/stop ---
    // A person's Stop: the running turn and the queue, leaving every turn beside the session running —
    // one that is long by design (detached) must not end on a Stop meant for the next question. Its
    // prompts are released first as `abort`'s are, so a turn parked on ctx.prompt() observes the stop
    // rather than hangs; the parallel turns' are left standing with them.
    const stopMatch = /^\/sessions\/([^/]+)\/stop$/.exec(url);
    if (method === 'POST' && stopMatch) {
      const sId  = stopMatch[1]!;
      const lane = lanes.get(sId);
      for (const parked of parkedIn(sId)) if (!lane?.has(parked.traceId)) parked.cancel();
      deps.run.stop(sId);
      json(res, 200, { ok: true });
      return;
    }

    // --- POST /tools/:name (buffered JSON response) ---
    const toolCallMatch = /^\/tools\/([^/]+)$/.exec(url);
    if (method === 'POST' && toolCallMatch) {
      const toolName = toolCallMatch[1]!;

      let raw: string;
      try { raw = await readBody(req, TOOL_BODY_LIMIT); }
      catch (e) { json(res, 400, { error: String(e) }); return; }

      let input: unknown;
      // An absent body means "no arguments", which is an empty object — NOT null. `null` was a lossy
      // choice made when nothing validated the input: every tool reads its params as an object, the
      // model's path always sends one, and this server's own `about_matbot` probe passes `{}` (above).
      // A client that explicitly posts `null` still gets `null`, and is still refused.
      try { input = raw ? JSON.parse(raw) : {}; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }

      const ac = abortOnDisconnect(res);

      const tool = await resolveToolReady(toolName, ac.signal);
      if (!tool) { json(res, 404, { error: `Tool "${toolName}" not found` }); return; }

      const toolCtx = makeToolCtx(ac, tool);
      let stdout = '';
      let stderr = '';
      try {
        for await (const ev of tool.executor.execute(input, toolCtx)) {
          if (ev.type === 'result') { json(res, 200, ev.value); return; }
          if (ev.type === 'stdout') { stdout += ev.chunk; }
          if (ev.type === 'stderr') { stderr += ev.chunk; }
          if (ev.type === 'error')  {
            // A tool that reports a 4xx code is naming a CLIENT error, so answer with it rather than
            // 500 — input rejected by the executor's validator arrives this way (TOOL_INPUT_INVALID).
            // Safe to read as a status: a process exit code cannot exceed 255, so `bash` and friends
            // can never land in this range. Otherwise its class, if it gave one: 503 tells a client that
            // asking again later may work, which a 500 never could.
            const status = ev.code !== undefined && ev.code >= 400 && ev.code <= 499 ? ev.code
                         : ev.failure !== undefined ? FAILURE_STATUS[ev.failure] : 500;
            json(res, status, {
              error: ev.message,
              ...(ev.code !== undefined ? { code: ev.code } : {}),
              ...(ev.failure !== undefined ? { failure: ev.failure } : {}),
              ...(stdout               ? { stdout }         : {}),
              ...(stderr               ? { stderr }         : {}),
            });
            return;
          }
        }
        json(res, 500, { error: 'Tool returned no result' });
      } catch (e) {
        const failure = failureOf(e);
        json(res, failure !== undefined ? FAILURE_STATUS[failure] : 500, {
          error: String(e), ...(failure !== undefined ? { failure } : {}), ...(stdout ? { stdout } : {}), ...(stderr ? { stderr } : {}),
        });
      }
      return;
    }

    // --- POST /stream/tools/:name (SSE streaming) ---
    const streamToolMatch = /^\/stream\/tools\/([^/]+)$/.exec(url);
    if (method === 'POST' && streamToolMatch) {
      const toolName = streamToolMatch[1]!;

      let raw: string;
      try { raw = await readBody(req, TOOL_BODY_LIMIT); }
      catch (e) { json(res, 400, { error: String(e) }); return; }

      let input: unknown;
      try { input = raw ? JSON.parse(raw) : {}; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }

      const ac = abortOnDisconnect(res);

      const tool = await resolveToolReady(toolName, ac.signal);
      if (!tool) { json(res, 404, { error: `Tool "${toolName}" not found` }); return; }

      res.writeHead(200, {
        'content-type':  'text/event-stream',
        'cache-control': 'no-cache',
        'connection':    'keep-alive',
      });
      res.write(sseComment('tool stream open'));

      try {
        for await (const ev of tool.executor.execute(input, makeToolCtx(ac, tool))) {
          if (!res.writable) break;
          res.write(sseEvent(ev.type, ev));
        }
      } catch (e) {
        if (res.writable) res.write(sseEvent('error', { type: 'error', message: String(e) }));
      } finally {
        res.end();
      }
      return;
    }

    // --- POST /sessions/:id/prompt ---
    const promptMatch = /^\/sessions\/([^/]+)\/prompt$/.exec(url);
    if (method === 'POST' && promptMatch) {
      const sId = promptMatch[1]!;
      let body: { promptId?: string; answer?: string; cancel?: boolean };
      try { body = JSON.parse(await readBody(req)) as { promptId?: string; answer?: string; cancel?: boolean }; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }
      // The shown prompt, and only if it is the one named. A client that names none (one from before
      // prompts had ids) answers what is shown, as it always did.
      const entry = shownIn(sId);
      if (!entry || (body.promptId !== undefined && pendingPrompts.get(sId)?.get(body.promptId) !== entry)) {
        json(res, 409, { error: 'That prompt is no longer pending for this session' });
        return;
      }
      if (body.cancel) {
        // Give up: reject the prompt (the tool closes its call with an error result) and abandon the
        // turn without disturbing the queue — pump advances to the next submission or idles. The turn's
        // other prompts go with it: it is being abandoned, and a tool still parked on one would hold it.
        // A parallel turn's prompt abandons that turn alone: it shares the session, and `cancelTurn`
        // would stop the running turn it was asked beside.
        for (const parked of parkedIn(sId, entry.traceId)) parked.cancel();
        const ephemeral = ephemerals.get(sId);
        if (ephemeral !== undefined) ephemeral.abort();
        else if (!deps.run.abortParallel(sId, entry.traceId)) deps.run.cancelTurn(sId);
      } else {
        entry.resolve(body.answer ?? '');
      }
      json(res, 200, { ok: true });
      return;
    }

    // --- POST /sessions/:id/env-result --- (answer for a parked web_user_environment round-trip)
    const envResultMatch = /^\/sessions\/([^/]+)\/env-result$/.exec(url);
    if (method === 'POST' && envResultMatch) {
      let body: { callId?: string; ok?: boolean; value?: unknown; error?: string };
      try { body = JSON.parse(await readBody(req)) as typeof body; }
      catch { json(res, 400, { error: 'Invalid JSON' }); return; }
      const entry = body.callId ? pendingEvalCalls.get(body.callId) : undefined;
      if (!entry) { json(res, 409, { error: 'No pending web_user_environment call' }); return; }
      pendingEvalCalls.delete(body.callId!);
      if (body.ok) entry.resolve(body.value);
      else entry.reject(new Error(typeof body.error === 'string' && body.error ? body.error : 'Browser evaluation failed.'));
      json(res, 200, { ok: true });
      return;
    }

    // --- GET /media/[~<partition>/]<fileId> --- (session media, for rendering a thumbnail in history)
    // Everything `GET /files/` is, addressed by ID rather than by name. That is the whole difference and
    // the whole point: `workspace/notes.md` is guessable and a store id is not, which matters for bytes a
    // person attached rather than a tool published.
    //
    // It applies NO gate of its own. Whether these bytes may leave the box is `allowed`, a flag the store
    // persists and the producer opts into per put; which file area the id resolves in is the backend's,
    // via the same opaque `~<partition>` token `/files/` uses. Both answers belong to the layer that
    // implements storage, not to the layer exposing it — a UI can lie about a principal, and one that
    // compared `handle.sessionId` here would be inventing an access rule the store never agreed to.
    const mediaMatch = /^\/media\/(?:~([^/]+)\/)?([^/?]+)$/.exec(url);
    if (method === 'GET' && mediaMatch) {
      const media = deps.files;
      if (!media) { json(res, 404, { error: 'Not found' }); return; }
      let partition: string | undefined, fileId: string;
      try {
        partition = mediaMatch[1] !== undefined ? decodeURIComponent(mediaMatch[1]) : undefined;
        fileId    = decodeURIComponent(mediaMatch[2]!);
      }
      catch { json(res, 400, { error: 'Invalid path encoding' }); return; }

      const read = () => media.get(fileId);
      const filePartition = deps.filePartition?.();
      const handle = partition !== undefined && filePartition
        ? await filePartition.enter(partition, read)
        : await read();
      // Reported as missing rather than forbidden, exactly as `/files/` does: don't reveal that an id exists.
      if (!handle || !handle.allowed) { json(res, 404, { error: 'Not found' }); return; }

      res.writeHead(200, {
        'content-type':  handle.mimeType,
        // Immutable: an anonymous put mints a fresh id per upload, so a given id's bytes never change.
        'cache-control': 'private, max-age=31536000, immutable',
        ...cors(),
      });
      for await (const chunk of handle.stream()) res.write(chunk);
      res.end();
      return;
    }

    // --- GET /files/[~<partition>/]<namespace>/<name> --- (read-only static access; only files marked `allowed`)
    // A browser GET (img/anchor/download) can't send the x-matbot-principal header, so a partitioned file's
    // owning file area rides in the path as an optional leading `~<partition>` segment (minted by
    // url_for_resource). `~` is excluded from partition ids and namespaces, so the segment is unambiguous.
    // The token is opaque here and resolved by the backend that minted it (`FilePartition.enter`) — this
    // route used to re-enter it as a principal, which is a guess at the routing the backend owns.
    // Bare paths are served from the request principal (base in a default deployment) — unchanged.
    const fileMatch = /^\/files\/(?:~([^/]+)\/)?([^/]+)\/(.+)$/.exec(url);
    if (method === 'GET' && fileMatch && deps.files) {
      let partition: string | undefined, namespace: string, name: string;
      try {
        partition = fileMatch[1] !== undefined ? decodeURIComponent(fileMatch[1]) : undefined;
        namespace = decodeURIComponent(fileMatch[2]!); name = decodeURIComponent(fileMatch[3]!);
      }
      catch { json(res, 400, { error: 'Invalid path encoding' }); return; }

      // One read serves and gates: the handle we need to stream also carries `allowed`. A file that
      // isn't servable is reported as missing, not forbidden — don't reveal that the path exists.
      const read = () => deps.files!.getByName(name, namespace);
      // No service ⇒ nothing partitions the file area, so there is only one area a token could name.
      const filePartition = deps.filePartition?.();
      const handle = partition !== undefined && filePartition
        ? await filePartition.enter(partition, read)
        : await read();
      if (!handle) { json(res, 404, { error: 'Not found' }); return; }
      if (!handle.allowed) { json(res, 403, { error: 'Not allowed' }); return; }

      res.writeHead(200, {
        'content-type':  handle.mimeType,
        'cache-control': 'no-cache',
        ...cors(),
      });
      for await (const chunk of handle.stream()) {
        res.write(chunk);
      }
      res.end();
      return;
    }

    json(res, 404, { error: 'Not found' });
  }

  async function close(): Promise<void> {
    // Close all persistent per-session event streams.
    for (const conns of sessionConns.values()) for (const res of conns) res.end();
    sessionConns.clear();
    busyState.clear();

    // Close the multiplexed global event stream(s).
    for (const res of globalListeners.keys()) res.end();
    globalListeners.clear();

    watchAc.abort();                              // ends the firehose subscription
    own?.stop();

    // Settle all pending prompts so callers don't hang. Cancelled, not defaulted: the server going
    // away is not an answer, and a tool reports a cancel as an error rather than acting on it.
    for (const sessionId of [...pendingPrompts.keys()]) for (const entry of parkedIn(sessionId)) entry.cancel();
    pendingPrompts.clear();

    // Reject any in-flight environment round-trips so their tool calls close with an error.
    for (const entry of pendingEvalCalls.values()) entry.reject(new Error('Server shutting down.'));
    pendingEvalCalls.clear();

    await new Promise<void>((resolve) =>
      server.close(err => {
        if (err) {
          console.warn('[frontend-web] Error closing server:', String(err));
        }
        resolve();
      }),
    );
  }

  return { server, close, webEnvTool, prompter: { promptFor } satisfies SessionPrompter };
}

