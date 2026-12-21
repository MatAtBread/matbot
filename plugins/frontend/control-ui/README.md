# @matatbread/matbot-control-ui

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

It offers `FrontendControlUI`, a registry of **panel descriptions**: JSON that says how to list some tool's
results, how each row's fields are shown, and what can be done to a row. A description has no markup. Each
frontend draws it its own way: frontend-web as a list beside the conversation, a chat frontend perhaps as
a message with buttons.

A plugin describes its own tools, so its panel comes and goes with it; a supplementary plugin can also
describe another's, almost as a theme. This plugin describes only what every machine has: plugins,
providers and permissions, and Panels ⚙️, which hides and shows the others ([src/panels.ts](src/panels.ts)). The triggers, workspace, media-query,
function-tools and tool-store plugins describe their own (Triggers, Files, Attachments, Functions and one
per store), which are the examples to copy; `panel-example` describes one over another plugin's tool.

The grammar's types, the `FrontendControlUI` service and the `control_ui` tool's contract are in
[@matatbread/matbot-control-ui-types](../control-ui-types), a package of types alone. A plugin depends on
it, not on this one, and imports it with `import type`, which compiles to nothing: nothing of it is loaded,
and the plugin runs, without its panel, where control-ui is not installed.

```ts
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';

const myPanel: Panel<TypedCall> = { /* … */ };

let reg: Registration | undefined;
// in setup(): register whenever control-ui is mounted, and again if it is reloaded
services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
  reg?.withdraw();
  reg = m.FrontendControlUI?.register(myPanel);         // refused, naming each problem, if malformed
});
// in teardown(): reg?.withdraw()
```

A registration under a name already registered replaces it; withdrawing it restores the earlier one. Each
change is a `RegistryChange` notification with `registry: 'panels'`, on which a frontend lists the panels
again, so a plugin loaded or unloaded while a page is open adds or takes away its icon.

The `control_ui` tool has six actions:

- `list`: every panel, each with `hidden`; `registered`, the tools the panels not hidden call that are
  registered now; and `shown`, the panels a frontend offers (rule 1, and not hidden).
