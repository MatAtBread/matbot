# Developing for matbot

This page is for anyone writing a plugin. It starts with a walkthrough that takes you from an empty
directory to a working plugin you can change and reload while matbot runs. After that it covers the
parts every plugin shares: the plugin contract, how dependencies work, how plugins are loaded, and the
one TypeScript technique matbot uses for all of its extension points.

If you haven't yet, read [The ideas behind matbot](IDEAS.md) first. Most of the rules on this page make
more sense once you've seen the reasoning behind them.

Each kind of plugin also has a page of its own:

- [TOOLS.md](TOOLS.md): a tool the model can call. Every first-party contract is listed in
  [TOOLS-REFERENCE.md](TOOLS-REFERENCE.md).
- [PROVIDERS.md](PROVIDERS.md): an adapter for an LLM API.
- [STORAGE.md](STORAGE.md): a storage backend.
- [FRONTENDS.md](FRONTENDS.md): a frontend; [SSE-CLIENTS.md](SSE-CLIENTS.md) for a UI of your own over
  the web frontend's HTTP+SSE API.
- [HOOKS.md](HOOKS.md): code that steps into a turn, and markers.
- [SERVICES.md](SERVICES.md): what `setup()` is given, services plugins offer each other, settings,
  calling an LLM, notifications, the knowledge index.
- [MEDIA.md](MEDIA.md): images, PDFs and audio reaching a model.
- [PER-USER-PLUGINS.md](PER-USER-PLUGINS.md): serving several users from one matbot.

Every export a plugin can import is in [API-REFERENCE.md](API-REFERENCE.md). To run matbot inside a
program of your own, see [EMBEDDING.md](EMBEDDING.md).

---

## Your first plugin, step by step

We'll build a plugin that gives the model a `greet` tool, then make it configurable. It takes about ten
minutes.

