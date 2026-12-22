# The default permission gate

When something privileged is about to happen (a plugin install, a function importing a module, a
request to a new web origin), matbot asks a *permission gate*. The gate itself only describes the
action. A **policy** decides what to do about it. This page describes the policy matbot ships with: the
one that asks you, offers to remember your answer, and applies what it remembered next time.

You'll want this page when you're deciding how to answer a prompt, writing standing answers into
`matbot.yaml` ahead of time, or tidying up answers you gave earlier with `gate_action`.

It is matbot's default permission policy, in `core` (`core/src/default-gate/`). A privileged operation asks a
permission gate; this policy decides what happens then. [SECURITY.md](SECURITY.md) lists the gates and the
threat model they answer, and [TOOLS.md](TOOLS.md#declaring-a-gate) ("Declaring a gate") says how a plugin declares
one. Why the policy is shaped as it is: [design/permission-gates.md](design/permission-gates.md).

**It is not a plugin**: there is nothing to list in `plugins:`. `assembleMachine` seeds it at boot as the
`PermissionGate` (`createDefaultGate`), with `gate_action` beside the other built-in tools, unless the host
passes another `gate`. An installation that wants different rules registers its own `PermissionGate`
instead of undoing this one.

## How it decides

1. **A standing answer that covers the act** decides it, without asking.
   [The most specific one wins](#the-most-specific-answer-wins).
2. **Otherwise, if someone can be asked** (the web UI, Telegram or the terminal of the turn that raised the
   gate), it asks.
3. **Otherwise** it answers the call site's `fallback`: `true` for a tool-name collision at boot
   (`tools.overwrite`), `false` everywhere else. A gate with no human behind it, such as a trigger, a
   background job, `invokeTool` or `POST /tools/:name`, therefore refuses unless a standing answer covers it.

### The prompt

The prompt is three choices:

- **allow or deny**;
- **for how long**: *this time*, *for this turn*, *for this session* or *always*;
- **what**: each subject the call site offers, narrowest first ("anything in this directory", "any builtin",
  "any function"), then every subject of the gate.

A frontend that can draw them side by side (the web UI) shows *what* and *how long* as dropdowns, then
*Allow* and *Deny* as the buttons that answer. One that draws only buttons (Telegram, the terminal) is
offered the common combinations: *Deny*, *Deny for this turn*, *Deny for this session*, *Always deny*,
*Allow*, then *Allow … for this turn*, *Allow … for this session* and *Always allow …* per subject, and
*Always allow every `<gate>`*.

*For this session* is for the work in hand: "this task needs my photos directory" should neither grant it
for ever nor ask about every file. It is offered only where someone works in a session. It is not offered
when a plugin registers, at the HTTP tool door, or in a transient run's session. *For this turn* is the same
for the reply being worked on, so a body walking a tree is asked once. It is offered only inside a turn (not
to `invokeTool`), and is always kept in memory. The policy keeps the answers of the 256 most recent turns,
and an older turn is asked again. *This time* remembers nothing, so the subject chosen with it is the act
alone.

A call site may narrow the lifetimes (`PermissionRequest.lifetimes`). Keeping a function's grants across its
edits is *for this session* only. A confirmation with no lifetime (`lifetimes: []`) is asked every time, as
two buttons: no stored or configured answer decides it.

### What a decision reports

Each answer carries the `source` that produced it, which the caller's refusal message names:

| `source` | Meaning |
|---|---|
| `user` | A human answered at the prompt, a refusal included: the source is which test decided, not what it decided |
| `turn` | An answer held for this turn |
| `session` | An answer held for this session |
| `configuration` | An answer held everywhere, or at a door |
| `fallback` | Nobody could be asked, and nothing decided |

A standing answer is `configuration` whether it came from `default_settings:` or from an *Always allow* given
earlier: settings reads are layered, so nothing here can tell the two apart.

A `fallback` refusal at a door (`#http`) also carries a `resolution`: the `gate_action allow` call, with each
subject the call site offers, that would let it through. The refusal message appends it.

## Configuring it

Standing answers live in the policy's own settings namespace, `@matatbread/matbot-default-gate`, one key per
gate id. That is the name of the package the policy was published as before 0.5.0, kept because existing
answers and installations are keyed by it. It is exempt from the "names no loaded plugin" warning, since
nothing loads it. An installation authors answers the ordinary way:

```yaml
default_settings:
  '@matatbread/matbot-default-gate':
    'tools.overwrite': { '*': [{ tool: bash }, { tool: plugin }] }   # subjects allowed without asking, everywhere
    'plugin.add':      { '*': [{}] }             # every subject allowed: see "What an answer means" below
    'deny:plugin.add': { '*': [{}] }             # never install a plugin, and never ask
    'http.request':    { '#http': [{ origin: 'https://api.example' }] }   # what the HTTP door may reach unattended
```

A gate's value maps a **scope** to its answer:

- `'*'` is everywhere: every session and every door;
- a session's id holds only in that session;
- `#http` holds at the HTTP tool door (`POST /tools/:name`), which has no session of its own.

The map is required, even for `'*'` alone. A list or `true` straight under the gate id (the format before
0.5.0) is not an answer.

An answer is a list of subjects, each the **parts** it names: `{ tool: bash }`,
`{ function: probe, module: 'node:fs' }`. A part left out matches any value of it, so `{}` is every subject of
the gate (`true` is read the same way). [SECURITY.md](SECURITY.md#what-is-gated) lists each gate's parts. A
subject still written as one string, the format before subjects had parts, matches nothing. It is kept, and
warned about once, until the plugin that owns the gate rewrites it as parts. Since 1.0.0 no first-party plugin
rewrites them: run 0.6.2 once to convert stored ones ([UPGRADING.md](UPGRADING.md)). One configured in
`default_settings:` is never rewritten: write it as parts.

Denials live beside the allows, under `deny:<gate>`, in the same shape.

This is the supported way to let a gated operation run for a caller with **no prompt channel**: `invokeTool`, a
trigger, a compiled skill, `POST /tools/:name`. Connecting an MCP server from a script is the usual case:
`'mcp_action.add': { '*': [{}] }`. Naming the gate is the point of the seam: the alternative is forking the
plugin that declares it.

### Configured and stored answers

Configured and stored answers combine **scope by scope**. A stored scope replaces the configured one for that
scope alone, and the other configured scopes stay live from the installation's config. So:

- answering a prompt stores that scope's configured subjects with the new one, and a later edit of that scope
  in `default_settings:` has no effect until the stored one is cleared;
- a scope nobody answered is not stored, so a later edit of it applies;
- `gate_action clear` for a gate reverts it to its configured value; forgetting entries of a configured list
  stores the rest of it.

For example, if someone answered "Always allow requests to `https://x`" before `'*': [{}]` was configured for
`http.request`, the stored `'*': [{ origin: 'https://x' }]` is what applies, and other origins are still asked
about. Check with `gate_action list` after changing the configuration.

### The most specific answer wins

An answer applies where every part it names matches the act's. A gate may declare one part a **hierarchy** (a
path, a module specifier) with its separators. A value of that part ending at a separator then also matches
everything beneath it: a directory's subtree, or with `{ module: 'node:' }` every builtin.

Where answers that apply disagree, they rank in this order:

1. the one nearest the act on the hierarchical part: an exact match, then a deeper prefix before a shallower
   one, then one leaving the part out;
2. the answer naming more parts;
3. this turn's answer, then this session's, before one held everywhere;
4. a denial, should two still tie.

So an allow of `{ module: 'node:fs' }` beside a denial of `{ module: 'node:' }` admits `node:fs` and no other
builtin. A denial of `{ path: '/home/me/.ssh/' }`, or of one file, carves it out of an allow of
`{ path: '/home/me/' }`, for every function or for one. An allow of one function's directory reopens it inside
a denial of that directory for every function. A session's broad allow does not lift a standing denial of
something narrower.

An origin matches whole. There is no `https://*.example.com`, and `{ origin }` under `tool_function.connect`
means any function reaching that one origin. Patterns would be a different policy.

**`subject` is the identifier the call site has, not a canonical identity.** At `plugin.add` the plugin is not
loaded yet, so the subject is the specifier as typed: an allow for `@x/foo` does not match
`https://…/foo.ts`. A different trust root is a different decision, but it means a policy keys on the spelling.

### The caller

**Every gate also has a `caller`**, which no gate declares: the tool whose code made the act. It is the nearest
of the calls the asking tool was made inside, from the call stack the host passes down. A function that calls
`http` is asked about as `{ origin, caller: heating_status }`. It is offered "requests to … from
`heating_status`" before "requests to …", and the prompt names the chain of calls.

An answer naming a caller covers the act only when that is the nearest caller, never one further out. An
answer leaving it out covers the act whoever asks. A call site cannot state a caller: the policy takes it from
the context. A session's own function is named `<name>#<session id>`.

### Where a session answer is kept

The policy has one option, `'#session-store'` in the same namespace (a `#` key is never a gate id):

- `memory`, the default: kept until matbot restarts, and out of reach of every tool, being in no file;
- `settings`: beside the `'*'` answers, under the session's id, kept until forgotten. Sessions are never
  deleted, so persisted session answers accumulate until `gate_action` clears them.

Persisted session answers are honoured either way, so an installation can configure some.

**Who a session answer is for** differs between the two. In memory it is keyed by principal as well as session:
one person's "for this session" is not another's. In settings it is kept wherever that principal's settings
are, and a session may be shared. Whether settings are partitioned by principal is the storage's business (the
`profiles` backend asks whether sessions are common or per-principal). Where several principals share a session
and settings are not partitioned, a persisted session answer given by one applies to the others.

### What an answer means

A standing answer is a decision, not a channel: it applies at every door, including `POST /tools/:name`,
`invokeTool` and a trigger. It lives in `.data/settings/` (or the SQLite database), which `bash` can write. So
this policy is a record of decisions, not a security boundary. What that means for a deployment, and why the
per-subject form is offered first, is in [SECURITY.md](SECURITY.md#what-an-answer-can-change).

**A policy can refuse where nobody is watching.** `decide(req, ask, context)` gets `ask === undefined` when no
human is reachable. A policy that wants standing answers to apply only to interactive callers puts
`if (ask === undefined) return req.fallback;` before consulting them. It also runs under the ambient security
principal, so `tryCurrentPrincipal()` says who is asking. The shipped policy does neither: an installation that
configures `'mcp_action.add': { '*': [{}] }` wants the non-interactive caller to succeed. Write the stricter
one if your deployment wants it.

### A gate's owner

**A gate's owner can take its answers back.** `PermissionGate.forget(parts, namespace?)` removes every allow
naming those parts, in every scope (memory included), of one owner's gates or, with no namespace, of every
gate. It leaves denials, and `{}` forgets nothing. When a function is removed, or redefined by someone not
permitted to keep its grants, `function-tools` forgets `{ function }` under `tool_function` and `{ caller }`
under every gate.

**A gate's owner rewrites its old string subjects.** `migrate(gate, convert)` rewrites a gate's stored string
subjects as parts, and forgets, with a warning, one it cannot. An owner runs it once, through
`migrateGateSubjects`, and records that it has in its own `gateSubjectsMigrated` setting.

## `gate_action`

- `{ action: 'get', gate? }`: the standing answers in effect, grouped by gate and scope, as `answers`, and any
  denials as `denials` (present only when there is one). A stored answer and a configured one read the same,
  because the question is whether the prompt appears. A gate with no answer is not reported: on a fresh
  install this returns nothing. There is no list of "all the gates": ids are open, and an absent key says only
  that nobody answered.
- `{ action: 'list', gate?, match? }`: the same answers one **entry** at a time,
  `{ id, gate, effect: 'allow' | 'deny', subject, label, session?, inMemory? }`. `subject` is the parts the
  answer names (`{}`: every subject of the gate), and `label` the same as prose. An absent `session` means
  everywhere, and `inMemory` marks a session answer a restart forgets. A turn's answers are not listed.
  `match` keeps entries whose gate, session or any part of the subject contains the text: a host, a URL, a
  function or plugin name, a session id. Being a substring, it finds "every entry mentioning this host", not
  "every entry for it", and it lists rather than clears. The id is a digest of the entry, the same on every
  listing.
- `{ action: 'clear', ids }`: forget exactly the entries named. An id that matches nothing (already cleared)
  is reported, never applied to something else.
- `{ action: 'clear', gate?, subject? }`: forget everything, one gate, or one subject (its parts) within a
  gate, in every scope. Forgetting a whole gate reverts it to its configured value.
- `{ action: 'deny', gate, subject? }`: a standing denial, everywhere, once the user confirms it. It is for
  what nobody is ever asked about because a broader answer allows it, such as one file inside a granted
  directory: `{ gate: 'tool_function.fs-read', subject: { path: '/home/me/project/.env' } }`. Without
  `subject` it denies every subject of the gate; a part left out denies any value of it. A misnamed part is a
  type error to a typed caller, but a value must be spelled as the gate asks about it. `list` shows how a
  gate's subjects look, and the result says when nothing else is stored to compare with.
- `{ action: 'allow', gate, subject, door? }`: a standing allow at a **door** nobody stands behind (`door`
  defaults to `#http`), once the user confirms it in a conversation. It stores the subject under that door's
  scope alone, never `'*'` or a session. The subject names at least one part: every subject of a gate cannot
  be allowed at a door this way. A refusal at the door names the call that would let it through.
- `{ action: 'session-store', store? }`: where *for this session* answers are kept. Absent reports it;
  `'memory'` or `'settings'` sets it; `null` reverts to the configured default. Switching to `settings` moves
  the answers held in memory there, so they survive the next restart. Switching back leaves persisted ones
  where they are, still applying in their sessions. Not gated: it changes how long an answer is kept, never
  what is allowed.

Three of these are confirmations, asked every time: no stored or configured answer decides them, and with
nobody to ask they refuse.

| Gate | Asked by | Buttons |
|---|---|---|
| `gate_action.forget-denial` `{ gate, answer }` | Any `clear` that forgets a denial | Forget / Keep |
| `gate_action.deny` `{ gate, answer }` | `deny` | Deny / Cancel |
| `gate_action.allow` `{ gate, door, answer }` | `allow` | Allow / Cancel |

Forgetting an allow is not gated, since it only makes a gate ask again. `gate_action`'s own gates cannot be
denied or allowed. There is no `set` for an allow everywhere or in a session: the write path for a runtime actor
is answering a prompt that names the act. Writes re-read inside the same queue as the policy's own, so two
clears at once cannot restore what the other removed.
