# Function bodies

What a function body written by the model may import and reach, and why each limit is drawn where it is. For configuring it, see [Getting started](../GETTING-STARTED.md#step-7-letting-the-model-write-code) and [SECURITY.md](../SECURITY.md#code-the-model-writes). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Module access from a `tool_function`

A body is a *constrained* place to compute, which is the reason to prefer it over a shell for data work:
an install that chose `docker-bash` over `bash` has not thereby handed `node:fs` to model-authored code.

**By name only.** A body imports a node builtin (`node:fs`) or a package already installed where matbot
runs (`lodash`, `@scope/pkg/sub`), never a path or a URL (`importableByName`, in `plugin-api`).
Downloading or placing code is what a *plugin* install is for: it is reviewed and versioned, and it has its
own gate. A body is too lightweight a thing to recommend it from. The rule is checked before anything is
asked, so nobody is offered a grant that cannot work. Paths would also defeat any standing answer, which
nests by string prefix: `./lib/../../x` "starts with" `./lib/` and resolves outside it. So a `.`/`..`
segment is refused in a package subpath too, since a package with no `exports` map resolves one as a path.
The gate, the runner and `IMPORT-GATE` each apply the rule.

Within that, three parts, and only the first two enforce anything:

1. **A per-call gate** — the control, and the default. `tool_function.import`, subject `{ function, module }`. The pair, not the
   specifier alone: *why is THIS function asking for `node:fs`* is the question being put, and a
   specifier-only key would let a brand-new function inherit every grant a reviewed one earned.
   `standing` carries the answers it may be remembered as (the exact pair, the module's directory, any
   builtin for a `node:` one, then the module across every function) narrowest first, **each with its own prose**: a
   subject is a key, and `{ function: '#execute', module: 'node:fs/' }` is a correct key and an unusable question — only the call
   site knows that `#` means a one-off body or that `node:` means any builtin. The policy compares parts
   and never parses one, and renders the label without rewriting it. What
   is NOT offered is the product of the two axes — "any function, any builtin" — because the options
   would multiply past what a prompt can carry; that is the gate-wide standing answer, and installation
   authoring.
2. **Refusal by rule is the gate's too** — a configured standing denial, `deny:tool_function.import`,
   naming the module and leaving `function` out (`{ module: 'node:child_process' }` for every function; a
   module ending at `:` or `/` covers what lies beneath it, `{ module: 'node:' }` every builtin). It was a separate list,
   `permit_imports`, carried on the runner as `FunctionRunSettings.permittedImports` and checked in front
   of the gate, on the reasoning that "Always deny" refuses one function's one import while forbidding by
   rule is a different thing. Configured denials then took standing subjects, which made the two the same
   thing in two places, with two match rules that had already drifted once — so the list is gone and the
   setting is unread (the runner warns when it finds one, naming the replacement: unread silently, an
   installation's restriction would quietly become "ask at the call"). Deny-broad-allow-narrow needs the
   policy's "most specific wins" precedence, which the default policy is owed.

   **The type side derives from the same answers** (`ToolCheckOptions.importRefused`). A module the gate
   refuses the code being checked is not typed (`paths` is every builtin less the refused), and a literal
   `import(…)` of one is `IMPORT-GATE`, package or builtin. `function-tools` supplies the predicate,
   because the question is about one function under function-tools' own gate (only a tool it registered may
   ask under `tool_function.*`) and a check runs inside its tool call: one `ctx.gateSnapshot()` per check, asked with
   the SAME request builder the call uses (`importRequest`), under the subject the call would use — so the
   check refuses exactly what the call would. A package's exports are asked separately at the call, so a
   module is refused for the package only if refused for every export. Refused means a standing denial: a
   snapshot answering `fallback` is "nobody decided", which is asked at the call and may well be allowed,
   so it is typed. With no runner, nothing is passed — nothing routes the import to a gate, and a refusal
   reported there would be untrue. A redefinition is checked under the function's name, so it sees the
   grants and denials given before it; whether the grants are KEPT is asked after the check, and an edit
   not permitted to keep them forgets them, so the call, which is authoritative, asks again.

   The checker's worker cannot be handed a predicate (it is a closure over this thread's snapshot) nor a
   list (packages are an open set), so it finishes the program, sends the literal specifiers it found back
   ONCE, and completes its findings from the answer. TypeScript stays off the main thread.

