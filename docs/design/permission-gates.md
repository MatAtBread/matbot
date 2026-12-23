# Permission gates

Moved unchanged from `CLAUDE.md`, which keeps the short form of these rules.

## Permission gates

A privileged operation — installing a plugin, adding a provider profile, connecting an MCP server,
overwriting a tool another plugin owns — **declares** that acceptance is needed; a replaceable
service **decides** how it is obtained. One boolean question, one answer:

```ts
await ctx.gate({ gate: 'plugin.add', subject: { specifier }, label: 'Install plugin **"…"**?', fallback: false });
// → services.PermissionGate.decide({ gate: 'plugin.add', … }, ask, { session })
```

The call site used to do both jobs, and the *how* had already grown past a prompt: core held a
settings key, a memo, a per-tool allowlist and two "always" options for tool collisions, and three
copies of `confirmAction` implemented "ask a human, yes/no, default no". The consequence was the
thing fixed: an alternative installation could not *supply* a policy, only defeat one.

**The call site's whole contribution is `PermissionRequest`.** `gate` is a small, documented
vocabulary (`tools.overwrite`, `plugin.add`, `mcp_action.remove`); `subject` is what is acted on, as the
gate's named parts; `label` is the prose naming the act, which a gate renders and never rewrites;
`fallback` is what this site does when nothing can be asked and nothing decides — today's
non-interactive behaviour, stated once per site instead of implied at each.

**Every gate is declared, with its parts**, in the open registry `PermissionGates` — keyed by the gate's
full id, typed as its subject: core's and plugin-api's own (`tools.overwrite`, `plugin.*`, `provider.*`)
in plugin-api, and each plugin's beside the tool that asks it, by augmentation (`'http.secret': { origin:
string; key: string }`). `PermissionRequest` is the union of one arm per declared gate, so a call site
naming a gate gets that gate's parts checked, and `gate_action`'s `deny`/`allow`/`clear` take a subject
typed per gate — which is what lets a model, or a person, name one correctly. The registry is a type, not
a runtime list: a policy receives the loose `PermissionAct` and asks about a gate it never compiled
against the same way.

**`ask === undefined` IS "no human is reachable."** `decide` takes the channel in scope for that call
(the turn's `PromptFn`, or core's registration-path one) rather than holding one, because it is
per-turn and frontend-owned. The runner passes the RAW `opts.prompt`, never the stand-in that answers
with a field's default — that substitute would make "nobody is here" indistinguishable from "a human
answered with the default". `ToolContext.prompt` keeps the stand-in exactly as before.

**Where the act is made is the host's to state, beside the request (`PermissionContext`).** Today that
is the session, which a *for this session* answer is held against. It is a third argument rather than a
request field because the request is the tool's to write, and a tool that could name its session could
borrow another session's answers; `bindGate` takes it, required, from the door — the runner's turn, an
`invokeTool` caller's `opts.session` — since a door that omitted it would silently never be offered a
session lifetime, with nothing failing. A registration (`tools.overwrite`) has none. The HTTP tool door
has no session of its own, so it states a fixed sentinel, `HTTP_TOOL_SESSION` (`#http`), as its stub
session's id: something an installation can configure what that door may do unattended against, which a
fresh id per request was not. A `#` session is a door, not work anybody is doing, so no *session* answer
is offered there. Nor is one offered in a transient run's session (`PermissionContext.transient`, stated by
the runner `services.ephemeral({ transient: true })` makes): it was made for the run and is gone when it ends,
and its id never comes back, so a *session* answer there would be a one-time answer dressed as a grant, and it
would leave an entry for the Permissions panel to list that nothing could reach. Not every ephemeral run is
transient: `single_turn`'s sub-turn runs on a private copy under its caller's id, and a session answer given
there is meant to hold for the caller. Beside the session the runner states the **turn** (`PermissionContext.turn`, its
`traceId`), which a *for this turn* answer is held against; a detached turn keeps its traceId, and so its
answers. `invokeTool` states none, having no turn to name, so no turn lifetime is offered there. The
context is open: a later field (which door a call came in by) is how
*interactive* or *background* answers would become expressible, as more scopes to look an answer up in,
without another parameter.

