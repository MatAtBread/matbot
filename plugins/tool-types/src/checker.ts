// The one TypeScript checker for LLM-generated code: the compiler API run in a worker thread
// (synchronous + CPU-bound, so never on the main loop — a check on the main thread freezes every
// frontend for its whole duration), returning STRUCTURED diagnostics formatted into anchored, hinted
// error text a code-generating model can act on in one pass. Two entry modes over one worker:
//   checkProjectDir     — a compiled plugin's build dir (tsconfig-driven), used by skills_compiler
//   checkSnippetAgainst — a virtual file (ambient dts prefix + snippet), used by ToolTypeIndex.check
//                         to grade function-tools lambdas, with all positions snippet-relative
// There is deliberately NO fallback path: the inputs are fully determined (our own scaffold or our
// own virtual file, the same resolved typescript module), so a checker failure is a plumbing bug
// that must surface as the caller's error, not be absorbed by a quieter path.

import { renderToolCheckOmitted } from '@matatbread/matbot-plugin-api';
import type { ToolCheckDiagnostic, ToolCheckReport } from '@matatbread/matbot-plugin-api';

export interface CheckResult { ok: boolean; output: string }

interface DiagnosticRecord {
  code:        number;
  message:     string;
  file?:       string;
  line?:       number;
  col?:        number;
  frame?:      string;
  sourceLine?: string;
  related?:    string[];
  /** True for a structural-rule finding (not a tsc error) — labelled by {@link SYN_LABELS}, not TSnnnn. */
  syn?:        boolean;
}

