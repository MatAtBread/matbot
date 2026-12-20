import type { FileHandle, FileStore } from './files.js';
import type { CallFrame, FormField, MessageContent, Session } from './messages.js';
import type { MatbotPlugin } from '../plugin.js';
import type { JSONSchema } from './primitives.js';
import type { PermissionDecision, PermissionRequest } from './permission.js';
import type { Vault } from './vault.js';
import type { SessionAppender } from './session-append.js';
import type { FailureClass } from '../errors.js';

// ── Tools ─────────────────────────────────────────────────────────────────────

/**
 * Media a tool hands to the model to *look at*, as opposed to the JSON it reads as a `result`. The
 * inline arms of {@link MessageContent} — bytes plus a mime type, carrying their own meaning with no
 * dependency on anything that could resolve a reference. Where the tool got the bytes (a `FileStore`,
 * an HTTP fetch, a chart rendered in memory) is entirely the tool's business; the harness never asks.
 */
export type ModelContent = Extract<MessageContent, { type: 'image' | 'document' | 'audio' }>;

export type ToolEvent<Result = unknown> =
  | { type: 'stdout';   chunk: string }
  | { type: 'stderr';   chunk: string }
  | { type: 'progress'; pct: number; message?: string }
  | { type: 'result';   value: Result }
  | { type: 'file';     handle: FileHandle }
  // Media for the model's eyes, pinned to this tool call's result and carried on the wire for the
  // REST OF THIS TURN only — never persisted. Independent of `result`: the durable record of what the
  // tool did is its `result`, and a transcript that re-reads clean is the point. A later turn that
  // needs the bytes again calls the tool again, which is the same pull the model already performed.
  //
  // Rest-of-turn rather than next-call-only because withdrawing content the model has already seen
  // mid-history breaks the prompt cache from that point and leaves it referring to something no longer
  // there. The corollary is cost: a large document is re-sent on every subsequent round of the turn,
  // so a tool should hand over the smallest thing that answers the question (a page range, a thumbnail)
  // and `maxRounds` is the ceiling on how often it is paid for.
  | { type: 'model-content'; content: ModelContent[] }
  // A durable, LLM-invisible annotation the tool emits as it runs (a link, a status, a trace of a
  // side-effect). Persisted as a `marker`-role message; elided from provider submission like any
  // marker. Independent of `result` — a tool may emit markers and no result (a silent side-effect,
  // e.g. a trigger-fired tool), a result and no markers, or both.
  | { type: 'marker';   creator: string; data: unknown }
  // `failure` is whether trying again could help (see `FailureClass`), and reaches the model beside the
  // message. `code` is the tool's own number — an exit status, or an HTTP status a transport may answer with.
  | { type: 'error';    message: string; code?: number; failure?: FailureClass; stdout?: string; stderr?: string };

