# matbot — Design Principles

Authoritative guide for anyone (human or LLM) working on this codebase.

---

## What matbot is

A TypeScript AI harness — a thin, composable runtime connecting language models to tools and frontends. Infrastructure, not a product.

---

## Hard constraints

**No provider SDKs.** All LLM communication uses `fetch` with SSE parsed via `parseSSE` from `@matatbread/matbot-plugin-api/providers-base`. Never import `@anthropic-ai/sdk`, `openai`, or equivalents.

**No Node primitives in shared packages.** Shared packages — `plugin-api/`, `core/`, and `plugins/*` (except those suffixed `-node`) — must run in Node and browser. Use `fetch`, `crypto.randomUUID()`, `AbortController`, `ReadableStream`, `TextDecoder`, `SubtleCrypto`. Never use `require`, `Buffer`, `EventEmitter`, `fs`, `path`, `child_process`, `os`, or `process.env`.

Secrets and configuration go through the `Vault` (`${NAME}` placeholders) or plugin `Settings` — both have swappable backends. Reaching for `process.env` directly is non-portable.

**AsyncIterators, not callbacks.** Streaming flows through `AsyncIterable<T>`. Never `EventEmitter` or raw callbacks for inter-layer communication.

**Strict TypeScript.** `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`. Optional fields require conditional spreads; array/map indexing returns `T | undefined`; prefer `throw` over `process.exit(1)`; use `switch` exhaustiveness on discriminated unions.

---

## Architecture

