import type { FileHandle } from './files.js';
import type { MessageContent, Session } from './messages.js';
import type { TurnEntry, Usage } from './provider.js';
import type { FailureClass } from '../errors.js';

// ── Pipeline events ─────────────────────────────────────────────────────────────

/**
 * A turn's own events. `traceId` — the turn that produced it — is the correlation key a frontend routes
 * on (see `SessionRunner`), and every arm here carries it. Grouped by what a consumer does with them:
 * streamed model output, tool progress, live delivery of something already persisted, and the terminals.
 *
 * A turn ends with **exactly one** terminal: `done`, `aborted` (interrupted mid-flight) or `error`. A turn
 * detached from the session (`detach`, `detached`) has not ended: it goes on beside the session under the
 * same traceId, and its terminal is the one it ends on there.
 */
export type TurnEvent =
  // ── streamed model output ──
  | { type: 'text-delta';     delta: string;          traceId: string }
  | { type: 'thinking';       delta: string;          traceId: string }
  | { type: 'system-context'; text: string;           traceId: string }
  | ({ type: 'usage';         traceId: string } & Usage)
  // The provider's own pre-answer work (a local model downloading or loading) — its `progress`
  // CompletionEvent, forwarded. Live-only; superseded by whatever the turn does next.
  | { type: 'progress';       pct: number; message?: string; traceId: string }

  // ── tool execution ──
  | { type: 'tool:start';     callId: string; name: string; input: unknown; traceId: string }
  | { type: 'tool:stdout';    callId: string; chunk: string;  traceId: string }
  | { type: 'tool:stderr';    callId: string; chunk: string;  traceId: string }
  | { type: 'tool:progress';  callId: string; pct: number; message?: string; traceId: string }
  // `durationMs` is the runner's own bracket around the executor — the same number persisted as the
  // call's `span` entry, carried live so a frontend can draw it without waiting for the idle flush.
  // Absent for a call that never ran (a rejected or severed one), which is not the same as 0ms.
  | { type: 'tool:end';       callId: string; result: unknown; isError: boolean; durationMs?: number; traceId: string }

  // ── live delivery of state that is ALREADY persisted; never the source of truth ──
  | { type: 'file';           handle: FileHandle;     traceId: string }
  // Machine-authored content folded onto the running turn's user message (a `screen` hook's
  // `durable` result — e.g. a fired `contextual` trigger), carried live so a frontend draws it
  // immediately. The blocks are already persisted in that user message (origin: 'robo'); this is
  // purely the live-delivery channel, so a live draw matches the reload (which splits the user
  // turn's robo blocks into their own agent-side bubble).
  | { type: 'robo-user';      content: MessageContent[]; traceId: string }
  // Marker blocks appended to the session this turn (e.g. the dispatcher's record of a hook that
  // threw), carried live so a frontend renders them without waiting for a session reload. The blocks
  // are already persisted in the session; this event is purely the live-delivery channel.
  | { type: 'marker';         content: MessageContent[]; traceId: string }

  // ── queue disposition ──
  // A queued (not-yet-running) submission, carried on the stream so a frontend renders it as part
  // of the live "delta" (everything after the last committed message), never from stored state.
  // `queued` is the number of submissions ahead of it (0 ⇒ about to run). Emitted live on enqueue
  // and replayed (in queue order) to anyone subscribing mid-flight.
  | { type: 'queued';         content: MessageContent[]; queued: number; concatQueue: boolean; traceId: string; rootTraceId: string }
  // A mid-turn steer that INTERRUPTED the running turn (see `SteeringPolicy`). Emitted synchronously
  // when the steer is accepted, so the new user bubble lands in correct stream order and a frontend
  // knows the imminent `aborted` (reason 'steer') on `interruptedTraceId` is a yield, not a dead-end:
  // keep that turn's partial work rendered and expect a continuation. `traceId`/`rootTraceId` identify
  // the steer submission itself (the continuation turn). Late subscribers reconstruct the bubble from
  // the pump's per-turn `queued` replay seed / committed store order — this is purely live delivery.
  | { type: 'steer';          content: MessageContent[]; interruptedTraceId: string; traceId: string; rootTraceId: string }

  // A mid-turn submission answered IN PARALLEL with the running turn (`mode: 'parallel'`), which is left
  // untouched. It runs on a private copy of the session's completed turns — everything before
  // `runningTraceId`'s user message — so its events (this one first, then its own turn's, under
  // `traceId`) are live delivery only: its tool calls stay in that copy and are never persisted, and its
  // terminal's `session` is the COPY, not this session. What survives is the submission and its final
  // reply, written back as a user/assistant pair and announced by `merged`.
  | { type: 'parallel';       content: MessageContent[]; runningTraceId: string; traceId: string; rootTraceId: string }
  // A parallel turn's pair has been written into the session. `into` is the turn that was running when
  // it landed: the pair went into that turn's history, ahead of its user message (where the copy it ran
  // on ended), at a round boundary. Absent ⇒ nothing was running and it was appended.
  | { type: 'merged';         traceId: string; into?: string }
  // A detach of the running turn (`SessionRunner.detach`) was asked for (`pending`: it lands while the turn's
  // tool calls run, or at its next round) or will not happen after all (`dropped`: the turn finished its rounds first, or
  // was stopped), or has landed (`detached`): nothing of the turn was written back (the session's history
  // ends before its user message), and it goes on as a `parallel` turn under this same `traceId`, whose
  // events follow, whose terminal is this turn's, and whose work is placed into the session, as any
  // parallel turn's, when it settles. Not a terminal, so a consumer that knows nothing of detaching sees
  // a turn that took longer. `reason` is the one it was asked with (`DetachOpts.reason`), for a person.
  | { type: 'detach';         state: 'pending' | 'dropped' | 'detached'; traceId: string; reason?: string }

  // ── terminals: exactly one per turn ──
  | { type: 'done';           session: Session;       traceId: string }
  | { type: 'aborted';        reason: string; session: Session; traceId: string }
  // `failure` says whether trying again could help (see `FailureClass`); absent ⇒ whatever failed did not say.
  | { type: 'error';          error: string;          traceId: string; failure?: FailureClass }
  // A queued submission dropped before it ever ran (e.g. by `SessionRunner.abort`). It carries no
  // session because nothing ran and so nothing was persisted — but it does have a traceId: the
  // submission it cancels was assigned one at enqueue, and a frontend needs it to retire that bubble.
  | { type: 'cancelled';      sessionId: string;      traceId: string };

