# Hooks and markers

For plugin authors. The design is [design/hooks-and-triggers.md](design/hooks-and-triggers.md) and [design/turns.md](design/turns.md).

## Pipeline hooks

Hooks intercept the turn pipeline. A handler that returns nothing is a pure observer.
`priority` orders within a channel (lower first, default 50).

```ts
type Hook =
  | { on: 'screen';     priority?: number; handler(ctx: ScreenContext):     ScreenResult | void | Promise<…> }
  | { on: 'contribute'; priority?: number; handler(ctx: ContributeContext): Message[] | void | Promise<…> }
  | { on: 'toolcall';   priority?: number; handler(ctx: ToolCallContext):   ToolCallResult | void | Promise<…> }
  | { on: 'toolresult'; priority?: number; handler(ctx: ToolResultContext): { result: unknown } | void | Promise<…> }
  | { on: 'followup';   priority?: number; handler(ctx: FollowupContext):   FollowupResult | void | Promise<…> }
  | { on: 'validate';   priority?: number; handler(ctx: ValidateContext):   ToolInputError[] | undefined | void | Promise<…> };
```

| Hook | When it fires | What it can do |
|---|---|---|
| `screen` | Once per turn, before the first provider call | Replace the `session`; inject `ephemeral` context (this turn only) or `durable` context (folded onto the user turn, persisted + visible, carried live as `robo-user`); append durable `markers`; `abort` the turn; or hand back a `deferred` verdict (below) |
| `contribute` | Before every provider call | Transform the outgoing messages (ephemeral, never persisted) |
| `toolcall` | Before each tool runs | Reject or abort the tool call |
| `toolresult` | After each tool runs | Redact or transform the result; observe for audit |
| `followup` | After the turn commits | `resubmit` a robo turn (head-enqueued, runs next), `retractAndRerun` the turn just committed, and/or append durable `markers` |
| `validate` | Before each tool runs, through **every** door (the model's path, `POST /tools/:name`, `invokeTool`) and on `tools.validate` | Return errors to refuse the call, `[]` to say it is valid, nothing for no opinion. Every `validate` hook is asked and any refusal refuses, so validators co-exist without referring to each other |

**`validate` replaced the `ToolCallValidator` service**, removed in 0.5.0. A service key holds one value,
so a second validator had to capture the first and delegate to it — depending on load order, and on the
other plugin.

**`screen`'s `deferred` verdict** lets a hook race expensive work — a classifier — against
generation instead of gating on it: return immediately, hand back a `DeferredScreen`, and the runner
restarts the turn in-situ if the verdict fires before commit. A hook that would rather block until
the verdict just returns `ephemeral` as usual. `triggers` does both: it waits up to its
`classifierGraceMs` setting (0 unless set) and hands back a `deferred` for a slower verdict.

**`followup`'s `retractAndRerun`** is the inverse of `resubmit`: rather than appending a robo turn
after the response, it *supersedes* it. The pump pops the committed turn back to (and excluding) the
last user message, stashes the popped content in a durable retraction marker (LLM-elided, so a
frontend can render it struck-through and a post-mortem can audit it), then re-runs that same user
turn with `context` folded in ephemerally — or `durable` blocks folded onto the re-run's user
message, for a correction that should outlive the redo. It is self-terminating by design: a
well-formed trigger fires on a *curable* defect that the injected context dissolves on the redo, and
`resubmitDepth` caps an ill-formed one.

Example — redact secrets from tool results:

```ts
services.hooks.register({
  on: 'toolresult',
  handler(ctx) {
    const redacted = scrubKeys(ctx.result);
    return redacted !== ctx.result ? { result: redacted } : undefined;
  },
});
```

**Authorship vs role.** A `followup` resubmission is machine-authored but carried as
`role: 'user'` so the model responds to it. The per-block `origin?: 'robo'` on
`MessageContent` records authorship for *presentation only* — it is never sent to the
model.

### Persisting work computed after a turn

The runner holds **one in-memory copy** of the session for the extent of a turn and commits it at
every exit with an unconditional `store.set` (`end()`, `core/src/runner.ts`). So while a turn is in
flight the runner *owns* the document, and any other writer of that session is clobberable —
including one that compare-and-swaps, because the clobberer does not compare versions. Post-commit
the pump is likewise the sole writer, which is what makes its own unconditional appends safe.

That leaves a real question with two wrong answers. Say a plugin summarises a long conversation and
wants the summary to live on the session as a marker; the summarisation is an LLM call, so it cannot
be done inline without the user paying for it.

- **Await it inside `followup`** and the pump blocks. The hold spans the *whole queue*
  (`machineBusy` in `session-runner.ts`), so the user's next message waits on your summarisation.
  Correct, and silently slow.
- **Fire and forget from `followup`** and the write races the next turn's `end()` and loses.
  Silently.

The answer is neither: compute detached, then land the *write* at the **quiescent edge** — the next
moment nothing holds the machine.

```ts
import { onContextQuiesce } from '@matatbread/matbot-plugin-api';

services.hooks.register({
  on: 'followup',
  handler(ctx) {
    const { id } = ctx.session;
    void summarise(ctx.session).then(marker => {
      // One-shot: unregisters as it fires. The closure holds the work, so there is no pending flag.
      onContextQuiesce(un => { un(); return applyMarker(id, marker); });
    });
    // Returns immediately — the pump moves on and the next turn starts.
  },
});
```

Registering is all a stager does: it **announces** the work, so the barrier engages and an edge is
guaranteed to arrive rather than depending on the machine happening to go idle. And `machineBusy`
waits for staged work before taking its hold, so the next pump run will not read its copy of the
session until your flusher has settled — the window a detached write races is closed, not narrowed.

The latency objection does not transfer, because what is registered is the *write*, not the work:
the next turn waits for a store round-trip, not for an LLM call. Keep it that way. A flusher may
return a promise and the edge will wait for it, which is the point — and also the trap, since a slow
flusher is the blocking `followup` again by another route.

Three practical notes:

- **Re-read at the edge.** It is the first moment the committed document is readable; take it from
  the store rather than closing over the copy your hook was handed.
- **Serialise your own deferred writes.** Two landing at once compare-and-swap the same document
  concurrently. `plugins/edit-session/src/defer.ts` is the worked example: a promise tail plus a
  one-shot quiescer.
- **A quiescer is not bound to your plugin's load extent**, unlike `services.mounted.observe`. A
  one-shot is self-limiting; a standing registration survives `unloadPlugin` and will fire into a
  torn-down closure, so unregister it yourself.

**Or keep the state out of the session entirely.** If what you compute can live in your own
document, write it there and fold it in at `screen` — which may replace the session outright, so one
pass can inject the new summary and elide the previous one. Eliding on entry is also what stops
`followup`'s append-only `markers` from accumulating one summary per summarisation. That path never
writes the session and so has no clobber window at all; reach for the edge when the thing genuinely
belongs *on* the session.

## Markers

A marker is an opaque annotation attached to a session — a cross-reference, a status, a
link — that a frontend can render but the LLM never sees. Markers are persisted with the
session, elided from provider submission, and preserved by compaction.

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface MarkerData {
    'my-plugin': { peerSessionId: string; relation: 'parent' | 'fork' };
  }
}

function markerMessage(data: MarkerData['my-plugin']): Message {
  const marker: Marker<'my-plugin'> = { type: 'marker', creator: 'my-plugin', data };
  return {
    id:        crypto.randomUUID(),
    role:      'marker',
    content:   [marker],
    createdAt: new Date().toISOString(),
    traceId:   crypto.randomUUID(),
  };
}
```

A tool emits one inline with `yield { type: 'marker', creator, data }` rather than building the
message itself.

**Where a tool's marker came from is recorded for you.** The stored block carries `by`, the calls that
produced it, outermost first (`CallFrame`: `tool`, the `plugin` that registered it, and `callId` on the call
the transcript records). A marker your tool yields when called directly has one frame; one it yields when a
composed body called it has the body's call first. You cannot set `by`: the host builds every frame. To ask
"did my plugin write this?", read the frames and compare `plugin`, never anything in `data`:

```ts
const mine = (m: Marker) => m.by?.some(f => f.plugin === 'my-plugin') ?? false;
```

Which frame you look at is the question: a record written by a call your tool made has your plugin's frame
directly above the writer's; one a body wrote after reading your output does not.
