# Plugin-contributed management UI

Status: design agreed 2026-12-17; nothing is built. The first step is under *First implementation* below.

## The problem

Plugins keep arriving (email, storage, gates, skills, memory, function tools), and most bring things a
user wants to see and manage. Today every such surface is written by hand into frontend-web's
[app.js](../plugins/frontend/web/static/app.js): the Files, Plugins and Skills sidebar sections, the skill
editor, the tool-trigger modal. A new plugin's surface means editing the frontend, and a plugin that is not
loaded leaves code behind that has to fail quietly: three panels carry a hard-coded "Add the plugin named
exactly …" prompt for when their tool 404s. What frontend-web does not show ended up in a model-authored
dashboard (Tools, Providers, Gates, Services, Storage), because the UI has nowhere else to put it.

The goal: **a plugin's management surface appears when the plugin is loaded and is absent when it is not,
without any frontend knowing about it.** A frontend knows only core features: conversations, the composer,
the turn view.

## The decision

**A panel is a JSON description of a list and what can be done to its items, with no markup.** A frontend
renders it however it likes. frontend-web draws a list; frontend-telegram could answer a non-LLM command
such as `*plugins` with a dialog that lists the items, asks for one, and offers its verbs.

- **The tool interface does not change.** Tools are shaped for the LLM and for HTTP. A description says how
  to list items through a tool and which calls act on one; the frontend substitutes placeholders such as
  `$selected` and `$session` when it makes them.
- **A verb is a tool call or a prompt.** Many panel actions already submit a prompt to the conversation
  ("Remove the plugin '…'"), so that the LLM does the work and a gate can be asked and answered there. A
  verb asks no confirmation of its own: the tool's gate is the confirmation.
- **A description is data that anyone can supply.** A plugin may describe its own tools, or a supplementary
  plugin may describe another's, almost as a theme. A plugin carries no obligation to provide a panel, and
  one can be added later without touching the plugin it describes. A panel is shown when its tools are
  registered, whoever described it.
- **The registry is an optional plugin, not core.** It offers the `FrontendControlUI` service to producers
  (which register descriptions) and consumers (frontends, which read them). Both observe its mount with
  `services.mounted.observe({ key: 'FrontendControlUI', replay: true }, …)`. An embedder with no UI never
  loads it. web and telegram can both read the same descriptions.
- **The format is capped: paths and placeholder substitution, nothing more.** A surface that needs more
  (the skill editor, the trigger modal, storage reconcile) stays hand-built. When a second plugin asks for
  a feature the cap excludes, the answer is a hand-built surface, not a bigger format.

### Alternatives considered

- **Management pages in an embed frame** (a registration is a name, an icon and an HTML page, loaded
  through the `iframe[data-mb-embed]` bridge, calling tools over `/tools`). Fully capable and isolated, but
  every page builds its own list UI, it is web-only, and it gives telegram nothing. It remains the route for
  a surface that outgrows the format.
- **Plugin code evaluated in the page against an `api` object.** The `api` becomes an unversioned contract,
  and the code can break the host page.

## Audit: what the surfaces do today

### frontend-web (app.js)

