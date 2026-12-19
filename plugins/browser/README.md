# @matatbread/matbot-browser

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Browser-native building blocks: an IndexedDB `Store`, an OPFS `FileStore`, WebCrypto- and
localStorage-backed vaults, and the browser `plugin` and `provider` tools. The web bundle boots on
them; loaded as a plugin, it makes the IndexedDB + OPFS backend nameable, so it can be asserted over
another backend.

`storageBackend.openAt({ location })` opens a named store beside the one in use (a backup, the far side of a
copy), registering nothing. `matbot` names the store the bundle boots on (IndexedDB `matbot-<namespace>`,
OPFS `matbot-files`); any other name keeps its own (`matbot.<name>/<namespace>`, `matbot.<name>-files`). A
name cannot hold `/` or `\`.
