# Hooks and triggers

Why hooks are organised by job, and why triggers (hooks stored as data and judged by a model) exist at all. For writing hooks, see [HOOKS.md](../HOOKS.md). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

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
  cooldown?; enabled?: boolean; createdAt; updatedAt;
}
```

### Why triggers exist

matbot rewrites an analytics chatbot that kept ~95 skills in a system-prompt catalogue, answering questions over
terabytes of data. Four failures drove the design:

1. **Context bloat**: everything stuffed into the prompt.
2. **Attention dilution**: a long, always-on prompt binds on turn 1 and is background hum by turn 3.
3. **Users re-stating "facts"**: the model would not retain what an expert kept telling it.
4. **Over-confident persistence**: the model dug into an interpretation an expert *knew* was wrong.

Triggers are not a generic "fire a tool on a condition" feature. They are one stop on a gradient that removes the
LLM's discretion over things experts know to be true:

> skill (pure discretion: the LLM may ignore it) → trigger-*forced consideration* → trigger-*fired tool* (it just
> happens) → **compiled skill-as-tool** (expert fact in code the LLM can't argue with)

Each step right moves a judgement the model keeps getting wrong somewhere more reliable. Out-of-band execution is
the **aligned** default: the system runs the consequence and the LLM gets no vote. Instructing the model to call the
tool itself hands discretion back at the last step.

**Just-in-time delivery.** Both halves of triggers deliver guidance in context, when it is relevant, because
guidance placed statically decays. The enemy on both sides is long, general, out-of-context instructions that
attention no longer reads. Triggers turn "present but ignored" into "absent until relevant, then salient."

The classifier's separate, context-free, single-turn evaluation is the same move applied to detection. One
guardrail gets undivided attention on a focused rubric, instead of competing inside a monolithic prompt. One
broadcast prompt becomes N narrowcast evaluations.

**The user/agent asymmetry is the gradient, not a bug.** The user surface routes knowledge *in*: "asked about
fill-rates → load Bidmax". That is what killed the 95-skill catalogue. The agent surface re-asserts *process*, the
mirror of routing: how the model works rather than what it knows.

Most agent-surface triggers are soft: "widen scope", "cross-validate two sources", "test the counterfactual"
(Inner Voice, Verify Assumptions, Bicameral). They are the **expert over your shoulder**. They push back on a generic
or over-confident answer, as an expert user would, when the actual user is a non-expert who won't.

This is tractable because genericness has surface tells legible to an independent reader (the classifier didn't
write the answer). Subtle factual wrongness has none. Hard answer-corrections (`dwell` → `pgdwell`) are the
*unrepresentative* extreme, not the norm.

### The mechanism

**Triggers name a *tool*, not a skill.** "Apply a skill" is `invoke: skill_action({ action: 'use', … })` — a
specialization, not a special case. That collapsed the old `tool → skill → tool` indirection, so everything rides
one mechanism.

**Conditions are OR; `invoke` is the consequence.** Each condition is an LLM-judged rubric. `kind` determines surface judged, hook used, and delivery — two user-surface kinds (an ephemeral/durable pair) and two agent-surface:
- **`ephemeral`** — judge user message in `screen` hook; inject for this turn only (never persisted)
- **`contextual`** — judge user message in `screen` hook; fold durably onto the user turn (`origin: 'robo'`, persisted + visible via the `screen` result's `durable`, carried live as `robo-user`)
- **`retract`** — judge assistant response in `followup` hook; pop and re-run
- **`followup`** — judge assistant response in `followup` hook; resubmit as robo turn

The kinds are the honest ways a system-executed consequence lands. They replace v1's "robo message" hack, which
injected text into the transcript: matbot's session format is neutral, so the native primitive is structured. The
agent-surface kinds remove discretion to differing degrees; a retraction marker plus redo is the strongest, since a
wrong answer is *superseded*, not politely re-asked.

The user-surface kinds were one kind named `augment` (= today's `ephemeral`); a stored trigger still carrying it is migrated to `ephemeral` when it is read, with a warning — on read rather than at load, because the store is read per principal (removed in 0.6.0).

**Observational dispatch:** tool's output is the signal. A `result` → inject; no result → silent side-effect. The dispatcher is a dumb transport — tools frame themselves.

**Fails soft.** Absent tool → nothing happens. Conditions evaluated by a classifier provider (Settings-resolved, falls back to turn's provider). Zero config required.

**The classifier lists its matches only, and the conditions are its stable prefix.** The conditions go in the classifier's *system* prompt, stable while the trigger set is, and the exchange is the prompt. Every provider's prompt cache is a prefix cache and every adapter sends the system prompt first, so this needs nothing provider-specific: with the exchange ahead of the conditions, only the rubric was reusable. The reply is `{ "matched": [{ "id", "why" }] }`. Output tokens are what take the time — a verdict per condition cost ~6,500 for 125 conditions, two minutes — and the reply is a list rather than a map from id to evidence because in a map every value is a string, so a non-match written out anyway would fire. The reply is read for its **last** verdict, by a string-aware scan for complete objects rather than one greedy brace match: a classifier that writes a verdict, second-guesses it and writes another left prose between two objects, which no single match can parse, and the turn fired nothing.

**The user surface races its verdict by default.** `screen` kicks the classifier off and returns; a verdict races generation (an in-situ restart if it lands before commit, else a retract-redo from `followup`), so a turn with no match — nearly every turn — waits for nothing. `classifierGraceMs` holds the first token for up to that long, so a match informs the answer; an installation with frequent matches and a fast classifier sets it.

**`TriggerFilter` withholds triggers from one conversation.** An optional `MatbotServices` member registered by whichever plugin holds the policy — never by triggers, which reads it at every evaluation (the `ToolPresenter` shape), so load order is irrelevant and unloading the policy's plugin withdraws it. `admit(triggers, { session, surface })` is offered the enabled triggers on that surface and returns those that may be judged; a withheld trigger never reaches the classifier, so it cannot fire. The answer is intersected with the offer, in stored order (no invented triggers, no cache churn). A throwing filter is skipped with a warning and everything is judged. triggers knows nothing of *why* a filter withholds. The context is an object so it can gain fields without changing `admit`.

**Observable and reason-about-able.** Whoever writes triggers, human or LLM, must be able to reason about them.
Fences, the re-fire guards, suppression markers and the retraction UI exist for that. So no suppression is silent (a
held-back trigger leaves a marker saying why), and nuance lives in the rubric, not a confidence axis.

The precedence rule fits in one sentence: a retract on a turn supersedes a followup on it.

**Orthogonal to skills.** Skills own content; triggers own conditions and firing. A skill is fired only by a trigger naming it.

### The endgame: the skills compiler

Writing code beats following procedures, so play to the LLM's strength. A prose skill is a program written in
English, with the LLM as its stochastic interpreter paying attention-rent every turn. Its data-prep and
conditional-output parts are pure burden.

So `skills_compiler` splits rather than translates. The code-shaped core becomes a deterministic TS tool. The
irreducible residue (when it applies, framing) becomes a trigger condition and a thin directive.

Compilation **relocates** the LLM; it doesn't remove it. TS orchestrates the boring high-volume work and embeds
focused `singleTurn` judgement calls exactly where English judgement is needed: a clean, low-context seat.

There are two reasons to compile. Attention and reliability are model-dependent, and fade as context windows
improve. Determinism, cost and auditability are permanent.

**In one line:** deliver the right knowledge and process exactly when relevant, and execute them out-of-band.
Then push the stable, expert-known parts down the gradient toward code. Skills-as-tools
is the single abstraction; the skills compiler is the destination.