// Hints keyed on error code plus (optionally) a pattern over the offending source line or message —
// the pattern is what makes them directed rather than generic. Kept few and high-confidence: a wrong
// hint is worse than none.
//
// `only` is which entry MODE an entry is true in, and it is load-bearing rather than tidy. A compiled
// plugin is a module: it has a top of file to add an import to, `@matatbread/matbot-plugin-api` is a real
// dependency of its build dir, and nothing else is importable. A `tool_function` body is
// `async function __fn(…) { … }`: no top of file, no static imports, and a different importable set
// entirely — node's builtins and installed packages, by name. These were written for the first and fired in both, so
// a body that mistyped `node:fs` was told there are no modules here.
const HINTS: { codes: number[]; pattern?: RegExp; only?: 'project' | 'snippet'; hint: string }[] = [
  {
    codes: [2739, 2322],
    pattern: /ReturnType\s*<\s*typeof\s+tool\./,
    hint: "an overload set does not narrow through ReturnType. Type the variable ToolResultOf<'<tool_name>'> (the union across the tool's arms, narrowed with a runtime guard before use), or assign the call directly: const r = await tool.<name>({ action: '...' }).",
  },
  {
    codes: [2769, 2345],
    pattern: /\btool\.\w+\s*\(/,
    hint: 'the params must match exactly one arm of this tool\'s contract — check the action value and the required keys against the declared tool contracts.',
  },
  {
    codes: [2532, 18048, 2531],
    hint: 'noUncheckedIndexedAccess: an indexed access (array[i], record[key]) is T | undefined — guard it (if (v !== undefined) …) before use.',
  },
  {
    codes: [2322, 2345],
    pattern: /\| undefined' is not assignable/,
    hint: 'the value may be undefined — often an indexed access (array[i], record[key]) under noUncheckedIndexedAccess. Guard it (if (v !== undefined) …) rather than asserting.',
  },
  {
    codes: [90003],
    pattern: /Object\.(?:keys|values|entries|assign)\s*\(/,
    hint: "Object.keys/values/entries already accept a precisely-typed object — drop the cast and pass the value itself. (If you wanted the key names as a type, that is `keyof typeof x`.)",
  },
  {
    codes: [1484, 1485],
    hint: 'verbatimModuleSyntax: types must be imported with `import type { … }`; values with a plain `import`.',
  },
  {
    codes: [2375, 2379, 2412],
    hint: 'exactOptionalPropertyTypes: never assign undefined to an optional property — omit the key instead, e.g. ...(v !== undefined ? { k: v } : {}).',
  },
  {
    codes: [2307],
    only: 'project',
    hint: "only '@matatbread/matbot-plugin-api' is importable here; there are no other modules.",
  },
  {
    codes: [2307],
    only: 'snippet',
    // What this adds is WHY a specifier can be absent: a refused one is IMPORT-GATE's finding, at the same
    // position, and this one's is dropped there, so what is left is a module with no declarations.
    hint: 'this module is not typed here. A node builtin has real types (either spelling: `node:os` or `os`); a package has them only if it is installed with declarations of its own, and otherwise importing it needs noTypeCheck.',
  },
  {
    codes: [2305],
    only: 'project',
    pattern: /@matatbread\/matbot-plugin-api/,
    hint: 'the package exports only the plugin API surface (ToolContract, ToolResultOf, ToolExecutor, ToolEvent, ToolContext, MatbotPluginSpec, MatbotMachine, makeToolBox, PLUGIN_API_VERSION). Types that appear inside tool contracts (SkillSummary, Trigger, …) are ambient in the tool dts and must NOT be imported — remove them from the import list and let inference carry the values (const r = await tool.x(...)), or inline the structural shape where you need a name.',
  },
  {
    codes: [2304, 2552],
    only: 'project',
    pattern: /\b(ToolContract|ToolResultOf|ToolExecutor|ToolEvent|ToolContext|MatbotPluginSpec|MatbotMachine|makeToolBox|PLUGIN_API_VERSION)\b/,
    hint: "this name IS a real export of '@matatbread/matbot-plugin-api' — add it to the `import`/`import type { … }` list at the top of the file. Ignore any \"Did you mean\" suggestion pointing at a different name.",
  },
];

type Mode = 'project' | 'snippet';

function hintFor(d: DiagnosticRecord, mode: Mode): string | undefined {
  for (const h of HINTS) {
    if (!h.codes.includes(d.code)) continue;
    if (h.only !== undefined && h.only !== mode) continue;
    if (h.pattern && !h.pattern.test(d.sourceLine ?? '') && !h.pattern.test(d.message)) continue;
    return h.hint;
  }
  return undefined;
}

const MAX_FULL = 8;

// A structural rule's label, by its private code. CAST-GATE is the default because it was the first and
// is what the contract gate (90004) has always reported as; a rule about something other than types
// needs its own name, or the label says the wrong thing about the finding under it.
const SYN_LABELS: Record<number, string> = { 90005: 'ENV-GATE', 90006: 'IMPORT-GATE', 90007: 'ESCAPE-GATE' };

// One rule, one name, in every renderer: a per-rule label read off the record rather than spelled at
// each render site, so a summary can never call a finding something its own entry did not.
function label(d: DiagnosticRecord): string {
  return d.syn ? (SYN_LABELS[d.code] ?? 'CAST-GATE') : `TS${d.code}`;
}

function formatOne(d: DiagnosticRecord, mode: Mode): string {
  const loc = d.file !== undefined ? `${d.file}(${d.line},${d.col})`
    : d.line !== undefined ? `line ${d.line}` : '(project)';
  const parts = [`${loc} ${label(d)}: ${d.message}`];
  if (d.frame !== undefined) parts.push(d.frame);
  if (d.related) for (const r of d.related) parts.push(`  related: ${r}`);
  const hint = hintFor(d, mode);
  if (hint !== undefined) parts.push(`  HINT: ${hint}`);
  return parts.join('\n');
}

// The findings the cap hides, tallied by the same `label` the detailed ones carry.
function omittedOf(diags: DiagnosticRecord[]): { count: number; byLabel: Record<string, number> } | undefined {
  const hidden = diags.slice(MAX_FULL);
  if (hidden.length === 0) return undefined;
  const byLabel: Record<string, number> = {};
  for (const d of hidden) byLabel[label(d)] = (byLabel[label(d)] ?? 0) + 1;
  return { count: hidden.length, byLabel };
}

/**
 * The worker's records as the service's {@link ToolCheckReport}: structured findings, the cap expressed
 * as `omitted` data, and each finding's annotated rendering carried on the record itself.
 *
 * The rendering used to be the WHOLE return value — one `string[]` of formatted blocks with the overflow
 * summary appended as a further element. So `diagnostics.length` counted prose as a finding, and any
 * per-code breakdown taken by iterating the array was unreliable wherever an overflow had occurred.
 * The typed record existed upstream all along and was discarded at render time; it is kept now, and the
 * text is one field of it.
 */
function reportOf(diags: DiagnosticRecord[], mode: Mode): ToolCheckReport {
  const omitted = omittedOf(diags);
  const detailed: ToolCheckDiagnostic[] = diags.slice(0, MAX_FULL).map(d => ({
    label:   label(d),
    code:    d.code,
    message: d.message,
    ...(d.file    !== undefined ? { file:    d.file    } : {}),
    ...(d.line    !== undefined ? { line:    d.line    } : {}),
    ...(d.col     !== undefined ? { col:     d.col     } : {}),
    ...(d.frame   !== undefined ? { frame:   d.frame   } : {}),
    ...(d.related !== undefined ? { related: d.related } : {}),
    ...(hintFor(d, mode) !== undefined ? { hint: hintFor(d, mode)! } : {}),
    ...(d.syn === true ? { syn: true as const } : {}),
    rendered: formatOne(d, mode),
  }));
  return {
    ok:      diags.length === 0,
    checked: true,
    total:   diags.length,
    diagnostics: detailed,
    ...(omitted !== undefined ? { omitted } : {}),
  };
}

type CheckParameters = NonNullable<ToolCheckReport['parameters']>;

// Handed to the worker as stripped text, never as a path to require: installed, this file is under
// node_modules, where node refuses to strip types (#118), and the worker loads no hooks to do it instead.
// plugin-state: a cache of this package's own source.
let parametersJs: string | undefined;
async function parametersSource(): Promise<string> {
  if (parametersJs === undefined) {
    const [{ readFile }, { stripTypeScriptTypes }] = await Promise.all([import('node:fs/promises'), import('node:module')]);
    parametersJs = stripTypeScriptTypes(await readFile(new URL('./parameters.cts', import.meta.url), 'utf8'));
  }
  return parametersJs;
}

async function runWorker(data: Record<string, unknown>, importRefused?: (spec: string) => boolean): Promise<{ diags: DiagnosticRecord[] | null; parameters?: CheckParameters }> {
  const { Worker } = await import('node:worker_threads');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const typescriptPaths = { ast: require.resolve('typescript/ast'), fs: require.resolve('typescript/fs'), sync: require.resolve('typescript/sync') };

  const result = await new Promise<{ ok?: boolean; diagnostics?: DiagnosticRecord[]; parameters?: CheckParameters; error?: string }>((resolve, reject) => {
    // Parsed AS TypeScript, never left to node to guess: without the flag eval'd code runs as JS and is
    // retried as TS only if it fails to parse, and `new Set<string>(x)` parses fine as two comparisons —
    // so it would have thrown `string is not defined` but for an unrelated annotation elsewhere in the
    // source happening to be a JS syntax error. It REPLACES the inherited flags rather than adding to
    // them: node refuses process-wide ones in a worker's execArgv (the test runner passes several), and
    // the worker needs none of them — it loads no hooks, by design.
    const w = new Worker(TS_WORKER_JS, {
      eval: true, workerData: { ...data, typescriptPaths },
      execArgv: ['--input-type=commonjs-typescript'],
    });
    const timer = setTimeout(() => { void w.terminate(); reject(new Error('typecheck worker timed out')); }, 120_000);
    // At most one question before the result: which of the literal specifiers it found are refused. A
    // predicate is a closure over this thread's gate snapshot and cannot be cloned into the worker, and a
    // list cannot be computed in advance, packages being an open set; so the worker finishes the program,
    // asks, and completes its findings from the answer.
    w.on('message', (m: { ask?: string[] }) => {
      if (m.ask !== undefined) {
        // A predicate that throws is a plumbing fault, and surfaces as one: thrown here it would be an
        // uncaught exception in a listener, and answered "not refused" a fail-open nobody saw.
        let refused: string[];
        try { refused = m.ask.filter(spec => importRefused?.(spec) === true); }
        catch (e) { clearTimeout(timer); void w.terminate(); reject(e); return; }
        w.postMessage({ refused });
        return;
      }
      clearTimeout(timer); resolve(m as never); void w.terminate();
    });
    w.once('error', e => { clearTimeout(timer); reject(e); });
    w.once('exit', code => { clearTimeout(timer); if (code !== 0) reject(new Error(`typecheck worker exited with ${code}`)); });
  });

  if (result.error !== undefined) throw new Error(result.error);
  return {
    diags: result.ok ? null : (result.diagnostics ?? []),
    ...(result.parameters !== undefined ? { parameters: result.parameters } : {}),
  };
}

/**
 * Typecheck a compiled plugin's build dir against its own tsconfig. `output` is the full annotated
 * report (anchored frames, related locations, hints, cascade-capped).
 *
 * `ownContracts` names the tools this compilation is entitled to declare a `ToolContracts` arm for — its
 * own. Any other arm in the checked source is rejected like a cast: the dts is an input to generation,
 * derived from the live registry, so an arm authored here asserts a shape nothing can contradict. Omit
 * the option and the rule does not run (there is then no way to tell a self-declaration from an invention).
 */
export async function checkProjectDir(
  buildDir: string, opts?: { ownContracts?: readonly string[] },
): Promise<CheckResult> {
  const { diags } = await runWorker({
    mode: 'project', buildDir,
    ...(opts?.ownContracts !== undefined ? { ownContracts: [...opts.ownContracts] } : {}),
  });
  if (diags === null) return { ok: true, output: '' };
  const report = reportOf(diags, 'project');
  const parts: string[] = [];
  if (report.total > 1) parts.push(`${report.total} errors. Fix the FIRST error first — later errors often cascade from it.\n`);
  for (const d of report.diagnostics) { parts.push(d.rendered); parts.push(''); }
  if (report.omitted !== undefined) parts.push(renderToolCheckOmitted(report.omitted));
  return { ok: false, output: parts.join('\n').trim() };
}

/** Typecheck a snippet against an ambient prefix (the derived tool dts) as one virtual module rooted
 *  at `root`. Returns one annotated block per diagnostic, positions snippet-relative — the shape
 *  {@link ToolTypeIndex.check} has always returned, upgraded from bare `line N: message` strings. */
export async function checkSnippetAgainst(opts: {
  root:          string;
  source:        string;
  prefixLen:     number;
  prefixLines:   number;
  apiIndexPath?: string;
  /** `paths` entries for the builtins a body may import — one per module the gate does not refuse, so
   *  nothing is typed that the call will never hand over. Built by the caller, which holds the answer. */
  importPaths?: Record<string, string[]>;
  /** Declaration files for the globals a body HAS beyond the standard library, loaded as roots: on node,
   *  `Buffer`. Module types arrive only through {@link importPaths}, which load on an import, so a body
   *  using a node global without importing anything would otherwise fail on a name it really has. */
  globalTypes?: readonly string[];
  /** Whether the gate refuses an import outright ({@link ToolCheckOptions.importRefused}) — `paths`
   *  cannot enforce that. Loading ONE builtin's declaration file pulls in the ambient `declare module
   *  'node:…'` blocks of everything its own declarations reference (`node:fs` reaches `node:stream`,
   *  which reaches most of the rest), so a refused specifier resolves anyway and typechecks clean, and an
   *  installed package resolves by ordinary lookup. A literal `import('…')` is therefore checked
   *  STRUCTURALLY, the way the cast gate and ENV-GATE close the other holes the type system cannot: the
   *  worker sends the literal specifiers it found back here once, and this answers which are refused.
   *  Absent ⇒ nothing is refused, and nothing is asked. */
  importRefused?: (spec: string) => boolean;
  /** The identifiers the RUNNER does not bind, from `FunctionRunner.withheldGlobals` — the list ENV-GATE
   *  rejects. It comes from the runner because a copy here could not be kept in step with it, and a name
   *  that is shadowed but not rejected typechecks and then fails at the first call. Absent ⇒ nothing is
   *  rejected: with no runner there is no claim about what a body does not have. */
  withheldGlobals?: readonly string[];
  /** Functions in the snippet whose parameter schemas to report ({@link ToolCheckOptions.parametersOf}). */
  parametersOf?: readonly string[];
}): Promise<ToolCheckReport> {
  const { diags, parameters } = await runWorker({
    mode: 'snippet',
    root: opts.root,
    source: opts.source,
    prefixLen: opts.prefixLen,
    prefixLines: opts.prefixLines,
    // Spelled as TypeScript spells every file name, with `/`: the host compares it by string, and a Windows
    // root's backslashes would make the snippet a file that never exists, and so a check that always passes.
    virtualPath: `${opts.root.replace(/\\/g, '/')}/__mb_toolcheck_${crypto.randomUUID()}.ts`,
    ...(opts.apiIndexPath !== undefined ? { apiIndexPath: opts.apiIndexPath } : {}),
    ...(opts.importPaths  !== undefined ? { importPaths:  opts.importPaths  } : {}),
    ...(opts.globalTypes  !== undefined ? { globalTypes:  opts.globalTypes  } : {}),
    ...(opts.importRefused !== undefined ? { askImports: true } : {}),
    ...(opts.withheldGlobals !== undefined ? { withheldGlobals: opts.withheldGlobals } : {}),
    ...(opts.parametersOf !== undefined && opts.parametersOf.length > 0
      ? { parametersOf: [...opts.parametersOf], parametersSource: await parametersSource() }
      : {}),
  }, opts.importRefused);
  const report = reportOf(diags ?? [], 'snippet');
  return parameters !== undefined ? { ...report, parameters } : report;
}

// The worker body: CommonJS (Worker eval mode is CJS, so `require` exists and no loader hooks are
// needed — the host's .ts strip-hooks do not reliably reach worker threads). Type annotations are
// fine here because the worker is started with `--input-type=commonjs-typescript`, so node strips them
// rather than guessing whether the source is TS (see runWorker). Anything beyond erasable syntax is not —
// no enums, no parameter properties. It loads the SAME
// typescript modules the main thread resolved — the client of TypeScript's native compiler, which it
// starts, uses for the one check and closes — and posts back JSON-safe records: flattened message
// chains, related-information locations (e.g. which contract arm an expected type came from), and a
// caret-anchored source frame per error. In snippet mode every position is remapped to be
// snippet-relative (the ambient dts prefix is invisible to the caller) and prefix-internal
// diagnostics are dropped — a broken derived dts is our bug, not the snippet's.
const TS_WORKER_JS = `
const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
let api = null;
// TypeScript 7's sync channel unrefs its tsc child and close() only signals it, so this thread could end
// before the child's exit was reaped, and only the event loop that spawned a child reaps it: every check
// left a zombie tsc (microsoft/TypeScript#66020). The child is private; where it is not found this closes as
// before.
const reply = function (msg) {
  const open = api;
  api = null;
  const child = open && open.client && open.client.channel && open.client.channel.child;
  const reaped = child && typeof child.ref === 'function' && child.exitCode === null && child.signalCode === null
    ? new Promise(function (resolve) { child.ref(); child.once('exit', resolve); })
    : Promise.resolve();
  if (open) open.close();
  reaped.then(function () { parentPort.postMessage(msg); });
};
try {
  const paths = workerData.typescriptPaths;
  const ts = Object.assign({}, require(paths.ast), require(paths.fs), require(paths.sync));
  let targets, virtual = null, lineOffset = 0, baseDir, program, checker, gateFiles = [], minStart = 0;

  if (workerData.mode === 'project') {
    baseDir = workerData.buildDir;
    api = new ts.API({ cwd: baseDir });
    const configPath = path.join(baseDir, 'tsconfig.json').replace(/\\\\/g, '/');
    const project = api.createSnapshot({ openProjects: [configPath] }).getConfiguredProject(configPath);
    if (!project) throw new Error('could not parse ' + configPath);
    program = project.program;
    checker = project.checker;
    targets = ts.sortAndDeduplicateDiagnostics([]
      .concat(program.getConfigFileParsingDiagnostics())
      .concat(program.getProgramDiagnostics())
      .concat(program.getSyntacticDiagnostics())
      .concat(program.getGlobalDiagnostics())
      .concat(program.getSemanticDiagnostics()));
    gateFiles = program.getSourceFileNames().filter(function (f) {
      return f.indexOf('node_modules') === -1 && !path.relative(baseDir, f).startsWith('..');
    }).map(function (f) { return program.getSourceFile(f); })
      .filter(function (f) { return f && !f.isDeclarationFile; });
  } else {
    baseDir = workerData.root;
    virtual = workerData.virtualPath;
    lineOffset = workerData.prefixLines;
    minStart = workerData.prefixLen;
    const source = workerData.source;
    api = new ts.API({ cwd: baseDir });
    const options = {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true, exactOptionalPropertyTypes: true, noEmit: true, skipLibCheck: true,
    };
    // Module types come in through 'paths', one entry per PERMITTED specifier, never through
    // types:['node'] — which is all-or-nothing (it makes every builtin resolve, so a module the install
    // forbids typechecks clean and is refused only at run time) and pulls 168 files where this pulls 65.
    // The plugin-api entry is needed in BOTH modes, and in snippet mode it is not about a body's imports
    // at all: the generated declarations refer to their own types inline as
    // import('@matatbread/matbot-plugin-api').ToolProxy, so without it every one of them collapses to any
    // and bad snippets pass silently. That a BODY must not import the package is a separate fact,
    // enforced structurally below — it cannot be expressed by withholding the resolution.
    options.paths = {
      ...(workerData.apiIndexPath ? { '@matatbread/matbot-plugin-api': [workerData.apiIndexPath] } : {}),
      ...(workerData.importPaths ?? {}),
    };
    // The snippet is a layer over the real filesystem, which everything it imports is read from.
    const project = api.createSnapshot({
      fileSystem: ts.createFileSystemLayer([[virtual, source]]),
      createPrograms: [{ rootFiles: [virtual].concat(workerData.globalTypes ?? []), compilerOptions: options }],
    }).getProjects()[0];
    if (!project) throw new Error('no program for ' + virtual);
    program = project.program;
    checker = project.checker;
    const sf = program.getSourceFile(virtual);
    targets = sf
      ? [].concat(program.getSyntacticDiagnostics(virtual)).concat(program.getSemanticDiagnostics(virtual))
          .filter(function (d) { return d.pos >= minStart; })
      : [];
    if (sf) gateFiles = [sf];
  }
  // A diagnostic names its file; the tree, for a frame or the text at a position, is fetched once on asking.
  const fileCache = new Map();
  const fileOf = function (name) {
    if (!fileCache.has(name)) fileCache.set(name, program.getSourceFile(name));
    return fileCache.get(name);
  };

  // ── cast gate: structural rules over the generated source, reported as synthetic diagnostics ──
  // tsc accepts type assertions unconditionally, so a generated tool can re-assert a shape onto a
  // value the proxy already typed precisely — a hallucinated field then compiles and fails silently
  // at runtime. Three rules: 'as any' (always); 'as unknown as T' (laundering); a checker-verified
  // widening of an already-typed value to a loosening target (Record<...>, object, unknown, or an
  // index-signature-only literal) — the first step of the widen-then-reassert pattern. Assertions on
  // genuinely-unknown sources (the executor's input, await resp.json(), catch variables) pass, as do
  // narrowing assertions and 'as const'.
  const synth = [];
  const isLoosening = function (t) {
    if (!t) return false;
    if (t.kind === ts.SyntaxKind.UnknownKeyword || t.kind === ts.SyntaxKind.ObjectKeyword) return true;
    if (ts.isTypeReferenceNode(t) && t.typeName.getText() === 'Record') return true;
    if (ts.isTypeLiteralNode(t) && t.members.length > 0 && t.members.every(function (m) { return ts.isIndexSignatureDeclaration(m); })) return true;
    return false;
  };
  const mk = function (sf, node, code, msg) {
    return { fileName: sf.fileName, pos: node.getStart(sf), end: node.getEnd(), code: code,
             category: ts.DiagnosticCategory.Error, text: msg, __syn: true };
  };
  // ── contract gate: a generated tool declares its OWN ToolContracts arm and nobody else's ──
  // The dts is an INPUT to code generation, derived from the live registry. A generated file that adds an
  // arm for another tool is not describing anything — it is asserting a shape tsc then has no way to
  // contradict, so a wrong guess compiles and fails at runtime. Measured, when the derived dts was
  // unavailable and the model wanted \`whoami\`: it declared \`ToolContract<{ id: string; type: string }, {}>\`
  // for it, which compiled clean and only resembled the real \`Principal\`. The cast gate cannot see this —
  // nothing is cast. Only enforced when the caller says which names are the compilation's own; absent that
  // list the rule cannot tell an invention from a legitimate self-declaration, so it does not run.
  const own = Array.isArray(workerData.ownContracts) ? workerData.ownContracts : null;
  const contractVisit = function (node, sf) {
    if (own && ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)
        && node.name.text === '@matatbread/matbot-plugin-api' && node.body && node.getStart(sf) >= minStart) {
      node.body.forEachChild(function (decl) {
        if (!ts.isInterfaceDeclaration(decl) || decl.name.text !== 'ToolContracts') return;
        for (const member of decl.members) {
          const name = member.name && member.name.getText ? member.name.getText(sf) : '';
          if (name === '' || own.indexOf(name) !== -1) continue;
          synth.push(mk(sf, member, 90004,
            "the contract for '" + name + "' is not yours to declare — tool contracts come from the ambient " +
            "tool dts, which is derived from the live registry. Declaring one here asserts a shape nothing " +
            "can check, so a wrong guess compiles and fails at runtime. Delete this member: call the tool as " +
            "'await tool." + name + "(...)' and use the value it returns, whose type is already precise. If '" +
            name + "' is absent from the ambient dts then no such tool is loaded and it cannot be called at all."));
        }
      });
    }
    node.forEachChild(function (c) { contractVisit(c, sf); });
  };

  // ── env gate: a global that TypeScript resolves but the runner does not define ──
  // A tool_function body is compiled as a bare async function expression, not a module and not a CJS
  // wrapper, so 'require', 'module', 'exports', '__dirname' and '__filename' are all undefined at
  // runtime and 'import.meta' will not even compile. Loading node's types to check await import('node:…')
  // declares every one of them as a global, which makes the commonest wrong guess — require('node:fs') —
  // typecheck clean and fail at the first call: correct against the types it was shown, so the repair loop
  // cannot repair it. Rejected structurally for the same reason a cast is, with the working form named.
  // Only in snippet mode: a compiled plugin IS a module and legitimately has 'import.meta'.
  //
  // WHICH names are withheld comes from the runner's withheldGlobals, because it is the only thing that
  // knows and a copy here could not be kept in step: a name shadowed but not rejected typechecks and
  // fails at the first call, which is the one failure this gate exists to prevent. 'eval' is the worst
  // to miss, being a lib.es global that typechecks in every configuration.
  //
  // The ADVICE stays here, because it is about repairing a snippet and that is this file's job, not the
  // runner's. A withheld name with no entry below still fires, with a generic line — the list is the
  // runner's to grow, and a new one must not pass silently for want of prose.
  const ADVICE: Record<string, string> = {
    require:    "'require' is not defined in a function body — it is compiled as a bare async function, not a module. Use a dynamic import instead: 'const fs = await import('node:fs/promises')'.",
    module:     "'module' is not defined in a function body — it is compiled as a bare async function, not a CommonJS module. Return a value instead of assigning to an export.",
    exports:    "'exports' is not defined in a function body — it is compiled as a bare async function, not a CommonJS module. Return a value instead of assigning to an export.",
    __dirname:  "'__dirname' is not defined in a function body, and neither is 'process' — a body computes and calls tools, it does not navigate the filesystem by hand. 'context.workdir' is the directory a call was given, when it was given one.",
    __filename: "'__filename' is not defined in a function body. There is no file — the body is compiled from source held in the session.",
    process:    "'process' is not defined in a function body — the runner withholds it, so there is no 'process.env', 'process.cwd()' or 'process.getBuiltinModule()'. A module comes from a gated 'await import('node:…')', and 'context.workdir' is the directory a call was given.",
    globalThis: "'globalThis' is not defined in a function body — the runner withholds it, so a host global cannot be reached by name. Everything a body is given is already in scope: 'tool', 'toolInContext' and 'context'.",
    global:     "'global' is not defined in a function body — the runner withholds it, and it is node's older alias for 'globalThis', which is withheld too. Everything a body is given is already in scope: 'tool', 'toolInContext' and 'context'.",
    eval:       "'eval' is not defined in a function body — the runner withholds it. There is nothing to evaluate at run time: write the code, or call another tool with 'await tool.<name>(…)'.",
  };
  // A withheld global named in a TYPE is harmless: types are erased before the body is compiled, so
  // 'args: Buffer' never reaches the runner. Only the VALUE is rejected. Needed because the second half of
  // the list above — unlike 'require' and friends — are types as well as values.
  const inTypePosition = function (node) {
    for (let a = node.parent; a; a = a.parent) {
      if (ts.isTypeNode(a)) return true;
      if (ts.isBlock(a) || ts.isSourceFile(a)) return false;
    }
    return false;
  };
  const envGate = workerData.mode === 'snippet';
  // Where the rule fired, so tsc's own 'Cannot find name' for the same identifier can be dropped: without
  // node's types loaded both report, and two findings for one fix read as a cascade when the second says
  // nothing the first did not — except which repair to make, which is the one this rule carries.
  const envStarts = new Set();
  // Declared by the author rather than inherited from node's globals: their own binding shadows it and
  // works, so the rule must not fire. Decided on where the symbol's declaration IS, not on the parent
  // node kind — that catches 'const require = …', a parameter and an import alias with one test.
  const authorDeclared = function (node) {
    const sym = checker.getSymbolAtLocation(node);
    const decls = sym && sym.declarations;
    if (!decls) return false;
    return decls.some(function (h) {
      const d = h.resolve();
      return !!d && d.getSourceFile().fileName === virtual && d.getStart() >= minStart;
    });
  };
  // The by-name rule, inlined: the worker is a CommonJS realm with no loader hooks, so it cannot import
  // 'importableByName' from plugin-api, which is where the rule lives and is documented.
  const byName = function (spec) {
    return spec !== '' && !/[^\\w@.~+!$&'()*,;=:/-]/.test(spec) && !/^[./]/.test(spec)
      && (spec.indexOf('node:') === 0 || !/^[a-z][a-z0-9+.-]*:/i.test(spec))
      && !spec.split('/').some(function (seg) { return seg === '.' || seg === '..'; });
  };
  const API_PKG = '@matatbread/matbot-plugin-api';
  const withheld = new Set<string>(workerData.withheldGlobals ?? []);
  // Where an import was reported on by a rule of ours, so tsc's own complaint about the same specifier is
  // dropped. Both fire whenever the module does not resolve, and tsc's is actively misleading here: it
  // offers "Do you need to install type definitions for node?" about a module the gate refuses,
  // which is not a thing the author can fix — or, for a specifier that lands on a declaration-only
  // package, a path inside matbot's own node_modules. Which of the three tsc emits depends on whether
  // @types/node happens to be reachable from the program root, so these rules are the deterministic ones.
  const importStarts = new Set();
  // Every literal import()'s specifier and where it sits, recorded whether or not anything is refused:
  // the rewrite below is about SPELLING, which no permission decides.
  const importSpecs = new Map();
  // The literal imports the gate may refuse — by name, and not the types-only package — asked about once
  // the program is checked (see runWorker).
  const importSites = [];
  const envVisit = function (node, sf) {
    if (envGate && node.getStart(sf) >= minStart) {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length > 0 && ts.isStringLiteralLikeNode(node.arguments[0])) {
        const spec = node.arguments[0].text;
        const at = node.arguments[0].getStart(sf);
        importSpecs.set(at, spec);
        // Resolvable for TYPES (the declarations above refer to it) and not at run time: the runner's
        // import resolves from the CLI's own module, where under pnpm this package is not present. So it
        // typechecked clean and died at the first call — exactly the hole this gate exists to close —
        // and nothing a body needs is in there anyway.
        if (spec === API_PKG || spec.indexOf(API_PKG + '/') === 0) {
          synth.push(mk(sf, node.arguments[0], 90006,
            "'" + spec + "' cannot be imported by a function body: it is in scope for TYPES only. Everything a body is given is already ambient — 'tool', 'toolInContext' and 'context' — so there is nothing to import from it."));
          importStarts.add(at);
        } else if (!byName(spec)) {
          // Whatever the runner: the gate refuses these without asking, so a body naming one is refused
          // at definition rather than at its first call.
          synth.push(mk(sf, node.arguments[0], 90006,
            "'" + spec + "' cannot be imported by a function body, which imports only node builtins ('node:fs') and packages already installed where matbot runs, by name — never a path or a URL. To use other code, install it as a package, or as a matbot plugin with the 'plugin' tool."));
          importStarts.add(at);
        } else {
          importSites.push({ sf: sf, node: node.arguments[0], spec: spec, at: at });
        }
      }
      if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
        synth.push(mk(sf, node, 90005,
          "'import.meta' is only available in a module, and a function body is not one — this is a syntax error when the body is compiled, so it cannot run at all. Remove it."));
      } else if (ts.isIdentifier(node) && withheld.has(node.text)
                 && !(node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
                 && !(node.parent && (ts.isPropertyAssignment(node.parent) || ts.isPropertySignatureDeclaration(node.parent)) && node.parent.name === node)
                 // The SOURCE half of a renamed destructuring is a property of the thing being unpacked,
                 // not the global: 'const { Buffer: B } = await import("node:buffer")' is the working
                 // form, and firing on it recommended almost exactly the code it was rejecting. The
                 // shorthand is already exempt by a different route — there the identifier IS the local
                 // declaration, so 'authorDeclared' answers for it.
                 && !(node.parent && ts.isBindingElement(node.parent) && node.parent.propertyName === node)
                 && !inTypePosition(node)
                 && !authorDeclared(node)) {
        synth.push(mk(sf, node, 90005, ADVICE[node.text]
          ?? ("'" + node.text + "' is not defined in a function body — the runner withholds it.")));
        envStarts.add(node.getStart(sf));
      }
    }
    node.forEachChild(function (c) { envVisit(c, sf); });
  };

  // ── escape gate: what reaches past the runner without naming anything it withholds ──
  // Shadowing works on NAMES, and these are not names: every function's '.constructor' is a compiler for
  // the global scope, where the real 'process' and every ungated builtin are; 'getBuiltinModule' loads a
  // builtin with no import to gate; and a shared object a body changes — a built-in, its prototype, or
  // something it was handed — is changed for the rest of matbot. The runner refuses the first two at run
  // time however they are reached, and cannot refuse the third, so this is where a plainly-spelled one is
  // stopped and the author told why. A computed spelling gets past it; that is deliberate tampering,
  // which no checker is the answer to. Only with a runner: without one nothing is refused, and saying so
  // would be untrue.
  const escapeGate = envGate && workerData.withheldGlobals !== undefined;
  const ESCAPE = {
    ctor:     "a function's 'constructor' compiles a string as code in matbot's own scope — outside the runner, around every withheld global and permission gate — so a function body may not reach it, and it is refused at run time too. Write the code directly, import a module with 'await import(…)' (the user is asked), or call a tool.",
    Function: "'Function' compiles a string as code in matbot's own scope — outside the runner, around every withheld global and permission gate — so a function body may not call it, and it is refused at run time too. Write the code directly. (As a TYPE annotation it is fine; this is about the value.)",
    builtin:  "'getBuiltinModule' loads a node builtin without the import gate, so a function body may not call it, and it is refused at run time too. Import the module with 'await import('node:…')', which asks the user.",
    proto:    "'__proto__' reaches a prototype shared with the rest of matbot, which a function body may neither reach nor change. For an object with a prototype of your own, use 'Object.create(proto)' or a class.",
    mutate:   function (what) {
      return "this changes '" + what + "', which this function body did not create. Built-ins, their prototypes and what a body is handed are shared with the rest of matbot, so changing them changes matbot. Work on a copy ('const mine = { ...x }') or a wrapper of your own instead.";
    },
  };
  const unwrap = function (e) {
    while (e && (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)
                 || ts.isTypeAssertion(e) || ts.isSatisfiesExpression(e))) e = e.expression;
    return e;
  };
  const memberName = function (e) {
    if (ts.isPropertyAccessExpression(e)) return e.name.text;
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLikeNode(e.argumentExpression)) return e.argumentExpression.text;
    return undefined;
  };
  const isGetPrototypeOf = function (e) {
    return ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === 'getPrototypeOf';
  };
  // Whether an object a body is about to change is one it did not create: reached through a prototype,
  // or rooted at a binding declared outside the snippet (a built-in, or 'tool' / 'context').
  const shared = function (target) {
    let e = unwrap(target);
    for (;;) {
      if (isGetPrototypeOf(e)) return true;
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
        const n = memberName(e);
        if (n === 'prototype' || n === '__proto__') return true;
        e = unwrap(e.expression);
        continue;
      }
      if (!ts.isIdentifier(e)) return false;
      const sym = checker.getSymbolAtLocation(e);
      return !!(sym && sym.declarations && sym.declarations.length > 0) && !authorDeclared(e);
    }
  };
  const isCallable = function (e) {
    const t = checker.getTypeAtLocation(e);
    return t.getCallSignatures().length > 0 || t.getConstructSignatures().length > 0;
  };
  const MUTATORS = { Object: ['defineProperty', 'defineProperties', 'setPrototypeOf', 'assign'],
                     Reflect: ['defineProperty', 'set', 'setPrototypeOf', 'deleteProperty'] };
  const isAssignment = function (k) {
    return k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
  };
  const escapeVisit = function (node, sf) {
    if (escapeGate && node.getStart(sf) >= minStart) {
      const name = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) ? memberName(node) : undefined;
      if (name === 'constructor') {
        const obj = unwrap(node.expression);
        if (isCallable(obj) || memberName(obj) === 'constructor') synth.push(mk(sf, node, 90007, ESCAPE.ctor));
      } else if (name === 'getBuiltinModule') {
        synth.push(mk(sf, node, 90007, ESCAPE.builtin));
      } else if (name === '__proto__') {
        synth.push(mk(sf, node, 90007, ESCAPE.proto));
      } else if (ts.isIdentifier(node) && node.text === 'Function'
                 && !(node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
                 && !(node.parent && (ts.isPropertyAssignment(node.parent) || ts.isPropertySignatureDeclaration(node.parent)) && node.parent.name === node)
                 && !(node.parent && ts.isBindingElement(node.parent) && node.parent.propertyName === node)
                 && !inTypePosition(node) && !authorDeclared(node)) {
        synth.push(mk(sf, node, 90007, ESCAPE.Function));
      }
      let changed;
      if (ts.isBinaryExpression(node) && isAssignment(node.operatorToken.kind)) changed = node.left;
      else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
               && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) changed = node.operand;
      else if (ts.isDeleteExpression(node)) changed = node.expression;
      else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
               && ts.isIdentifier(node.expression.expression) && node.arguments.length > 0) {
        const ns = MUTATORS[node.expression.expression.text];
        if (ns && ns.indexOf(node.expression.name.text) !== -1 && !authorDeclared(node.expression.expression)) changed = node.arguments[0];
      }
      if (changed !== undefined) {
        const c = unwrap(changed);
        // Only a member: assigning a name rebinds the body's own variable, which shadowing makes harmless.
        const member = ts.isPropertyAccessExpression(c) || ts.isElementAccessExpression(c);
        if ((member && shared(c.expression)) || (!member && ts.isCallExpression(node) && shared(c))) {
          synth.push(mk(sf, changed, 90007, ESCAPE.mutate(c.getText(sf))));
        }
      }
    }
    node.forEachChild(function (c) { escapeVisit(c, sf); });
  };

  const skip = new Set();
  const visit = function (node, sf) {
    const isAssertion = ts.isAsExpression(node) || ts.isTypeAssertion(node);
    if (isAssertion && !skip.has(node) && node.getStart(sf) >= minStart) {
      const target = node.type;
      const inner = node.expression;
      if (target.kind === ts.SyntaxKind.AnyKeyword) {
        synth.push(mk(sf, node, 90001,
          "'as any' is forbidden in generated tools — it disables the type checking that guards this code. Use the value's declared type directly, or narrow with a runtime guard ('field' in x, Array.isArray(x), typeof x === '...')."));
      } else if ((ts.isAsExpression(inner) || ts.isTypeAssertion(inner))
                 && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
        skip.add(inner);   // one finding per construct — the inner 'as unknown' is part of this one
        synth.push(mk(sf, node, 90002,
          "double assertion ('as unknown as T') launders a type the checker already knows — remove both assertions and narrow with a runtime guard instead."));
      } else if (isLoosening(target)) {
        const f = checker.getTypeAtLocation(inner).flags;
        if (!(f & ts.TypeFlags.Any) && !(f & ts.TypeFlags.Unknown)) {
          synth.push(mk(sf, node, 90003,
            "this expression is already precisely typed — widening it to '" + target.getText(sf) + "' discards the checked structure, so every later read of it is unverifiable. Use the typed value directly, or narrow with a runtime guard."));
        }
      }
    }
    node.forEachChild(function (c) { visit(c, sf); });
  };
  for (const gf of gateFiles) { visit(gf, gf); contractVisit(gf, gf); envVisit(gf, gf); escapeVisit(gf, gf); }

  const finish = function (refused) {
  try {
  // Before the rewrites below, which defer to a position a gate has already spoken at.
  for (const site of importSites) {
    if (!refused.has(site.spec)) continue;
    synth.push(mk(site.sf, site.node, 90006,
      "'" + site.spec + "' is refused to this function by the permission policy in force — a standing answer, so the import would be refused at the call too. Use another module, or none; this is not something to work around."));
    importStarts.add(site.at);
  }

  // A bare 'node' is not the builtins namespace — it resolves to @types/node's index.d.ts, which is
  // references and ambient blocks with no export, so tsc reports "File '<matbot's own node_modules>/
  // @types/node/index.d.ts' is not a module": a path the body never named and its author cannot act on.
  // Rewritten only where tsc ALREADY failed on it, so a package genuinely called 'node' is untouched,
  // and only where no gate has spoken at that position, so one mistake stays one finding.
  for (const d of targets) {
    if (d.code !== 2306 && d.code !== 2307) continue;
    if (importSpecs.get(d.pos) !== 'node' || importStarts.has(d.pos)) continue;
    synth.push({ fileName: d.fileName, pos: d.pos, end: d.end, code: 90006,
                 category: ts.DiagnosticCategory.Error, __syn: true,
                 text: "there is no module called 'node'. Node's builtins carry the 'node:' prefix — import 'node:fs/promises' or 'node:os', naming the one you need." });
    importStarts.add(d.pos);
  }

  // ── TS2591's repair is never actionable in a snippet ──
  // "Cannot find name 'process'. Do you need to install type definitions for node? Try 'npm i --save-dev
  // @types/node'" is tsc telling a function body to run a package manager: there is no package.json to
  // install into, and what a body is typed against is fixed by the runner, not by what happens to be
  // installed. It fires for any global node declares that this configuration did not type — most often
  // 'process', which ENV-GATE does not reach when NO runner is loaded, because then nothing is withheld.
  // The finding is right and only the advice is wrong, so the message is replaced and the position
  // suppressed exactly as a withheld name's is. No list of names here, deliberately: the trigger is
  // tsc's own code, so this cannot drift out of step with what the runner withholds.
  if (envGate) {
    for (const d of targets) {
      if (d.code !== 2591 || d.fileName === undefined) continue;
      if (envStarts.has(d.pos) || importStarts.has(d.pos)) continue;
      // tsc raises the same code for an import() of a builtin it has no declarations for, at the
      // specifier — which is a module, not a global, and is repaired differently.
      const spec = importSpecs.get(d.pos);
      if (spec !== undefined) {
        synth.push({ fileName: d.fileName, pos: d.pos, end: d.end, code: 90006,
                     category: ts.DiagnosticCategory.Error, __syn: true,
                     text: "'" + spec + "' has no type declarations here, so nothing it returns can be checked. Use a builtin that has them, or define this function with noTypeCheck." });
        importStarts.add(d.pos);
        continue;
      }
      const name = fileOf(d.fileName).text.slice(d.pos, d.end);
      synth.push({ fileName: d.fileName, pos: d.pos, end: d.end, code: 90005,
                   category: ts.DiagnosticCategory.Error, __syn: true,
                   text: "'" + name + "' is not declared for a function body: the declarations above are the whole of the environment a body is typed against, and there are no type definitions to install from here. A node builtin comes from an 'await import' of a 'node:…' specifier; everything else a body is given is already in scope — 'tool', 'toolInContext' and 'context'." });
      envStarts.add(d.pos);
    }
  }

  const errors = targets.filter(function (d) {
    if (d.category !== ts.DiagnosticCategory.Error) return false;
    if ((d.code === 2306 || d.code === 2307 || d.code === 2591) && importStarts.has(d.pos)) return false;
    return !((d.code === 2304 || d.code === 2591) && envStarts.has(d.pos));
  }).concat(synth);
  errors.sort(function (a, b) {
    const fa = a.fileName ?? '', fb = b.fileName ?? '';
    return fa < fb ? -1 : fa > fb ? 1 : a.pos - b.pos;
  });
  const rec = function (d) {
    const out = { code: d.code, message: ts.flattenDiagnosticMessage(d, '\\n    ') };
    if (d.__syn) out.syn = true;
    const file = d.fileName !== undefined ? fileOf(d.fileName) : undefined;
    if (file) {
      const pos = file.getLineAndCharacterOfPosition(d.pos);
      if (file.fileName !== virtual) out.file = path.relative(baseDir, file.fileName);
      out.line = pos.line + 1 - lineOffset;
      out.col = pos.character + 1;
      const lines = file.text.split(/\\r?\\n/);
      const from = Math.max(lineOffset, pos.line - 2);
      const to = Math.min(lines.length - 1, pos.line + 1);
      const frame = [];
      for (let i = from; i <= to; i++) {
        frame.push((i === pos.line ? '>' : ' ') + ' ' + String(i + 1 - lineOffset).padStart(4) + ' | ' + lines[i]);
        if (i === pos.line) frame.push('  ' + ' '.repeat(4) + ' | ' + ' '.repeat(pos.character) + '^');
      }
      out.frame = frame.join('\\n');
      out.sourceLine = lines[pos.line] || '';
    }
    if (d.relatedInformation && d.relatedInformation.length) {
      out.related = d.relatedInformation.map(function (r) {
        let loc = '';
        const rf = r.fileName !== undefined ? fileOf(r.fileName) : undefined;
        if (rf) {
          const p = rf.getLineAndCharacterOfPosition(r.pos);
          const name = rf.fileName === virtual ? 'ambient tool types' : path.basename(rf.fileName);
          loc = name + '(' + (p.line + 1) + ',' + (p.character + 1) + '): ';
        }
        return loc + ts.flattenDiagnosticMessage(r, ' ');
      });
    }
    return out;
  };
  const parametersModule = function () {
    const m = { exports: {} };
    new Function('module', 'exports', 'require', workerData.parametersSource)(m, m.exports, require);
    return m.exports;
  };
  // Read from the program just checked, so a schema describes exactly the types that were graded.
  const parameters = workerData.parametersOf && virtual !== null
    ? parametersModule().parametersOf(ts, checker, program.getSourceFile(virtual), workerData.parametersOf)
    : undefined;
  const records = errors.map(rec);
  reply({ ok: errors.length === 0, diagnostics: records, ...(parameters ? { parameters } : {}) });
  } catch (e) {
    reply({ error: String((e && e.message) || e) });
  }
  };

  const asked = workerData.askImports ? [...new Set(importSites.map(function (s) { return s.spec; }))] : [];
  if (asked.length === 0) finish(new Set());
  else {
    parentPort.once('message', function (m) { finish(new Set(m.refused)); });
    parentPort.postMessage({ ask: asked });
  }
} catch (e) {
  reply({ error: String((e && e.message) || e) });
}
`;
