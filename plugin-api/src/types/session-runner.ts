import type { PipelineEvent } from './events.js';
import type { MessageContent, Session } from './messages.js';
import type { MimeType } from './primitives.js';
import type { Principal } from './principal.js';
import type { SteeringMode } from './steering.js';
import type { PromptFn } from './tools.js';
import type { Store } from './storage.js';

// ── Session runner ──────────────────────────────────────────────────────────────

/**
 * A view onto a session returned by `SessionRunner.open` when observing it. `session` is the
 * authoritative server-side state — committed messages only, ending at the running turn's user message.
 * The in-flight turn and any queued submissions are the delta, delivered over `events`, never overlaid
 * here. `events` is a lazy, per-session live tap: accessing it subscribes to the turn event stream
 * from now (replaying the in-flight turn, then the queue); never touching it costs nothing.
 */
export interface SessionView {
  session:        Session;
  /** Submissions waiting behind the current turn (does not count the running turn). */
  queued:         number;
  readonly events: AsyncIterable<PipelineEvent>;
}

/**
 * What `SessionRunner.open` returns for a submission: the submission's correlation id and the live tap,
 * with no `session`. Reading the session there cost a store round trip in front of every submission, for
 * a field no submitter read, and it was read AFTER the submission had been queued — so a failed read
 * told the caller the submission had failed when it was already running, and a caller that sent it again
 * ran it twice. Without it, nothing `open()` awaits comes after the queueing: if it throws, nothing ran.
 * A session that does not exist is reported on `events` as an `error` whose `failure` is `invalid`.
 */
export interface SubmittedView {
  /** Submissions waiting behind this one's turn, or behind the running turn if this one interrupted it. */
  queued:          number;
  /** Correlation id of this submission: its turn's events carry it. */
  traceId:         string;
  readonly events: AsyncIterable<PipelineEvent>;
}

/** Observe a session without submitting anything. */
export interface OpenOpts {
  sessionId: string;
  signal:    AbortSignal;
  /** Optional caller-supplied correlation id; one is generated when absent. */
  traceId?:  string;
}

/**
 * What a *person* may submit — deliberately a narrow subset of {@link MessageContent}, not all of it.
 * A submission crosses a wire boundary (an HTTP body, a chat platform's update), and widening it to
 * the full union would let a client post a forged `tool-result`, `thinking` block or `marker` straight
 * into persisted history.
 *
 * The three inline media arms are a **boundary form only**: `open()` writes them to the
 * `FileStore` (namespace `session-media`) and replaces each with a `file-ref` before the submission is enqueued, so what persists
 * is always a reference. Bytes are never written into a session document — a 5MB image is ~6.7MB of
 * base64 riding *both* whole-document writes of every subsequent turn, for the rest of the session.
 * A caller that has already uploaded (or, like the web composer, would rather not re-post bytes) may
 * pass the `file-ref` itself and skip the rewrite.
 */
export type UserContent = (
  | { type: 'text';          text: string }
  | { type: 'image';         data: string; mimeType: MimeType; name?: string }
  | { type: 'document';      data: string; mimeType: MimeType; name?: string }
  | { type: 'audio';         data: string; mimeType: MimeType; name?: string }
  | { type: 'file-ref';      fileId: string; name: string; mimeType: MimeType }
  | { type: 'form-response'; values: Record<string, string> }
) & {
  /** Authorship, carried through exactly as on {@link MessageContent} — an in-process caller driving a
   *  session (the skills compiler's scratch run) submits machine-authored content and must be able to
   *  say so. Unlike the arms above this is presentation, not protocol: a remote client asserting it only
   *  makes its own bubble render agent-side, so it costs the boundary nothing to accept. */
  origin?: 'robo';
};

/** Observe a session AND enqueue a submission. The compiler enforces provider/principal here;
 *  a remote frontend deserializing a request body must still validate the wire input itself. */