**A gate is `<tool>.<gate>`, and a tool asks only under its own.** `ctx.gate` takes the full id, which
the host checks: its `<tool>` must be the calling tool's registered name, or a tool registered by the
**same plugin** — both `pluginName`s being host stamps (`register`, and for a turn tool the `screen` hook
that offered it, whatever the tool claims). So a plugin cannot address a gate it does not own (tool-name
collision on `register` closes the impersonation route), and one policy covers both runtimes'
implementations of a tool — the CLI's and the browser's `plugin-tool` both register `plugin`; `mcp` and
`mcp-http` both register `mcp_action`. The host reserves `tools.*` for core's own gates, which no tool is
registered as.

The same-plugin rule is for a tool whose NAME is built at run time: a `function-tools` function's name is
the model's, and the default policy files standing answers by gate id, so qualified by that name each
definition would get its own id, and "allow ANY function to import node:fs", answered in one, would be
stored where no other function reads it. The function asks under `tool_function.import`, the tool that
defined it. Before the id was written whole, `ctx.gate` took a suffix the host qualified, and such a tool
named a `namespace` beside it — a field to explain, for one plugin, when the id the declaration needs
anyway says the same.

**`subject` is a field, never folded into `gate`.** A composite id makes the vocabulary unbounded,
which collides with "an unknown gate id must default to asking" — every newly-named tool would be an
unknown gate, and "ask about new overwrites, accept the ones already decided" would be unwritable,
there being no id meaning "overwrites in general". And it is the identifier the call site *has*, not a
canonical identity: at `plugin.add` the plugin is not loaded, so the subject is the specifier **as
typed**, and a remembered allow for `@x/foo` will not match `https://…/foo.ts` — correct (different
trust root, different decision), but a policy author is keying on the spelling.

**A subject is named parts, never a string.** `{ function: 'probe', origin: 'https://api.x' }`, each a
string. It was a string first, built by one routine per gate (`probe@<digest> https://api.x`, `<plugin> *`),
which a policy never parsed and nobody else could reliably write: a model asked to allow something had to
reproduce a format it had never seen, and a mistyped one matched nothing, silently. A standing answer
LEAVES PARTS OUT for "any value of it" — `{ origin: 'https://api.x' }` is any function connecting there,
and `{}` every subject of the gate — so "any function" needs no `*` convention (`true` is still read as
`[{}]`, never written). The parts are the gate's to name and the call site's to fill, and a part's
format is still its call site's: a realpath, an origin as `scheme://host:port`, a specifier as typed.

**`PermissionGate` is a swap-member, not an optional service.** Absence is not a sensible state, so
the host captures a boot default and `unregister` reverts to it — "unload the policy ⇒ back to
asking", with no revert rule of its own. (Back to the policy it displaced, if a plugin supplied one.) (A do-nothing always-present default *would* be the
fail-open shape; a default that *asks* is not.) A gate wanting "my rules, else the previous
behaviour" captures the gate it displaces and delegates, so a pair composes in either load order — and it is the reason this key is the one swap-member `assembleMachine` does
**not** put behind `forwardingProxy`. A capture-safe proxy resolves to whatever is current, so a gate
that captured `services.PermissionGate` and then registered itself would delegate *to itself*, for
ever; the hosts expose a getter instead, and every consumer resolves per call. Gate ids are open at
runtime, and an unknown one must **ask**: "unregistered ⇒ loose" cannot mean "⇒ allow" here.

