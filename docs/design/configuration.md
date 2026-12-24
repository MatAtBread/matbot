# Configuration and data

Why default plugin settings are a read-only layer under stored settings, and how matbot's data directory is laid out. For using them, see [Getting started](../GETTING-STARTED.md#default-plugin-settings). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Default plugin settings

`default_settings:` in `matbot.yaml` (`BrowserConfig.defaultSettings` in the browser) is a **read-only
floor** under `services.settings()`, keyed by plugin NAME — the settings namespace — and installed by
the host at boot through `assembleMachine`'s `defaultSettings` option. It exists so a project can ship an opinionated install
without a wrapper package per plugin: identity is loader-derived from the package name, so wrapping a
plugin to initialise it MOVES its settings namespace to the wrapper, orphaning what the install already
stored and colliding on every tool name if both load.

**One rule: reads are layered, writes are not.** `get` returns the stored key if present (`in`, so a
stored `null` is an override), else the install default, else `undefined` — which lands *above* a
plugin's own `?? codeDefault`, so config beats code with no plugin change. The CAS `update` path reads
the stored document only, so `set` persists exactly the key it was given. Seeding — at install or on
first write — was rejected: the first makes a later yaml edit silently dead, the second makes whether
an edit works depend on unrelated write history, and both write a per-principal document for what is
install-wide configuration. `delete` therefore means "revert to the configured default", which is what
every existing `clear` action already meant.

Merging is per **key**; a value is opaque (the only addressable unit `PluginSettings` has, and deep
merge has no bounded semantics). No `${NAME}` resolution — secrets are the Vault's, and resolving at
`get` time would give the settings facade a Vault dependency. The default permission policy is the one
reader that combines the two more finely, and does it itself rather than through the facade (see
*Permission gates*: a gate's answers combine scope by scope).

**The defaults are consulted INSIDE `makePluginSettings`, not passed to it.** A parameter is a thing a
call site forgets with no error and no symptom, and one already would: the web bundle builds its own
facade over a concrete backend (`apps/web-bundle/src/extra-plugins.ts`) to pin its plugin list across a
`StorageBackend` swap. Same reasoning as
the barrier living inside `machineBusy`.

**The one silent failure is a key naming no loaded plugin** (the name is loader-derived and need not
match the specifier in `plugins:`), so `assembleMachine`'s `loaded()` warns for unmatched keys once the loaded set is known;
reserved dunder namespaces are exempt, not being plugins. Nothing distinguishes a defaulted read from a
stored one — a `*_config get` action reports what is *in effect*, not what is pinned.

**Deliberately no tooling to author a default.** The write path for a runtime actor is the override,
which is CAS'd, per-principal and notifiable; authoring the floor is installation authoring, and a tool
for it would be a second way to do one thing, with restart semantics and no CAS. Which file holds it is
a host concern by construction — core takes a map, never a path — so a second location stays a ~10-line
host change. `extends:` is NOT that mechanism today: the CLI chdirs to the base's directory and takes
its own config path from there, so a shared base becomes the project (`.data`, `.env`, and every yaml write land there).


## Data layout

**A plugin never derives a directory; the host hands it two.** `projectDir` is where the host resolves
packages and relative plugin specifiers from — a plugin writing code for the host to load (a compiled
skill), typing against what is installed, or telling a user where to install a package uses it. `dataDir`
is where plugins keep state on disk — a storage backend's files, a sandbox's mount. Both are optional
`MatbotMachine` members, absent in a browser; a plugin that needs one degrades without it. Nothing is
derived from a config file's location, the working directory or a fixed name: that is a host's layout,
and what follows is the CLI's.

The CLI's: `projectDir` is the directory holding `matbot.yaml`, and `dataDir` is `.data/` beside it —
all runtime state, never in source:

```
.data/
  sessions/, settings/, skills/, triggers/, schedules/
  knowledge/, bash-cwd/, files/
```

`.data/` is gitignored. Plugins may add subdirectories. Other storage providers (e.g. SQLite) differ.
The CLI publishes the config it booted with as `MATBOT_CONFIG`, beside `IS_SUB_AGENT` and
`MATBOT_PRINCIPAL` — the command-line contract `background-jobs-node` starts a job with.

**`.plugins/`** (the CLI's) — fetched remote-module cache, **separate** from `.data/`. `.data/` is LLM read-write runtime state; `.plugins/` is matbot-writes / LLM-reads-only (mounted read-only into docker-bash). Never relocate it. Gitignored. It holds remote *plugins* — and only those: a `tool_function` body cannot import a URL (see *Module access from a `tool_function`*). One cache, because a second fetch-and-materialise directory is the thing that drifts — and the contract is unchanged either way: matbot writes it, the model only reads it. A dot-directory in there is matbot's own bookkeeping rather than a mirrored host (`.restore` holds the copy a refresh set aside, so a failed reload can put the working one back; `.urls` holds what plugins import by URL, below; `.installs` records what `plugin add` changed in the project, so `remove` takes back only that), which is why the cache scan skips them.

**Two identities in it, by what the thing is.** A plugin's own files are *mirrored*, `.plugins/<host>/<path…>`, and load as `file:` — a package was a file tree before it was served, so the mirror loses nothing, and it is what lets a dependency `plugin add` installs beside it resolve and a Node-only plugin read its files through `import.meta.url`. A module a plugin imports by absolute URL keeps that URL as its identity, as it does in the browser, and is stored by hash under `.urls`. A CDN's URL space is not a file tree — one path is a module and the parent of others, a response redirects, the query is part of the name — and mirroring it turned each of those into a special case of the path mapping (the `ENOTDIR` of issue #89 was the first). Do not route URL imports back into the mirror to make them browsable; a hash is the point.

