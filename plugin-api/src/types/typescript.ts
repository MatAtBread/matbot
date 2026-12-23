import type { JSONSchema } from './primitives.js';
import type { PermissionDecision, PermissionGate, PermissionGates, PermissionRequest, PermissionSnapshot } from './permission.js';

// ── TypeScript ──────────────────────────────────────────────────────────────

/**
 * Erases TypeScript types from a source string, returning runnable JavaScript. Type-stripping is
 * foundational — the harness ships raw `.ts` and any code compiled at runtime must have its types
 * removed before it can execute — so every execution environment provides one, and it lives as a fixed
 * runtime capability (on {@link MatbotRuntime}) the host supplies per platform, not a swappable service:
 * node uses its built-in `stripTypeScriptTypes`, the browser bundle uses sucrase. A consumer that
 * compiles source at runtime (e.g. `tool_function`) calls this instead of importing a platform stripper.
 *
 * `strip` may be async: a platform whose stripper loads lazily (the browser fetches sucrase on first use)
 * returns a promise; a synchronous stripper (node) returns the string directly — callers `await` either.
 * It is type-erasure, not full transpilation: node's stripper is erasable-only (enums/namespaces throw),
 * sucrase is more permissive, so authors should keep to erasable TypeScript to stay portable.
 */
export interface TypeScriptStripper {
  strip(source: string): string | Promise<string>;
}

/**
 * Optional, host-supplied: turns model-authored TypeScript into something runnable, and is the
 * environment it runs in. How it gets there — strip and compile, transform, interpret — is its own
 * business; the rest of this interface is one value it is GIVEN per call, and two facts about its
 * environment that nothing else can know.
 *
 * Its first job is keeping a body from stopping everything else. Run on the one event loop every session,
 * frontend and schedule shares, a loop that never yields freezes all of them — and nothing on that loop can
 * stop it, an abort signal included, since stopping needs the loop to yield. How a runner prevents that is
 * its own: node's runs each call in a worker thread of its own, which it terminates when the worker's loop
 * stops turning, before an await or after one (#123). Time spent awaiting is never counted: a body waiting
 * on a slow tool call is not doing work.
 *
 * Absent ⇒ a consumer compiles the code itself however it can, which drops every part of this at once
 * and not just the bound: nothing is withheld from the body, `import()` reaches whatever the platform
 * natively resolves rather than the loader it was passed, and so no {@link PermissionGate} is asked
 * about it. That is all a platform with no way to interrupt synchronous code
 * and no module hook (the browser) can do, and it is the browser's permanent state rather than a
 * misconfiguration. It is node's DEFAULT too: no host seeds a runner, so until an installation loads one
 * (`@matatbread/matbot-function-runner-node`, or its own) a body runs in the host's process with full
 * access — unbounded, with every global, and with `import()` reaching node's own loader unasked. Nothing
 * warns about that at boot, because it is the configured behaviour rather than a fault.
 */
/**
 * One invocation's reading of a {@link FunctionRunner}'s configuration ({@link FunctionRunner.settings}).
 * Opaque to a consumer, which reads nothing off it and passes it through untouched: the runner reads its
 * own fields back (the node runner's time bound) off the value handed to {@link FunctionRunner.compile}'s
 * callable.
 *
 * It declares nothing, deliberately. What a body may IMPORT was once a field here (`permittedImports`),
 * which made a second, runner-borne refusal sit in front of the {@link PermissionGate} and duplicate it:
 * a policy can refuse an import outright with a standing denial (`* node:child_process` for every
 * function), and the type-check now derives the modules it declares from the policy in force
 * ({@link ToolCheckOptions.importRefused}) instead of from a list the runner carried.
 */
export interface FunctionRunSettings {}

/** What one call of a compiled function is handed besides its own arguments. */
export interface FunctionCall {
  /** The consumer's gated loader for this invocation; see {@link FunctionRunner.compile}. */
  readonly importModule: (spec: string, options?: ImportCallOptions) => Promise<unknown>;
  /** What {@link FunctionRunner.settings} returned at the start of this invocation. Absent ⇒ the runner
   *  applies its own defaults, as it must for a value it did not produce. */
  readonly settings?: FunctionRunSettings;
  /**
   * The consumer's network gate for this invocation: resolves once `url` (a `URL`'s `href`) may be
   * reached, rejects with the refusal otherwise — one {@link PermissionGate} decision per origin, as
   * `importModule` puts each module. A runner builds the body's `fetch` and `WebSocket` over it with
   * {@link originGatedFetch} and {@link originGatedWebSocket}, wherever the body runs, so a connection
   * lives and dies with the body that opened it. A string, not a `URL`, because it is the one argument
   * that may have to cross to another thread. Absent, or a runner that does not, leaves the body the
   * platform's own.
   */
  readonly admit?: (url: string) => Promise<void>;
  /**
   * Aborted once this invocation is over for its caller: the turn was aborted, or the caller stopped
   * reading before the body settled. Nothing the body does from then on is anyone's, so a runner that can
   * stop a body (node's, by terminating its worker) does. Absent ⇒ the body is never stopped from outside.
   */
  readonly signal?: AbortSignal;
}

