# Getting started with matbot

This page takes you from nothing to a working matbot, one step at a time: install it, choose a model,
have a conversation, add some capabilities, keep your conversations, and let the model write code
safely. After the walkthrough there is a reference for the config file and the command line, and three
complete example setups.

For the big picture, see the [README](../README.md). For why matbot works the way it does, see
[The ideas behind matbot](IDEAS.md). To write plugins, see [DEVELOPING.md](DEVELOPING.md).

---

## What you need

- **Node 24.12 or later.** matbot ships as TypeScript source and relies on Node's built-in type
  stripping, so there is no build step.
- **An LLM to talk to**: an API key for Anthropic, an OpenAI-compatible service, DeepSeek, Google
  Gemini, a local Ollama, and so on. If you don't have one yet, the free `customer-services` provider
  lets you try everything else.
- **pnpm 10 or later**, only if you want to run matbot from source.

---

## Step 1: Install

```sh
npx @matatbread/matbot-cli          # run it without installing
# or
npm i -g @matatbread/matbot-cli     # install the `matbot` command
```

matbot keeps everything for one setup in the directory you run it from: its configuration
(`matbot.yaml`), its secrets (`.env`) and its data (`.data/`). So make a directory for it and run
matbot there.

Plugins you add from npm (most people do) are installed into that directory. If it has no `package.json`,
the `plugin` tool creates a minimal one when you approve the first install.

> **One copy or two?** When you use a global or `npx` CLI, a plugin installed into your project gets its
> own copy of `plugin-api`, separate from the CLI's. matbot gives the plugin the CLI's copy instead (see
> [duplicate-singletons.md](duplicate-singletons.md)), but the two can drift to different versions over
> time, and matbot says so at start when the plugin's is newer. To keep a single copy, install the CLI into the project and run it from there:
>
> ```sh
> npm i @matatbread/matbot-cli
> npx matbot
> ```

To work on matbot itself, run it from source:

```sh
git clone https://github.com/MatAtBread/matbot
cd matbot
pnpm install
```

The examples on this page write `matbot`, the command a global install gives you. Without one, write
`npx @matatbread/matbot-cli …`, or `npx matbot …` with a project install. From source, use `pnpm repl`
or `pnpm start` instead. All of them run the same program.

---

## Step 2: First run, and choosing a model

Run `matbot` with no arguments. There's no config file yet, so it walks you through setting up a
*provider* (an LLM you can talk to):

```
$ matbot

No providers configured. Let's set one up.

Available provider types:
  1. anthropic  (@matatbread/matbot-provider-anthropic)
  2. openai-compat  (@matatbread/matbot-provider-openai-compat)
  3. google  (@matatbread/matbot-provider-google)
  4. customer-services  (@matatbread/matbot-provider-customer-services)
  5. chatjimmy  (@matatbread/matbot-provider-chatjimmy)

Choose a type [1-5]: 1
Provider name (how this LLM key is named in /home/you/my-matbot/matbot.yaml and presented to you): deepseek
Model name: deepseek-v4-flash
Endpoint URL (blank for the adapter's default): https://api.deepseek.com/anthropic
API key: sk-...

Testing https://api.deepseek.com/anthropic… reachable

Configuration written to /home/you/my-matbot/matbot.yaml
```

A few things to notice:

- **The type is the API's shape, not the company.** DeepSeek offers an Anthropic-compatible API, so it
  uses the `anthropic` adapter. Most other services, and local servers such as Ollama, speak the OpenAI
  format and use `openai-compat`.
- **The name is yours.** It is how you refer to this model from now on, for example to switch to it.
  You can set up as many as you like and switch between them in the middle of a conversation.
- **Your key goes into `.env`, not `matbot.yaml`.** The config file refers to it by name, so you can
  share or commit the config without giving the key away. Step 6 explains this.

> **No API key?** Choose option 4. `customer-services` is free and needs no endpoint or key. It isn't a
> real LLM, but it is useful for checking that everything else works.

---

## Step 3: Have a conversation

Once a provider is set up, `matbot` starts an interactive conversation in the terminal. There are a few
other ways to run it:

