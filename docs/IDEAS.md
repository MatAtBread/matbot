# The ideas behind matbot

matbot has a handful of rules that can look strange at first: no vendor SDKs, no Node APIs in most
packages, identity that nobody passes as an argument, permission prompts that refuse when nobody is
there to answer them, and a harness that never retries anything. None of these is arbitrary. Each one
follows from a small number of ideas about what a language model is and what the code around it should do.

This page explains those ideas in plain terms, one at a time, with what each one means when you use
matbot or write a plugin for it. The precise rules are in [CLAUDE.md](../CLAUDE.md) and the full reasoning
behind each is in [docs/design/](design/). Read this page first.

---

## 1. The model is a component, not the computer

A language model takes some text in and gives some text back. Between calls it remembers nothing.
It has no notion of "where it was" and no loop of its own. Everything it knows about the conversation so
far is whatever you hand it on the next call.

That makes it less like a whole computer and more like the arithmetic unit inside one: extremely capable
at the one thing it does, and with no state and no sequencing of its own. The essay
[The LLM is an ALU](llm-is-an-alu.md) argues this at length. The practical conclusion is that the
unreliable parts of an agent (forgetting an instruction, losing the thread four tool calls into a
procedure, filling its context with things it no longer needs) are usually not the model's fault. They are
missing parts of the system around it.

So matbot's job is to be the rest of the computer:

- **Stores** keep state the model does not have, and plugins read and write them directly, with no
  round trip through the model.
- **The session** is the one piece of state that goes back to the model on every call. That is why so
  much of matbot is about managing what a session holds.
- **Hooks** work like interrupts. When something happens (a message arrives, a tool returns, a turn
  finishes), ordinary code runs, and it involves the model only if it decides it needs to.
- **Triggers** decide whether a hook should fire at all, using a cheap one-off model call as the test.
- **Code does the sequencing.** Loops, branches and "now do the next step" are ordinary TypeScript, which
  calls the model only when a real judgement is needed.

**What this means for you:** when the model keeps getting something wrong, the first question to ask is
whether it should be deciding that thing at all. Often the better answer is to move the decision into a
hook, a trigger or a tool, so the model no longer has a chance to get it wrong.

## 2. Models are better at writing code than at running it

Ask a model to carry out a ten-step procedure, one tool call at a time, and each round trip is a chance to
drift. Ask the same model to write one function that makes those ten calls, and it usually gets it right,
because writing code is something models do very well.

matbot is built to take advantage of that:

- **`function-tools`** lets the model write a TypeScript function that calls several tools in one go,
  either once (a *lambda*) or saved as a new named tool it can use again.
- **`skills_compiler`** turns a written-out procedure (a *skill*, in markdown) into a real tool plugin.
  The markdown stays the source you edit, and the compiled tool is what runs.
- **`tool-types`** gives the model accurate TypeScript types for every tool that is loaded right now,
  inputs and results, and a real compiler checks what it writes before anything runs.

This also saves money. Code written once runs again for free, and data that one tool passes to another
inside a function never has to be read by the model at all.

This idea also explains matbot's **gradient of certainty**. A skill is advice the model may ignore. A
trigger makes the model consider something. A trigger that fires a tool makes something happen regardless.
A compiled skill puts an expert's knowledge into code the model cannot argue with. Each step removes a
little more of the model's discretion over things that are already known to be true.

## 3. A small core, and everything else a plugin

The core of matbot is deliberately small: the loop that runs a turn, the registries that plugins add to,
the machinery for loading and unloading plugins, and a few default policies. Tools, storage, frontends,
LLM providers, memory, skills and search are all plugins, and every one of them can be replaced.

This matters for three reasons.

- **You are never stuck with a choice matbot made.** If you want a different storage backend, a different
  permission policy, or a different way of running model-written code, you write (or ask the model to
  write) a plugin that provides it. Nothing in the core has to change.