/**
 * Per-tool call-contract registry: maps a tool's `name` to a {@link ToolContract} arm (or a union of
 * them) pairing the `value` it yields in its `result` event with the params that produce it. Augment it
 * exactly like {@link MarkerData} / `MatbotServices`, so a caller gets the concrete result type back
 * from {@link invokeTool} + `toolResult` instead of `unknown`:
 *
 *   declare module '@matatbread/matbot-plugin-api' {
 *     interface ToolContracts {
 *       find_fact: ToolContract<string[] | null, { question: string; terms: { term: string }[] }>;
 *     }
 *   }
 *
 * The tool name is the discriminator: `invokeTool(machine, 'find_fact', …)` is typed
 * `AsyncIterable<ToolEvent<string[] | null>>`, so `toolResult(…)` resolves to `string[] | null`. A
 * name with no registered entry resolves to `unknown` (the caller must narrow). This is a pure
 * type-level construct — no runtime validation; it pins, at the call site, the contract a tool's
 * executor already produces. Keep the entry in sync with what the executor actually yields.
 *
 * Even a single-action tool declares an **arm**, never a bare `name: Result`. The bare form still
 * type-checks — `ToolResultOf`/`ToolResultFor` keep a plain-entry path so an unregistered or foreign
 * tool stays loose — but it carries no params, so {@link ToolProxy} derives no call signature from it
 * and `await tool.find_fact(…)` is uncallable.
 *
 * **Multi-action tools** are a weird form of overloaded function: the same tool returns different
 * shapes depending on its params. Register such a tool as a union of {@link ToolContract} *arms*, each
 * pairing a result with the discriminating params *pattern* that selects it — `invokeTool` matches the
 * call's literal params against the patterns and narrows the result to the matching arm:
 *
 *   declare module '@matatbread/matbot-plugin-api' {
 *     interface ToolContracts {
 *       session_action:
 *         | ToolContract<Session,                       { action: 'get' }>
 *         | ToolContract<{ id: string; title: string }, { action: 'rename' }>;
 *     }
 *   }
 *   // invokeTool(machine, 'session_action', { action: 'get', sessionId }) → result is Session
 *
 * The pattern is *any* discriminating field(s), not just `action` (a tool keying on `interval`'s
 * presence registers `ToolContract<…, { interval: string }>`). It is a *pattern*, not the full input:
 * key only on the discriminant so a call carrying just that field still matches. When no arm's pattern
 * matches (a non-literal discriminant, or an absence-discriminant the positive patterns can't express),
 * the result falls back to the union of every arm — always sound, just less narrow.
 *
 * One of matbot's six open-registry augmentation points — same technique at each; see
 * docs/DEVELOPING.md *Open-registry augmentation* for the shared shape and the rules that follow from it.
 */
export interface ToolContracts {}

/**
 * Per-tool registry of types whose content depends on the session a type-check runs within, keyed by tool
 * name like {@link ToolContracts}. Empty in every declaration: for one check made on a session's behalf, the
 * checker augments it with what each tool's {@link Tool.sessionType} answers for that session, under that
 * tool's own name and no other. A tool's contract reads its own key (`session_data`'s `read` of a literal id
 * finds the entry's type there), and a check made for no session — a global function, which cannot know
 * what any session holds — sees it empty, so the same contract reads `unknown`.
 *
 * In plugin-api because the generated tool types are one file that copies a plugin's own declarations into
 * itself: plugin-api is the one module every check resolves and can augment.
 *
 * One of matbot's open-registry augmentation points; see docs/DEVELOPING.md *Open-registry augmentation*.
 */
export interface SessionTypes {}

// Phantom carriers for ToolContract's two parameters. `unique symbol` keys rather than `__result`/`__args`
// so the type is *uninhabitable*: a plugin author cannot name these keys, so no value of ToolContract can
// be written down by accident (or on purpose, to smuggle a shape past the checker) — where the previous
// `__`-prefixed properties were merely conventionally-private and constructible with a couple of casts.
// A cast is the one hole through which a hallucinated result shape survives to runtime, which is why the
// generated-code checker closes it deterministically; this closes the same hole in the type itself.
declare const RESULT: unique symbol;
declare const ARGS:   unique symbol;
declare const CALL:   unique symbol;

/**
 * One overload arm of a multi-action tool registered in {@link ToolContracts}: the `Result` it yields
 * for a call whose params match the discriminating pattern `Args`. `Args` defaults to `unknown` (an
 * arm that matches any params). Purely type-level — the fields below are phantom and uninstantiable.
 *
 * `Call` is for a tool whose result is shaped by the call's own params, which a fixed `Result` cannot say:
 * the exact, generic call signature {@link ToolProxy} declares instead of `(params: Args) => Promise<Result>`.
 * `Result` and `Args` remain the whole contract everywhere else (the executor, the wire text, validation),
 * so they must describe every call the signature admits. Leave it out unless a key or a field of the result
 * really does depend on the params.
 */