### Monorepo layout
```
plugin-api/        — @matatbread/matbot-plugin-api: MatbotPlugin, MatbotServices/MatbotRuntime/
                     MatbotMachine, shared types, the stateless helpers plugins call (principal carrier,
                     notifier, errors, sessions, the query grammar). The singleton contract; every plugin
                     peer-depends on it. Its own package (never folded into core). Subpaths for one kind
                     of plugin:
                       ./providers-base — SSE parser, HTTP helpers (write a provider)
                       ./storage-base   — filter/sort engine, cursors (write a storage backend);
                                          MemoryStorageBackend (persists nothing)
core/              — @matatbread/matbot-core: agentic loop, hook dispatch, plugin loader, security
                     (VaultImpl, Principal origin), knowledge
                     (LookupKnowledgeIndex), boot assembly (`assembleMachine` — see "Boot
                     assembly" in docs/design/architecture.md), the machine's own state (`machine/`: swap proxies, mount table,
                     usage carrier, quiescent edge), the default PermissionGate policy + `gate_action`
                     (`default-gate/` — see "Permission gates"). Its root exports what a host stands a
                     machine up with; tests reach the rest by a deep path
host-node/         — @matatbread/matbot-host-node: what a Node HOST needs that core cannot hold, being
                     Node-only — `installCarriers` (AsyncLocalStorage), `createHost` (the `HostMembers`:
                     plugin loading from disk, with an `acquire` seam), plugin fetching (./fetch:
                     createAcquirer), the module hooks (./register: TS source, fetched plugins, reload
                     freshness). No vault: secrets are the app's. Not a
                     plugin, and assumes no config file, directory layout or way of acquiring plugins:
                     each piece takes the path it works on
host-web/          — @matatbread/matbot-host-web: the browser's counterpart of host-node, same names —
                     `installCarriers`, `createHost` (plugins the page has, by URL, or by npm name from a
                     CDN, stripped in the page and stamped with the tool contracts their source declares),
                     and dist/matbot-host-web.js (core + plugin-api + host-web for a page to <script>;
                     ./build makes it)
plugins/            — one directory per package, flat but for the frontend/providers/storage groups
    rumsfeld/      — contextual_search + find_fact: look up the knowledge index for an unknown term
    persist-ki-bge/— persistent KnowledgeIndex + BGE reranker
    triggers/      — data-driven hooks (condition → tool invocation)
    skills/        — skill CRUD + catalogue (cross-runtime)
    skills_compiler/— compiles a procedural skill into a TS tool plugin
    function-tools/— tool_function: TS lambdas/named tools composing registered tools
    function-runner-node/— the node FunctionRunner: runs each call in a worker thread it bounds in time and
                     memory, withholds host globals, routes its imports onto the gate;
                     function_runner_config reads and changes its bounds.
                     OPTIONAL and not in a default install — without it a body runs unbounded,
                     unshadowed and ungated
    gate-fs-node/  — puts each path a tool_function body's node:fs names to the gate (fs-read / fs-write /
                     fs-access),
                     through function-runner-node's ImportedModuleWrapper seam
    tool-types/    — ToolTypeIndex: derives the tool dts + hosts the codegen checker (node)
    tool-types-browser/— the browser's ToolTypeIndex, from the contracts the host stamped on each plugin
    caching-tool-types/— tool-types + its build persisted in settings across restarts (node)
    tool-router/   — ToolPresenter: bounded per-turn tool window + tool_search
    tool-store/    — store_action: named persistent stores with generated CRUD tools
    panel-example/ — example: a control-ui panel over another plugin's tool (sessions')
    edit-session/  — session_edit tool (cut/fork/split/compact)
    sessions/      — session_action: list/query/get/rename/hide/unhide/append/detach; read state (`Session.readAt`, added by
                     augmentation, so core carries none of it) and each session's `state` for a list
    session-data/  — session_data: intermediate results kept in a session as markers, read back by id
    media-query/   — media_action query: session media (what people attached) from the FileStore's side,
                     by session, type and date, across every session; reports no URL (that is a frontend's)
    parallel-map-reduce/— parallel_map_reduce: one single_turn per item, each answer appended to the session,
                     then the combining asked there as a queued robo-submit
    cognition/     — inner voice, remembered facts, dream_time consolidation
    provenance/    — determine_provenance: trace a claim to its evidence
    json-validation/— validate hook checking inputs against inputSchema (cross-runtime)
    ts-validation/ — validate hook checking inputs against the ToolContract params type (node, via tool-types)
    hook-logger/   — diagnostic: logs every hook channel
    detach-hook/   — detach_config: detaches a turn at N tool calls or N seconds (SessionRunner.detach)
    browser/       — IndexedDB store + OPFS files: the browser storage backend (browser)
    web-principal-user/— WebPrincipalResolver bound to the host OS user
    background-jobs/— `background_job`/`background_job_action`: jobs that report by appending to a conversation,
                   run in-process on an ephemeral run (cross-runtime)
    background-jobs-node/— the same, each job in its own process (node)
    bash/, docker-bash/, http/, workspace/, ask-user/, whoami/
                   — the standalone tool plugins (no `tools/` grouping directory)
    mcp-http/      — HTTP/SSE MCP servers (cross-runtime); mcp/ adds stdio (node)
    frontend/
      web/         — HTTP+SSE server (node) + in-process (browser)
      telegram/    — Telegram bot frontend
      control-ui/  — FrontendControlUI: a registry of JSON panel descriptions (list a tool's results, act on a
                     row) that every frontend renders its own way; control_ui list/show/hide/check/view/run (its README).
                     Describes the core panels; a plugin describes its own (triggers, workspace, media-query, function-tools, tool-store, storage-profiles)
      control-ui-types/— the grammar, service and tool types alone, not a plugin (no `matbot-plugin-*` keyword): what a
                     plugin describing its panel depends on, by `import type`, so nothing of it loads
    providers/
      anthropic/   — Anthropic Messages API adapter
      openai-compat/— OpenAI-compatible adapter (+ opt-in `gemini` mode)
      google/      — Google Gemini adapter (native generateContent; OpenAI-compat fallback by endpoint path)
      webllm/      — open-weight models on the GPU in the page via WebLLM, from a CDN (browser; prototype)
      customer-services/, chatjimmy/ — keyless demo/comparison endpoints
    storage/
      filesystem/    — FilesystemStore (Node, CAS-safe); CLI boot default
      sqlite/        — SQLite StorageBackend (WAL); compiles StoreQuery to SQL (the pushdown example)
      google-drive/  — Drive-backed StorageBackend (browser)
      profiles/      — per-principal partitioning over filesystem (node); profile_action, share
apps/
  cli/             — interactive REPL + single-turn; matbot.yaml (its schema and parser — core takes a
                     config, it does not read one); .env (EnvFileVault); the storage core's `plugin`/`provider`
                     tools run over — matbot.yaml, plugins installed through host-node/fetch (src/plugins)
  web-bundle/      — browser-only matbot.html, on host-web: its baked config, localStorage vault and
                     setup wizard
examples/          — private, never published: programs using matbot as a dependency (minimal-matbot:
                     core + host-node, stdin → chatjimmy → stdout; web-embed: a page's own app with matbot
                     in a help popup, on host-web's page script). They import published package names only
```

