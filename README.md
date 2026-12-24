# matbot

> *A thin, composable runtime that connects language models to tools and frontends.*

**[Try it live in your browser →](https://matatbread.github.io/matbot/apps/web-bundle/dist/matbot.html)**
*(No install. Just bring an API key.)*

---

## What is matbot?

A language model on its own can only reply to the text it is sent. To be a useful assistant it needs
more around it: somewhere to keep the conversation, tools it can call, a way to talk to you, and rules
about what it is allowed to do. That surrounding code is usually called a *harness*, and matbot is one.

matbot keeps its own part small on purpose. Its core does three things:

1. **It runs the conversation loop.** Send the conversation to the model, run any tools the model asks
   for, send back the results, and repeat until the model has answered.
2. **It manages plugins.** It loads them, connects what they offer, and unloads them again, all while
   running.
3. **It keeps track of who each piece of work is for,** so that storage, secrets and permissions always
   apply to the right person.

Everything else is a plugin that you add, remove or replace: the tools, where data is stored, the chat
interface, which LLM you talk to, memory, skills and search. You can do that while matbot is running,
and you can ask the model to do it for you.

matbot is for people who would rather build their own assistant than adopt someone else's: choose the
parts, see how each one works, and change what doesn't suit.

---

## Why matbot?

**It starts with nothing to set up.** matbot is TypeScript running directly on Node 24, with no build
step and no config file to write. On first run it asks which LLM you want to use (OpenAI, Anthropic,
DeepSeek, Google Gemini, or a local model) and you are chatting a minute later.

**It also runs entirely in your browser.** The whole runtime ships as one self-contained HTML file. There
is no server and no backend: the page talks to your LLM directly. It is the same core, the same plugins
and the same UI as the Node version, and it is a real way to run matbot, not a demo. The browser's own
security sandbox also means a misbehaving model can't touch your files. With the `WebLLM` provider you can
even run a model on your own GPU, with no API key at all.

**Everything is a plugin, and plugins load while it runs.** Tools, frontends, storage, LLM providers,
search, memory, session editing: none of it is hard-coded. You can go from a plain chatbot to one with a
web UI, a shell, skills, memory and a Telegram frontend without restarting and without editing a config
file, because the built-in `plugin` tool lets the model install what you ask for (after you approve it).

**Security is part of the design, not an add-on.** Every piece of work knows whose behalf it runs on.
Secrets are looked up when they are needed and never written into conversations. Anything privileged,
such as installing code or letting model-written code import a module, stops and asks you first, and is
refused if nobody is there to ask. [SECURITY.md](docs/SECURITY.md) explains what is protected, what isn't,
and how to deploy.

**It has a point of view about agents.** A language model is brilliant at judgement and poor at keeping
track of state and steps. matbot moves as much of the bookkeeping as it can out of the model and into
ordinary code, and lets the model write that code. [The ideas behind matbot](docs/IDEAS.md) explains this,
and why the rest of the design follows from it.

https://github.com/user-attachments/assets/20af1694-0748-41fc-a56e-72e6d6684d09

---

## How it fits together

A few words come up everywhere in matbot. Here is what they mean.

| Term | What it is |
|---|---|
| **Machine** | One running matbot: the core plus whatever plugins are loaded. |
| **Plugin** | An npm package that adds something to the machine: tools, an LLM provider, storage, a frontend, hooks, or a service for other plugins. |
| **Session** | A conversation: its messages, the tool calls and their results, and notes plugins attach to it. Sessions can be saved or thrown away. |
| **Turn** | One exchange: your message goes in, and the model's answer comes out, with any tool calls in between. |
| **Tool** | A function the model can call, with a typed description of what it takes and what it returns. |
| **Provider** | An adapter for one LLM API. You give each configured model a name (a *profile*) and switch between them freely. |
| **Hook** | Code that steps in at a fixed point in a turn: before the model is called, before a tool runs, after the turn finishes, and so on. |
| **Permission gate** | The check a privileged action makes before it goes ahead. The installation's policy decides, usually by asking you. |

Here is what happens when you send a message:

1. A **frontend** (the terminal, the web UI, Telegram) hands your message to the session's runner. If
   the session is already busy, your message is queued behind what is running.
2. **Hooks** get a look first. They can add context for this turn only, such as a relevant skill, or
   stop the turn.
3. The conversation goes to the **provider**, along with descriptions of the tools available.
4. The model replies. If it asked for **tools**, each call is checked, run, and its result added to the
   conversation. Then the model is called again with the results.
5. When the model answers without asking for any more tools, the turn is saved to the **session**, and
   follow-up hooks can react to it.
6. Throughout, the frontend receives a stream of events (text as it is written, tool output as it runs)
   and shows them to you.

[ARCHITECTURE.md](docs/ARCHITECTURE.md) goes through this with diagrams.

https://github.com/user-attachments/assets/20af1694-0748-41fc-a56e-72e6d6684d09

---

## Quick start (Node)

```sh
npx @matatbread/matbot-cli          # run it without installing
# or
npm i -g @matatbread/matbot-cli     # install the `matbot` command
matbot
```

matbot keeps its configuration (`matbot.yaml`) and its data in whichever directory you run it in, so
make a directory for it first.

Plugins you add from npm are installed into that directory, and matbot creates a minimal `package.json`
there if it has none. There is one wrinkle with a global or `npx` install: a plugin
installed into your project gets its own copy of `plugin-api`, separate from the CLI's. matbot gives the
plugin the CLI's copy instead, and says so at start if the plugin's is newer and may need more than the
CLI's has (see [duplicate-singletons.md](docs/duplicate-singletons.md)). To keep the two at one version, install the CLI into the project instead:

```sh
npm i @matatbread/matbot-cli
npx matbot
```

<details>
<summary><b>Running from source</b> (includes every optional plugin and the web bundler)</summary>

```sh
git clone https://github.com/MatAtBread/matbot.git  # ...or fork your own
cd matbot
pnpm install
pnpm repl
```

`pnpm repl` is the from-source equivalent of `matbot`. One thing to know: when run through pnpm, pnpm's
own `npm_config_*` environment variables reach the `npm` that `plugin add` uses to install a plugin's
dependencies. npm warns about the settings it doesn't recognise, and can behave slightly differently from
a plain `npm install` in the same directory. Running the CLI directly (`node apps/cli/bin.js`) avoids
this. It is also why a few install tests can fail under `pnpm test` and pass under `node --test`.

</details>

There's no config file to write. On first run matbot walks you through choosing a provider. After that,
you add capabilities by asking for them. Each one is its own npm package (see
[What's in the box](#whats-in-the-box) for the list):

```
you: I'd like a browser UI — add the web frontend

⚙  plugin { "action": "add", "specifier": "@matatbread/matbot-frontend-web" }
Install plugin "@matatbread/matbot-frontend-web"? [y/N] y
Installing with npm…

[frontend-web] http://localhost:19778

The web frontend is live — open http://localhost:19778 in your browser.
Your current session continues there; no restart needed.
```

That last line is the point. The plugin loads straight away, prints its address, and you carry on the
same conversation in the browser, with no restart and no interruption.

> **No API key?** The `customer-services` provider is free and needs no key or GPU. It isn't a real
> LLM, but it is handy for checking your setup works.

[GETTING-STARTED.md](docs/GETTING-STARTED.md) takes you further, step by step.

---

## Quick start (Browser)

Open [matbot.html](https://matatbread.github.io/matbot/apps/web-bundle/dist/matbot.html) in any modern
browser. On first launch it asks for a provider: an endpoint, a model and an API key, for DeepSeek,
Anthropic, OpenAI or anything compatible. Then you are chatting. Your sessions, skills, files and provider
settings are kept in the browser's storage, so they are still there when you come back.

---

## What's in the box

### Built into the core

These are always there, even with no plugins loaded:

- **The agent loop**: calling the model, running the tools it asks for, and feeding the results back.
- **Plugin management**: add, remove and reload plugins while running, and find plugins already on disk
  (the built-in `plugin` tool).
- **Provider management**: add LLM profiles and switch between them while running (the built-in
  `provider` tool).
- **Identity**: every piece of work carries the identity of whoever it is for, without anyone having to
  pass it along.
- **A vault for secrets**: configuration refers to a secret as `${NAME}`, and the vault supplies the
  value only when it is used.
- **Permission gates**: privileged actions ask first, and can remember your answer
  ([DEFAULT-GATE.md](docs/DEFAULT-GATE.md)).
- **`single_turn`**: run a prompt on the side, apart from the conversation, and get back the answer.
  Without tools, it's one call to a model, which is useful for classifying or summarising. With
  `tools: true`, it's a full agent turn in the same session, with that session's tools and permissions,
  and it returns the text plus the tool calls it made. Each call runs one turn; to run several at once,
  make several calls (a function body can run them side by side).

The core doesn't store anything or draw any UI itself. An *app*, such as the CLI or the browser bundle,
chooses a storage backend and a frontend when it starts a machine.

### Plugins

Everything else is a plugin. You don't need to install them in advance: ask for one in conversation and
matbot offers to install it. Provider plugins are loaded automatically when a profile names them.

If you're not sure where to begin, these make a good first set: `workspace` (files the model can read and
write), `frontend/web` (a browser UI), `sessions` (list and reopen saved conversations) and `skills`
(reusable instructions the model can look up when it needs them).

Each plugin is labelled with a **disposition**. *Standard* plugins need nothing extra, cost nothing until
you configure them, and carry no documented security risk. *Optional* plugins are for when you want that
feature, and some have a cost or a risk. *Examples* show how something could be built, but aren't meant
for real use as they are. **Runs on** says whether it works in Node, the
browser or both, and **Needs** lists the plugins it brings with it. Once matbot is running, the `plugin`
tool's `list` action shows what each loaded plugin contributes.

<!-- plugin-table:start (generated by scripts/plugin-table.mjs from each package.json) -->
**Standard** — Needs nothing beyond its runtime, weighs nothing until configured, and is not a documented security hazard.

| Plugin | Runs on | Needs | What it does |
|---|---|---|---|
| [`ask-user`](plugins/ask-user) | browser, node |  | Ask the user a question mid-turn (`ask_user`), with form controls: text, password, select and confirm. |
| [`browser`](plugins/browser) | browser |  | The browser storage backend: an IndexedDB store and an OPFS file store. |
| [`edit-session`](plugins/edit-session) | browser, node |  | Cut, fork, split and compact sessions, to manage the context window (`session_edit`). |
| [`function-runner-node`](plugins/function-runner-node) | node |  | `FunctionRunner`: runs each `tool_function` call in a worker thread bounded in time and memory, withholds host globals, and routes its `import(...)` through the gate. Without it a body runs unbounded, unshadowed and ungated. |
| [`function-tools`](plugins/function-tools) | browser, node |  | Author and run TypeScript functions that compose registered tools in one pass (`tool_function`: define persists a named tool; a lambda runs once). Describes a Functions panel for control-ui. |
| [`gate-fs-node`](plugins/gate-fs-node) | node |  | Puts each path a `tool_function` body's node:fs names to the permission gate (fs-read, fs-write, fs-access). A guardrail, not a sandbox; needs a FunctionRunner offering ImportedModuleWrapper (function-runner-node). |
| [`http`](plugins/http) | browser, node |  | Make HTTP requests (method, headers, body) to web APIs and remote resources; requires the network capability. |
| [`json-validation`](plugins/json-validation) | browser, node |  | `validate` hook: checks tool-call inputs against each tool's JSON Schema at the executor, so every door is checked, and the model self-corrects on a mismatch. |
| [`mcp`](plugins/mcp) | node | `mcp-http`, `http` | Connect stdio (local) MCP servers and expose their tools; HTTP/SSE servers are delegated to mcp-http. |
| [`mcp-http`](plugins/mcp-http) | browser, node | `http` | Connect remote MCP servers over HTTP/SSE and register their tools (`mcp_action`), with fetch alone and no child processes. |
| [`providers/anthropic`](plugins/providers/anthropic) | browser, node |  | Anthropic Messages API adapter with streaming, tool use and extended thinking; also DeepSeek's Anthropic-compatible API. |
| [`providers/google`](plugins/providers/google) | browser, node | `providers/openai-compat` | Google Gemini adapter: native generateContent, or the OpenAI-compatible adapter when the endpoint path targets that surface. Round-trips Gemini 3 thought signatures. |
| [`providers/openai-compat`](plugins/providers/openai-compat) | browser, node |  | OpenAI-compatible chat completions adapter (OpenAI and any compatible endpoint) with streaming and tool calls. |
| [`session-data`](plugins/session-data) | browser, node |  | Keep a tool's output in a conversation and read it back by id, so a later tool takes it without the model reading it (`session_data`). Private to the session, shared when it is. |
| [`sessions`](plugins/sessions) | browser, node |  | List, get, rename and hide saved sessions (`session_action`). |
| [`storage/filesystem`](plugins/storage/filesystem) | node |  | Filesystem StorageBackend: content-addressed and CAS-safe; the CLI's default store. |
| [`tool-router`](plugins/tool-router) | browser, node |  | `ToolPresenter`: serves the model a bounded per-turn window from a large tool library — pinned fallbacks, the BM25-top tools for the message, and a `tool_search` entry point for the rest. |
| [`tool-types`](plugins/tool-types) | node |  | `ToolTypeIndex`: derives a self-contained .d.ts of the loaded tools' contracts by compiling their `declare module` augmentations, so tool-composing codegen (function-tools, skills_compiler) is type-checked. |
| [`tool-types-browser`](plugins/tool-types-browser) | browser |  | The browser's `ToolTypeIndex`: declarations of the loaded tools from the contracts the host stamped on each plugin. There is no compiler in the page, so it checks nothing. |
| [`ts-validation`](plugins/ts-validation) | node | `tool-types` | `validate` hook: checks tool-call inputs against each tool's ToolContract params type, stricter than its schema. Loads beside json-validation; a call either refuses is refused. |
| [`workspace`](plugins/workspace) | browser, node |  | Read, show, write, copy, list, query and delete files in the session workspace, and what the user attached to a conversation. Links to a file where a frontend serves files, or as a download. |

**Optional** — For real use, where wanted: a frontend, a storage backend an app does not boot on, a feature with a cost, or a hazard (`bash`).

| Plugin | Runs on | Needs | What it does |
|---|---|---|---|
| [`background-jobs`](plugins/background-jobs) | browser, node |  | Run prompts as background jobs — now, at a time, or on an interval — that report by appending to a conversation, and stay silent when there is nothing to say. Jobs run in this process. |
| [`background-jobs-node`](plugins/background-jobs-node) | node | `background-jobs` | Background jobs with each job in its own process: a hard boundary that can be killed, at the cost of a full boot per run. |
| [`bash`](plugins/bash) | node |  | Run bash scripts on the host, in the session workspace. |
| [`caching-tool-types`](plugins/caching-tool-types) | node | `tool-types` | `ToolTypeIndex`: tool-types with its build kept in plugin settings across restarts, so a process whose plugins and tools are unchanged skips the TypeScript build. Load it instead of tool-types. |
| [`cognition`](plugins/cognition) | browser, node | `tool-store` | Seeds the cognition skills: inner-voice critique, remembered facts (Remember this) and background Dream Time consolidation. A home for further cognitive skills and tools. |
| [`detach-hook`](plugins/detach-hook) | browser, node |  | Detaches a turn at its 5th tool call or after 30 seconds (`detach_config` changes both), so the conversation is free while the turn finishes beside it. |
| [`docker-bash`](plugins/docker-bash) | node | `bash` | Replaces `bash` with a persistent, sandboxed Docker container (`bash_config`). The project root is read-only at /app; .data is read-write. |
| [`frontend/control-ui`](plugins/frontend/control-ui) | browser, node |  | `FrontendControlUI`: a registry of JSON panel descriptions (list a tool's results, act on a row) that every frontend renders its own way (`control_ui`). |
| [`frontend/telegram`](plugins/frontend/telegram) | browser, node |  | Telegram bot frontend. |
| [`frontend/web`](plugins/frontend/web) | browser, node |  | Web UI with session management: served over HTTP + SSE on Node, mounted in-process in the browser. |
| [`media-query`](plugins/media-query) | browser, node |  | `media_action`: query and delete session media (what people attached to their messages) by session, type and date, across every session. |
| [`parallel-map-reduce`](plugins/parallel-map-reduce) | browser, node |  | Put one question to each item of a set as concurrent sub-agent turns, append each answer to the conversation, then have it combine them (`parallel_map_reduce`). |
| [`persist-ki-bge`](plugins/persist-ki-bge) | browser, node |  | `KnowledgeIndex`: persistent, backed by a Store, with entity/heading search and an optional BGE reranker. |
| [`provenance`](plugins/provenance) | browser, node |  | Trace a claim to the tool result or message it came from, or find that nothing in the session accounts for it (`determine_provenance`). |
| [`rumsfeld`](plugins/rumsfeld) | browser, node |  | Look up the knowledge index for a term the model does not know: a document (`contextual_search`) or a precise answer (`find_fact`). |
| [`skills`](plugins/skills) | browser, node |  | Named markdown playbooks, persisted and knowledge-indexed, injected on demand by a classifier (`skill_action`; provides `SkillManager`). |
| [`skills_compiler`](plugins/skills_compiler) | node | `tool-types` | Compiles a procedural markdown skill into a hot-loadable TypeScript tool plugin (`skill_compiler`). |
| [`storage/google-drive`](plugins/storage/google-drive) | browser |  | Google Drive StorageBackend: stores and file blobs in a folder of the user's Drive, authenticated in the page via Google Identity Services. |
| [`storage/sqlite`](plugins/storage/sqlite) | node |  | SQLite StorageBackend (WAL mode): persistent stores and file storage for all run-time state. |
| [`tool-store`](plugins/tool-store) | browser, node | `function-tools` | Define named persistent stores with generated CRUD tools (`store_action`), and a control-ui panel per store. |
| [`triggers`](plugins/triggers) | browser, node |  | Data-driven hooks: stored conditions that, when an LLM classifier judges them matched, invoke a tool or skill (`trigger_action`). |

**Example** — A demonstration of how a feature might be built — typically with an obvious gap. A template, not for use as-is.

| Plugin | Runs on | Needs | What it does |
|---|---|---|---|
| [`hook-logger`](plugins/hook-logger) | browser, node |  | Diagnostic: registers a hook on every channel and logs each firing, for exercising and debugging the hook pipeline. |
| [`panel-example`](plugins/panel-example) | browser, node |  | Example: a control-ui panel over another plugin's tool (sessions' `session_action`) — the pattern for a panel provided or overridden from outside the tool's own plugin. |
| [`providers/chatjimmy`](plugins/providers/chatjimmy) | browser, node |  | ChatJimmy adapter: a hosted llama endpoint — non-streaming, text-only, keyless; a very low-latency comparison point. |
| [`providers/customer-services`](plugins/providers/customer-services) | browser, node |  | Mock LLM for customer-services scenarios: always helpful, never useful. No API key needed. |
| [`providers/webllm`](plugins/providers/webllm) | browser |  | Open-weight models (Qwen3 by default) on the GPU in the page via WebLLM, loaded from a CDN on first use. Keyless; `webllm_models` lists and removes models. Prototype. |
| [`storage/profiles`](plugins/storage/profiles) | node | `storage/filesystem` | Per-principal partitioning over the filesystem backend: a profile per user (`profile_action`, `share`). No login or auth: any user can impersonate any profile. |
| [`web-principal-user`](plugins/web-principal-user) | node |  | `WebPrincipalResolver`: the web frontend's fallback principal becomes the host OS user ($USER) — a template for a real resolver. |
| [`whoami`](plugins/whoami) | browser, node |  | Report the security principal that originated the current operation (`whoami`). |
<!-- plugin-table:end -->

The built-in `plugin` and `provider` tools (add, remove and reload plugins; manage LLM profiles) are
always loaded. See [Built into the core](#built-into-the-core) above.

---

## Staying safe

A fresh matbot loads very little, and its safety features are plugins too. That can seem backwards, so
here is the reasoning: none of these is needed to *run* matbot, and each one has a cost or only matters
once you use certain other plugins. What each does is narrow what a model can get wrong, or get away
with. If you are doing anything beyond experimenting, load them.

| Plugin | What it protects against |
|---|---|
| `json-validation` | A tool call whose parameters don't match the tool's schema (a wrong type, a missing field, a value outside the allowed set). The call is refused before the tool runs, and the model is told what to fix. Node and browser |
| `ts-validation` | The same check against the tool's TypeScript contract, which is stricter than its schema. It also refuses a property the contract doesn't declare, so `session_id` sent instead of `sessionId` becomes a reported mistake, rather than a call the tool reads as "no session given". Loads beside `json-validation`; if either refuses a call, it is refused. Node only, and brings `tool-types` with it |
| `tool-types` (or `caching-tool-types`) | Type-checks the code that `function-tools` and `skills_compiler` generate, and refuses code that tries what it mustn't before it runs: casts that hide a wrong shape, globals and modules the runner withholds, and attempts to reach past the runner (`ESCAPE-GATE`) |
| `gate-fs-node` | Without it, a function body allowed to use `node:fs` can read and write every file the matbot process can, including the `.env` vault and `.data`. This puts each path it touches to the permission gate, asking separately about reading, writing and changing permissions. Node only; needs `function-runner-node` |
| `function-runner-node` | Runs `tool_function` bodies in a controlled way: it limits their running time, withholds `process` and similar globals, sends every `import(…)`, `fetch` and `WebSocket` to a permission gate, and refuses code built from a string. Without it a body runs with no limits and nothing gated. It is one implementation of the `FunctionRunner` seam; a runner that runs each body in a separate process would be more secure, and isn't currently part of this repo |

`tool-types` and `function-runner-node` only matter where model-written code runs. In practice that means
when `function-tools` is loaded, because that is how text the model writes becomes code that runs without
a plugin install. Without `function-tools` there is no function body to run, and `tool-types` is then
just what `ts-validation` checks against.

```yaml
plugins:
  - '@matatbread/matbot-tool-json-validation'
  - '@matatbread/matbot-tool-ts-validation'     # Node; brings tool-types with it
  - '@matatbread/matbot-function-tools'
  - '@matatbread/matbot-function-runner-node'   # Node; only meaningful with function-tools
```

### Shells deserve a decision of their own

`bash` is inherently insecure. It runs as matbot's own user, and nothing gates what a command does,
including rewriting your stored permission answers.

`docker-bash` is safer, but not safe. It keeps the project read-only and the permission answers out of
reach, but what it protects depends on the Docker installation underneath it: rootful Docker makes
matbot's user equivalent to root on the host. As shipped, its container can also reach the network and
the host, runs as root inside, and has no resource limits. See [SECURITY.md](docs/SECURITY.md#shells).

### Permissions start closed, and you decide what opens them

A privileged action (installing a plugin, contacting a new web origin, a function importing a module)
asks you, and is refused if nobody can be asked. What model-written code may do beyond that is exactly
what you have allowed. Each "Always allow…" answer widens it from then on, for every way into matbot,
including background jobs and the HTTP tool endpoint. "Always deny" refuses that exact action from then
on without asking. To forbid something more broadly, don't load the plugin that does it, or see
[SECURITY.md](docs/SECURITY.md#what-an-answer-can-change) for the other options.

### These are one strategy, not the only one

Because everything is a plugin, each of these is a choice your installation can replace, by hand or by
asking the model to write the replacement. The Node function runner, for example, runs bodies inside
matbot's own process. It stops a body reaching past the gates, but it can't stop code written
deliberately to interfere with matbot. A `FunctionRunner` that runs each body in a separate process is a
different strategy behind the same seam, and nothing else would need to change.
[SECURITY.md](docs/SECURITY.md) says what each of these covers and what it doesn't, which is what a
replacement would be measured against.

---

## The browser build

The browser build gets its own section because it isn't a cut-down version. It is a deployment target
in its own right.

matbot's platform-neutral core and its browser-safe plugins are bundled into a single `matbot.html`,
with the TypeScript types stripped out. It runs entirely inside the page: no server, no CORS proxy, no
service worker. It uses the same web UI as the Node web frontend, talking to the runtime directly in the
page instead of over HTTP.

**What it gives you:**
- **Zero install.** Open a URL, bring an API key, start working.
- **Sandboxed by default.** The browser's security restrictions limit the damage if your LLM goes rogue.
- **Persistence.** Sessions, skills, provider settings and workspace files survive page reloads.
- **Portability.** It loads from a `file://` URL or any static web host.

**What it doesn't have** (each needs something only Node provides):
- Bash or Docker execution
- Stdio MCP servers
- SQLite storage

For trying matbot out, or for basic personal use, the browser build is the best place to start.
[WEB-BUNDLE.md](docs/WEB-BUNDLE.md) explains how it works.

---

## Composing tools in code

> **LLMs are better at writing code than at running it.**

A long chain of one-at-a-time tool calls is where models drift. Every round trip is a chance to lose the
thread, and the plan is worked out again from scratch on every turn. Writing *one function* that calls
the same tools is something models do far more reliably. So matbot lets them do exactly that, and uses
generated TypeScript types to keep them honest.

**The types always match what is loaded.** The [`tool-types`](plugins/tool-types/README.md) plugin
produces a `.d.ts` for every tool loaded *right now*, from each tool's declared contract, covering both
inputs and results. A tool with several actions becomes a set of overloads, so
`await tool.workspace_action({ action: 'read', name })` has exactly the result type of the `read` action.
The model doesn't have to guess what a call returns; it reads it from the types.

**The model writes functions that combine tools.** With `function-tools`, the model writes a TypeScript
function that calls several tools in one pass. `tool_function` with `define` saves it as a new named tool
it can reuse later; `lambda` runs it once. There's no build step: the types are stripped at run time,
just as they are for matbot's own plugins.

**Procedures compile into code.** `skills_compiler` turns a procedure written out in markdown (a
*skill*) into a TypeScript tool plugin. A loosely worded playbook becomes a tool that does the same thing
the same way every time.

**Made-up shapes can't reach run time.** Every piece of generated code is checked by a real TypeScript
compiler running in a worker thread. That includes a *cast gate*, which rejects `as any` and
`as unknown as T` exactly like type errors, because a cast is the one hole an invented shape could slip
through. Errors are annotated and handed back to the model to fix. A tool that type-checks is one whose
calls return the shapes the model expected.

> **Bonus: much lower cost**
>
> Tools made by `tool_function` and `skills_compiler` use far fewer tokens:
> - The cost of writing the code is paid once, up front, and every later run is free. Even when such a
>   tool uses `single_turn` to have a model classify or summarise something, that call starts from just
>   the context the code gives it, not the whole conversation. The same goes for handing a step to an
>   agent with tools (`tools: true`), or running several of them at once from a function body. Compiled
>   skills and function tools don't have to be dumb.
> - When a tool gathers a large amount of data and passes it to another tool for processing, *the model
>   never has to read that data*. That is a big saving when tools work over external data sources,
>   especially repeatedly.

The payoff is fewer round trips, the same result on every run, and the things the model can't actually
know (what a tool returns, which parameter is required) settled once in code instead of guessed again on
every turn.

---

## Writing a plugin

A plugin is an npm package whose entry module exports a constant called `plugin`. Here is a complete
one, which gives the model a `hello` tool:

```ts
import type { MatbotPluginSpec, Tool, ToolContract, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

// The one place that says what `hello` accepts and returns. You add it to matbot's ToolContracts
// interface, keyed by the tool's name, the same way you'd add to MarkerData or MatbotServices.
declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    hello: ToolContract<string, { name: string }>;   // ToolContract<Result, Params>
  }
}

// Typing the tool as `Tool<ToolResultOf<'hello'>>` ties it to that contract: the compiler now checks
// every `result` you yield against it, so the tool and its declared type can't drift apart.
const myTool: Tool<ToolResultOf<'hello'>> = {
  name: 'hello',
  description: 'Greet someone.',
  inputSchema: {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' } },
  },
  executor: {
    async *execute(input) {
      const { name } = input as { name: string };          // inputSchema stays loose; validate at the boundary
      yield { type: 'result', value: `Hello, ${name}!` };  // ← must be a string, or this won't compile
    },
  },
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  tools: [myTool],
};
```

There are three parts:

1. **The contract** (`declare module …`) says what the tool takes and returns. Declaring it once pays
   off everywhere: code that calls `hello` gets back a `string` rather than `unknown`, the typed `tool`
   object that [code-composed tools](#composing-tools-in-code) use knows the result type, and (with
   `tool-types` loaded) the model is shown the contract in the tool's description.
2. **The tool** has a name, a description for the model, a JSON schema for its input, and an `execute`
   function. `execute` is an async generator: it can `yield` progress and output as it goes, and finishes
   by yielding a `result`.
3. **The `plugin` export** lists what the plugin contributes. Here it's one tool; it could also be a
   provider, a storage backend, hooks, or a `setup()` function that registers services for other plugins.

A tool with several actions declares one `ToolContract<Result, Params>` per action, and the result type
follows from the parameters passed. [TOOLS.md](docs/TOOLS.md#typed-results-toolcontracts) shows how.

To try it, put it in a package, add it to your config, or just tell the model:

```
Add the local plugin called my-plugin
```

[DEVELOPING.md](docs/DEVELOPING.md) walks through this from an empty directory to a working, reloadable
plugin. Plugins can add tools, frontends, LLM adapters, storage backends, knowledge indexes, hooks, or
entirely new ideas: memory systems, LLM routing and background cognition all ship as plugins in this repo.

---

## More about matbot

**New here?** A good order to read in: this page, then [The ideas behind matbot](docs/IDEAS.md), then
[GETTING-STARTED](docs/GETTING-STARTED.md). If you want to build something, go on to
[ARCHITECTURE](docs/ARCHITECTURE.md) and [DEVELOPING](docs/DEVELOPING.md).

All pages are in [docs/](docs) unless they say otherwise.

**Using matbot**

| Page | What's in it |
|---|---|
| [GETTING-STARTED](docs/GETTING-STARTED.md) | A guided first run, then `matbot.yaml`, the CLI and worked examples |
| [SECURITY](docs/SECURITY.md) | The threat model: what the permission gates protect, against whom, what remains open, and how to deploy |
| [DEFAULT-GATE](docs/DEFAULT-GATE.md) | The default permission policy: who is asked, and how answers are stored and scoped |
| [WEB-BUNDLE](docs/WEB-BUNDLE.md) | matbot in one HTML file with no server: setup, storage, and how the bundle is built |
| [PER-USER-PLUGINS](docs/PER-USER-PLUGINS.md) | Serving several people: a process each, or one process that gates and partitions per user |
| [UPGRADING](docs/UPGRADING.md) | What to do before moving an installation to a new version |

**Extending matbot (writing a plugin)**

| Page | What's in it |
|---|---|
| [DEVELOPING](docs/DEVELOPING.md) | Start here: your first plugin step by step, then the plugin contract, loading, and the open registries |
| [TOOLS](docs/TOOLS.md) | Writing a tool: contracts, typed results, errors, permission gates, asking the user |
| [PROVIDERS](docs/PROVIDERS.md) | Writing an LLM adapter |
| [STORAGE](docs/STORAGE.md) | Writing a storage backend |
| [FRONTENDS](docs/FRONTENDS.md) | Writing a frontend |
| [SSE-CLIENTS](docs/SSE-CLIENTS.md) | Writing a UI client for the web frontend's event streams |
| [HOOKS](docs/HOOKS.md) | Stepping into a turn with hooks, and attaching markers |
| [SERVICES](docs/SERVICES.md) | What a plugin is given, offering and using services, settings, notifications, the knowledge index |
| [MEDIA](docs/MEDIA.md) | How images, PDFs and audio reach a model |

**Embedding matbot in your own program**

| Page | What's in it |
|---|---|
| [EMBEDDING](docs/EMBEDDING.md) | Building a machine from `core` and a host package, step by step |
| [host-node](host-node/README.md), [host-web](host-web/README.md) | What each host package offers |
| [duplicate-singletons](docs/duplicate-singletons.md) | Why two copies of `plugin-api` can break a machine, and how to find them |
| [examples/](examples) | Small programs that use matbot as a dependency |

**Design**: why matbot is the way it is

| Page | What's in it |
|---|---|
| [IDEAS](docs/IDEAS.md) | The ideas behind matbot, in plain terms: start here |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | A visual tour of the core, the plugin seams, and a turn |
| [docs/design/](docs/design) | The detailed reasoning behind each rule, one page per subsystem |
| [CLAUDE.md](CLAUDE.md) | The hard rules, for anyone (human or AI) changing the code |
| [RELEASING](docs/RELEASING.md) | Versioning and publishing |

**Reference**: generated from the code

| Page | What's in it |
|---|---|
| [Plugins](#plugins) | Every plugin, from its `package.json` |
| [TOOLS-REFERENCE](docs/TOOLS-REFERENCE.md) | Every tool's contract, as its package declares it |
| [API-REFERENCE](docs/API-REFERENCE.md) | Every export of `plugin-api`, `core` and the host packages |
| [CHANGELOG](CHANGELOG.md) | What changed in each release |

**Background**: ideas and history

| Page | What's in it |
|---|---|
| [llm-is-an-alu](docs/llm-is-an-alu.md), [v2](docs/llm-is-an-alu-v2.md) | Essays: the model as an ALU with no state of its own, and the token cost of passing tool results through it |
| [TODO](docs/TODO.md) | Ideas not yet built |
| Earlier changelogs | [0.6](docs/CHANGELOG-v0.6.md), [0.5](docs/CHANGELOG-v0.5.md), [0.4](docs/CHANGELOG-v0.4.md) |

---

## Requirements

- Node 24.12+
- pnpm 10+ (only to run from source; a project install uses npm)
- An LLM API key (Anthropic, OpenAI-compatible, Google Gemini, DeepSeek, Ollama, …), or the keyless
  `customer-services` or WebLLM providers to try things out

---

## Licence

Apache 2.0
