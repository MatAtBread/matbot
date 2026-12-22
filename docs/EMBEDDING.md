# Embedding matbot

The CLI is one way to run matbot, not the only one. This page is for when you want matbot *inside a
program of your own*: an application that wants an extensible LLM interface, with its own
authentication and request handling, and perhaps a fixed set of plugins and no `plugin` tool at all.

You build the machine yourself, from three kinds of package:

- **`@matatbread/matbot-core`**, the runtime itself, which runs anywhere;
- **`@matatbread/matbot-host-node`**, for the things only Node can provide (identity per request,
  loading plugins from disk, running TypeScript source);
- **a storage plugin**, for a backend to start on.

The browser equivalent is `host-web`, and the ready-made browser bundle is described in
[WEB-BUNDLE.md](WEB-BUNDLE.md). Every export is in [API-REFERENCE.md](API-REFERENCE.md).

---

## A complete example

```ts
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { runAs, invokeTool, toolResult, createSession } from '@matatbread/matbot-plugin-api';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';

// Carriers first: nothing in assembleMachine reads an identity, but the runner and every plugin will.
installCarriers();

const { services, loaded } = assembleMachine({
  bootBackend: new FilesystemStorageBackend('/var/lib/myapp/data'),
  // Secrets are the application's own: from its secret store, its environment, a remote service.
  vault:       new VaultImpl({ ANTHROPIC_API_KEY: await mySecrets.get('anthropic') }),
  providers:   new ProviderRegistryImpl([['claude', { name: 'claude', module: '@matatbread/matbot-provider-anthropic',
                 model: 'claude-sonnet-4-6', credentials: { apiKey: '${ANTHROPIC_API_KEY}' } }]]),
  version:     '1.0.0',
  // Loads a path or an installed package; nothing is fetched or installed.
  host: createHost({ projectDir: process.cwd(), dataDir: '/var/lib/myapp/data' }),
});
await services.loadPlugin('@matatbread/matbot-tool-whoami');
loaded();

// In a request handler, after your own authentication:
app.post('/whoami', (req, res) => runAs({ id: req.user.id, type: 'user' }, async () =>
  res.json(await toolResult(invokeTool(services, 'whoami', {}, { session: createSession(), signal: AbortSignal.timeout(30_000) })))));
```

Run it with the module hooks loaded:

```sh
node --import @matatbread/matbot-host-node/register app.ts
```

`apps/cli/test/embedder.test.ts` is a working version of this.

The sections below go through it a piece at a time.

---

## Step 1: Load the module hooks

matbot's packages are published as **TypeScript source**, importing `./x.js` where the file is actually
`./x.ts`. Node strips TypeScript types itself, but it doesn't try `.ts` for a `.js` import, and it refuses
to strip anything inside `node_modules`. Two module hooks fix both, and
`node --import @matatbread/matbot-host-node/register` installs them. It is also what makes a reloaded
plugin load everything it imports afresh. (The CLI registers more hooks besides: for plugins fetched over
http, and for reloading a plugin whole.)

If your application has module hooks of its own, register the pair from
`@matatbread/matbot-host-node/typescript-hooks` beneath them. An application that wants nothing but core
can write the pair itself in about twenty lines.

Forgetting this is easy to miss in testing: every test in this repo runs with the CLI's hooks loaded, so
only `host-node-register.test.ts` would notice. `apps/cli/test/embedder-subprocess.test.ts` runs a
machine with these hooks and nothing else.

## Step 2: Install the carriers

A *carrier* is how matbot keeps track of something for the duration of a piece of work, without passing
it as an argument. There are two:

- **The principal carrier is required.** It carries whose behalf the work is done on, and a turn with no
  identity throws, because every store, secret and permission decision is made for someone.
- **The usage carrier is optional.** It records how many tokens each provider call used, and attributes
  them to the turn, tool or hook that made the call (*Accounting* in
  [accounting and failures](design/accounting-and-failures.md)). Without it, turns still run, and simply
  record no usage on their messages.

On Node, host-node's `installCarriers()` installs both. Elsewhere, install core's
`installUsageCarrier(createSerialUsageCarrier())` beside the principal carrier, unless you mean to
account for nothing.

Install them first: nothing in `assembleMachine` reads an identity, but the runner and every plugin will.

## Step 3: Assemble the machine

`assembleMachine` takes what is genuinely your application's to decide:

