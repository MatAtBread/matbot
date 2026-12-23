import { PLUGIN_API_VERSION, isReadOnlyError, renderToolCheck as renderCheck } from '@matatbread/matbot-plugin-api';
import type {
  JSONSchema, MatbotMachine, MatbotPluginSpec, MessageContent, Session, Store,
  Tool, ToolContext, ToolEvent, ToolContract, ToolResultOf, ToolCheckOptions, ToolCheckReport,
} from '@matatbread/matbot-plugin-api';
import { buildAsyncFn, buildBodyFn, importRefusal, onFirstCall, runFunction, INJECTED, EXECUTE_SUBJECT, TOOL_NAME, type CheckSubject, type CompiledFn } from './compile.js';
import { DEFINITION_INVALID, DefinitionError, parseSignature, paramsSchema, unwrapPromise, type ParsedParam, type ParsedSignature } from './signature.js';
import { parsePackage, buildPackageFn, exportFn, type ParsedPackage } from './package.js';
import { MARKER_CREATOR, sessionFunctions, turnContracts, sessionTypes, shadowMessage, type SessionFunctionMarker, type SessionFunctionRecord, type SessionFunctionRow } from './session.js';
import { Grants, carriedNote, sessionGrants } from './grants.js';
import { definitionsOf, migrateGrants } from './migrate.js';

const PLUGIN_NAME       = 'function-tools';
const NAMESPACE         = 'functions';
const PACKAGE_NAMESPACE = 'function-packages';

interface FunctionRecord { name: string; definition: string; description?: string; definedUnchecked?: true; checkedElsewhere?: true; shadowedBy?: string }

/** One function's row in a `check` sweep: the service's report, plus who it is about. `diagnostics`
 *  carries each finding's own `rendered` text, so a reader displays that and counts on `total`. */
interface CheckResult extends Omit<ToolCheckReport, 'environment'> { name: string; package?: true; session?: true; definedUnchecked?: true }

interface PackageRecord { name: string; tools: string[]; definition: string; definedUnchecked?: true; checkedElsewhere?: true; shadowed?: { tool: string; by: string }[] }

/** A stored package, keyed by package name: the unit of declaration AND of removal, so an internal helper
 *  can never outlive the exports calling it, nor an export the helper it calls. */
interface PackageDoc { id: string; version: string; definition: string; definedUnchecked?: true; checkedAgainst?: string;
  /** Per export, its input schema as the checker resolved it at define time; see {@link FunctionDoc.inputSchema}. */
  inputSchemas?: Record<string, JSONSchema> }

/** A stored function. Its `id` IS its name — names are already unique (they are tool-registry keys),
 *  so there is no second identity to keep in step, and a rename is a delete plus an add. */
interface FunctionDoc {
  id: string; version: string; definition: string; description?: string;
  /** This source was registered without ever being type-checked — `noTypeCheck`, or no checker present.
   *  Provenance of the DEFINITION, not a verdict on it: a `check` that passes later does not clear it
   *  (check registers and persists nothing, and the fact it records stays true), which is what keeps the
   *  flag from ever becoming a lie people learn to ignore. */
  definedUnchecked?: true;
  /** The {@link ToolTypeIndex.environment} fingerprint the check was reached under, when one was. */
  checkedAgainst?: string;
  /** The tool's input schema as the checker resolved it at define time ({@link checkedSchema}). Stored,
   *  because nothing re-checks a definition on load; absent ⇒ derived from the text, as the browser does. */
  inputSchema?: JSONSchema;
}

/**
 * A verdict is a claim about an environment, and the environment can be swapped out from under it: a
 * body that passed with the node `FunctionRunner` loaded is still marked as having passed once the
 * runner plugin is gone, or once its permitted imports are narrowed — while its `import(…)` is no
 * longer gated, or no longer allowed at all. Nothing re-checks on load (that would be a worker program
 * per stored function at boot, and would turn a report into a boot failure), so the stored fingerprint
 * is compared instead, and `check` remains the way to re-verify.
 *
 * String equality, never parsed: WHAT differs is the runner's business, and all a reader needs is that
 * the claim is about somewhere else. Absent on either side means there is nothing to say — a definition
 * that was never checked already carries `definedUnchecked`, and an index that cannot check cannot date
 * one either.
 */
const elsewhere = (against: string | undefined, env: string | undefined): { checkedElsewhere?: true } =>
  against !== undefined && env !== undefined && against !== env ? { checkedElsewhere: true } : {};

/**
 * A `check` row is the verdict just reached, HERE — so it carries neither the stored fingerprint's
 * `checkedElsewhere` (that compares an OLDER verdict, and set beside a fresh pass it read as "passed now,
 * and passed somewhere else") nor the raw `environment`, which is ours to compare and never a reader's to
 * interpret (see {@link sessionRow}).
 */
const verdict = (report: ToolCheckReport): Omit<ToolCheckReport, 'environment'> => {
  const { environment, ...rest } = report;
  return rest;
};

/**
 * Whether a check that just passed should replace the stored fingerprint. `check` otherwise persists
 * nothing, and without this a function `list` flags as `checkedElsewhere` stayed flagged after it was
 * re-verified — until it was redefined, which is a model rewriting a correct function to clear a flag.
 * A pass is the only verdict recorded: a failure here says the stored definition no longer holds, and
 * that is `check`'s report to make, not a fingerprint's.
 */
const restampWith = (report: ToolCheckReport, against: string | undefined): string | undefined =>
  report.ok && report.checked && report.environment !== undefined && report.environment !== against
    ? report.environment : undefined;

/**
 * Whether the tool registered as `name` is one this plugin put there. `held` (what it registered) is not
 * enough alone: the host's `tools.overwrite` gate lets a later plugin take the name — at boot, without
 * asking — and replacing or removing "our" tool then deletes theirs. The live tool's stamp says who holds
 * it now; the host stamps the loader-derived name, which is `self.name`, not {@link PLUGIN_NAME}.
 */
function ownTool(machine: MatbotMachine, held: ReadonlySet<string> | undefined, name: string): boolean {
  return held?.has(name) === true && machine.tools.resolve(name)?.pluginName === (machine.self?.name ?? PLUGIN_NAME);
}

/**
 * The plugin holding `name` when the tool there is not one this plugin registered (`built-in` for a host
 * tool, which carries no plugin name); undefined when the name is free or ours. A tool function-tools did
 * not register always wins over a defined function — at `define`, and at `reload`, where a stored document
 * can name a tool `define` would have refused here: shared in from a runner whose plugin set differs, or
 * defined while the plugin now holding the name was off.
 */
function foreignHolder(machine: MatbotMachine, held: ReadonlySet<string> | undefined, name: string): string | undefined {
  const tool = machine.tools.resolve(name);
  return tool === null || ownTool(machine, held, name) ? undefined : tool.pluginName ?? 'built-in';
}

const shadowedMessage = (name: string, holder: string, kind: string): string =>
  `"${name}" is not callable here: the name is held by a tool from "${holder}", which takes precedence over ${kind}. Define it again under another name.`;

/** A refused write keeps the store's reason. A read-only one also says what to do next: the item is
 *  someone else's, and a name IS the identity, so retrying under it is refused again. */
function refusedWrite(e: unknown, what: string, remove: string): unknown {
  if (!isReadOnlyError(e)) return e;
  return new Error(`${e.message} Nothing was defined: the name belongs to ${what} someone else owns, so choose another name for yours — or \`remove\` theirs first (${remove}), if you no longer want it.`);
}

/** Record a re-check's pass. Best-effort: a definition shared in from someone else is theirs to re-stamp,
 *  and a refusal must not cost the sweep its remaining rows. A lost CAS is a redefinition that landed
 *  meanwhile, whose own fingerprint is the one to keep. */
async function restamp<T extends { id: string; version: string; checkedAgainst?: string }>(store: Store<T>, doc: T, stamp: string): Promise<void> {
  try { await store.cas(doc.id, doc.version, { ...doc, checkedAgainst: stamp }); }
  catch (e) { if (!isReadOnlyError(e)) throw e; }
}

const recordOf = (doc: FunctionDoc, env?: string): FunctionRecord => ({
  name: doc.id, definition: doc.definition,
  ...(doc.description !== undefined ? { description: doc.description } : {}),
  ...(doc.definedUnchecked === true ? { definedUnchecked: true } : {}),
  ...elsewhere(doc.checkedAgainst, env),
});

/** A session function's row: the fingerprint compared and dropped (see {@link elsewhere}). */
const sessionRow = (rec: SessionFunctionRecord, env?: string): SessionFunctionRow => {
  const { checkedAgainst, inputSchema: _schema, ...rest } = rec;
  return { ...rest, ...elsewhere(checkedAgainst, env) };
};

// Placeholder used as a defined tool's description when the caller supplies none — fill in as desired.
const PLACEHOLDER_DESCRIPTION = 'A user-defined function tool.';

/** The params object's TypeScript type as text — one property per parameter (optional ⇒ `?`). */
function paramsTypeText(params: ParsedParam[]): string {
  return params.length === 0
    ? '{}'
    : `{ ${params.map(p => `${p.name}${p.optional ? '?' : ''}: ${p.type ?? 'unknown'}`).join('; ')} }`;
}