/**
 * The invocation a module is imported for, as the consumer that runs it states it: who is asking, and the
 * gate it asks through — so code mediating a granted module (a per-path `node:fs` check) puts its question
 * to the same policy, under the same identity, as the import itself was put. The mediator writes the whole
 * request (its gate in the consumer's namespace, declared in {@link PermissionGates}; {@link fn} as the
 * subject's `function` part), and the consumer asks it as its own.
 */
export interface ImportCaller {
  /** The `function` part of a subject — the function's name, or a fixed key for a one-off body. A standing
   *  answer for every function leaves the part out. */
  readonly fn:  string;
  /** The function as prose, for a label: `function "scrape_prices"`. */
  readonly who: string;
  /** Ask, prompting if anybody can be asked. */
  gate(req: PermissionRequest): Promise<PermissionDecision>;
  /** The answer with nobody to ask, queried synchronously (see {@link PermissionGate.snapshot}). */
  snapshot(): Promise<PermissionSnapshot>;
}

export interface FunctionRunner {
  /**
   * Compile `source` — a TypeScript expression evaluating to an async function — and return something
   * that calls it. Throws on a syntax error. A call stopped at the limit rejects with an error whose
   * `code` is {@link FUNCTION_TIMEOUT}, or {@link FUNCTION_MEMORY} for a memory bound.
   *
   * An EXPRESSION, complete with its own parameter list, rather than a body plus names to bind: a body is
   * not valid alone — `return` at its top level is a syntax error — so every runner would have to wrap it
   * before it could strip or parse it.
   *
   * TypeScript, not erased JavaScript, because erasing is part of running it.
   *
   * `call` is this one invocation's: the loader a body's `import(…)` should reach (the consumer's gated
   * loader, which closes over that invocation) and the {@link FunctionRunSettings} the consumer read for
   * it. A runner that rewrites `import(…)` resolves it to `importModule`; one that does not simply ignores
   * it. How it gets into scope — a parameter the runner names itself, a closure — is internal, and nothing
   * outside declares or sees it: the type-check runs on the source as the author wrote it, before any of
   * this.
   */
  compile(source: string): (call: FunctionCall, ...args: unknown[]) => Promise<unknown>;
  /**
   * Read this runner's configuration for ONE invocation — a run, or a check — which the caller then holds
   * for that invocation's whole extent and hands back on {@link FunctionCall.settings}.
   *
   * Read per invocation rather than once at boot, because whose settings they are is not something a
   * runner can know: the settings store may be partitioned by principal or by nothing, which is the
   * storage implementation's business. A boot read answered for the boot principal for ever after, and a
   * per-principal cache would assume a partitioning nobody promised. An invocation, by contrast, has one
   * principal throughout, so one read at its start is correct by construction, and every part of it — the
   * gate, the type-check, the time bound — sees the same answer.
   *
   * Absent ⇒ nothing to configure.
   */
  settings?(): Promise<FunctionRunSettings>;
  /**
   * Turn a granted specifier into a module — a builtin or an installed package, never a path or a URL
   * (see {@link importableByName}). The runner's rather than a plain `import()` at the call site because
   * where a package resolves FROM is the runner's business: node's resolves from the runner's own module.
   * `options` is the import's second argument, passed through as written, so an import attribute
   * (`{ with: { type: 'json' } }`) reaches the loader. Absent ⇒ the caller falls back to a dynamic import.
   *
   * It is reached only after the gate has allowed this specifier for this function, and it performs no
   * check of its own — a capability, not a policy.
   *
   * `caller` is the invocation importing it, which a runner hands to whatever MEDIATES the module it
   * returns (node's applies its `ImportedModuleWrapper`s): a granted `node:fs` is still asked about per
   * path, and that question is this function's, through the gate it was handed.
   */
  import?(spec: string, caller: ImportCaller, options?: ImportCallOptions): Promise<unknown>;
  /**
   * The spelling `spec` loads as, where the runner's platform has two for one module: node loads `os` as
   * `node:os` whatever is installed, so asking about `os` and `node:os` separately asked twice about one
   * module, and described a builtin as a package that "runs with matbot's full access" along with
   * everything it imports. A consumer canonicalises BEFORE deciding, so one grant, one denial and one
   * label cover both spellings. Only a runner can answer, because the set of builtins is its
   * platform's — `test` is a package to node, `node:test` the builtin.
   *
   * Absent ⇒ `spec` is taken as written.
   */
  canonicalImport?(spec: string): string;
  /**
   * Run `fn` as host code acting for a body — a tool call the body made. A runner that runs bodies on the
   * consumer's own thread and tells a body's code from the host's (refusing a body the function
   * constructors, say) must not count `fn` as the body's, or a tool that compiles code of its own would be
   * refused for being called from one.
   *
   * The consumer copies what the body handed it BEFORE calling this, so nothing of the body's — a getter,
   * a `toString`, a `toJSON` — runs inside `fn`. Absent ⇒ the consumer calls `fn` directly, which is right
   * for a runner whose bodies run elsewhere (node's, in a worker): nothing of theirs is on this thread.
   */
  hostCall?<T>(fn: () => T): T;
  /**
   * Identifiers a body does NOT have — anything this runner withholds, shadows or never binds (node's
   * withholds `process`, `globalThis`, `global` and `eval`, and names the phantom
   * `require`/`module`/`__dirname` too, which never existed in a bare function expression but whose node
   * types would otherwise make one typecheck and then fail at the first call).
   *
   * Stated here because only the runner knows, and a checker grading a body must REJECT them: a name
   * shadowed but not rejected typechecks and fails at the first call, which is the one failure a check
   * gate exists to prevent. The second consumer of a list is why it is not kept privately.
   *
   * Absent ⇒ nothing is claimed, not that nothing is withheld.
   */
  readonly withheldGlobals?: readonly string[];
}