**Dependency direction:** `apps` → `plugins/*-node` → `plugins/*` → `plugin-api`, `core` → `plugin-api`, and `apps` → `host-node`/`host-web` → `core`. Nothing in `plugin-api/`, `core/`, `host-node/` or `plugins/` may depend on `apps/`, and no plugin depends on `core` or a `host-*` package: they are for whoever stands a machine up. A storage backend lives in its plugin (`storage-filesystem`, `plugins/browser`, `storage-sqlite`), which a host imports to boot on. `apps/cli/test/core-alone.test.ts` and `embedder.test.ts` are a machine from core and plugin-api alone and from those + host-node + a storage plugin, each refusing to import anything else.

### Package naming
- `@matatbread/matbot-foo` — single implementation
- `@matatbread/matbot-foo-types` — interface-only (augments `MatbotServices`)
- `@matatbread/matbot-foo-node` / `-browser` — platform-specific

**Keywords are the plugin marker.** A package is a plugin if and only if its `package.json` `keywords`
include `matbot-plugin-node`, `matbot-plugin-browser` or both, for the runtimes it supports; a registry's search
finds it by the same words. verdaccio searches descriptions and not keywords, so each plugin's `description` here
ends with them too (`searchText`; `withoutSearchText` takes it off for display), within the 255 characters npmjs's
search keeps. `runtimesOf` (plugin-api) is the one reader of the keywords. The loader refuses an undeclared package before importing
it, and discovery passes over one unimported, so a library that lives beside the plugins
(a shared helper of your own) omits them and is never mistaken for one —
nothing has to run its top-level code to find out. core, plugin-api and the apps do not have it either.
Every plugin here also declares `matbotDisposition` (`standard`, `optional` or `example`), which the loader
ignores: the placement check holds dependencies to it, and the README's plugin table is generated from it.

---

## Package placement

Where every piece of code belongs. The reasoning is in [architecture](docs/design/architecture.md);
`pnpm check:placement` checks the rules, and a rule the code breaks fails it.

**What each package holds**
- **`core` implements the machine**: the runtime, registries, hook dispatch, boot assembly
  (`assembleMachine`) and the default policies. Platform-neutral only: no Node or browser API. No plugin
  imports it.
- **`plugin-api` describes the machine to plugins, and carries the stateless helpers they call.** It is
  the only matbot package a plugin needs (as a peer dependency), and it never imports `core`. One root
  entry plus subpaths for one kind of plugin (`./providers-base`, `./storage-base`).
- **A host-support package (`host-node`, `host-web`) holds platform-specific code that any embedder on
  that platform may want, and nothing else**: carriers, module hooks or in-page stripping, plugin loading
  and fetching. Both offer the same shape (`createHost`, `installCarriers`). Everything in it is optional.
  It is not an app, not `core` and not a plugin, and no plugin imports it.
- **An app owns its environmental choices**: where configuration, secrets and the plugin list come from
  (`.env` and `matbot.yaml`; `localStorage`; a remote service), with the setup, UI and tools tied to them.
  An embedder is an app in this sense. App code another embedder on the same platform would need, and that
  is not an environmental choice, belongs in that platform's host-support package.
- **Plugins share code as ordinary dependencies**: code used by one family lives in the plugin that owns
  it, and the others import it (as `mcp` imports `mcp-http`); otherwise it is an ordinary npm package.
- **A `-types` package** exists only when a consumer needs the types without the code
  (`control-ui-types`).

**Placing a piece of code**: ask in order, and stop at the first yes.
1. Does it hold machine state or assemble a machine, **and** is it platform-neutral? → `core`.
2. Is it an environmental choice (where configuration, secrets or the plugin list come from)? → the app.
3. Is it platform-specific, and wanted by any embedder on that platform? → that platform's host-support
   package.
4. Is it used by one family of plugins that has an owner? → the owning plugin.
5. Is it stateless and of general use to plugins? → `plugin-api`.
6. Otherwise → the plugin that uses it.

Being platform-neutral alone does not put code in `core`.

**Invariants**
- One import path per name: no package re-exports another package's API.
- A package root exports what its audience uses; a name used only inside its package and by its tests is
  not exported from the root, and tests reach it by a deep path.
- Runtime state goes through the machine (`services`), never a module import; state that must survive two
  copies of a package is anchored on `globalThis`.

---

## Rules most tasks need