/** The injected bindings are formals ahead of the function's own, so a parameter of the same name shadows
 *  one — legal (sloppy-mode duplicate formals, last binding wins) and therefore silent: the body would read
 *  its own argument where it wrote `context`. Reject it with the reason instead. */
function assertNoInjectedClash(params: ParsedParam[]): void {
  const clash = params.find(p => (INJECTED as readonly string[]).includes(p.name));
  if (clash === undefined) return;
  throw new DefinitionError(`parameter "${clash.name}" collides with an injected binding (${INJECTED.join(', ')}) — inside the body it would shadow it. Rename the parameter.`);
}

/** The check option that keeps a body from being graded against a module the gate refuses it — what the
 *  call would refuse, for whoever the code runs as (see {@link importRefusal}). Empty with no runner. */
async function refusedFor(machine: MatbotMachine, ctx: ToolContext, subjects: readonly CheckSubject[]): Promise<Pick<ToolCheckOptions, 'importRefused'>> {
  const importRefused = await importRefusal(machine, ctx, subjects);
  return importRefused !== undefined ? { importRefused } : {};
}

/** The type-check snippet for a parsed function: its body as an async fn, checked against the live tool
 *  types via {@link ToolTypeIndex.check}. A declared return type is Promise-wrapped and verified against the
 *  body; without one (a session function may omit it) TS infers it, still checking the body and its `tool` calls. */
function checkSnippet(sig: ParsedSignature): string {
  if (sig.returnType === undefined) return `async function __fn(${sig.paramsText}) ${sig.body}`;
  const ret = /^Promise\s*</.test(sig.returnType) ? sig.returnType : `Promise<${sig.returnType}>`;
  return `async function __fn(${sig.paramsText}): ${ret} ${sig.body}`;
}

/**
 * A defined function's input schema from the checker's RESOLVED parameter types, which see what the text
 * cannot — a named or imported type, an alias, `Omit<…>`. Only when the check reported exactly the
 * parameters the source declares; otherwise undefined, and the schema is derived from the text.
 */
function checkedSchema(report: ToolCheckReport, params: readonly ParsedParam[]): JSONSchema | undefined {
  const got = report.parameters?.['__fn'];
  if (got === undefined || got.length !== params.length || got.some((g, i) => g.name !== params[i]?.name)) return undefined;
  const required = got.filter(g => !g.optional).map(g => g.name);
  return { type: 'object', properties: Object.fromEntries(got.map(g => [g.name, g.schema])), ...(required.length > 0 ? { required } : {}) };
}

/**
 * {@link checkedSchema} for a package: each export takes its one object parameter AS its input, so that
 * parameter's resolved schema is the tool's. An export the check did not describe keeps its text-derived
 * schema. One whose parameter resolves to something other than an object is refused as the text check
 * refuses one, now that an alias or an imported type can no longer hide it.
 */
function exportSchemas(report: ToolCheckReport, parsed: ParsedPackage): Record<string, JSONSchema> | undefined {
  const out: Record<string, JSONSchema> = {};
  for (const e of parsed.exports) {
    const got = report.parameters?.[e.name];
    if (got === undefined || got.length !== 1 || e.param === undefined) continue;
    const schema = got[0]!.schema;
    if (schema['type'] !== undefined && schema['type'] !== 'object') {
      throw new DefinitionError(`exported function "${e.name}" takes a ${JSON.stringify(schema['type'])} — a tool's parameter must be an object, e.g. \`${e.name}(args: { value: ${e.param.type ?? 'string'} })\`.`);
    }
    out[e.name] = { ...schema, type: 'object' };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

type DefinedSignature = ParsedSignature & { name: string; returnType: string };

/** What every `define` requires of its source, whichever scope it is going to. */
function parseDefinition(definition: string): DefinedSignature {
  const sig = parseSignature(definition);
  if (sig.name === undefined) throw new DefinitionError('define requires a NAMED function, e.g. `weather(city: string): string { … }`.');
  if (sig.name === TOOL_NAME) throw new DefinitionError(`"${TOOL_NAME}" is reserved.`);
  assertNoInjectedClash(sig.params);
  if (sig.returnType === undefined) throw new DefinitionError('define requires an explicit return type — it is verified against the body and becomes the tool\'s result contract, e.g. `weather(city: string): string { … }`. Use `: void` for a side-effect-only tool, or `: unknown` if the result is genuinely dynamic.');
  return { ...sig, name: sig.name, returnType: sig.returnType };
}

/**
 * A defined function's contract, in the same shape as a `ToolContracts` arm.
 *
 * `unwrapPromise`, because {@link checkSnippet} ADDS a `Promise<…>` to verify the body against, so both
 * `f(): T` and `async f(): Promise<T>` describe one tool — and the wrapper prepends `async` anyway, which
 * makes the second the form a TypeScript author reaches for first. Spliced verbatim, the two spellings
 * disagreed on the way out: the declared `Promise<T>` became the RESULT, so `tool.f()` resolved to
 * `Promise<T>`. `await` hid it (it unwraps recursively) and `.then(r => r.x)` did not, and tsc's own
 * "Did you forget to use 'await'?" then pointed at the one thing that was already right.
 */
const contractOf = (sig: ParsedSignature): string =>
  `ToolContract<${sig.returnType !== undefined ? unwrapPromise(sig.returnType) : 'unknown'}, ${paramsTypeText(sig.params)}>`;

/** What a check made on a session's behalf appends after the code it checks: the turn's own tools'
 *  contracts, then what every tool says the session holds (`SessionTypes`). Never for a global function,
 *  which runs in sessions it cannot see. */
function sessionContext(machine: MatbotMachine, ctx: ToolContext, own?: { name: string; contract: string }): string {
  return turnContracts(ctx.turnTools, own)
    + sessionTypes([...machine.tools.list(), ...(ctx.turnTools?.values() ?? [])], ctx.session);
}

/** A global definition's failed type-check. A global function calling one of this session's functions
 *  fails the check (its check never sees them) and the bare diagnostic does not say why — it would run
 *  here and fail in every other session — so the names it trips on are spelled out. */
function globalTypeError(report: ToolCheckReport, sessionNames: Iterable<string>): string {
  const rendered = report.diagnostics.map(d => d.rendered).join('\n');
  const tripped  = [...sessionNames].filter(n => rendered.includes(`'${n}'`));
  const hint = tripped.length === 0 ? '' : `\n\nHINT: ${tripped.map(n => `"${n}"`).join(', ')} ${tripped.length === 1 ? 'is a session function' : 'are session functions'}, which only this conversation can call — a global function calling ${tripped.length === 1 ? 'it' : 'them'} would fail everywhere else. Define ${tripped.length === 1 ? 'it' : 'them'} with scope: 'global' first.`;
  return `type error(s) — fix and re-define, or pass noTypeCheck to bypass:\n${renderCheck(report)}${hint}`;
}

/** The tool a defined function becomes — the same for a registered one and a session one, bar `origin`
 *  (where its description says it came from) and `check` (the input gate a session one needs, having no
 *  registry entry for a validator to find it by). */
function definedTool(
  machine: MatbotMachine, rec: FunctionRecord, sig: ParsedSignature, fn: CompiledFn,
  origin: string, extra?: { wire?: true; check?: (input: Record<string, unknown>) => string | undefined; inputSchema?: JSONSchema | undefined; session?: true },
): Tool {
  const paramNames = sig.params.map(p => p.name);
  const contract   = contractOf(sig);
  const base = rec.description ? rec.description : `${PLACEHOLDER_DESCRIPTION}\n\nSource:\n${rec.definition}`;
  // A registered tool's params/result text is folded in by the host at dispatch; a session one never
  // reaches that fold, so it carries the same two blocks itself.
  const wire = extra?.wire === true
    ? `\n\nTypeScript params:\n\`\`\`\n${paramsTypeText(sig.params)}\n\`\`\`\n\nTypeScript result:\n\`\`\`\n${sig.returnType !== undefined ? unwrapPromise(sig.returnType) : 'unknown'}\n\`\`\``
    : '';
  return {
    name:        rec.name,
    description: `${base}\n\n${origin}${wire}`,
    inputSchema: extra?.inputSchema ?? paramsSchema(sig.params),
    // A defined function has no augmentation source; it carries its own contract. Same shape as a
    // ToolContracts arm — the params object paired with the declared return type — so tool-types splices
    // it into the dts registry block (bare `ToolContract` rewritten to an inline import) and derives the
    // wire text from it, exactly as it does from a source tool's arms.
    toolContract: contract,
    pluginName:  PLUGIN_NAME,
    executor: {
      execute(input: unknown, ctx: ToolContext): AsyncIterable<ToolEvent> {
        const obj = (input ?? {}) as Record<string, unknown>;
        const bad = extra?.check?.(obj);
        if (bad !== undefined) return (async function* () { yield { type: 'error', message: bad, code: DEFINITION_INVALID } satisfies ToolEvent; })();
        return runFunction(machine, ctx, fn, paramNames.map(p => obj[p]), {
          tool: rec.name, source: rec.definition,
          ...(extra?.session === true ? { grantedAs: sessionGrants(rec.name, ctx.session.id) } : {}),
        });
      },
    },
  };
}

/** The input gate for a session function: the two shapes of wrong call a model actually makes — a
 *  misspelt name (dropped silently, it reads as "not given") and a missing one. Types are the checker's. */
function paramsGate(name: string, params: readonly ParsedParam[]): (input: Record<string, unknown>) => string | undefined {
  const known = new Set(params.map(p => p.name));
  return input => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return `Invalid input for tool "${name}": expected an object of named parameters.`;
    const errs = [
      ...Object.keys(input).filter(k => !known.has(k)).map(k => `unknown property "${k}"`),
      ...params.filter(p => !p.optional && input[p.name] === undefined).map(p => `missing required property "${p.name}"`),
    ];
    return errs.length === 0 ? undefined : `Invalid input for tool "${name}": ${errs.join('; ')}. It takes ${paramsTypeText([...params])}.`;
  };
}

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    tool_function:
      | ToolContract<{ message: string; tool: string; parameters: ParsedParam[] }, { action: 'define'; definition: string; description?: string; scope?: 'global' | 'session'; noTypeCheck?: boolean }>
      | ToolContract<unknown,                                                      { action: 'execute'; definition: string; noTypeCheck?: boolean }>
      | ToolContract<{ message: string; package: string; tools: string[] },         { action: 'package'; name: string; definition: string; noTypeCheck?: boolean }>
      | ToolContract<{ ok: boolean; checked: boolean; results: CheckResult[] },    { action: 'check';  name?: string; package?: string }>
      | ToolContract<{ functions: FunctionRecord[]; packages: PackageRecord[]; sessionFunctions: SessionFunctionRow[] }, { action: 'list' }>
      | ToolContract<{ available: boolean; dts: string },                         { action: 'types'  }>
      | ToolContract<{ message: string },                                         { action: 'remove'; name: string } | { action: 'remove'; package: string }>;
  }
  // What a function body reaches past itself for, each asked on its behalf under `tool_function`: `function` is
  // the function's name (`#execute` for a one-off body), left out of a standing answer for ANY function.
  interface PermissionGates {
    /** Import a module — a builtin or an installed package. Modules nest at `:` and `/`. */
    'tool_function.import':         { function: string; module: string };
    /** Connect to an origin, by `fetch` or `WebSocket`. */
    'tool_function.connect':        { function: string; origin: string };
    /** Store a new vault key. */
    'tool_function.write-secret':   { function: string; key: string };
    /** Replace a vault key's value. Asked every time. */
    'tool_function.replace-secret': { function: string; key: string };
    /** Keep a function's grants across a redefinition — `name` the function's, or a package's for all its exports. */
    'tool_function.edit':           { name: string };
  }
}