/** The `code` on the error a {@link FunctionRunner} rejects with when it stops a run at its limit, so a
 *  consumer can tell a stopped runaway from an ordinary failure without matching message text. */
export const FUNCTION_TIMEOUT = 'FUNCTION_TIMEOUT';

/** The `code` on the error a {@link FunctionRunner} rejects with when it stops a run for exceeding its memory
 *  bound — a runaway of a different kind, told apart for the same reason. */
export const FUNCTION_MEMORY = 'FUNCTION_MEMORY';


/**
 * Whether `spec` names a module the way a `tool_function` body may import one: a node builtin (`node:fs`)
 * or an installed package (`lodash`, `@scope/pkg/sub`). Never a path, a URL or any other scheme.
 *
 * Downloading or placing code is what a plugin install is for. It is reviewed and versioned, and it has
 * its own gate. A body is too lightweight a thing to recommend it from. Paths are refused for a second
 * reason: they defeat any rule that matches strings — a standing answer nests by prefix — so `./lib/../../x`
 * "starts with" `./lib/` and resolves outside it. A `.` or `..` segment in a package subpath is refused
 * for the same reason, because a package with no `exports` map resolves it as a path.
 *
 * The characters are an ALLOWLIST, because the resolver is a URL parser and decides what a dot segment is
 * by its own rules: `%2e%2e`, `.%2E` and `.<tab>.` are all `..` to it (the parser strips tabs and
 * newlines), and each one escaped the package from `typescript/…/package.json`. Enumerating encodings
 * is a race against that spec; refusing `%`, whitespace and anything outside a package name's alphabet
 * is not. No npm name contains any of them, and a subpath that needs one is not worth the hole.
 *
 * Shared because three places must agree: the gate in `function-tools`, the runner, and the type-check.
 */