- **Plugins load and unload while matbot runs.** The model can add a capability to itself in the middle of
  a conversation, with your approval, and you can reload a plugin you are editing without restarting.
- **A plugin cannot accidentally depend on the internals.** No plugin imports `core`. Everything a plugin
  needs is handed to it in `setup()`, described by `plugin-api`. That keeps the boundary honest.

One consequence is that shared state never lives in a module variable. A reloaded plugin is a fresh copy
of its module, and anything it kept in a module-level variable would be lost or, worse, split between the
old copy and the new one. So all shared state goes through the machine's services.

## 4. The same code runs in Node and in the browser

Almost all of matbot (`plugin-api`, `core` and most plugins) runs unchanged in Node and in a web page.
The [browser build](WEB-BUNDLE.md) is one HTML file with no server behind it, and it is a real
deployment target, not a demo.

Keeping that true is what several of the hard rules are for:

- **No Node-only APIs in shared code.** That means no `fs`, no `Buffer`, no `process.env`, no
  `EventEmitter`. Shared code uses what both platforms have: `fetch`, `ReadableStream`,
  `crypto.randomUUID()`, `AbortController`. Code that genuinely needs Node goes in a package whose name
  ends in `-node`.
- **No vendor SDKs.** A provider SDK is written for one vendor and usually assumes one platform. matbot
  talks to every provider the same way: a `fetch`, a JSON body, and a stream of server-sent events read by
  one shared parser. An adapter is small, and you can see exactly what goes over the wire.
- **Configuration and secrets come from swappable places.** On Node, secrets come from a `.env` file; in
  the browser, from `localStorage`. Both are a `Vault`, and code that needs a secret asks the vault by
  name rather than reading the environment.

There is a security side to this as well. In a browser, even a model that goes badly wrong cannot touch
your filesystem.

## 5. Streams, not callbacks

Anything that happens over time in matbot, such as a model's reply, a tool's output, a turn's events or
change notifications, is an `AsyncIterable`. You consume it with `for await`.

Async iterators work the same on every platform. They let the consumer set the pace, so a slow reader
slows the producer down instead of building up a backlog, and they stop cleanly when you break out of the
loop or an `AbortSignal` fires. They also compose: a stream can be filtered, merged or relayed over
HTTP without any of the layers needing to know about each other. Callbacks and event emitters give you
none of that, which is why matbot does not use them between layers.

## 6. Optional means optional

Many services in matbot may or may not be present, depending on which plugins are loaded. The types say
so: an optional service is declared with a `?`, so the compiler makes you check for it.

The rule that follows is simple. **If something you would like to use is not loaded, do without it.**
Don't load it yourself, and don't fail. A plugin that would be nicer with search, but works without it,
checks `services.KnowledgeIndex` and carries on either way.