**A synchronous caller gets a snapshot, not a second model.** `PermissionGate.snapshot(context)` (and
`ToolContext.gateSnapshot()`) is the policy's answer with nobody to ask, read once, asynchronously, and
then queried synchronously, for a call site that interposes on a synchronous API (`gate-fs-node` under
`readFileSync`), which blocks the very thread a prompt or a settings read needs. It is taken per
INVOCATION and never cached by the policy, for the reason `FunctionRunner.settings()` is read per
invocation: whose answers they are depends on how settings are partitioned. A caller that obtains an
answer through `decide` takes a fresh one. It was nearly a mirror of the settings namespace kept fresh off
the bus, and before that a `syncSettings` service: the first assumes a partitioning nobody promised, the
second exposes a synchronous read of every plugin's settings to fix one call site. The alternative to all
three, a per-module allow-list in the mediating plugin's own settings, was the thing being avoided: a
second permission model beside the gate, with its own format and nowhere `gate_action` could see it.

**Boolean only, one refusal shape.** Every gate in the system is allow-or-not, including
`tools.overwrite`, whose four options author the *memory*, not the outcome. This holds by
construction rather than by luck, because the value-returning prompts are excluded by construction:
`ask_user`, `store-key` secret entry and credential entry stay on `ctx.prompt` and are not routed —
not by an exemption list, but because they do not call a gate. Splitting authorization out of the
prompt channel is what deletes the routing rules a `gate?:` flag on `FormField` would have needed.
`allowed: false` is "not permitted" whether a human just said so or a stored answer did, so there is
nothing to branch on and no distinct denial error.

**The answer carries `source`, and it is for the REPORT, not the control flow.** A decision is
`{ allowed, source }`, where `source` names *which test in the cascade produced the answer* — not who
the actor was: `user` (a human was asked and answered, a no included), `turn` (an answer held for this
turn), `session` (an answer held for this session), `configuration` (a standing answer held everywhere or at a door), `fallback` (nothing
decided and nobody was reachable). It exists because a refusal
that says only `Cancelled.` reads to a model as a malfunction, so it goes looking for the malfunction:
it retries under another spelling, probes for a bug, or reaches for a route around the gate. Call sites
therefore render `refusalMessage(decision)`, which names the layer and — for the two sources nothing in
the turn can change — says there is nothing here to work around. `fallback` deliberately says the
opposite, because that one *can* change: a human present, or a standing answer.

**A refusal by the policy names what an answer would be stored under.** The host stamps the `gate` and
the `subject` on every decision `ctx.gate` and `ctx.gateSnapshot()` return, and `refusalMessage` names
them (`gate "http.request", origin "https://x"`) for `fallback`, `configuration` and a policy's own layers,
not for a person's no, which nothing in the policy would change. The host stamps them, never the policy,
because only the host checked the gate was the caller's to ask; a policy's own value is overwritten. Without them a caller at a door with nobody behind
it (a dashboard over `POST /tools/:name`) read "nobody could be asked" and had to guess which gate, and the
only record of it was a server log line.

The vocabulary is **open** (`PermissionSource` is `… | (string & {})`): a replacement policy has layers
of its own (`user-stored-preference`, an org directory, a rule table) and a closed union would mean a
policy could not report truthfully without a plugin-api change. So nothing switches on `source` for an
outcome, and a delegating gate passes the displaced gate's source back out unrewritten — rewriting it
would erase the one fact it carries. The default policy reports one `configuration` for both an
installation floor and a remembered answer, because settings reads are layered and nothing can tell the
two apart (see *Default plugin settings*); claiming `user` for a configured floor would be a lie half
the time.

The shape's one hazard is stated where it is read (`ToolContext.gate`): the decision is an object, so
`if (!await ctx.gate(…))` is always false. Test `.allowed`.

