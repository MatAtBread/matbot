# Embedding matbot

For whoever stands a machine up in their own program: core plus a host package. The browser bundle is [WEB-BUNDLE.md](WEB-BUNDLE.md); every export is in [API-REFERENCE.md](API-REFERENCE.md).


The CLI is one host, not the only one. An application that wants an extensible interface to an LLM —
with its own authentication, its own request handling, and perhaps a fixed set of plugins and no
`plugin` tool at all — builds a machine itself from `@matatbread/matbot-core`, with
`@matatbread/matbot-host-node` for what only Node can provide and a storage plugin's backend to boot on:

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

Nothing here is a matbot convention: each piece takes the path it works on, and none assumes a
`matbot.yaml`, a `.data` directory or a way of acquiring plugins — those are the CLI's. `createHost` takes
two directories: `projectDir`, where packages and relative plugin specifiers resolve from, and `dataDir`,
where plugins keep state on disk — a storage plugin hot-loaded at run time, `docker-bash`'s mount. Leave
`dataDir` out and those plugins do nothing rather than guess. Its `acquire` option is where a host that
fetches or installs plugins puts that step; without it, a plugin must already be on disk. Start the
application with `node --import @matatbread/matbot-host-node/register`, which loads matbot's TypeScript
source and makes a reloaded plugin re-evaluate everything it imports. `gate` defaults
to core's permission policy, which asks through whatever prompt channel a call has and, with none,
answers each gate's own non-interactive default (see [DEFAULT-GATE.md](DEFAULT-GATE.md)); pass your own to
decide differently. A turn is `services.run.open({ sessionId, provider, principal, content, signal })`
under `runAs` of the same principal; its events are an `AsyncIterable`. Adding plugins at run time is
the host's to build against its own persistence, as the CLI's `plugin` tool does against `matbot.yaml`
and the browser's against a list in its storage. `apps/cli/test/embedder.test.ts` is a working example.

**The floor is core alone.** `host-node` supplies a per-request principal and plugin resolution, and a
storage plugin a medium; an embedder that wants none of those writes the rest in a few lines.
`createConstantPrincipalCarrier` is one principal for the process, `VaultImpl` holds secrets from a map,
and `MemoryStorageBackend` (`@matatbread/matbot-plugin-api/storage-base`) persists nothing. `loadPlugins`
imports what it is given, so **resolve a specifier in your own module** — `import.meta.resolve(spec)` —
and pass core the result: a bare name core resolved itself would be looked up beside core, where your
dependencies are not (under pnpm it is simply not found). `import.meta.resolve` exists in browsers too,
where it resolves through the page's import map. A provider's `module` reaches `loadPlugin` the same
way, so a package name works and a path must name the entry file, not the directory.
`apps/cli/test/core-alone.test.ts` is that host. [examples/minimal-matbot](../examples/minimal-matbot) is
the next step up as a program, on core and host-node: stdin to a provider, the reply to stdout.

**Start it with `node --import @matatbread/matbot-host-node/register`.** matbot's packages are TypeScript
source importing `./x.js` for `./x.ts`, and Node strips types natively but neither tries `.ts` for `.js`
nor strips anything under `node_modules`. `apps/cli/test/embedder-subprocess.test.ts` runs a machine with
those hooks and nothing else.

**One machine per process.** Core's plugin registry (which plugins are loaded, the providers they supply,
what each registered) and the installation's settings defaults are held by the module, not by a machine,
and a plugin is one module instance whatever machine loads it, holding what it captured from the machine
that set it up. A second machine would share the first's plugins and replace its defaults, so a second
`assembleMachine` while one stands throws; `dispose()` unloads the first's plugins and frees the slot (a
test file building a machine per test is the use). Several tenants are one machine with a principal each
(`runAs`), which is what the principal carrier and the storage partitioning are for; a machine configured
differently is a process of its own, as `background-jobs-node` runs each job.

**Keep secrets out of the process environment.** A child process that a plugin starts inherits matbot's
environment unless the plugin passes it a different one. That includes `bash`'s shell, a local MCP server,
and `npm` running a fetched plugin's install scripts. A secret in that environment reaches all of them, and
no vault gate is asked. The CLI takes `.env`'s keys back out of its environment once its vault holds them.
Neither core nor host-node does this for you, because neither knows where your secrets come from. Give
secrets to the `Vault` and keep them out of `process.env`, or remove them before the machine starts. matbot
cannot make up for a plugin of your own, or a third party's, that starts child processes carelessly. Check
what each plugin you load passes to its children.

**The carriers.** The principal carrier is required — a turn with no identity throws, since every store,
vault and gate decision is made for someone. The usage carrier is not: it is the ambient sink that
attributes each provider call's tokens to the turn, tool or hook that made it (*Accounting* in
[accounting and failures](design/accounting-and-failures.md)), and with none installed a turn runs and
records no activity on its messages. On node, host-node's `installCarriers()` installs both; elsewhere
install core's `installUsageCarrier(createSerialUsageCarrier())` beside the principal carrier unless you
mean to account for nothing.

**Running it needs two module hooks.** matbot's packages are published as TypeScript source that imports
`./x.js` where the file is `./x.ts`. Node strips types itself, but it does not try `.ts` for a `.js` import,
and it refuses to strip anything under `node_modules`. Run the application with
`node --import @matatbread/matbot-host-node/register app.ts`, as the CLI does (it also registers the hooks
for plugins fetched over http and for reloading a plugin whole); a host with hooks of its own registers the
pair from `@matatbread/matbot-host-node/typescript-hooks` beneath them. An application that wants nothing
but core writes the pair itself: about twenty lines. Every test here runs under the CLI's stack, so only
`host-node-register.test.ts` would catch an application that forgets this.