- `hide`, `show`: hide a panel by name, or show it again (see [Hiding a panel](#hiding-a-panel)).
- `check`: checks a description's structure, and each tool call against the live tool types when
  tool-types is loaded.
- `view`: one panel resolved for drawing (see [Views](#views-what-a-frontend-draws)).
- `run`: runs one of a view's verbs.

A frontend needs only `list`, `view` and `run`: it draws views and never reads a description.

### Hiding a panel

A hidden panel is turned off, not merely left undrawn: to `view` and `run` there is no such panel, a link
to it is not shown, an input whose `choices` are its rows has none, and none of its tools is called. Only
`list` names it, with `hidden: true`, which is how the Panels panel offers to show it again. Each other
panel's row in `list` has `hidden: false`; the Panels panel's has no `hidden`, as it cannot be hidden (`hide`
refuses it), so neither its Show nor its Hide verb holds. The registry lists Panels last.

The names hidden are one list, `hidden`, in this plugin's settings, read on every call: per profile where
settings are, and kept across restarts. An install can hide some to begin with in `default_settings:`
(`hidden: [workspace]` under this plugin's name); showing one stores the list without it, which overrides
that default. Hiding or showing a panel is a `RegistryChange` (`removed` or `added`), so a frontend lists the
panels again. The `FrontendControlUI` service's `list` and `get` are the whole registry, hidden panels
included; its `hidden`, `hide` and `show` are what the tool uses.

Contents:

- [Why descriptions](#why-descriptions)
- [The grammar](#the-grammar)
- [Views: what a frontend draws](#views-what-a-frontend-draws)
- [Slots, and how frontend-web draws them](#slots-and-how-frontend-web-draws-them)
- [Writing and checking a description](#writing-and-checking-a-description)
- [Limits](#limits)
- [Open questions](#open-questions)
- [Design notes](#design-notes)

## Why descriptions

Plugins keep arriving, and most bring something a user wants to see and manage. Hand-writing each surface
into a frontend means editing the frontend for every plugin, and leaving code behind that has to fail
quietly when the plugin is not loaded. A description instead makes **a plugin's surface appear when its
tools are registered and vanish when they are not**, without any frontend knowing the plugin. A frontend
knows only core features: conversations, the composer, the turn view.

- **The tool interface does not change.** A description says which call lists the items and which calls
  act on one; the frontend fills in placeholders such as `$selected` and `$session` when it makes them.
- **A verb is a tool call, a prompt, or opening a conversation.** A prompt is submitted to the conversation
  ("Look at the workspace file …"), so the model does the work and a gate can be asked and answered there. A
  prompt marked `ephemeral` is submitted as a turn of its own instead, for an act that belongs to no
  conversation but must ask a person (clearing a denial, adding or removing a plugin): a tool call from a
  panel has nobody to ask. Opening a
  conversation is the frontend's own act, which no tool does. A verb asks no confirmation of its own: the
  tool's gate is the confirmation.
- **The registry is an optional plugin, not core.** Producers register descriptions and consumers
  (frontends) read them; both observe the mount. An embedder with no UI never loads it.
- **The format is capped: paths and placeholder substitution, nothing more.** A surface that needs more
  (the skill editor, a structured trigger editor, storage reconcile) stays hand-built. When a second plugin
  asks for something the cap excludes, the answer is a hand-built surface, not a bigger format.

## The grammar

One recursive item shape and three small string syntaxes (path, condition, placeholder); the rest is plain
JSON. A verb sits in one of three places, each with its own placeholders: on the panel, on an item (a
row), or on a grouping (each of its sections). A model writes most descriptions, so every rule should be obvious from an example, and a frontend
parses it with a split on `.`, a check for `!` and `=`, and one regular expression. The types are in
[src/types.ts](src/types.ts).

```ts
interface Panel {
  name:     string;              // unique; what links and choices refer to
  title?:   string;
  icon?:    string;              // usually an emoji
  groups:   Group[];             // one unlabelled group = a flat list
  verbs?:   Verb[];              // panel verbs: no $selected; may use $visible
  absent?:  string;              // a prompt offered when no group's tool is registered
  refresh?: string[];            // ItemChange namespaces and registries that re-query the panel
}

interface Group {
  label?: string;
  list:   Call;                  // always a tool call: its result is parsed
  rows:   Path;                  // the array in the result ("" = the result itself)
  when?:  Cond;                  // a row is in the group only when this holds of it
  by?:    (Path | GroupBy | GroupByKeys)[];  // what the rows can be grouped by, a section per value (a date,
                                 // size or number field orders them instead, largest first); the first is the default
  item:   Item;
}

interface GroupBy {              // a grouping, with verbs for each of its sections; "path" is { path: "path" }
  path:   Path;
  verbs?: SectionVerb[];         // section verbs: none for a date, size or number, which makes no sections
}

interface GroupByKeys {          // a grouping per key of the object at "keys" that any row listed has, labelled
  keys:   Path;                  // with the key (or the title of a field at keys.<key>): for objects that differ
  verbs?: SectionVerb[];         // in shape from row to row, as a permission's subject parts
}

interface Item {
  id:        Path;               // machine identity: becomes $selected; unique within the panel
  fields:    Field[];            // what to show, each with a display hint
  children?: { rows: Path; item: Item };
  verbs?:    Verb[];             // in order of preference: a frontend may make the first the row's default
  links?:    Link[];
  store?:    { namespace: string; id?: Path };  // the stored item a row is (its id there: `id` when absent),
}                                               // so offered the store verbs plugins add (below)

interface Field {
  path:   Path;
  as:     FieldKind | (FieldKind | FieldStyle)[];   // one kind, alone or listed with styles
  when?:  Cond;                  // shown only when this holds
  title?: string;                // a boolean badge's text; otherwise a tooltip
}

type FieldKind =
  | 'label'                      // human-readable name: the row's main text
  | 'id'                         // machine-readable
  | 'text'                       // a secondary line or description
  | 'badge'                      // short and stand-alone, beside the label; an array is one badge each
  | 'date'                       // ISO string or epoch ms
  | 'size'                       // bytes
  | 'number'
  | 'code'                       // preformatted, or an object to pretty-print
  | 'session';                   // a session id, shown as its conversation (its title); a verb opens it

type FieldStyle =
  | 'error'                      // something went wrong: a plugin that failed to load
  | 'strike'                     // present but unusable: a plugin for another runtime
  | `color: ${string}`;          // a hint, in CSS's words: 'color: green', 'color: #2a7'; at most one

interface Verb {
  name:    string;               // within an item, unique: what a section's { each } names
  icon?:   string;
  when?:   Cond;                 // item verbs: tested against the row; section verbs: against { key, count }
  input?:  Record<string, Input>;
  do:      Call | string | { session: string } | { file: { namespace: string; name: string } };
  result?: Path;                 // a call's: what to show from its result (default: nothing)
  url?:    Path;                 // a call's: open the URL at this path in its result
  ephemeral?: true;              // a prompt's: run it as a turn of its own, not in the open conversation
}

interface SectionVerb extends Verb {
  do:      Call | string | { session: string } | { file: { namespace: string; name: string } } | { each: string };
}

interface Input {
  prompt:   string;
  choices?: string[] | { panel: string }    // fixed options, or another panel's rows,
          | { call: Call; rows: Path; value: Path; text?: Path };  // or the entries a tool lists
  default?: string;
}

interface StoreVerbs {           // given to FrontendControlUI.addStoreVerbs, not part of a panel
  name:  string;                 // one segment; a later set of a name replaces an earlier one
  verbs: Verb[];                 // item verbs, with $store, on every row that declares `store`
}

interface Link {
  panel:  string;
  text?:  string;
  id?:    string;                // a placeholder: select this item in the target
  where?: Cond;                  // show the target's rows this holds of
}
```

**Store verbs.** Some acts apply to any stored item, whoever lists it: sharing one is the case they were made
for (`@matatbread/matbot-storage-profiles` adds Share and Copy). A panel says which stored item each row is,
with `store`; the plugin that can act on any such item adds its verbs once, with
`FrontendControlUI.addStoreVerbs`, and every row that says so offers them after its own. Neither knows the
other: a panel that declares `store` offers nothing more until such a plugin is loaded, and the plugin never
names a panel. A store verb's ref is the item's place then `store.<name>.<index>`
(`groups.0.item.store.share.0`), and `run` reads the row afresh for `$store.id`.

On the wire `Call` is `{ tool: string, params? }`. In TypeScript, `Panel<TypedCall>` holds `tool` to a key
of `ToolContracts` and the action to its literal (see [Design notes](#design-notes)). A panel that calls a
tool whose contract is not in scope names it: `Panel<TypedCall<'some_tool'>>` takes that tool with any
params, and holds every other call to its contract.

### What a verb does

| `do` | Running it | Where |
|---|---|---|
| `{ tool, params? }` | Calls the tool with the placeholders in `params` bound. With `url`, opens the URL at that path in the result; otherwise shows the value at `result`, if given. | any verb |
| `"a prompt"` | Submits the prompt, placeholders bound, to the open conversation (`$session`). With `ephemeral: true`, as a turn of its own instead: on a session made for it, with no conversation's context, gone when it ends. Its questions are put to whoever ran the verb, and its reply is the verb's result. | any verb |
| `{ session: "$…" }` | Opens the conversation whose id the placeholder holds: `"$row.sessionId"`, `"$key"`. No tool is called, so it has no `result` or `url`. A frontend that cannot open a conversation (a chat frontend whose chat is fixed) leaves the verb out. | any verb |
| `{ file: { namespace, name } }` | Opens the stored file the file store finds by that namespace and name, the key every file has (one stored without a name is named by its id). Each is a literal or a placeholder: `{ namespace: "workspace", name: "$selected" }`, `{ namespace: "$row.namespace", name: "$row.name" }`. No tool is called, so it has no `result` or `url`. The frontend opens it its own way (a route, the bytes in the page, the file sent as a document), or leaves the verb out. | any verb |
| `{ each: "Name" }` | Runs the item's verb of that name on each row of the section, one at a time, and reports how many were done, passed over (that verb's `when` did not hold) and failed, with each failure's text. The rest still run when one fails; each call asks its gate. The named verb must call a tool and open nothing; its `input` is asked once, for every row. The section verb has no `input`, `result` or `url` of its own. | section verbs |

A tool that acts on many at once takes `$rows` (or a query on `$key`) in a call of its own; `each` is for
a tool that acts on one thing at a time, such as delete or reload.

### Path

Dot-separated keys: `"loaded"`, `"invoke.tool"`, `""` (the value itself). No `[]`, no wildcards, no
expressions. A missing key resolves to undefined. Arrays appear only at `rows`.

### Cond

A condition is a store query's `Filter` (plugin-api's `store-query.ts`), tested against the row by plugin-api's
own evaluator, with the same meaning it has in a store query's `where`. Comparisons are type-strict, null and a missing
value are one state that only `exists` tests, and a `field` is one key, or an array of keys for a nested one.

| Wanted | Condition |
|---|---|
| present | `{ "op": "exists", "field": "sessionId", "value": true }` |
| missing or null | `{ "op": "exists", "field": "configuredVia", "value": false }` |
| a non-empty string | `{ "op": "neq", "field": "name", "value": "" }` (`neq` never holds for a missing value) |
| a boolean flag set | `{ "op": "eq", "field": "hidden", "value": true }` |
| not set, or absent | `{ "op": "not", "clause": { "op": "eq", "field": "hidden", "value": true } }` |
| in an array | `{ "op": "arrayContains", "field": "matbotRuntime", "value": "$runtime" }` |

A `value` may be `$runtime`, `$session` or `$profile`, the placeholders known without a row; a condition
whose placeholder has nothing to bind does not hold. `and`, `or` and `not` combine conditions. A style that
depends on the row is two fields with opposite conditions, one with the style and one without.

### Placeholders

| Token | Value | Where |
|---|---|---|
| `$selected` | the row's `id` | item verbs, links |
| `$row.<path>` | any value in the row | item verbs, links |
| `$session` | the current session id (the chat, in a chat frontend) | anywhere |
| `$profile` | the current profile name | anywhere |
| `$runtime` | the host's runtime, `node` or `browser` | anywhere |
| `$visible` | the ids of the rows shown now (passing the filter, and not in a closed section) | panel verbs |
| `$key` | the section's value, as text; `null` for the section of rows without one | section verbs |
| `$rows` | the ids of the section's rows (those the view's `where` passed) | section verbs |
| `$input.<name>` | the answer to that input | verbs that declare it |
| `$store.namespace`, `$store.id` | the stored item the row is, as its item's `store` says | store verbs, and item verbs of an item with `store` |
| `$$` | a literal `$` | anywhere |

- **In `Call.params`**, and in `{ session }` and `{ file }`, a string that is exactly a token, as a value or as an array
  element, is replaced, keeping the value's type (`$visible` and `$rows` become arrays). Nothing is interpolated into a longer string.
- **In a prompt** tokens are interpolated, each value inserted as a JSON string literal: a stored name is
  data from storage that others may have written, and quoting keeps it from reading as an instruction.
- **In `Link`** placeholders resolve against the source row, and a `where`'s fields are paths in the target's
  rows: `{ op: 'eq', field: 'gate', value: '$row.gate' }` shows the target's rows with this row's gate. A row
  with no value for a placeholder its `where` uses has no link. The `where` a view carries back to `view` and
  `run` is resolved: its values are values, and a `$` in one is not a placeholder.
- **In `choices: { call }`** the call is made when the verb is shown, before any input is answered, so its
  params may use the verb's placeholders but `$input`. One call per distinct params, however many rows ask it.

### Rules a view follows

`view` and `run` apply these, so a frontend gets them without implementing them.

1. A group is shown only if its `list.tool` is registered. A panel is shown if it is not hidden and any
   group is; if none is and `absent` is set, it shows only the `absent` prompt, as a verb.
2. A verb on an item is an item verb, one on the panel a panel verb, one on a grouping a section verb:
   placement is the only distinction. A verb whose call names an unregistered tool is hidden, as is an
   `each` whose named verb is; a prompt, `{ session }` or `{ file }` verb always shows. A section verb shows on every
   section of its grouping whose `{ key, count }` its `when` holds for, including "(none)" (`key` null):
   `"when": { "op": "exists", "field": "key", "value": true }` leaves that one out.
3. After a verb's call succeeds the frontend asks for the view again. `refresh` is for changes made elsewhere.
4. A link to an unregistered or hidden panel is not shown. A `where` link carries its match count. An `id` link leads to
   a row at any level of the target.
5. A field whose value is missing, `null` or `""`, or whose `when` does not hold, is not shown.
6. A failure is shown with its text; a missing tool is "not available". Nothing is retried.
7. A frontend draws only the verbs it can carry out: one whose `opens` it cannot open, it leaves out.
8. A verb with an input whose choices are none (an empty list, a hidden or empty panel, a call that lists
   nothing or fails) cannot be answered, so it is not offered.

## Views: what a frontend draws

`control_ui view` takes `{ panel, where?, group?, context? }`. `group` is the path to group rows by, one of
the view's options, or `''` for none; without it, or naming one no longer offered, the first offered is used,
so the data always comes back, saying which grouping it has. `context` is what only the frontend knows:
`{ session, profile }`, for those placeholders. `$runtime` is the runtime the tool runs in, which is the
machine's. The tool lists the panel where its tools are, as the
caller (each call goes through the tool's own gates), making each distinct call once however many groups
and links share it. It returns:

```ts
interface PanelView { name; title; icon?; verbs: VerbView[]; groups: GroupView[]; absent?; where?;
                      grouping?: { options: { path; label; kind? }[]; current: string | null } }
interface GroupView { label?; error?; rows: RowView[]; sections?: SectionView[] }
interface SectionView { key: string | null; kind?: FieldKind; rows: RowView[]; verbs: VerbView[] }
interface RowView   { id; fields: FieldView[]; verbs: VerbView[]; links: LinkView[]; children: RowView[] }
interface FieldView { kind: FieldKind; styles: FieldStyle[]; value: string | number; title? }
interface VerbView  { ref; name; icon?; opens?: 'url' | 'session' | 'file'; input?: Record<string, { prompt; choices?: { value; text }[]; default? }> }
interface LinkView  { panel; text; where?: Record<string, string>; count?: number; id? }
```

Only shown things are in it: groups and verbs whose tools are registered, fields that are present and whose
`when` holds (without the field a section heading shows), verbs whose `when` holds. A badge array is one
field each. A date, size or number keeps a number for the frontend to format; code comes pretty-printed;
everything else is text. A `choices: { panel }` input comes with that panel's rows as its choices, and a
`choices: { call }` with the entries the call listed.
`grouping` lists every path a shown group offers, each named by its field's `title` or else its path, with
that field's kind; a group that does not offer the current one is not sectioned. Sections come in the order
of each value's first row, and rows without a value come last, as "(none)". A path whose field is a `date`,
`size` or `number` orders the rows instead, newest or largest first and those without one last, in no
sections: a section per value of one would be a section per row. A section carries the kind of the field it groups by,
when the path is a field, so its heading can be drawn as that field would be, and its grouping's verbs.
`opens` says what running a verb opens, changing nothing a view shows: a `url`, a `session` (a
conversation) or a `file`. An `each` verb carries the inputs of the verb it names.

`control_ui run` takes `{ panel, verb, selected?, input?, visible?, key?, where?, context? }`, where
`verb` is the `ref` the view gave, `selected` the row's id (an item verb), `visible` the ids of the rows the
frontend shows now (a panel verb; one using `$visible` is refused without it, though `[]` runs), and `key` the section's key with the view's `where` (a section verb). A
verb using `$row` gets the row afresh, by listing its group; a section verb using `$rows`, or `each`, gets
the section's rows the same way. It returns one of:

- `{ kind: 'prompt', text, ephemeral? }`: the prompt with its placeholders bound, for the frontend to submit,
  as a turn of its own when `ephemeral`.
- `{ kind: 'open', url }`: the value at the verb's `url`, to open.
- `{ kind: 'session', id }`: the conversation to open.
- `{ kind: 'file', namespace, name }`: the stored file to open.
- `{ kind: 'done', message? }`: the value at the verb's `result`, if any, to show; for `each`, the counts.

A failure of either is an error with its text.

## Slots, and how frontend-web draws them

A *slot* is a place in a description a frontend gives a meaning on screen. These are frontend-web's
choices, made in the "Activity bar and described panels" section of
[app.js](../web/static/app.js) (`renderActivityBar`, `renderPanel`, `renderItem`, `renderLink`,
`runVerb`, `askInputs`) and styled by the `.cp-*` rules in [index.html](../web/static/index.html). Another
frontend may draw the same slots quite differently. To change how something looks, find its slot below:
the class names are what to restyle.

### The panel

```
 ┌──┬─────────────────────────────────────┐
 │💬│ PLUGINS                    [+] [⚙]  │  heading: title, panel verbs
 │📖│ [Filter                           ] │  the filter box: frontend-web's, not a slot
 │📖│ ( invoke.tool = bash  × )           │  filter chip, when opened through a where-link
 │🔌│ Reloaded.                           │  status: the last verb's result or error
 │🛡│ LOADED                              │  group label
 │⚡│ ▸ row                               │
 │📁│ ▾ fs-read                        12 │  a section, when the group has `by`
 │📎│     ▸ row                           │
 └──┴─────────────────────────────────────┘
  icon strip
```

| Slot | frontend-web | Class |
|---|---|---|
| `icon`, `title` | A button in the icon strip, after Conversations and Skills. Without `icon`, the first letter of the title. The title is its tooltip. Only for panels shown by rule 1. | `.activity-btn` |
| `title` | The heading, upper case. | `.view-heading`, `.view-title` |
| `verbs` (panel) | Buttons at the heading's right, always visible. | `.cp-verbs`, `.cp-verb` |
| `groups[].label` | A small upper-case heading over the group's rows, shown only when the group has rows or failed. | `.cp-group-label` |
| `grouping` | A select in the heading: "by *label*" for each option ("*label*, newest first" for a date, "*label*, largest first" for a size or number), and "no groups". The choice is kept per panel in the browser, and sent as `group`. | `.cp-group-by` |
| `groups[].by` | Collapsible sections, closed (open under a filter, or when they hold the selected row), in the order each value's first row comes: a ▸, the value in monospace (a session's: its conversation's title, the id its tooltip), the section's verbs and the number of rows at the right. Rows are indented under it, without the field whose `path` is `by`, which the heading shows. | `.cp-section`, `.cp-section-head`, `.cp-section-name`, `.cp-section-count` |
| `by[].verbs` | Icon buttons in the section's heading, before the count, shown while the pointer is over it; clicking one does not open or close the section. | `.cp-verb` |
| `absent` | When no group is shown: "Not available here." and a button with the prompt. | `.cp-empty` |
| *no rows* | "Nothing here yet." for a single group; "None match." under a filter. | `.cp-empty` |
| a group's failure | Its message in red, in place of its rows. | `.cp-status.error` |
| `verbs[].result`, a failure | A status line under the heading, until the next verb or until another view is chosen. | `.cp-status` |
| `refresh` | Redraws the open panel only. A panel not open is listed afresh when opened. | |
| *the filter box* | Not a slot: frontend-web filters the rows it drew, as it does Conversations and Skills, calling nothing. Every word typed must appear in a row's fields (its tooltip text and code included), or in a row, section or group label it is inside; a row closed over a match is opened. Kept per panel while the page is open; a link into the panel clears it. `$visible` is the rows it leaves. "None match." when it leaves none. | `.sidebar-search` |

### A row

```
 ▸ [label] [id………………]                  [date] [size]   [verb][verb]
   [badge] [badge] [badge]
   (text: the row's tooltip, not drawn)
   ── shown when expanded ──────────────────────────────────────────────
   [code]
   [link N] [link]
   ▸ child row
```

The first line holds every field that is not a `badge`, `text`, `session` or `code`, **in the order of `fields`**.
A `date`, `size` or `number` field pushes itself and every field after it to the right-hand end, so list
those last. Badges make a second line, wrapping as they need, absent when there are none. `text` fields
and `session` fields are not drawn: a description is too long for a sidebar, so they are the row's tooltip. A row with `children`, `code` fields or shown
links can be expanded (a `<details>` with a ▸): those are drawn only when it is open.

| Slot | frontend-web | Class |
|---|---|---|
| `label` | Normal text. Keeps at least half the line (or 8em), and is cut short with "…" after that. | `.cp-label` |
| `id` | Grey monospace. Takes the width left over, so it is cut first. | `.cp-id` |
| `badge` | A small pill on the second line, one per element of an array. Its colour comes from its text (an FNV-1a hash picks one of 27 RGB points, mixed toward the theme's background and ink), so one word is one colour everywhere. Badges wrap; one longer than the line is cut with "…"; its tooltip is its text, after the field's `title` if any. A boolean shows the field's `title` (or its path) when true. | `.cp-badges`, `.cp-badge` |
| `date` | Right-aligned, grey: "now", "5m", "3h", "2d", then the date. The full date and time is its tooltip. | `.cp-meta` |
| `size` | Right-aligned, grey: B, KB or MB. | `.cp-meta` |
| `number` | Right-aligned, grey, with locale separators. | `.cp-meta` |
| `session` | Not drawn: in the row's tooltip, like `text`, as its conversation's title from the session list. A verb with `do: { session }` is the way in. | |
| `text` | Not drawn. Every text and session field of the row, each on its own line and prefixed by its `title`, is the row's tooltip. | |
| `code` | A preformatted block when expanded; an object is pretty-printed JSON. | `.cp-code` |
| style `error` | Red text; a red badge in place of the hashed colour. On `text`, nothing, as text is not drawn. | `.cp-error` |
| style `strike` | Struck through and dimmed. | `.cp-strike` |
| style `color: …` | A badge takes the colour in place of the hashed one, mixed toward the theme the same way; other fields' text is tinted with it. A value the browser does not take for a colour is passed over. To colour by value, give the field once per value, each with its `when`: `{ path: 'effect', as: ['badge', 'color: green'], when: 'effect=allow' }`. | `.cp-tinted`, `--cp-tint` |
| `title` | A tooltip on the field, except for `text` (in the row's tooltip). | |
| `when` | Rule 5. | |
| `verbs` (item) | Icon buttons at the line's right, in order, shown while the pointer is over the line. The icon, or the name without one; the name is the tooltip. | `.plugin-actions`, `.cp-verb` |
| the first item verb, when it `opens` something | Also a click on the label (underlined on hover). Only a verb that opens something: a label is clicked casually, so one that changes things stays a button. | `.cp-opens` |
| `links` | Buttons when expanded. A `where` link reads "text N", greyed when N is 0, and opens the target filtered, with a chip to clear the filter. An `id` link opens the target with that row selected, its parents expanded. | `.cp-links`, `.cp-link`, `.cp-none` |
| `children` | Indented rows, drawn the same way, when expanded. | `.cp-children` |
| a selected row | Highlighted, scrolled into view. | `.cp-selected` |

### Verbs and inputs

| Slot | frontend-web |
|---|---|
| `input` | A modal form, one field per input: a select for `choices`, otherwise a required text box; `default` fills it. Cancel abandons the verb. |
| `choices: { panel }` | The other panel's rows: each row's `id` as the value, its first shown `label` as the text (resolved by `view`). |
| `choices: { call }` | The entries the call listed: the value and text at their paths (resolved by `view`). |
| any verb | Shows "*name*…" in the status line and asks `control_ui run`. Its button is disabled until that settles, so a second click starts nothing. |
| `do` as a prompt | Closes the drawer on a narrow screen and submits the prompt `run` returns to the open conversation, creating one if none is open. |
| `ephemeral` | Runs the prompt on `POST /ephemeral` with the provider selected, leaving the drawer open. A question it asks floats over the page wherever the user is; the reply is the status line, and the panel is redrawn. |
| `do` as a call | When `run` returns, redraws the panel. |
| `result` | The value at that path, as the status line. Without `result`, the status clears. |
| `url` | Opens the value at that path in a new tab; "Nothing to open." if there is none. |
| `do: { session }` | Closes the drawer on a narrow screen and opens the conversation. |
| `do: { file }` | Opens the file in a new tab: from the server's `/files/<namespace>/<name>` route, or in the browser bundle as a `blob:` of its bytes. A file that is missing or not viewable says so in the status line (in the bundle; on the server, the tab does). |
| `do: { each }` | Like a call: the counts, and each failure, as the status line, then redraws. |

## Writing and checking a description

Start from a panel that looks like what you want: the plugins panel in [src/panels.ts](src/panels.ts) uses
nearly every slot, and media-query's [src/panel.ts](../../media-query/src/panel.ts) is one plugin's own,
with section verbs. A small one:

```json
{
  "name": "gates", "title": "Permissions", "icon": "🛡️",
  "groups": [{ "list": { "tool": "gate_action", "params": { "action": "list" } }, "rows": "entries",
    "item": { "id": "id",
      "fields": [{ "path": "subject", "as": "label" }, { "path": "gate", "as": "id" },
                 { "path": "effect", "as": "badge" }],
      "verbs": [{ "name": "Clear", "icon": "×", "when": { "op": "eq", "field": "effect", "value": "allow" },
                  "do": { "tool": "gate_action", "params": { "action": "clear", "ids": ["$selected"] } },
                  "result": "message" },
                { "name": "Clear", "icon": "×", "when": { "op": "eq", "field": "effect", "value": "deny" },
                  "ephemeral": true,
                  "do": "Call gate_action with { \"action\": \"clear\", \"ids\": [$selected] } and say what it reported." }] } }],
  "verbs": [{ "name": "Clear shown", "icon": "×",
              "do": { "tool": "gate_action", "params": { "action": "clear", "ids": "$visible" } },
              "result": "message" }]
}
```

**Registration checks the structure** and refuses a malformed description, naming every problem by where
it is (`groups.0.item.verbs.1.do`): every path, condition and placeholder parses, every `$input.x` has an
`input`, `$visible` appears only in panel verbs, `$selected` and `$row` only where there is a row, `$key`
and `$rows` only in section verbs, and each `as` has exactly one kind and at most one colour, a name, hex
value or colour function. `do` is one of the forms its place
allows; only a prompt is `ephemeral`; `{ session }` and `{ file }` have no `result` or `url`, and a `{ file }` has both `namespace` and `name`; `{ each }` names a verb of the group's item that calls a
tool and opens nothing, and has no `input`, `result` or `url` of its own; a date, size or number grouping
has no verbs. It is synchronous and cheap.

**`check` adds the types.** Each call becomes a line `await tool["name"](params)` with every placeholder a
declared `any`, checked by `ToolTypeIndex` against the live contracts. A call to a tool not registered now
is noted and not failed, since a panel may describe a plugin loaded later. Paths cannot be checked against
results statically: run the list call and look at what it returns.

## Limits

What the format deliberately leaves out:

- **Sorting and filtering** are the list call's own params (`workspace_action query` takes `where` and
  `sort`).
- **Multi-select.** `$visible` and a section's `$rows` and `each` cover the real cases (clear the shown
  gates; delete a conversation's attachments).
- **Merging two tools into one list.** Use two groups in one panel.
- **Annotations on a row from another plugin.** Filtered links with counts replace most of them.

What frontend-web's hand-built sections did that no description can yet say:

- **Upload.** An input that takes a file, not text, would bring it back. Attaching to the conversation
  still works.
- **Sharing a file with another profile, and marking one shared in as read-only.** Both are the profiles
  plugin's, so a supplementary description's to add.
- **The dot on a file changed since it was opened.** That is state the frontend kept, not a field of a row.
- **A structured trigger editor.** The triggers panel changes a trigger by prompt.

## Open questions

- A theme plugin per frontend style, restyling others' panels by registering under their names: possible
  now, and not yet tried.
- A link from a panel to one an optional plugin registers (the plugins panel once linked each tool to its
  triggers) points up the dependency graph. It was dropped; the triggers panel's link to the plugins panel,
  which points down, stays. A plugin adding links to another's panel would bring it back.
- Model-authored descriptions: a registry action, so the model can write a panel as it writes a dashboard.
- A preview action that runs each list call and reports which paths came back empty.

## Design notes

**Alternatives considered.** *Management pages in an embed frame* (a registration is a name, an icon and
an HTML page, calling tools over `/tools`): fully capable and isolated, but every page builds its own list
UI, and it gives a chat frontend nothing. It remains the route for a surface that outgrows the format.
*Plugin code evaluated in the page against an `api` object*: the `api` becomes an unversioned contract, and
the code can break the host page.

**Why a plugin describes its own panel.** The panel changes with the tool it describes, in the same commit
and release, and is typed against that tool's contract, which only the plugin itself has in scope. The cost
is discovery: control-ui once offered "Install the workspace plugin" for a panel whose plugin was absent,
and now a plugin's icon appears only once it is installed. The plugins panel is where to find one.

**Why the types are a package of their own.** A plugin describing its panel needs the grammar's types and
the `FrontendControlUI` service's augmentation, but must not need control-ui: it is optional, and a
type-only import of a package that is not installed breaks the importer's type-check. A package of types
alone, with no `matbotRuntime`, is a plain dependency that costs nothing at run time; the loader and
discovery pass over it. A test holds it to types: each file must compile to nothing.

**Why `Call` is typed only partly.** Typing a call needs the tool's `ToolContracts` augmentation in scope,
which a published plugin has only for its own tools and those in plugin-api (`plugin`, `provider`): a
type-only import of another plugin's package would break the type-check of anyone without it installed.
So a panel names the tools it calls untyped (`TypedCall<'gate_action'>`), and only those escape. An arm's
params type is also a pattern, not the whole input, so the compiler holds `tool` and `action` and little
more. `check` does the rest against the live contracts.

**Why `control_ui list` reports `registered` and `shown`.** A page outside the process cannot see the tool
registry, and probing an absent tool can hang during boot. With `shown` it offers only the panels it can
draw, without probing.

**Why views are resolved in the tool.** Every frontend would otherwise carry its own copy of path
resolution, conditions, placeholder binding, sections and link counts, and the copies would drift. A link's
count means listing another panel, which is cheaper where the tools are, and a panel is one call to trace.
The view says what each thing is and never where it goes: that stays the frontend's.

**Why opening a conversation is a form of `do`.** A conversation is the frontend's to open: no tool does
it, and a chat frontend whose chat is fixed cannot. As a field kind that a frontend made clickable, it was
an action outside the verbs, lost when a grouping moved the field into a section's heading. As a verb it is
placed, ordered and conditioned like any other, and `opens: 'session'` lets a frontend that cannot open one
leave it out.

**Why `each` names a verb, not a call.** Whether a tool can act on a set is the tool's: `gate_action clear`
takes ids, `media_action delete` one id. A section verb whose tool takes a set uses `$rows`; one whose
tool does not runs the row's own verb on each row, so its `when` and inputs are the row verb's, written once.

**Why opening a file is a form of `do`, not a call to `url_for_resource`.** The panels once opened a file
by calling `url_for_resource` and opening the URL it returned. That is a tool name a panel trusts some
plugin to have registered, answered by whichever did, not by the frontend that drew the row: with two
frontends on one machine, one would open the other's URLs, and a chat frontend has no use for a path at
all. A frontend knows what it registered and how it serves a file. So the verb names the file by the key
the file store has for it, (namespace, name), and the frontend opens it. `url_for_resource` stays, as the
model's way to give someone a link.

**Why media needed no form of its own.** An attachment is a file like any other: the store names one put
without a name by its id, so (namespace, name) finds it as it finds a workspace file. media-query reports
both, so its panel never spells out the namespace attachments are kept in.