- **`bootBackend`**: where data is kept.
- **`vault`**: your secrets. They come from wherever your application keeps them (a secret store, a
  remote service). `VaultImpl` holds them from a map.
- **`providers`**: the LLM profiles, with secrets written as `${NAME}`.
- **`host`**: how plugins are found and loaded, from `createHost`.
- **`gate`** (optional): the permission policy. It defaults to core's, which asks through whatever prompt
  channel a call has and, when there is none, uses each gate's own default for nobody being there (see
  [DEFAULT-GATE.md](DEFAULT-GATE.md)). Pass your own to decide differently.

None of it is a matbot convention. Each piece takes the paths it works on, and nothing assumes a
`matbot.yaml`, a `.data` directory or a particular way of acquiring plugins; those are the CLI's choices.

`createHost` takes two directories:

- **`projectDir`**: where packages and relative plugin specifiers are resolved from.
- **`dataDir`**: where plugins keep state on disk (a storage plugin loaded while running, `docker-bash`'s
  mount). Leave it out, and those plugins do nothing rather than guess.

Its `acquire` option is where a host that fetches or installs plugins plugs that step in
(`createAcquirer` from `@matatbread/matbot-host-node/fetch`). Without it, a plugin must already be on
disk.

## Step 4: Load plugins, then call `loaded()`

Load the plugins your application needs with `services.loadPlugin(…)`, then call `loaded()`, which runs
the post-load checks. Adding plugins while running is yours to build, against your own persistence, as
the CLI's `plugin` tool does against `matbot.yaml` and the browser build's does against a list in its
storage.

## Step 5: Handle requests

For each request, establish who it is for, then run the work inside `runAs` of that principal:

- **To call a tool**, use `invokeTool`, as in the example.
- **To run a turn**, call `services.run.open({ sessionId, provider, principal, content, signal })` under
  `runAs` of the same principal. Its events are an `AsyncIterable`.

---

## Things to know

### One machine per process

Core's plugin registry (which plugins are loaded, the providers they supply, what each one registered)
and the installation's settings defaults belong to the module, not to a machine. And a plugin is one
module instance whichever machine loads it, holding what it captured from the machine that set it up. So
a second machine would share the first one's plugins and replace its defaults, with nothing to warn you.
A second `assembleMachine` while one exists therefore throws. `dispose()` unloads the first machine's
plugins and frees the slot (that is what lets a test file build a machine per test).

To serve several users, use one machine with a principal for each (`runAs`); that is what the principal
carrier and the storage partitioning are for. A machine configured differently needs a process of its
own, which is how `background-jobs-node` runs each job.

### Keep secrets out of the process environment

A child process that a plugin starts inherits matbot's environment, unless the plugin passes it a
different one. That includes `bash`'s shell, a local MCP server, and `npm` running a fetched plugin's
install scripts. A secret in the environment reaches all of them, without the vault ever being asked.

The CLI removes `.env`'s keys from its environment once its vault holds them. Neither core nor host-node
does this for you, because neither knows where your secrets come from. So give secrets to the `Vault`
and keep them out of `process.env`, or remove them before the machine starts. matbot can't make up for a
plugin (yours or anyone's) that starts child processes carelessly, so check what each plugin you load
passes to its children.

### The smallest possible host: core alone

host-node supplies identity per request and plugin loading, and a storage plugin supplies somewhere to
keep data. An embedder that wants none of those can write the rest in a few lines:

- `createConstantPrincipalCarrier` gives one identity for the whole process;
- `VaultImpl` holds secrets from a map;
- `MemoryStorageBackend` (`@matatbread/matbot-plugin-api/storage-base`) keeps nothing.

One thing to watch: `loadPlugins` imports exactly what it is given, so **resolve a specifier in your own
module**, with `import.meta.resolve(spec)`, and pass core the result. A bare name that core resolved
itself would be looked up beside core, where your dependencies aren't (and under pnpm it simply isn't
found). `import.meta.resolve` exists in browsers too, where it resolves through the page's import map. A
provider's `module` reaches `loadPlugin` the same way, so a package name works, and a path must name the
entry file, not the directory.

`apps/cli/test/core-alone.test.ts` is that host. [examples/minimal-matbot](../examples/minimal-matbot) is
the next step up, as a real program on core and host-node: it reads a prompt from stdin, sends it to a
provider, and writes the reply to stdout.
