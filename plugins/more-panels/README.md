# @matatbread/matbot-more-panels

A [matbot](https://github.com/MatAtBread/matbot) plugin that adds control-ui panels for other plugins' things:

- **Functions** - the tools `tool_function` has defined (functions, packages, session functions).
- **One panel per store** - every persistent store managed by `store_action` (matbot-tool-store).

It describes nothing of its own: the panels are registered with `FrontendControlUI` (from
`@matatbread/matbot-control-ui`) whenever that service is mounted, and withdrawn when it is not — so the
plugin loads and runs, without a panel, where control-ui is absent. The grammar is control-ui's README.

It needs neither function-tools nor tool-store at run time: a panel is shown only while the tool it lists is
registered. Both are devDependencies, imported with `import type` alone, so the Functions panel's calls are
held to `tool_function`'s contract and a store is read as tool-store's own `StoreDef`.

## Functions

The panel lists `tool_function { action: 'list' }` in three groups — Functions, Packages and Session
functions. Each row is:

- its name, as the row's label;
- `definedUnchecked` (struck), `checkedElsewhere` and `shadowedBy` as badges, when they apply;
- its description, a `text` field: not drawn in the row, but the row's tooltip, so a hover reveals it;
- its source (`definition`), a `code` field — the row's open action renders nothing else.

## Stores

One panel per store, named `store-<id>`, is registered while the store exists and withdrawn when it is
removed. The set is read from the record matbot-tool-store keeps of its stores (its `store_tools` meta
store), and re-read whenever the tool registry or that record changes — so a store created or removed at
runtime gains or loses its panel with no reload. A store whose `<id>_action` tool is not registered shows
no panel.

The panel lists the store's documents with `{ action: 'query' }`, one row per document: its `id` as the
label, and the whole document as pretty-printed JSON in a `code` field, drawn when the row is opened.
Nothing acts on a row — a store's documents are viewable from here.