export interface ToolContract<Result, Args = unknown, Call = unknown> {
  readonly [RESULT]: Result;
  readonly [ARGS]:   Args;
  readonly [CALL]:   Call;
}

/**
 * The params of a tool that takes none — an object with no properties.
 *
 * Spelled out because both obvious alternatives are wrong. **`{}` is not the empty object type**: in
 * TypeScript it means "any non-nullish value", so `ToolContract<R, {}>` accepts `'hello'` and `42` and
 * describes nothing. And **omitting `Args` is looser still**: it defaults to `unknown`, which a
 * validator can only pass, so a caller sending `null` — or anything at all — is accepted. Both read as
 * "no parameters" and neither says it.
 */
export type NoParams = Record<string, never>;

type ToolResultArmed<E>           = E extends ToolContract<unknown, unknown> ? true : false;
type ToolResultUnion<E>           = E extends ToolContract<infer R, unknown> ? R : never;
type ToolResultMatched<E, P>      = E extends ToolContract<infer R, infer A> ? (P extends A ? R : never) : never;

/** The full set of `result` values a tool named `K` may yield — the union over all its arms (for an
 *  arm-based entry), the entry itself (for a plain entry), or `unknown` when `K` is unregistered. This
 *  is what an executor binds against (`ToolExecutor<ToolResultOf<'my_tool'>>`): it must cover every arm. */
export type ToolResultOf<K extends string> =
  K extends keyof ToolContracts
    ? ToolResultArmed<ToolContracts[K]> extends true ? ToolResultUnion<ToolContracts[K]> : ToolContracts[K]
    : unknown;

/** The `result` a call to tool `K` with params `P` yields: for an arm-based entry, the arm whose
 *  pattern `P` matches (or the full union when none match — always sound); otherwise {@link ToolResultOf}. */
export type ToolResultFor<K extends string, P> =
  K extends keyof ToolContracts
    ? ToolResultArmed<ToolContracts[K]> extends true
      ? ([ToolResultMatched<ToolContracts[K], P>] extends [never]
          ? ToolResultUnion<ToolContracts[K]>
          : ToolResultMatched<ToolContracts[K], P>)
      : ToolContracts[K]
    : unknown;

// Distribute a union to its intersection: `A | B` → `A & B`. An intersection of function types is an
// overload set, so this turns a union of per-arm call signatures into an overloaded function.
type UnionToIntersection<U> =
  (U extends unknown ? (k: U) => void : never) extends (k: infer I) => void ? I : never;

// One `ToolContracts` arm → its call signature. A fully-untyped arm (`ToolContract<unknown, unknown>`, the
// fallback for a foreign/MCP tool carrying only a JSON-Schema `inputSchema`) keeps a loose, optional-param
// signature so it stays callable; a typed arm requires its declared params.
type ArmCallSig<E> =
  E extends ToolContract<infer R, infer P, infer C>
    ? C extends (...args: never[]) => unknown ? C
    : (unknown extends P ? (params?: unknown) => Promise<R> : (params: P) => Promise<R>)
    : never;

// The union of a tool's arm params — the parameter type of the trailing catch-all signature below.
type ArmArgsUnion<E> = E extends ToolContract<unknown, infer A> ? A : never;

/**
 * The type of the injected `tool` proxy that `function-tools` and compiled skills call
 * (`await tool.name(params)`). Each key is derived from its {@link ToolContracts} entry: a multi-arm
 * (multi-action) entry becomes an **overload set** — one `(params) => Promise<result>` signature per arm —
 * so `await tool.name(params)` narrows its result by the params passed, exactly the contract a code
 * generator needs to write a correct call first time. A single-arm entry is one signature. This is what the
 * generated `dts()` declares `tool` as; it is *derived* — never hand-authored — from the same `ToolContracts`
 * augmentation that types authors' `invokeTool`/`toolResult` calls, so the human editor and the LLM see one
 * source of truth.
 *
 * The trailing catch-all signature (params union → result union) exists for soundness at the *meta-type*
 * level, not for call sites: overload resolution is first-match, so a well-formed call still hits its
 * specific arm and narrows precisely, and a malformed call matches nothing and still errors. What it
 * changes: `ReturnType<typeof tool.x>` — which on a bare overload set resolves to an arbitrary (last) arm,
 * a real-world codegen trap — now degrades to the sound full union; and a params value typed as a union of
 * arms (dynamic multi-action dispatch) becomes callable, returning the result union.
 */