The opposite case is different. If your plugin *is* a specialised version of another one (it builds on
that plugin's code by design), it lists that plugin as an ordinary dependency and imports it. The short
form is: **offer loosely, depend tightly**.

The same technique, TypeScript's `declare module` augmentation, is used for every open list in matbot:
services, tool contracts, notification kinds, marker types and provider metadata. Once you have seen it
for one, you can read all of them. [DEVELOPING.md](DEVELOPING.md#open-registry-augmentation) walks
through it.

## 7. Identity travels with the work

Every operation in matbot is done on behalf of someone: a person at the terminal, a user signed in to the
web UI, a background job. That someone is the **principal**, and every store, secret and permission
decision depends on it.

You might expect the principal to be passed as an argument from function to function. matbot
deliberately does not do that. If identity were an argument, security would depend on every function
remembering to pass it on, and the one that forgot would quietly act as nobody (or as the wrong person).
Instead, identity is *ambient*. A frontend sets it once with `runAs(principal, fn)` when a request
arrives, and anything running inside that call, however deep, can read it with `currentPrincipal()`.
Nobody can forget to pass it, because nobody passes it.

## 8. Ask a person before anything privileged, and say no when nobody is there

Some actions deserve a human decision before they happen: installing a plugin, connecting to a new
server, letting model-written code import a module, replacing another plugin's tool. In matbot each of
these is a **permission gate**.

A gate doesn't decide anything itself. It describes the action and what should happen if nobody can be
asked, and the installation's **policy** decides. The policy matbot ships with asks you, offers to
remember your answer at several levels (this time, this session, always), and honours what it remembered.

The defaults are cautious, on purpose:

- **When nobody can be asked, the answer is no.** That covers a background job, a trigger, or a tool
  called over HTTP. The exception is a gate whose own documented default is to proceed.
- **A gate the policy doesn't recognise asks.** It is never allowed silently.
- **A remembered "always allow" applies everywhere.** It covers every route into matbot, not just the
  conversation where you said it. That is why the prompt offers narrow answers before broad ones.

matbot is also honest about where gates stop. A loaded plugin can do anything the matbot process can,
so allowing a plugin install grants a great deal. A shell tool can edit the file where answers are stored.
[SECURITY.md](SECURITY.md) sets out what is protected and what is not.

## 9. matbot reports failures; it does not retry them

When something fails, matbot tells whoever asked (a person, a frontend, or the model) and leaves the
decision about trying again to them. It never retries on its own.

A hidden retry takes that decision away from the person who should make it. It also conceals the failure,
and it can repeat work that had side effects, such as a write that succeeded before its reply was lost.

To make a good decision, the caller needs to know whether trying again could help. So a failure carries
one of three classes: **`unavailable`** (it might work later), **`denied`** (not allowed, so asking again
changes nothing) and **`invalid`** (the request itself is wrong). Only the layer that raised the failure
sets the class, because only it knows. A storage backend knows that "database busy" clears up; the core
does not, and it doesn't guess. "Unclassified" is an honest answer too.

## 10. Types are the contract with the model

A tool's contract (what it accepts and what it returns) is declared once, as a TypeScript type. That one
declaration is used everywhere:

- the compiler checks that your tool returns what it says it returns;
- other code calling your tool gets the precise result type, not `unknown`;
- with `tool-types` loaded, the model reads the contract as TypeScript in the tool's description, which
  models understand more reliably than JSON Schema;
- model-written code that calls your tool is type-checked against it before it runs.

Related operations usually share one tool with an `action` field (one `session_action` rather than
`session_list`, `session_get` and so on). The description explains the subject once, and each action's
shape is one arm of a TypeScript union.

## 11. The session is a faithful record

A session is what was actually said and done, and matbot is careful about what goes into it:

- **Markers** are notes a plugin attaches to a session for frontends and audits, such as "this turn was
  cut off" or "this answer was retracted". They are saved, kept through compaction, and never sent to the
  model.
- **Media is stored by reference.** An attached image is saved once as a file, and the session keeps a
  reference to it, not the bytes.
- **Provider data is kept verbatim.** Anthropic's signed thinking blocks are stored exactly as they
  arrived and are never stripped.
- **One writer at a time.** While a turn runs, it owns its session, so anything else that needs to write
  to that session asks the session's runner to do it between turns.

## 12. Be honest about the limits

matbot's documentation tries to say what something does *not* do as plainly as what it does. The node
function runner is a guardrail, not a sandbox. The default vault is a template, not a secrets manager.
The `storage/profiles` plugin partitions data per user but has no login. Each of these limits is written
down next to the feature, along with what you could replace it with, because every piece is a plugin and
can be swapped for a stronger one.

---

## Where to go next

- [GETTING-STARTED.md](GETTING-STARTED.md): run matbot and get to know it.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the pieces fit together, and what happens during a turn.
- [DEVELOPING.md](DEVELOPING.md): write your first plugin.
- [design/](design/): the full reasoning behind each rule, one page per subsystem.
