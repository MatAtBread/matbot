# @matatbread/matbot-control-ui

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

It offers `FrontendControlUI`, a registry of **panel descriptions**: JSON that says how to list some tool's
results, how each row's fields are shown, and what can be done to a row. A description has no markup. Each
frontend draws it its own way: frontend-web as a list beside the conversation, a chat frontend perhaps as
a message with buttons.

A plugin can describe its own tools, or a supplementary plugin can describe another's, almost as a theme.
This plugin registers six of its own: plugins, providers, permissions, triggers, files and attachments
([src/panels.ts](src/panels.ts)).

```ts
services.mounted.observe({ key: 'FrontendControlUI', replay: true }, m => {
  const reg = m.FrontendControlUI.register(myPanel);   // refused, naming each problem, if malformed
  // reg.withdraw() on teardown
});
```

A registration under a name already registered replaces it; withdrawing it restores the earlier one. Each
change is a `RegistryChange` notification with `registry: 'panels'`.

The `control_ui` tool has four actions:

- `list`: every panel; `registered`, the tools those panels call that are registered now; and `shown`, the
  panels a frontend offers (rule 1).
- `check`: checks a description's structure, and each tool call against the live tool types when
  tool-types is loaded.
- `view`: one panel resolved for drawing (see [Views](#views-what-a-frontend-draws)).
- `run`: runs one of a view's verbs.

A frontend needs only `list`, `view` and `run`: it draws views and never reads a description.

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
- **A verb is a tool call or a prompt.** A prompt is submitted to the conversation ("Remove the plugin …"),
  so the model does the work and a gate can be asked and answered there. A verb asks no confirmation of
  its own: the tool's gate is the confirmation.
- **The registry is an optional plugin, not core.** Producers register descriptions and consumers
  (frontends) read them; both observe the mount. An embedder with no UI never loads it.
- **The format is capped: paths and placeholder substitution, nothing more.** A surface that needs more
  (the skill editor, a structured trigger editor, storage reconcile) stays hand-built. When a second plugin
  asks for something the cap excludes, the answer is a hand-built surface, not a bigger format.

## The grammar

One recursive item shape and three small string syntaxes (path, condition, placeholder); the rest is plain
JSON. A model writes most descriptions, so every rule should be obvious from an example, and a frontend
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
  by?:    Path[];                // what the rows can be grouped by, a section per value (a date, size or number
                                 // field orders them instead, largest first); the first is the default
  item:   Item;
}

interface Item {
  id:        Path;               // machine identity: becomes $selected; unique within the panel
  fields:    Field[];            // what to show, each with a display hint
  children?: { rows: Path; item: Item };
  verbs?:    Verb[];             // in order of preference: a frontend may make the first the row's default
  links?:    Link[];
}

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
  | 'session';                   // a session id: a way into that conversation, which no tool can open

type FieldStyle =
  | 'error'                      // something went wrong: a plugin that failed to load
  | 'strike';                    // present but unusable: a plugin for another runtime

interface Verb {
  name:    string;
  icon?:   string;
  when?:   Cond;                 // item verbs only: tested against the row
  input?:  Record<string, Input>;
  do:      Call | string;        // a tool call, or a prompt submitted to $session
  result?: Path;                 // what to show from a call's result (default: nothing)
  url?:    Path;                 // open this URL from a call's result
}

interface Input {
  prompt:   string;
  choices?: string[] | { panel: string };   // fixed options, or another panel's rows
  default?: string;
}

interface Link {
  panel:  string;
  text?:  string;
  id?:    string;                // a placeholder: select this item in the target
  where?: Record<Path, string>;  // target path → placeholder: show the target filtered
}
```

On the wire `Call` is `{ tool: string, params? }`. In TypeScript, `Panel<TypedCall>` holds `tool` to a key
of `ToolContracts` and the action to its literal (see [Design notes](#design-notes)).

### Path

Dot-separated keys: `"loaded"`, `"invoke.tool"`, `""` (the value itself). No `[]`, no wildcards, no
expressions. A missing key resolves to undefined. Arrays appear only at `rows`.

### Cond

| Form | Holds when |
|---|---|
| `"path"` | the value is truthy |
| `"!path"` | the value is falsy |
| `"path=value"` | the value equals `value` as a string, or, when it is an array, contains it |
| `"!path=value"` | the above does not hold |

The value may be `$runtime`, `$session` or `$profile`, the placeholders known without a row:
`"!matbotRuntime=$runtime"` holds for a plugin that cannot run here. There is no `&&`: a verb that needs
two conditions is a sign the panel is outgrowing the format. A style that depends on the row is two
fields with opposite conditions, one with the style and one without.

### Placeholders

| Token | Value | Where |
|---|---|---|
| `$selected` | the row's `id` | item verbs, links |
| `$row.<path>` | any value in the row | item verbs, links |
| `$session` | the current session id (the chat, in a chat frontend) | anywhere |
| `$profile` | the current profile name | anywhere |
| `$runtime` | the host's runtime, `node` or `browser` | anywhere |
| `$visible` | the ids of the rows shown now (passing the filter, and not in a closed section) | panel verbs |
| `$input.<name>` | the answer to that input | verbs that declare it |
| `$$` | a literal `$` | anywhere |

- **In `Call.params`** a string that is exactly a token, as a value or as an array element, is replaced,
  keeping the value's type (`$visible` becomes an array). Nothing is interpolated into a longer string.
- **In a prompt** tokens are interpolated, each value inserted as a JSON string literal: a stored name is
  data from storage that others may have written, and quoting keeps it from reading as an instruction.
- **In `Link`** placeholders resolve against the source row; `where` keys are paths in the target's rows.

### Rules a view follows

`view` and `run` apply these, so a frontend gets them without implementing them.

1. A group is shown only if its `list.tool` is registered. A panel is shown if any group is; if none is
   and `absent` is set, it shows only the `absent` prompt, as a verb.
2. A verb on an item is an item verb, one on the panel a panel verb: placement is the only distinction. A
   verb whose call names an unregistered tool is hidden; a prompt verb always shows.
3. After a verb's call succeeds the frontend asks for the view again. `refresh` is for changes made elsewhere.
4. A link to an unregistered panel is hidden. A `where` link carries its match count. An `id` link leads to
   a row at any level of the target.
5. A field whose value is missing, `null` or `""`, or whose `when` does not hold, is not shown.
6. A failure is shown with its text; a missing tool is "not available". Nothing is retried.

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
interface GroupView { label?; error?; rows: RowView[]; sections?: { key: string | null; kind?: FieldKind; rows: RowView[] }[] }
interface RowView   { id; fields: FieldView[]; verbs: VerbView[]; links: LinkView[]; children: RowView[] }
interface FieldView { kind: FieldKind; styles: FieldStyle[]; value: string | number; title? }
interface VerbView  { ref; name; icon?; opens?: true; input?: Record<string, { prompt; choices?: { value; text }[]; default? }> }
interface LinkView  { panel; text; where?: Record<string, string>; count?: number; id? }
```

Only shown things are in it: groups and verbs whose tools are registered, fields that are present and whose
`when` holds (without the field a section heading shows), verbs whose `when` holds. A badge array is one
field each. A date, size or number keeps a number for the frontend to format; code comes pretty-printed;
everything else is text. A `choices: { panel }` input comes with that panel's rows as its choices.
`grouping` lists every path a shown group offers, each named by its field's `title` or else its path, with
that field's kind; a group that does not offer the current one is not sectioned. Sections come in the order
of each value's first row, and rows without a value come last, as "(none)". A path whose field is a `date`,
`size` or `number` orders the rows instead, newest or largest first and those without one last, in no
sections: a section per value of one would be a section per row. A section carries the kind of the field it groups by,
when the path is a field, so its heading can be drawn as that field would be.

`control_ui run` takes `{ panel, verb, selected?, input?, visible?, context? }`, where `verb` is the
`ref` the view gave, `selected` the row's id, and `visible` the ids of the rows the frontend shows now. A
verb using `$row` gets the row afresh, by listing its group. It returns one of:

- `{ kind: 'prompt', text }`: the prompt with its placeholders bound, for the frontend to submit.
- `{ kind: 'open', url }`: the value at the verb's `url`, to open.
- `{ kind: 'done', message? }`: the value at the verb's `result`, if any, to show.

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
| `groups[].by` | Collapsible sections, closed (open under a filter, or when they hold the selected row), in the order each value's first row comes: a ▸, the value in monospace (a session's: its conversation's title) and the number of rows at the right. Rows are indented under it, without the field whose `path` is `by`, which the heading shows. | `.cp-section`, `.cp-section-head`, `.cp-section-name`, `.cp-section-count` |
| `absent` | When no group is shown: "Not available here." and a button with the prompt. | `.cp-empty` |
| *no rows* | "Nothing here yet." for a single group; "None match." under a filter. | `.cp-empty` |
| a group's failure | Its message in red, in place of its rows. | `.cp-status.error` |
| `verbs[].result`, a failure | A status line under the heading, until the next verb or until another view is chosen. | `.cp-status` |
| `refresh` | Redraws the open panel only. A panel not open is listed afresh when opened. | |

### A row

```
 ▸ [label] [id………………]                  [date] [size]   [session][verb][verb]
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
are not drawn: a description is too long for a sidebar, so they are the row's tooltip. A row with `children`, `code` fields or shown
links can be expanded (a `<details>` with a ▸): those are drawn only when it is open.

| Slot | frontend-web | Class |
|---|---|---|
| `label` | Normal text. Keeps at least half the line (or 8em), and is cut short with "…" after that. | `.cp-label` |
| `id` | Grey monospace. Takes the width left over, so it is cut first. | `.cp-id` |
| `badge` | A small pill on the second line, one per element of an array. Its colour comes from its text (an FNV-1a hash picks one of 27 RGB points, mixed toward the theme's background and ink), so one word is one colour everywhere. Badges wrap; one longer than the line is cut with "…"; its tooltip is its text, after the field's `title` if any. A boolean shows the field's `title` (or its path) when true. | `.cp-badges`, `.cp-badge` |
| `date` | Right-aligned, grey: "now", "5m", "3h", "2d", then the date. The full date and time is its tooltip. | `.cp-meta` |
| `size` | Right-aligned, grey: B, KB or MB. | `.cp-meta` |
| `number` | Right-aligned, grey, with locale separators. | `.cp-meta` |
| `session` | A 💬 button before the verbs, shown on hover like them. Its tooltip is the field's `title` (or "in") and the conversation's title from the session list; clicking opens the conversation. | `.cp-verb` |
| `text` | Not drawn. Every text field of the row, each on its own line and prefixed by its `title`, is the row's tooltip. | |
| `code` | A preformatted block when expanded; an object is pretty-printed JSON. | `.cp-code` |
| style `error` | Red text; a red badge in place of the hashed colour. On `text`, nothing, as text is not drawn. | `.cp-error` |
| style `strike` | Struck through and dimmed. | `.cp-strike` |
| `title` | A tooltip on the field, except for `text` (in the row's tooltip). | |
| `when` | Rule 5. | |
| `verbs` (item) | Icon buttons at the line's right, in order, shown while the pointer is over the line. The icon, or the name without one; the name is the tooltip. | `.plugin-actions`, `.cp-verb` |
| the first item verb, when it has `url` | Also a click on the label (underlined on hover). Only a verb that opens something: a label is clicked casually, so one that changes things stays a button. | `.cp-opens` |
| `links` | Buttons when expanded. A `where` link reads "text N", greyed when N is 0, and opens the target filtered, with a chip to clear the filter. An `id` link opens the target with that row selected, its parents expanded. | `.cp-links`, `.cp-link`, `.cp-none` |
| `children` | Indented rows, drawn the same way, when expanded. | `.cp-children` |
| a selected row | Highlighted, scrolled into view. | `.cp-selected` |

### Verbs and inputs

| Slot | frontend-web |
|---|---|
| `input` | A modal form, one field per input: a select for `choices`, otherwise a required text box; `default` fills it. Cancel abandons the verb. |
| `choices: { panel }` | The other panel's rows: each row's `id` as the value, its first shown `label` as the text (resolved by `view`). |
| any verb | Shows "*name*…" in the status line and asks `control_ui run`. |
| `do` as a prompt | Closes the drawer on a narrow screen and submits the prompt `run` returns to the open conversation, creating one if none is open. |
| `do` as a call | When `run` returns, redraws the panel. |
| `result` | The value at that path, as the status line. Without `result`, the status clears. |
| `url` | Opens the value at that path in a new tab; "Nothing to open." if there is none. |

## Writing and checking a description

Start from a panel in [src/panels.ts](src/panels.ts) that looks like what you want; the plugins panel uses
nearly every slot. A small one:

```json
{
  "name": "gates", "title": "Permissions", "icon": "🛡️",
  "groups": [{ "list": { "tool": "gate_action", "params": { "action": "list" } }, "rows": "entries",
    "item": { "id": "id",
      "fields": [{ "path": "subject", "as": "label" }, { "path": "gate", "as": "id" },
                 { "path": "effect", "as": "badge" }],
      "verbs": [{ "name": "Clear", "icon": "×",
                  "do": { "tool": "gate_action", "params": { "action": "clear", "ids": ["$selected"] } },
                  "result": "message" }] } }],
  "verbs": [{ "name": "Clear shown", "icon": "×",
              "do": { "tool": "gate_action", "params": { "action": "clear", "ids": "$visible" } },
              "result": "message" }]
}
```

**Registration checks the structure** and refuses a malformed description, naming every problem by where
it is (`groups.0.item.verbs.1.do`): every path, condition and placeholder parses, every `$input.x` has an
`input`, `$visible` appears only in panel verbs, `$selected` and `$row` only where there is a row, and each
`as` has exactly one kind. It is synchronous and cheap.

**`check` adds the types.** Each call becomes a line `await tool["name"](params)` with every placeholder a
declared `any`, checked by `ToolTypeIndex` against the live contracts. A call to a tool not registered now
is noted and not failed, since a panel may describe a plugin loaded later. Paths cannot be checked against
results statically: run the list call and look at what it returns.

## Limits

What the format deliberately leaves out:

- **Sorting and filtering** are the list call's own params (`workspace_action query` takes `where` and
  `sort`).
- **Multi-select.** `$visible` covers the one real case (clear the shown gates).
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

- Who registers which description once the format has proved itself: each plugin its own, a theme plugin
  per frontend style, or both.
- Model-authored descriptions: a registry action, so the model can write a panel as it writes a dashboard.
- A preview action that runs each list call and reports which paths came back empty.
- The browser bundle: `url_for_resource` is only in the node server, so there a panel can list files and
  attachments but not open them.

## Design notes

**Alternatives considered.** *Management pages in an embed frame* (a registration is a name, an icon and
an HTML page, calling tools over `/tools`): fully capable and isolated, but every page builds its own list
UI, and it gives a chat frontend nothing. It remains the route for a surface that outgrows the format.
*Plugin code evaluated in the page against an `api` object*: the `api` becomes an unversioned contract, and
the code can break the host page.

**Why `Call` is typed only partly.** Typing a call needs the tool's `ToolContracts` augmentation in scope,
which a published plugin has only for its own tools and those in plugin-api (`plugin`, `provider`): a
type-only import of another plugin's package would break the type-check of anyone without it installed.
An arm's params type is also a pattern, not the whole input, so the compiler holds `tool` and `action` and
little more. `check` does the rest against the live contracts.

**Why `control_ui list` reports `registered` and `shown`.** A page outside the process cannot see the tool
registry, and probing an absent tool can hang during boot. With `shown` it offers only the panels it can
draw, without probing.

**Why views are resolved in the tool.** Every frontend would otherwise carry its own copy of path
resolution, conditions, placeholder binding, sections and link counts, and the copies would drift. A link's
count means listing another panel, which is cheaper where the tools are, and a panel is one call to trace.
The view says what each thing is and never where it goes: that stays the frontend's.

**Why media needed no hint of its own.** `url_for_resource` finds a name as a file id in any namespace, so
an attachment's id gets its `/files/session-media/` path like any workspace file.
