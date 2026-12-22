# Writing a tool

For plugin authors. The plugin contract, packaging and loading are in [DEVELOPING.md](DEVELOPING.md); every first-party tool's contract is in [TOOLS-REFERENCE.md](TOOLS-REFERENCE.md).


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

## Multi-action tools (preferred convention)

When a plugin would otherwise expose several `noun_verb` tools for one noun, the
preferred style is a single `noun_action` tool with an `action` discriminator. The
description teaches the domain once and carries the per-action contract as a TypeScript
discriminated union (LLMs read TS unions more reliably than JSON-Schema `oneOf`).
`inputSchema` stays loose (`required: ['action']`); the executor enforces per-action
requirements. See [tools](design/tools.md) for the full rationale.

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

## `ToolEvent` variants

| Event | Fields | Meaning |
|---|---|---|
| `stdout` | `chunk: string` | Streaming output |
| `stderr` | `chunk: string` | Streaming error output |
| `progress` | `pct: number`, `message?: string` | Progress (0–100) |
| `result` | `value: unknown` | Final result (JSON-serialisable) |
| `file` | `handle: FileHandle` | Output file reference |
| `model-content` | `content: ModelContent[]` | Media for the *model* to read — see [Tool media](MEDIA.md#tool-media-the-pull-path) |
| `marker` | `creator: string`, `data: unknown` | Emit a durable marker (see [Markers](HOOKS.md#markers)); the host stamps where it came from |
| `error` | `message: string`, `code?: number`, `failure?: FailureClass`, `stdout?: string`, `stderr?: string` | Expected tool error |

Throw only for unexpected failures; yield `{ type: 'error' }` for expected ones.

**Say whether trying again could help.** matbot never retries on a caller's behalf: the model reads your
error and decides, and it needs more than prose to decide well. Set `failure` on the event (or on what you
throw, with `withFailure`) when you know it: `unavailable` (it may work later: a busy upstream, a lost
race), `denied` (not allowed, and asking again changes nothing), `invalid` (the input is wrong). The model
sees it beside your message as `{ error, failure }`. Leave it out when you don't know; don't guess. An
error you catch from a store or an upstream may already carry one (`failureOf(e)`), so pass it on rather
than flattening the error to a string:

```ts
} catch (e) {
  const failure = failureOf(e);
  yield { type: 'error', message: `Lookup failed: ${String(e)}`, ...(failure !== undefined ? { failure } : {}) };
}
```

A tool you CALL fails the same way: `toolResult`, `toolText` and the `tool` proxy throw an `Error` whose
message is the callee's, with its `code`, `failure`, `stdout` and `stderr` kept on it, and
`toolErrorDetail(e)` reads them back. Pass them on when you report the failure, or the model sees "Process
exited with code 1" without the stderr that says why — `tool_function` does this for a body's calls.

`result`, `model-content` and `marker` are independent: a tool may yield a result and no markers, a
marker and no result (a silent side-effect), or show the model an image whose `result` is a one-line
summary. The durable record of what a tool did is its `result`.

## Typed results (`ToolContracts`)

`ToolEvent` is generic — `ToolExecutor<R>` yields `ToolEvent<R>` — so a tool declares its call contract
by augmenting the `ToolContracts` interface (the same pattern as `MarkerData` / `MatbotServices`), keyed
by the tool's `name`. Each entry is a `ToolContract<Result, Params>` arm pairing the result with the
params that produce it — a single-action tool declares **one** arm (never a bare `name: Result`, which
yields no callable `tool` proxy signature). That augmentation is the **single source of truth**: bind the
executor to it with `ToolExecutor<ToolResultOf<'name'>>` (or `Tool<…>`), and the compiler checks every
`result` yield against it — so the executor and the registry can't drift.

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

A caller then recovers the concrete type without narrowing: `invokeTool(machine, 'search', …)` is typed
`AsyncIterable<ToolEvent<{ hits: string[] }>>`, and `toolResult(events)` resolves to `{ hits: string[] }`
(the structured counterpart to `toolText`, which collapses the result to a string). An unregistered name
resolves to `unknown`. This is purely type-level — no runtime validation. A genuinely-`unknown` result
(e.g. `http`'s parsed JSON) still declares an arm, just with `unknown` as its result:
`ToolContract<unknown, { url: string; … }>`.

**Per-action narrowing.** A multi-action tool is a weird overloaded function — its result depends on its
params. Register it as a union of `ToolContract<Result, Args>` *arms*, each pairing a result with the
discriminating params *pattern* that selects it; `invokeTool` matches the call's params and narrows to
the matching arm. The discriminant is any field(s), not just `action` (`background_job` keys on `interval`'s
presence). Key on the discriminant only, not the full input, so a call carrying just that field matches;
when no arm matches (a non-literal or absence discriminant), the result soundly falls back to the union of
all arms. `ToolResultOf<'name'>` unwraps the arms to that union, so the executor binding is unchanged.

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

A result whose keys or fields depend on the call's own params can say so with a third argument, the exact
signature `await tool.your_tool(params)` should have. The first two still describe every call, for the
executor, the wire and validation:

```ts
interface ToolContracts {
  fetch_all: ToolContract<
    Record<string, Page>,
    Record<string, { url: string }>,
    <P extends Record<string, { url: string }>>(params: P) => Promise<{ [K in keyof P]: Page }>
  >;
}
```

## `ToolContext`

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

A tool calling another tool passes its own context to `invokeTool`, which carries `callStack`, `turn` and
`turnTools` on: that is how the callee's gate learns who is asking.

`ctx.signal` is aborted on Ctrl+C or session cancellation — propagate it to
sub-processes, fetch calls, and timers. `ctx.prompt()` asks the user a question via the
host's readline/form system; use sparingly, only for irreversible actions. There is no
`principal` field — the security principal is carried **ambiently**; read it with
`currentPrincipal()` from `@matatbread/matbot-plugin-api`.

**If you branch on a `select`'s answer, give each option a value.** `FormField.options` takes a bare
string (value === label) or a `{ value, label }` pair; the frontend renders `optionLabel(o)` and
answers with `optionValue(o)`, and `default` names a *value*. Compare against the value, never the
rendered prose — a label is cosmetic, rewordable and potentially localised, and treating it as an
identity is a live footgun: the permission gate offered *Allow* and *Always allow "…"*, and matching
the answer against prose read the first as the second. `confirm` has always worked this way
(`CONFIRM_YES` / `CONFIRM_NO` are tokens, not labels). Options whose text IS the answer — `ask_user`,
where they are the user's own words and `allowOther` free text arrives on the same channel — stay
bare strings.

## Declaring a gate

A **privileged** operation — one whose effect a user would want to accept before it happens:
installing code, rewriting config, connecting a remote party, replacing another plugin's tool —
does not ask the user itself. It declares what it needs and lets the installation's policy decide:

Declare the gate first, with the parts of what it acts on, by augmenting `PermissionGates` — the same
open-registry technique as `ToolContracts`. The key is the full id, `<tool>.<gate>`:

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface PermissionGates {
    /** Send a request to this origin — scheme, host and port exactly. */
    'http.request': { origin: string };
  }
}
```

Then ask it, naming the parts:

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

Five rules, all of which follow from the seam rather than from taste:

- **The gate is yours.** The host checks that `<tool>` is the asking tool or a tool your plugin
  registers, so a plugin cannot ask another's gate. A same-named tool in the other runtime reaches the
  same id — which is the point: one policy answer covers both. A tool whose NAME is built at run time
  asks under a fixed tool its plugin also registers (a `function-tools` function asks under
  `tool_function`): otherwise each instance invents a gate id nobody can configure. The subject is the
  declared parts, never a string, so a standing answer can leave a part out (any function, any key at
  this origin); `standing` offers those wider answers to a prompt, and `hierarchy` names a part whose
  values nest (a directory covering its files). `caller` is a part of every gate that you never state:
  the policy fills it from the call stack.
- **`fallback` is your call site's non-interactive answer**, not a preference. `false` for anything
  that installs, rewrites or connects. `true` only where proceeding with nobody present is the
  documented behaviour (core's `tools.overwrite` is the one such site in the repo).
- **Gate only what is allow-or-not.** A gate is boolean by construction. Anything that *elicits a
  value* — a secret, an API key, a question for the user — is `ctx.prompt` and never a gate; this is
  what keeps authorization from needing routing rules.
- **A refusal has one shape.** `allowed: false` is "not permitted", whether a human just said so or a
  stored answer did. Yield your ordinary cancelled result; there is no denial error to catch.
- **Report the `source`; never branch on it.** The decision is an object, so `if (!await ctx.gate(…))`
  is always false — test `.allowed`. `source` names which test in the cascade answered (`user`,
  `configuration`, `fallback`, or a layer name a replacement policy invented — the vocabulary is open),
  and `refusalMessage(permit)` turns it into the sentence to hand back. Do that rather than writing
  `Cancelled.`: a bare cancellation reads to a model as a malfunction, so it retries under another
  spelling, hunts for the bug, or looks for a route around the gate. Pass your own words for the act
  where you have them — `refusalMessage(permit, \`Import of '${spec}'\`)`.

Adding a gate id is adding to a small documented vocabulary — list it in your plugin's README and in
[SECURITY.md](SECURITY.md#what-is-gated) so an installation can author an answer for it up front. An id no
policy recognises is asked about, never allowed.

To supply a *policy* instead — approve from a console, consult a roster, compile the rules in —
register a `PermissionGate`, capturing the one you displace so the pair composes in either load
order:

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

Capturing works because this is the one registry key a host does **not** hide behind a capture-safe
proxy: read it and you hold the impl that was current, not a reference that follows the next swap —
which would be your own gate, delegating to itself for ever. Read it *before* you register, and don't
stash it anywhere that outlives your plugin.

`ask` is the prompt channel in scope for that call, or `undefined` when **no human is reachable** (a
boot load, a background task, `POST /tools/:name`, a frontend that cannot ask). Unloading your plugin
reinstates the gate you displaced — the host's boot default, which asks, unless another plugin's was
current.

Two things to know before you write one. A standing answer is a *decision, not a channel*: it applies
at every door, so allowing a gate outright also allows it for callers with no human behind them. And
the boundary is only as strong as the tools the install grants — the default policy keeps its answers
in `.data/settings/`, which any shell tool can write, so a deployment that needs a real boundary
compiles its rules in rather than storing them where the model can reach.

Both are *policy* decisions, and a policy has what it needs to make them differently: `ask ===
undefined` identifies a caller with no human behind it (`POST /tools/:name`, a trigger, a boot load),
so refusing there regardless of any stored answer is a four-line gate; and `decide` runs under the
ambient security principal, so `tryCurrentPrincipal()` names *who* is asking without threading anything
through. That is why neither is a field on `PermissionRequest` — a request describes the act, and the
context of the call is already in scope.