/**
 * Events about the *session*, not any one turn — hence keyed on `sessionId` with no `traceId`. Split from
 * {@link TurnEvent} so that absence is type-checkable rather than a comment: `idle` was once the single arm of
 * a 20-arm union without a `traceId`, which every consumer had to know by having read the note saying so.
 */
export type SessionEvent =
  // The runner has fully drained its queue. Emitted once per busy period, *after* `running` flips false,
  // so a consumer can map it to an authoritative busy→idle transition without racing the internal flip.
  | { type: 'idle';           sessionId: string }
  // Accounting has been written onto the turns that caused it, which is after their terminals: the queue has
  // drained, or late spend (a detached classifier's) has landed. `traceId` is the turn whose user message
  // carries it, and `activity` all that message now carries, not what was added, so a consumer replaces what
  // it holds and neither order nor repetition matters. An entry may name another turn: a retract-and-rerun's
  // is kept by the turn it re-ran.
  | { type: 'accounting';     sessionId: string; turns: { traceId: string; activity: TurnEntry[] }[] };

/**
 * The streaming output of a session: its turns' events, plus the session-level ones.
 *
 * Consumers that only ever see one turn (a tool reporting progress, a per-turn frontend) should narrow to
 * {@link TurnEvent} and get `traceId` unconditionally; a subscriber to a whole session takes this union
 * and must handle {@link SessionEvent}'s. Switching on `type` works the same either way.
 */
export type PipelineEvent = TurnEvent | SessionEvent;
