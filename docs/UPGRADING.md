# Upgrading

What an installation does before it runs a new version. What changed in the code is in
[CHANGELOG.md](../CHANGELOG.md); this page covers the stored data and the configuration.

## To 1.0.0

1.0.0 no longer converts data that older versions stored in an older format. Before you start 1.0.0,
**run 0.6.2 once**, with the same plugins and the same data. It converts everything 1.0.0 can no longer
read:

- It converts the permission answers stored by core, http, mcp, mcp-http, function-runner-node,
  gate-fs-node and telegram to the current subject format. It also migrates function-tools' grants.
- It migrates any permission answer stored in the format before scopes (a list, or `true`, straight
  under the gate id). It warns about any such answer in `default_settings:`, which you rewrite yourself:
  1.0.0 treats it as no answer and leaves it in place.

Moving from 0.6.0 or 0.6.1 to 0.6.2 changes nothing an installation configures. A plugin of your own that
asks a gate must name its subject's parts instead of passing a string (see 0.6.2 in
[CHANGELOG-v0.6.md](CHANGELOG-v0.6.md)). Then:

- **Remove `@matatbread/matbot-more-panels` from `plugins:`.** The Functions panel now comes with
  function-tools and the store panels with tool-store.
- **background-jobs** no longer warns about schedules left from `matbot-tool-background`. Move them by
  following [its README](../plugins/background-jobs/README.md).
- **A plugin says it is one in its `keywords`**: `matbot-plugin-node`, `matbot-plugin-browser` or both, for
  where it runs. `matbotRuntime` is no longer read, so a plugin with only that is refused, and listed as failed
  with this reason. Install the version of it made for 1.0.0; in one of your own, replace the field with the
  keywords.
- **Compile a compiled skill again**, or add `"keywords": ["matbot-plugin-node"]` to the `package.json`
  in its directory under `.compiled-plugins/`, for the same reason.
- **`matbot install <package>` is retired**, and now stops with advice instead. A script that used it asks
  matbot for the plugin: `plugin add` installs it, records it in `plugins:` and loads it.

An embedder or plugin author upgrading code should read the *Breaking changes* in
[CHANGELOG.md](../CHANGELOG.md): `plugin-api/host` is gone, `providers-base` and `storage-base` are
`plugin-api`'s subpaths (no plugin depends on `core`), core's and host-node's roots are smaller, and
`MatbotRuntime` loses `get`, `files` and `complete`. A plugin must also take `^1.0.0` as its peer range for
`plugin-api`, have the keywords above, and declare `apiVersion: PLUGIN_API_VERSION` rather than a literal: 1.0.0 refuses a plugin
declaring `0.x`.

## To 0.5.0

0.5.0 removed code that migrated old data in place. Two kinds of stored data written by much older
versions are no longer read:

- **A SQLite database created before 0.4.4.** Before 0.4.4 a namespace's table name was derived by
  replacing every character outside `[A-Za-z0-9]` with `_` (so `profile-registry` was stored as
  `profile_registry_store`); only a namespace whose name has such a character is affected. Any 0.4.x from
  0.4.4 renames the table the first time its namespace is opened, so start the install once with matbot
  **>=0.4.4 <0.5.0** and the same plugins before upgrading. Opened directly by 0.5.0, an affected
  namespace looks empty, and the old table is left untouched in the file.
- **A file stored before 0.2.4 without a name** (a UUID id). Its `<id>.meta.json` has an `id` field and no
  `dataFile`, and its data is at `<id>.data`. No version of matbot rewrites these: to keep one, add
  `"dataFile": "<id>.data"` to its sidecar — a task any model with `bash` or Node file access can do.

The full list of removals is in [CHANGELOG-v0.5.md](CHANGELOG-v0.5.md).