| Surface | List | Verbs | Needs |
|---|---|---|---|
| Files | `workspace_action list` | delete; share (`share {namespace:'files', id, target}`); open | `$selected`; a target picked from another list (profiles); open |
| Plugins | `plugin list` → `loaded`, `failed`; `plugin discover_local` | prompts: Reload / Remove / Add | groups from two calls; children (a plugin's tools); state (runtime mismatch) |
| Skills | `skill_action list` → `skills` | adopt (when candidate); hide or unhide (by state); delete; edit → custom editor | conditions on verbs |
| Session media | `workspace_action query` + `media_action query`, by session | delete (each its own tool); open via `url_for_resource` | `$session`; two groups from two tools |
| Sessions | `session_action list` | rename (text input); hide, or unshare from `$profile`; detach | stays built in |
| Profiles | `profile_action list` | create (name + isolated); delete; `set_isolated` | inputs |
| Per-message | — | `session_edit` cut/fork/split/compact/summarise | not a list: belongs to the turn view |
| Decorations | `share owner '*'`, `trigger_action list` | — | annotations from a second plugin |

The trigger icon in the Plugins panel sits on each **tool** row within an expanded plugin: blue when any
trigger invokes that tool, from one `trigger_action list` grouped by `invoke.tool`; it opens the
tool-trigger modal.

### The model-authored dashboard

`workspace/dashboards/index.html` with one `view-<id>.js` per panel. Its shell, `makeBrowser`, is a generic
navigator (groups → rows with label, sub-line, badges, dot) beside a detail pane: the model built a list
library unprompted.

| Panel | List | Verbs |
|---|---|---|
| Gates | `gate_action list` → `entries`, grouped by `gate` | clear one; clear the shown (`ids: [...]`); `session-store {store: 'memory' \| 'settings'}` |
| Providers | `provider list` | probe one (`single_turn {provider, prompt}`) — the result is the point; probe all |
| Services | `plugin list` | read-only |
| Tools | `show_tools`, `tool_function types` | read-only |
| Storage | `storage_copy status`, `reconcile` | copy / restore with dry-run and conflict policy — custom |

### What fits

Nine fit: files, plugins, skills (the list; not the editor), session media, profiles, gates, providers,
services, tools. Storage and the per-message verbs do not; sessions stay built in by choice. Lost in the
nine: the files panel's "shared by" badge (a per-row annotation from another plugin). The trigger icon comes
back as a cross-link to a triggers panel (below).

## The grammar

One recursive item shape and three small string syntaxes; the rest is plain JSON. A model writes most
descriptions, so every rule is meant to be obvious from an example, and a frontend parses it with a split
on `.`, a check for `!` or `=`, and one regular expression.

```ts
interface Panel {
  name:     string;              // unique; what links and choices refer to
  title?:   string;
  icon?:    string;
  groups:   Group[];             // one unlabelled group = a flat list
  verbs?:   Verb[];              // panel verbs: no $selected; may use $visible
  absent?:  string;              // prompt offered when no group's tool is registered
  refresh?: string[];            // ItemChange namespaces / registries that re-query the panel
}

interface Group {
  label?: string;
  list:   Call;                  // always a tool call: its result is parsed
  rows:   Path;                  // the array in the result ("" = the result itself)
  item:   Item;
}

interface Item {
  id:        Path;               // machine identity: becomes $selected; unique within the panel
  fields:    Field[];            // what to show, each with a display hint
  children?: { rows: Path; item: Item };
  verbs?:    Verb[];
  links?:    Link[];
  open?:     Verb;               // what choosing the row does
}

interface Field {
  path:   Path;
  as:     FieldKind | (FieldKind | FieldStyle)[];   // one kind, alone or listed with styles
  when?:  Cond;                  // shown only when this holds
  title?: string;                // a badge's text when the value is a boolean; a tooltip otherwise
}

type FieldKind =
  | 'label'                      // human-readable name: the row's main text
  | 'id'                         // machine-readable: monospace, copyable
  | 'text'                       // secondary line or description
  | 'badge'                      // short and stand-alone, beside the label
  | 'date'                       // ISO string or epoch ms, shown relative or local
  | 'size'                       // bytes, shown as KB / MB
  | 'number'
  | 'code'                       // preformatted
  | 'session';                   // a session id: a way into that conversation, which no tool can open

type FieldStyle =
  | 'error'                      // something went wrong: a plugin that failed to load
  | 'strike';                    // present but unusable: a plugin for another runtime

interface Verb {
  name:    string;
  icon?:   string;
  when?:   Cond;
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

Without display hints a row is pretty-printed JSON. The hints let a frontend lay out a row (label first, id
in monospace, badges beside, dates and sizes formatted) and let telegram decide what goes in a one-line
button and what goes in the detail message.

### `Call` is typed by the tool types

On the wire `Call` is `{ tool: string, params? }`. In TypeScript, `Panel<TypedCall>` holds `tool` to a key of
`ToolContracts` and the arm's discriminant to its literal, with a placeholder allowed wherever a value goes.
That needs the tool's augmentation in scope, which a published plugin has only for its own tools and those
in plugin-api (`plugin`, `provider`): a type-only import of another plugin's package would break the
type-check of anyone without it installed. An arm's params type is a pattern, not the whole input, so the
compiler holds `tool` and `action` and little more. The whole call is checked by `check` (below), through
`ToolTypeIndex` against the live contracts.

### Path

Dot-separated keys: `"loaded"`, `"invoke.tool"`, `""`. No `[]`, no wildcards, no expressions. A missing key
resolves to undefined, and a field that resolves to undefined is not shown. Arrays appear only at `rows`.

### Cond

`"path"` (truthy), `"!path"` (falsy), `"path=value"` (string-equal, or contains when the path holds an
array) and `"!path=value"`. The value may be `$runtime`, `$session` or `$profile`, the placeholders known
without a row: `"!matbotRuntime=$runtime"` holds for a plugin that cannot run here. No `&&`: a verb that
needs two conditions is a sign the panel is outgrowing the format.

A style that depends on the row is two fields with opposite conditions, one with the style and one
without.

### Placeholders

| Token | Value |
|---|---|
| `$selected` | the row's `id` |
| `$row.<path>` | any value in the row |
| `$session` | the current session id (the chat, in telegram) |
| `$profile` | the current profile name |
| `$runtime` | the host's runtime, `node` or `browser` |
| `$visible` | the ids of the rows shown now; panel verbs only |
| `$input.<name>` | the answer to that input |
| `$$` | a literal `$` |

- **In `Call.params`** a string that is exactly a token, as a value or as an array element, is replaced,
  keeping the value's type (`$visible` becomes an array). Nothing is interpolated into a longer string.
- **In a prompt** tokens are interpolated, each value inserted as a JSON string literal: a stored name is
  data from storage that others may have written, and quoting keeps it from reading as an instruction.
- **In `Link`** placeholders resolve against the source row; `where` keys are paths in the target row.

### Rules a frontend follows

1. A group is shown iff its `list.tool` is registered. A panel is shown iff one of its groups is; if none
   is and `absent` is set, it shows only the `absent` prompt, as a verb.
2. A verb on an item is an item verb, one on the panel a panel verb: placement is the only distinction.
3. After a verb succeeds the panel re-queries. `refresh` is for changes made elsewhere.
4. A link to an unregistered panel is hidden. A `where` link shows its match count when the target's list
   is loaded (the trigger icon's blue-or-grey). An `id` link searches every level of the target.
5. A failure is shown with its text; a 404 is "not available". No retry.

### Deliberately absent

- Sorting and filtering: the list call's own params (`workspace_action query` takes `where` and `sort`).
  A text filter over the rows is the frontend's choice.
- Multi-select: `$visible` with the frontend's filter covers the one real case (clear the shown gates).
- Merging two tools into one list: two groups in one panel (session media: Files, Attachments).
- Per-row annotations from another plugin. Filtered links with counts replace most of them.

### Examples

```json
{
  "name": "plugins", "icon": "🔌",
  "groups": [
    { "label": "Loaded", "list": { "tool": "plugin", "params": { "action": "list" } }, "rows": "loaded",
      "item": { "id": "specifier",
        "fields": [{ "path": "name", "as": "label" }, { "path": "version", "as": "badge" },
                   { "path": "description", "as": "text" }],
        "verbs": [{ "name": "Remove", "icon": "×", "do": "Remove the plugin $row.specifier" }],
        "children": { "rows": "tools", "item": { "id": "name",
          "fields": [{ "path": "name", "as": "id" }, { "path": "description", "as": "text" }],
          "links": [{ "panel": "triggers", "text": "Triggers", "where": { "invoke.tool": "$selected" } }] } } } },
    { "label": "Failed", "list": { "tool": "plugin", "params": { "action": "list" } }, "rows": "failed",
      "item": { "id": "specifier",
        "fields": [{ "path": "specifier", "as": "label" }, { "path": "error", "as": "text" }],
        "verbs": [{ "name": "Retry", "icon": "↻", "do": "Reload the plugin $selected" },
                  { "name": "Remove", "icon": "×", "do": "Remove the plugin $selected" }] } },
    { "label": "Available", "list": { "tool": "plugin", "params": { "action": "discover_local" } }, "rows": "",
      "item": { "id": "name",
        "fields": [{ "path": "name", "as": "label" }, { "path": "description", "as": "text" }],
        "verbs": [{ "name": "Add", "icon": "+", "do": "Add the plugin $selected" }] } }
  ],
  "verbs": [{ "name": "Install", "icon": "+", "input": { "spec": { "prompt": "Package name or URL" } },
              "do": "Install the plugin $input.spec" }]
}
```

```json
{
  "name": "gates", "icon": "🛡",
  "groups": [{ "list": { "tool": "gate_action", "params": { "action": "list" } }, "rows": "entries",
    "item": { "id": "id",
      "fields": [{ "path": "subject", "as": "label" }, { "path": "gate", "as": "id" },
                 { "path": "effect", "as": "badge", "when": "effect=deny" }],
      "verbs": [{ "name": "Clear", "do": { "tool": "gate_action", "params": { "action": "clear", "ids": ["$selected"] } } }] } }],
  "verbs": [
    { "name": "Clear shown", "do": { "tool": "gate_action", "params": { "action": "clear", "ids": "$visible" } },
      "result": "message" },
    { "name": "Session answers", "input": { "store": { "prompt": "Keep session answers", "choices": ["memory", "settings"] } },
      "do": { "tool": "gate_action", "params": { "action": "session-store", "store": "$input.store" } } }
  ]
}
```

A triggers panel lists `trigger_action list` → `triggers`, with remove as an item verb and add as a prompt
verb ("Add a trigger that calls $input.tool when …"): the LLM writes the conditions, so the format needs no
condition editor.

### Authoring by a model

Registration checks the structure and refuses a malformed description, naming every problem by where it
is (`groups.0.item.verbs.1.do`): every `Cond`, path and placeholder parses, every `$input.x` has an `input`,
`$visible` appears only in panel verbs, and `$selected`/`$row` only where there is a row. It is synchronous
and cheap, so it never waits on anything.

`check` (the `control_ui` tool's `check` action, or `FrontendControlUI.check`) is what an author runs. It
adds the types: each call becomes a line `await tool["name"](params)` with every placeholder a declared
`any`, checked by `ToolTypeIndex` against the live contracts. A call to a tool not registered now is noted
and not failed, since a panel may describe a plugin loaded later. Paths cannot be checked against results
statically; a preview action that runs each `list` and reports which paths came back empty is still to come.

## Layout in frontend-web

Like VS Code: a vertical strip of icons on the left chooses the active panel, the panel's list sits beside
it, and the session takes the rest. The top icon is Conversations, the default: the session list, built in.

## First implementation

The easy route first; removing the existing hand-built panels from frontend-web is a job of its own.

1. **One new plugin**, `@matatbread/matbot-control-ui` in `plugins/frontend/control-ui` (a bridge between
   frontends rather than a frontend), offers `FrontendControlUI` (`register` → `withdraw`, `list`, `get`,
   `check`) and the `control_ui` tool (`list`, `check`), and registers five descriptions of its own: plugins,
   gates, triggers, files, media (attachments, opened through `url_for_resource`, which finds a media id too). A change is a `RegistryChange` with `registry: 'panels'`. *Done.*
2. **frontend-web** has the icon strip inside its sidebar, so the narrow-screen drawer and the resizer are
   unchanged: Conversations first and the default, then Skills, then one icon per described panel whose tools
   are registered (or which has an `absent` prompt). The renderer in app.js knows no panel by name. It reads
   the registry through `control_ui list`, over the `/tools` route it already has; `list` also reports
   which of the tools the panels call are registered now, so a page outside the process hides an absent
   group, verb or link without probing for it. It re-reads on a `panels` or `tools` `RegistryChange`, and
   redraws the open panel on an `ItemChange` or `RegistryChange` its `refresh` names. A filtered link shows
   its count and opens the target filtered, with a chip to clear it; an id link opens the target with that
   row selected and its parents expanded. Inputs are a modal form. *Done.*
3. **Skills is a special case**: its own icon, holding the existing skill list and editor. *Done.*
4. *Done.* The built-in Workspace and Plugins sections are gone from frontend-web, and the per-tool
   trigger modal with them: the Files, Plugins and Triggers panels replace them. What they did that no
   description can yet say:
   - **Upload.** The Workspace heading's button and the drop onto the section wrote files with
     `workspace_action write`. An input that takes a file, not text, would bring it back. Attaching to the
     conversation still works.
   - **Sharing a file with another profile, and marking one shared in as read-only.** Both are the
     profiles plugin's, so they are a supplementary description's to add, as for sessions.
   - **The dot on a file changed since it was opened.** That is state the frontend kept, not a field of a row.
   - **A structured trigger editor.** The Triggers panel changes a trigger by prompt.

## Open questions

- Who registers which description once the first plugin has proved the format: each plugin its own, a
  theme plugin per frontend style, or both.
- Two descriptions with the same `name`: decided for now as the later replaces the earlier and withdrawing it
  restores the earlier (a theme).
- Model-authored descriptions: a registry tool action, so the model can write a panel as it writes a
  dashboard today.
- Browser runtime: the frontend would read the registry in-page rather than over a route.