export type ToolProxy = { [K in keyof ToolContracts]:
    UnionToIntersection<ArmCallSig<ToolContracts[K]>>
  & ((params: ArmArgsUnion<ToolContracts[K]>) => Promise<ToolResultUnion<ToolContracts[K]>>) };

/**
 * Ask the user a question and resolve with their answer. The host supplies the
 * implementation — readline in the CLI, an SSE round-trip in the web frontend. This is
 * matbot's single mechanism for eliciting user input at runtime; it is injected both into
 * tool execution (`ToolContext.prompt`) and into plugin loading (collision resolution in setup).
 *
 * Two call forms:
 *   - `(question, defaultValue?)` — free text; resolves to the typed string (or the default).
 *   - `(field: FormField)` — a single structured field (`select`/`confirm`/`password`/`text`),
 *     letting rich frontends render real controls (buttons, masked input). Frontends that can't
 *     render it fall back to `field.label` as plain text. Resolves to the chosen/typed value.
 *
 * Cancellation is the "we can't proceed — give up" path (distinct from a graceful "decline", which
 * is simply one of the offered `options`). The host rejects the promise with `PromptCancelledError`
 * and abandons the current turn, returning to idle; a caller's surrounding try/catch turns the
 * rejection into a tool error that closes the tool call cleanly.
 *     This reuses `FormField` rather than a parallel type; it is a one-shot request/response and
 *     deliberately does NOT engage the session-bound `form`/`form-response` flow.
 */
export interface PromptFn {
  (question: string, defaultValue?: string): Promise<string>;
  (field: FormField): Promise<string>;
}