3. **The spelling** — a body writes `import(…)`, the real thing. `import` is a reserved word, so there is
   no binding to shadow; keeping the spelling a model reaches for first also keeps a **computed**
   specifier working (the argument passes through, so the gate sees the string the body built), and leaves
   the type-check reading the source as WRITTEN.

   **The runner is a PLUGIN** (`@matatbread/matbot-function-runner-node`), not part of the host, and not
   in a default install. That is the point: nothing in matbot requires a bound, withheld globals or a
   gated import, and everything this one does is reachable through the `FunctionRunner` seam alone — so an
   installation wanting different behaviour (a subprocess, another language) replaces the
   package and touches nothing else. Its settings are its own (`timeout_ms` and `memory_mb`, under
   `default_settings:` keyed by its package name); the first was `function_timeout_ms` in the host's config, which could not work — the
   default runner has no way to implement it, so the host was parsing a question only a plugin can answer.
   0.4.x warned about the retired spellings in the config text; since 0.5.0 they are simply unread, like
   any other unknown key.

   **Its settings are reached the ordinary way, which means a tool** — `function_runner_config`
   (`get`/`set`/`clear`), because a plugin's settings are the plugin's to expose and the alternative was a
   restart per change. `set` only WRITES: nothing is rebuilt, because the settings are read per invocation
   (below), so the next run sees a change however it was made — this tool, another process, a hand-edited
   document. `null` means *revert to the installation default*, which is what `delete` means on a layered
   setting. The write is gated; being an override, it can widen a floor the installation authored.

   **The settings are read once per INVOCATION — never at boot, never cached across invocations**
   (`FunctionRunner.settings()`, held for a run by `runFunction` and handed back to the runner on
   `FunctionCall.settings`). The value is opaque to the consumer: `FunctionRunSettings` declares nothing,
   and a runner reads its own fields back off it. Whose settings they are is not the runner's to
   know: the settings store may be partitioned by principal (a profiles backend) or not at all, which is
   the storage implementation's business. A boot read answered for the boot principal for ever after, so
   one principal's narrowing was lost on restart and another's unrelated write could discard it; a
   per-principal cache would assume a partitioning nobody promised. An invocation, by contrast, has one
   principal throughout, so one read at its start is correct by construction. The gate's standing answers
   are read the same way, one snapshot per check. The same goes for a function's
   *definition* — a store may hold it globally or per principal — so nothing about it is assumed either.

   **A `FunctionRunner` is handed TypeScript and is the environment it runs in.** `compile(source)` takes a
   self-contained async-function expression — parameters and all, because a bare body is not valid alone
   (`return` at its top level is a syntax error) and every runner would otherwise have to wrap it before
   it could strip or parse it. What the runner does to get to something runnable is its own business.

   **The rewrite is internal and needs no typing.** The type-check runs at definition, on the source as
   the author wrote it (`ToolTypeIndex.check`), and compilation is separate and later — so substituting
   `import(spec)` for a private function is invisible to the type system, and there is nothing to declare.
   The consumer's gated loader is handed to each call as the compiled callable's first argument, because it
   closes over that invocation (the gate, the tool context, the function's name — the key a decision is
   remembered under). How it reaches the body — a parameter the runner names itself, a closure — is
   internal: node's binds it in a wrapper of its own per call, which is also why interleaved calls cannot
   tread on one another. Three shapes were tried before this and all three leaked the mechanism outward: an
   injected NAME the runner had to splice, SPANS it had to report, and a `RunnerProvisions` bag; the last
   dragged `function-tools`' calling convention into `plugin-api` as a declared symbol set, which was worse
   again.

   **Node's runner runs each call in a worker thread of its own** (`runner.ts`, `worker.ts`), because the
   event loop every session shares is the thing to protect, not any one call (#123). It ran bodies on that
   loop under a `vm` timeout, which bounds only the evaluation it is given — an async body's ends at its
   first await — and the design that covered the rest (continuations drained inside timed evaluations)
   aborts the process when async hooks are enabled (nodejs/node#38503). A loop after an await froze every
   session until a restart. In a worker the main thread runs no line of a body, so nothing a body does can
   stop it turning:

   - **One watchdog per worker, on its loop, not per call.** The worker bumps a `SharedArrayBuffer` counter
     from a timer, which stops whenever its loop does; a worker whose counter has not moved for
     `timeout_ms` is terminated and every call in it rejects with `FUNCTION_TIMEOUT`. A body awaiting a tool
     for minutes is idle, not stuck. `memory_mb` (default 1GB) bounds its heap: past it the worker dies
     with `FUNCTION_MEMORY` instead of the process. No per-call profiling: what is being kept is the loop.
   - **A worker per top-level call, never reused, and one spare started.** A worker is ~11MB and ~55ms to
     start, so the spare is what keeps a call from waiting; nothing a call leaves behind (a patched
     built-in, a module's state) reaches the next. A body started BY a body (`tool.some_function()`) runs in
     its caller's worker, found by an `AsyncLocalStorage` on the main thread, so a nested call costs no boot
     and the caller's watchdog covers it.
   - **Lingering is allowed.** A body that returns leaving timers or sockets keeps its worker, which exits
     by itself when they end — a function that polls goes on polling. Stopping the call (the person's
     abort, a steer, the caller no longer reading) terminates the worker with everything in it, which is a
     stop the in-process runner never had: there a body could only be refused its next question.
   - **What crosses is a membrane** (`membrane.ts`). Data is copied with JSON's idea of what survives
     (a function in a result is dropped, a `URL` becomes its `href`) — what crosses was always going to
     become JSON, a tool's params or a body's result. The live things a body is handed — its tool proxy,
     `toolInContext` (both recognised by `TOOL_PROXY`), `context.progress`, an `AbortSignal` — are LENT: the
     owner keeps them under a number and the other side gets a stand-in that sends a message. Errors cross
     with their own properties (`failure`, `code`, a script's `stdout`). A body cannot lend a function out:
     its params are refused one, as `structuredClone` refused one before.
   - **Every request runs in the async context of the call that made it** — the stand-in's message is
     served inside an `AsyncLocalStorage.snapshot()` taken when the call started — so a tool call is made as
     the call's principal and charged to its turn. Security-critical: served in whatever context the message
     happened to arrive in, a tool would run as the boot principal.
   - **Decisions stay on the main thread; modules load in the worker.** `import` asks the gate there and
     answers with what to load and which wrappers to apply; the worker loads it. A module wrapper is
     therefore registered by module URL and export (`WrapperRef`), and its `caller.gate` is a message. A
     synchronous call's snapshot is read by BLOCKING on one (`Atomics.wait` on a flag, then
     `receiveMessageOnPort`): the worker waits, the main thread never does, so it cannot deadlock.
   - **matbot's own TypeScript loads in a worker from source the main thread strips.** A worker inherits
     none of the host's in-thread module hooks and no plugin may import `host-node`, so the runner's own
     bootstrap (`worker-boot.js`) resolves `.js`→`.ts` as host-node does and asks for each file's stripped
     source — stripped once, on the thread whose stripper is already running, and cached by mtime.
   - **No `hostCall`.** It existed so a tool called from a body was not counted as the body's; with no body
     code on the main thread there is nothing to tell apart. The worker still leaves the body's span around
     an import and a wrapper (`host-only.ts`), which is where that question still arises.

   **Node's runner** (`plugins/function-runner-node/src/body-transform.ts`) erases with node's own `stripTypeScriptTypes` — which
   BLANKS types in place, so every line number in what runs is the one the author wrote
   (`transpileModule` reprints from the AST, inserting a `"use strict"` prologue and normalising
   formatting) — then walks TypeScript's AST for call expressions whose callee is the `import` keyword and
   splices each keyword's span. Since TypeScript 7 the compiler is a native process its JS API talks to
   synchronously: the client loads with `createRequire` and starts that process on first use, which keeps
   `compile` synchronous and the start paid by the first body that compiles rather than at startup. Parse
   errors come from a one-file Program's `getSyntacticDiagnostics`, a source file no longer carrying them.

   **This was a hand-written scanner, and that is the thing to not do again.** Telling an `import(` in
   code from one inside a string, a template, a comment or a regex literal needs the previous significant
   token, and getting it wrong does not misread one token — it **desyncs**, so a quote further along
   swallows an `import(` that neither reading mentions, leaving an import with no gate in front of it and
   nothing reporting that. Two cases are undecidable without having parsed: a `/` after `)` may follow
   `if (…)` or `(a + b)`, and after `}` it may end a block or an object literal. Each patch bought one
   more case and left the class open — `)` was assumed to divide and silently lost the import after
   `if (f(x)) /a'b/.test(s)`, while routing it into the existing refusal path would have rejected
   `(a + b) / 2`. A parser also tells a method shorthand named `import` and a type-position
   `import('x').Foo` from a call, both of which had to be refused outright.

   **Nothing derived from the runner is cached, so nothing subscribes to it.** The obvious reflex, once the
   runner is a plugin that can arrive after a dts has been handed out, is for `ToolTypeIndex` to rebuild on
   a `services` registry change for the key. It was tried and reverted: the note is composed on every
   `dts()`, `check()` passes the withheld list fresh to each run, and the `paths` cache keys on the refused
   set's content, so a different answer is a different key. What IS cached is the source scan,
   which the runner has no part in — so subscribing discards a good TypeScript build to recompute
   something that was never stale. `function-tools` likewise recompiles a body against whichever runner is
   current, and the browser index rebuilds its note per call. **The rule that falls out: derive from the
   runner at the point of use, and there is nothing to invalidate.**

   **The one thing stored is a verdict, so a verdict names its environment.** A type-check is a claim
   about the environment it ran in, and that environment is a plugin: unload the runner, and a body that
   passed is still marked as having passed while its `import(…)` is no longer gated.
   `ToolTypeIndex.environment()` is a fingerprint of exactly what a check depended on besides the snippet,
   the tool types and the gate's answers — runner presence and the withheld set — stamped on the `ToolCheckReport` and stored by `function-tools` beside each
   definition, which compares it for **equality** and never parses it (what differs is the runner's
   business; all a reader needs is that the claim is about somewhere else). It is sorted and printed
   rather than identity-derived, because unlike the `paths` cache it has to survive a restart. Nothing
   re-checks on load — that is a worker program per stored function at boot, turning a report into a boot
   failure — so `list` says `checkedElsewhere: true` and `check` remains the way to re-verify. A `check`
   row is the verdict reached here and now, so it carries neither the flag nor the fingerprint, and a pass
   RECORDS the new fingerprint (a CAS on a stored definition, a `checked` marker for a session one) —
   otherwise the only way to clear the flag was to redefine a correct function. The
   tool types are deliberately NOT in the fingerprint: they are live, and `check` is how a caller
   re-verifies against them, whereas this names the thing a re-check cannot otherwise be prompted by. Nor
   are permissions: a verdict that passed refused none of the body's imports, and whether one is refused
   LATER is the gate's to report at the call, with a refusal naming its source — a type verdict is not a
   claim about permission.

   **Whether an import is GATED is whether a runner routes it.** The declarations said "each subject to
   permission at the call — you will be asked the first time" whenever no restriction was configured, which is a promise nothing keeps when there is no runner at all: the
   `import(…)` reaches the platform's loader unasked, and a body discovers the contradiction the first
   time it imports anything.

   **What a runner tells the type-checker is one array, and no text.** `import('node:os')` gets its types
   from `compilerOptions.paths` — one entry per builtin the gate does not refuse, pointing at the real
   `@types/node/*.d.ts` — never from the dts, which says nothing about modules. `paths` cannot ENFORCE a
   refusal (one builtin's declarations drag in the ambient `declare module 'node:…'` blocks of everything
   they reference, and a package resolves by ordinary lookup), and TypeScript cannot un-declare a global,
   so two structural rules close both holes: `IMPORT-GATE` from the gate's answers (above), and `ENV-GATE`
   from **`withheldGlobals`** — the identifiers the runner does not bind. That list is on the runner
   because a copy in the checker could not be kept in step, and a name shadowed but not rejected
   typechecks and then fails at the first call. The dts's prose is composed by the type index from it, so
   it cannot drift from what is enforced; a runner supplying prose of its own was tried and removed, text
   being the one part that needs no seam. Which modules are refused is NOT in the prose: that is an answer
   about one function, and the dts is shown to every one.

   **Absent ⇒ no runner, so none of it.** Nothing bounds the body, nothing is withheld, nothing rewrites
   its `import(…)`, and the loader handed to the call is never reached — so the body's import gets
   whatever the platform resolves. That is any install that did not add the plugin, and it is the
   **browser**, which could not enforce the gate anyway: with
   nothing withheld, `new Function('s', 'return import(s)')` reaches the platform loader whatever a
   transform concludes. The browser's own sandbox and permission UX
   is the boundary there, and its `ToolTypeIndex` says only the one concrete thing a body needs told —
   there are no node builtins. An install wanting the gate registers a `FunctionRunner`.

**No grant is narrow, and the label says so.** A builtin is not a safe tier: `node:child_process` runs
programs, `node:module` hands back `require`, and `node:process` is the very global the runner withholds.
A package is broader again, being loaded as **host code**: it is not compiled by the runner, so none of a
body's withheld globals apply to it, and its own imports are never gated again. So every import label
says it carries matbot's full access, and a package's also says it covers everything that package imports.

**Names are shadowed; the code builders refuse.** Withholding `process`/`globalThis`/`global`/`eval` (and
the phantom `require`/`module`/`__dirname`, which node's types would otherwise make typecheck and then fail
at the first call) works on NAMES, and every function's `.constructor` is not a name: it compiles a string
in the global scope, where the real ones are, and `(()=>{}).constructor('return process')()` was the
one-line way round all of it. So the node runner replaces the four function constructors and
`process.getBuiltinModule` in each body's worker with ones that refuse when the caller is a body, and are the
originals to everything else (`host-only.ts`; identity, `instanceof` and `.name` preserved). "The caller is
a body" is decided by the **nearest code on the stack**, skipping builtins and node's internals: the body's
own (compiled under a filename no module has) is refused — which catches a `toJSON`, getter or listener
the host calls long after the body returned — and a real module file's is allowed. With no code of
anyone's above it (a constructor handed straight to `promise.then` or a timer), an `AsyncLocalStorage`
span the call runs in decides.

**A granted package is trusted as itself.** "A real module file" is matbot's own code — a tool the body
called — or a package the user granted the body. Granting `imapflow` trusts imapflow, and the two dozen
modules it brings, to compile or patch what they like; it trusts neither the body that imported it nor
anything else installed. So a package's own code compiling a string when the body calls it is allowed,
and a callback of the body's that the package runs is still the body's. The corollary is stated rather
than closed: a package that EVALUATES its input (a template engine) evaluates the body's strings, and
granting it grants that.

A body's tool calls leave its worker altogether, as messages, and its params are **copied before they
go**, in the worker, where a getter or `toJSON` among them runs as the body's: anything of the body's that
crossed would run on the main thread as the host's. (`FunctionRunner.hostCall` is that boundary for a
runner whose bodies share the consumer's thread; node's no longer offers it.) Hence the invariant this
rests on: **a tool that evaluates code its caller supplied must gate it or run it as a body** — a tool runs
as host code, so one that compiled what it was handed would be the escape. The check itself reads nothing a
body can replace (primordials captured at load; `Error`'s stack settings swapped by descriptor), and fails
closed: a body that makes the stack unreadable is refused, and so is everyone else in its worker, which
no later call is given.

**A body's tool calls run until they settle, like any promise; returning stops none of them** (#114). A
call the body did not await — a `Promise.race` loser, the siblings of a rejection in `Promise.all`, a call
left at an early return — runs on under the calling turn's signal, so the person's abort or a steer still
stops it. Stopping them when the body settled was tried and removed: no JavaScript author expects returning
to cancel a promise, so model-written fire-and-forget code (`Promise.all` of appends, left running) failed
at random, and once a call made LATER (from a timer) had to run anyway, the rule bounded nothing and only
punished the natural spelling. A body that wants a call stopped says so the ordinary way, an
`AbortController`'s signal through `toolInContext({ signal })`. The one stop is a body whose CALLER stops reading before it settles: it has been abandoned, and
every call it starts from then on is refused. Once its call has stopped (that, or the turn's abort), every
gate it reaches — an import, a `node:fs` path, a connection, `writeSecret` — refuses without asking: under
a runner that cannot stop a body, it runs on, and one that caught each refusal and moved on (a directory
walk) otherwise put a fresh question for every step, each cancel only advancing it. Node's runner
terminates its worker at that stop, and the refusal still answers a question already on its way.

**A failure a body leaves behind is contained, not its worker's.** A body can schedule work that outlives
it (`setTimeout`) and fail there: a throw, or a rejection nothing awaits. Node's default for an unhandled rejection or
an uncaught exception is to exit, which on the main thread ended every session and in a worker ends every
body beside it, a function that returned and polls included. The node runner listens for
both in the worker and decides by the body's span (`host-only.ts`), not by a stack: node reports each in the async context
it came from, so a rejection with no stack (`Promise.reject(1)`) is told apart as surely as one with a stack.
A body's is logged and goes no further. Anything else is handed back to node unchanged, because listening at
all turns the default off: a rejection is rethrown, and an uncaught exception is rethrown on the next tick
with the listener removed, which is node's own crash. When something else listens too (a host's own
policy, a test runner), that is left to decide. The main thread installs nothing. Without the runner nothing is
contained, as nothing else is.

**What this is not.** A body shares its WORKER's built-ins, so it can still REWRITE them —
`Object.prototype`, `JSON`, `Headers.prototype` — and whatever in that worker reads them later (a module
wrapper, a granted package, a body it started) reads what it wrote. The main thread's, where the gates,
the tools and every session live, are out of its reach, and the worker is thrown away after the call. Within
the worker nothing stops it: `--frozen-intrinsics` and `--disallow-code-generation-from-strings` are
process-wide, and broke ~110 of matbot's own tests between them. `ESCAPE-GATE` refuses the plain spellings
(`JSON.stringify = …`, `Object.defineProperty(Object.prototype, …)`, `__proto__`), and a computed one gets
past it. What the runner stops is a body REACHING past the gates, which is what an over-eager model does.
The worker is not a security boundary either: it is the same process, with the same file descriptors and
the same OS user, and the worker's `process` is the real one, which is why the withheld globals are
withheld there exactly as before. A boundary against a body that sets out to escape is a process of its
own, or the deployment's.

**A module wrapper is held to the same line** (`gate-fs-node`, through `ImportedModuleWrapper`). A body that
uses the module as handed and changes only its own objects is REACHING, however deliberate it looks, because
nothing shared was rewritten: a `Buffer` or `URL` altered after the call (the question and the call are apart by
a whole human answer), a stream's `path` assigned before its open on a later tick, `Utf8Stream.reopen`. So a
wrapper checks what is USED rather than what was passed: a path is read once and only that string goes on, a
stream is handed the guarded fs as its `fs` option so each open it ever makes is an ordinary guarded call, and a
link is resolved again in the tick of the call. A `Proxy` also needs its reflective traps, or a descriptor hands
back the raw function. Rewriting a built-in the gate reads is tampering, and stays open. Walking a prototype by
hand to node's own class rewrites nothing, and is closed without a membrane by the same caller rule as the code
builders: `ModuleWrapContext.hideFromBody` makes the prototype's `constructor` an accessor that a body reads
as a refusing stand-in and host code reads as itself, so `s.constructor === fs.ReadStream` still holds outside a
body. The runner hands it to each wrapper, optionally, rather than a wrapper importing it from the node runner,
because what code is a body's is the runner's knowledge: another runner's bodies would look like host code to
the node runner's check, and importing it would install the node runner's replacements into an install that
chose another. A wrapper runs where the body does, in its worker, so it is registered as a module URL and an
export (`WrapperRef`), never a function. A descriptor is the body's only if it opened it through the gate, per invocation, because fd-based calls
name no path and any other number is the process's own. `docs/SECURITY.md` *Known gaps in a function body's gates*
is the list, with what is ruled, what is not and what nobody has examined. Add a newly found gap there before
deciding whether it is acceptable.

**The criterion is reaching a capability without an import, so `Buffer` is NOT withheld** — it does no IO,
and node 24 has no other way to base64 bytes. It was, and that bought only a prompt in front of
`import('node:buffer')` describing it as full access, which teaches a human to click "always". What it
does expose is memory (`.buffer` of a small one is the shared allocation pool; `allocUnsafe` is not
zeroed), equally reachable after the import. Each name still on the list reaches all the others —
`process.getBuiltinModule`, `globalThis.process` — which is why there is no per-name setting to re-enable
one: it would be a single switch spelled as a list.

The withheld set and `ENV-GATE`'s list are **one list in two places**, and the checker's must track the
runner's: a global that is shadowed but not rejected typechecks and fails at the first call, which is the
one failure the check gate exists to prevent. The half that matters most is the half with no node types
behind it — `eval` is a `lib.es` global, so it resolves in every configuration. `Function` left the list
when the runner began refusing it by caller rather than by name; `ESCAPE-GATE` names it instead, with the
other spellings of reaching past the runner, and only when a runner is loaded — without one nothing is
refused, and saying so would be untrue.

**A grant names the function** — `function` in the subject is its NAME, which is stable, so a person (or
`gate_action allow`) can name it. Redefinition is the one door the model controls, and a grant that simply
survived it would hand a model-written text what the reviewed one had been allowed. So a redefinition
FORGETS the function's allows — its own (`forget({ function }, 'tool_function')`) and those any tool it
calls was given for it alone (`forget({ caller })`, every gate; see *Every gate has a `caller`* in
[permission gates](permission-gates.md)) — unless the user
permits that edit to keep them: `tool_function.edit`, subject `{ name }`, asked at a redefinition of a
function whose replaced text used `import(`, `fetch`, `WebSocket`, `writeSecret` or a tool (`tool.`,
`toolInContext`), with "for edits to this
function in this session" the one answer it may be remembered as. The GRANTS stay general (they hold wherever
the function runs, a background job included); only whether an edit keeps them is the session's. A text
that reached for none of those asks nothing, and its allows, given for the name in advance, are forgotten
all the same. Removing a function forgets them too, so what is defined under that name next starts with
nothing. Only allows are forgotten: a standing denial is a refusal the user chose, and outlives the edits.
A package is asked about once, by its name, for all its exports.

It was a version digest first — `<name>@<digest>` of the compiled text, resolved through a lineage of
permitted edits kept in function-tools' settings. That kept grants safe across edits without forgetting
anything, but the subject was internal: it changed at every edit, nobody could type it, and
`gate_action allow` had to be handed a hash. function-tools rewrote digest-keyed grants to the name once,
at setup, until 1.0.0, which removed that migration: a store last written by 0.6.x is upgraded by running
0.6.2 on it once.

A SESSION function's grants are filed under `<name>#<session id>` (`sessionGrants`), so two conversations
each defining a function of one name earn their own; promoting it to a global function or removing it
forgets them. `#execute` names every one-off body, and its label already says a standing answer covers
every one. The same `function` part keys a body's network gate (`tool_function.connect`) and its secret
gates (below), and the same name is the `caller` of what the body calls — `tool_function` itself for an
`execute` body, so a caller answer for it covers every one-off body.

**Types follow the reachable set, via `paths`** — one entry per module, never `types: ['node']`: every
builtin less those the gate refuses, so a body can be graded on what it may legitimately ask for. Each
builtin is its own question, asked with the call's own request, so a denial covers exactly what it would
cover at the call — `node:fs` alone, or `node:fs/` and its subtree — and an import the check refuses is
never one the call would allow. `paths` also pulls 65 files where `types` pulls 168. A path or a URL gets no types,
being unimportable; `IMPORT-GATE` refuses it at the check.

**`paths` cannot ENFORCE a refusal, though, so a structural rule does** — `IMPORT-GATE`, beside the cast
gate and `ENV-GATE` in the one checker. Loading a single builtin's declaration file drags in the ambient
`declare module 'node:…'` blocks of everything its own declarations reference (`node:fs` reaches most of
the rest through `node:stream`), whether a refused specifier then resolves depends on what `@types/node`
is reachable from the program root, and a package resolves by ordinary lookup whatever `paths` says — so
the `paths` set decides what is TYPED and the rule decides what is allowed. It also replaces what tsc says
when the module genuinely does not resolve: "Do you need to install type definitions for node?", about a
module the gate refuses, which the author cannot act on. The same advice reaches a GLOBAL (TS2591 for `process`, where ENV-GATE has no list
to fire from because no runner is loaded), and is replaced by the same reasoning: there is no
package.json to install into and the environment is the runner's, so the finding stands and only the
repair is rewritten. No second list of names does it — the trigger is tsc's own code, so it cannot drift
out of step with what the runner withholds. Only a literal specifier can be checked; a computed one is the gate's at the call,
which is where it was always going to be decided.

### Secrets a body obtains (`context.writeSecret`)

A server may ISSUE a credential — an API key in a tool result, a registration response — and the place to
store it is the body that received it: the model writes the code, the body holds the value, and only what the
body returns enters the transcript. So it is a method on `context`, the one capability there, and not a tool:
a tool's params are the model's own output (and echoed in a body's call trace), and a tool cannot tell a
body's call from the model's, so a `vault_store` tool would be the model's way to store whatever it had read.
`function-tools` implements it over the call's `ctx.vault`; nothing on `context` reads the vault.

- **Two gates, by what the write does.** `tool_function.write-secret` creates a key and may be remembered
  (`{ function, key }`, or `{ key }` for any function). `tool_function.replace-secret` overwrites one
  and is asked every time (`lifetimes: []`), because a replaced key is a swapped credential or, a provider's
  `endpoint` being read from the vault too, every request sent somewhere else. With nobody to ask, a create
  can proceed on a standing answer and a replace cannot.
- **`writeSecret`, never `createSecret`**: `createSecret` returns the name an equal value is already stored
  under, which handed to a body is an oracle for guessing stored secrets.
- **Refused before asking**: an empty value (which `writeSecret` treats as removal; a body cannot remove a
  key), control characters, over 8192 characters or under 8 (redaction is by exact match, so a short value
  would blank every occurrence of itself), a name the vault cannot store or `${}` cannot reference,
  and a value appearing in the function's own text — already in the conversation, and the commonest misuse,
  storing a key the user pasted; that is `plugin store-key`. A value already in the session's history is
  still asked about, the prompt saying it is exposed. The prompt never shows the value, only its length.
- **Redacted once written**: everything this call yields from then on — events (a callee's markers included,
  so a `session_data` write of it persists `[REDACTED]`), the result, an error — deeply through arrays and
  plain objects. Not before: the live stdout trace of the call that RECEIVED the key (`← tool: …`) has
  already gone out by then — live-only, never persisted or sent to the model, but drawn for whoever is
  watching. A value passed to another tool in plain text still reaches that tool; the body holds the value,
  and the aim is a safe path that is the default, not leaking made impossible.

