# matbot

> *A thin, composable runtime that connects language models to tools and frontends.*

Most LLM frameworks make choices for you. matbot doesn't. It's infrastructure: a minimal
agentic loop, a plugin system, and the conviction that everything else — tools, storage,
frontends, memory, identity — should be composable, hot-loadable, and replaceable without
touching the core.

**[Try it live in your browser →](https://matatbread.github.io/matbot/apps/web-bundle/dist/matbot.html)**
*(No install. Just bring an API key.)*

---

## Why matbot?

**It's a TypeScript-first node v24 service**, with no build-step, no config setup.
All you need is an LLM (OpenAI, Anthropic, DeepSeek, Google Gemini, your own local LLM) with an API key.

**It also runs entirely in the browser.** matbot ships as a single self-contained HTML file —
no server, no build step, no backend. The full runtime runs client-side, calling your LLM
directly. Same core, same plugins, same UI as the Node build. This isn't a demo mode:
it's a deliberate design choice that makes the browser a first-class, sandboxed deployment
target. You can also use the `WebLLM` provider to run an LLM on your browser's GPU! No key or API endpoint needed!

**Everything is a plugin.** Tools, frontends, storage backends, LLM providers, knowledge
indexes, session editors — all plugins. None of them are hardcoded. The core is genuinely
minimal: an agentic loop, plugin management, and a principal carrier. Everything else is
optional. A basic set of plugins for file access is bundled so you can get started
immediately, but every one can be replaced with your preferred setup.

**Plugins are hot-loaded.** Add, remove, or reload a plugin at runtime without
restarting. The built-in `plugin` tool lets the LLM manage its own capabilities
mid-session. You can go from a bare conversational bot to one with bash execution, a web
UI, memory, skills and a Telegram frontend without ever touching a config file.

**Security is a first-class concern.** The principal carrier threads identity through
every layer — tools, storage, knowledge index — without it needing to be in every
signature. Credentials are resolved at runtime and never written to session storage.
Privileged operations pass through permission gates that ask a human, and refuse when nobody
can be asked. In the browser, the sandbox means even an overenthusiastic LLM can't touch your filesystem.
Under node, [SECURITY.md](docs/SECURITY.md) sets out the threat model, and explains how to defend your host against an over-zealous LLM, what is protected, what
remains open, and how to deploy.

---

## Quick start (Node)

matbot is a small CLI plus a set of **optional plugins you install alongside it** — so install
it **into a project**, not globally. That way the CLI and its plugins share one `node_modules`
and resolve to a single core (a `-g` or bare `npx` install runs fine but can't load
project-local plugins, which are the whole point):

```sh
mkdir my-matbot && cd my-matbot
npm i @matatbread/matbot-cli
npx matbot                     # runs the locally-installed `matbot` bin
```

npm makes the `package.json`. If a directory above this one already has one, npm installs into that
project instead: run `npm init -y` first to keep matbot here.

> Just kicking the tyres, no plugins? `npx @matatbread/matbot-cli` runs it standalone.
>

### From source, which includes **all** the optional plugins and the web-bundler, or for development:
> ```
> git clone https://github.com/MatAtBread/matbot.git  # ...or fork your own
> pnpm install
> pnpm repl
> ```
> `pnpm repl` is the from-source alias for `matbot`. Run that way, pnpm's own `npm_config_*` environment
> reaches the npm that `plugin add` runs to install a package's dependencies; npm warns about the keys it
> does not know, and can behave differently from a plain `npm install` in the same directory. Running the
> CLI directly (`node apps/cli/bin.js`, or an installed `matbot`) does not. The same is why a few install
> tests can fail under `pnpm test` and pass under `node --test`.

No config file needed — on first run matbot walks you through setting up a provider. After
that, capabilities are added with the built-in `plugin` tool; each is its own npm package
(see [What's in the box](#whats-in-the-box) for the catalogue):

```
you: I'd like a browser UI — add the web frontend

⚙  plugin { "action": "add", "specifier": "@matatbread/matbot-frontend-web" }
Install plugin "@matatbread/matbot-frontend-web"? [y/N] y
Installing with npm…

[frontend-web] http://localhost:19778

The web frontend is live — open http://localhost:19778 in your browser.
Your current session continues there; no restart needed.
```

That last bit is the point: the plugin hot-loads, prints a URL, and you move seamlessly
from the terminal into the web UI — same session, no interruption. (`plugin add` installs the
package into your project alongside the CLI, so it resolves to the same core.)

> **No API key?** The `customer-services` provider is free, needs no key, and runs
> without GPU support. It's not a real LLM, but it's useful for testing your setup

---

## Quick start (Browser)

Open [matbot.html](https://matatbread.github.io/matbot/apps/web-bundle/dist/matbot.html)
in any modern browser. On first launch it asks for a provider (endpoint, model, API key —
DeepSeek, Anthropic, OpenAI, or anything compatible). Then you're chatting. Sessions,
skills, workspace files, and provider config all persist in browser storage across reloads.

---

## What's in the box

### Core

- Agentic loop with tool-call / tool-result handling
- Plugin lifecycle: add, remove, reload, discover local plugins
- Provider management: add and switch LLM profiles live
- Principal carrier: ambient identity threaded through every layer
- Vault: secret resolution with `${NAME}` placeholders
- Permission gate: privileged operations ask first, and can remember the answer ([DEFAULT-GATE.md](docs/DEFAULT-GATE.md))
- `single_turn`: run a prompt apart from the conversation and get back what it said. Without tools it is one request to a model, for classification or summarization. With `tools: true` it is a full agent turn in the same session, with its tools and permissions, returning its text and the tool calls it made. One turn per call: several at once are several calls, which a function body runs together
- Basic implementations for storage (files) and UI (CLI) are created by "apps" like the CLI.

### Plugins

Install and try out the plugins as you please. Some, like providers, are loaded when needed, so you don't need to add them.

Each plugin's **disposition** (`matbotDisposition` in its package.json) says what it is for; the loader
ignores it. **Runs on** is its declared runtime, and **Needs** the plugins it depends on, which it installs
with itself. The `plugin` tool's `list` action reports what each loaded plugin contributes.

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
| [`workspace`](plugins/workspace) | browser, node |  | Read, show, write, copy, list, query and delete files in the session workspace, and what the user attached to a conversation. A frontend that serves files gives a file's link; the browser build serves them as downloads. |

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

The built-in `plugin` and `provider` tools (add/remove/reload plugins, manage LLM profiles) are always
loaded — see [Core](#core) above.

### Recommended for more secure operation

None of these is loaded by default, because none is needed to run matbot. Each one narrows what a
model can get wrong, or get away with:

| Plugin | Why |
|---|---|
| `json-validation` | Refuses a tool call whose params do not match the tool's schema — a wrong type, a missing field, a value outside its set — before the tool runs, and tells the model what to fix. Node and browser |
| `ts-validation` | The same check against the tool's TypeScript contract, which is stricter than its schema: it also refuses a property the contract does not declare, so `session_id` mis-sent for `sessionId` is a reported mistake rather than a call the tool reads as "no session given". Loads beside `json-validation`; a call either refuses is refused. Node only, and installs `tool-types` itself |
| `tool-types` (or `caching-tool-types`) | Types the code `function-tools` and `skill-compiler` generate, and refuses what it must not do before it runs: casts that hide a wrong shape, globals and modules the runner withholds, and reaching past the runner (`ESCAPE-GATE`) |
| `gate-fs-node` | A body granted `node:fs` can otherwise read and write every file the matbot process can, the `.env` vault and `.data` included. This puts each path it names to the permission gate, reading, writing and changing permissions separately. Node only; needs `function-runner-node` |
| `function-runner-node` | Runs `tool_function` bodies: bounds their run time, withholds `process` and friends, puts every `import(…)`, `fetch` and `WebSocket` to a permission gate, and refuses code built from a string. Without it a body runs unbounded and ungated. One implementation of the `FunctionRunner` seam: a runner that runs each body in a child process is a more secure one, not currently part of this repo |

`tool-types` and `function-runner-node` matter only where model-written code runs — in practice, with
`function-tools` loaded, which is the route by which model-written text runs as code without a plugin
install. Without `function-tools` there is no body to run, and `tool-types` is then only what
`ts-validation` checks against.

```yaml
plugins:
  - '@matatbread/matbot-tool-json-validation'
  - '@matatbread/matbot-tool-ts-validation'     # Node; brings tool-types with it
  - '@matatbread/matbot-function-tools'
  - '@matatbread/matbot-function-runner-node'   # Node; only meaningful with function-tools
```

**Shells deserve a decision of their own.** `bash` is inherently insecure: it runs as matbot's user,
with nothing gated about what a command does, including rewriting the stored gate answers.
`docker-bash` is safer but not safe. It keeps the project read-only and the gate answers out of reach,
but what it protects depends on the Docker installation underneath it (rootful Docker makes matbot's
user root-equivalent on the host). As shipped, its container also reaches the network and the host,
runs as root inside, and has no resource limits. See [SECURITY.md](docs/SECURITY.md#shells).

**Permission gates start closed, and the user decides what opens them.** A privileged act (installing
a plugin, reaching an origin, a function importing a module) asks a human, and is refused when nobody can
be asked. What model-written code may do beyond that is what a user has permitted: each "Always allow…"
answer widens it from then on, for every route including background jobs and the HTTP tool endpoint, and
"Always deny" refuses that exact act from then on without asking. To forbid something more broadly,
don't load the plugin that does it, or see
[SECURITY.md](docs/SECURITY.md#what-an-answer-can-change) for the other ways.

**These are one strategy, not the only one.** Everything is a plugin, so each of these is a choice
an installation can replace — by hand, or by asking the model to write the replacement. The node
runner, for instance, runs bodies in matbot's own process and stops a body reaching past the gates,
but cannot stop code written to interfere with matbot; a `FunctionRunner` that runs each body in a
child process, or a context of its own, is a different strategy behind the same seam, and needs no
change anywhere else. [SECURITY.md](docs/SECURITY.md) says what each of these does and does not
cover, which is what a replacement would be measured against.

---

## The browser build

The browser build deserves its own section because it's not a cut-down version — it's a
deliberate deployment target.

matbot's platform-neutral core and browser-safe plugins are type-stripped and bundled
into a single `matbot.html`. It runs entirely in-page: no server, no CORS proxy, no
service worker. The same web UI used by the Node web frontend is reused here, with an
in-process transport instead of HTTP+SSE.

**What the browser build gives you:**
- **Zero install** — open a URL, bring an API key, start working
- **Sandboxed by default** — browser security restrictions limit blast radius if your LLM goes rogue
- **Persistent** — sessions, skills, provider config, and workspace files survive page reloads
- **Portable** — loadable from a `file://` URL or any static host

**What it doesn't have (since they require Node specific interfaces):**
- Bash / Docker execution
- Stdio MCP servers
- SQLite storage
- Telegram frontend
- Filesystem-backed skills with file watching

For evaluating or just basic personal use, the browser build is the right starting point.

---

## Composing tools in code

> **LLMs are better at writing code than running it.**

A long chain of one-at-a-time tool calls is where models drift: every round-trip is a chance to lose
the thread, and the orchestration gets re-derived from scratch each turn. Writing a *single function*
that calls those same tools is something models do far more reliably — so matbot lets them do exactly
that, and leans hard on dynamically-generated TypeScript types to keep them honest.

**The type surface is live.** The [`tool-types`](plugins/tool-types/README.md)
plugin derives a `.d.ts` of every *currently-loaded* tool from its declared contract — inputs **and**
results. Multi-action tools become overload sets, so `await tool.workspace_action({ action: 'read', name })`
narrows to the exact result type for that action. The model isn't guessing what a call returns; it's
reading it off the types.

**The model writes functions that compose tools.** With `function-tools`, the model authors a
TypeScript function that calls several tools in one pass — `tool_function` with `define` persists it as
a new named tool (reusable next turn), `lambda` runs it once. There's no build step: the TypeScript is
erased at runtime by the host's stripper, exactly as matbot's own plugins are.

**Procedures compile to code.** `skill-compiler` turns a written-out markdown procedure (a *skill*)
into an executable TypeScript tool plugin — a fuzzy prose playbook becomes a deterministic,
re-runnable tool.

**Hallucinated shapes can't reach runtime.** Every piece of generated code is graded by a real
TypeScript compiler running in a worker thread — including a *cast gate* that rejects `as any` /
`as unknown as T` escape hatches exactly like type errors, because a cast is the one hole a made-up
shape could slip through. Diagnostics are annotated and handed back to the model to repair. A tool
that type-checks is a tool whose calls resolve to the shapes the model expected.

> **Bonus feature: much lower cost**
Tools created by `tool_function` and `skill_compiler` are MUCH more efficient in terms of tokens because
- The cost of generating the code is done once, up-front, and re-used for free. Even if a tool uses a
`single_turn` tool for LLM classification or summarization, it does so in a low-context, low cost environment.
The same holds when it hands a step to an agent with tools (`tools: true`), or fans several out at once
from a function body: each one starts from just the context the code gives it, not the whole conversation.
Your compiled skills and functional tools don't have to be dumb!
- Tools which render large volumes of data and aggregate it for presentation to another tool
_doesn't require that the LLM tokenises all your data_. This is huge win when your tools are
orchestrating work based on external data sources, especially repeatedly.

The payoff: fewer round-trips, deterministic re-runs, and the model's discretion over things it can't
actually know — a tool's return shape, a required parameter — compiled away instead of re-guessed every
turn.

---

## Writing a plugin

The plugin API is a TypeScript interface. A minimal tool plugin — declaring its **typed call
contract** so the tool is type-safe end to end:

```ts
import type { MatbotPluginSpec, Tool, ToolContract, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

// The single source of truth for what `hello` accepts and returns. Augment ToolContracts
// exactly as you would MarkerData / MatbotServices — keyed by the tool's name.
declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    hello: ToolContract<string, { name: string }>;   // ToolContract<Result, Params>
  }
}

// Binding `Tool<ToolResultOf<'hello'>>` ties the executor to that contract: the compiler now
// checks every `result` you yield against it, so the tool and its declared type can't drift.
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

That one augmentation pays off everywhere: callers recover the concrete result from `invokeTool` +
`toolResult` instead of `unknown`, and the typed `tool` proxy that [code-composed tools](#composing-tools-in-code)
call knows exactly what `hello` returns. Multi-action tools register a **union of arms** — one
`ToolContract<Result, Params>` per action — so the result narrows by the params passed; see
[TOOLS.md](docs/TOOLS.md#typed-results-toolcontracts) for that pattern.

Add it to your config — or just tell the LLM:

```
Add the local plugin called my-plugin
```

Plugins can provide tools, frontends, LLM adapters, storage backends, knowledge indexes,
hooks, or entirely new concepts (memory systems, LLM routing, background cognition — all
shipped as first-party plugins in this repo).

---

## More about matbot

The documentation, by what you are doing. Every page is in [docs/](docs) unless it says otherwise.

**Using matbot**

| Page | What's in it |
|---|---|
| [GETTING-STARTED](docs/GETTING-STARTED.md) | Installation, the CLI, `matbot.yaml`, worked examples |
| [SECURITY](docs/SECURITY.md) | The threat model: what the permission gates protect, against whom, what remains open, how to deploy |
| [DEFAULT-GATE](docs/DEFAULT-GATE.md) | The default permission policy: who is asked, how answers are stored and scoped |
| [WEB-BUNDLE](docs/WEB-BUNDLE.md) | matbot in one HTML file, with no server: setup, storage, and how the bundle is built |
| [PER-USER-PLUGINS](docs/PER-USER-PLUGINS.md) | Serving several people: a process each, or one process that gates and partitions per user |
| [UPGRADING](docs/UPGRADING.md) | What to run before moving an installation to a new version |

**Extending matbot (writing a plugin)**

| Page | What's in it |
|---|---|
| [DEVELOPING](docs/DEVELOPING.md) | Start here: the plugin contract, loading plugins, augmenting the open registries |
| [TOOLS](docs/TOOLS.md) | Writing a tool: contracts, typed results, gates, prompting the user |
| [PROVIDERS](docs/PROVIDERS.md) | Writing an LLM adapter |
| [STORAGE](docs/STORAGE.md) | Writing a storage backend |
| [FRONTENDS](docs/FRONTENDS.md) | Writing a frontend |
| [SSE-CLIENTS](docs/SSE-CLIENTS.md) | Writing a UI client for the web frontend's streams |
| [HOOKS](docs/HOOKS.md) | The hook channels, and markers |
| [SERVICES](docs/SERVICES.md) | Offering and using services, notifications, the knowledge index |
| [MEDIA](docs/MEDIA.md) | How images, PDFs and audio reach a model |

**Embedding matbot in your own program**

| Page | What's in it |
|---|---|
| [EMBEDDING](docs/EMBEDDING.md) | Standing a machine up from `core` and a host package |
| [host-node](host-node/README.md), [host-web](host-web/README.md) | What each host package offers |
| [duplicate-singletons](docs/duplicate-singletons.md) | Why two copies of `plugin-api` break a machine, and how to find them |
| [examples/](examples) | Small programs using matbot as a dependency |

**Design** — why matbot is the way it is

| Page | What's in it |
|---|---|
| [CLAUDE.md](CLAUDE.md) | The hard rules, for anyone (human or AI) changing the code |
| [docs/design/](docs/design) | The reasoning behind each rule, one page per subsystem |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | A visual tour of the core, the plugin seams and a turn |
| [RELEASING](docs/RELEASING.md) | Versioning and publishing |

**Reference** — generated from the code

| Page | What's in it |
|---|---|
| [Plugins](#plugins) | Every plugin, from its `package.json` |
| [TOOLS-REFERENCE](docs/TOOLS-REFERENCE.md) | Every tool's contract, as its package declares it |
| [API-REFERENCE](docs/API-REFERENCE.md) | Every export of `plugin-api`, `core` and the host packages |
| [CHANGELOG](CHANGELOG.md) | What changed in each release |

**Background** — ideas and history

| Page | What's in it |
|---|---|
| [llm-is-an-alu](docs/llm-is-an-alu.md), [v2](docs/llm-is-an-alu-v2.md) | Essays: the model as an ALU with no state of its own, and the token cost of passing tool results through it |
| [TODO](docs/TODO.md) | Ideas not yet built |
| Earlier changelogs | [0.6](docs/CHANGELOG-v0.6.md), [0.5](docs/CHANGELOG-v0.5.md), [0.4](docs/CHANGELOG-v0.4.md) |

---

## Requirements

- Node 24.12+
- pnpm 10+ (only to run from source; a project install uses npm)
- An LLM API key (Anthropic, OpenAI-compatible, Google Gemini, DeepSeek, Ollama, …)

---

## Licence

Apache 2.0
