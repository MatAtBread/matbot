# Developing for matbot

For plugin authors: the plugin contract, packaging, loading, and the open registries a plugin extends.
For the design principles and hard rules behind these APIs, see [CLAUDE.md](../CLAUDE.md) and the design
pages it indexes.

One page for each kind of plugin:

- [TOOLS.md](TOOLS.md) — writing a tool: multi-action tools, `ToolEvent`, typed results, `ToolContext`,
  declaring a gate. Every first-party contract is in [TOOLS-REFERENCE.md](TOOLS-REFERENCE.md).
- [PROVIDERS.md](PROVIDERS.md) — an LLM adapter.
- [STORAGE.md](STORAGE.md) — a storage backend.
- [FRONTENDS.md](FRONTENDS.md) — a frontend; [SSE-CLIENTS.md](SSE-CLIENTS.md) for a UI of your own over
  the web frontend's HTTP+SSE API.
- [HOOKS.md](HOOKS.md) — pipeline hooks and markers.
- [SERVICES.md](SERVICES.md) — what `setup()` is handed, plugin-to-plugin services, settings, calling an
  LLM, notifications, the knowledge index.
- [MEDIA.md](MEDIA.md) — images, PDFs and audio reaching a model.
- [PER-USER-PLUGINS.md](PER-USER-PLUGINS.md) — multi-user deployments: per-user gating and tool visibility.

Every export a plugin can import is in [API-REFERENCE.md](API-REFERENCE.md). Standing a machine up in a
program of your own is [EMBEDDING.md](EMBEDDING.md).

---

## The plugin contract

Every plugin module must export a named `plugin` constant satisfying `MatbotPluginSpec`
from `@matatbread/matbot-plugin-api`:

```ts
import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  tools:      [myTool],
};
```

A spec carries **no `name`** — identity is loader-established, not the author's to assign.
The loader stamps `name`/`specifier`/`source` onto the spec (deriving the name from
`package.json` on Node, or a CDN URL in the browser) to produce the `MatbotPlugin` that
every consumer sees. So write a `MatbotPluginSpec`; read a `MatbotPlugin`.

The loader also accepts a default export with a `plugin` key, but the named export is
preferred. Declare `@matatbread/matbot-plugin-api` as a **`peerDependency`** (with a
`devDependencies` mirror) — never bundle your own copy. See *Dependencies* below for the
full rule.

### `MatbotPluginSpec` fields

| Field | Type | Purpose |
|---|---|---|
| `apiVersion` | `string` | The contract version this plugin targets, as `major.minor`. Set it to `PLUGIN_API_VERSION` and it stays right for free. The major must match the runtime's exactly (a mismatch is a hard load failure); a *newer* minor than the runtime warns and loads. |
| `manifest` | `PluginManifest` | Optional metadata: `description?` and the `config?` keys this plugin reads |
| `tools` | `readonly Tool[]` | Tool implementations to register |
| `provider` | `ProviderAdapterFactory` | A single LLM adapter factory (`(config) => ProviderAdapter`) |
| `storageBackend` | `{ open?(dotData: string): Promise<StorageBackend>; openAt?(at: StorageLocation): Promise<StorageBackend> }` | Storage backend; `open()` runs before any `setup()`. `openAt({ location })` opens another store of this kind (a backup, the far side of a copy) and registers nothing |
| `setup` | `(services: MatbotMachine) => Promise<void>` | Called once after all plugins are registered. The argument is the whole machine — registry services *and* the fixed runtime; see *Services available in `setup()`* |
| `teardown` | `() => Promise<void>` | Called on graceful shutdown |
| `installationMessage` | `() => Promise<string>` | Optional message shown to the user on install |

### Package layout