**The default policy is seeded, not a configured plugin** — it is core's (`core/src/default-gate`,
exported as `defaultGate`), and `assembleMachine` boots it as the `PermissionGate` and seeds `gate_action`
beside the other built-in tools unless the host passes a `gate` of its own. It has to be, because a *minimal* install's first act
is adding a plugin or a provider, which is gated: making the policy — or the means to inspect and
undo an answer — depend on a `plugins:` line answers the question at exactly the wrong moment. It
being seeded rather than registered also keeps `gate_action` from colliding with itself at every boot.
The bare asking gate (`askPermissionGate`, `plugin-api/host`) remains the floor under a
hand-assembled machine.

It reproduces today's behaviour — ask, offer standing answers, remember them — keyed
`(gate, subject)`, in its own settings namespace, with **lifetimes**: an answer is for *this time*, *this
turn*, *this session* or *always*, and the same four for a denial. *For this session* is the reason: "this
work needs my photos directory" should neither grant it for ever nor ask about every file. *For this turn*
is the same for the reply being worked on — a body walking a tree is asked once — and is only ever held
in memory, whatever `#session-store` says; nothing tells the policy a turn has ended, so it keeps the
answers of the most recent turns (256) and a turn older than that is asked again. *This time* remembers
nothing, so a subject chosen with it is the act alone. `gate_action` does not list a turn's answers. The prompt is three
independent choices — subject, lifetime, effect — sent as `FormField.axes`, which the web UI draws as two
dropdowns and the Allow / Deny buttons that answer (`FormAxis.submit`), reading as a phrase ending in its
verb; a frontend that draws only buttons ignores `axes` and is offered a short list of the common
combinations in `options`, each value encoding the same three coordinates (`1|session|allow`), so there is
one decoder and an answer is only ever a combination that was rendered. A call site may restrict the
lifetimes (`PermissionRequest.lifetimes` — keeping a function's grants across its edits is *session*
only), and a label names WHAT and never for how long, because the lifetime is the policy's to word.

Storage is one key per gate id holding a map from **scope** to answer — `'*'` everywhere, a session's
id, a `#` door sentinel — denials beside the allows under `deny:<gate>`. An answer is a list of subjects,
each the parts it names (`{ "*": [{ "origin": "https://x" }] }`, `[{}]` for every subject). The map is required even for
`'*'` alone, rather than a bare list meaning "everywhere": one shape, so a reader never guesses which a
value is. The format before scopes (a list or `true` under the gate id) is migrated once, from the
**stored** document only — the host hands the policy a reader of it (`HostGate.create(settings,
stored)`), because migrating through the layered facade would copy a configured default into what is
stored, the seeding *Default plugin settings* rejects. An unscoped value that remains is therefore
configured, and is ignored with a warning naming it: read as an answer it would need a second shape for
ever, and ignored silently a configured denial would quietly stop denying. Where a session answer goes
is the policy's one option, `#session-store` (a `#` key is never a gate id): `memory` by default — out
of reach of every tool, being in no file, and gone at restart — or `settings`, under the session's id,
where it stays until forgotten, sessions never being deleted. `gate_action session-store` sets it, ungated:
it decides how long an answer a human gave is kept, never what is allowed, and switching to `settings`
moves the answers already held in memory so they survive the restart the switch is for. Memory is keyed by principal as well as
session, because a session can be shared and one principal's answer for their work is not another's.

**Configured and stored answers combine scope by scope.** Settings layer per key, and a gate's key is
a map of scopes, so per key an answer given for one subject everywhere hid an installation's
`'#http': [{}]` for that gate, which is the exact answer that lets a dashboard call it unattended, and
clearing that answer stored `'*': []`, which hid it just the same. So the policy reads the stored
document and the configured defaults apart (`HostGate.create`'s `stored`, and core's own
`configuredSettingsData`) and combines them per scope: a stored scope replaces the configured one for that
scope alone. Writes go through the same store (`AnswerStore`, shared with `gate_action` by the settings
it is built over, as the migration is) and keep only what differs from the configuration: a scope left
as configured is not stored, so a later edit of the yaml applies to it; a configured scope taken away is
stored as `[]` (ask); a key with nothing left to say is deleted. Answering a scope still writes that
scope's configured subjects with the new one, since within a scope the list is the unit. Forgetting a
stored "every subject" reverts its scope to the subjects configured there. Deleting the key is still how
a gate reverts to its configuration whole. A policy built without both readers (`createDefaultGate(settings,
previous)`) keeps the per-key layering.