```sh
matbot                             # interactive conversation (not saved)
matbot "What is 2 + 2?"            # one question, one answer, then exit
matbot --session create            # a new conversation that is saved
matbot --session <id>              # carry on a saved conversation
matbot start                       # no terminal conversation; wait for a frontend plugin
```

**Conversations aren't saved unless you ask.** By default a session lives only as long as the program,
and nothing is written to disk. Pass `--session create` to keep one. When you exit, matbot prints the
`--session <id>` command that picks it up again.

Setting `ephemeral: true` in `matbot.yaml` overrides this completely: nothing is saved, even if
`--session` is given on the command line. Background sub-agents use this so that they don't leave
sessions behind.

---

## Step 4: Add capabilities

Out of the box, matbot can talk but can't do much else. Capabilities come from plugins, and the easiest
way to add one is to ask:

```
you: got any cool plugins?
```

The model uses the built-in `plugin` tool to look for plugins, and to install the ones you choose.
Installing code is a privileged action, so you are always asked first:

```
you: I'd like a browser UI — add the web frontend

⚙  plugin { "action": "add", "specifier": "@matatbread/matbot-frontend-web" }
Install plugin "@matatbread/matbot-frontend-web"? [y/N] y
Installing with npm…

[frontend-web] http://localhost:19778
```

The plugin loads straight away, without a restart, and is added to `matbot.yaml` so that it loads again
next time. Open the address it printed and your current conversation carries on in the browser.

There is no login, and by default anyone who can reach your machine over the network can open it too. To
accept connections from this machine only, add this to `matbot.yaml` (Step 5) and restart:

```yaml
default_settings:
  '@matatbread/matbot-frontend-web':
    bind_address: 127.0.0.1
    allowed_hosts: localhost
```

