# @matatbread/matbot-tool-store

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

Define named stores and expose generated CRUD tools over them via store_action. Cross-runtime (node + browser).

## Panels

Where control-ui's `FrontendControlUI` is mounted, each store has a panel, `store-<id>`, listing its
documents with `{ action: 'query' }`: its `id` as the row's label, and the whole document as JSON in a
`code` field, drawn when the row is opened. Nothing acts on a row. The panels follow the record of stores,
so a store created or removed gains or loses its panel with no reload; one whose `<id>_action` tool is not
registered shows none.