**The most specific answer wins**, and the policy still parses nothing to find it. A stored answer covers
an act where each part it names is the act's value; where a call site's subjects form a hierarchy it says
which part does, with `PermissionRequest.hierarchy` (`{ part: 'path', separators: [path.sep] }`), and a
stored value of that part ENDING at a separator then covers everything beneath it — a grant for a directory
covers its subtree, and `{ module: 'node:' }` every builtin. Paths declare `[path.sep]`, module specifiers
`[':', '/']`. A match ranks by how far below the stored value of the hierarchical part the act lies (0 for
an exact match; an answer leaving that part out is farthest of all), then by how many parts it names, then
this turn's answer, then this session's, before one held everywhere, then a denial before an allow should
two tie. So an allow of `{ module: 'node:fs' }` beside a denial of `{ module: 'node:' }` admits that module
and no other builtin, a denial of one file (`{ path: '/p/.env' }`) or subdirectory carves it out of a
directory granted to any function or to one, and an allow of one function's directory reopens it inside a
denial for every function — the cases a flat "a denial always wins" rule could not express. Depth comes
first because a hierarchical gate's subjects vary along two axes (which function, how deep): ranked by
parts named, a tree granted to one function would beat a denial of one file in it for every function — the
very denial a user writes to exclude one file from a grant. The subject outranks the scope deliberately: a
broad answer for this session does not lift a standing denial of something narrower.
`standing` no longer takes part in matching: it is what the prompt OFFERS to remember, narrowest first, each
in the call site's words. It once did both, the policy matching an act by the list of its generalisations,
which tied what could be configured to what a prompt happened to offer. It was nearly a `covers` list
carrying a path's ancestors, which grew with the depth of the tree. The
boundary is what keeps it sound: a bare prefix would let a file grant cover `notes.txt.bak`, and an origin
grant cover `api.x.evil`. That is why it is opt-in per request and absent for any gate whose subjects are
not a hierarchy (`http.secret`, `tool_function.connect`). Like everything else here it is the policy's: the gate
itself is still yes or no, so an installation authors defaults the ordinary
way (`default_settings: { '@matatbread/matbot-default-gate': { 'tools.overwrite': { '*': [{ tool: bash }, { plugin: my-plugin }] } } }` —
the name of the package the policy was published as until 0.5.0, kept because stored answers and every
installation are keyed by it; the "names no loaded plugin" warning exempts that one key, since nothing
loads it).
`gate_action` (`get` / `list` / `clear` / `deny` / `allow`) reports the standing answers **in effect** and forgets them —
`list` one entry at a time (with its session, and whether only memory holds it), each with an id that is a digest of the entry, found by substring because a
subject's format is its call site's, and `clear` takes the ids back; forgetting a *denial* is itself gated
(`gate_action.forget-denial`), being a refusal the user chose, and asked EVERY time
(`PermissionRequest.lifetimes: []`, which also means no stored or configured answer decides it) — an
"always allow" there would let anything clear any denial unasked from then on. There is
deliberately no `set` for an allow, because the write path for a runtime actor is answering a prompt that names
the specific act. `deny` is an exception, because it is the one thing that prompt can never be: a file
inside a directory already granted is never asked about, so there is nowhere to answer "deny". A denial only
narrows (under the ranking above, adding one turns an allow or an ask into a refusal and nothing into an
allow), but it is still gated, every time (`gate_action.deny`): a denial the model wrote unasked would be one
the gated forget then protected, and could refuse the management gates (`plugin.add`, `tools.overwrite`) at
will. `gate_action`'s own gates cannot be denied, since a denial of forgetting a denial could never be taken
back through the tool. `allow` is the other exception, and for the same reason: an act at a **door** nobody stands behind
(`#http`) can never be prompted about. There it falls to its fallback, and in the conversation where the same act
succeeds an answer already covers it, so nothing asks — a dashboard refused there left no prompt anywhere at which
a person could allow it. `allow` is that prompt: it names the gate, the subject and the door, is asked in a
conversation every time (`gate_action.allow`, `lifetimes: []` — an "always" there would let the model grant
anything at any door), and stores the subject under the door's scope alone. Never `'*'` or a session, each of
which has its own prompt; never every subject, which at a door is the call site's "every …" answered unattended;
never `gate_action`'s own gates. The refusal at the door says how to reach it: the default policy sets
`PermissionDecision.resolution` on a `fallback` refusal at a `#` door, naming the `gate_action allow` call with each
subject the call site offers, and `refusalMessage` appends it. The resolution is the policy's, not the prose
helper's, because what changes a decision is the policy's to know: a replacement policy may have no `gate_action`,
and plugin-api naming core's tool would point up the dependency graph. It is offered only at a door, where only
an answer for the door can help — not in a session with nobody to ask (a job, a trigger), where a person present
or an *always* answer is what is needed — and only where an answer could be stored at all. Both are CONFIRMATIONS — asked every time, nothing remembered — so their prompt is
the question and two buttons, with no subject or lifetime to choose (those only say what would be stored,
and a "this time" there read as the lifetime of the denial it confirmed). Their buttons say what they do
(`PermissionRequest.answers`: Deny / Cancel, Forget / Keep), since "Allow" a denial is a double negative.
It is prose the policy renders, never a flag a frontend interprets: a frontend sees a form, not a request,
so no UI implementer learns a special case. It reports **answers, not a vocabulary**: a gate with no stored answer is absent
from the listing rather than described as "will ask", since an absent key says only that nobody
answered — what happens then is the call site's `fallback` and whatever policy is registered. A
built-in list of matbot's own ids would also be stale the moment a plugin contributes one of its own,
so there is none; the enumerable set is what the policy has written, and naming a gate explicitly is
how you reach one an installation configured (settings have no key listing). `allow`, `deny` and `clear`
take the subject as the gate's parts, typed per gate in the tool's contract, and `list` reports each
entry's parts beside a line of prose (`label`), so what a listing or a refusal says is what a call takes back.

