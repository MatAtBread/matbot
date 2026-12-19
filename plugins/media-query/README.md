# @matatbread/matbot-media-query

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Queries and deletes session media: the files people attached to their messages, which core keeps in the `FileStore`
under the namespace `session-media`. A session finds its own attachments through the `file-ref`s in its messages;
this finds them from the store's side, across every session, including files no message names any more.

Where [control-ui](../frontend/control-ui) is loaded, it describes an **Attachments** panel ([src/panel.ts](src/panel.ts)): every attachment, grouped by the conversation it was attached in or by type, to open (by its namespace and name, as the frontend opens any file) or delete.

## `media_action`

```json
{ "action": "query", "where": { "op": "and", "clauses": [
    { "op": "stringStartsWith", "field": "mimeType",  "value": "image/" },
    { "op": "gte",              "field": "createdAt", "value": "2026-12-01" } ] }, "limit": 20 }
```

`query` takes a store query (`where`, `sort`, `limit`, `cursor`) over each file's metadata, and adds the
media namespace to it, so it finds nothing else. Every key is optional: by default the newest 50 (at most 500;
`limit: 0` counts). The answer is a store query's, `{ items, total, cursor? }`, each item
`{ id, name, namespace?, originalName?, mimeType, size, createdAt, sessionId?, messageId?, allowed? }`. `name` and
`namespace` are what the file store finds it by, as for any file (`name` is the id: an attachment is stored without
one), so a reader can open it without knowing how media is kept.

`{ "action": "delete", "id": "…" }` removes one media file. Only a file in the media namespace: an id
naming anything else in the store is reported as not found. A message that attached it keeps its
`file-ref`, which from then on reaches the model as a note naming the file, not its contents.

It reports what the store holds, and nothing about how a frontend serves it: a link to a file is the
frontend's to make.

## Storage

It asks `FileStore.query`, which a store whose medium can search answers there (SQLite compiles it to SQL),
and core answers for one that cannot, from its listing. With storage-profiles it is the current principal's
file area. A media file is written once and never changed, so `createdAt` is also its modification date; on
the filesystem it is the metadata file's birth time.
