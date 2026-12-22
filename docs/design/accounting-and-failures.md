# Accounting and failures

How matbot records what each model call cost and on whose behalf, and how a failure is reported so that whoever asked can decide whether to try again. For the practical side, see [Writing a tool](../TOOLS.md#when-things-go-wrong). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Accounting

matbot guarantees **fidelity and attribution**; semantics are a consumer's. The model was raised by
[issue #38](https://github.com/MatAtBread/matbot/issues/38): accounting was the one part of the persisted model
with no extension point.

### The origin problem

`Usage` was five fixed slots: `inputTokens`, `outputTokens`, `costUsd?`, `cacheReadTokens?`,
`cacheCreationTokens?`. That **closed** target made every adapter normalise *destructively*. The fault was the
closed target, not the normalising. An adapter mapping its protocol's vocabulary is the right party doing the right
job; it was lossy only because what did not fit had nowhere to go.

- anthropic mapped `input_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens` straight across,
  flattening the 5-minute and 1-hour cache-write tiers (priced differently) into one number;
- openai-compat computed `inputTokens = prompt_tokens - cached_tokens`, re-interpreting the endpoint's figure so it
  would mean what anthropic's means;
- google folded `thoughtsTokenCount` into `outputTokens`, erasing a distinct billing category.

Four consequences followed, and they are the whole motivation:

1. **`costUsd` was dead by construction.** It was declared, summed and rendered by the CLI, and no adapter ever set
   it. A rate table *cannot* be correct when keyed on slots that already discarded the tier, the modality and the
   reasoning split.
2. **Figures could not be reconciled.** `inputTokens` no longer equalled `prompt_tokens`, so a matbot total and a
   vendor dashboard disagreed with no way to explain why.
3. **Duration was measured and thrown away.** The runner timed each tool call for the `toolresult` hook and
   persisted nothing, so a consumer re-derived it, worse, from event arrival times. The provider call was never
   timed.
4. **Out-of-band spend was dropped or misfiled.** The sink was only drained by slicing per tool call, so a
   completion run from a hook (the triggers classifier, a router, an auto-compaction) appended a record nothing
   read. The classifier is detached, so whether its spend vanished or landed on whichever tool was running was a
   race.

So consumers kept parallel records. Each had its own per-turn event log, its own service itemising hook-run
completions, and token figures duplicated beside the message's usage. Their aggregate disagreed with the
itemisation by construction.

### The line: fidelity and attribution, not semantics

There are exactly two things only matbot can do.

**Fidelity**: retain what the endpoint actually said, so nothing an adapter interprets is destroyed on the way past.
This is not an argument against normalising. It is an argument against normalising **over** the original.

That distinction is empirical. One prompt sent to DeepSeek direct, through its own Anthropic-compatible endpoint,
and through Azure gives a clear hierarchy:

> **Protocol (dominant) > Model (feature richness) > Host (capability ceiling & stripping)**

- **Protocol** fixes the wire shape (`choices[]` vs `content[]`, `prompt_tokens` vs `input_tokens`,
  `finish_reason` vs `stop_reason`), invariant across host and model.
- **Model** decides which optional features exist at all: the reasoning split, cache detail, latency telemetry.
- **Host** can only *withhold* within that shape, or add platform extras. Azure returns no `reasoning_content` for
  DeepSeek where the direct endpoint does, and a different `prompt_tokens` (it injects no jinja template
  overhead).

One caveat on the host tier. Every call compared was a single uncached request, so *absent* and *zero* cache
fields cannot be told apart in that data. Azure omitted `prompt_tokens_details` / `prompt_cache_*` where the direct
endpoint sent explicit zeros.

That does not show whether Azure strips the capability or omits zeros. The two differ: under the second, a consumer
still gets the numbers when they matter. Settling it needs a repeated prefix through Azure, and nothing here
depends on the answer.

So per-deployment vocabulary drift needs no normalising layer of its own. Azure-DeepSeek and direct DeepSeek speak
the *same* protocol with *fewer fields populated*, and the party that already owns a protocol is the adapter.

What host variation demands is a discipline: **absent stays absent, and an explicit zero stays an explicit zero.**
A missing `prompt_cache_hit_tokens` has at least three causes. The host withholds the capability, the endpoint
omits zero-valued keys, or the call had no cache activity. An adapter that writes `cacheReadTokens: 0` for it has
manufactured a measurement, destroying the very distinction an auditor needs.

The adapters once lost this the other way: all three guarded the cache fields on truthiness (`cached > 0 ? … :
{}`), so an explicit `cached_tokens: 0` (as DeepSeek direct sends) was recorded as nothing. Each now guards on
**presence, not truthiness**. Never synthesise a value the endpoint did not send.

This is the strongest argument for verbatim retention, stronger than the vocabulary argument it replaced. Retention
keeps the present-zero/absent distinction for free, because it never has to decide. A fixed slot cannot say "the
endpoint didn't tell me" in a way a consumer can tell apart from "the endpoint said none".

**Attribution**: say *where* in its own control flow a completion happened: which turn, which round, inside which
tool call, from which hook. No adapter and no plugin can recover this afterwards. It is the same category as the
principal: a fact about the harness's own execution, not about the endpoint.

Everything past that line is policy: rate tables, prices, what a "task" is, how to group spend, reconciling two
deployments of one model. Each is a *query plus a rate table*, and belongs to a plugin.

The test is **non-prevention**. An API that omits the attribution coordinate makes per-tool auditing impossible for
*anyone*, because the fact is unrecoverable after the turn, so the coordinate is intrinsic. A rate table is
prevented by nothing.

### A log, not a fold

The tempting shape is per-provider totals, `Record<providerName, counters>`. One turn does span providers: a turn
on Opus may classify triggers on DeepSeek and invoke a tool that calls Gemini. But keying by provider is **already an
aggregation policy**, the only opinionated thing in an otherwise neutral record, and it destroys the other groupings.

| Question | Grouping |
|---|---|
| what does this tool cost? | by call-site |
| what does this user cost? | by the bag's principal |
| what does this session cost? | by the bag's session |
| what does this task cost? | by whatever a plugin decides a task is |

All four fall out of one coordinate-tagged log, and matbot learns none of them. Per-provider totals are a *derived
view* (`usageByProvider`). Storing the fold instead of the log would be more API surface and less capability.

### A turn is a coordinate, not a container

Accumulating a bag per turn and striking a total at its end does not survive matbot's own concurrency:

1. **A completion can be recorded after its turn commits.** The triggers classifier is kicked off detached inside
   `screen`, and a `followup` hook runs post-commit by definition.
2. **A retract-and-rerun moves spend out of reach.** The pop stashes the superseded assistant and tool messages
   inside a retraction marker's `data`, which no reduction over `session.messages` reads. A retried turn would
   under-report by exactly the attempt it discarded.

The boundary is not the problem; *accumulating to a boundary* is. Steers terminate and resume, a retract
re-enqueues the turn it just popped, followups enqueue more work, so "the end of a turn" is ambiguous. Spend is
spread across main line, tools, hooks, triggers and steers, which are not sequential with respect to each other.

So the turn is demoted to a coordinate, and totals are **queries**, not accumulations.

### The shape

A turn's activity is a **log of self-describing entries** (`TurnEntry`), anchored on the turn's **head** (its user
message) as `Message.activity` and read back with `turnActivity()` / `usageEntries()`:

- `{ kind: 'call' }`: one provider call: the `provider` billed, `usage`, and its bracket.
- `{ kind: 'span' }`: a bracket matbot held open that was not a call of its own (a tool call). Separate because most
  tools spend no tokens, so timing hung off an accounting record would exist only for tools that call an LLM.

Every entry carries **`site`** (`round` / `tool` / `hook`) and the **causal `traceId`**. An entry carries
everything needed to place it, precisely because its location is unreliable. Late arrival and retraction both move
an entry away from what it describes, so anything inferred from adjacency is wrong sooner or later.

The head is the one message a retract-redo deliberately keeps (`messages.slice(0, lastUserIdx + 1)`). Anchoring
there survives a retraction for free, where an assistant message or a `tool-result` does not. Locality is not lost:
`site` already names the tool call, and adjacency never carried anything the coordinate doesn't.

The ambient scope is a **buffer, not a record**: never persisted as an object, never addressed. Entries flush
**when the pump's queue drains**, not at turn end. Idle is unambiguous exactly where turn end is not: steers,
retracts and followup resubmissions all enqueue more work first. It is also an event the pump already emits.

An entry still in flight at idle lands on the next one, attributed by its own `traceId`; eventual and ordered is all
a log needs. A turn's scope forwards each entry to a queue the runner keeps by session, not to an array in the
session's state. That state is dropped once the session idles with nobody watching. Spend still arrives after
that: a `parallel_map_reduce` wave runs for minutes after the turn that started it.

An entry arriving with no pump of its session running is written by the next one, usually the append it precedes.
Failing that, it is written by one started a moment later for the purpose.

### Call sites are a closed set

Inside a turn a completion happens in exactly three places: a runner round, a tool executor, a hook handler.
Outside a turn there is no bag, and recording is a documented no-op. The site rides the same ambient carrier as the
sink. It is pushed where matbot already brackets: its own provider call, `tool.executor.execute(...)`, and each
hook handler (`HookRegistry` holds the channel and `pluginName`).

**Attribution is declared by the producer, never inferred from timing.** The carrier captures at continuation
creation, so the detached triggers classifier is tagged where it *starts*, in `screen`, however late it settles.
There is no slice window to fall outside of, which retires the misfiling race.

### Sub-turns nest

`withUsageScope` once established a fresh, empty sink: it shadowed rather than nested, invisible only because
nothing opened a second one. Now a sub-turn (a tool's `singleTurn`, a consolidation pass) opens its own scope and
rolls up into its parent when it settles, on rejection too. A caller can ask what one sub-turn cost without that
spend vanishing from the turn containing it.

### Duration: two measurements

Wall-clock is two quantities, and conflating them made "is duration intrinsic?" hard to answer:

- the **bracket**: how long matbot's own scope was open (a tool call, a round). Only matbot can measure it, so it
  is an entry field.
- the **endpoint measurement**: server-side latency, time-billed units. The adapter owns the `fetch` and some
  endpoints report timing, so it belongs in `reported` like any other provider-named field.

Neither substitutes for the other.

### Normalise for comparability, retain for fidelity

`Usage` carries the normalised counters *plus* `reported`, the endpoint's own `usage` object verbatim. The adapter
**is** the normaliser: one per protocol, and the protocol determines the shape. A separate normaliser interface was
proposed on a premise the measurements above disproved, and is not built.

The adapter normalises **partially**, against an open target:

- **Normalise the genuinely universal.** Input and output tokens exist in every protocol, and something must be
  common or a turn spanning three providers cannot be totalled. Pushing protocol knowledge out to every consumer
  is strictly worse.
- **Retain the rest verbatim**, under the endpoint's names, present only when reported: `reasoning_tokens`,
  `prompt_cache_hit_tokens`, `cache_creation_input_tokens`, `service_tier`, `latency_checkpoint`. An adapter
  recognising fewer fields degrades to carrying more of them raw, never to inventing any.

Retained values are **not all counters**, which is why `reported` is not a `Record<string, number>`.
`service_tier` is a string that prices the call; `latency_checkpoint` is a nested object. Interpreting them is the
thing being deferred, so they are carried as they arrived.

Once both are kept, the two do not conflict. openai-compat's `inputTokens = prompt_tokens - cached_tokens` is a real
interpretation that makes cross-provider totals possible. It stops being *lossy* once `prompt_tokens` and
`cached_tokens` ride alongside, so a consumer can check it, reverse it, or reconcile it against a vendor dashboard.

### Fold rules

- `reported` aggregates **key-wise by sum over numeric values only**, and only across entries from one provider.
  Non-numeric values (`service_tier`, `latency_checkpoint`) are per-call facts and are not aggregated. The same key
  means different things under different protocols (`prompt_tokens` includes cache hits, `input_tokens` does not),
  so totals spanning providers use the normalised counters.
- Adapters must therefore report fields **per-call absolute, not cumulative**. The google adapter emits only the
  final tally; key-generic summing makes that local decision a contract.

### What stays outside

Rate tables and prices. Groupings. What a "task" is. Reconciling two deployments of one model. Distributed
aggregation. Retention and rollup policy. All of it is plugin work over a faithful, attributed record, which is the
only thing core promises.

A **mapper** interface is deliberately not built. It would read normalised counters, retained raw and call sites,
and fill its own namespaced `meta` slot (cost, performance, quota). It would be pure over its inputs and never read
another plugin's slot, so order-independent and re-runnable over historical entries, because the raw was retained.

Its slot would never be folded: a cost plugin's `usd` adds, a performance plugin's percentile does not, and only
the plugin knows. With `reported` retained, a consumer computes cost outside matbot and holds the answer itself.
Build a mapper only if a second consumer needs the *same* derived value persisted.

### A consequence for consumers

A per-turn waterfall is a view over an assumption the runtime does not honour. A UI drawing one by `traceId` omits
retracted attempts. It also places detached classifier spend by when it resolved, not by what caused it.
That is a defect the model makes visible, and the fix is on the presentation side.

`frontend-web`'s per-turn footer reads the entries off the turn head, falling back to a `traceId` reduction only
for sessions written before entries moved there. A flush at idle can land after the footer is drawn. It needs no
new mechanism: the flush is a session write through `notifyingStore`, and the `ItemChange` it raises re-renders it.


## Reporting failures

**matbot reports; it does not retry.** Whoever called — a person, a frontend, a model that delegated the
work — decides whether to try again, as a reasoned choice. A retry inside matbot takes that choice for
them, hides the failure, and may repeat work with side effects (a parallel turn's tool calls, a write that
landed before its answer was lost).

That choice needs to know whether trying again could help, which a message alone does not carry. So a
failure has a **`FailureClass`** (`plugin-api` `errors.ts`): `unavailable` (may work later), `denied`
(not allowed; trying again changes nothing), `invalid` (the request is wrong; trying it unchanged changes
nothing). It is a property on a thrown error (`withFailure`, read by `failureOf`) and a field on both
`error` events, and it describes what happened, never what to do. Three words because three is what a
caller does differently; a fourth needs a matbot caller that branches on it. The words are the ones
`SkipKind` already used for this exact distinction (`edit-session`, `background-jobs`), plus `invalid`
for what `TOOL_INPUT_INVALID` and `MediaRejectedError` already meant.

**Only the layer that raised a failure classifies it.** A store knows that `SQLITE_BUSY` clears, an adapter
knows what Anthropic's `overloaded_error` means; core does not, and does not guess from shapes: a reset
socket and a failed DNS lookup reach a caller as the same `TypeError`, and a browser's carries no cause at
all. Unclassified is a real answer and is said as one. Core carries a class unchanged from where it was
raised to where it is read: a turn's `error`, a tool result (`{ error, failure }`, beside the message the
model reads), `single_turn`'s text, an HTTP status (`FAILURE_STATUS`). A type that is wire text spells the
words out rather than deriving them (`Extract<FailureClass, …>` is what a model would read).

**Detached work must not reject.** The turn pump runs with nothing awaiting it, so a rejection is
unhandled, and under Node's default that exits the process — every turn on every session with it (#115).
Each failure the pump can meet is therefore reported where it belongs: the turn's own `error` (the
per-turn `try` starts at the turn's first await, not at its run, so a store read or a provider resolving
before the run is that turn's), an `error` against a parallel reply that could not be written, a log line
for accounting. `startPump` is the one way a pump starts, and logs whatever else arrives; it only logs,
because by then the drain's own `finally` has run and another pump may own the state.

**A failure report must be true, so `open()` awaits nothing after queueing a submission.** It used to read
the session back for the caller after queueing it, and a failed read told the caller a submission had
failed that was already running; sent again, it ran twice. A submission's view (`SubmittedView`) therefore
has no `session`, and `open()` throws only before anything is queued. A session that does not exist is the
submission's `error` (`invalid`) on its stream.