**Every gate has a `caller`: the nearest of the calls the asking tool is made inside.** A tool's gate asks
about its own act, whoever called it, so a function that reaches the network through the `http` tool, not
its own `fetch`, was asked about with `{ origin }` alone: the only answers on offer covered the origin for
anyone. The host now passes the stack down. `ToolContext.callStack` is this call and those it is made inside,
outermost first (the model's call is no frame); the runner, `invokeTool` and the HTTP door start or extend
it, a tool forwarding its context to `invokeTool` forwards it, and function-tools hands it to a body's tool
box, which a body cannot set (`toolInContext` takes `provider` and `signal` alone). `bindGate` puts all but
the asking tool's own frame in `PermissionContext.callers`. The policy, not the call site, then reads the
reserved part `caller` (`CALLER_PART`) from the nearest — a site's own `caller` part is dropped, so no tool
claims to be another — and an answer naming it covers the act only when that is the nearest caller:
`{ origin, caller: 'heating_status' }`. Each subject the site offers is offered first for that caller alone,
and the prompt names the chain ("asked from "heating_status", called from "morning_report"").

NEAREST, never anywhere in the stack. Matching anywhere would be delegation — a grant to `morning_report`
covering whatever it calls — and would outlive a redefinition of the inner function nobody reviewed, the hole
function grants were built to close. So the gate doesn't need the request to carry the caller, and the call
site states nothing: the stack is the host's, the part the policy's. A turn tool's frame (a session's own
function) carries its session, and `callerName` names it `<name>#<session>`, as function-tools files that
function's own grants, so a session function's answers are not a global function's of the same name.