This walkthrough assumes the matbot CLI is installed into your project (`npm i @matatbread/matbot-cli`,
then `npx matbot`), as described in [Getting started](GETTING-STARTED.md#step-1-install). That way your
plugin finds the same copy of `@matatbread/matbot-plugin-api` that the CLI uses.

### Step 1: Make the package

A plugin is an ordinary npm package. Next to your `matbot.yaml`, make a directory for it:

```
my-plugin/
  package.json
  src/
    index.ts
```

and give it a `package.json`:

```jsonc
{
  "name": "@you/matbot-greet",
  "type": "module",
  "keywords": ["matbot", "matbot-plugin-node", "matbot-plugin-browser"],
  "exports": { ".": "./src/index.ts" },
  "peerDependencies": { "@matatbread/matbot-plugin-api": "^1.0.0" },
  "devDependencies":  { "@matatbread/matbot-plugin-api": "^1.0.0" }
}
```

Three of these fields matter more than they look:

- **`name`** is your plugin's identity. matbot uses it to refer to the plugin from now on, for example
  to reload or remove it.
- **`keywords`** are what make this package a plugin: `matbot-plugin-node` and `matbot-plugin-browser`, for where it
  can run. This one uses nothing Node-specific, so it can say both. Once it is published,
  `plugin discover_remote` and the Plugins panel find it by the same words.
  [Being found on verdaccio](#being-found-on-verdaccio) takes one more step.
- **`plugin-api` is a peer dependency**, not a normal one. The CLI provides the one copy every plugin
  shares, and your plugin uses that copy. [Dependencies](#dependencies-peerdependencies-vs-dependencies-vs-devdependencies)
  explains why this matters.

There's no build step. matbot runs TypeScript source directly, so `exports` points at a `.ts` file.

### Step 2: Write the tool

In `src/index.ts`:

```ts
import type { MatbotPluginSpec, Tool } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

const greet: Tool = {
  name: 'greet',
  description: 'Greet someone by name.',
  inputSchema: {
    type: 'object',
    required: ['name'],
    properties: { name: { type: 'string' } },
  },
  executor: {
    async *execute(input) {
      const { name } = input as { name: string };
      yield { type: 'result', value: `Hello, ${name}!` };
    },
  },
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  tools: [greet],
};
```

The module exports one constant, `plugin`, which says what the plugin contributes: here, one tool.

A tool's `execute` is an *async generator*. Instead of returning a value, it `yield`s events as it
goes: output to show while it works, progress, and finally a `result`. That lets a long-running tool
stream what it is doing. [TOOLS.md](TOOLS.md#streaming-results-and-other-events) lists every kind of event.

### Step 3: Load it

Start matbot and ask for it:

```
you: Add the local plugin ./my-plugin
```

The model calls `plugin { action: 'add', specifier: './my-plugin' }`, and you are asked to approve the
install. Once you do, the plugin is loaded straight away and recorded in `matbot.yaml`, so it loads again
next time. Now try it:

```
you: Please greet Ada.
```

### Step 4: Change it and reload

Edit the greeting in `src/index.ts`, save, and ask:

```
you: Reload @you/matbot-greet
```

The plugin is imported again from disk and replaces the old one, without a restart. This is how you'll
usually work on a plugin: keep matbot running, edit, reload, try again.

### Step 5: Give the tool a contract

At the moment, the tool's result type is `unknown` to everything else: code calling it can't tell what
it returns. Declaring a **contract** fixes that, in one place:

```ts
import type { MatbotPluginSpec, Tool, ToolContract, ToolResultOf } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    greet: ToolContract<string, { name: string }>;   // ToolContract<Result, Params>
  }
}

const greet: Tool<ToolResultOf<'greet'>> = {
  // …as before
};
```

The `declare module` block adds your tool to matbot's `ToolContracts` interface. Typing the tool as
`Tool<ToolResultOf<'greet'>>` then ties the two together, so the compiler checks that every `result`
you yield is a `string`.

That one declaration is used everywhere. Code calling `greet` gets back a `string`, model-written code
that calls it is type-checked against it, and (with `tool-types` loaded) the model sees the contract in
the tool's description. [Open-registry augmentation](#open-registry-augmentation) below explains the
technique.

### Step 6: Use the machine in `setup()`

So far the plugin only lists a tool. To use anything matbot provides (settings, storage, other plugins'
services, calling a model), add a `setup()` function. matbot calls it once the plugin is loaded, and
hands it the whole machine.

Let's make the greeting configurable through the plugin's own settings:

```ts
// The ToolContracts declaration from step 5 stays as it is.

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services) {
    services.tools.register({
      name: 'greet',
      description: 'Greet someone by name.',
      inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      executor: {
        async *execute(input) {
          const { name } = input as { name: string };
          const greeting = (await services.settings().get<string>('greeting')) ?? 'Hello';
          yield { type: 'result', value: `${greeting}, ${name}!` };
        },
      },
    });
  },
};
```

Two things to notice:

- **The tool is built inside `setup()`**, so it can use `services`. Anything a plugin registers is
  removed automatically when the plugin is unloaded or reloaded.
- **The setting is read when the tool runs**, not once at startup, so a change takes effect straight
  away.

The install can now set the greeting in `matbot.yaml`, keyed by your package name:

```yaml
default_settings:
  '@you/matbot-greet':
    greeting: Ahoy
```

[SERVICES.md](SERVICES.md) covers everything `setup()` is given.

### Where to go from here

- To publish it, publish the package to npm. Anyone can then install it with
  `plugin add @you/matbot-greet`.
- To make the tool do several related things, give it an `action` parameter:
  [Multi-action tools](TOOLS.md#several-related-actions-one-tool-with-an-action).
- To ask the user before doing something risky, declare a [permission gate](TOOLS.md#declaring-a-gate).
- To look at real plugins, `plugins/whoami` is about as small as one gets, and `plugins/provenance`
  shows a tool built in `setup()` that reads settings and calls a model.

---

## The plugin contract

Every plugin module must export a named `plugin` constant satisfying `MatbotPluginSpec` from
`@matatbread/matbot-plugin-api`:

```ts
import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  tools:      [myTool],
};
```

You'll notice the spec has **no `name`**. That's deliberate: a plugin's identity is decided by the
loader, not claimed by the author. The loader stamps `name`, `specifier` and `source` onto the spec
(taking the name from `package.json` on Node, or from the CDN URL in the browser) to produce the
`MatbotPlugin` that everything else sees. So you write a `MatbotPluginSpec`, and read a `MatbotPlugin`.

The loader also accepts a default export with a `plugin` key, but the named export is preferred.

### `MatbotPluginSpec` fields

| Field | Type | Purpose |
|---|---|---|
| `apiVersion` | `string` | The contract version this plugin targets, as `major.minor`. Set it to `PLUGIN_API_VERSION` and it stays right for free. The major must match the runtime's exactly (a mismatch is a hard load failure); a *newer* minor than the runtime warns and loads. |
| `manifest` | `PluginManifest` | Optional metadata: `description?` and the `config?` keys this plugin reads |
| `tools` | `readonly Tool[]` | Tool implementations to register |
| `provider` | `ProviderAdapterFactory` | A single LLM adapter factory (`(config) => ProviderAdapter`) |
| `storageBackend` | `{ open?(dotData: string): Promise<StorageBackend>; openAt?(at: StorageLocation): Promise<StorageBackend> }` | Storage backend; `open()` runs before any `setup()`. `openAt({ location })` opens another store of this kind (a backup, the far side of a copy) and registers nothing |
| `setup` | `(services: MatbotMachine) => Promise<void>` | Called when the plugin is loaded. Plugins are registered and set up one at a time, in configured order, so a plugin listed later is not there yet. It can be called again after `teardown()`; see [the lifecycle contract](#the-lifecycle-contract). The argument is the whole machine: registry services *and* the fixed runtime; see [SERVICES.md](SERVICES.md) |
| `teardown` | `() => Promise<void>` | Called on unload, on reload, when a load fails, and on graceful shutdown; see [the lifecycle contract](#the-lifecycle-contract) |
| `installationMessage` | `() => Promise<string>` | Optional message shown to the user on install |

### The lifecycle contract

**A plugin is standalone code, with one active run between `setup()` and `teardown()`.**

1. **Nothing else shares the plugin's run.** matbot registers one plugin per name, and does not call
   `setup()` again until it has called `teardown()`.
2. **`setup()` may be called again, on the same module instance or a new one.** Do not rely on either. A
   reload in Node, with the module hooks, gives new instances. Module variables keep their values for:
   - a plugin the page already has, in a browser
   - a second machine assembled in the same process after `dispose()`
   - a plugin's imports, in a Node host that does not register the module hooks
3. **`teardown()` resets whatever another `setup()` would create or depend on**: timers, connections,
   watchers, module variables. matbot itself removes the tools, hooks, services, system-context contributors
   and mount observers the plugin registered.
4. **`teardown()` must cope with a `setup()` that did not finish, or did not start.** It runs after a failed
   load too. It has 10 seconds before it is abandoned.
5. **Other packages, including other plugins, are libraries.** Importing a plugin runs its module code, but
   does not register it or run its `setup()`. Depend on it in `dependencies`, at the version you want.
6. **What a plugin exports for others must work without its `setup()`**, and must not use that plugin's
   running state. Export functions that take what they need, or a factory that creates its own state.

matbot warns, and carries on, when `setup()` runs on a module whose last `teardown()` failed, or when two
packages export the same `plugin` object and both are loaded.

#### Shared state, and how to avoid the problems

A plugin that imports another may get the same module instance as the loaded plugin, or a separate one. The
install layout decides, and a reload can change it.

| | Module expects one user | Module expects its users to share |
|---|---|---|
| **One instance** | Users overwrite each other's state | Works |
| **Separate instances** | Works | State is split |

- Create state inside `setup()` or a factory function, not in module variables.
- Offer what others should share as a service. Where that does not fit, keep it on `globalThis` under a
  `Symbol.for` key.
- A plugin loaded later replaces an earlier one's tools and services. Where both would also do background work on
  the same data, that does not stop the earlier: refuse in `setup()`, naming the plugin to remove, and register the
  tools there too, since those in `tools` are registered before it (`background-jobs` does).
- Recognise another plugin's objects by a `Symbol.for` brand or by their shape, not with `instanceof`.
- To find whether a service in force is your own, ask `services.registeredBy(key)`, not what the object is: during a
  turn, storage your plugin has just withdrawn is still in force.
- A cache that can be rebuilt, and gives the same answers in every instance, is fine in a module variable.

In this repository, `pnpm check:plugin-state` lists the module variables of our own plugins that change and
that `teardown()` does not reset. Where one is safe, the comment above it says so: `// plugin-state: <why>`. Any it lists fails
the release check, which every pull request runs.

### Package layout

```jsonc
// package.json
{
  "name": "@you/matbot-my-plugin",   // canonical identity — the loader stamps this onto the plugin
  "type": "module",
  "keywords": ["matbot-plugin-node", "matbot-plugin-browser"], // a plugin, and where it runs (see below)
  "exports": { ".": "./src/index.ts" },
  // host-provided singleton — a peer (never bundle your own copy), mirrored in devDependencies so it
  // typechecks and runs standalone. See "Dependencies" below.
  "peerDependencies": { "@matatbread/matbot-plugin-api": "^1.0.0" },
  "devDependencies":  { "@matatbread/matbot-plugin-api": "^1.0.0" }
}
```

```
my-plugin/
  package.json       # as above
  tsconfig.json      # extends tsconfig.base.json; add "types": ["node"] only if needed
  src/
    index.ts         # export const plugin: MatbotPluginSpec
```

The plugin's **identity is its `package.json` `name`**. That name is what you use to `remove` or
`reload` it.

### Dependencies: `peerDependencies` vs `dependencies` vs `devDependencies`

In most projects, which section a dependency goes in is a matter of tidiness. In a matbot plugin it
changes what happens at run time, so it is worth getting right. Get it wrong and you either end up with
two copies of something that must be shared (subtle, and dangerous), or a package manager tries to
install a package your code never imports (which fails outright if that package isn't published).

**`peerDependencies`: what the host provides.** The host (the CLI, the browser bundle) supplies
`@matatbread/matbot-plugin-api` as **exactly one shared instance**, and every plugin must use *that* one.
A second copy would break `instanceof` checks, the ambient identity, shared registry state and
`declare module` augmentation, because all of these rely on every part of the process seeing the same
objects and types. Declaring it as a peer says "I need this, and the host provides it", so the package
manager won't install a duplicate inside your plugin.

**Always mirror the peer in `devDependencies`** too. Peers aren't installed for you, so the mirror is what
lets the plugin typecheck, run its tests and run standalone while you develop it.

No plugin depends on `@matatbread/matbot-core` at all: everything a plugin needs is on what `setup()` is
given. A plugin's own tests may list it as a `devDependency`, to build a machine to test against.

**`dependencies`: libraries you really import.** Third-party packages whose *values* you import and use
at run time (a parser, a client library). Also any first-party matbot package your plugin is built *on*,
where you import and construct its code. That is the *specialisation* relationship described in
[services](design/services.md); for example `background-jobs-node` builds on `background-jobs`, and
`mcp` builds on `mcp-http`. These are installed with your plugin and shipped.

**`devDependencies`: only needed to build or type-check.** `typescript` and `@types/node`, the peer
mirror above, and (the subtle one) **any matbot package you only import types from.** With
`verbatimModuleSyntax` and Node's type stripping, `import type { SkillManager } from
'@matatbread/matbot-skills'` is removed entirely, so that package is never loaded at run time.

Plugins usually work together exactly this way: you reach another plugin's service through the registry
(`services.SkillManager?.…`, see [Plugin-to-plugin services](SERVICES.md#plugin-to-plugin-services)) and
import only its *type* for the annotation. So that package is a **devDependency, not a runtime
dependency.** Listing it under `dependencies` makes a published copy of your plugin try to install it from
the registry, and fail if it isn't published, for a package your code never loads.

**A quick test for a first-party (`@matatbread/*`) dependency:**

| Question | Bucket |
|---|---|
| Is it `plugin-api`? | `peerDependencies` **+** `devDependencies` mirror |
| Is it `core` or a `host-*` package? | never a runtime dependency of a plugin (`devDependencies`, for a test only) |
| Do you `import` a **value** from it and use it at runtime (construct/call)? | `dependencies` |
| Do you `import type` from it only (runtime coupling is via `services.X`)? | `devDependencies` |
| You don't reference it at all? | remove it |

The first-party packages in this repo follow this exactly: `plugin-api` is a peer everywhere;
`background-jobs-node` keeps `background-jobs` in `dependencies`; `frontend-web`, `cognition` and
`web-principal-user` keep their type-only `@matatbread/*` imports in `devDependencies`.

### Declaring supported runtimes (`keywords`)

The `keywords` in `package.json` are **what makes a package a plugin**: `matbot-plugin-node`,
`matbot-plugin-browser` or both, for the environments it runs in. (Before 1.0.0 a field of its own, `matbotRuntime`,
said this. It is no longer read. `plugin list` and the discover actions still report the runtimes under that name.)

The loader reads them **before importing anything**. That matters because importing a module runs its
top-level code. A plugin whose runtimes exclude the current host is skipped without ever being evaluated,
which is the only safe way to handle, say, a Node-only plugin reached from the browser. A package that
declares no runtime is refused the same way, as not a plugin (since 0.5.0; before that it was imported on
trust). `discover_local` passes over such a package without importing it, and `plugin add` refuses it on
every route.

So a package of shared helpers that sits beside your plugins just leaves them out. Declare the runtimes
honestly: a plugin that touches `node:*` must not claim `matbot-plugin-browser`. (This is also why a `*-node` package
and the cross-runtime package it builds on differ only in these keywords and their imports.)

#### Being found on verdaccio

npmjs can be searched by keyword. A [verdaccio](https://verdaccio.org) registry can't: it looks only at names and
descriptions. For matbot to find your plugin through one, end the `description` with `keywords:` and each of your
runtime keywords:

```jsonc
"description": "Greets people. keywords:matbot-plugin-node keywords:matbot-plugin-browser",
```

matbot leaves that text out wherever it shows the description. Keep the whole description within 255 characters:
npmjs's search cuts off the rest, and verdaccio searches what npmjs gives it. A plugin that only npmjs users need
to find can do without this, and either way `plugin add <name>` installs it.

---

## Loading plugins

> **Security note:** a plugin is never installed unless the user explicitly approves it through the
> current UI. That stops anyone remote from adding plugins without the user's consent.

There are three ways to load a plugin, and they all end up in the same place.

**Ask the model**, which uses the `plugin` tool:

```
Add the local plugin called background-jobs
Add the plugin from npm called @somecooldude/superbot
Add the plugin from the github repo SomeCoolDude/MyLatestMatbotPlugin
```

**List it in `matbot.yaml`**, to load it at startup:

```yaml
plugins:
  - '@matatbread/matbot-tool-bash'        # npm package
  - ./my-plugin                           # local package directory
  - ./my-plugin/src/index.ts              # explicit entry point
```

**Call the `plugin` tool directly**, for example from code:

```
plugin({ action: 'add',            specifier: '@matatbread/matbot-tool-bash' })
plugin({ action: 'remove',         specifier: '@matatbread/matbot-tool-bash' })  // address by package name
plugin({ action: 'reload',         specifier: '@matatbread/matbot-tool-bash' })  // re-import from disk
plugin({ action: 'refresh',        specifier: '@matatbread/matbot-tool-bash' })  // fetch again, then reload
plugin({ action: 'list' })                                                       // configured + loaded, with matbotRuntime
plugin({ action: 'discover_local' })                                             // scan plugins + the .plugins cache
plugin({ action: 'discover_remote' })                                            // search the npm registry `add` installs from
plugin({ action: 'store-key',      key: 'SOME_API_KEY' })                        // supply a missing secret (value entered out-of-band)
```

Plugins load immediately, with no restart. **Refer to an installed plugin by its `package.json` name**
(preferred) or by exactly what its `matbot.yaml` entry says, never by a resolved `file://` path or a
`blob:` URL.

`reload` imports a plugin again from disk to pick up code changes, along with the first-party modules it
imports (when the Node resolve hook is installed, as it is in the CLI). See *Plugin hot-reload* in
[architecture](design/architecture.md) for how that works and its limits.

### Where a plugin comes from: three routes

You can usually skip this section: `plugin add` works out what you meant. It's here for when you need to
know exactly what happens.

A plugin specifier takes one of three routes, decided by what the specifier *is*. In each case matbot
hands the work to whatever already does that job well, rather than writing its own resolver:

| Route | What it is | Resolved by |
|---|---|---|
| **local** | a path, or a bare name the disk already answers | the **filesystem**: it already has the answer |
| **npm** | a package name nothing local claims, or an explicit `npm:<name>` | the **package manager**: `^1.2.3` is a *question*, needing constraint solving, a registry, a lockfile |
| **http** | an `http(s)://` URL, or `github:owner/repo[/sub][#ref]` | the **URL itself**: nothing to resolve but a fetch |

**A bare name is local if anything here declares it.** That is not the same as a *path* of that shape
existing, which would be a coincidence (and in a checkout never happens:
`@matatbread/matbot-edit-session` lives in `plugins/edit-session`). So matbot asks the disk what it can
answer ("does a package under `plugins/` call itself this?"), using the same two-level scan as
`discover_local`, and only a name nothing claims goes to the registry. Otherwise, in a full checkout,
`plugin add @matatbread/matbot-edit-session` would install a *published copy of code already on disk*: a
second package, free to drift to another version, hiding the source you are working on.

**`plugin add` installs an npm plugin by its name, and nothing else.** A `@<range>` suffix, a tarball and
a git URL are refused, with a note saying what to do instead. Which version of a package a project
carries is the project's decision, made with its own package manager; then `plugin add <name>`, or
`plugin reload <name>` to run a version installed in place of one already loaded.

Before installing anything, `add` reads the package's manifest (from the copy already installed, or else
from the registry with `npm view`, so the project's `.npmrc` applies) and refuses a package whose
keywords don't include `matbot-plugin-node`, exactly as the http route does. The plugin tool installs plugins,
and a plugin's own npm dependencies come with it. A package the project already has installed is used
as it is, with no package manager run. One the project declares but hasn't installed is refused, as is
any install into a project with no `package.json` to record it in.

**What gets written to `matbot.yaml`.** The same reasoning works the other way when a plugin is
*recorded*. `plugin add` writes the package name, not the path it was given, whenever that name leads
back to the directory you just approved. A name works both in a checkout and in an installed deployment;
a path only works in one working copy. A plugin the name can't reach (one under `.compiled-plugins/`, or
in a sibling checkout via `../`) keeps its path.

Two rules complete the picture:

- **A plugin is always a package**, never raw source without a manifest, because the keywords that make it a
  plugin live in the manifest.
- **A bare import of a host singleton always means the host's copy.** `plugin-api` and `core` always
  resolve to the host's own copy, never to a second one fetched or installed alongside it. matbot's own
  version often exists on no registry at all, so a package manager could never be asked for it.

That second guarantee is a **link**, not a resolver rule: the two singletons are symlinked into
`.plugins/node_modules`, pointing at the host's own directories. It is the disk's version of the browser
bundle's import map. It has to be something on disk because everything that resolves from inside the
cache has to agree (the ESM resolver, `createRequire`, tsc), and a module hook answers only the first. (One
does, for a plugin npm installed with a copy of its own: `singleton-hooks.js`, see
[duplicate-singletons.md](./duplicate-singletons.md).) Walking up the directory
tree isn't enough either. An installed deployment happens to work (`.plugins/` sits inside a project
whose flat `node_modules/@matatbread/…` is above it), but a pnpm workspace keeps its links inside each
package, so a source checkout's root has no `@matatbread` for the walk to find.

`npm:<name>` asks for the registry explicitly. What's recorded is the bare name, which is what a restart
resolves, so it is refused when something local also answers to that name: the next start would load
that instead of what was installed. A tarball or git URL still counts as npm (nothing at the far end can
be imported until something unpacks or clones it), and `plugin add` refuses it, as above.

### Local plugins and their dependencies

Adding a local plugin (`./my-plugin`, or any path that leads to a package) installs the **`dependencies`
declared in its own `package.json`**, so a plugin can wrap a third-party module.

Here is what `plugin add` does:

1. It works out the full set of packages to install, including indirect ones, and lists them in the same
   approval prompt it shows for the plugin.
2. If you approve, it installs exactly that set with npm, using `--ignore-scripts` (so installing runs
   no code) and `--omit=peer` (so the host's `plugin-api` and `core` are *linked* to the host's own
   copies rather than fetched from a registry as a second version).
3. If you decline, nothing is installed and no lockfile is left behind. If the install fails, it undoes
   what it wrote.

matbot only does this on **empty ground**: a plugin directory with no `node_modules` and no lockfile.
That's because `npm ci` deletes `node_modules` before installing, and planning an install rewrites the
lockfile, and neither is matbot's to replace in someone else's plugin. A directory you have installed
into yourself is yours. If it already has every declared dependency, it is used as it is; otherwise
`add` refuses, naming what is missing and the command to finish the install with. That command leaves out devDependencies; if you are the plugin's
developer, leave out its `--omit=dev`, or npm also removes the devDependencies you already have.

Only registry version ranges are handed to npm. A manifest using `workspace:`, `catalog:`, `link:`,
`file:` or a URL as a range is left **entirely** alone, because those say "something already resolves
me" (which is what every plugin inside this repo looks like). `plugin add` says so, rather than
half-installing it.

### The http route

`add` accepts an `https://` URL, or a `github:owner/repo[/sub][#ref]` shorthand for one. The URL **must
lead to a `package.json` with a `name`**: either the URL itself, a directory containing one, or a code
file whose `package.json` sits *directly* beside it. If there's none, that is an error; matbot doesn't
invent a name.

Fetched code is kept in a `.plugins/` cache next to `matbot.yaml`. matbot writes there and the model can
only read it, and it is kept separate from the read-write `.data/` tree.

**Node drives the fetching, one import at a time.** Only the manifest and the entry module are fetched up
front. Each further import is fetched when Node actually resolves it, by a module hook that maps the
importing file back to where it came from. So imports that no scan of the source could predict all work:
a **dynamic `import(variable)`**, a **root-relative** `/ms@2.1.3/…` specifier, and an **absolute URL
import**. `import.meta.url` is still a `file:` URL, so `createRequire`, `fileURLToPath` and reading a
sibling file behave normally, and the cached tree stays a real package the model can read.

The hooks have to answer synchronously, so each fetch runs on a worker the hook waits for. That is why
a matbot process can't fetch a plugin from itself. While it waits the process does nothing else, so every
fetch has a time limit (30 seconds per request: `createAcquirer`'s `fetchTimeoutMs`, which the CLI reads
from `MATBOT_FETCH_TIMEOUT_MS`), and an origin that never answers fails the import rather than hanging.

**The cached tree is the cache.** A file already fetched is read from disk and never fetched again, so a
restart makes no requests at all and works offline. The trade-off is deliberate: a restart never picks
up changed upstream source. `refresh` is the one way to do that. It clears the plugin's cached source,
so the manifest and every file come from upstream again, which is also how a moved entry or a renamed
package is noticed.

**A refresh replaces the fetched files, not the installed dependencies.** Dependencies installed into the
plugin's cache directory (below) stay. If the refreshed manifest declares a new one, you get the same
install offer `add` makes. (Refresh used to remove them, which made it impossible to refresh any fetched
plugin with a dependency.) The old source is set aside rather than deleted, so if the refreshed copy
fails to load, the working copy is restored and loaded instead. A failed reload changes nothing.

**Removing a plugin takes its cache with it.** `plugin remove` deletes the plugin's source, the
dependencies installed into it, any set-aside copy and its name link. All of those are matbot's own and
can be worked out from the config entry, unless another configured plugin's files, or a provider's
`module:`, live in the same directory. So a removed plugin can no longer be imported by name, and
`discover_local` (which lists what is cached) no longer shows it.

What `add` changed in the *project* is a different matter: an npm package it installed, or the
`node_modules` and lockfile created for a local plugin's dependencies. Nothing there records who put it
there, so `add` notes what it creates as it creates it (in `.plugins/.installs/`), and `remove` offers to
undo exactly that. A package the project had already declared is never touched.

**This route fetches the plugin's own files. Its dependencies arrive one of these ways.** A bare import
is looked up in the plugin's cache directory first, then in the host, so:

- a third-party dependency declared in its `package.json` is **installed into its cache directory** with
  npm, planned from the manifest before anything loads. `add` lists every package (indirect ones
  included) in the approval for the plugin itself. A `refresh` whose new copy declares a new dependency
  offers it before loading that copy, and if you decline, the working copy is restored;
- a third-party dependency can instead be written as a **URL import**, fetched when needed and cached
  under its URL (below). That is the one form that also works in the browser, where nothing can be
  installed;
- a dependency on **another matbot plugin** is met by adding that plugin to `plugins:` as well. One
  declared in the manifest but present nowhere is reported at startup;
- an import that resolves nowhere fails, naming both the specifier *and* the importing file, because the
  resolution really happened rather than being predicted.

#### Boundaries worth knowing before you hit them

- **Any source CDN works, including ones that rewrite imports.** jsdelivr and unpkg serve source with bare
  imports intact; esm.sh rewrites them to root-relative paths. Both work (the second used to be silently
  dropped).
- **A URL import keeps its URL.** The module isn't copied into the plugin's tree as a file. Node loads it
  under its own URL (the one that answered, after any redirect), so its imports resolve as a browser would
  resolve them, and its `import.meta.url` is that URL on both platforms. It is cached under
  `.plugins/.urls/`, by hash. Its bare imports are looked up from the cache, so they reach the host
  singletons and other fetched plugins, just as a bare import from your own files does. Pinning a version
  is still wise (an unpinned URL is cached as whatever it first answered with), but it is no longer needed
  to make one load.
- **`import.meta.url` is a file path only for a Node-only plugin's own files.** In the browser your module
  is a `blob:` URL, so a cross-runtime plugin must not read anything relative to it. Declared `files` are
  for the Node route.
- **ESM only.** A CommonJS dependency reached by URL won't load. jsdelivr's default paths serve CommonJS
  for many packages; `/+esm` and esm.sh are the ESM forms.
- **A URL import is fetched at exactly that URL**, as a browser would fetch it. Your plugin's own `./x.js`
  may be served as `x.ts` and is found either way, but a URL isn't guessed at, and a miss names the `.ts`
  URL to write instead.
- **A fetched plugin's own file is never imported by its URL.** Its files load as `file:` modules, so the
  same file under its URL would be a second copy with its own module state. That import is refused, naming
  the form that reaches the single copy: a relative path from inside that plugin, or its package name from
  another.
- **A tarball or git URL is not this route.** It belongs to a package manager, and `plugin add` refuses it.
- **Hot reload doesn't cross a hard dependency.** To pick up changes in a dependency's code, reload the
  plugin that *depends on it*, not the dependency itself. See [architecture](design/architecture.md).

---

## Open-registry augmentation

This is matbot's most distinctive API idea, and the one thing worth learning before anything else:
**six different extension points all use the same technique.** Learn it once and you can read all six.

### The problem it solves

matbot's core needs to know the *types* of things plugins add (a service's interface, a tool's result,
a notification's shape), but the core can't know about plugins that haven't been written yet. If every
new plugin needed a change to `plugin-api`, the core wouldn't really be open.

### How it works

Each extension point is an empty (or nearly empty) interface in `plugin-api`. Your package *adds a key to
it* with `declare module`:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices { Analytics?: Analytics }
}
```

TypeScript merges every declaration of an interface across the whole program, so the interface ends up
holding every loaded plugin's contribution. `plugin-api` itself never changes and never needs to know
your package exists. Helper types then work out the real shapes from the merged interface.

These are the six:

| Registry | Key is | You add | So that |
|---|---|---|---|
| `MatbotServices` | an **interface name** | `Foo?: Foo` | your service is reachable as `services.Foo`, `?` marking that it may be absent |
| `ToolContracts` | a **tool name** | `ToolContract<Result, Params>` arms | `await tool.your_tool(params)` narrows its result, and the wire description is derived |
| `Notifications` | `<package-name>#<InterfaceName>` | your notification shape | `notify`/`consume` are typed and your `kind` cannot collide |
| `MarkerData` | a **marker creator** | your `data` shape | `Marker<'your-creator'>` reads/writes typed |
| `ProviderMeta` | your **package's namespace** | e.g. `google?: { … }` | core carries provider round-trip state opaquely and never changes when you add some |
| `SessionTypes` | a **tool name** | nothing yourself: your tool's `sessionType(session)` answers, and the checker adds it for one check | a contract reads what a session holds (`session_data`'s entries by id), and a global function's check sees none of it |

### What follows from it

Four things follow from the technique, and they explain most of the rules about each registry:

- **The key is the identity.** Types are erased at run time, so there's no type information at the
  boundary: the string key *stands in* for the type. Name it after the thing, never after a role. That
  is why a service's key is its interface name, and why `Notifications` keys include a package name (a
  `kind` is global, and nobody importing it can rename it to avoid a collision).
- **It is open at run time.** A plugin this build never compiled against, or a remote server bridged in,
  can contribute a key. So a `switch` over `Notification['kind']` must always have a `default`, and
  exhaustiveness checking over these registries can't be trusted the way it can for a closed union.
- **Absence is a type, not an error.** The `?:` is the whole mechanism by which "this may not be loaded"
  reaches the code using it. Handle it by doing without (`if (!services.Analytics) return;`), and never
  by loading the missing plugin yourself.
- **Unregistered means loose, not broken.** An unknown tool name gives `unknown`, and an unregistered
  marker creator gives `data: unknown`. The base types stay permissive so everything still type-checks.

Each of the six has specifics of its own, covered on its own page. This is the shared shape underneath.

### The same technique, one level down: result shapes

A key in a registry is added by *merging*, so it can only be declared once. That has a consequence
worth knowing before you try to override a built-in tool: you **can't** replace an existing
`ToolContracts` entry. Declaring your own gives `TS2717: Subsequent property declarations must have the
same type`. Declaring nothing leaves you advertising a shape you don't return, which is worse than saying
nothing, because an unregistered tool at least resolves to `unknown` and makes the caller check.

So a built-in tool's result is a **named, exported interface**, and you extend that shape instead of the
registry:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface LoadedPluginSummary { managedBy?: 'personal' | 'shipped' }
}
```

`ToolContracts['plugin']` now carries your field everywhere it is read (`toolResult`, the `tool` proxy
that generated code calls, and the description the model sees), while a field nobody declared is still
rejected. It is an extension point, not a hole. `@matatbread/matbot-storage-google-drive` does exactly
this, to mark each plugin as Drive-synced or local.

The same constraint is why a tool whose implementation each host builds (`plugin` and `provider`, which
core makes over each host's own `ExtraPlugins` and `ProviderAdmin`) declares one shared union of entries
in `plugin-api`, rather than one declaration per host. Two declarations of one key differ as soon as the
implementations do, and the one that survives is whichever the compiler happened to see first.
`buildMatbotToolsDts` reports any such clash it finds rather than silently picking a winner.

### The generated types describe what is loaded

The generated `.d.ts` declares the **tools actually registered**, not the source tree it scanned. The
scan starts from `plugin-api`, from `core` (whose own tools no plugin owns) and from each loaded plugin,
then adds every plugin in the monorepo's `plugins/` tree. (That is the only view available to a caller
with nothing loaded, such as the web bundle's build.) So the scan covers *more* than is loaded. A scanned
package may supply a tool's **contract**, but only the registry says the tool **exists**.

Without that filter, a code generator would write `await tool.telegram_send({ text })` against a telegram
frontend nobody loaded. It would type-check cleanly and then throw `Tool "telegram_send" is not
registered` at run time, and no repair pass could fix it, because the code is correct against the types
it was shown. If you write your own generator, type it from `ToolTypeIndex`, which passes the live names
for you.
