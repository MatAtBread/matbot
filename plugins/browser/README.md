# @matatbread/matbot-browser

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

The browser storage backend: an IndexedDB `Store` and an OPFS `FileStore`, the browser analogue of
`storage-filesystem`. The web bundle boots on it; loaded as a plugin, it makes the IndexedDB + OPFS
backend nameable, so it can be asserted over another backend. What else a page needs to run matbot is
`@matatbread/matbot-host-web`'s.

`storageBackend.openAt({ location })` opens a named store beside the one in use (a backup, the far side of a
copy), registering nothing. `matbot` names the store the bundle boots on (IndexedDB `matbot-<namespace>`,
OPFS `matbot-files`); any other name keeps its own (`matbot.<name>/<namespace>`, `matbot.<name>-files`). A
name cannot hold `/` or `\`.