Each rule's reasoning is in the design doc named after it (see *Design docs* below). Read that doc before
changing the subsystem a rule governs.

**Package placement**: see the *Package placement* section above, before adding or moving any code.

**Plugins and services** ([services](docs/design/services.md))
- A plugin's `setup()` is handed `MatbotMachine` = `MatbotServices & MatbotRuntime`. Offer an optional
  service with `services.register('<InterfaceName>', impl)`; consume it as a member,
  `services.<InterfaceName>?.…`. The key is the interface's name exactly. Two implementations of one
  interface get a type alias, never an invented role name.
- Use an optional service only where its absence is acceptable, and degrade (`if (!services.x) return;`);
  never fall back to loading it. A plugin that specialises another imports it with a hard `package.json`
  dependency. Offer loosely; depend tightly.
- The open registries (`MatbotServices`, `ToolContracts`, `Notifications`, `MarkerData`, `ProviderMeta`,
  `SessionTypes`, `PermissionGates`) are extended by `declare module` augmentation, and the key is the type's identity.
  Always `default` a `switch` over them: exhaustiveness is unsound there.
- A plugin has one run between `setup()` and `teardown()`, and may be set up again on the same module
  instance: `teardown()` resets what the next `setup()` would depend on (`pnpm check:plugin-state`). Another
  plugin's package is a library: importing it does not run it
  ([contract](docs/DEVELOPING.md#the-lifecycle-contract)).
- No plugin imports `core`, `host-node` or `host-web`; those are for embedders. What a plugin needs of the
  machine is on what `setup()` is handed.
- All shared state goes through `services`, never a shared module import (plugin hot-reload,
  [architecture](docs/design/architecture.md)).

**Storage and sessions** ([storage](docs/design/storage.md), [services](docs/design/services.md))
- Every `Store` write that can race is a compare-and-swap (`store.cas(id, expectedVersion, next)`).
- Write a session from outside its turns only through `SessionRunner.write`: a turn writes its in-memory
  copy back whole, which undoes any other write.

**Identity** ([principal](docs/design/principal.md))
- The principal is ambient: `runAs(principal, fn)` and `currentPrincipal()`. Never thread it through
  signatures.

**Hooks** ([hooks and triggers](docs/design/hooks-and-triggers.md))
- A throwing handler is caught, logged and skipped. An intentional stop is a return value
  (`abort` / `rejectTool`), never a throw.

**Tools** ([tools](docs/design/tools.md))
- Prefer one tool with an `action` discriminator for related operations; `inputSchema` stays loose
  (`required: ['action']`) and the executor enforces.
- A tool's contract lives in one place: its `ToolContracts` augmentation, one `ToolContract<Result, Params>`
  arm per action (a single-action tool still uses an arm). A tool whose name or shape is built at run time
  declares a `toolContract` string instead. There are no `paramsType`/`resultType` fields.
- Cross-references between tools point only down the dependency graph, never to optional dependents.

**Permission gates** ([permission gates](docs/design/permission-gates.md))
- A privileged operation asks `ctx.gate({ gate, subject, label, fallback })`, naming the gate by its full
  id `<tool>.<gate>`, declared with its parts in a `PermissionGates` augmentation; the subject is those
  named parts, never a string. The host checks that `<tool>` is the asking tool or one its plugin
  registered. The decision is an object: test `.allowed` (`if (!await ctx.gate(…))` is always false), and
  report a refusal with `refusalMessage(decision)`.
- A gate's owner migrates its own stored answers when their shape changes (`migrateGateSubjects`, recorded
  in its settings), and forgets what it granted when the subject changes underneath it (`forget`).
- `caller` is reserved in every gate: the policy fills it from the call stack the host passes down
  (`ToolContext.callStack` → `PermissionContext.callers`). A call site never states it, and a tool forwarding
  its context to `invokeTool` forwards the stack.
- An unknown gate id must ask, never allow.

**Notifications** ([notifications](docs/design/notifications.md))
- Publish through `services.Notifier`. A `kind` is `<package-name>#<InterfaceName>`, keyed in
  `Notifications`. Carry identity, never value: a consumer re-reads. Emit where the change happens.

**Failures** ([accounting and failures](docs/design/accounting-and-failures.md))
- matbot reports; it does not retry. Only the layer that raised a failure classifies it (`FailureClass`:
  `unavailable` / `denied` / `invalid`, via `withFailure`).
- Detached work (anything nothing awaits) must not reject.

**Messages and media** ([turns and sessions](docs/design/turns.md), [media](docs/design/media.md))
- Markers are persisted, elided from provider submission, and preserved by compaction.
- What persists of media is always a reference (`file-ref`). Tool media (`model-content`) is never persisted.
- Anthropic thinking blocks are stored verbatim with their signatures; never strip them from a session. The
  adapter does not send earlier ones back (the neutral format cannot prove a signature valid for the next request).

**Providers** ([providers](docs/design/providers.md))
- A profile's `module` is the adapter's package name. Secrets are `${NAME}`, resolved by the `Vault`, and
  never in source. Prefer duplicating provider config blocks over references between them.
- An alias is one hop to a profile and is resolved only where a provider is called.

---

## Design docs

The reasoning behind the rules, moved here from this file unchanged. A reference elsewhere to a section of
`CLAUDE.md` by name (*Permission gates*, *mount table*, …) is now found in the file listed for it.

| File | Sections | Read before touching |
|---|---|---|
| [architecture](docs/design/architecture.md) | Package placement · Acquisition vs. management · What a host uses · Boot assembly · Plugin hot-reload | where code goes, plugin loading, `assembleMachine`, what core's root exports |
| [providers](docs/design/providers.md) | Provider model · Thinking blocks (Anthropic) | an adapter, aliases, `ProviderMeta` |
| [configuration](docs/design/configuration.md) | Default plugin settings · Data layout | settings, `default_settings:`, `.data/`, `.plugins/` |
| [services](docs/design/services.md) | Open-registry augmentation · Service registry (context switch and the deferred `StorageBackend` swap, session writes, the mount table, discovery vs. direct dependency) · Knowledge subsystem | the registry, swap-members, the quiescent edge, `SessionRunner.write`, `services.mounted` |
| [storage](docs/design/storage.md) | Storage | a backend, `mediumGuard`, profiles |
| [principal](docs/design/principal.md) | Security principal | `runAs`, carriers, boot principal |
| [hooks and triggers](docs/design/hooks-and-triggers.md) | Hooks (turn-scoped tools, authorship vs. role) · Triggers | a hook channel, triggers, the classifier |
| [tools](docs/design/tools.md) | Tool design (tool-call validation) | a tool's contract, `ToolTypeIndex`, `validate` hooks |
| [permission gates](docs/design/permission-gates.md) | Permission gates | `ctx.gate`, the default policy, `gate_action` |
| [function bodies](docs/design/function-bodies.md) | Module access from a `tool_function` (secrets a body obtains) | `function-tools`, `function-runner-node`, `gate-fs-node` |
| [notifications](docs/design/notifications.md) | Notifications | the `Notifier`, `ItemChange`, a new `kind` |
| [turns and sessions](docs/design/turns.md) | Sub-turns · Parallel map-reduce · Session appends (robo-submit) · Detach (result detail, `stop`) · Session data · Markers | `single_turn`, the appender, `detach`, `session_data`, markers |
| [accounting and failures](docs/design/accounting-and-failures.md) | Accounting · Reporting failures | usage entries, `FailureClass`, the pump |
| [media](docs/design/media.md) | Media | attachments, the `session-media` namespace, `model-content` |

---

## Code style

- No provider SDKs
- No comments explaining *what*; only non-obvious *why*
- No trailing summaries, no docblocks
- No premature abstractions — three similar functions beat one leaky abstraction. This is about avoiding speculative/leaky interfaces, not a license to duplicate: a small, stable, already-shared utility (e.g. an `AsyncIterable` broadcaster) belongs in `plugin-api` once a second package needs it, not copy-pasted
- No error handling for impossible cases; trust discriminated unions
- Validate only at system boundaries
- `types: ["node"]` explicit in any tsconfig using Node APIs

---

## Changelog

`CHANGELOG.md` records **functional** changes only. Omit stylistic, refactoring, docs-only merges.
It holds the current minor series; the previous ones are in `docs/CHANGELOG-v0.<minor>.md`, linked from its
foot.

**Sections:** one `## <version>` per release, newest first; work not yet versioned goes under
`## Unreleased` until the release it lands in is cut, then folds into that version's section. Within
each, four categories in order:
1. **Breaking changes** — core contract changes
2. **API gaps filled** — new core API surface
3. **Bug fixes** — core fixes
4. **Optional** — new/updated plugins/frontends/apps, grouped by plugin