**An answer's owner may take it back, and rewrite what it stored before.** Two optional members of
`PermissionGate`, since only an owner knows what its parts mean. `forget(parts, namespace?)` drops the ALLOWS
naming all of those parts, of the gates in one owner's namespace (`<tool>.*`) or, with none, of every gate —
for `{ caller }`, which any gate's answer may name. It is what function-tools does when a function is
redefined without leave to keep its grants, or removed: `{ function }` under `tool_function`, and
`{ caller }` everywhere. `{}` forgets nothing rather than everything. Denials stay: each was a
refusal a person chose, and forgetting one is theirs to agree to (`gate_action`). `migrate(gate, convert)`
rewrites a gate's stored answers that are still strings, the format before parts, by the owner's own
`convert`; one it cannot rewrite is forgotten, and said so. Each owner calls it from `setup` through
`migrateGateSubjects`, which records the gates done in the owner's own settings (`gateSubjectsMigrated`),
so a boot reads nothing again and a gate declared later is still migrated. The policy rewrites core's own
gates itself, its built-in tools having no plugin to do it. A string subject that remains — configured in
`default_settings:`, which no owner rewrites, or of an owner not loaded — matches nothing and is kept by
every write until its owner rewrites it, with a warning once naming it. `__matbot_core__.overwriteToolsOnCollision` is **not** migrated — the standing
answer is re-offered the first time that collision comes round again, so adopt-once machinery would
exist to save one keystroke. (0.4.x warned an install still authoring it; 0.5.0 does not.)

**Honest statement of the property, and its limit.** The gate makes a privileged operation *pass
through a decision*; it does not put that decision out of the model's reach. The default policy keeps
its standing answers in plugin settings, so they live wherever the active `StorageBackend` keeps
settings — on the filesystem and SQLite backends, under `.data` (`.data/settings/`, `.data/matbot.db`).
That is read-write to `bash` (`docker-bash` mounts `settings/` and the SQLite files read-only), so on any
install that loads `bash` the model can write `{"plugin.add": {"*": [{}]}}` itself (or the SQLite row holding it) and
every later install proceeds unasked (reads are not cached, so it
takes effect at once, not at the next restart). The same was true of the `__matbot_core__` key this
replaces, over a narrower blast radius. So the property is **"a privileged operation is decided
somewhere replaceable, and by default that means a human is asked"** — not "the LLM cannot change
this". (A *session* answer kept in memory, the default, is the one exception: it is in no file.) A deployment that needs a real boundary ships a gate with its rules compiled in, or keeps them
somewhere the tools it grants cannot reach; that is the policy plugin's problem by construction, which
is the point of the seam. And plainly: **a gate that auto-approves `plugin.add` has granted
everything**, a loaded plugin having full Node capability with no in-process sandbox.

**A standing answer is a decision, not a channel.** It applies at every door, including the ones with
no human behind them — `invokeTool`, a trigger, `POST /tools/:name`. "Always allow every `plugin.add`"
therefore means anything that can reach the HTTP endpoint (the model itself, through its own `http`
or `bash` tool) can install any specifier with nobody asked. That is what the answer *says*, and it is
why the per-subject form is offered first and is the one to reach for. Two other things a policy
author should be told rather than discover: the provider path **chains gates**
(`provider.add-unverified` → `provider.add` → `provider.add-unlisted`), so one user-visible operation can cost up to three
decisions — `provider.add-unlisted` last because listing the endpoint's models sends the profile's credential,
which nothing has agreed may go there until `provider.add` is answered; and a collision
raised while a *replacement* policy plugin is itself loading falls to the host's seeded default.