To reach it from elsewhere, use a reverse proxy
([how](../plugins/frontend/web/README.md#restricting-who-can-reach-it)).

The [plugin table in the README](../README.md#plugins) lists everything available. Good first choices
are `workspace` (files the model can read and write), `frontend/web` (a browser UI), `sessions` (list
and reopen saved conversations) and `skills` (reusable instructions the model looks up when it needs
them).

---

## Step 5: The config file

After the first run you have a `matbot.yaml`. It sits in the directory you run matbot from (or wherever
`--config` points). Everything in it is optional, and matbot asks for what it needs, but it is worth
knowing what it can hold.

```yaml
providers:                           # the LLMs you can talk to, each under a name of your choosing
  claude:
    module: '@matatbread/matbot-provider-anthropic'
    endpoint: https://api.anthropic.com
    model: claude-sonnet-4-6
    credentials:
      apiKey: ${ANTHROPIC_API_KEY}   # a secret, looked up by name in .env
    parameters:
      maxTokens: 8192
      temperature: 0.7

  deepseek:
    module: '@matatbread/matbot-provider-anthropic'
    endpoint: https://api.deepseek.com/anthropic
    model: deepseek-v4-flash
    credentials:
      apiKey: ${DEEPSEEK_API_KEY}
    parameters:
      maxTokens: 16384
    maxRounds: 12                    # ceiling on agentic rounds per turn against this provider

plugins:                             # what to load at startup
  - '@matatbread/matbot-tool-bash'
  - '@matatbread/matbot-tool-http'
  - '@matatbread/matbot-tool-workspace'
  - '@matatbread/matbot-frontend-web'

default_settings:                    # starting values for plugins' own settings
  '@matatbread/matbot-triggers':
    classifierProvider: deepseek
```

There are three sections:

- **`providers`** names each model you can use. The first one is the default; `--provider <name>`
  picks another.
- **`plugins`** lists what loads at startup. The `plugin` tool keeps this list up to date for you as you
  add and remove plugins.
- **`default_settings`** gives plugins their starting settings, so a plugin can arrive already
  configured. [Plugin settings](#default-plugin-settings) explains how these interact with settings
  changed while matbot runs.

When working in the matbot repository itself, you can refer to plugins by path, with no install step:

```yaml
plugins:
  - ./plugins/bash
  - ./plugins/http
  - ./plugins/workspace
  - ./plugins/frontend/web
```

---

## Step 6: Secrets

Keys and passwords never go in `matbot.yaml` itself. Instead, the config refers to them by name, as
`${NAME}`, and matbot's **vault** supplies the value at the moment it is used.

On Node, the default vault reads a `.env` file next to `matbot.yaml`:

```sh
ANTHROPIC_API_KEY=sk-ant-...
DEEPSEEK_API_KEY=sk-...
```

The browser build keeps secrets in `localStorage` instead. Either way, you can replace the vault with a
plugin of your own (one backed by your operating system's secret store, for example).

| Syntax         | Resolves to                                          |
|----------------|------------------------------------------------------|
| `${NAME}`      | The entry stored under `NAME` in the active vault    |
| literal string | Used as it is (avoid this for real credentials)      |

A few guarantees worth knowing:

- **Secrets are never saved into conversations.** They are resolved when they are used, and a missing
  one is an error (`MissingSecretError`), not a silent blank.
- **Programs matbot starts don't inherit them.** The vault reads `.env` itself rather than loading it
  into the environment, so `bash`, an MCP server or an `npm` install started by matbot never sees your
  keys. That holds even if something else loads the file into the environment (a systemd
  `EnvironmentFile=`, say): once the vault has the keys, matbot removes them from its own environment.
  The exceptions are matbot's own settings, `MATBOT_WEB_PORT` and `MATBOT_PRINCIPAL`.
- **But only for keys in `.env`.** A secret exported in the environment under a name `.env` doesn't
  use stays there. So keep your secrets in `.env`.

If a plugin needs a secret you haven't set, the model can ask you for it with `plugin store-key`; you
type the value directly, and the model never sees it.

---

## Step 7: Letting the model write code

With the `function-tools` plugin, the model can write small TypeScript functions that call several
tools in one go (see [Composing tools in code](../README.md#composing-tools-in-code) for why that is
useful). That means running code the model wrote, so it is worth understanding what keeps it in check.

**On its own, matbot doesn't limit a function body at all.** A body runs on the same event loop as
every session, so one that loops without yielding freezes all of them. It can also reach `process` and
anything else the matbot process can, and import whatever Node will resolve, without asking anyone.

Bounding a body, keeping host globals away from it and asking before its imports are all the job of one
plugin, which isn't installed by default. If you use `function-tools`, add it:

```yaml
plugins:
  - '@matatbread/matbot-function-runner-node'
```

Everything else in this step describes what that plugin does. None of it applies if you leave it out.

### Time and memory limits

With the runner loaded, each call runs in a worker thread of its own, so a runaway body stops only
itself. A body is stopped once it has gone **10 seconds** without yielding (before an `await` or after
one), and the error reports the likely runaway loop. A call may use up to **1GB** of memory.

Time spent waiting doesn't count: awaited work such as tool calls and HTTP requests never adds to the
time limit. A function that returns but leaves a timer running (one that polls, say) keeps running
until the timer stops, under the same limits. It can go on after the turn has ended, and any tools it calls
still run as you: with the same identity and the same permissions as the call that started it.

To change the limits, or lift them, set them in the plugin's settings:

```yaml
default_settings:
  '@matatbread/matbot-function-runner-node':
    timeout_ms: 30000        # milliseconds without yielding
    memory_mb: 2048          # heap per call
```

`timeout_ms: 0` removes the time limit. A body that loops for ever then keeps its worker busy until its
call is stopped, and matbot warns you. `memory_mb: 0` leaves Node's own limit. Each of these removes
only its *own* limit: the same globals are still withheld, and imports are still asked about.

The limits can also be read and changed while matbot runs, with the `function_runner_config` tool:
`get` reports what is in effect, `set` takes `timeoutMs` and `memoryMb`, and `clear` goes back to what
the yaml says. A change applies from the next run, and you are asked before it is written. It is an
ordinary setting, so it **wins over the yaml** and applies to the whole process. If you need a limit
that nothing running can lift, the runner is a plugin: write your own with the limit compiled in, and
matbot will use it instead.

### When a function wants a module

A body can compute and call tools freely. It can also import a Node module, but not silently. The first
time it tries, you are asked, by name:

> Allow function "fetch_prices" to import **node:fs/promises**? It gets whatever that module can do, with matbot's full access.
>
> ```
>   1) Deny  (default)
>   2) Always deny
>   3) Allow
>   4) Always allow function "fetch_prices" to import node:fs/promises
>   5) Always allow function "fetch_prices" to import anything under node:fs/
>   6) Always allow function "fetch_prices" to import any node builtin
>   7) Always allow ANY function to import node:fs/promises
>   8) Always allow every tool_function.import
> ```
>
> (In a turn of a saved conversation, *for this turn* and *for this session* forms of these are listed too.)

Answer with the number. (In the terminal, a choice is listed and numbered once its options no longer
fit on the prompt line; short ones still read `[yes/NO]` and accept a prefix.)

You can answer just this once, or set up a standing answer: for that function, for that directory of
modules, for any built-in module, or for that module in any function. Nothing is remembered unless you
pick an "Always" option. `gate_action get` lists the answers you have standing, and `gate_action clear`
forgets one.

Three things are worth knowing before you say yes:

- **No import is a narrow grant.** A built-in module can do whatever it exposes, with matbot's full
  access: `node:child_process` runs programs, and `node:fs` reads and writes your files.
- **A package is broader still.** It loads as ordinary host code, and its own imports aren't asked
  about. Allowing one is closer to installing a plugin than to granting a capability.
- **A standing answer follows a function's *name*.** If a function is redefined under the same name, it
  inherits the answer.

When there's nobody to ask (a tool called over HTTP, a trigger, a background job), an import is denied
unless you had already given a standing answer for it.

**To forbid a module outright**, so that nobody is even asked, give the permission gate a standing
denial:

```yaml
default_settings:
  '@matatbread/matbot-default-gate':
    'deny:tool_function.import':
      '*':                                  # everywhere — every session, every door
        - { module: 'node:child_process' }  # no function may import it, and nobody is asked
        - { module: 'node:module' }
```

The `'*'` key says where the answer applies: everywhere. (A session's id would apply it to that session
only, which is what *for this session* at a prompt stores.) Each entry names the parts of the request it
is about. Leaving `function` out means any function, and a module ending in `:` or `/` covers everything
under it, so `{ module: 'node:' }` is every built-in.

When answers disagree, **the most specific one wins**. An allow of `{ module: 'node:fs' }` beside a
denial of `{ module: 'node:' }` admits `node:fs` and no other built-in. A body that names a denied module
in a literal `import(…)` fails its type check, saying why, rather than failing the first time it runs.
"Always deny" at the prompt stores the same kind of answer, for that one function and module.

A body imports **by name only**: a Node built-in, or a package already installed where matbot runs. A
path (`./lib.js`) or a URL is refused before you are even asked, because downloading or placing code is
what installing a plugin is for. To use other code, install it as a package beside your `matbot.yaml`,
or as a matbot plugin with the `plugin` tool.

---

## Step 8: Understanding permission prompts

You have now met two permission prompts: installing a plugin, and a function importing a module. Both
are **gates**: privileged actions that need acceptance before they happen. The other gates include
adding or removing an LLM profile, connecting an MCP server, and two plugins registering the same tool
name.

It helps to know how the pieces divide up. A gate says *what* is being asked, and what should happen if
nobody can be asked. The installation's **permission policy** decides how to get the answer. The policy
matbot ships with (the *default gate*; see [DEFAULT-GATE.md](DEFAULT-GATE.md)) asks you, offers to
remember your answer, and honours what it remembered. It is built in, like the `plugin` and `provider`
tools, so it is there on every install, even with an empty `plugins:` list.

**When you're there to answer**, you can allow or deny *this time*, *for this turn*, *for this session*
or *always*, either for the exact action or for a broader subject the prompt offers. The web UI shows
these as dropdowns ending in Allow and Deny buttons; other frontends offer buttons such as *Deny*,
*Always deny*, *Allow*, *Allow … for this session*, *Always allow "<subject>"* and
*Always allow every `<gate>`*.

**When nobody can answer** (during startup, or for an install requested over HTTP), each gate's own
stated default applies. For a tool-name collision that is "overwrite", which lets a deliberate
replacement win with nobody there to approve it. For everything else, it is "no".

### Writing answers in advance

Standing answers live in the policy's own settings, `@matatbread/matbot-default-gate`, with one key per
gate. So an installation can write them up front, exactly as the *Always* options would:

```yaml
default_settings:
  '@matatbread/matbot-default-gate':
    'tools.overwrite': { '*': [{ tool: bash }, { tool: plugin }, { plugin: '@acme/our-shadows' }] }   # or: { '*': [{}] }
    'plugin.add':      { '*': [{ specifier: '@acme/our-tools' }] }
```

How to read that:

- **`'*'` is the scope**: everywhere. A session's id, or `#http` for the HTTP tool endpoint, would apply
  an answer only there.
- **A list of subjects allows exactly those**, and anything else is still asked about. That is the form
  to use when you intend one particular override and would want to hear about any *other* collision.
- **A subject names the parts of the request it covers.** `{ plugin: … }` is any tool that plugin
  replaces, and `{}` allows every subject of that gate.

As everywhere in `default_settings:`, an answer stored while matbot runs wins over the one written here.
Stored answers are kept in `.data/settings/_matatbread_matbot-default-gate.json`, and the `gate_action`
tool (`{ action: 'get' }` and `{ action: 'clear' }`) reports and forgets them without you having to go
near the file. `get` lists the answers in force; on a fresh install that is nothing, because a gate
nobody has answered isn't reported. Pass a `gate` to ask about one by name.

<details>
<summary>The built-in gate ids</summary>

`tools.overwrite` (subject parts `tool` and `plugin`; `{ plugin: … }`, any tool from that plugin, is what
stops a reload of a plugin that replaces a built-in from asking again), `tools.robo-submit`,
`plugin.add` / `plugin.load` / `plugin.reload` / `plugin.provision-deps` / `plugin.remove` /
`plugin.npm-uninstall` / `plugin.remove-provisioned`,
`provider.add` / `provider.add-unverified` / `provider.add-unlisted` / `provider.update` /
`provider.update-unverified` / `provider.update-unlisted` / `provider.remove` / `provider.alias`, and
`mcp_action.add` / `mcp_action.remove`.

A tool's ids are qualified with the name it is *registered* under, so one answer covers both the Node and
browser versions of a tool. The list is open: a plugin can declare ids of its own, and an id the policy
doesn't recognise is asked about rather than allowed.

</details>

### What a standing answer costs

Be clear-eyed about what you give away with a standing "allow".

- **Auto-approving `plugin.add` grants everything.** A loaded plugin can do anything Node can, and there
  is no sandbox inside the process.
- **An answer is a decision, not a channel.** It applies at every way into matbot, including
  `POST /tools/:name` and anything the model reaches through its own `http` or `bash` tool. So prefer
  answers for a specific subject over *Always allow every …*.
- **The answers are files a shell can write.** They live in `.data/settings/`, so on an install with a
  shell tool, the model could write its own standing answer.

What the gate guarantees is that a privileged action is *decided somewhere replaceable*, and that by
default a person is asked. It doesn't guarantee the decision can't be changed. A deployment that needs a
real boundary ships a gate with its rules compiled in. An installation that wants different rules
(approval from a console, a roster, outright refusal) ships a plugin registering its own
`PermissionGate` instead of undoing this one; see [Declaring a gate](TOOLS.md#declaring-a-gate).

---

## Reference

### Command-line options

| Option | Behaviour |
|---|---|
| `[prompt]` (positional) | Run one turn with this prompt and exit. Leave it out for an interactive conversation |
| `--provider <name>` | Provider name from `matbot.yaml` (default: the first in the file) |
| `--session create` | Start a new saved conversation |
| `--session <id>` | Continue a saved conversation |
| `--ephemeral` | Don't save, even when `--session` is given |
| `--system <text>` | A system prompt added at the start of the session |
| `--config <path>` | Config file path (default: `./matbot.yaml`; `-` reads YAML from stdin) |
| `--prompt-file <path>` | Read the prompt from a file; runs a single turn and exits |
| `--principal <id\|json>` | Who matbot runs as: a bare id (type `user`) or JSON `{"id","type"}`. Overrides `MATBOT_PRINCIPAL` and the config's `principal:` |
| `--dump-tools [path]` | Write the live tool registry (descriptions with their TypeScript contracts folded in, plus `inputSchema`) to a JSON file and exit (default `tools-dump.json`) |
| `--help` | Show help and exit |
| `--version`, `-v` | Print the version banner and exit |

### Providers

```yaml
providers:
  <name>:
    module:     <npm-package | ./relative/path>   # the adapter package
    endpoint:   https://...                       # base URL for this provider
    model:      <model-id>
    credentials:
      apiKey:   ${SECRET_NAME} | literal          # ${NAME} resolved by the vault
    parameters:                                   # optional; sent to the API unchanged
      maxTokens:      4096
      temperature:    0.7
      thinking:                                   # Anthropic extended thinking
        type:         enabled
        budgetTokens: 2000
    maxRounds:  12                                # optional; agentic rounds per turn (see below)
```

An adapter package is loaded automatically when a provider's `module` names it, so providers don't need
a `plugins:` entry.

**`maxRounds`** caps how many agentic rounds one turn may take against this provider. A round is one
call to the provider plus the batch of tool calls it asked for. Reaching the cap ends the turn
(`aborted`, reason `round-limit`) instead of starting another round. Without it, there is no limit.

It is set per provider, rather than once for everything, because that is how spending works: a local
model can afford to grind through many rounds where a frontier model costing 100 times as much cannot,
and one setup may use both. It is deliberately *not* under `parameters`, because those are sent to the
endpoint untouched, and this never leaves matbot.

**There's no automatic failover between providers**, and no `fallback:` key. (A `fallback:` in an older
config is ignored, silently, as it always was.) This is deliberate rather than merely missing. Failover
would have to decide how a turn billed by two providers is accounted for, and what happens to data a
provider attached to a tool call (a Gemini thought signature, say) when the turn carries on with a
provider that never issued it. A stub that answered neither question would be worse than nothing. Until
those are settled, retrying with another profile is up to whatever is submitting the turns.

### Plugins

```yaml
plugins:
  - '@matatbread/matbot-tool-bash'        # npm package
  - ./my-plugin                           # local package directory
  - ./my-plugin/src/index.ts              # explicit entry point
```

Plugins are imported in parallel and registered in the order listed. A plugin that fails to import is
skipped with a warning; it doesn't stop matbot starting. A package named here must be installed in the
project (`plugin add` installs it and adds it here); one that isn't is skipped with a warning.

### Default plugin settings

Plugins keep their own settings in matbot's store: which provider to use for classifying, a list of
tools to ignore, a tuning value. `default_settings:` gives the install's value for any of them, so you
can drop a plugin into a project already configured, without wrapping it in a package of your own just
to set it up.

```yaml
default_settings:
  '@matatbread/matbot-triggers':
    classifierProvider: fast-haiku
  '@matatbread/matbot-cognition':
    innerVoiceProvider: fast-haiku
    dream-time:
      maxMergesPerPass: 5
```

Keys are plugin **package names**: the name `plugin list` reports, which isn't necessarily what you
wrote under `plugins:`. (A plugin loaded as `./plugins/triggers` is still named
`@matatbread/matbot-triggers`.) A key that names no loaded plugin gets a warning at startup, since it
would otherwise look like it had worked. Values are whatever the plugin stores under that key; matbot
doesn't interpret them.

The rules all follow from this being a *default* rather than a setting:

- **A stored value always wins.** Anything set while matbot runs, by a tool or the web UI, overrides the
  default for as long as it is stored.
- **Nothing is copied in or written back.** The store holds only what was explicitly set. So editing
  `default_settings:` still takes effect (on the next start) for every key nobody has overridden, and a
  plugin or provider update can't destroy it.
- **Clearing a setting goes back to the default**, not to nothing. A plugin's `clear` or `reset` action
  returns you to the install's intended value.
- **Each key is replaced whole.** A key's value is never merged with another; matbot doesn't look
  inside it.
- **`${NAME}` placeholders are not resolved here.** Secrets belong in the vault (`.env`, or
  `plugin store-key`), and plugins ask for them by name when they need them.
- **It applies to every user.** A default is configuration, not data, so it isn't kept separately per
  user the way stored settings are.

### Models for internal jobs

Several plugins call a model for jobs of their own: the triggers classifier, skills' content analysis,
cognition's inner voice. **None of these needs its own provider profile.** Each uses the **current
turn's provider** by default.

To send one of them to a cheaper or faster model (or, for the inner voice, a model from a different
family), point it at a provider you've already configured, with the plugin's config tool
(`triggers_config`, `skills_config` or `cognition_config`, action `set`) or in `default_settings:`.
A provider named `skills-classifier` isn't picked up just because of its name; set it explicitly, with
`triggers_config` or
`default_settings: { '@matatbread/matbot-triggers': { classifierProvider: skills-classifier } }`.

### The data directory

With the default filesystem storage, everything matbot keeps while running lives in `.data/` next to
`matbot.yaml` (and it is `.gitignore`d):

```
.data/
  sessions/    — saved conversations (only created when a session is saved)
  settings/    — each plugin's settings
  skills/      — skill documents (skills plugin)
  triggers/    — trigger documents (triggers plugin)
  jobs/        — background job definitions (background-jobs plugin)
  knowledge/   — knowledge index entries (persist-ki-bge plugin)
  bash-cwd/    — default working directory for the bash tool
  files/       — file storage; workspace_action writes go here
```

Each store gets its own subdirectory, so plugins add more as they need them (cognition's
`remembered_facts/` and `dream_runs/`, for example).

The SQLite storage plugin (`@matatbread/matbot-storage-sqlite`) is a drop-in replacement that keeps all
of this in a single `.data/matbot.db` file instead.

---

## Example setups

### 1. A minimal bot: just conversation

One provider, no plugins.

```yaml
# matbot.yaml
providers:
  deepseek:
    module: '@matatbread/matbot-provider-anthropic'
    endpoint: https://api.deepseek.com/anthropic
    model: deepseek-v4-flash
    credentials:
      apiKey: ${DEEPSEEK_API_KEY}
    parameters:
      maxTokens: 16384
```

```sh
# .env
DEEPSEEK_API_KEY=sk-...
```

```sh
matbot
```

### 2. A bot with tools and a web UI

Adds shell commands, HTTP requests, workspace files and a chat UI in the browser.

```yaml
# matbot.yaml
providers:
  claude:
    module: '@matatbread/matbot-provider-anthropic'
    endpoint: https://api.anthropic.com
    model: claude-sonnet-4-6
    credentials:
      apiKey: ${ANTHROPIC_API_KEY}
    parameters:
      maxTokens: 8192

plugins:
  - '@matatbread/matbot-tool-bash'
  - '@matatbread/matbot-tool-http'
  - '@matatbread/matbot-tool-workspace'
  - '@matatbread/matbot-frontend-web'
```

```sh
matbot
# The web frontend prints its address on startup:
# [frontend-web] http://localhost:19778
```

Open the address in your browser and the same session carries on in the web UI. Before you rely on
`bash`, read [Shells deserve a decision of their own](../README.md#shells-deserve-a-decision-of-their-own).

### 3. Saved conversations, with skills and memory

```yaml
providers:
  deepseek:
    module: '@matatbread/matbot-provider-anthropic'
    endpoint: https://api.deepseek.com/anthropic
    model: deepseek-v4-flash
    credentials:
      apiKey: ${DEEPSEEK_API_KEY}
    parameters:
      maxTokens: 16384

plugins:
  - '@matatbread/matbot-skills'
  - '@matatbread/matbot-triggers'
  - '@matatbread/matbot-rumsfeld'
  - '@matatbread/matbot-cognition'
  - '@matatbread/matbot-sessions'
  - '@matatbread/matbot-frontend-web'
```

```sh
matbot --session create
```

What each plugin adds:

- **`skills`** keeps named markdown playbooks, and brings the right one into a turn when it is relevant.
- **`triggers`** fires skills or tools when a condition you describe is met, judged by an LLM
  classifier.
- **`rumsfeld`** lets the model look up a term it doesn't know in the knowledge index.
- **`cognition`** adds an inner voice that critiques answers (the `ask_inner_voice` tool), remembered
  facts (`remember_fact`, with a generated `remembered_facts_action` tool to manage them) and background
  consolidation (the `dream_time` tool). It also seeds one skill, Inner Voice.
- **`sessions`** lists and reopens saved conversations.

As explained in [Models for internal jobs](#models-for-internal-jobs), none of these needs a provider of
its own.
