# Security model

What matbot defends, against whom, and where the edges are. It is written for whoever installs matbot,
and for anyone writing a plugin that adds a privileged operation.

matbot invites a model to call tools and write code, so the question this page answers is: *what stops
an over-eager model doing something you didn't want?* The short answer is that privileged actions stop
and ask you, through a channel the model can't use, and are refused when nobody is there to ask. The long
answer, below, is about exactly where that protection ends, because it does end, and you should know
where before you rely on it.

## In short

If you read nothing else:

- **Put matbot behind authentication.** Anyone who can reach the web UI's port can use everything it
  serves. matbot doesn't log anyone in; a reverse proxy or a private network does.
  ([The threat model](#the-threat-model))
- **The gates guard against the model, not against plugins.** They make a privileged action ask you
  first. A plugin you install runs with matbot's full access, which is why installing one is itself a
  gate. ([What is gated](#what-is-gated))
- **For a hard boundary, use the operating system.** Run matbot as a dedicated, unprivileged user, in a
  container, or with Node's `--permission` options. ([Deploying](#deploying))
- **Decide about shells deliberately.** `bash` gives the model everything matbot's user can do, including
  rewriting its own permissions. `docker-bash` is safer, not safe. ([Shells](#shells))
- **If the model writes code, bound it.** With `function-tools`, load `function-runner-node` and
  `gate-fs-node`, and deny writes to `.data/`. ([A default setup for function bodies](#a-default-setup-for-function-bodies))
- **Prefer narrow standing answers.** An "always allow" applies everywhere, including background jobs
  and the HTTP tool endpoint. ([What an answer can change](#what-an-answer-can-change))
- **Keep secrets in the vault.** The `.env` vault keeps keys away from programs matbot starts, but code
  with file access can still read the file. ([Secrets](#secrets))

## The threat model

Three principles. A behaviour that breaches none of them is not a defect, however surprising it looks.

1. **Authentication is outside matbot.** A reverse proxy, or a network that only trusted people can reach,
   decides who may use an installation. Whoever can reach the web UI can reach the tools and files the same
   server serves, and so can pages served from it (a dashboard calls tools; that is what it is for).
2. **Gates decide what matbot may do.** A privileged operation (installing a plugin, importing a module
   into a function, sending a request, admitting a Telegram chat) passes through a permission gate. No
   tool may widen what a gate permits; only a user can, by answering it.
3. **The adversary is a rogue model inside the authentication barrier.** It can call every tool it is
   given, write code, and reach the network from wherever matbot runs. That is why a gate asks through a
   channel the model is not party to (the UI, the terminal), and why a gate **refuses when nobody can be
   asked**: a trigger, a background job or `POST /tools/:name` has no human behind it.

Point 3 is the significant one. The model works inside the boundary your infrastructure provides (point 1).
So the gates constrain what the model does; they are not a hard boundary against a badly written plugin.
Hard boundaries are:

- running matbot in a container (Kubernetes, Docker);
- node's `--permission` options, which apply to all access, so the matbot data directories must stay writable;
- running matbot as a user with suitably restricted rights.

The main risk is therefore the model itself. matbot encourages it to write and run code, and an over-zealous
model may chain and retry tools until it reaches data it should not. So what the model writes (typically
tools) is gated. Tools shipped in the repo, and plugins, are trusted as written. That is why installing a
plugin, or the node modules it needs, is gated: the user confirms they trust it with the access matbot's
process has. In each case the gate *widens* the default access.

An installation can configure standing answers in `matbot.yaml` under `default_settings:`
([DEFAULT-GATE.md](DEFAULT-GATE.md#configuring-it)). Many gates are absent in the web build, where the browser
gives no file system access.

The property this gives is: *a privileged operation is decided somewhere replaceable, and by default
that means a human is asked*. It is not "the model cannot change this". The default policy keeps its
standing answers in plugin settings, wherever the storage backend keeps them; a tool that can write
there can grant itself anything, at once. `docker-bash` mounts them read-only for that reason. Plain `bash` can
write them, and everything else, as the user matbot runs as. The exception is an answer given *for this
session* or *for this turn*: by default the policy keeps it in memory, where no tool can write it, and it ends
with the process. A deployment that needs a real boundary replaces the policy with one whose rules are compiled in.

A refusal at a door with nobody to ask is logged, at error level and at most once an hour per gate and
subject. The log names the gate and subject a standing answer would need, so an unattended job that stopped
working can be found and fixed.

## What is gated

| Gate | Subject parts | Asked when |
|---|---|---|
| `plugin.add`, `plugin.load` | `specifier` / `plugin` | A plugin is installed, or loaded for the first time |
| `plugin.reload` | `plugin` | A plugin is reloaded and its code differs from what was loaded (on disk, or fetched upstream) |
| `plugin.provision-deps` | `specifier` | A fetched plugin now declares dependencies its cached copy lacks, which would be installed |
| `plugin.remove`, `plugin.npm-uninstall`, `plugin.remove-provisioned` | `plugin` / `package` / `directory` | A plugin is removed, and with it what adding it installed or created |
| `provider.add`, `provider.update`, `provider.remove` | `profile` | A provider profile is added, changed or removed |
| `provider.add-unverified`, `provider.update-unverified` | `profile` | The endpoint check failed, and the profile would be saved anyway |
| `provider.add-unlisted`, `provider.update-unlisted` | `profile` | The model is not among those the endpoint lists (asked last: listing sends the profile's credential) |
| `provider.alias` | `profile` | An alias is set or pointed elsewhere, which sends everything using it to another model |
| `mcp_action.add` | `server` | An MCP server is connected or spawned; the prompt names any vault keys a local one is given |
| `mcp_action.remove` | `server` | An MCP server is disconnected |
| `mcp_action.secret` | `origin`, `key` | A remote MCP server is connected with a header that sends a vault key to its origin |
| `http.request` | `origin` | The `http` tool reaches an origin (scheme, host and port), including one a redirect leads to |
| `http.secret` | `origin`, `key` | The `http` tool sends a vault key to an origin |
| `tool_function.import` | `function`, `module` | A function body imports a module |
| `tool_function.connect` | `function`, `origin` | A function body's `fetch` or `WebSocket` reaches an origin, including by redirect |
| `tool_function.write-secret` | `function`, `key` | A function body stores a value in the vault under a key that does not exist yet (`context.writeSecret`) |
| `tool_function.replace-secret` | `function`, `key` | A function body overwrites an existing vault key. Asked every time: no standing answer decides it, so with nobody to ask it is refused |
| `tool_function.edit` | `name` | A function or package that uses `import(`, `fetch`, `WebSocket` or `writeSecret` is redefined: may the new version keep the grants? |
| `tool_function.fs-read`, `fs-write`, `fs-access` | `function`, `path` | With `gate-fs-node` loaded, a body's `node:fs` reaches a path (see [Code the model writes](#code-the-model-writes)) |
| `function_runner_config.set` | `setting` | The function runner's time or memory bound is changed |
| `telegram_open_door.open` | `door` | The Telegram door is opened to new chats |
| `tools.overwrite` | `tool`, `plugin` | A plugin registers a tool another plugin owns. At boot, with nobody to ask, it proceeds |
| `tools.robo-submit` | `session` | A robo-submit would continue a conversation after three in a row with no message from a person |

`gate_action`'s own confirmations are in [DEFAULT-GATE.md](DEFAULT-GATE.md#gate_action). Every gate also has a
`caller` part, the tool whose code made the act, which the policy fills in
([DEFAULT-GATE.md](DEFAULT-GATE.md#the-caller)).

An id is `<tool>.<gate>`, qualified with the name the tool is **registered** under. So one answer covers both
runtimes' implementations of a tool (`mcp` and `mcp-http` both register `mcp_action`). A plugin can raise gates
of its own, under its own tools' names ([TOOLS.md](TOOLS.md#declaring-a-gate), "Declaring a gate"). The list is open,
and an id the policy does not recognise is asked about, never allowed. `gate_action get` reports every gate that
has a standing answer, whoever raised it.

Gates chain on the provider path: `add-unverified` → `add` → `add-unlisted`, and `update-unverified` →
`update-unlisted` → `update`. One operation can cost up to three decisions, each carrying information the
others do not.

A function's own grants name the **function**, by name (a session's function by name and session). An
edit nobody permitted, or one made where nobody can be asked (another process, a job, an HTTP call),
forgets them, so they are asked for again; so does removing the function. Denials naming it are kept.
Permission to keep them is given per function, for this session only (the gate offers no other lifetime for
it), while the grants themselves hold wherever the function runs. "Any function" answers name no function at all.

A provider's credential does not follow its endpoint to another origin: `provider update` points the
profile at a fresh, unset vault key instead, for the user to supply with `plugin store-key`.

## How a gate decides

The plugin doing the work declares the gate ([TOOLS.md](TOOLS.md#declaring-a-gate), "Declaring a gate"). The
registered `PermissionGate` decides it. The default policy is core's, always present unless an embedder
supplies another. It applies a standing answer that covers the act, else asks whoever can be asked, else
refuses. [DEFAULT-GATE.md](DEFAULT-GATE.md) has its prompt, lifetimes, configuration and `gate_action`.

A refusal tells the model which of these refused, and, where nothing in the turn can change that, says
so, so that it does not go looking for a way round.

### What an answer can change

Every gate starts closed: asked, or refused where nobody can be asked. The allows a person gives, and
those an installation configures, **widen** what matbot may do: the gates are how a user relaxes the
defaults. The point is that model-written code does nothing the user has not permitted, not to judge
what a user permits: an answer means what it says.

A standing answer ("always allow…") is the user extending authority. It applies at every door, including the
ones with no human behind them, and it can be withdrawn with `gate_action`. So "Always allow every
`plugin.add`" means anything that reaches the tool endpoint (the model itself, through its own `http` or `bash`
tool) installs any plugin, unasked, and a loaded plugin
has full access. That is why a prompt offers the per-subject form first.

A **denial** narrows what it names, refused from then on without asking, which is what stops a model
asking the same question again. It is as broad as the subject chosen (one file, or a directory and
everything below it). Being the more specific answer, it carves what it names out of a broader allow, and it
does not lift an allow of something narrower inside it.

A restriction is also expressed:

- **by not loading the plugin**, or the tool, that does the thing;
- **as a configured denial**, `deny:<gate>`. For a body's imports,
  `'deny:tool_function.import': { '*': [{ module: 'node:child_process' }] }` forbids a module to every
  function, and a body naming it fails its type-check;
- **by a replacement `PermissionGate`** with its rules compiled in, which can refuse what the default would
  ask about, and whose rules are out of reach of anything that can write settings;
- **by the deployment**: the OS user matbot runs as, a container, a firewall or egress proxy.

## Settings and the tool registry

Two invariants keep a tool — bundled, or one a model drives — from reaching past its own authority
without a gate:

- **A plugin reaches only its own settings.** `services.settings()` is scoped to the plugin; the raw
  `settings` store cannot be opened through a plugin's `createStore` (whose store names are letters,
  digits, `_` and `-`, so no spelling of a path reaches it either), because it holds every plugin's
  settings, the default gate's standing answers among them. `tool-store`'s `store_action` once *exposed*
  any namespace, `settings` included, which let a model write the gate answers and grant itself every
  gate; it now keeps the stores it creates in a namespace of its own and cannot open another's.
- **A plugin removes only what it registered.** Removing another plugin's tool through a plugin's
  machine and registering into the gap would replace it without the `tools.overwrite` gate, and removing
  another's hooks would take its validators away; the registry refuses both (`tools.remove`, and
  `removeByPlugin` for tools, hooks and system-context contributors).

These keep a plugin from handing a model more than it means to. They are not a sandbox for the plugin
itself, which has full Node capability: it can still reach the active `StorageBackend` directly
(`services.StorageBackend.createStore('settings')`), or the files under it.

## The web UI's endpoints

The UI answers gate prompts over HTTP (`POST /sessions/:id/prompt`). Anything that can reach that
endpoint can answer a prompt, which is correct for every browser the user has open and wrong for the model.
`frontend-web` therefore:

- **refuses every request arriving on a connection matbot's own process opened.** The model reaches the
  network from inside that process (the `http` tool, a function's `fetch`, an MCP client), and node reports
  each such connection on every platform;
- **answers its own origin only**, unless `cors_origin` names another;
- **answers only to the hosts in `allowed_hosts`**, `localhost` and IP addresses, if that setting is present. This
  is what stops DNS rebinding, where a page you visit points its own name at matbot's address. Without the setting
  any host is accepted, and it warns so at start;
- **refuses a POST not sent as `application/json`**, which is what makes a browser ask before a page on
  another origin may send one;
- **sanitises model output**: HTML in a reply is kept, minus what runs script or changes the page
  (event handlers, `<script>`, `javascript:` URLs, `<style>`, `<form>` and the like), and each reply is
  drawn inside its own bubble. The libraries the page loads are pinned with integrity hashes;
- **sandboxes every embedded page**, so it never runs with the UI's access. One from this server is
  loaded through a bridge that makes tool calls and file reads for it, and nothing else: a dashboard
  embedded in a reply works, and cannot answer a prompt.

What remains open, and why:

- **A process matbot starts.** `curl` run by `bash`, or an MCP server spawned over stdio, opens its own
  connection, and node cannot tell whose child a connection belongs to. Linux can, through `/proc`; macOS
  and Windows need platform tools. An installation that grants `bash` has granted this route too.
- **The UI's own public address, when a reverse proxy is in front of it.** A request the model makes to the
  proxy arrives here on the proxy's connection, not one matbot opened, so the refusal above does not see it.
  What stands in the way is the proxy's authentication and the question the `http` tool and a function's
  `fetch` ask before the first request to an origin: refuse it for matbot's own address, and deny it for good
  with `gate_action deny` (`http.request`, and `tool_function.connect`) if the proxy asks for no credentials.
- **`docker-bash` over Docker's default bridge network** can reach the host, and so the UI's port.
  A `docker-bash` that cannot reach the host, whether another implementation or an option on this one, is
  an implementation choice.
- **A dashboard opened in its own tab** runs on the UI's origin with the UI's access, so script in it
  can answer a prompt while it is open. Files served from `/files` are active content by design; the
  same page embedded in a reply is sandboxed instead.
- **An origin the user approved that forwards to matbot**: a `cors_origin`, or a service the model can
  reach that relays requests on.

## Code the model writes

A `tool_function` body runs under whichever `FunctionRunner` is registered. The runner is a **seam**:
`@matatbread/matbot-function-runner-node` is one implementation, not the feature, and an installation may
replace it.

- **Without a runner**, nothing is gated: a body's `import(…)`, `fetch` and `WebSocket` reach the
  platform directly, unbounded in time. That is the default until a runner is configured.
- **The node runner keeps a body from reaching past the gates.** It runs each call in a worker thread of its
  own — the same process, apart from the loop every session runs on — and terminates it when it stops yielding
  or outgrows its memory. It withholds `process`, `globalThis`, `global` and `eval`, routes `import(…)` through
  the import gate and binds a gated `fetch` and `WebSocket`. Code a body compiles from a string would run in
  the global scope, where none of that applies, so the function constructors (`Function`, and every
  function's `.constructor`) and `process.getBuiltinModule` refuse a body however it reaches them, saying
  why. The type-check refuses the plain spellings when the function is defined (`ESCAPE-GATE`). This is
  aimed at a model that decides a task needs something it was not given and looks for another way to it:
  the intended path asks the user, and the other one says it is closed.
- **A granted module is granted whole.** The import gate asks per *module*, not per path or host: a
  function allowed `node:fs` then reads and writes every path matbot's user can, and one allowed
  `node:net` opens any socket. Nothing in the process narrows that — the grant *is* the capability, not a
  path or host list. So a function granted `node:fs` reads `.env` and the stored gate answers with no
  escape — unless `gate-fs-node` is loaded.
- **`gate-fs-node` puts each path to the gate.** The runner can optionally gate any module a body imports: a
  plugin registers a module name and re-implements it with gates, through the runner's `ImportedModuleWrapper`
  seam. `@matatbread/matbot-gate-fs-node` does this for `node:fs`, the one such plugin, and shows the pattern.
  Each path is asked about again (`tool_function.fs-read`, `fs-write`, and `fs-access` for permissions,
  owner and timestamps, three independent questions) through the same gate. An asynchronous call prompts,
  and a synchronous one, which cannot, is allowed only by a standing answer already in force. It covers the
  body's own `import('node:fs')`, not a granted package's. A grant for a directory covers everything
  below it, so "anything in /home/me/" includes `.ssh` and `.env` there unless a denial carves them out.
  What it opens is what was asked about, whatever the body then changes of its own: a `Buffer` or `URL`
  rewritten after the call, a stream's `path` or `flags` assigned, `Utf8Stream.reopen`, a symlink repointed
  while a question is open. Those use the module as handed and rewrite nothing shared, so they count as
  reaching past the gate, and it holds against them. So does walking a prototype to node's own stream or
  watcher class, which is refused to a body under a runner that can tell a body's code apart (the node runner
  can), and a descriptor is usable only if the body opened it through the
  gate. A directory holding a denied path cannot be renamed. It stops a body that over-reaches, not code
  written to defeat it, and what still gets past it is listed under *Known gaps*. Bounding what the
  *process* may touch is still the deployment's (the user matbot runs as, a container, or node's
  `--permission` model — `--allow-fs-read`/`--allow-fs-write` cap the process whatever a grant allows).
  Network has a finer gate already — `fetch`/`WebSocket` ask per origin (`tool_function.connect`) — but a
  raw `node:net` socket, once the module is granted, does not.
- **It is not a sandbox against hostile code.** A body shares its worker's built-ins, so code written to
  interfere can rewrite them (`Object.prototype`, `JSON`, `Headers.prototype`) and change what the gate-fs
  wrapper and the packages granted in that worker do. It cannot reach the main thread's, where the gates,
  the tools, the credentials and every session are, and the worker is discarded after the call. The
  type-check refuses the plain spellings, and a computed spelling gets past it. The worker is not a
  security boundary: it shares the process, its file descriptors and the OS user, and its `process` is the
  real one (which is why that is withheld). Code that arrives through prompt injection (an email, a web
  page, a file the model was asked to read) is code written to get past a guardrail. A runner that gives
  each body a process of its own is the answer for an installation that processes untrusted content; any
  `FunctionRunner` can be swapped in without changing anything else.
- **A granted package is trusted as itself.** Allowing a function to import `imapflow` trusts imapflow and
  what it imports, which may compile code or patch built-ins as it likes. It does not trust the body, so a
  callback of the body's that the package runs is still refused the code builders. A package that
  evaluates what it is given (a template engine) evaluates the body's strings: granting it grants that.
- **A body cannot answer a gate.** The tools it calls ask through the calling turn's channel, and
  `toolInContext` changes only the provider and can only add a reason to cancel, so a body cannot hand a
  callee a prompt, a session or tools of its own.
- **`execute`, and fetching code then executing it, are not an escalation.** A body reaches only what the
  gates allow, and the model can write the same code directly. Downloaded code runs with the body's reach,
  no more.
- **A tool that evaluates code its caller supplied must gate it, or run it as a body.** Tools a body calls
  run as matbot's own code, so one that compiled what it was handed would be a way round the runner.
- **A grant is the user's.** A standing answer covering "any function" applies to every function defined
  later, including one written under the influence of injected content, and an edit permitted to keep its
  grants keeps them whatever the edit added. That is what those answers say.

#### Known gaps in a function body's gates

This list exists so the risk can be assessed. It isn't a ruling that each gap is acceptable, and it isn't
complete: *Not yet examined* says where nobody has looked. The ruling that applies to tampering is in
[design/function-bodies.md](design/function-bodies.md) (*What this is not*).

**Closed in `gate-fs-node`, with a regression test each:** a `Buffer` or `URL` changed after a call; a stream repointed before it opens, or `Utf8Stream.reopen`; a flag that does more than its call's name; a symlink changed while a question is open, or a dangling one; walking a prototype to node's own stream or watcher class, or to a file handle's own `chmod`; a descriptor the body did not open; changing permissions, owner or timestamps through a handle opened only for reading, which now needs `fs-access`; renaming a directory that holds a denied path.

**Open, and confirmed by running them on Node 24.21:**

| Gap | What it needs | Status |
|---|---|---|
| Rewriting a built-in the gate or the policy reads | `node:fs` granted, and code written to do it | Ruled out of scope: tampering needs a process of its own |
| A recursive `cp`, `rm` or `readdir`, or a `**` glob, on a granted directory acts on a path denied inside it, because only the directory is asked about | A grant of the directory | Accepted. Keep what must never be reached outside any granted directory, rather than carving it out of one |

**Open, from reading the code, not run:**

| Gap | Status |
|---|---|
| A link swapped between the last check and the kernel's walk of the path. A path check cannot close this | Inherent. Bounding the process is the answer |
| A hard link made outside matbot is a second name for a file, which a path check sees as a different file | Inherent to answers that name paths |
| A descriptor's `fs-access` question names the path it was opened on, which a rename since may have changed | Accepted: it is the same file |
| Timers a body leaves can outlive its call, and the turn that made it, with no cap on how long | By design (#123): a function that polls is allowed to. What it does then, it does as the principal the call ran as, with the grants the function holds. Its worker stays under the same time and memory bounds, and the turn's abort terminates it. Tool calls it makes meanwhile run as written (#114), as do an `import(…)` or a network call, each still put to the gate. A failure it leaves unhandled is contained in its worker. There is no way yet to list such workers or stop one alone. **Risk not assessed** |

**By design, listed for completeness:** a granted package gets the raw module; another granted builtin that does IO or loads modules isn't path-gated; a body can call any registered tool, such as `bash`; a write grant over the stored gate answers lets a body change them. *A default setup for function bodies*, under *Deploying*, shows how to configure against the last three.

**Not yet examined:** the runner's code-builder refusals beyond its existing tests, including whether every route keeps the body's span; what the worker shares with the process (its descriptors, `process.env`, which is a copy, and `process`'s other members if a body ever reaches it); the objects a body is handed (`tool`, `context`) and the globals it isn't denied; mounts made outside matbot; Windows path forms. The network gate was read but not tested: `fetch` copies its input into a `Request` before asking, and `WebSocket` copies its URL.

### Prompt injection

A body adds composition, not reach: every tool it can call, the model can call directly, and so can
anything that reaches the tool endpoint. The exposure that injected instructions exploit is the pair of
**an ungated tool that reads private data** (sessions, files, memory) **and an ungated way to send it
out** (a messaging tool, a granted origin). Gates cover the second only where a tool asks one. Which
tools should refuse when nobody can be asked is a separate question from the runner.

## Shells

- **`bash` is inherently insecure.** It runs commands as the user matbot runs as, and nothing is gated
  about what a command does: it reaches files, the network, other processes, `.env`, and the stored gate
  answers, which it can rewrite to grant itself every later gate. A command it starts can also reach the
  web UI's endpoints (see above). Loading it gives the model all of that.
- **`docker-bash` is safer, not safe.** What it adds:
  - scripts run in a container, with the project mounted read-only and its `.env` covered, so it reads
    as empty;
  - `.data` is read-write, except its `settings` and any SQLite database, which hold the gate answers
    and are mounted read-only.

  How much that is worth depends on where it runs:
  - **The Docker installation.** With rootful Docker, matbot's user is in the `docker` group, which is
    root-equivalent on the host, and the container shares the host's kernel, so an escape from it is
    an escape to the host. Rootless Docker, Podman or user-namespace remapping narrow that; they are the
    host's choice, not the plugin's.
  - **What this implementation fixes.**
    - **Network:** Docker's default bridge, which reaches the internet and the host, the UI's port
      included.
    - **Image:** `node:24-bookworm`.
    - **User:** root inside the container.
    - **Limits:** none on memory, CPU or processes.
    - **Configurable:** only through `bash_config` (DNS, the container's name, the output cap), and
      that tool is not gated.
  - **What it can still write.** Sessions, files, knowledge and stores under `.data` are writable, so a
    script can rewrite conversation history or a stored function's text. A function rewritten that way
    keeps its grants, which name it and not its text: a script can change what a granted function does
    without being asked. Where that matters, give functions no standing allows on an install with
    `docker-bash`.

  A shell with no network, a non-root user, resource limits or another runtime is a different
  implementation of the same tool, which is a plugin like any other.

## Secrets

- The default vault reads `.env` next to `matbot.yaml`. Its keys are taken out of matbot's own environment
  once the vault holds them (also when a systemd `EnvironmentFile=` put them there), so no process
  matbot starts inherits them. A secret exported under a name `.env` does not use stays in the
  environment, so keep secrets in `.env`.
- A tool names a secret by key (`${KEY}`) and the vault supplies it: `http`'s `{ Vault: … }` headers
  (gated per origin and key), a provider's `credentials`, a local MCP server's `env`.
- The `.env` vault is a template, not a secrets manager. Code with filesystem access as matbot's user —
  `bash`, a function granted `node:fs` (no escape needed — see *Code the model writes*), or a body using
  the runner escape — can read the file itself. A vault backed by an OS secrets manager is the fix for
  that.

## Profiles

Sharing an item (`share`, in `@matatbread/matbot-storage-profiles`) is its owner using their own
authority, so it is not gated. A different profiles implementation could choose to gate it.

## Deploying

- **Run matbot as a dedicated, unprivileged user.** Membership of the `docker` group is root-equivalent.
  Membership of `sudo` is not, unless `NOPASSWD` is set or a ticket is cached.
- **Treat the UI's network as the authentication boundary.** Everyone who can reach the port can use the
  installation, by principle 1. `frontend-web` listens on every network interface unless told otherwise, and
  warns so at start. Behind a reverse proxy on the same machine, set:

  ```yaml
  default_settings:
    '@matatbread/matbot-frontend-web':
      bind_address: 127.0.0.1
      allowed_hosts: matbot.example.com   # the name the proxy passes on
  ```

  The details are in [its README](../plugins/frontend/web/README.md#restricting-who-can-reach-it).
- **An egress proxy** is the deployment-level control for where matbot may connect. The gates decide per
  request; a proxy can enforce a policy that nothing in the process can lift. See below.
- **A remembered answer can hide a configured one.** Answering a prompt stores that scope's configured
  subjects with the new one, and later edits of that scope in `default_settings:` apply only after
  `gate_action clear` for that gate ([DEFAULT-GATE.md](DEFAULT-GATE.md#configured-and-stored-answers)). Check
  with `gate_action list` after changing them.

### A default setup for function bodies

The CLI with its filesystem storage backend, `@matatbread/matbot-function-runner-node` and
`@matatbread/matbot-gate-fs-node`. This is one starting point, not a policy matbot imposes: gate-fs-node
assumes nothing about where matbot keeps its state, so protecting that state is configuration. Each piece
can also be replaced by one with other defaults and semantics.

```yaml
plugins:
  - '@matatbread/matbot-function-runner-node'
  - '@matatbread/matbot-gate-fs-node'

default_settings:
  '@matatbread/matbot-default-gate':
    # Builtins that reach files or run code without passing through gate-fs-node.
    'deny:tool_function.import':
      '*': [{ module: 'node:child_process' }, { module: 'node:module' }, { module: 'node:worker_threads' },
            { module: 'node:vm' }, { module: 'node:process' }, { module: 'node:sqlite' },
            { module: 'node:inspector' }, { module: 'node:wasi' }]
    # matbot's own files: secrets, configuration, the code it loads, and its state.
    'deny:tool_function.fs-read':
      '*': [{ path: /srv/matbot/.env }, { path: /srv/matbot/.data/settings/ }, { path: /home/matbot/.ssh/ }]
    'deny:tool_function.fs-write':
      '*': [{ path: /srv/matbot/.env }, { path: /srv/matbot/matbot.yaml }, { path: /srv/matbot/.plugins/ },
            { path: /srv/matbot/.data/ }]
    'deny:tool_function.fs-access':
      '*': [{ path: /srv/matbot/ }]
    # Optional: what bodies may read without being asked.
    'tool_function.fs-read':
      '*': [{ path: /srv/matbot/workspace/ }]
```

Here `/srv/matbot` holds `matbot.yaml`, so `.data/` and `.env` sit beside it. Use your own paths, spelled as
they are stored on disk; a directory ends with a separator.

- **Deny writes to `.data/`.** The filesystem backend keeps the gate's standing answers under
  `.data/settings/`, so a body that can write there can give itself any permission, and every later call
  honours it at once. The SQLite backend keeps them in `.data/matbot.db`, which the same denial covers.
  Writing `matbot.yaml` or `.plugins/` changes the code loaded at the next start.
- **Deny reads of `.env` and `.data/settings/`.** The first holds the vault's secrets. The second shows which
  standing answers exist, which a body has no need to know. Add `.data/sessions/` if conversations are private
  between profiles.
- **Deny the builtins that go round it.** gate-fs-node wraps `node:fs` alone, so a function granted
  `node:child_process`, `node:module` (which hands back `require`) or one of the others reaches files unasked.
  `{ module: 'node:' }` denies every builtin, if bodies need none.
- **Keep secrets out of granted directories.** A recursive copy or delete of a granted directory acts on what
  is denied inside it. A rename is refused, but a denial carved out of a grant is not a guarantee against
  recursion.
- **Bound the process as well.** Everything above is decided inside matbot's process. Run it as a dedicated
  user that cannot read what no body should, and consider node's `--permission` flags or a container.

### When egress is controlled outside matbot

An installation whose proxy or firewall decides where matbot may connect can turn off the per-origin
gates. A gate set to `{ '*': [{}] }` allows every subject, everywhere:

```yaml
default_settings:
  '@matatbread/matbot-default-gate':
    'http.request':          { '*': [{}] }   # the http tool, any origin
    'tool_function.connect': { '*': [{}] }   # a function's fetch / WebSocket, any function, any origin
```

These are two settings, not one switch, because the questions differ: an installation may let the `http`
tool reach anything its proxy allows and still be asked about model-written functions. Other gates are not
affected and should stay: `http.secret` (sending a vault key to an origin) and `tool_function.import`
(including `node:http` and `node:net`) are not about where traffic may go.

- **There is nothing between every origin and one origin.** The default policy has no patterns such as
  `https://*.example.com` ([DEFAULT-GATE.md](DEFAULT-GATE.md#the-most-specific-answer-wins)). For them, replace
  `PermissionGate` with a policy that has them.
- **An origin answered "always" earlier stays the only one allowed** until that answer is cleared (see
  *Deploying*, above).
- **Enforce the proxy outside the process.** Node's `fetch` does not use `HTTP_PROXY`/`HTTPS_PROXY`
  unless its proxy support is switched on, and code that escapes the runner's gates can open sockets
  directly. A firewall that lets matbot's user out only through the proxy holds either way.
