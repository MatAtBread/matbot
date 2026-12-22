# Turns and sessions

How sub-turns, parallel map-reduce, machine-written turns, detaching and session data work, and why each is built the way it is. [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Sub-turns (`single_turn`)

`single_turn` (`core/src/single-turn.ts`; the turn itself is `sub-turn.ts`) runs a prompt apart from the
conversation and returns what it said. Without `tools` it is one request to a model (`singleTurn`): no tools,
no hooks. With `tools: true` it is a **sub-turn**, a full agent turn **executing within the session**, so it
has the session's id, principal, tools and gate answers. Its working is held in an ephemeral run's private
store, which is how a tool avoids writing into a session whose own turn is still running. That is an
implementation detail and not a session of its own: the id is only a key into that store. None of this is the
`mode: 'parallel'` submission, which merges its reply into the session it runs beside; a sub-turn merges no
messages, and that is what gives it a clean return value. What does come back is the **markers its tools
recorded**, below.

**One tool, because whether work has to act is a parameter.** It was two tools, `single_turn` and
`parallel_turns` (every turn an agent turn), and the name did the choosing: a search for "parallel" found the
agentic one for pure language work, and nothing pointed one delegated agent turn at a tool called
"parallel". As one tool, choosing is filling in a parameter, and in probes on DeepSeek and Gemini models set
`tools` correctly from the prompt alone.

**One turn per call; running several is composition.** During 0.5.0's development it also took `turns: [...]`
(never released), several turns run at once with their results returned in order. That gave nothing `Promise.all` over several
calls in a body does not (positions typed per call, a failure caught per call), and it read as the map-reduce
primitive while having nowhere to put a result but its own return value — so a model asked to work through
many items reasoned about how to get the answers back rather than about the task. Where answers go, how many
run at once and what happens when they have all arrived belong to the code holding the promises, or to a
plugin built for that (a parallel map-reduce that appends each answer to the session and then asks for the
combining). The cost is one case: a model with no `function-tools` runs side-by-side calls one after another,
because the runner executes a message's tool calls in order (calls sent together may depend on one another,
which nothing in the protocols rules out). That is slower, not wrong.