export interface SubmitOpenOpts extends OpenOpts {
  /** Text plus, optionally, media. Inline media arms are rewritten to `file-ref`s against the
   *  `FileStore` before enqueue; with no file store the submission is refused (see
   *  {@link MediaRejectedError}) rather than silently dropping what the user attached. */
  content:      UserContent[];
  provider:     string;
  principal:    Principal;
  /** When true, this submission may be merged with others drained in the same batch. Default false
   *  (queue mode: one turn per submission). */
  concatQueue?: boolean;
  /** Disposition for a submission arriving while a turn is running (see {@link SteeringPolicy}):
   *  'queue' waits for the turn boundary (default), 'interrupt' stops the running turn — keeping its
   *  committed partial work — and runs this next, 'parallel' answers it now beside the running turn
   *  (see the `parallel` event), 'auto' defers to the registered SteeringPolicy (else the host
   *  default). Meaningless when nothing is running (degrades to a plain enqueue). */
  mode?:        SteeringMode;
  /** Interactive prompt implementation for this submission's turn. The frontend owns delivery —
   *  it must target the frontend's per-session client connections, not a single request. */
  prompt?:      PromptFn;
  /** Stamped on the user message this submission persists as. For an in-process submitter saying what
   *  the message is — a robo-submit (`ROBO_SUBMIT`), the job that sent it — never a wire field: a frontend
   *  does not pass a client's metadata through. Merged into one turn by `concatQueue`, only the first
   *  submission's is kept. */
  metadata?:    Record<string, unknown>;
  /** How much of a `parallel` turn is placed into the session when it settles (see {@link ResultDetail}).
   *  Default `full`. Meaningless for any other disposition: a turn that runs in the session writes its
   *  whole span as it goes. */
  resultDetail?: ResultDetail;
}

/**
 * What a turn run beside the session (a `parallel` submission, a detached turn) places into it when it
 * settles. `full`: the submission and its whole span — thinking, tool calls, their results, its markers
 * and its reply — which is what `determine_provenance` and a follow-up turning on a detail need.
 * `conclusion`: the submission and its final reply as messages, its markers placed in their own right,
 * and everything else wrapped in one `matbot-trail` marker: kept for a person to examine, and never sent
 * to a model, so the trail costs later turns nothing.
 */
export type ResultDetail = 'full' | 'conclusion';

/** Which turn {@link SessionRunner.detach} moves, and what it places back. */
export interface DetachOpts {
  /** The turn to detach: the running turn's traceId, or the root of its resubmission chain. Absent ⇒
   *  whichever turn is running. */
  traceId?:      string;
  /** Default `full`. */
  resultDetail?: ResultDetail;
  /** Why the turn was detached, for a person: "Detached by UI request", "Detached after 5 tool calls by
   *  matbot-auto-detach". It changes nothing about the detach. It rides on each `detach` event and, with
   *  `conclusion`, in the `matbot-trail` marker. A detach already pending keeps the reason it was asked with. */
  reason?:       string;
}

/** The answer to {@link SessionRunner.detach}, given at once: what the detach itself did is reported on
 *  the session's events (`detach`: `pending`, then `detached` or `dropped`), because it lands later. */
export type DetachRequest =
  /** It lands while the turn's tool calls run, or else at its next round. */
  | { outcome: 'pending';  traceId: string }
  /** That turn already runs beside the session: nothing to do. `traceId` is the parallel turn's own. */
  | { outcome: 'parallel'; traceId: string }
  | { outcome: 'refused';  reason: string };

/**
 * Where a turn nobody submitted from a frontend asks its questions — a robo-submit's
 * (`SessionAppender`). A frontend hands a `prompt` with each submission it makes, so a turn started
 * anywhere else has none, and every permission it needs would fall to its non-interactive default. A
 * frontend registers this to say: questions for this session's turns can be put to whoever views it
 * here, whenever they next do — where a person who submitted would have been asked, the session waits,
 * showing as `prompting`, until someone answers.
 *
 * One registered at a time (a registry service). Absent, or answering `undefined`, ⇒ the turn has no one to
 * ask, as before.
 */
export interface SessionPrompter {
  /** A prompt for the turn `traceId` of `sessionId`, called once as that turn is submitted. */
  promptFor(sessionId: string, traceId: string): PromptFn | undefined;
}

/** A session's live state, as {@link SessionRunner.status} reports it. Nothing here is stored: a restart
 *  ends every turn and drops every queue, so all of it is false or zero afterwards. */
export interface SessionStatusReport {
  /** Any of the three below, or a parallel reply still to be placed. */
  busy:      boolean;
  /** A turn is running, or the pump is still settling the one that ran. A write from outside the turns
   *  ({@link SessionRunner.write}) is neither: the session is not busy while one is applied. */
  running:   boolean;
  /** Submissions waiting behind the running turn. */
  queued:    number;
  /** `parallel` turns in flight beside it. */
  parallel:  number;
  /** A turn of this session has asked its submitter's prompt a question nobody has answered yet — the
   *  session is waiting on a person. Counted by the runner over every submission's `prompt`, so it says
   *  the same thing whichever frontend draws the question. */
  prompting: boolean;
}

/**
 * Serialises turns per session. A submission never executes concurrently with another for the
 * same session; the in-memory queue (lost on process restart, by design) absorbs anything that
 * arrives mid-turn. The server is the source of truth: a frontend renders whatever `open()`
 * returns and treats the live `events` stream purely as an optimisation.
 */