export const importableByName = (spec: string): boolean =>
  spec !== ''
  && !/[^\w@.~+!$&'()*,;=:/-]/.test(spec)
  && !/^[./]/.test(spec)
  && (spec.startsWith('node:') || !/^[a-z][a-z0-9+.-]*:/i.test(spec))
  && !spec.split('/').some(seg => seg === '.' || seg === '..');

/**
 * One finding from {@link ToolTypeIndex.check} — the record, not a rendering of it.
 *
 * `rendered` travels WITH the record rather than being left for the consumer to rebuild: the annotated
 * form (caret-anchored frame, related locations, a directed hint) is the thing a model repairs from,
 * and the renderer lives behind the service. So a consumer displays `rendered` and counts, groups or
 * routes on the fields — instead of regexing `line \d+ TS\d+` back out of prose, which is what the
 * flattened `string[]` made every consumer do.
 */
export interface ToolCheckDiagnostic {
  /** The rule's one name, in every renderer: `TS2339`, or a structural rule's own name — `CAST-GATE`,
   *  `ENV-GATE` for a global the runner does not define. */
  label:    string;
  /** The numeric code. Cast-gate findings use a private 9000x range — read {@link syn}, not the number. */
  code:     number;
  message:  string;
  file?:    string;
  line?:    number;
  col?:     number;
  /** Caret-anchored source frame. */
  frame?:   string;
  related?: string[];
  hint?:    string;
  /** A structural cast-gate finding (a rule of this harness) rather than a `tsc` error. */
  syn?:     true;
  /** The annotated block for display: message, frame, related locations and hint. */
  rendered: string;
}

/**
 * The outcome of a {@link ToolTypeIndex.check}. `ok` is `total === 0`.
 *
 * Detail is capped, because a cascade of errors must not become the bulk of a turn's context — but the
 * cap is expressed as data, not smuggled in as a prose element of the findings array. It was appended as
 * one: `diagnostics.length` then counted a summary line as a finding, and any per-code breakdown derived
 * by iterating the array was wrong wherever an overflow had occurred.
 */
export interface ToolCheckReport {
  ok:           boolean;
  /**
   * Whether a check actually RAN. It qualifies `ok`: `ok: true` with `checked: false` means nothing was
   * examined, not that the source is sound — an index that cannot type-check (the browser, which has no
   * TypeScript program) reports exactly that.
   *
   * Required, not optional, because the alternative is the failure this whole path is built to avoid: a
   * checker that reports success while checking nothing is indistinguishable from one that works, and a
   * caller recording "verified" off the back of it records something false.
   */
  checked:      boolean;
  /** Every finding, including those not detailed below — the number to report. */
  total:        number;
  /** The detailed findings, capped. */
  diagnostics:  ToolCheckDiagnostic[];
  /** Present only when the cap hid some, tallied by the same `label` the detailed ones carry. */
  omitted?:     { count: number; byLabel: Record<string, number> };
  /**
   * The {@link ToolTypeIndex.environment} fingerprint this verdict was reached under — what the check
   * depended on besides the snippet and the live tool types. A caller that PERSISTS a verdict stores it
   * beside the source and compares it (string equality, never parsed) against the index's current one,
   * so "this passed" can say which environment it passed in. Absent when nothing was checked.
   */
  environment?: string;
  /** Per function named in {@link ToolCheckOptions.parametersOf} and declared at the snippet's top level,
   *  its parameters in order, each with the JSON Schema its resolved type projects to. Absent from an index
   *  that cannot resolve types (the browser), which is the caller's cue to derive one some other way. */
  parameters?: Record<string, ToolCheckParameter[]>;
}

/** One parameter of a checked function. `schema` is the JSON a caller sends for it — the JSON projection
 *  of the resolved type, permissive (`{}`) wherever a schema could not honestly constrain it. */
export interface ToolCheckParameter {
  name:     string;
  optional: boolean;
  schema:   JSONSchema;
}

export interface ToolCheckOptions {
  /** Functions declared at the snippet's top level (a function declaration, or a `const` holding a
   *  function or arrow) whose parameters to report on {@link ToolCheckReport.parameters}, read from the same
   *  program the check ran. */
  parametersOf?: readonly string[];
  /**
   * Whether an import of `spec` — canonical, as {@link FunctionRunner.canonicalImport} spells it — is
   * REFUSED outright for the code being checked, by the {@link PermissionGate} in force: a standing
   * denial, not "nobody decided" (that is asked at the call, and may well be allowed). The index then
   * declares no types for a refused module and reports a literal `import(…)` of one at the check, so a
   * body is not graded against a module it will never get.
   *
   * Supplied by whoever owns the import gate (`function-tools`), because the question is about one
   * function's imports under one gate and the index knows neither — it only consults the answer. Taken
   * from one {@link PermissionGate.snapshot} per check. Absent ⇒ nothing is refused here, which is the
   * truth wherever no runner routes a body's imports to a gate.
   */
  importRefused?: (spec: string) => boolean;
}

/**
 * A {@link ToolCheckReport} as the text an author — usually a model repairing its own code — reads:
 * each finding's annotated block, then the overflow summary as a TRAILING LINE.
 *
 * Here rather than in the checker because two packages render one report: the node checker that
 * produces it, and any consumer that must put it in front of whoever wrote the code. The overflow line
 * is the reason it is worth sharing at all — appending it to the findings ARRAY instead is exactly the
 * bug this shape exists to prevent, and one renderer is one place for that to stay true.
 */
export function renderToolCheck(report: ToolCheckReport): string {
  const parts = report.diagnostics.map(d => d.rendered);
  if (report.omitted !== undefined) parts.push(renderToolCheckOmitted(report.omitted));
  return parts.join('\n');
}

/** The overflow summary alone — one line, for a consumer laying the findings out itself. Separate so it
 *  can be had without rendering every finding in order to keep the last line of the result. */
export function renderToolCheckOmitted(omitted: NonNullable<ToolCheckReport['omitted']>): string {
  const tally = Object.entries(omitted.byLabel).map(([l, n]) => `${l}×${n}`).join(', ');
  // The cascade advice is about tsc's own errors: a cast-gate finding is a structural rule fired at one
  // site, cascades from nothing, and inviting a reader to expect it to vanish with the first fix is what
  // would get it ignored.
  const cascade = Object.keys(omitted.byLabel).some(l => l.startsWith('TS'))
    ? ' — likely cascading from the errors above.' : '';
  return `…plus ${omitted.count} more: ${tally}${cascade}`;
}

/**
 * Optional, node-only developer-experience service: the live `.d.ts` of the types the loaded tools
 * expose — what `toolResult(invokeTool(…, name, …))`, or a `function-tools` `await tool.name(…)`, resolves
 * to — derived by compiling each loaded plugin's `declare module '@matatbread/matbot-plugin-api'`
 * augmentations. The runtime registry can't supply this (result types are erased); only a TypeScript
 * program reading the source can. Consumers that generate or compose tool-calling code use it so the model
 * isn't guessing return shapes. Absent where no TypeScript program can run (the browser today) — a consumer
 * must degrade (guess-and-run) when `services.ToolTypeIndex` is undefined.
 *
 * The result is rebuilt lazily and cached, invalidated when the tool set changes. Tools the source scan
 * can't reach (a `function-tools` function) contribute their types by declaring a `toolContract` string on
 * their registered {@link Tool} — identical in shape to a `ToolContracts` arm; the index splices it off the
 * live registry, so no separate registration step is needed.
 */
export interface ToolTypeIndex {
  /** Self-contained type declarations as a `.d.ts` string: the source-derived `ToolContracts` augmentations
   *  merged with the arms of every other live tool, plus `declare const tool: ToolProxy` — the overloaded
   *  proxy a generator writes `await tool.x(params)` against. */
  dts(): Promise<string>;
  /** Type-check a TypeScript `snippet` against exactly the {@link dts} above — the `tool` proxy ({@link
   *  ToolProxy}: each multi-action tool an overload set, so `await tool.x(params)` narrows its result by the
   *  params) is in scope. Returns a {@link ToolCheckReport} whose positions are snippet-relative. A
   *  composer uses it to catch bad tool-call code before running/registering it. */
  check(snippet: string, opts?: ToolCheckOptions): Promise<ToolCheckReport>;
  /** Per live tool (that has a contract): the `params`/`result` wire text, flattened from the one contract —
   *  a source tool's `ToolContracts` arms (via the source scan) or a source-less tool's `toolContract` string.
   *  The single contract is thus also the source of the wire description; the host folds this into the
   *  outgoing tool descriptions at the turn's dispatch edge. A tool with only a loose `inputSchema` (no
   *  contract) is absent. */
  wireContracts(): Promise<Record<string, { params: string; result: string }>>;
  /**
   * A fingerprint of everything a {@link check} verdict depends on APART from the snippet and the live
   * tool types — in practice the `FunctionRunner` that will run the code: whether there is one, and
   * which globals it does not bind. Opaque: a consumer compares it for equality and never parses it.
   *
   * It exists because a stored verdict is a claim about an environment, and the environment can be
   * swapped out from under it — unload the runner plugin, and a body that passed stays marked as having
   * passed while its `import(…)` is no longer gated. The tool types are deliberately NOT in it: those are
   * live and `check` is how a caller re-verifies against them, whereas this names the thing a re-check
   * cannot be prompted by. Nor are permissions ({@link ToolCheckOptions.importRefused}): a verdict that
   * passed refused none of the body's imports, and whether one is refused LATER is the gate's to say at
   * the call, with a refusal that names its source — a type verdict is not a claim about permission.
   *
   * Stable across restarts, so never identity-derived, and derived at the point of use like everything
   * else read off the runner — there is nothing here to invalidate or subscribe to.
   *
   * Optional, because an index written before it existed must degrade rather than throw: a caller with
   * no fingerprint stores none, and compares nothing.
   */
  environment?(): Promise<string>;
}
