# @matatbread/matbot-host-node

What a Node application needs to embed [matbot](https://github.com/MatAtBread/matbot) that
`@matatbread/matbot-core` cannot hold, because it uses Node APIs and core must also run in a browser. Not a
plugin: an application building a machine with `assembleMachine` imports these and passes them in. Nothing
here assumes a config file, a directory layout or how plugins are acquired; each takes the path or
directory it works on.

**`@matatbread/matbot-host-node/register`** — start the application with
`node --import @matatbread/matbot-host-node/register app.ts`. It registers the module hooks:

- matbot's packages are published as TypeScript source, so a `.js` import resolves to the `.ts` file, and
  types are stripped under `node_modules` too, where Node refuses to (**`/typescript-hooks`**);
- a plugin fetched over http has its imports fetched as Node resolves them, into its cache — idle until a
  plugin has been fetched (**`/fetch-hooks`**);
- a plugin with its own copy of plugin-api, of the host's major version, is given the host's
  (**`/singleton-hooks`**);
- a reloaded plugin re-evaluates everything it imports, not only its entry module: core stamps the entry
  `?mbfresh=…` and the hook carries the stamp down, stopping at core and plugin-api, whose identity must
  stay single (**`/freshness-hooks`**).

A host with hooks of its own registers them from their subpaths around its own: TypeScript underneath,
freshness on top.

**`@matatbread/matbot-host-node`**:

- `installCarriers(principal?)` — `AsyncLocalStorage` carriers, so concurrent requests and turns each keep
  their own principal and token accounting, and the process's own principal when one is given. Install
  them before anything reads one, then `runAs(principal, …)` at each entry point (a request handler, a
  message).
- `createHost({ projectDir, dataDir?, workdir?, isSubAgent?, acquire?, resolver? })` — what
  `assembleMachine` takes as `host`. A plugin loads from a path (relative to `projectDir`) or a package
  installed where `projectDir` resolves; nothing is fetched or installed unless `acquire` says how. A first
  load imports a plugin as it is; loading it again after unloading it re-evaluates it.
- `loadPluginsWithDescriptions`, `readPluginMeta` — load plugins with their package descriptions, and read
  a package's matbot metadata, for a host loading plugins its own way.
- `findDuplicateSingletons`, `describeDuplicateSingleton` — find a second copy of a matbot singleton package that was
  imported (with the module hooks; without them, one that would be resolved),
  from the plugins, the config directory and, given `appDir`, the application's own dependencies.

**`@matatbread/matbot-host-node/fetch`** — acquiring plugins, for a host that adds them at run time:

- `createAcquirer({ projectDir, cacheDir, appDir? })` — `acquire` (for `createHost`), `acquireAll`, `locate`
  (for the resolver) and `resolves`. A specifier is a path, a package installed where `projectDir` or
  `appDir` resolves it, or a plugin fetched over http (`https://…`, `github:owner/repo/path`) into
  `cacheDir`, with its declared dependencies installed there. Nothing here reads a configuration file.
- `classifySpecifier`, `materializeRemote`, `releaseRemote`, the provisioning functions and the rest —
  what the matbot CLI's `plugin` tool builds `add`, `remove` and `reload` from.

```ts
const acquirer = createAcquirer({ projectDir, cacheDir: path.join(projectDir, '.plugins') });
assembleMachine({ …, host: createHost({ projectDir, acquire: acquirer.acquire, resolver: { locate: acquirer.locate } }) });
```

The vault is the application's: core's `VaultImpl` holds secrets in memory, and where they come from — an
environment, a secret store, a remote service — is the application's choice. Storage is a plugin's:
`@matatbread/matbot-storage-filesystem` exports `FilesystemStorageBackend` for a host to boot on, and
`MemoryStorageBackend` (`@matatbread/matbot-plugin-api/storage-base`) persists nothing.