export interface ToolContext {
  callId:      string;
  session:     Session;
  signal:      AbortSignal;
  vault:       Vault;
  /** The provider key driving the current turn (`RunConfig.provider`). A tool that spawns further
   *  work should default to this so the child inherits the same model rather than the config default. */
  provider?:   string;
  workdir?:    string;
  files?:      FileStore;
  /**
   * The appender belonging to the runner this turn is on, when it is not the machine's — an ephemeral
   * run's ({@link MatbotRuntime.ephemeral}), whose session exists nowhere the machine's appender can
   * reach. Prefer it over `services.SessionAppender`; absent ⇒ the machine's is the right one.
   */
  appender?:   SessionAppender;
  /**
   * The tools that exist for this turn only ({@link TurnToolSource}), as the runner resolved them for
   * this round. Never in the registry, so a tool calling another by name finds them only through here —
   * which {@link invokeTool} does when handed this context, the way a forwarding tool already should.
   * Absent ⇒ none, or a door that runs no turn (`POST /tools/:name`).
   */
  turnTools?:  ReadonlyMap<string, Tool>;
  /**
   * This call and the calls it is made inside, OUTERMOST FIRST, this one last: a model calling
   * `morning_report`, whose body calls `heating_status`, whose body calls `http`, hands `http`
   * `[morning_report, heating_status, http]`. The model's own call is not a frame. The host builds it — the
   * runner, {@link invokeTool} and the HTTP door each start or extend it — and a tool forwarding its context
   * to {@link invokeTool} forwards it, which is how the callee's gate learns who is asking
   * ({@link PermissionContext.callers}). Absent ⇒ a door that states none.
   */
  callStack?:  readonly CallFrame[];
  /**
   * The turn this call is made in (its `traceId`), stated by the runner and forwarded, like
   * {@link callStack}, by a tool handing its context to {@link invokeTool}: a callee's gate holds and reads
   * "for this turn" answers against it ({@link PermissionContext.turn}). Without it a tool a function body
   * calls was never offered that lifetime. Absent ⇒ no turn makes the call.
   */
  turn?:       string;
  /** Prompt the user for input. The host provides a readline or form implementation. */
  prompt:      PromptFn;
  /**
   * Ask permission for a privileged operation — install a plugin, remove a provider profile, add an
   * MCP server. The call site declares *that* acceptance is needed; the registered
   * {@link PermissionGate} decides *how* it is obtained (the default asks the user).
   *
   * `gate` is the QUALIFIED id (`'plugin.add'`), declared with its subject's parts in {@link PermissionGates}
   * — which is what types the call. Its `<tool>` part must be this tool's registered name, or a tool
   * registered by the same plugin: the host checks, against the plugin it stamped on both, so a plugin
   * cannot address a gate it does not own. That second form is for a tool whose NAME is chosen at run time
   * (a `function-tools` function asks `tool_function.import`): qualified by a model-chosen name, every
   * definition would mint its own gate id, so a standing answer filed under one could never cover another.
   * Qualifying by TOOL name rather than package is what makes one policy cover both runtimes'
   * implementations of a tool (node's `plugin` and the browser's). `fallback` is what happens when no
   * human is reachable and no policy decides.
   *
   * The outcome is `allowed`; `source` names the layer that answered, for the refusal to REPORT (see
   * {@link refusalMessage}) — never to branch on. NOTE the shape: this resolves to an object, so
   * `if (!await ctx.gate(…))` is always false. Test `.allowed`.
   */
  gate(req: PermissionRequest): Promise<PermissionDecision>;
  /**
   * {@link gate}'s answer with nobody to ask, read now and queried SYNCHRONOUSLY — for a call site that
   * interposes on a synchronous API and so can neither prompt nor await (see
   * {@link PermissionGate.snapshot}). Checked exactly as {@link gate} is. Take one
   * per invocation; take a fresh one after {@link gate} has obtained an answer it should reflect.
   */
  gateSnapshot(): Promise<(req: PermissionRequest) => PermissionDecision>;
  /** Hot-load a plugin by specifier without restarting the process. Returns the loaded plugin.
   *  `refresh` (default false) forces a remote (github/http) plugin to be re-downloaded rather than
   *  re-loaded from its `.plugins/` cache — pass true to pick up changed upstream source. */
  loadPlugin(specifier: string, refresh?: boolean): Promise<MatbotPlugin>;
  /**
   * Hot-unload a plugin by specifier, removing its tools, hooks, and system context contributions.
   * Resolves `true` if a plugin was actually resident and unloaded, `false` if there was nothing
   * to unload. A failed `teardown()` (e.g. timeout) still throws — the plugin was resident in that case.
   */
  unloadPlugin(specifier: string): Promise<boolean>;
}

/**
 * The read-only facts about the call a composed function is running under, injected into a
 * `tool_function` body as the ambient `context` binding beside `tool`/`toolInContext`. Deliberately
 * narrower than {@link ToolContext}: the identity of the call, not its capabilities — `vault`,
 * `files`, `prompt` and plugin (un)loading stay off a surface authored by a model and reachable only
 * through the tool contracts. A tool with real source takes `ToolContext` and needs none of this.
 *
 * `progress` does not breach that, because the reason capabilities are kept off this surface is authority:
 * it carries none — write-only, reading nothing and reaching nothing. `writeSecret` is the one capability
 * here, and is here because a body is the only place it can be safe: it stores a value the body OBTAINED
 * without the value passing through the model, which a tool taking it as a parameter cannot do. It is
 * write-only (nothing on this surface reads the vault) and gated per function version.
 *
 * Not `ToolCallContext` — that name belongs to the `toolcall` hook's context; this is the composed
 * caller's own view, not a hook's view of a call about to run.
 */
