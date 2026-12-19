# @matatbread/matbot-storage-filesystem

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Filesystem-backed StorageBackend for Node — content-addressed and CAS-safe; the CLI's default store.

## Another store

`storageBackend.openAt({ location })` opens a store in the directory `location`, beside the one in use (a
backup, the far side of a copy). It registers nothing.