type ToolFunctionAction =
  | { action: 'define'; definition: string; description?: string; scope?: 'global' | 'session'; noTypeCheck?: boolean }
  | { action: 'execute'; definition: string; noTypeCheck?: boolean }
  | { action: 'package'; name: string; definition: string; noTypeCheck?: boolean }
  | { action: 'check'; name?: string; package?: string }
  | { action: 'list' }
  | { action: 'types' }
  | { action: 'remove'; name?: string; package?: string };

/**
 * Owns the defined functions: derives+compiles each into a registered tool, and persists the sources
 * as one document per function in the `functions` namespace.
 *
 * There is no in-memory copy of the data — every read goes through the store proxy, so it follows a
 * backend swap and the current principal's partition, and a second writer is seen. The one thing held
 * here is `registered`: the names this plugin has put into the tool registry, which is ownership (what
 * to unregister on reload/teardown), not a cache of the documents.
 */
class FunctionStore {
  private readonly machine: MatbotMachine;
  private readonly store:   Store<FunctionDoc>;
  private readonly grants:  Grants;
  private readonly registered = new Set<string>();

  constructor(machine: MatbotMachine, store: Store<FunctionDoc>, grants: Grants) {
    this.machine = machine;
    this.store   = store;
    this.grants  = grants;
  }

  /** Register a tool for every stored function, dropping any this plugin registered that is no longer
   *  there. Idempotent, so it serves both boot and a StorageBackend swap (which replaces the whole set).
   *  Each body compiles at its first call ({@link onFirstCall}): it compiled when it was defined, so all
   *  a reload needs up front is its signature. */
  async reload(): Promise<void> {
    const { items } = await this.store.query({ immutable: true });
    const seen = new Set<string>();
    for (const doc of items) {
      const holder = this.holderOf(doc.id);
      if (holder !== undefined) { console.warn(`[${PLUGIN_NAME}] skipping "${doc.id}": the name is held by a tool from "${holder}"`); continue; }
      try { this.commit(await this.build(recordOf(doc), true, doc.inputSchema)); seen.add(doc.id); }
      catch (e) { console.warn(`[${PLUGIN_NAME}] skipping "${doc.id}": ${e instanceof Error ? e.message : String(e)}`); }
    }
    for (const name of this.registered) if (!seen.has(name) && this.owns(name)) this.machine.tools.remove(name);
    this.registered.clear();
    for (const name of seen) this.registered.add(name);
  }

  /** `shadowedBy` is worked out here, never recorded at reload: the tool holding the name can go away, and
   *  a recorded skip would then explain nothing. A function whose name is freed is registered at the next
   *  reload (or by defining it again). */
  async list(env: string | undefined): Promise<FunctionRecord[]> {
    const { items } = await this.store.query({ sort: [{ field: 'id', dir: 'asc' }], immutable: true });
    return items.map(doc => {
      const holder = this.holderOf(doc.id);
      return { ...recordOf(doc, env), ...(holder !== undefined ? { shadowedBy: holder } : {}) };
    });
  }

  async has(name: string): Promise<boolean> {
    return await this.store.get(name) !== null;
  }