**The result is `{ text, toolCalls?, messages? }`**, a plain two-argument contract: `toolCalls` comes with
tools, `messages` with `transcript: true`. It had a generic call signature (`ToolContract`'s third slot)
narrowing each per call, which existed to type `turns` by position and went with it; for one call it bought
two `?`s, and a misspelt field is refused anyway by the ordinary excess-property check, which only the
generic had defeated. A failure is the tool's error, so there is no `ok` to check.

**What a model reads is kept small, and that is a design constraint, not polish.** The description and the
contract text go out with every turn, and every field named in the result is spelt out in them. So the wire
form is one flat turn type (the `system`/`transcript` exclusions are in the call signature and the executor,
not the wire), and a result is `{ text, toolCalls?, messages? }`, without `usage`: spend is accounting,
already on the calling turn's ledger. The description is a probed one: without its example neither DeepSeek
nor Gemini delegated agentic work at all, and an example whose prompt read like a command had Gemini write a
turn as a `bash` call. Change it only with a probe.

**No history is passed, because the caller selects.** The caller has already read the conversation, so what a
turn needs goes in `context`, once, written by the one party who knows the whole task; replaying history would
cost N times on every round for each turn to select the same things for itself. Where a turn only finds out
what it needs by working, it is told the session's id and can read the conversation.

**The tool set is the caller's.** There was an `exclude` list, and it presupposed that a model can judge from
a name which tools are dangerous or necessary. It also could not work by wrapping the registry, because a
body's `tool.x()` resolves from `machine.tools` whatever the runner was given. Session writes do not need the
protection anyway: they go through `run.write`, which waits for the calling turn without deadlocking. So the
guarantee is that the RUN writes nothing to the session, and a tool a turn calls can act as it could from the
calling turn.

**What a sub-turn's tools record comes back, as `single_turn`'s own markers.** A marker a tool yields is its
record about the session (data it kept, a function it defined), and a sub-turn is part of the calling turn's
work, so `runSubTurn` hands every marker its run produced to the caller, which yields them before its result
and the runner stores them as it would any tool's. Core's record of the RUN stays behind: its depth (copied
back, it would raise the session's), a truncation, a retraction, a hook that threw. There is no flag, because
nothing calling a sub-turn can know what its tools will record, so a model would set one at random. A turn
that failed carries nothing, as a crash must not commit half a turn. Inherited markers are not repeated: they are
the seed, which `own` excludes.

**Triggers stand down in a sub-turn.** A trigger judges what a person said and what was said back to them,
and a sub-turn has neither: its prompt is another model's, and its answer goes back to that model, whose own
reply is judged. A model cannot predict a hook outside its loop, so this is a rule, not an option. It was most
of what a sub-turn cost: two classifier calls each. `triggers` reads `subTurnDepth` (plugin-api) and
returns; the hooks are still dispatched, because `function-tools`' `screen` hook is how session functions
reach the turn.

**Depth is a marker in the turn's transcript** (`MAX_SUB_TURN_DEPTH`, `SUB_TURN_CREATOR`), because
`ctx.session` is the one thing every door hands a tool or a hook and a body cannot replace, so nothing has to
remember to forward it. A field on `ToolContext` would be lost at the first door that hand-picks fields, which
is what happened to `appender`. It does not survive a background job, whose turn is a session of its own. The
caller's other markers are copied in too, because a session-scoped function is stored as one.

**`system` is for a turn without tools, and with tools `attach` takes this session's attachments only.** A
sub-turn has the machine's system prompt, and a stored file attached by name would be written into the
session's media as the turn opened; a turn with tools can open a stored file itself.

**A sub-turn appends as any turn does.** Returning a value to the caller and writing to a conversation are
different acts, and a prompt can ask for either ("append the time here and return nothing"), so its appender
passes everything to the machine's, to any session it names. An append naming none goes to the calling
conversation (the run's own session is a private copy nobody reads), and a robo-submit says it came from a
sub-turn. It refused every append until 0.5.0, as a report the caller would relay anyway; that duplication is
the prompt's to avoid, not something to forbid.

**`messages` is opt-in per turn** (`transcript: true`). A tool result is a value in the transcript, so a direct
call would otherwise put N whole transcripts into the conversation before the model could reduce anything.

**Spend is charged to the calling turn by hand.** A sub-turn's entries land on its own head, which is thrown
away, and their roll-up into this tool's scope names a head the calling session does not have, so `flushUsage`
drops them. Re-recording them after the turn puts them on the calling turn, attributed to the tool call. The
other ephemeral callers (a run-now background job, a skill demonstration, frontend-web's `POST /ephemeral`)
lose that spend from the caller's ledger today.

**frontend-web's `POST /ephemeral` is a turn with no conversation** (#135): an act that belongs to none, such as
a panel's, run on a session made for it and streamed back on the request that started it. It is an ordinary
turn, with hooks firing and the tools available (a panel's act needs its tools). Its session is gone when it
ends, and what that means for the turn features that keep a session id: its spend is lost as above;
`remember_fact` records a provenance id that will not resolve, and dream-time already treats such a fact as
`orphanedFrom`; and a trigger's `followup` runs on the run, which `runEphemeralTurn` waits out to `idle`. Its
`matbot-prompt` markers go with the session, so the effect of what was answered has to show elsewhere (the
Permissions panel shows a denial cleared).


## Parallel map-reduce (`parallel_map_reduce`)

`plugins/parallel-map-reduce` asks one question (`mapPrompt`) of each item of a set as concurrent
`single_turn`s and has the conversation combine the answers. It returns at once with a wave id. Each answer
is appended to the conversation under its item as it finishes, a failure included, and once all have
answered `reducePrompt` is asked there as a queued robo-submit, prefixed with the tally (`[w-ab3k: 25 of 26
answered; failed: plum]`). A plugin, not core: it is composition over `single_turn` and the appender, which
core already has.

**One prompt, then the item.** A turn is `mapPrompt` followed by its item — text, or `{ attach }` for a file
to look at — and nothing else. It was a list of turns, each with its own prompt and label plus a shared
`context`: the model wrote N near-identical prompts (output, which is what takes the time, and at 500 items
a considerable cost), and wrote the shared context for the reduce though every map turn received it. With
one prompt it is written once, every turn opens with the same text (so a prefix cache serves it), and a list
built in code (`items: s.items.map(…)`) never passes through the model's output at all. There is no
`context`: what a turn needs to know about the wider task is part of what it is asked, so it goes in
`mapPrompt`, and the conversation is not passed because its history is mostly tool traffic a map turn has no
use for and would be re-sent on every round of every turn. The item names its answer, so there is no label.

**The conversation is the buffer.** The reduce turn reads the answers as history and retrieves nothing, so a
model asked to work through many items reasons about the task rather than about how to get the answers back,
which is what `single_turn`'s `turns` (returned to the caller) made it do. The cost is that the rows stay in
history, so the map step has to make each answer short; that is the condition for using it at all.

**Completion is causal, not observed.** The reduce is asked from the settling of the appends themselves, so it
cannot run before them, and `queue` makes it wait for a turn still running there, whose end writes any append
that turn deferred. No counter, manifest or status read, each of which has the manager infer from state that
the wave is done. The tally is the host's, because the reduce cannot count hundreds of rows reliably and a
failure appended as a row is what lets a missing answer be told from one never asked.

**`tools` defaults to true**, because a map turn exists to do reading the caller should not: probed, Gemini
omitted the flag on every call whose turns had to read a file, each of which would have answered from
nothing. **Stopping the calling turn stops the wave** (the turns run under its signal): what finished stays,
a line says so, and nothing more is asked on the person's behalf. Markers a sub-turn's tools record are not
kept, since the call that could carry them into the session has returned.

Probed against the same guidance written as a pattern in `tool_function`'s description: the tool was used where
each item needed a model to read it (researching several projects from the web), the pattern hardly at all, and
neither for trivial or coupled tasks (an itinerary, a portfolio), where a model that fanned out would have split
one decision into many. Where the items were regular enough to read in code (templated contracts), models did
that instead, which is cheaper and right.


## Session appends

`services.SessionAppender` adds messages to a session — a background job's report, an answer merged back
from elsewhere. An assistant message is written and nothing runs; a **user message is a robo-submit**, run
as a turn (below). A running turn works on an in-memory copy of its session and
writes it back whole on exit, which is what keeps the store a set of completed turns; so an append is
checked at once (a missing session is reported to someone who can act on it) and **written by the
session's runner** once no turn holds that session (`SessionRunner.write`), then announced. With no turn to
wait for, that is at once, and the append settles once written, reporting a write that could not land. With
one, it settles on acceptance: the caller may be that turn, and awaiting the write would deadlock.

**Two notifications, deliberately.** The write raises the usual `ItemChange` (the session changed); a
`SessionAppend` beside it carries which message ids arrived — the one thing a re-read cannot recover, since
a turn adds messages too. A frontend draws those into the open thread; a chat bridge forwards them to the
chat that mirrors the session (telegram). `AppendMessage` is plain user/assistant text by construction:
an append arrives unasked into a history replayed on every later turn, so the arms carrying protocol state
(an unpaired `tool-use`, an unearned `thinking` signature) cannot be expressed.

**A background job never writes a session.** It shares its parent's medium but none of its parent's turns,
so a write from the job would land under one of them unseen and be undone by its write-back. The host seeds
an appender in every process and it refuses in a job; `matbot-background-jobs-node` registers one in the job
that forwards over the IPC channel to the parent, which applies it (as the job's creator, labelled with
the job from the channel — not from anything the job says). `session_action` rename/hide/unhide and
`session_edit` refuse in a job outright. The same channel carries what else the job changes back to the
parent's bus — **`ItemChange` only**: a registry change describes the job's own process (every job
registers its tools at boot) and relayed would rebuild the parent's type index and tool search per spawn.

An in-process job (`matbot-background-jobs`) is the same rule reached the other way: it runs on an ephemeral
run (`services.ephemeral`), so its own session is in a private memory store no other turn can see, and it
reports through the appender its runner hands tools as `ToolContext.appender` — the scheduler's, which labels
the message with the job and points it at the job's conversation. Its framing rides in its first message,
never the system context, which is machine-wide.

### Robo-submit

**An appended user message is answered.** It used to be written and left: a user message nothing answered,
which providers fold into whatever the person types next (adjacent user messages merge on the wire), so the
model read the two as one request, and a redo re-ran the job's message instead of theirs. No caller has a
use for that, so the role is the switch: `role: 'user'` hands the message to the runner as a submission
(`run.open`), which persists it when its turn starts and answers it, and the append settles on acceptance
with the turn's `traceId`. It is how a job that found something asks the conversation what to do about it,
rather than only saying so (`session_action append` with `submit: 'queue'`, or another mode).

Each property of it is the default that keeps a person in charge:
- **Its author says how it meets a running turn** (`AppendSubmit.mode`, required: `queue`, `parallel` or
  `interrupt`; `session_action`'s `submit`, where absent means no turn at all). What decides it is whether
  the request depends on messages appended before it. A parallel turn runs on a copy cut when it was
  asked, holding neither the running turn's work nor the appends waiting for that turn, whereas a queued
  or interrupting one starts after the runner has written every pending append. Only the request's author
  knows which it needs: not the appender, and not a job, which cannot even tell whether the session is
  busy. It was always `parallel`, on the reasoning that anything else stops or waits on a person's turn,
  and then `queue` when the target was the caller's own session; both guessed at a fact only the author
  has, and a delegated worker's appended results then went unseen by the request about them.
- **Robo-authored, run as the appender's caller** (a job's creator, whose session it is) **on the session's
  own model** (the last message's `providerName` still configured, else the first configured). A job never
  chooses an identity or a model. Its blocks are `origin: 'robo'` whatever the caller says.
- **Alone.** An append holding a user message holds nothing else: anything written beside a turn that may
  run in parallel has no order to it.
- **Attributed to the model** (`withSenderShown`). Nothing else on the wire says who sent it, and a model
  told nothing answers a job's question as the person's ("as you asked…"). So the outgoing copy, never the
  store, opens it with `[Sent by <from>, …]`, `from` being `AppendMessage.from`, which whoever knows the
  sender sets (the jobs scheduler, the sub-turn), never the job itself. Fixed per message, so cache-safe.
- **Asked where the session is viewed** (`SessionPrompter`). A frontend hands a `prompt` with each submission
  it makes, so a turn started elsewhere had none, and every gate it met fell to its non-interactive
  fallback. frontend-web registers one that parks the question on the session as a submitter's would be,
  so the session shows `prompting` until someone opens it and answers. The runner counts unanswered prompts
  itself (`SessionStatusReport.prompting`), so that state is the same whichever frontend draws them.
- **Bounded by a person, not a counter.** Past `UNATTENDED_ROBO_SUBMITS` in a row with no message from a
  person between them, the runner asks before the next turn starts (`tools.robo-submit`, subject the
  session; *for this session* is the answer for a genuinely iterative job). Nobody to ask ⇒ it stops. Asked
  before anything is written, so a refusal leaves no unanswered message behind. A refused submission is
  `cancelled`.

**`origin: 'robo'` meant two things, and this split them.** It said who wrote a message and, implicitly,
that it was not a new request — triggers skipped a wholly robo user message and looked past one for "the
last genuine user message", which is right for a `followup` resubmit, which continues the turn before it. A
robo-submit is machine-written AND a request. So the second meaning is now its own fact: the host stamps a
robo-submit's message `metadata[ROBO_SUBMIT]` (via `SubmitOpenOpts.metadata`, an in-process field no
frontend passes through from a client), and `isRequest(message)` — a person's message or a robo-submit —
is what triggers and the turn counter ask. `origin` is left to presentation. The mark is on the robo-submit,
not the resubmit, so history written before it reads exactly as it did.


## Detach (`SessionRunner.detach`)

A turn can be almost all research and almost no answer, and the moment to move it out of the way comes after
the work has visibly grown, not before. `detach` moves the running turn aside and goes on with it as a
**`parallel` turn** on a copy holding its work so far, under the same traceId. From then on it is
a parallel turn in every respect: the same prompt routing, the same placement when it settles, its own ■
(`abortParallel`). There is no new session, so no fork, title, lifetime or owner to decide.

**Nothing of the stopped turn is written back.** A stopped turn normally commits its head and partial span;
a detached one writes the session back cut short before its head (`RunSessionOpts.detach`), through the same
write-back funnel, so a parallel pair placed meanwhile ahead of the head is kept exactly as on any commit. Its
head and span go to the continuation instead, or the trail would be both in the session and in the worker.
The session then holds no stub: as with any parallel turn, the head is in the store only once it settles, and
the live stream shows it meanwhile. History ends before the head, so the wire stays valid and the next
question runs at once.

**While its tool calls run, from inside or outside.** A tool call is where a turn spends its long minutes,
so a detach asked while the round's calls run lands at once, and those calls go on in the continuation
(`TurnCarry.round`): the same calls, their reads already in flight, not run again. The copy then holds calls
not yet answered, which is not valid wire, but no one sends it: the session is written back cut before the
head, and the continuation finishes the round, `toolresult` hooks included, before it calls the model. The
calls are stopped by what stops the turn they belong to, so they move from the session's running turn to the
detached turn's own ■ as it lands, and the session's Stop no longer reaches them. Asked while the model is
answering, the detach lands at the round's tool calls, or at the next round top: a model call is bounded,
and handing over a half-read stream gains little. `detach` itself never waits: it records the request (a
`detach` event, `pending`), wakes the turn, and returns, which is what lets a turn's own tool call detach it
without deadlock; that call is then itself one of those handed over. Where it lands, the turn asks again
whether it is still the one meant and not being stopped. A turn that answers first, or is stopped,
drops the request (`detach`, `dropped`): **Stop means stop**. An `interrupt` arriving while a detach is
pending queues instead: the detach lands, and the message runs in the session it leaves free.

**Refused** with no turn running, for one whose rounds are over (it has answered; wrapping a finished turn's
trail after the fact is a different feature), for one being stopped, and while the turn has a **prompt** open,
since a call in it is awaiting the answer. Prompts are counted per turn as well as per session for this
reason, so a parallel turn prompting beside it does not block it. A turn that is already parallel answers
`parallel`: the parallel turn's nested runner reports each turn it starts (`turnStarted`), so a tool call from
a resubmission inside it, whose traceId is its own, is still recognised as that parallel turn's.

**The continuation is the same turn, not a new one.** It adds no user message, like a redo, and it does not
run `screen` again: screen hooks run once per turn, and a second run would fire a trigger's side effects
twice and fold a `contextual` correction onto the head twice. Skipping screen outright would be just as wrong,
since the turn tools it offered must still be offered. So what screen returned is handed across (`TurnCarry`),
together with the rounds already spent against `maxRounds` and the media tools handed the model. A raced
screen verdict still in flight reaches its `followup` in the worker, which runs under the same traceId. Every
hook then fires as often as for an undetached turn: `followup` runs once, in the worker, because the run that
was detached ends on no `done`.

**No terminal at the detach.** The landing is a `detach` event (`detached`), not a terminal: the turn has not
ended, it has changed lanes, and its one terminal is the one it ends on in the worker, under the same traceId.
A consumer that knows nothing of detaching therefore sees a turn that took longer, and closes it when it
really closes. A terminal of its own would have been a breaking change for every consumer that closes a turn
on `done`, `aborted` or `error`, and passing it off as one of those was worse: an `aborted` drops a turn's
work from a client's view, and a `done` offers the previous turn's reply as its answer. What such a consumer
misses is only that the queue is free, and that the terminal's `session` is the worker's copy, as for any
parallel turn.

**Where it lands.** A parallel pair goes ahead of the head its copy was cut at. A detached turn's copy was cut
at its own head, which is no longer in the session, and so was any parallel turn's copy cut while it ran. For
both, the session's history now ends where the copy did, so the pair goes ahead of whichever turn is running
when it settles, or at the tail with none (`detachedHeads`).

**Accounting.** The continuation keeps the head, so its spend lands where the turn's always would. What the
turn spent before it was detached is held back from the flush until its pair is placed: `flushUsage` drops an
entry whose head is not in the session, and until then it is not.

**From a tool (`session_action` `detach`).** Naming a session, anything in the process holding that session's
runner may detach the turn running there: the HTTP tool door, a background job run in-process, a sub-turn.
Naming none, the target is the calling turn, found as the traceId of the last user message in `ctx.session`;
a parallel turn calling it gets `already-detached`, which is the no-op it should be. That default exists only
for a call that has a session of its own in this runner, so it is refused from the HTTP door (`#http`) and
from a run on a private copy (a job's, a sub-turn's: `ctx.appender` is set), whose session no runner here
holds. A job in its own process is refused outright: its parent's runner holds the turns, and the channel to
it carries appends, not control.

**A reason, for a person.** `reason` on `detach` says why it was asked, in words someone can read beside the
turn: "Detached by UI request", "Detached after 5 tool calls by matbot-auto-detach". It changes nothing about
the operation. Without it a turn that moved aside on its own is unexplained, and whatever moved it is the only
one that knows why. It rides on each `detach` event, so a frontend has it when it draws the turn's parallel
pane, and with `conclusion` it is kept in the `matbot-trail` marker, which is where the moved work is later
seen. A detach already pending keeps the reason it was first asked with, as it keeps its `resultDetail`.

### Result detail (`resultDetail`)

A parallel turn places its whole span, which is right where provenance matters and wrong where the trail is
incidental research that every later turn would re-read. `resultDetail` on `detach` and on a `parallel`
submission chooses: `full` (the default, unchanged), or `conclusion`, which places the head and the final
complete assistant message as messages, and **wraps the rest of the span in one `matbot-trail` marker**: kept
for a person to examine, never sent to a model. Markers inside the span are **lifted out** rather than wrapped,
because each is a record some reader finds by scanning the session (a `session_data` entry, a session
function, a trigger's guard) and none costs a model anything. The final reply is kept **whole, its thinking
included**: a provider's round-trip token is not ours to strip, and no later turn pays for it, since every
adapter elides a historical thinking block. A turn that ended without a reply places the
note it always did. The conclusion does not point at the wrapper, since that invites the model to look:
wanting the trail from a `conclusion` means `full` was the mode to ask for. The API and `session_action`
default to `full`; a frontend's detach gesture may default otherwise.

**`stop` beside `abort`.** `abort` ends everything the session is doing, parallel turns included. Once a
parallel turn can be long by design, a person's Stop on the next question must not end it, so `stop` ends
only the running turn and the queue. It is a separate method rather than a flag on `abort`, for the reason
given on `abortParallel`.

## Session data (`session_data`)

`plugins/session-data` keeps a JSON value in a session as a **marker** and reads it back by a short id, so a
tool's output can be handed to a later step — a query's rows to a chart, turns apart — without the model
reading it. Being a marker, an entry is private to its session, shared when the session is, carried by fork and
compaction, gone with a cut back past it, and never sent to a model. The write that matters is from a
`tool_function` body (`const rows = await tool.q(…); return tool.session_data({ action: 'write', … })`): what
the model reads back is the entry's id, description and type, never its data. Neither the producing nor the
consuming tool knows the plugin exists; the body is the glue, which is why a ref is a plain id and not a
scheme: it only ever goes back to `session_data`.

**A marker from a nested call is kept.** `makeToolBox` passes a callee's `marker` events to its `onEvent`,
which `function-tools` yields as its own. It kept only the result, so a callee that recorded something
reported success and its record was gone — a session `define` made from a body said "Defined" and did not
exist the next round.

**Write-once, capped at 64KB of JSON** (`MAX_ENTRY_BYTES`, refused as `invalid` with the size, saying to use a
tool that takes data of that size — naming none, because which storage tools an install has, and what it calls
them, is not this plugin's to know). The session document is written whole at every turn's start and end,
which is why session *media* is always a reference; this is the deliberate exception, and the cap is its price.
An entry never changes (`drop` is a later tombstone, which frees nothing), so a fork shares no mutable state.

**Readable within the call that wrote it.** A tool's markers reach the session when its call ends, so a body
that writes and reads would find nothing. The pending writes are keyed on the session OBJECT the call was
handed: every call inside it is handed that object, and the runner moves on to a new one carrying the
markers, so the cache covers exactly the window and is never cleared. Not the quiescent edge — that is
machine-wide and says nothing about when one call's markers land. A sub-turn is a new object, so it does not
see a write its caller has not finished.

**A registered tool with one contract, typed per session at check time.** `read` is a `Call`-slot generic,
`<K extends string>({ id: K }) => Promise<SessionDataRead<K>>`, which looks `K` up in this tool's key of
`SessionTypes` — empty in every declaration. A check made on a session's behalf (`execute`, a session
`define`, its re-`check`, `types`) appends what `sessionType(session)` answers: a map from each held id to the
type inferred from its value (`shapeOf`). So a literal id read in a body is typed exactly, and its rows pass to
a typed tool with no narrowing; an id not held, or known only at run time, reads `unknown`. A global function
is checked with nothing appended, so its reads are `unknown` and narrowed, and a read the session running it
does not hold fails at the call, reported. That is the reason it is registered: it was a turn tool, rebuilt
each round with an arm per entry, and a global function could not call it at all — a rule borrowed from
session functions, which genuinely exist in one session only, where `session_data` exists in all of them.

Why each piece is the shape it is:
- **The type is inferred from the value, not the writer's static type.** An entry never changes, so a type
  describing this exact value is exact; the static type of what was written is wrong after the JSON round
  trip (a `Date` reads back as a string, `undefined` and methods are gone), and a direct model write has none.
  It is re-derived on every read rather than taken from the marker, because it is spliced into a check as
  source and a stored string is whatever last edited the session file.
- **A map looked up by one generic, not an overload per entry.** Checker time and the size of "No overload
  matches this call" grew with every entry; a lookup costs the same however many a session holds.
- **`SessionTypes` lives in plugin-api** because the generated tool types are one file that copies a package's
  own declarations into itself, and an augmentation cannot add a new name to another module: plugin-api is
  the one module every check resolves. Keyed by tool name and written by the checker, so a tool fills its own
  key and no other.
- **The description never changes.** It listed the held entries, so every write changed a tool definition,
  which sits ahead of everything in a provider's prompt cache and discarded it for the whole conversation.
  `list` finds what a session holds.
- **The written type is not carried through a just-written id.** `write<T>` returning an id that `read` turns
  back into `T` is the JSON round-trip lie again, and the body already holds the value it wrote.


## Markers

Opaque, durable annotations in the message stream — `{ type: 'marker', creator: string, data: unknown }`. Stored as marker-role messages, **elided from LLM submission**, **persisted unchanged**, **preserved by compaction** (which writes its own: a `compacted` marker holds the thinking, tool calls and results it hid from the model). A tool emits one via `marker` `ToolEvent`; the triggers dispatcher collects and persists them for silent-side-effect trace. For type safety, augment `MarkerData` registry (same pattern as `MatbotServices`).

**A tool's marker says which calls produced it, and the host says so, not the tool** (`by: CallFrame[]`,
outermost first). The runner stamps the call it made (`tool`, the registering `plugin`, `callId`); a
`makeToolBox` stamps each nested call it makes (`tool`, `plugin`), ahead of the frames its own callees
added; `single_turn` hands a sub-turn's markers back still carrying the frames its runner stamped. The
stored block is built from `creator` and `data` alone, so a `by` on the event a tool yields is never read,
and the frames a nested call carries up ride on a symbol only `withCallFrames` (plugin-api) writes, which JSON
cannot carry and so model-authored data never can.

It exists because a reader often needs to know who WROTE a record without trusting the record: an entry
of `session_data` that a governed query wrote itself, through a nested call, is a different fact from the
same rows read back and written again by a composed body, and only the frames tell them apart (the body's
write has `tool_function` above `session_data`, the query's has the query tool). Decide on `plugin`, the
host's stamp of who registered the tool; `tool` is the name it was called by, which a wrapper or a reload
can change. `callId` is on the runner's frame only, because only that call is recorded in the transcript to
be joined to. A marker with no `by` came from no tool — a hook, the runner's own bookkeeping, a trigger's
dispatch, or a session written before 0.5.0 — and its absence answers nothing.

**A question a turn asks leaves a `matbot-prompt` marker** (`PromptRecord`), written by the runner as the
question settles: the channels a turn hands its tools (`ToolContext.prompt`, and the `ask` behind `ctx.gate`)
are wrapped once, in `runSession` (core `prompt-record.ts`). The runner writes it, not a frontend when
the answer arrives, because a turn writes its in-memory session back whole and would undo a write from
outside. Writing it in core also means every frontend gets the record. It is carried live as it settles,
ahead of the call's end, and written after the round's tool message. Only a pick is kept, by its label;
whatever was typed may be a secret and is recorded as answered with no value. A gate decided by its
fallback, with nobody there, is recorded as `unattended`. A stand-in prompt is never wrapped: its identity
is how a gate or a sub-turn knows nobody is there. A channel already recording is not wrapped again, so a
sub-turn asking through its caller's channel is recorded once, in the conversation the person sees.

