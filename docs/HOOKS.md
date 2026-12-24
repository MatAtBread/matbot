# Hooks and markers

A **hook** is code that steps in at a fixed point in a turn: before the model is called, before a tool
runs, after the turn is saved, and so on. Hooks are how a plugin changes what happens in a conversation
without being a tool the model has to choose to call. If you think of the model as the part that
computes, hooks are the interrupts: something happens, and ordinary code runs in response, involving the
model only if it decides to. (See [The ideas behind matbot](IDEAS.md#1-the-model-is-a-component-not-the-computer).)

A **marker** is a note a plugin attaches to a session: a link, a status, a record of something that
happened. Frontends can show markers and audits can read them, but the model never sees them.

This page covers both, for plugin authors. The design is in
[design/hooks-and-triggers.md](design/hooks-and-triggers.md) and [design/turns.md](design/turns.md).

---

## Pipeline hooks

### Where each hook fires

Here is a turn, with the point at which each hook fires:

```
your message arrives
  │
  ├─ screen        once, before the first model call: add context, change the session, or stop the turn
  │
  ├─┬─ contribute  before every model call: adjust what is sent (never saved)
  │ │
  │ │  …the model replies, and asks for tools…
  │ │
  │ ├─ toolcall    before each tool runs: allow, reject, or abort
  │ ├─ validate    as each tool starts: is the input acceptable? (on every route, not only the model's)
  │ │    …the tool runs…
  │ └─ toolresult  after each tool runs: redact or transform the result
  │   (repeat while the model asks for tools)
  │
  └─ followup      after the turn is saved: queue another turn, or retract this one and redo it
```

### Registering a hook

Register hooks from your plugin's `setup()` with `services.hooks.register(…)`. A handler that returns
nothing is a pure observer: it watches without changing anything. When several hooks share a channel,
`priority` sets the order (lower runs first; the default is 50).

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

**Why `validate` is a hook and not a service.** It replaced the `ToolCallValidator` service, removed in
0.5.0. A service key holds one value, so a second validator had to capture the first and pass calls on
to it, which made it depend on load order and on the other plugin. As a hook, every validator is asked
and any refusal wins, so validators can sit side by side without knowing about each other.

**Racing a slow check: `screen`'s `deferred` verdict.** Some checks are slow (a classifier is a model
call), and making every turn wait for one would make every turn slower. Instead, a `screen` hook can
return immediately with a `DeferredScreen`, and let the model start answering. If the verdict arrives
before the turn is saved and says something should change, the runner restarts the turn on the spot. A
hook that would rather wait for its verdict just returns `ephemeral` as usual. `triggers` does both: it
waits up to its `classifierGraceMs` setting (0 unless set), and hands back a `deferred` for anything
slower.

**Redoing a turn: `followup`'s `retractAndRerun`.** This is the opposite of `resubmit`. Rather than adding
a new machine-written turn after the response, it *replaces* the response:

1. The pump removes the saved turn, back to (but not including) the last user message.
2. It keeps what it removed in a retraction marker. The model never sees it, but a frontend can show it
   struck through, and anyone reviewing the session later can see what happened.
3. It runs the same user turn again, with `context` added for this run only, or with `durable` blocks
   added to the user message, for a correction that should last beyond the redo.

This is designed to stop by itself. A well-made trigger fires on a defect that the added context *fixes*,
so the redo doesn't trigger it again. For a badly made one, `resubmitDepth` puts a cap on it.

Example: redact secrets from tool results.

```ts
services.hooks.register({
  on: 'toolresult',
  handler(ctx) {
    const redacted = scrubKeys(ctx.result);
    return redacted !== ctx.result ? { result: redacted } : undefined;
  },
});
```

**Who wrote it, and who it is from.** A `followup` resubmission is written by the machine, but it is sent
with `role: 'user'` so that the model responds to it. The per-block `origin?: 'robo'` on `MessageContent`
records that it was machine-written, for *display only*; it is never sent to the model.

### Saving work you computed after a turn

This section is about a trap that is easy to fall into, and how to avoid it.

While a turn runs, the runner holds **one in-memory copy** of the session, and when the turn ends it
saves that copy with an unconditional `store.set` (`end()`, `core/src/runner.ts`). So during a turn the
runner *owns* the session document, and anything else that writes to it can be overwritten. That
includes a careful compare-and-swap write, because the runner's own save doesn't compare versions. After
the turn is saved, the pump is likewise the only writer, which is what makes its own appends safe.

Now suppose a plugin summarises long conversations and wants to store the summary on the session as a
marker. Summarising is a model call, so it can't happen inside the turn without the user waiting for it.
There are two obvious ways to do it, and both are wrong:

- **Wait for it inside `followup`**, and the pump stops until it's done. The hold covers the *whole
  queue* (`machineBusy` in `session-runner.ts`), so the user's next message waits for your summary.
  Correct, but silently slow.
- **Start it from `followup` without waiting**, and its write races the next turn's save, and loses.
  Silently.

The right way is to do the work on the side, then hand just the *write* to the session's runner.
`services.run.write(sessionId, attempt, lost)` makes the runner the session's one writer: it runs
`attempt` between that session's turns, in the order writes arrive, and no turn of that session starts
until it has finished. Other sessions' turns aren't delayed.

```ts
services.hooks.register({
  on: 'followup',
  handler(ctx) {
    const { id } = ctx.session;
    void summarise(ctx.session).then(
      marker => services.run?.write(id, () => applyMarker(id, marker), `[my-plugin] summary of "${id}" lost to concurrent writes.`),
      e => console.error(`[my-plugin] summary of "${id}" failed:`, e),
    );
    // Returns immediately — the pump moves on and the next turn starts.
  },
});
```

`attempt` reads the session itself and writes it with compare-and-swap, which still answers a writer
outside this runner. It resolves `false` only when that CAS lost, to be read and tried again, and `true`
once finished, whether or not it wrote; `lost` is logged if every attempt loses. It never runs before
`write` returns, and the returned `deferred` says whether it is waiting for a turn — which may be the
caller's own, so never await `done` from inside a turn of that session.

The delay problem doesn't come back, because what you hand over is the *write*, not the work: the
session's next turn waits for one store round trip, not for a model call. Keep it that way. A slow
`attempt` is the blocking `followup` all over again.

Two practical notes:

- **Re-read in `attempt`.** It is the first moment the committed document is readable; take it from
  the store rather than closing over the copy your hook was handed.
- **Your writes are already serialised.** The runner runs a session's writes one at a time, in arrival
  order. `writeEdit` in `plugins/edit-session/src/index.ts` is the worked example.

**Or keep the state out of the session entirely.** If what you compute can live in your own
document, write it there and fold it in at `screen` — which may replace the session outright, so one
pass can inject the new summary and elide the previous one. Eliding on entry is also what stops
`followup`'s append-only `markers` from accumulating one summary per summarisation. That path never
writes the session and so has no clobber window at all; reach for `SessionRunner.write` when the thing genuinely
belongs *on* the session.

## Markers

A marker is a note attached to a session: a cross-reference, a status, a link. A frontend can show it,
but the model never sees it. Markers are saved with the session, left out of what is sent to the model,
and kept when a session is compacted.

To define one, add its data shape to `MarkerData`, keyed by a creator name of your own:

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
