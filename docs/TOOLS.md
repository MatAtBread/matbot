# Writing a tool

A tool is a function the model can call. This page builds one up in stages: the basic shape, a typed
contract, streaming output, errors, what a running tool can reach, tools with several actions, asking
the user, and permission gates for anything privileged.

It's for plugin authors. If you haven't written a plugin before, start with the walkthrough in
[DEVELOPING.md](DEVELOPING.md#your-first-plugin-step-by-step), which covers packaging and loading.
Every first-party tool's contract is listed in [TOOLS-REFERENCE.md](TOOLS-REFERENCE.md).

---

## The shape of a tool

```ts
import type { Tool, ToolEvent, ToolContext } from '@matatbread/matbot-plugin-api';

const myTool: Tool = {
  name:        'search',
  description: 'Search the index and return matching hits.',
  inputSchema: {
    type:       'object',
    required:   ['query'],
    properties: {
      query: { type: 'string', description: 'Search terms.' },
    },
  },
  executor: {
    async *execute(input, ctx): AsyncIterable<ToolEvent> {
      const { query } = input as { query: string };
      yield { type: 'stdout', chunk: `Searching for "${query}"...\n` };
      yield { type: 'result', value: { hits: [] } };
    },
  },
};
```

A tool has four parts:

- **`name`** is what the model calls it by.
- **`description`** is what the model reads to decide when to use it and how. Write it for the model:
  what the tool is for, and anything it needs to know to call it well.
- **`inputSchema`** is a JSON Schema for the parameters. Keep it loose: check the details in your code,
  where you can give a useful error.
- **`executor.execute`** does the work. It is an async generator: rather than returning a value, it
  `yield`s events as it goes and finishes with a `result`. That lets a slow tool show progress and stream
  its output while it runs.

---

## Typed results (`ToolContracts`)

As written above, nothing outside the tool knows what it returns: its result is `unknown` to every
caller. A **contract** fixes that. You declare it once, by adding your tool to the `ToolContracts`
interface, keyed by the tool's `name` (the same technique as `MarkerData` and `MatbotServices`; see
[Open-registry augmentation](DEVELOPING.md#open-registry-augmentation)).

Each entry is a `ToolContract<Result, Params>`, pairing a result with the parameters that produce it.
Even a tool with one action declares **one** such entry. (Never a bare `name: Result`, which gives no
callable signature on the `tool` proxy.)

That declaration is the **single source of truth**. Bind the executor to it with
`ToolExecutor<ToolResultOf<'name'>>` (or `Tool<…>`), and the compiler checks every `result` you yield
against it, so the tool and its declared type can't drift apart:

```ts
import type { Tool, ToolContract, ToolResultOf, ToolContext } from '@matatbread/matbot-plugin-api';

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts { search: ToolContract<{ hits: string[] }, { query: string }> }
}

const myTool: Tool<ToolResultOf<'search'>> = {
  name: 'search', /* … */
  executor: {
    async *execute(input, ctx) {            // return type inferred: ToolEvent<{ hits: string[] }>
      yield { type: 'result', value: { hits: [] } };
    },
  },
};
```

Code calling your tool now gets the real type without having to check it. `invokeTool(machine,
'search', …)` is typed `AsyncIterable<ToolEvent<{ hits: string[] }>>`, and `toolResult(events)` resolves
to `{ hits: string[] }`. (`toolResult` is the structured counterpart to `toolText`, which turns the result
into a string.) An unregistered name resolves to `unknown`.

This is purely about types: nothing is validated at run time by the contract itself. (The
`ts-validation` plugin does check calls against it.) A tool whose result really is unknown, such as
`http`'s parsed JSON, still declares an entry, with `unknown` as its result:
`ToolContract<unknown, { url: string; … }>`.

---

## Streaming, results and other events

Everything a tool reports is an event it yields:

| Event | Fields | Meaning |
|---|---|---|
| `stdout` | `chunk: string` | Streaming output |
| `stderr` | `chunk: string` | Streaming error output |
| `progress` | `pct: number`, `message?: string` | Progress (0–100) |
| `result` | `value: unknown` | Final result (JSON-serialisable) |
| `file` | `handle: FileHandle` | Output file reference |
| `model-content` | `content: ModelContent[]` | Media for the *model* to read; see [Tool media](MEDIA.md#tool-media-the-pull-path) |
| `marker` | `creator: string`, `data: unknown` | Emit a durable marker (see [Markers](HOOKS.md#markers)); the host stamps where it came from |
| `error` | `message: string`, `code?: number`, `failure?: FailureClass`, `stdout?: string`, `stderr?: string` | Expected tool error |

`result`, `model-content` and `marker` are independent of each other. A tool may yield a result and no
markers, a marker and no result (a silent side effect), or show the model an image while its `result` is
a one-line summary. The lasting record of what a tool did is its `result`.

---

## When things go wrong

**Yield `{ type: 'error' }` for failures you expect** (bad input, a missing file, an upstream that said
no). **Throw only for the unexpected.**

**Say whether trying again could help.** matbot never retries on anyone's behalf (see
[The ideas behind matbot](IDEAS.md#9-matbot-reports-failures-it-does-not-retry-them)): the model reads
your error and decides what to do next, and it needs more than prose to decide well. When you know, set
`failure` on the event (or on what you throw, with `withFailure`):

- **`unavailable`**: it may work later (a busy upstream, a lost race);
- **`denied`**: not allowed, and asking again changes nothing;
- **`invalid`**: the input is wrong.

The model sees it beside your message as `{ error, failure }`. When you don't know, leave it out rather
than guessing. An error you catch from a store or an upstream may already carry one (`failureOf(e)`), so
pass it on rather than flattening the error to a string:

```ts
} catch (e) {
  const failure = failureOf(e);
  yield { type: 'error', message: `Lookup failed: ${String(e)}`, ...(failure !== undefined ? { failure } : {}) };
}
```

A tool you *call* fails the same way. `toolResult`, `toolText` and the `tool` proxy throw an `Error`
whose message is the callee's, with its `code`, `failure`, `stdout` and `stderr` kept on it, and
`toolErrorDetail(e)` reads them back. Pass them on when you report the failure, or the model sees
"Process exited with code 1" without the stderr that says why. `tool_function` does this for a body's
calls.

---

## What a running tool can reach: `ToolContext`

Each call gets a context, the second argument to `execute`:

```ts
interface ToolContext {
  callId:      string;
  session:     Session;
  signal:      AbortSignal;
  vault:       Vault;
  provider?:   string;       // the provider key driving the current turn
  workdir?:    string;
  files?:      FileStore;
  appender?:   SessionAppender;             // an ephemeral run's appender; prefer it when present
  turnTools?:  ReadonlyMap<string, Tool>;   // tools that exist for this turn only
  callStack?:  readonly CallFrame[];        // this call and the calls it is made inside — forward it
  turn?:       string;                      // the turn's traceId — forward it
  prompt:      PromptFn;     // (question, default?) | (field: FormField) => Promise<string>
  gate(req: PermissionRequest): Promise<PermissionDecision>;   // ask permission — see Declaring a gate
  gateSnapshot(): Promise<(req: PermissionRequest) => PermissionDecision>;  // for a synchronous call site
  loadPlugin(specifier: string, refresh?: boolean): Promise<MatbotPlugin>;  // refresh: re-download a remote
  unloadPlugin(specifier: string): Promise<boolean>;
}
```

The ones you'll use most:

- **`ctx.signal`** fires when the user presses Ctrl+C or the session is cancelled. Pass it on to
  subprocesses, `fetch` calls and timers, so your tool stops when asked.
- **`ctx.session`** is the conversation the call is part of.
- **`ctx.vault`** looks up secrets by name.
- **`ctx.prompt()`** asks the user a question (see below).
- **`ctx.gate()`** asks the installation's permission policy (see [Declaring a gate](#declaring-a-gate)).

There is no `principal` field. The identity a call runs as is **ambient** (see
[The ideas behind matbot](IDEAS.md#7-identity-travels-with-the-work)): read it with
`currentPrincipal()` from `@matatbread/matbot-plugin-api`.

**Calling another tool.** Pass your own context to `invokeTool`, which carries `callStack`, `turn` and
`turnTools` on. That is how the tool you call, and its permission gates, learn who is asking.

---

## Several related actions: one tool with an `action`

When a plugin would otherwise offer several `noun_verb` tools for one subject, the preferred style is a
single `noun_action` tool with an `action` field. There are two reasons:

- The description explains the subject **once**, instead of repeating it in every tool.
- The per-action parameters can be written as a TypeScript discriminated union, which models read more
  reliably than JSON Schema's `oneOf`.

`inputSchema` stays loose (`required: ['action']`), and the executor checks each action's own
requirements. See [tools](design/tools.md) for the full reasoning.

```ts
const mcpAction: Tool = {
  name: 'mcp_action',
  description: `Manage MCP server connections.

  type McpAction =
    | { action: 'add';    name: string; endpoint: string }
    | { action: 'list' }
    | { action: 'remove'; name: string };`,
  inputSchema: {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['add', 'list', 'remove'] },
      name:   { type: 'string' },
      endpoint: { type: 'string' },
    },
  },
  executor: {
    async *execute(input, ctx) {
      const act = input as McpAction;
      switch (act.action) {
        case 'add':    /* … */ break;
        case 'list':   /* … */ break;
        case 'remove': /* … */ break;
        default: yield { type: 'error', message: `Unknown action.` };
      }
    },
  },
};
```

### Typing each action's result

A multi-action tool is an odd kind of overloaded function: what it returns depends on what you pass it.
To type that, register it as a union of `ToolContract<Result, Args>` *entries*, each pairing a result
with the parameter *pattern* that selects it. `invokeTool` matches a call's parameters against them and
narrows to the matching entry:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    mcp_action:
      | ToolContract<{ message: string; tools: string[] }, { action: 'add'    }>
      | ToolContract<{ servers: string[] },                { action: 'list'   }>
      | ToolContract<{ message: string },                  { action: 'remove' }>;
  }
}
// invokeTool(machine, 'mcp_action', { action: 'list' }) → result is { servers: string[] }
```

A few details:

- The discriminant can be any field or fields, not just `action`. (`background_job` keys on whether
  `interval` is present.)
- Key each entry on the discriminant only, not the full input, so that a call carrying just that field
  matches.
- When no entry matches (the discriminant isn't a literal, or is absent), the result falls back to the
  union of all the entries, which is always safe.
- `ToolResultOf<'name'>` unwraps the entries to that union, so binding the executor works as before.

A result whose keys or fields depend on the call's own parameters can say so with a third argument: the
exact signature `await tool.your_tool(params)` should have. The first two arguments still describe every
call, for the executor, the wire and validation:

```ts
interface ToolContracts {
  fetch_all: ToolContract<
    Record<string, Page>,
    Record<string, { url: string }>,
    <P extends Record<string, { url: string }>>(params: P) => Promise<{ [K in keyof P]: Page }>
  >;
}
```

---

## Asking the user something

`ctx.prompt()` asks the user a question through whatever the frontend offers: a line in the terminal, a
form in the web UI. Use it sparingly, for things only the user can tell you, or for actions that can't
be undone. (For allow-or-deny decisions, use a [gate](#declaring-a-gate) instead.)

**If you branch on a `select`'s answer, give each option a value.** `FormField.options` takes either a
bare string (the value and the label are the same) or a `{ value, label }` pair. The frontend shows
`optionLabel(o)` and answers with `optionValue(o)`, and `default` names a *value*.

Always compare against the value, never the displayed text. A label is cosmetic: it can be reworded or
translated, and treating it as an identity is a real trap. The permission gate once offered *Allow* and
*Always allow "…"*, and matching the answer against the text read the first as the second. `confirm`
already works this way (`CONFIRM_YES` and `CONFIRM_NO` are tokens, not labels). Options whose text *is*
the answer, such as `ask_user`'s (where they are the user's own words, and `allowOther` free text arrives
the same way), stay bare strings.

---

## Declaring a gate

Some operations deserve the user's acceptance before they happen: installing code, rewriting
configuration, connecting to a remote party, replacing another plugin's tool. A tool doing one of these
**doesn't ask the user itself**. It declares what it needs, and lets the installation's policy decide.
That way an installation can change *how* permission is obtained (ask a person, consult a list, refuse
outright) without any tool changing. [Permission gates](design/permission-gates.md) explains the design.

### Step 1: Declare the gate

Declare the gate with the parts of what it acts on, by adding it to `PermissionGates`. (This is the same
open-registry technique as `ToolContracts`.) The key is the gate's full id, `<tool>.<gate>`:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface PermissionGates {
    /** Send a request to this origin — scheme, host and port exactly. */
    'http.request': { origin: string };
  }
}
```

### Step 2: Ask it

Ask the gate, naming the parts:

```ts
const permit = await ctx.gate({
  gate:     'http.request',              // the full id, as declared
  subject:  { origin },                  // the declared parts — the policy keys its memory on these
  label:    `Send a request to **${origin}**?`,   // the prose naming the act; rendered verbatim
  fallback: false,                       // what happens with nobody to ask and no policy
});
if (!permit.allowed) {
  yield { type: 'result', value: { message: refusalMessage(permit) } };
  return;
}
```

### Step 3: Document it

Adding a gate id adds to a small, documented vocabulary. List it in your plugin's README and in
[SECURITY.md](SECURITY.md#what-is-gated), so an installation can write an answer for it in advance. An id
the policy doesn't recognise is always asked about, never allowed.

### The rules, and why

Five rules come with gates. Each follows from how the mechanism works, rather than from taste.

- **The gate is yours.** The host checks that `<tool>` is the tool asking, or a tool your plugin
  registers, so a plugin can't ask another plugin's gate. A tool with the same name in the other runtime
  reaches the same id, which is the point: one answer covers both. A tool whose *name* is built at run
  time asks under a fixed tool its plugin also registers (a `function-tools` function asks under
  `tool_function`); otherwise each instance would invent a gate id nobody could configure.

  The subject is the declared parts, never a string, so that a standing answer can leave a part out
  ("any function", "any key at this origin"). `standing` offers those broader answers at the prompt, and
  `hierarchy` names a part whose values nest (a directory covering its files). `caller` is a part of
  every gate that you never fill in yourself: the policy fills it from the call stack.
- **`fallback` is your call site's answer when nobody can be asked**, not a preference. Use `false` for
  anything that installs, rewrites or connects. Use `true` only where going ahead with nobody present is
  the documented behaviour (core's `tools.overwrite` is the one such case in the repo).
- **Gate only what is allow-or-deny.** A gate is yes-or-no by design. Anything that *asks for a value*
  (a secret, an API key, a question) is `ctx.prompt`, never a gate. That is what keeps permission
  decisions free of routing rules.
- **A refusal has one shape.** `allowed: false` means "not permitted", whether a person just said so or a
  stored answer did. Yield your ordinary cancelled result; there is no denial error to catch.
- **Report the `source`; never branch on it.** The decision is an object, so `if (!await ctx.gate(…))`
  is always false: test `.allowed`. `source` says which part of the policy answered (`user`,
  `configuration`, `fallback`, or a layer name a replacement policy invented; the list is open), and
  `refusalMessage(permit)` turns it into a sentence to hand back.

  Do that rather than writing `Cancelled.` A bare cancellation looks to a model like a malfunction, so it
  retries with a different spelling, hunts for the bug, or looks for a way round the gate. Pass your own
  words for the action where you have them: `refusalMessage(permit, \`Import of '${spec}'\`)`.

### Supplying a policy instead

To change *how* decisions are made (approve from a console, consult a roster, compile the rules in),
register a `PermissionGate`. Capture the one you're replacing, so the two compose whichever loads first:

```ts
const previous = services.PermissionGate;        // the CONCRETE gate you are displacing
await services.register('PermissionGate', {
  async decide(req, ask, context) {
    // `source` names YOUR layer, in your own words: it is what the refusal reported to the caller says.
    if (req.gate === 'plugin.add') return { allowed: roster.allows(req.subject), source: 'acme-roster' };
    return previous.decide(req, ask, context);   // everything else keeps behaving as it did, SOURCE included
  },
  async snapshot(context) {                      // the same rules, for a synchronous call site
    const rest = await previous.snapshot(context);
    return req => req.gate === 'plugin.add' ? { allowed: roster.allows(req.subject), source: 'acme-roster' } : rest(req);
  },
});
```

Capturing works because this is the one registry key the host does **not** wrap in a forwarding proxy.
Read it, and you hold the policy that was current then, not a reference that would follow the next swap
(which would be your own gate, delegating to itself for ever). Read it *before* you register, and don't
keep it anywhere that outlives your plugin.

`ask` is the prompt channel for that call, or `undefined` when **no person can be reached** (during
startup, in a background task, through `POST /tools/:name`, or from a frontend that can't ask).
Unloading your plugin puts back the gate you replaced: the host's default, which asks, unless another
plugin's was current.

Two things to know before you write one:

- **A standing answer is a decision, not a channel.** It applies at every way in, so allowing a gate
  outright also allows it for callers with no person behind them.
- **The boundary is only as strong as the tools the install grants.** The default policy keeps its
  answers in `.data/settings/`, which any shell tool can write. A deployment that needs a real boundary
  compiles its rules in, rather than storing them where the model can reach.

Both are *policy* decisions, and a policy has what it needs to make them differently. `ask ===
undefined` identifies a caller with no person behind it (`POST /tools/:name`, a trigger, startup), so
refusing there regardless of any stored answer takes four lines. And `decide` runs as the ambient
principal, so `tryCurrentPrincipal()` says *who* is asking without anything being passed in. That is why
neither is a field on `PermissionRequest`: a request describes the action, and the context of the call
is already in scope.