export interface SessionRunner {
  open(opts: SubmitOpenOpts): Promise<SubmittedView>;
  open(opts: OpenOpts): Promise<SessionView>;
  /** Abort the running turn (if any), any `parallel` turns beside it, and drop all queued submissions,
   *  emitting `cancelled` for each. Stops everything the session is doing; a person's Stop is `stop`. */
  abort(sessionId: string): void;
  /** Abort the running turn (if any) and drop all queued submissions, emitting `cancelled` for each,
   *  leaving every `parallel` turn running. A turn run beside the session may be long by design (a
   *  detached one is), and a Stop meant for the next question must not end it: each has a stop of its own
   *  (`abortParallel`). A separate method, not a flag on `abort`, for the reason given there. Cancels a
   *  pending detach of the running turn. */
  stop(sessionId: string): void;
  /**
   * Move the running turn out of the way: it continues as a `parallel` turn on a copy holding its work so
   * far, under the same traceId. It lands at once if the turn is running tool calls, which go on in the
   * continuation and are answered there before it calls the model again, and otherwise at its next round:
   * a model call in progress is not handed over. Its head and partial span are not written back to the session; they come
   * back, per `resultDetail`, when it settles, like any parallel turn's. The session is free for the next
   * submission meanwhile.
   *
   * Never waits: the caller may be that turn's own tool call. Refused when no turn is running, when the
   * one named has finished its rounds, when it is being stopped, and when it has a prompt open — a call in
   * the turn is awaiting that answer. `stop`, `abort` and `cancelTurn` cancel a pending detach.
   */
  detach(sessionId: string, opts?: DetachOpts): DetachRequest;
  /** Stop ONE `parallel` turn, leaving the running turn, the queue and any other parallel turns alone.
   *  A parallel turn is the only kind that can be stopped individually: it runs on a nested runner with
   *  a stop of its own, where a queued submission has not started and the running turn is what `abort`
   *  and `cancelTurn` already address. It still settles and writes back its pair, carrying a note in
   *  place of the reply — the submission was made, and dropping it would lose that. A no-op if no
   *  parallel turn of the session carries this traceId. Deliberately its own method rather than an
   *  optional argument to `abort`: an implementation that ignored the argument would silently stop
   *  everything, which is the opposite of what the caller asked.
   *
   *  Returns whether a parallel turn carried the traceId. A parallel turn shares its session's id, so a
   *  caller holding only a traceId — the turn a prompt came from — cannot otherwise tell whether giving
   *  up on it means this or `cancelTurn`, and guessing the latter stops the running turn beside it. */
  abortParallel(sessionId: string, traceId: string): boolean;
  /** Abandon the running turn (if any) WITHOUT touching the queue — `pump` advances to the next
   *  queued submission, or idles. The "give up on this turn" path (a prompt cancel); contrast
   *  `abort`, which also clears the queue. A no-op if nothing is running. */
  cancelTurn(sessionId: string): void;
  /** Snapshot of a session's live state. See {@link SessionStatusReport}. Each change of its `busy` is
   *  announced as a `SessionBusy` notification, so a consumer re-reads this then, rather than asking in hope. */
  status(sessionId: string): SessionStatusReport;
  /**
   * Write session `sessionId` from outside its turns — an append, a rename, an edit of its history.
   *
   * A turn works on an in-memory copy of its session and writes it back whole when it ends, so a write
   * landing during a turn is undone by that write-back. The runner is therefore the session's one writer:
   * it runs `attempt` between that session's turns, in the order writes arrive, and no turn of the session
   * starts until it has finished. Other sessions' turns do not delay it.
   *
   * `attempt` reads the session itself and writes it with compare-and-swap, which still answers any writer
   * outside this runner (another process sharing the store). It resolves `false` only when that CAS lost,
   * to be read and tried again, and `true` once finished, whether or not it wrote; it reports its own
   * failures. `lost` is logged if every attempt loses. It runs as the principal in force at this call.
   *
   * It never runs before this call returns. See {@link SessionWrite} for when awaiting it is safe.
   */
  write(sessionId: string, attempt: () => Promise<boolean>, lost: string): SessionWrite;
}

/** A write handed to {@link SessionRunner.write}. */
export interface SessionWrite {
  /** A turn of the session was in progress, so the write waits for it to end. Then never await `done`
   *  from that turn: its end is what the write is waiting for. */
  deferred: boolean;
  /** Settles once the write has run, however it ended (each failure is logged). Never rejects. */
  done:     Promise<void>;
}

/** A runner and the store it alone reads and writes — see {@link MatbotRuntime.ephemeral}. */
export interface EphemeralRun {
  sessions: Store<Session>;
  run:      SessionRunner;
}
