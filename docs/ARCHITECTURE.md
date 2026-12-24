# matbot architecture

This page is a visual tour of how matbot fits together, in three views:

1. **The core**: the small, platform-neutral runtime, and the contracts every plugin builds against.
2. **The plugins**: how optional capabilities attach to the core.
3. **A turn**: what actually happens, step by step, between you sending a message and seeing the reply.

For the reasoning behind the design, see [The ideas behind matbot](IDEAS.md) and the pages in
[design/](design/). To write plugins, see [DEVELOPING.md](DEVELOPING.md). Every export is listed in
[API-REFERENCE.md](API-REFERENCE.md).

---

## 1. The core: a small runtime and its contracts

The core is infrastructure, not a product. It does three jobs.

**It runs turns.** The `SessionRunner` keeps a queue of submissions for each session, and `runSession`
runs the loop inside a turn: call the provider, run the tools it asked for, call it again.

**It defines the contracts plugins build against.** These are the types in `plugin-api`:
`MatbotPluginSpec` (what a plugin is), `Message` and `Session` (what a conversation is), `Tool`, `Hook`,
`ProviderAdapter`, `Store` and `Vault`. The extension points along the bottom of the diagram (`Tool`,
`Hook`, `Store`/`FileStore`, `ProviderAdapter` and `MatbotServices`) are the entire contract a plugin
author needs.

**It provides default services**, such as an in-memory knowledge index and the default permission
policy, which plugins can replace. Everything concrete (LLM adapters, storage backends, real knowledge
indexes) is plugged in, not built in.

Who starts the machine? A *host* application: the CLI (`apps/cli`) or the browser bundle
(`apps/web-bundle`). The host is the only layer allowed to read the environment, the command line or
`matbot.yaml`, because those are choices about *this* installation, not about matbot. It installs the
`PrincipalCarrier` (which carries identity, below), works out which provider and plugin modules to load,
and calls core's `assembleMachine` to build the machine. `assembleMachine` creates the swappable
facades for storage, files and the knowledge index.

![matbot core: platform-neutral runtime + contracts](architecture-1-core.svg)

---

## 2. Plugins: optional capabilities that attach to the core

A plugin's `setup(services)` can register tools, providers, hooks, storage backends, frontends, system
context, or entirely new services for other plugins to use.

Loading a plugin goes like this. `loadPlugins()`:

1. imports the plugin's module;
2. stamps it with its identity (its package name);
3. checks that its API version is compatible;
4. runs its `setup()`, which wires what it contributes into the core's registries.

The diagram groups plugins into families: **tool** plugins (bash, http, workspace, mcp, …),
**hook and context** plugins (json-validation, skills, rumsfeld, …), **provider** adapters (anthropic,
openai-compat), **storage and knowledge** backends (sqlite, persist-ki-bge) and **frontend** plugins
(web, telegram). They all attach in the same way.

One detail makes swapping possible. Storage and knowledge are handed out as **proxies**, not as the
objects themselves. A plugin that keeps hold of `services.FileStore` is really holding a stand-in that
always forwards to whichever backend is current. So when a new storage backend is loaded while matbot
runs, every existing reference follows it, and no plugin has to notice.

![matbot plugins: optional capabilities that plug into core seams](architecture-2-plugins.svg)

---

## 3. A turn: from your message to the reply

This is the path a message takes. Follow it with the diagram below.

### Queueing the message

1. **A frontend submits your message to the session's runner.** The `SessionRunner` keeps a first-in,
   first-out queue for each session, so two messages sent close together don't trample each other.
   Messages waiting together can be batched into one turn.
2. **The runner's pump takes the next item and runs it as you.** It wraps the turn in
   `runAs(principal)`, so that everything the turn does (every store read, secret lookup and permission
   decision) knows whose behalf it is on.

While the queue has work, the pump also *holds the machine* (`machineBusy`). Any change to the machine
that is requested in the meantime, such as swapping the storage backend or announcing a newly mounted
service, waits until the queue has drained. The hold covers the whole queue, not just one turn, because
the pump keeps writing after a turn is saved: it re-reads the saved document for follow-up hooks,
appends markers, rewrites it if a turn is retracted, and saves the next turn's user message.

### Inside the turn

`runSession()` then works through these stages in order:

3. **`screen` hooks run.** They can change the session, abort the turn, or add context for this turn
   only (for example, a skill that a classifier judged relevant).
4. **The system context is built**, with contributions from any plugins that add to it.
5. **`contribute` hooks** can transform the outgoing copy of the conversation. Their changes are never
   saved.
6. **The provider is called** with the system prompt, the turn's extra context, the conversation so far
   and the current list of tools. Its reply streams back.
7. **The assistant's message is saved** to the session store: its text, any thinking, and any tool calls.
8. **If the model asked for tools, they run.** Each call first passes the `toolcall` hook (which can
   reject it), then runs, with its stdout and stderr streaming live. The results are added to the
   conversation, and the loop goes back to step 6.
9. **When the model answers without asking for tools, the turn ends.** It is saved, and `followup` hooks
   get a chance to react: for example, to queue another turn, or to retract this one and run it again
   with a correction.

### What a tool can reach

While it runs, a tool gets a `ToolContext` with what it needs for the call: the `Vault` for secrets, the
`FileStore`, the abort signal, a way to ask the user a question, and `loadPlugin()`/`unloadPlugin()`.
The wider `MatbotServices` surface (stores through `createStore`, the `KnowledgeIndex`, `singleTurn`,
the registries) is what a plugin keeps hold of from its `setup()`.

![matbot turn flow: user → LLM → core services/tools → LLM → frontend](architecture-3-flow.svg)
