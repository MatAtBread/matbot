# Hooks and triggers

Moved unchanged from `CLAUDE.md`, which keeps the short form of these rules.

## Hooks

Sorted by **job**, not lifecycle position. `Hook` is a discriminated union keyed by `on`. Register: `services.hooks.register({ on, handler })`. Each channel's `ctx` carries `removeHook()` for one-shot hooks.

A throwing handler is isolated (caught, logged, skipped) — never propagated. An intentional stop is a *return value* (`abort`/`rejectTool`), not a throw. Throwing hooks surface as `matbot-hooks` markers.

| `on` | Cadence | Session | Effects |
|---|---|---|---|
| `screen`     | once per turn, before 1st provider call | read-write | replace `session`, add `ephemeral` context (tail of outgoing messages, never persisted), add `durable` context (folded onto the user turn — persisted + visible — and carried live as `robo-user`), append durable `markers`, offer turn-scoped `tools`, and/or `abort` |
| `contribute` | before *every* provider call | read-only | return transformed `outgoing` copy (ephemeral) |
| `toolcall`   | before each tool exec | read-only | `rejectTool` and/or `abort` |
| `toolresult` | after each tool exec | read-only | replace `result` (redaction) or observe |
| `followup`   | once, post-commit | read + durable-marker | `resubmit` robo turn, `retractAndRerun` (pop committed turn, re-run with context), append durable `markers` |
| `validate`   | before each tool exec, **at the executor** (every door, not only the runner) | none | return `ToolInputError[]` to refuse, `[]` for valid, nothing for no opinion — see *Tool-call validation* |

`screen` and `followup` are the durable-mutate points (once per turn). `contribute` is the in-harness cousin of a wrapping provider — mind prompt caching: inject at the tail or as stable prefix.

### Turn-scoped tools

`screen`'s `tools` is a **source**, `(session) => Tool[]`, that the runner asks at the top of every round — not a list — because a turn's own tool calls change the session it derives from, and a tool defined in round 2 must be callable in round 3. Its tools are never registered: advertised *after* the `ToolPresenter` (whose search reads the registry, so a tool it windowed out could never come back), resolved *after* the registry, and carried to nested calls on `ToolContext.turnTools`, which `invokeTool` consults — so `tool.x()` inside a composed function reaches them exactly as the model does, and a sessionless door (`POST /tools/:name`) cannot. A name the registry holds is dropped: shadowing a registered tool is a gated decision (`tools.overwrite`) and a hook is not a way round it. A `validate` hook is dispatched by the registry's executor wrapper, which these never get, so it has nothing to say about them; a source validates its own tools' input.

The one consumer is `function-tools`' `define { scope: 'session' }`, which stores each definition as a marker in its session (so fork/cut/compact carry it) and types `tool.<session fn>()` by appending a `ToolContracts` augmentation **after** the snippet it checks — built from `turnTools`, never from the markers, so what passes the check is exactly what resolves at run time.

### Authorship vs. role

`role` is LLM-protocol identity; **authorship** (`origin?: 'robo'` on `MessageContent`) records who produced it for presentation — orthogonal. Frontends present by author; the LLM operates by role. A "robo message" has all blocks `origin: 'robo'`.


## Triggers (data-driven hooks)

Stored documents turning condition-based wiring into **data**:

```ts
interface Trigger {
  id; version;
  conditions: { kind: 'ephemeral' | 'contextual' | 'retract' | 'followup'; rule: string }[];
  invoke: { tool: string; params?: unknown };
  enabled?: boolean; createdAt; updatedAt;
}
```

**Triggers name a *tool*, not a skill.** "Apply a skill" is `invoke: skill_action({ action: 'use', … })` — a specialization, not a special case.

**Conditions are OR; `invoke` is the consequence.** Each condition is an LLM-judged rubric. `kind` determines surface judged, hook used, and delivery — two user-surface kinds (an ephemeral/durable pair) and two agent-surface:
- **`ephemeral`** — judge user message in `screen` hook; inject for this turn only (never persisted)
- **`contextual`** — judge user message in `screen` hook; fold durably onto the user turn (`origin: 'robo'`, persisted + visible via the `screen` result's `durable`, carried live as `robo-user`)
- **`retract`** — judge assistant response in `followup` hook; pop and re-run
- **`followup`** — judge assistant response in `followup` hook; resubmit as robo turn

The user-surface kinds were one kind named `augment` (= today's `ephemeral`); a stored trigger still carrying it is migrated to `ephemeral` when it is read, with a warning — on read rather than at load, because the store is read per principal (removed in 0.6.0).

**Observational dispatch:** tool's output is the signal. A `result` → inject; no result → silent side-effect. The dispatcher is a dumb transport — tools frame themselves.

**Fails soft.** Absent tool → nothing happens. Conditions evaluated by a classifier provider (Settings-resolved, falls back to turn's provider). Zero config required.

**The classifier lists its matches only, and the conditions are its stable prefix.** The conditions go in the classifier's *system* prompt, stable while the trigger set is, and the exchange is the prompt. Every provider's prompt cache is a prefix cache and every adapter sends the system prompt first, so this needs nothing provider-specific: with the exchange ahead of the conditions, only the rubric was reusable. The reply is `{ "matched": [{ "id", "why" }] }`. Output tokens are what take the time — a verdict per condition cost ~6,500 for 125 conditions, two minutes — and the reply is a list rather than a map from id to evidence because in a map every value is a string, so a non-match written out anyway would fire. The reply is read for its **last** verdict, by a string-aware scan for complete objects rather than one greedy brace match: a classifier that writes a verdict, second-guesses it and writes another left prose between two objects, which no single match can parse, and the turn fired nothing.

**The user surface races its verdict by default.** `screen` kicks the classifier off and returns; a verdict races generation (an in-situ restart if it lands before commit, else a retract-redo from `followup`), so a turn with no match — nearly every turn — waits for nothing. `classifierGraceMs` holds the first token for up to that long, so a match informs the answer; an installation with frequent matches and a fast classifier sets it.

**`TriggerFilter` withholds triggers from one conversation.** An optional `MatbotServices` member registered by whichever plugin holds the policy — never by triggers, which reads it at every evaluation (the `ToolPresenter` shape), so load order is irrelevant and unloading the policy's plugin withdraws it. `admit(triggers, { session, surface })` is offered the enabled triggers on that surface and returns those that may be judged; a withheld trigger never reaches the classifier, so it cannot fire. The answer is intersected with the offer, in stored order (no invented triggers, no cache churn). A throwing filter is skipped with a warning and everything is judged. triggers knows nothing of *why* a filter withholds. The context is an object so it can gain fields without changing `admit`.

**Orthogonal to skills.** Skills own content; triggers own conditions and firing. A skill is fired only by a trigger naming it.