```jsonc
// package.json
{
  "name": "@you/matbot-my-plugin",   // canonical identity — the loader stamps this onto the plugin
  "type": "module",
  "matbotRuntime": ["node", "browser"], // runtimes this plugin supports (see below)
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

The plugin's **identity is its `package.json` `name`** — the loader derives it and stamps it onto
the spec (the author never sets `name`). That name is the canonical handle for `remove`/`reload`.

### Dependencies: `peerDependencies` vs `dependencies` vs `devDependencies`

In matbot, dependency placement is **load-bearing, not cosmetic**. Get it wrong and you either
duplicate a host singleton (subtle, dangerous) or make a package manager try to install a package
your code never imports (a hard install failure when that package isn't published). Place every
dependency by this rule:

**`peerDependencies` — the host-provided singleton.** `@matatbread/matbot-plugin-api` is supplied by
the host (the CLI, the browser bundle) as **exactly one shared instance**. A plugin must bind to *that*
instance — never bundle its own copy. (No plugin depends on `@matatbread/matbot-core` at all: what a
plugin needs of the machine is on what `setup()` is handed. A plugin's own tests may take it as a
`devDependency` to stand a machine up.) A second copy
breaks `instanceof`, the ambient principal carrier, shared registry state, and `declare module`
augmentation — all of which depend on object/type identity being shared across the whole process.
Declaring it as a peer says "I need this; the host provides it," so the package manager won't
install a duplicate into your plugin's tree. **Always mirror the peer in `devDependencies`** too —
peers are not installed for you, so the mirror is what lets the plugin typecheck, test, and run
standalone during development.

**`dependencies` — real runtime libraries you import.** Third-party npm packages whose *values* you
import and call at runtime (a parser, a client library), plus any first-party matbot package you
depend on **by construction** — the *specialization* relationship from
[services](design/services.md), where your plugin
imports another plugin's runtime code and constructs it (e.g. `background-jobs-node` →
`background-jobs`, `tool-mcp` → `mcp-http`). These are installed into your tree and shipped.

**`devDependencies` — build/dev/type-only, erased at runtime.** `typescript` and `@types/node`; the
peer mirrors above; and — the subtle one — **any matbot package you import only as a type.** Under
`verbatimModuleSyntax` + Node type-stripping, an `import type { SkillManager } from
'@matatbread/matbot-skills'` is *erased entirely* — the package is never loaded at runtime.
Cross-plugin coupling in matbot is usually exactly this shape: you read a peer service through the
registry (`services.SkillManager?.…`, see *Plugin-to-plugin services*) and import its *type* only for
the annotation. So the provider package is a **devDependency, not a runtime dependency.** Listing it
under `dependencies` makes a packed/published tarball try to install it from the registry — and 404
if it isn't published — for a package your code never imports.

**Litmus test for a first-party (`@matatbread/*`) dependency:**

| Question | Bucket |
|---|---|
| Is it `plugin-api`? | `peerDependencies` **+** `devDependencies` mirror |
| Is it `core` or a `host-*` package? | never a runtime dependency of a plugin (`devDependencies`, for a test only) |
| Do you `import` a **value** from it and use it at runtime (construct/call)? | `dependencies` |
| Do you `import type` from it only (runtime coupling is via `services.X`)? | `devDependencies` |
| You don't reference it at all? | remove it |

The first-party packages in this repo follow exactly this: `plugin-api` is a peer everywhere;
`background-jobs-node` keeps `background-jobs` in `dependencies`; `frontend-web`, `cognition`, and `web-principal-user`
keep their type-only `@matatbread/*` imports in `devDependencies`.

### Declaring supported runtimes (`matbotRuntime`)

`matbotRuntime` in `package.json` declares which environments a plugin runs in — `["node"]`,
`["browser"]`, or `["node","browser"]` — and it is **what makes a package a plugin**. The loader reads it
**before importing**: a plugin whose declared runtimes exclude the host is skipped without ever
evaluating its top-level code — the only safe path for, e.g., a Node-only plugin reached from the
browser — and a package that declares none is refused the same way, as not a plugin (since 0.5.0; it was
imported on trust before). `discover_local` passes over such a package without importing it, and `plugin
add` refuses one on every route. So a package of shared helpers that sits beside the plugins simply
omits the field. Declare it
honestly — a plugin that touches `node:*` must not claim `browser`. (This is also why a `*-node` package
and its cross-runtime base differ only by this field plus their imports.)

---

## Loading plugins

> **Security note:** plugins won't install unless the user explicitly confirms via the
> current UI. This prevents remote actors from adding plugins without the user's consent.

### Via the LLM

```
Add the local plugin called background-jobs
Add the plugin from npm called @somecooldude/superbot
Add the plugin from the github repo SomeCoolDude/MyLatestMatbotPlugin
```

### Via `matbot.yaml`

```yaml
plugins:
  - @matatbread/matbot-tool-bash          # npm package
  - ./my-plugin                           # local package directory
  - ./my-plugin/src/index.ts              # explicit entry point
```

### Via the `plugin` tool at runtime

```
plugin({ action: 'add',            specifier: '@matatbread/matbot-tool-bash' })
plugin({ action: 'remove',         specifier: '@matatbread/matbot-tool-bash' })  // address by package name
plugin({ action: 'reload',         specifier: '@matatbread/matbot-tool-bash' })  // re-import from disk
plugin({ action: 'refresh',        specifier: '@matatbread/matbot-tool-bash' })  // fetch again, then reload
plugin({ action: 'list' })                                                       // configured + loaded, with matbotRuntime
plugin({ action: 'discover_local' })                                             // scan plugins + the .plugins cache
plugin({ action: 'store-key',      key: 'SOME_API_KEY' })                        // supply a missing secret (value entered out-of-band)
```

Plugins are hot-loaded immediately — no restart needed. **Address an installed plugin by its
canonical `package.json` name** (preferred) or its exact `matbot.yaml`/config entry — never the
resolved `file://` path or per-load `blob:` URL. `reload` re-imports a plugin (and, with the Node
resolve hook installed, the first-party modules it imports) from disk to pick up code changes; see
*Plugin hot-reload* in [architecture](design/architecture.md) for the freshness mechanism and its caveats.

### Three routes in

A plugin specifier takes one of three routes, and each hands resolution to whoever already owns it —
matbot writes none of the three resolvers. Which one runs is decided by what the specifier *is*:

| Route | What it is | Resolved by |
|---|---|---|
| **local** | a path, or a bare name the disk already answers | the **filesystem** — already an answer |
| **npm** | a package name nothing local claims, or an explicit `npm:<name>` | the **package manager** — `^1.2.3` is a *question*: constraint solving, a registry, a lockfile |
| **http** | an `http(s)://` URL, or `github:owner/repo[/sub][#ref]` | the **URL itself** — nothing to resolve but a fetch |

**A bare name is local if anything here declares it.** Not if a *path* of that shape exists — that is a
coincidence, and in a checkout it never happens: `@matatbread/matbot-edit-session` is
`plugins/edit-session`. So the disk is asked what it can answer — "does a package under `plugins/` call
itself this?" — over the same two-deep root `discover_local` scans, and only an unclaimed name is a
registry question. Otherwise `plugin add @matatbread/matbot-edit-session` in a full checkout would install
a *published copy of code already on disk*: a second package, free to skew in version, shadowing the source
being worked on.

**`plugin add` installs an npm plugin by its name, and nothing else.** A `@<range>` suffix, a tarball and a
git URL are refused, saying what to do instead: which copy of a package a project carries is the project's
decision, made with its own package manager — then `plugin add <name>`, or `plugin reload <name>` to run a
version installed in place of one already loaded. Before anything is installed, `add` reads the manifest the
name stands for — the copy already installed, else the registry's (`npm view`, so the project's `.npmrc`
applies) — and refuses one without `matbotRuntime` including `node`, exactly as the http route does: the
plugin tool installs plugins, and a plugin's own npm dependencies come with it. A package the project
already has installed is configured as it is, with no package manager run; one it declares but has not
installed, or a project with no `package.json` for the install to be recorded in, is refused.

The same fact runs the other way when a plugin is **recorded**: `plugin add` writes the canonical package
name, not the path it was given, whenever that name resolves back to the directory just approved. The name
works in a checkout and in an installed deployment; a path works in one working copy. A plugin the name
cannot reach — under `.compiled-plugins/`, in a sibling checkout via `../` — keeps its path.

Two rules close the model. **A plugin is always a package**: never raw source without a manifest, because
matbot's own fields (`matbotRuntime`) live there. And **a bare specifier means host-provided** — the
singletons `plugin-api` and `core` always resolve to the host's own copy, never to a second one fetched
or installed alongside. matbot's version routinely exists on no registry, so a package manager could
never be asked to supply it.

That guarantee is a **link**, not a resolver rule: the two singletons are symlinked into
`.plugins/node_modules` pointing at the host's own directories, which is the disk's version of the browser
bundle's import map. It has to be something on disk, because everything that resolves from inside the cache
must agree — the ESM resolver, `createRequire`, tsc — and because there is no anchor a module hook could use
instead: `apps/cli` depends on `core`, not on `plugin-api`. Walking up is not enough either. An installed
deployment happens to work (`.plugins/` sits under a project whose flat `node_modules/@matatbread/…` is
above it); a pnpm workspace keeps its links inside each package, so a source checkout's root has no
`@matatbread` for the walk to find.

`npm:<name>` asks for the registry explicitly. What is recorded is the bare name, which is what a restart
resolves, so it is refused when something local also answers to that name — the next start would load that
instead of what was installed. A tarball or git URL still classifies as npm — nothing is importable at the far end until something unpacks or clones it — and
`plugin add` refuses it, as above.

### Local plugins and their dependencies

Adding a local plugin (`./my-plugin`, or any path resolving to a package) installs the **`dependencies`
its own package.json declares**, so a plugin may wrap a third-party module. `plugin add` resolves them
first and lists the resolved set — transitives included — in the same approval it asks for the install,
then installs exactly that with npm (`--ignore-scripts`, and `--omit=peer` so the host's
`plugin-api`/`core` are *linked* to the host's own copies rather than fetched from a registry as a second
version). Declining installs nothing and leaves no lockfile, and an install that fails takes back what it
wrote.

That is done only on **empty ground** — a plugin directory with no `node_modules` and no lockfile — because
`npm ci` deletes a `node_modules` before installing and resolving a plan rewrites a lockfile, and neither is
matbot's to replace in someone's plugin. A directory the author has installed into is theirs: if it has every
declared dependency it is used as it is, and otherwise `add` refuses, naming what is missing and the command
to finish the install with.

Only registry ranges are handed to npm. A manifest carrying `workspace:`, `catalog:`, `link:`, `file:` or
a URL range is left **entirely** alone — those say "something already resolves me", which is what every
plugin inside this repo looks like — and `plugin add` says so rather than half-installing it.

### The http route

`add` accepts an `https://` URL or a `github:owner/repo[/sub][#ref]` shorthand for one. The install
**must resolve a `package.json` with a `name`** — the URL itself, a directory containing one, or a code
entry whose `package.json` is its *direct* sibling; absence is a hard error (no munged "index" names).
Fetched code is mirrored under a matbot-writes / LLM-reads-only `.plugins/` cache next to `matbot.yaml`
(kept separate from the read-write `.data/` tree).

**Node drives the module graph, fetching as it resolves.** Only the manifest and the entry are fetched up
front; each further import is fetched when Node actually resolves it, by a module hook that maps the
importing file back to where it came from. The hooks answer synchronously, in-thread, so the fetch itself
runs on a worker the hook waits on — which is why an origin cannot be served by the very matbot process
fetching from it. While it waits the process runs nothing else, so every fetch is bounded (30 s per request:
`createAcquirer`'s `fetchTimeoutMs`, which the CLI reads from `MATBOT_FETCH_TIMEOUT_MS`) and an origin that never answers fails the import instead. So a **dynamic `import(variable)`**, a **root-relative**
`/ms@2.1.3/…` specifier and an **absolute URL import** all work — none of which a scan of the source ahead
of time can see. `import.meta.url` is still a `file:` URL, so `createRequire`, `fileURLToPath` and reading
a sibling file behave normally, and the tree stays a real package the model can read.

**That tree is the cache.** A file already mirrored is read from disk and never re-fetched, so a restart
makes no requests at all and works with no network. The trade is deliberate: a restart never picks up
changed upstream source. `refresh` is the one path that does — it evicts
the plugin's cached source, so the manifest and every file come from upstream, which is also how a moved
entry or a renamed package is noticed.

**A refresh drops the fetched half of that subtree, not all of it.** Dependencies installed into the
plugin's cache directory (below) stay, and a refreshed manifest declaring a new one makes the same install
offer `add` does — the fetch used to remove them, which made a refresh impossible for any fetched plugin
with a dependency. The evicted source is set aside rather than deleted, so a refresh whose load then fails
restores the copy that was working and loads that instead: a failed reload is a no-op, not an outage.

**Removing one takes its cache with it.** `plugin remove` deletes the plugin's source, the dependencies
installed into it, a set-aside copy and its name link — all matbot's own, and derivable from the config
entry — unless another configured plugin's files, or a provider's `module:`, live in the same directory. So a removed plugin is no
longer importable by name, and no longer listed by `discover_local`, which lists what is cached. What `add`
changed in the *project* is a different matter: an npm package it installed, or the `node_modules` and
lockfile a local plugin's dependency install created. Nothing there says who put it there, so `add` records
what it created as it creates it (`.plugins/.installs/`), and `remove` offers back exactly that — a package
the project already declared is never touched.

**This route fetches one package's own files; its dependencies come one of three ways.** A bare import
resolves from the plugin's cache directory, then the host, so:

- a third-party dependency its `package.json` declares is **installed into its cache directory** with npm,
  planned from the manifest before anything is loaded — `add` lists every package (transitives included)
  in the approval for the plugin itself, and a `refresh` whose new copy declares a new one offers it
  before loading that copy; declined there, the working copy is restored;
- a third-party dependency can instead be written as a **URL import**, fetched on demand and kept under
  its URL (below) — the one spelling that also works in the browser, where nothing can be installed;
- a dependency on **another matbot plugin** is met by adding that plugin to `plugins:` too, and one
  declared in the manifest but present nowhere is reported at boot;
- an import that resolves nowhere fails naming the specifier *and* the importer, because the resolution
  genuinely happened rather than being predicted.

#### Boundaries worth knowing before you hit them

- **Any source CDN, including the rewriting ones.** jsdelivr and unpkg serve source with bare imports
  intact; esm.sh rewrites them to root-relative paths. Both work — the second used to be silently dropped.
- **A URL import keeps its URL.** The module it names is not mirrored as a file: Node loads it under its
  own URL (the one that answered, after any redirect), so its imports resolve as a browser would resolve
  them and its `import.meta.url` is that URL in both hosts. It is cached under `.plugins/.urls/`, by hash.
  Its bare imports are looked up from the cache, so they reach the host singletons and other fetched
  plugins, as a bare import from your own files does. Pinning a version is still wise — an unpinned URL
  is cached as whatever it first answered with — but it is no longer needed to make one load.
- **`import.meta.url` is a path only for a Node-only plugin's own files.** In the browser your module is
  a `blob:` URL, so a cross-runtime plugin must not read anything relative to it; declared `files` are for
  the Node route.
- **ESM only.** A CommonJS dependency reached by URL will not load. jsdelivr's default paths serve CJS for
  many packages; `/+esm` and esm.sh are the ESM forms.
- **A URL import is fetched at exactly that URL**, as a browser fetches it. Your plugin's own `./x.js` may
  be served as `x.ts` and is found either way; a URL is not guessed at, and a miss names the `.ts` URL to
  write instead.
- **A fetched plugin's own file is never imported by its URL.** Its files load as `file:` modules, so the
  same file under its URL would be a second copy with its own module state. The import is refused, naming
  the one that reaches the single copy: a relative path from inside that plugin, its package name from
  another.
- **A tarball or git URL is not this route** — it is a package manager's, and `plugin add` refuses it.
- **Hot reload does not cross a hard-dependency edge.** To pick up a dependency's code changes, reload the
  *dependent*, not the dependency. Unchanged by any of this, and documented in
[architecture](design/architecture.md).

---

## Open-registry augmentation

matbot's most distinctive API idea, and the one thing worth learning before anything else: **six
different extension points are the same technique.** Learn it once and you can read all six.

Each is an empty (or near-empty) interface in `plugin-api` that your package *adds a key to* via
`declare module`. TypeScript merges declarations across the whole program, so the interface ends up
holding every loaded plugin's contribution — while `plugin-api` itself never changes, and never needs to
know your package exists. Helper types then derive the real shapes from the merged registry.

| Registry | Key is | You add | So that |
|---|---|---|---|
| `MatbotServices` | an **interface name** | `Foo?: Foo` | your service is reachable as `services.Foo`, `?` marking that it may be absent |
| `ToolContracts` | a **tool name** | `ToolContract<Result, Params>` arms | `await tool.your_tool(params)` narrows its result, and the wire description is derived |
| `Notifications` | `<package-name>#<InterfaceName>` | your notification shape | `notify`/`consume` are typed and your `kind` cannot collide |
| `MarkerData` | a **marker creator** | your `data` shape | `Marker<'your-creator'>` reads/writes typed |
| `ProviderMeta` | your **package's namespace** | e.g. `google?: { … }` | core carries provider round-trip state opaquely and never changes when you add some |
| `SessionTypes` | a **tool name** | nothing yourself: your tool's `sessionType(session)` answers, and the checker adds it for one check | a contract reads what a session holds (`session_data`'s entries by id), and a global function's check sees none of it |

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices { Analytics?: Analytics }
}
```

Four properties follow from the technique, and explain most of the per-registry rules:

- **The key is the identity.** There is no runtime type information at the boundary, so the string
  key *is* the type's erasure-time stand-in. Name it after the thing, never after a role — hence
  "the key is the interface name", and `Notifications` qualifying its keys with a package name (a
  `kind` is globally scoped, and an importer cannot rename it out of a collision).
- **It is open at runtime.** A plugin this build never compiled against — or a bridged remote server —
  can contribute a key. So a `switch` over `Notification['kind']` must always `default`, and
  exhaustiveness checking over these registries is unsound, unlike a closed union.
- **Absence is a type, not an error.** `?:` is the entire mechanism by which "this may not be loaded"
  reaches a call site. Degrade (`if (!services.Analytics) return;`); never fall back to loading it.
- **Unregistered means loose, not broken.** An unknown tool name yields `unknown`, an unregistered
  marker creator yields `data: unknown`. The base types stay permissive so the unions still work.

Each of the six declarations carries its own specifics. This is the shared shape underneath.

### The same technique, one level down: result shapes

A registry key is registered by *merging*, so it can only ever be declared once. That has a
consequence worth knowing before you try to override a builtin tool: you **cannot** replace an
existing `ToolContracts` arm. Declaring your own is `TS2717: Subsequent property declarations must
have the same type`, and declaring nothing leaves you advertising a shape you do not return — worse
than saying nothing, because an unregistered tool at least resolves to `unknown` and forces the caller
to narrow.

So a builtin tool's result is a **named, exported interface**, and you extend the shape rather than
the registry:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface LoadedPluginSummary { managedBy?: 'personal' | 'shipped' }
}
```

`ToolContracts['plugin']` now carries your field everywhere it is read — `toolResult`, the `tool`
proxy a generator calls, and the wire description the model sees — while an *undeclared* field is
still rejected. It is an extension point, not a widening hole. `@matatbread/matbot-storage-google-drive`
does exactly this to mark each plugin as Drive-synced or local.

The same constraint is why a tool whose implementation a host builds (`plugin` and `provider`, which
core makes over each host's own `ExtraPlugins`/`ProviderAdmin`) declares a single shared arm-union from
`plugin-api` rather than one declaration apiece: two declarations of one key differ the moment the implementations do, and the
surviving one is whichever the compiler happened to see first. `buildMatbotToolsDts` reports any such
clash it finds rather than silently picking a winner.

The generated dts declares the **live tool registry**, not the source tree it scanned. The scan roots
at `plugin-api`, at `core` (whose own tools no plugin owns) and at each loaded plugin, and then unions a
glob of the monorepo `plugins/` tree onto it — the only view a static caller with no loaded set has,
such as the web bundle's build — so its roots are a *superset* of what is actually loaded. A scanned root may supply a tool's **contract**;
only the registry says the tool **exists**. Without that filter a generator composes
`await tool.telegram_send({ text })` against a telegram frontend nobody loaded, typechecks clean, and
throws `Tool "telegram_send" is not registered` at runtime — which no repair pass can fix, because the
code is correct against the types it was shown. If you write your own generator, type it off
`ToolTypeIndex`, which passes the live names for you.
