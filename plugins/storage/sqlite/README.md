# @matatbread/matbot-storage-sqlite

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

SQLite storage backend (WAL mode) providing persistent Stores and file storage for all runtime state.

## Composing it

The stores are exported for a backend that composes them differently over the same database, such as
`@matatbread/matbot-storage-sqlite-profiles`: `openDatabase(dataDir)`, `SQLiteStore` and `SQLiteFileStore`
(each with an optional `partition`: one partition's rows of a table shared by many, keyed by partition
and id, which this backend's `namespaces()` never lists), and `queryDocs`, the StoreQuery → SQL pushdown
over any row source.