export interface ComposedCallContext {
  readonly callId:    string;
  readonly sessionId: string;
  /** The provider key driving the turn — the same one nested `tool.x(…)` calls inherit. */
  readonly provider?: string;
  readonly workdir?:  string;
  readonly signal:    AbortSignal;
  /**
   * Report how far along the body is — a `progress` {@link ToolEvent}, identical to what a hand-written
   * tool yields: surfaced live by the frontend, and neither persisted nor part of the result. A composed
   * body is a plain async function and so cannot `yield`, which would otherwise leave the event channel
   * its own nested `tool.x(…)` calls already stream on unreachable from the one place a long run happens.
   */
  readonly progress:  (pct: number, message?: string) => void;
  /**
   * Store `value` in the vault as `name`, for a credential the body obtained — a key a server issued — so it
   * can be used as `{ Vault: name }` (an `http` or `mcp_action` header) without ever reaching the model.
   * The user is asked first (`tool_function.write-secret`); replacing a key that exists is asked every time
   * (`tool_function.replace-secret`). Refused: an empty value (a body cannot remove a key), and one written
   * in the function's own text, which is already in the conversation. Once stored, the value is redacted
   * from everything this call returns or reports.
   */
  readonly writeSecret: (name: string, value: string) => Promise<void>;
}

/**
 * A tool's runtime. `R` is the type of the `value` carried by its `result` event — declared once,
 * at the source, so the executor's yields and the tool's {@link ToolContracts} registry entry can't
 * silently drift. The `unknown` default keeps untyped executors compiling untouched, and covariance
 * means a narrower `ToolExecutor<X>` still satisfies `ToolExecutor` (i.e. `ToolExecutor<unknown>`),
 * so the heterogeneous registry boundary (`Tool[]`) accepts any executor. Bind `R` to the registry
 * entry with `ToolExecutor<ToolResultOf<'my_tool'>>` so the single augmentation is the source of truth.
 */
export interface ToolExecutor<R = unknown> {
  execute(input: unknown, ctx: ToolContext): AsyncIterable<ToolEvent<R>>;
}

export interface Tool<R = unknown> {
  name:         string;
  description:  string;
  inputSchema:  JSONSchema;
  /** The call contract as TypeScript source — a {@link ToolContract}`<Result, Params>` (or a union of arms
   *  for a multi-action tool), *identical in shape* to what a `ToolContracts` augmentation declares. Only a
   *  tool with **no scannable source** carries this — a `function-tools` function (whose signature supplies
   *  both halves), and any similarly runtime-defined tool: the host splices it verbatim into the generated
   *  dts's `ToolContracts`, and derives the wire `params`/`result` text from it. A tool WITH source declares
   *  its contract as a `ToolContracts` augmentation instead and omits this. Foreign tools (e.g. MCP proxies)
   *  that have neither fall back to the loose `inputSchema`. */
  toolContract?: string;
  /** Declarations (`interface`, `type`) that {@link toolContract} names and that exist nowhere else — a
   *  function package's own types, which its exports' contracts refer to by name. In scope for this tool's
   *  contract only: a consumer declares them in a namespace of their own beside the contract
   *  (`contractArms`), so two tools' types of one name never meet. Absent ⇒ the contract names only
   *  plugin-api types and TypeScript's own. */
  toolContractTypes?: string;
  /** The type this tool contributes under its own name to {@link SessionTypes} for a type-check of code
   *  running within `session` — TypeScript source, such as `session_data`'s map from each entry's id to
   *  what it holds. The contract stays the same everywhere and only a check made on a session's behalf
   *  learns more; a global function is checked without it. Absent, or `undefined` ⇒ the key is unset. */
  sessionType?: (session: Session) => string | undefined;
  executor:     ToolExecutor<R>;
  pluginName?:  string;
}