  /** `sessionNames`: the calling session's own functions, named in the hint if the check trips on one. */
  async define(ctx: ToolContext, definition: string, description?: string, noTypeCheck = false, sessionNames: Iterable<string> = []): Promise<{ name: string; parameters: ParsedParam[]; carried: 'kept' | 'reset' | undefined }> {
    const sig = parseDefinition(definition);
    this.assertFree(sig.name);
    // Type-check the body against the live tool types before registering — a strong signal the composition
    // is sound before it becomes a callable tool. Skipped when the ToolTypeIndex service is absent (e.g. the
    // browser — the function still compiles and runs), or when the caller opts out with noTypeCheck.
    const index = this.machine.ToolTypeIndex;
    let checked = false;
    let checkedAgainst: string | undefined;
    let inputSchema: JSONSchema | undefined;
    if (index !== undefined && !noTypeCheck) {
      const report = await index.check(checkSnippet(sig), {
        parametersOf: ['__fn'],
        ...await refusedFor(this.machine, ctx, [{ tool: sig.name }]),
      });
      if (!report.ok) throw new DefinitionError(globalTypeError(report, sessionNames));
      // An index that cannot check says so, and a clean report from one proves nothing. The browser
      // registers such an index (for `dts()`), so trusting "an index was present" marked its definitions
      // verified when nothing had read them.
      checked = report.checked;
      checkedAgainst = report.environment;
      inputSchema = checkedSchema(report, sig.params);
    }
    const doc: FunctionDoc = {
      id:      sig.name,
      version: crypto.randomUUID(),
      definition,
      ...(description !== undefined && description.trim() !== '' ? { description: description.trim() } : {}),
      // Persisted, because a bypass that leaves no trace is indistinguishable from a pass: `noTypeCheck`
      // made a real failure go away without resolving it, and the errors surfaced only much later, when
      // an unrelated contract change made them impossible to ignore. Both bypass routes are recorded —
      // the explicit flag and the implicit "no checker here" — since the function is equally unverified.
      ...(checked ? {} : { definedUnchecked: true as const }),
      // WHERE it passed, so a later reader can tell that the environment has moved under it — stored
      // only when there is a verdict to qualify.
      ...(checkedAgainst !== undefined ? { checkedAgainst } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
    // Compiled before anything is written, so bad source fails with nothing changed; registered only once
    // written, so a refused write changes nothing either. The registry never holds a definition the store
    // refused — which, with a store that refuses writes to an item shared in, ran someone else's name as
    // the caller's unsaved code.
    const tool = await this.build(recordOf(doc), false, doc.inputSchema);
    this.assertFree(sig.name);   // the check and the compile awaited: a plugin may have taken the name meanwhile
    // No CAS: a define is an unconditional "this name now means this source", not a read-modify-write,
    // and the name is the whole identity. Only this one document is touched, so two concurrent defines
    // of different names can no longer lose each other.
    const before = (await this.store.get(sig.name))?.definition;
    try { await this.store.set(doc.id, doc); }
    catch (e) { throw refusedWrite(e, 'a function', 'by `name`'); }
    this.commit(tool);
    const carried = await this.grants.carry(ctx, { kind: 'function', name: sig.name }, [{ tool: sig.name, before, after: definition }]);
    return { name: sig.name, parameters: sig.params, carried };
  }

  /** Re-run define's type-check over already-stored source, registering and persisting nothing: the same
   *  snippet through the same index, so a pass here means exactly what a pass at define time meant. What
   *  makes it worth re-running is that the tool types are LIVE — a tool that changes its contract can
   *  invalidate a function that was sound when it was defined, and nothing else would notice, because a
   *  defined function is only compiled (never re-checked) on reload. */
  async check(ctx: ToolContext, name?: string): Promise<CheckResult[]> {
    const index = this.machine.ToolTypeIndex;
    if (index === undefined) throw new Error('No type-checker is available here (e.g. the browser), so nothing can be checked.');

    let docs: FunctionDoc[];
    if (name === undefined) {
      ({ items: docs } = await this.store.query({ sort: [{ field: 'id', dir: 'asc' }], immutable: true }));
    } else {
      const doc = await this.store.get(name);
      if (doc === null) throw new DefinitionError(`No function named "${name}" was defined here.`);
      docs = [doc];
    }

    const results: CheckResult[] = [];
    for (const doc of docs) {
      let report: ToolCheckReport;
      const holder = this.holderOf(doc.id);
      // An unparseable head is this function's own failure, not the run's — reported as its row so a
      // sweep over every function still reports on the rest. It is not a tsc finding, so it gets the
      // same treatment as one rather than a shape of its own: one row type, countable the same way.
      if (holder !== undefined) report = findingRow('SHADOWED', shadowedMessage(doc.id, holder, 'a defined function'));
      else {
        try {
          report = await index.check(checkSnippet(parseSignature(doc.definition)),
            await refusedFor(this.machine, ctx, [{ tool: doc.id }]));
        }
        catch (e) { report = findingRow('PARSE', e instanceof Error ? e.message : String(e)); }
      }
      results.push({
        name: doc.id, ...verdict(report),
        ...(doc.definedUnchecked === true ? { definedUnchecked: true as const } : {}),
      });
      const stamp = restampWith(report, doc.checkedAgainst);
      if (stamp !== undefined) await restamp(this.store, doc, stamp);
    }
    return results;
  }

  async remove(name: string): Promise<boolean> {
    const doc = await this.store.get(name);
    if (doc === null) return false;
    await this.store.delete(name, doc.version);
    if (this.owns(name)) this.machine.tools.remove(name);
    this.registered.delete(name);
    await this.grants.forget([name]);
    return true;
  }

  removeAll(): void {
    for (const name of this.registered) if (this.owns(name)) this.machine.tools.remove(name);
    this.registered.clear();
  }

  private owns(name: string): boolean { return ownTool(this.machine, this.registered, name); }

  private holderOf(name: string): string | undefined { return foreignHolder(this.machine, this.registered, name); }

  private assertFree(name: string): void {
    if (this.holderOf(name) !== undefined) throw new DefinitionError(`A tool named "${name}" already exists and wasn't defined here — choose another name.`);
  }

  private async build(rec: FunctionRecord, deferCompile = false, inputSchema?: JSONSchema): Promise<Tool> {
    const sig   = parseSignature(rec.definition);
    const names = sig.params.map(p => p.name);
    const fn    = deferCompile
      ? onFirstCall(() => buildAsyncFn(this.machine, rec.definition, names))
      : await buildAsyncFn(this.machine, rec.definition, names);
    return definedTool(this.machine, rec, sig, fn, `Defined via ${TOOL_NAME}.`, { inputSchema });
  }

  private commit(tool: Tool): void {
    if (this.owns(tool.name)) this.machine.tools.remove(tool.name);   // a re-define replaces only our own
    this.machine.tools.register(tool);
    this.registered.add(tool.name);
  }
}

/**
 * Owns the defined packages: one document per package in `function-packages`, each registering a tool per
 * exported function. Like {@link FunctionStore} it holds no copy of the documents — only `owned`, the
 * tool names each package has put into the registry, which is what a redefinition or removal unregisters.
 */
class PackageStore {
  private readonly machine: MatbotMachine;
  private readonly store:   Store<PackageDoc>;
  private readonly grants:  Grants;
  private readonly owned = new Map<string, Set<string>>();

  constructor(machine: MatbotMachine, store: Store<PackageDoc>, grants: Grants) {
    this.machine = machine;
    this.store   = store;
    this.grants  = grants;
  }

  async reload(): Promise<void> {
    const { items } = await this.store.query({ immutable: true });
    const seen = new Set<string>();
    for (const doc of items) {
      try { this.commit(doc.id, await this.prepare(doc.id, parsePackage(doc.id, doc.definition), doc.definition, true, doc.inputSchemas)); seen.add(doc.id); }
      catch (e) { console.warn(`[${PLUGIN_NAME}] skipping package "${doc.id}": ${e instanceof Error ? e.message : String(e)}`); }
    }
    for (const name of [...this.owned.keys()]) if (!seen.has(name)) this.unregister(name);
  }

  async list(env: string | undefined): Promise<PackageRecord[]> {
    const { items } = await this.store.query({ sort: [{ field: 'id', dir: 'asc' }], immutable: true });
    return items.map(doc => {
      let tools: string[] = [];
      try { tools = parsePackage(doc.id, doc.definition).exports.map(e => e.toolName); } catch { /* reported by check */ }
      const shadowed = this.shadowed(doc.id, tools);
      return {
        name: doc.id, tools, definition: doc.definition,
        ...(doc.definedUnchecked === true ? { definedUnchecked: true as const } : {}),
        ...elsewhere(doc.checkedAgainst, env),
        ...(shadowed.length > 0 ? { shadowed } : {}),
      };
    });
  }

  /** The exports whose names a tool this package did not register holds — any one keeps the whole group
   *  out, since a package is installed all or nothing. Worked out live, like a function's `shadowedBy`. */
  private shadowed(name: string, tools: readonly string[]): { tool: string; by: string }[] {
    return tools.flatMap(tool => {
      const by = foreignHolder(this.machine, this.owned.get(name), tool);
      return by === undefined ? [] : [{ tool, by }];
    });
  }

  /** The package that registered `toolName`, if one did — so a remove by tool name can say where it lives. */
  ownerOf(toolName: string): string | undefined {
    for (const [name, tools] of this.owned) if (tools.has(toolName)) return name;
    return undefined;
  }

  async define(ctx: ToolContext, name: string, definition: string, noTypeCheck = false, sessionNames: Iterable<string> = []): Promise<{ tools: string[]; carried: 'kept' | 'reset' | undefined }> {
    const parsed = parsePackage(name, definition);
    // The whole module is the snippet, so a private helper's signature is checked against its callers too.
    const index = this.machine.ToolTypeIndex;
    let checked = false;
    let checkedAgainst: string | undefined;
    let inputSchemas: Record<string, JSONSchema> | undefined;
    if (index !== undefined && !noTypeCheck) {
      const report = await index.check(definition, {
        parametersOf: parsed.exports.map(e => e.name),
        ...await refusedFor(this.machine, ctx, parsed.exports.map(e => ({ tool: e.toolName }))),
      });
      if (!report.ok) throw new DefinitionError(globalTypeError(report, sessionNames));
      checked = report.checked;
      checkedAgainst = report.environment;
      inputSchemas = exportSchemas(report, parsed);
    }
    // Compiled and clash-checked before the write, registered after it: see FunctionStore.define.
    const tools = await this.prepare(name, parsed, definition, false, inputSchemas);
    const doc: PackageDoc = {
      id: name, version: crypto.randomUUID(), definition,
      ...(checked ? {} : { definedUnchecked: true as const }),
      ...(checkedAgainst !== undefined ? { checkedAgainst } : {}),
      ...(inputSchemas !== undefined ? { inputSchemas } : {}),
    };
    const before = (await this.store.get(name))?.definition;
    try { await this.store.set(doc.id, doc); }
    catch (e) { throw refusedWrite(e, 'a package', 'by `package`'); }
    this.commit(name, tools);
    // Every export's grants are filed under its own tool name and the whole package's text, so an edit to the
    // package is one question for all of them. An export new in this version has nothing to keep.
    let had: Set<string> = new Set();
    if (before !== undefined) { try { had = new Set(parsePackage(name, before).exports.map(e => e.toolName)); } catch { /* nothing to keep */ } }
    const carried = await this.grants.carry(ctx, { kind: 'package', name },
      parsed.exports.filter(e => had.has(e.toolName)).map(e => ({ tool: e.toolName, before, after: definition })));
    return { tools: parsed.exports.map(e => e.toolName), carried };
  }

  async check(ctx: ToolContext, name?: string): Promise<CheckResult[]> {
    const index = this.machine.ToolTypeIndex;
    if (index === undefined) throw new Error('No type-checker is available here (e.g. the browser), so nothing can be checked.');
    let docs: PackageDoc[];
    if (name === undefined) {
      ({ items: docs } = await this.store.query({ sort: [{ field: 'id', dir: 'asc' }], immutable: true }));
    } else {
      const doc = await this.store.get(name);
      if (doc === null) throw new DefinitionError(`No package named "${name}" was defined here.`);
      docs = [doc];
    }
    const results: CheckResult[] = [];
    for (const doc of docs) {
      let report: ToolCheckReport;
      try {
        const exported = parsePackage(doc.id, doc.definition).exports.map(e => e.toolName);
        const shadowed = this.shadowed(doc.id, exported);
        report = shadowed.length > 0
          ? findingRow('SHADOWED', shadowed.map(s => shadowedMessage(s.tool, s.by, `package "${doc.id}"`)).join('\n'))
          : await index.check(doc.definition,
              await refusedFor(this.machine, ctx, exported.map(tool => ({ tool }))));
      } catch (e) { report = findingRow('PARSE', e instanceof Error ? e.message : String(e)); }
      results.push({
        name: doc.id, package: true, ...verdict(report),
        ...(doc.definedUnchecked === true ? { definedUnchecked: true as const } : {}),
      });
      const stamp = restampWith(report, doc.checkedAgainst);
      if (stamp !== undefined) await restamp(this.store, doc, stamp);
    }
    return results;
  }

  async remove(name: string): Promise<boolean> {
    const doc = await this.store.get(name);
    if (doc === null) return false;
    const exported = [...this.owned.get(name) ?? []];
    await this.store.delete(name, doc.version);
    this.unregister(name);
    await this.grants.forget(exported);
    return true;
  }

  removeAll(): void {
    for (const name of [...this.owned.keys()]) this.unregister(name);
  }

  private owns(name: string, tool: string): boolean { return ownTool(this.machine, this.owned.get(name), tool); }

  private unregister(name: string): void {
    for (const tool of this.owned.get(name) ?? []) if (this.owns(name, tool)) this.machine.tools.remove(tool);
    this.owned.delete(name);
  }

  /** Compile, then check every exported name, registering nothing — so a failure at either step, or a
   *  refused write after it, leaves the previous definition (or nothing) registered. */
  private async prepare(name: string, parsed: ParsedPackage, definition: string, deferCompile = false, inputSchemas?: Record<string, JSONSchema>): Promise<Tool[]> {
    const pkg  = deferCompile
      ? onFirstCall(() => buildPackageFn(this.machine, definition, parsed))
      : await buildPackageFn(this.machine, definition, parsed);
    const mine = this.owned.get(name);
    for (const e of parsed.exports) {
      if (foreignHolder(this.machine, mine, e.toolName) !== undefined) {
        throw new DefinitionError(`A tool named "${e.toolName}" already exists and wasn't defined by package "${name}" — rename the package or the function. Nothing was registered.`);
      }
    }
    const machine = this.machine;
    return parsed.exports.map(e => {
      const fn = exportFn(pkg, e.name);
      return {
        name:         e.toolName,
        description:  `${e.description ?? `${PLACEHOLDER_DESCRIPTION}\n\nSource:\n${e.source}`}\n\nExported by package "${name}", defined via ${TOOL_NAME}.`,
        inputSchema:  inputSchemas?.[e.name] ?? e.inputSchema,
        toolContract: e.toolContract,
        ...(e.toolContractTypes !== undefined ? { toolContractTypes: e.toolContractTypes } : {}),
        pluginName:   PLUGIN_NAME,
        executor: {
          execute(input: unknown, ctx: ToolContext): AsyncIterable<ToolEvent> {
            return runFunction(machine, ctx, fn, e.param === undefined ? [] : [input ?? {}], { tool: e.toolName, source: e.source, compiled: definition });
          },
        },
      } satisfies Tool;
    });
  }

  /** Swap a prepared group in: synchronous, so nothing can fail half way through it. */
  private commit(name: string, tools: readonly Tool[]): void {
    const next = new Set(tools.map(t => t.name));
    for (const old of this.owned.get(name) ?? []) if (!next.has(old) && this.owns(name, old)) this.machine.tools.remove(old);
    for (const tool of tools) {
      if (this.owns(name, tool.name)) this.machine.tools.remove(tool.name);
      this.machine.tools.register(tool);
    }
    this.owned.set(name, next);
  }
}

/** A `check` row that is not a tsc finding, shaped like one so a reader counts every row the same way. */
const findingRow = (label: string, message: string): ToolCheckReport =>
  ({ ok: false, checked: false, total: 1, diagnostics: [{ label, code: 0, message, rendered: message }] });

const BUILD_CACHE_LIMIT = 256;

/**
 * The session-scoped functions. The session holds them ({@link SessionFunctionMarker}), so what this keeps
 * is only a cache of the tools built from them: the runner asks for a session's tools at every round of
 * every turn, and recompiling the same source each time is the one cost worth avoiding. Keyed by the
 * record, so two sessions with the same source share a build and a re-definition is a new key. Bounded,
 * oldest out — a long-lived process sees every session's history pass through here.
 */
class SessionFunctions {
  private readonly machine: MatbotMachine;
  private readonly grants:  Grants;
  private readonly built  = new Map<string, Promise<Tool | Error>>();
  private readonly warned = new Set<string>();

  constructor(machine: MatbotMachine, grants: Grants) {
    this.machine = machine;
    this.grants  = grants;
  }

  /** Forget the allows given to the session function `name` in `session` — removed, or promoted to a global one. */
  forget(name: string, session: string): Promise<void> {
    return this.grants.forget([sessionGrants(name, session)]);
  }

  /** The tools to offer `session` this round — the source the screen hook hands the runner. */
  async tools(session: Session): Promise<Tool[]> {
    const out: Tool[] = [];
    for (const rec of sessionFunctions(session).values()) {
      // A global tool has since taken the name. The screen hook tells the model; offering it here would
      // only have the runner drop it.
      if (this.machine.tools.resolve(rec.name) !== null) continue;
      const tool = await this.build(rec);
      if (!(tool instanceof Error)) { out.push(tool); continue; }
      const key = `${rec.name}\0${rec.definition}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        console.warn(`[${PLUGIN_NAME}] session function "${rec.name}" (session ${session.id}) is not offered: ${tool.message}`);
      }
    }
    return out;
  }

  /**
   * Verify a definition and return the marker recording it. Nothing is stored: the marker IS the
   * definition, and the runner puts it in the session at the end of this round, which is what makes it
   * callable from the next. Checked against this turn's tools — including the session's other functions,
   * so one may call another — plus itself, so it may recurse.
   */
  async define(ctx: ToolContext, definition: string, description?: string, noTypeCheck = false): Promise<{ marker: SessionFunctionMarker; name: string; parameters: ParsedParam[]; carried: 'kept' | 'reset' | undefined }> {
    const sig = parseDefinition(definition);
    if (this.machine.tools.resolve(sig.name) !== null) throw new DefinitionError(shadowMessage(sig.name));
    const index = this.machine.ToolTypeIndex;
    let checked = false;
    let checkedAgainst: string | undefined;
    let inputSchema: JSONSchema | undefined;
    if (index !== undefined && !noTypeCheck) {
      const report = await index.check(checkSnippet(sig) + sessionContext(this.machine, ctx, { name: sig.name, contract: contractOf(sig) }), {
        parametersOf: ['__fn'],
        ...await refusedFor(this.machine, ctx, [{ tool: sig.name, grantedAs: sessionGrants(sig.name, ctx.session.id) }]),
      });
      if (!report.ok) throw new DefinitionError(`type error(s) — fix and re-define, or pass noTypeCheck to bypass:\n${renderCheck(report)}`);
      checked = report.checked;
      checkedAgainst = report.environment;
      inputSchema = checkedSchema(report, sig.params);
    }
    const rec: SessionFunctionRecord = {
      name: sig.name, definition,
      ...(description !== undefined && description.trim() !== '' ? { description: description.trim() } : {}),
      ...(checked ? {} : { definedUnchecked: true as const }),
      ...(checkedAgainst !== undefined ? { checkedAgainst } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
    };
    const built = await this.build(rec);   // compiles: a bad source fails here, before any marker exists
    if (built instanceof Error) throw built;
    const before = sessionFunctions(ctx.session).get(sig.name)?.definition;
    const carried = await this.grants.carry(ctx, { kind: 'function', name: sig.name }, [{ tool: sessionGrants(sig.name, ctx.session.id), before, after: definition }]);
    return { marker: { op: 'define', ...rec }, name: sig.name, parameters: sig.params, carried };
  }

  /** define's check, re-run against the tools as they stand now — which is how a function left calling
   *  one a `split` took away, or one a global tool has since shadowed, is found before it is called. */
  /** `restamps` are the markers recording a pass under a new fingerprint — the session's equivalent of the
   *  stores' CAS, emitted by the caller as ordinary marker events so the runner owns the write. */
  async check(ctx: ToolContext, recs: Iterable<SessionFunctionRecord>): Promise<{ results: CheckResult[]; restamps: SessionFunctionMarker[] }> {
    const index = this.machine.ToolTypeIndex;
    if (index === undefined) throw new Error('No type-checker is available here (e.g. the browser), so nothing can be checked.');
    const results: CheckResult[] = [];
    const restamps: SessionFunctionMarker[] = [];
    for (const rec of recs) {
      let report: ToolCheckReport;
      if (this.machine.tools.resolve(rec.name) !== null) report = findingRow('SHADOWED', shadowMessage(rec.name));
      else {
        try {
          const sig = parseSignature(rec.definition);
          report = await index.check(checkSnippet(sig) + sessionContext(this.machine, ctx, { name: rec.name, contract: contractOf(sig) }),
            await refusedFor(this.machine, ctx, [{ tool: rec.name, grantedAs: sessionGrants(rec.name, ctx.session.id) }]));
        } catch (e) { report = findingRow('PARSE', e instanceof Error ? e.message : String(e)); }
      }
      results.push({
        name: rec.name, session: true, ...verdict(report),
        ...(rec.definedUnchecked === true ? { definedUnchecked: true as const } : {}),
      });
      const stamp = restampWith(report, rec.checkedAgainst);
      if (stamp !== undefined) restamps.push({ op: 'checked', name: rec.name, definition: rec.definition, checkedAgainst: stamp });
    }
    return { results, restamps };
  }

  private build(rec: SessionFunctionRecord): Promise<Tool | Error> {
    const key = JSON.stringify([rec.name, rec.definition, rec.description ?? null, rec.inputSchema ?? null]);
    const hit = this.built.get(key);
    if (hit !== undefined) return hit;
    const made = (async (): Promise<Tool | Error> => {
      try {
        const sig = parseSignature(rec.definition);
        const fn  = await buildAsyncFn(this.machine, rec.definition, sig.params.map(p => p.name));
        return definedTool(this.machine, rec, sig, fn, `Defined via ${TOOL_NAME} for this conversation only.`,
          { wire: true, check: paramsGate(rec.name, sig.params), inputSchema: rec.inputSchema, session: true });
      } catch (e) { return e instanceof Error ? e : new Error(String(e)); }
    })();
    this.built.set(key, made);
    if (this.built.size > BUILD_CACHE_LIMIT) {
      const oldest = this.built.keys().next().value;
      if (oldest !== undefined) this.built.delete(oldest);
    }
    return made;
  }
}

const sessionMarker = (data: SessionFunctionMarker): ToolEvent => ({ type: 'marker', creator: MARKER_CREATOR, data });

const DESCRIPTION = `Compile and run TypeScript in one pass across the registered tools. Inside a body you call them as
\`await tool.x(params)\`, then filter, count, aggregate or loop, and return only the answer — so the
listings, rows and file bodies it read on the way never enter the conversation.

An \`execute\` runs once, now, and saves nothing. A \`define\` saves the function as a tool you can call by
name. A \`package\` saves several tools that share private helpers. You are not limited to the tools: on
node a body can reach the platform itself (see MODULES), and it is often an efficient substitute
for a shell one-liner.

WHEN TO USE IT — judge by the SIZE and SHAPE of the work, not the number of calls:
  1. A VERBOSE result you need a fraction of — a count, a total, an aggregate, a summary, two fields.
  2. A LOOP or a CONDITIONAL — the same call over n items, read-each-and-decide, retry-until, branch.
  3. A multi-step chain that would otherwise cost a round per step, with no LLM turn between the steps.
NOT FOR THIS — wrapping a SINGLE tool call whose result you are not reducing. A body that is one
\`await tool.x(params)\` and a \`return\` of what came back is strictly WORSE than the call it wraps: the same
result reaches you either way, and the wrapper cost you a round to write it. If the body would not filter,
count, aggregate, loop, or feed its result into a second call, call the tool directly.

ACTIONS
  action   required          optional            what it makes
  execute  definition        noTypeCheck         one run now of the BODY between braces; nothing is saved.
  define   definition        description, scope  a NAMED tool of that name.
  package  name, definition  noTypeCheck         one tool per \`export\`, named <name>__<function>.
  check    —                 name, package       a report; registers and persists nothing.
  list     —                 —                   the functions, packages and session functions.
  types    —                 —                   the d.ts a body is graded against.
  remove   name, or package  —                   a defined function, or a whole package and its tools.
\`noTypeCheck\` is accepted by execute, define and package: it skips the type-check, and a persisted
definition is then recorded as \`definedUnchecked\`.

HOW THE PARAMETERS RELATE
  definition  the BODY for execute; a FUNCTION for define; MODULE source for package.
  scope       define only — 'global' (default) or 'session'. A package is always global.
  name        the function or package to act on, for remove / check; the PACKAGE name for package. NOT
              for define — a defined tool takes its name from its own source.
  package     a selector for check and remove, NOT the define action (that is action: 'package').
  There are no other parameters: an execute takes no arguments, so it declares no parameters, and a
define takes its inputs from the parameter list written into its own signature.

WHAT A BODY IS
A bare BODY — statements, not a module and not a function. It is compile-checked against the live tool
types before it runs (node; skip with \`noTypeCheck\`), and it runs as an async function, so \`await\` works
throughout. There is no \`this\`, and nothing to export.
Three names are injected — use them directly, and do NOT declare them as parameters or \`const\`/\`let\`
(a parameter of the same name is rejected, because it would shadow the injection):
  tool           \`await tool.<tool_name>(params)\` — any registered tool, inheriting this call's context.
  toolInContext  \`await toolInContext({ provider }).<tool_name>(params)\` — one call under an override.
  context        \`{ callId, sessionId, provider?, workdir?, signal, progress(pct, message?),
                 writeSecret(name, value) }\` — the call you are running under. \`context.sessionId\` is THIS
                 conversation; pass \`context.signal\` to any \`fetch\` so a long run stays cancellable;
                 \`context.progress\` draws a progress bar for the person waiting, costs you no context and
                 is never sent back to you.
A \`tool\` call is a promise, so await each one the result depends on, a function calling itself included.
Like any promise it runs to completion whether or not it is awaited; to stop one you no longer need (a
\`Promise.race\` loser), give it an AbortController's signal: \`toolInContext({ signal }).<tool_name>(...)\`.
Return a JSON-serialisable value; that becomes the result the model sees. Each tool call is echoed to
stdout, so the run is observable.
SECRETS. When a server ISSUES a credential (an API key in a tool result or response), store it from the body
with \`await context.writeSecret('NAME', value)\` and return only that it was stored: the value never reaches
you, and is used afterwards as \`{ Vault: 'NAME' }\` (an \`http\` or \`mcp_action\` header). The user is asked
first. A value in the body's own text is refused — a key the user has goes in with \`plugin\` \`store-key\`.

WHERE A BODY RUNS
By default a body is a plain async function inside matbot's own process: nothing bounds how long it runs,
every global is in scope, and an import reaches the platform's own loader with nobody asked. Checks and
limits come from a \`FunctionRunner\` — the service an installation registers to compile and run every
body — which may bound its running time, withhold globals, and route each import through a permission
prompt. The \`types\` action states which of these are in force HERE, and a body is type-checked against
exactly that, including any module the user has refused it outright: what is not reachable does not
type-check, so do not guess, and do not reach for \`noTypeCheck\` to get past it.
\`fetch\`, \`AbortSignal\`, \`WebSocket\`, \`console\` and the timers are ordinary globals in a body, which no
runner here withholds (\`types\` lists any that are). An HTTP request inside a body is therefore
\`await fetch(url, { signal: context.signal })\` — not a tool call, and never a reason to install one.
Where a runner is loaded, the first request to each origin (scheme, host and port) asks the user, as an
import does, and one that is refused rejects with the reason; a call with nobody to ask is refused.

MODULES (node only). A body may reach the platform through a dynamic import —
\`const fs = await import('node:fs/promises')\`. Import by NAME only — a node builtin or a package already
installed; a path or a URL fails the check. Ask for the narrowest thing that does the job: where imports
are gated, the user is asked the first time, naming your function and the module. A body is not a module,
so there is no \`require\`, \`module\`, \`exports\`, \`__dirname\`, \`__filename\` or \`import.meta\`; any
global a runner withholds as well is listed by \`types\`, and using one fails the check rather than the
first call.

SCOPE — WHO ASKED FOR THE FUNCTION DECIDES IT
  'global' (default) — the user asked for a tool ("make me a tool that calculates Fibonacci numbers"). It
     is saved, survives restart, and is a tool in every conversation, over HTTP and to the tool presenter.
  'session' — you want a function of your own while working something out: one you will call again, or a
     helper two of them share. Only THIS conversation has it — call it directly from your next round,
     or as \`await tool.<name>(…)\` from your other functions, type-checked like any tool. It is stored in
     the conversation itself, so it survives a restart and follows the conversation through a fork, cut or
     compact.
A global tool in every conversation's list is a cost to every conversation, so do not make one the user did
not ask for. A global function cannot call a session one — it would fail in every other conversation. To
promote a session function, define it again with scope 'global' (it replaces the session one).

PACKAGES
Several tools plus the private helpers they share, as one TypeScript module. Every \`export\` becomes a tool
named \`<package>__<function>\`, called as \`await tool.<package>__<function>(params)\`. Everything not
exported (helpers, types, constants) stays private and is never registered. Use a package instead of
defining a helper as a tool of its own: every tool is one entry in one shared list the model chooses from,
so a helper registered as a tool competes with the tools that use it.
A PACKAGE IS NOT A MODULE INSTANCE, and it has NO STATE. Its whole top level is evaluated afresh on EVERY
call, so nothing there persists between calls and nothing there runs once; two calls to \`<package>__inc\`
share nothing. ONLY these may appear at the top level: \`function\`, \`async function\`, \`export function\`,
\`export async function\`, \`const\` (for fixed values), \`interface\` and \`type\`. Anything else is REFUSED —
including \`let\`/\`var\`, \`class\`, \`enum\`, \`declare\`, a top-level \`import\` statement (a dynamic
\`await import('node:…')\` inside a function body is fine), a bare statement (\`n++\`, \`await tool.x(...)\`)
and a top-level \`await\` (\`const cfg = await ...\`). Re-defining a package replaces the whole group, so a
function no longer exported stops being a tool; \`remove\` with \`package\` deletes the group.

CHECK
Re-runs define's type-check over source already defined, registering and persisting nothing. The tool
types are LIVE, so a tool that changes its contract can invalidate a function that was sound when it was
defined — and nothing else would notice, because a defined function is compiled, never re-checked, on
reload. Pass \`name\` for one function or \`package\` for one package; omit both to check everything, this
conversation's session functions included. One row per function: \`total\` is every finding, \`diagnostics\`
the detail — each with a \`rendered\` block to read and a \`label\` to group on, either a tsc code such as
\`TS2339\` or a structural rule (\`CAST-GATE\`, \`ENV-GATE\`, \`SHADOWED\`, \`PARSE\`) — and \`omitted\` the tally
of any the detail cap hid. A row carrying \`definedUnchecked: true\` was registered without a type-check.
READ \`ok\` TOGETHER WITH \`checked\`, on the result and on each row: \`checked: false\` means no type-checker
could run here, so \`ok: true\` says only that nothing was examined. Fix a failure by re-defining.
In \`list\`, a row carrying \`checkedElsewhere: true\` DID pass, but in a different environment from this
one — what a body may import, or whether an import is gated at all, has changed since. Nothing is
re-checked on load, so \`check\` it: a \`check\` row is always the verdict reached here and now, and a
pass records this environment, which clears the flag. There is no need to redefine a function to clear it.
A \`list\` row carrying \`shadowedBy\` (on a package, \`shadowed\`) is stored but NOT callable here: a tool from
that plugin holds the name, and a tool this plugin did not register always wins over a defined one. Define
it again under another name; its \`check\` row is \`SHADOWED\`.

TWO DEFINITION SHAPES — and neither is an arrow function
  execute — the BODY alone, between braces. There is no function head, so there is nothing to declare and
     no \`=>\` to write.
  define / package — source in METHOD syntax: \`name(params): ReturnType { body }\`. Not \`(args) => { … }\`,
     which is rejected as invalid TypeScript and is the commonest first attempt, because the surrounding
     vocabulary suggests a function expression. Not the \`function\` keyword either, though a leading \`async\`
     or \`function\` is tolerated and stripped.
A \`define\`'s tool NAME is the method name in the source — there is no \`name\` parameter on \`define\`
(\`list\`, \`remove\` and \`check\` take one, to address a function that already exists). Asked for "a tool
called X", write \`X(params): Result { … }\`.
\`define\` must declare a return type: it becomes the tool's result contract — what other bodies are checked
against — so state it exactly. The body is async here too, so \`Promise<T>\` and \`T\` mean the same thing:
write whichever reads better, and \`await\` freely inside either. An \`execute\` needs no return type: its
result is stringified on its way back, and nothing else is ever checked against it.

  execute — { const files = await tool.workspace_action({ action: 'list', prefix: 'charts' });
              return files.length; }

  define — count_plugins(check: string): string {
             const p = await tool.plugin({ action: 'list' });
             const n = p.loaded.filter(pl => pl.name.includes(check)).length;
             return n + ' plugins match "' + check + '"';
           }
           → registers tool "count_plugins" taking { check: string }.

  define, reading the injected context — turn_count(): number {
             const s = await tool.session_action({ action: 'get', sessionId: context.sessionId });
             return s.messages.length;
           }
           → registers tool "turn_count" taking {}.

  package — name: Presence
            definition:
              interface Report { home: boolean; room?: string }
              async function report(): Promise<Report> { … one private helper, shared below … }
              // Whether Mat is at home, in one word.
              export async function where(args: {}): Promise<string> { return (await report()).home ? 'home' : 'out'; }
              // The room Mat was last seen in.
              export async function room(args: {}): Promise<string> { return (await report()).room ?? 'unknown'; }
            → registers tools "Presence__where" and "Presence__room"; \`report\` is not a tool.

Before composing, run \`{ action: 'types' }\` to fetch the declarations of what the available tools' calls
resolve to — write \`await tool.x(...)\` against those real result types instead of guessing shapes.`;

const INPUT_SCHEMA: JSONSchema = {
  type: 'object',
  required: ['action'],
  properties: {
    action:     { type: 'string', enum: ['define', 'execute', 'package', 'check', 'list', 'types', 'remove'], description: 'execute: run a bare body once, now. define: persist a named function as a tool. package: persist a TypeScript module whose exported functions become tools <package>__<function>. check: re-type-check already-defined functions and packages against the current tool types. types: get TypeScript declarations of what a body is graded against. list / remove: manage defined functions and packages.' },
    definition:  { type: 'string', description: 'execute: the bare BODY — the statements between braces, e.g. `{ const xs = await tool.x({}); return xs.length; }`. No function head, no parameters, no `=>`. define: a named FUNCTION, in METHOD syntax — `name(params): ReturnType { body }`. There is NO `=>` form: arrow syntax (`(args) => { … }`) is rejected as invalid TypeScript and is the commonest first attempt, because the surrounding vocabulary suggests one. A leading `async` or `function` is tolerated and stripped; the return type is required. package: the MODULE source — its exported functions become tools and everything else stays private. Stateless: only declarations at the top level (no let/var, bare statements or top-level await).' },
    package:     { type: 'string', description: 'check / remove (optional): the PACKAGE to check or delete — a selector, not the define action (for that, pass action: "package").' },
    scope:       { type: 'string', enum: ['global', 'session'], description: "define only (optional, default 'global'): 'global' when the user asked for the function — saved, and a tool in every conversation; 'session' for a function of your own — only this conversation sees it, though it is stored in the conversation and so survives a restart, a fork, a cut and a compact. A package is always global." },
    description: { type: 'string', description: 'define only (optional): Describe the intent of the function from the context used to create it. Include a clause describing the use-cases for the function tool. Becomes the defined tool\'s description, and therefore it is important to make the description both specific in terms of intent and use-cases. Do not describe the mechanism or execution as this is already clear from the code.' },
    noTypeCheck: { type: 'boolean', description: 'execute / define / package (optional, default false): skip the TypeScript type-check of the body against the live tool types. The check is a strong signal the composition is sound before it is registered/run — leave it on unless you must bypass a spurious error (e.g. composing a tool whose result type is `unknown`). A bypassed error does not go away: it is still there, and will surface later when something unrelated moves, so a function defined this way is marked `definedUnchecked` in `list` and `check` and should be checked again once the obstacle is gone. No effect where no type-checker is available (e.g. the browser) — a definition made there is marked the same way, being equally unverified.' },
    name:       { type: 'string', description: 'NOT for define — a defined tool is named by the method name in its own source. package: the package name (an identifier, no "__"). check / remove: the defined function or package to act on.' },
  },
};

/**
 * Always-injected system-prompt guidance: WHEN to reach for `tool_function` at all, as opposed to how to
 * call it — that detail lives in the tool's own DESCRIPTION, which is read only once the tool is being
 * considered. Deliberately broad and brief: this text is paid for in every conversation, whether the work
 * suits one or not, and a long sales pitch biases a model towards a function on a case too weak to want
 * one. It therefore covers the three lifetimes a body can have — anonymous `execute`, `scope: 'session'`,
 * `scope: 'global'` — rather than the one-shot alone, and qualifies the platform
 * access only a node body has. Constant text, so it is a stable cache prefix (see the `contribute` hook
 * note in CLAUDE.md) rather than something rebuilt per turn.
 */
const MULTI_STAGE_ADVICE = `## tool_function

TypeScript functions that compose registered tools in one pass. Inside one, call any other tool as
\`await tool.x(params)\` and return only what you need — so the listings, rows and file bodies it read on
the way never reach the conversation.

Reach for it when the work is a REDUCTION (a count, a total, an aggregate, a couple of fields out of a
verbose result), a LOOP or a CONDITIONAL over n items, or a multi-step chain that would otherwise cost a
round per step: the function does the whole thing in one call, with no LLM turn between the steps. A
body can be anonymous and one-shot (\`execute\`), or named and saved — for this conversation only
(\`scope: 'session'\`) or for every conversation (\`scope: 'global'\`, the default, for a tool the user asked
for). On node a body may also import platform modules, with the user's permission — see MODULES.

Do NOT wrap a single tool call whose result you are not reducing — call the tool directly.
`;

const invalid = (message: string): ToolEvent => ({ type: 'error', message, code: DEFINITION_INVALID });
const caught  = (e: unknown): ToolEvent => e instanceof DefinitionError
  ? invalid(e.message)
  : { type: 'error', message: e instanceof Error ? e.message : String(e) };

function functionTool(machine: MatbotMachine, store: FunctionStore, packages: PackageStore, sessions: SessionFunctions): Tool<ToolResultOf<'tool_function'>> {
  return {
    name:        TOOL_NAME,
    description: DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    executor: {
      async *execute(input: unknown, ctx: ToolContext) {
        const act = (input ?? {}) as ToolFunctionAction;
        switch (act.action) {
          case 'define': {
            if (typeof act.definition !== 'string' || act.definition.trim() === '') { yield invalid('define requires a "definition" (a named function).'); return; }
            if (act.scope !== undefined && act.scope !== 'global' && act.scope !== 'session') { yield invalid('define: "scope" must be "global" or "session".'); return; }
            const note = act.noTypeCheck === true ? ' (type-check skipped)' : '';
            const mine = sessionFunctions(ctx.session);
            try {
              if (act.scope === 'session') {
                const { marker, name, parameters, carried } = await sessions.define(ctx, act.definition, act.description, act.noTypeCheck === true);
                yield sessionMarker(marker);
                const params = parameters.map(p => p.name).join(', ');
                yield { type: 'result', value: { message: `Defined session function "${name}"${params ? ` (${params})` : ''}.${note}${carriedNote(carried)} Callable from your next step, in this conversation only — directly, or as \`await tool.${name}(…)\` from your other functions.`, tool: name, parameters } };
                return;
              }
              const { name, parameters, carried } = await store.define(ctx, act.definition, act.description, act.noTypeCheck === true, mine.keys());
              // Promotion: a session function of this name would now be shadowed by its own global
              // successor, and told so every turn. Retire it with the same marker a remove writes.
              const promoted = mine.has(name);
              if (promoted) { await sessions.forget(name, ctx.session.id); yield sessionMarker({ op: 'remove', name }); }
              const params = parameters.map(p => p.name).join(', ');
              yield { type: 'result', value: { message: `Defined tool "${name}"${params ? ` (${params})` : ''}.${note}${promoted ? ' It replaces the session function of that name.' : ''}${carriedNote(carried)} Call it directly to run.`, tool: name, parameters } };
            } catch (e) { yield caught(e); }
            return;
          }
          case 'execute': {
            if (typeof act.definition !== 'string' || act.definition.trim() === '') { yield invalid('execute requires a "definition" — the body, between braces.'); return; }
            let fn: CompiledFn;
            try { fn = await buildBodyFn(machine, act.definition); }
            catch (e) { yield caught(e); return; }
            // Type-check the body against the live tool types before running (node only; opt out with
            // noTypeCheck). The snippet is the same wrap the runner compiles — an empty head around the
            // author's own block — so what is graded is exactly what runs, and there is no signature to
            // parse and therefore no head to get wrong.
            const index = machine.ToolTypeIndex;
            if (index !== undefined && act.noTypeCheck !== true) {
              const report = await index.check(`async function __fn() ${act.definition}` + sessionContext(machine, ctx),
                await refusedFor(machine, ctx, [undefined]));
              if (!report.ok) { yield invalid(`type error(s) — fix and re-run, or pass noTypeCheck to bypass:\n${renderCheck(report)}`); return; }
            }
            yield* runFunction(machine, ctx, fn, [], { tool: `${TOOL_NAME} execute`, source: act.definition, gateSubject: EXECUTE_SUBJECT });
            return;
          }
          case 'package': {
            if (typeof act.name !== 'string' || act.name === '') { yield invalid('package requires a "name" (the package name).'); return; }
            if (typeof act.definition !== 'string' || act.definition.trim() === '') { yield invalid('package requires a "definition" (the module source).'); return; }
            try {
              const { tools, carried } = await packages.define(ctx, act.name, act.definition, act.noTypeCheck === true, sessionFunctions(ctx.session).keys());
              const note = act.noTypeCheck === true ? ' (type-check skipped)' : '';
              yield { type: 'result', value: { message: `Defined package "${act.name}" exporting ${tools.map(t => `"${t}"`).join(', ')}.${note}${carriedNote(carried)} Call them by those names.`, package: act.name, tools } };
            } catch (e) { yield caught(e); }
            return;
          }
          case 'check': {
            if (act.name !== undefined && (typeof act.name !== 'string' || act.name === '')) {
              yield invalid('check: "name" must be the name of a defined function — omit it to check every one.');
              return;
            }
            try {
              const mine = sessionFunctions(ctx.session);
              const own  = act.name !== undefined ? mine.get(act.name) : undefined;
              const none = { results: [] as CheckResult[], restamps: [] as SessionFunctionMarker[] };
              const session = act.package !== undefined ? none
                : act.name !== undefined
                  ? (own !== undefined && !await store.has(act.name) ? await sessions.check(ctx, [own]) : none)
                  : await sessions.check(ctx, mine.values());
              const results = act.package !== undefined ? await packages.check(ctx, act.package)
                : act.name !== undefined
                  ? (session.results.length > 0 ? session.results : await store.check(ctx, act.name))
                  : [...await store.check(ctx), ...await packages.check(ctx), ...session.results];
              for (const m of session.restamps) yield sessionMarker(m);
              // `ok` is qualified by `checked` here exactly as it is on a row: where no type-checker can
              // run (the browser registers an index that supplies types but checks nothing), every row
              // comes back clean and a bare `ok: true` would report success for work nothing did.
              yield { type: 'result', value: {
                ok:      results.every(r => r.ok),
                checked: results.every(r => r.checked),
                results,
              } };
            } catch (e) { yield caught(e); }
            return;
          }
          case 'list': {
            // One reading for every row, so the three kinds are compared against the same environment.
            const env = await machine.ToolTypeIndex?.environment?.();
            yield { type: 'result', value: {
              functions: await store.list(env),
              packages:  await packages.list(env),
              sessionFunctions: [...sessionFunctions(ctx.session).values()].map(r => sessionRow(r, env)),
            } };
            return;
          }
          case 'types': {
            const index = machine.ToolTypeIndex;
            if (index === undefined) {
              yield { type: 'result', value: { available: false, dts: '' } };
              return;
            }
            yield { type: 'result', value: { available: true, dts: `${await index.dts()}${sessionContext(machine, ctx)}\n` } };
            return;
          }
          case 'remove': {
            if (typeof act.package === 'string' && act.package !== '') {
              const ok = await packages.remove(act.package);
              yield { type: 'result', value: { message: ok ? `Removed package "${act.package}" and its tools.` : `No package named "${act.package}" was defined here.` } };
              return;
            }
            if (typeof act.name !== 'string' || act.name === '') { yield invalid('remove requires a "name" (a function) or a "package".'); return; }
            // A global one first: in the rare case both exist, the session one is already shadowed, and a
            // person saying "remove the X tool" means the one they can see everywhere.
            if (!await store.has(act.name) && sessionFunctions(ctx.session).has(act.name)) {
              await sessions.forget(act.name, ctx.session.id);
              yield sessionMarker({ op: 'remove', name: act.name });
              yield { type: 'result', value: { message: `Removed session function "${act.name}".` } };
              return;
            }
            const ok = await store.remove(act.name);
            const owner = ok ? undefined : packages.ownerOf(act.name);
            // A package is removed as a group, so one export cannot be removed from under its siblings.
            const miss = owner !== undefined
              ? `"${act.name}" is exported by package "${owner}" — remove { package: "${owner}" } removes the group, or re-define the package without it.`
              : `No function named "${act.name}" was defined here.`;
            yield { type: 'result', value: { message: ok ? `Removed "${act.name}".` : miss } };
            return;
          }
          default:
            yield invalid(`Unknown ${TOOL_NAME} action "${String((act as { action?: unknown }).action)}".`);
        }
      },
    },
  };
}

export function createFunctionToolsPlugin(): MatbotPluginSpec {
  let store:     FunctionStore | undefined;
  let packages:  PackageStore | undefined;
  return {
    apiVersion: PLUGIN_API_VERSION,
    manifest: { description: 'Author and run TypeScript functions that compose registered tools (`tool_function`: execute/define/package/check/list/types/remove).' },

    async setup(services) {
      const functionDocs = services.createStore<FunctionDoc>(NAMESPACE);
      const packageDocs  = services.createStore<PackageDoc>(PACKAGE_NAMESPACE);
      await migrateGrants(services, services.settings(), async () =>
        definitionsOf((await functionDocs.query({ immutable: true })).items, (await packageDocs.query({ immutable: true })).items));
      const grants = new Grants(services);
      const fns = new FunctionStore(services, functionDocs, grants);
      store = fns;
      const pkgs = new PackageStore(services, packageDocs, grants);
      packages = pkgs;
      const sessionFns = new SessionFunctions(services, grants);
      await fns.reload();
      await pkgs.reload();
      // The registered tools are state derived from the store at setup time, so they must be rebuilt
      // when a deferred StorageBackend swap lands on a different `functions` set. No `replay` — the
      // boot load is above; this reacts only to future swaps.
      services.mounted.observe({ key: 'StorageBackend' }, () => void fns.reload().then(() => pkgs.reload()));
      services.tools.register(functionTool(services, fns, pkgs, sessionFns));
      services.systemContext.register(() => MULTI_STAGE_ADVICE);
      // Session functions reach a turn only through here: never registered, offered by the runner each
      // round from the session's own markers. A name a global tool has taken since is withheld, and the
      // model is told why, since it may not have caused the clash and cannot see it any other way.
      services.hooks.register({
        on: 'screen',
        pluginName: PLUGIN_NAME,
        handler: ({ session }) => {
          const shadowed = [...sessionFunctions(session).keys()].filter(n => services.tools.resolve(n) !== null);
          const ephemeral: MessageContent[] = shadowed.map(n => ({
            type: 'text',
            text: `${shadowMessage(n)} — "${n}" is a session function defined earlier in this conversation; define it again under a unique name with scope: 'session'.`,
          }));
          return { tools: current => sessionFns.tools(current), ...(ephemeral.length > 0 ? { ephemeral } : {}) };
        },
      });
    },

    async teardown() { store?.removeAll(); packages?.removeAll(); },
  };
}

export const plugin: MatbotPluginSpec = createFunctionToolsPlugin();
