import { loadTypeScript, type TS, type Sync, type Ast } from './ts.js';
import type { Runtime } from '@matatbread/matbot-plugin-api';
import { contractArms, runtimesOf } from '@matatbread/matbot-plugin-api';
import { compileToolValidator, generateValidator, type ToolValidator, type ValidatorSource } from './validator.js';
import { anchorPackage } from './anchor.js';

// Derive a self-contained `declare module … { interface ToolContracts {…} interface MatbotServices {…} }`
// from the live type graph, so a compiled (or hand-rolled) plugin's compilation sees correct types for
// the tools it can call (`toolResult`) AND the registry services on its `MatbotMachine` (`services.X`) —
// the practical goal being that the codegen/typecheck loop gets the earliest possible warning that
// generated code is unsound. The runtime registry can't supply this (result/service types are erased);
// only a TS compilation reading each plugin's `declare module` augmentation can.
//
// Each member's type closure is walked. A referenced named type is classified and:
//   - plugin-api export  → referenced by name + imported from plugin-api (the generated plugin has it).
//   - TS-lib global      → referenced by name (global, nothing to do).
//   - scanned-package interface/type-alias → its declaration is EMITTED into the DTS (recursing its own
//                          refs), so the DTS stays self-contained.
//   - scanned-package class/enum/function, or any external (a `node_modules` package no root is in) or
//                          unresolved type → can't be made
//                          self-contained, so that *leaf* is replaced in place with `unknown` and a
//                          comment naming it (LEAF substitution — `(req: unknown /* IncomingMessage */) =>
//                          …` keeps the rest of the type useful). `unknown` is sound here: permissive in
//                          a parameter, narrow-forcing in a result. The whole member only collapses to
//                          `unknown` when the offender sits where `unknown` can't go (e.g. an `extends`
//                          base). The naming comment is emitted once per distinct offender.
//
// For `MatbotServices` only the plugin-contributed members are emitted; the base members (`Vault`,
// `StorageBackend?`, `KnowledgeIndex`) are already visible through plugin-api.
//
// Caveat: the Program over the scanned roots is built by TypeScript's native compiler, which this talks to
// synchronously — the event loop waits for it — paid by whichever caller first needs the index (a tool call's validator,
// a turn's wire contracts), and again after any tool registry change. The index shares one build among
// callers that meet; `@matatbread/matbot-caching-tool-types` carries a build over from one process to the next.

/**
 * A registry key declared more than once, with DIFFERENT types, across the scanned files. Declaration
 * merging requires the declarations to be identical (TS2717 otherwise) — but this scan reads the
 * checker and never the Program's diagnostics, so the error is invisible here: one declaration wins on
 * Program file order and the emitted contract asserts its shape for the tool.
 *
 * That is worse than the untyped fallback. An unregistered tool resolves to `unknown` and forces a
 * generator to narrow; a wrong-but-concrete shape typechecks, so the check loop rejects the correct
 * field and accepts one that reads `undefined` at runtime. Reported, never resolved — picking a winner
 * here would just relocate the arbitrariness.
 */
export interface ContractConflict {
  registry: 'ToolContracts' | 'MatbotServices';
  key:      string;
  /** `file:line` of the declaration that won the merge — the shape actually emitted. */
  winner:   string;
  /** `file:line` of each declaration that lost, in declaration order. */
  losers:   string[];
}

export interface MatbotToolsDts {
  dts:      string;
  tools:    { emitted: string[]; unknown: string[] };
  services: { emitted: string[]; unknown: string[] };
  conflicts: ContractConflict[];
  // Per source-scanned tool (live ones only, as with the dts): its wire contract — the flattened
  // `params`/`result` union text, extracted from the `ToolContracts` arms. The single authored contract
  // (the arms) is thus also the source of the wire description, so a source tool's `ToolContracts`
  // augmentation is its single contract.
  contracts: Record<string, { params: string; result: string }>;
  // Per source-scanned tool: a callable pure-JS validator for its params, emitted from the checker's
  // RESOLVED type in this same pass — so conditionals/generics/`Omit` are already evaluated and no
  // second `ts.Program` is ever built. A contract that cannot be honestly validated yields
  // `{ refused }` rather than a permissive validator — and those refusals are the census of what the
  // typed path does not cover.
  validators: Record<string, ToolValidator>;
  // The names of every plugin-api type export. A source-less tool's `toolContract` string may name one
  // (e.g. `StoreQuery`); the consumer (ToolTypeIndex) uses this to import the ones it references so those
  // references resolve rather than dangle.
  apiExports: string[];
}

/**
 * A build as plain data: {@link MatbotToolsDts} with each validator as its SOURCE, plus every file the
 * build read. Serialisable by construction, so a build can be kept beyond the process that made it; what
 * it depends on is exactly its arguments, tool-types itself, and the content of `files`.
 */
/** A tool's `toolContract` string, with the declarations of its own it names (`toolContractTypes`). */
export interface SyntheticContract { contract: string; types?: string }

export interface ToolTypesData extends Omit<MatbotToolsDts, 'validators'> {
  validators: Record<string, ValidatorSource>;
  /** `dts` in pieces, one per tool, so {@link filterToolTypesData} can narrow it without a rebuild. */
  dtsParts: DtsParts;
  /** Every source file either Program read (lib files, plugin-api, each root and what it imports). */
  files: string[];
}

export interface DtsParts {
  /** Everything before the `ToolContracts` block: imports, bundled declarations, the module opener. */
  head:  string;
  /** Each tool's `ToolContracts` member line, by tool name, in emit order. */
  tools: Record<string, string>;
  /** Everything after it: `MatbotServices`, re-emitted augmentations, the closing brace. */
  tail:  string;
}

type Classification =
  | { tag: 'ignore' }
  | { tag: 'lib' }
  | { tag: 'api' }
  | { tag: 'bundle'; sym: Sync.Symbol }
  | { tag: 'bail';   label: string };

export interface ToolTypeRoots {
  /** The plugin-api entry every build is anchored on; always `roots[0]`. */
  pluginApiIndex: string;
  /** The Program's root files, in the order the Program is given them — which is the order declaration
   *  merging sees, so it decides a `conflicts` winner and is part of what a build depends on. */
  roots: string[];
}

/** What a build of `pluginEntryUrls` would scan, without building it. Null when there is nothing to scan
 *  beyond plugin-api, or plugin-api itself cannot be found. */
export async function collectToolTypeRoots(
  projectRoot: string, pluginEntryUrls?: readonly string[], runtime: Runtime = 'node',
): Promise<ToolTypeRoots | null> {
  const { readFileSync, readdirSync, statSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');

  // Anchor plugin-api: the monorepo source if present, then the project's own install, and finally THIS
  // module's own resolution — which always works, because tool-types peer-depends on plugin-api, so
  // whatever copy the host loaded is reachable from here.
  //
  // The last step is not belt-and-braces. Without it, a deployment where matbot is not resolvable from the
  // config dir (installed globally, or a config dir outside the project) returned null, and the *silence*
  // was the damage: ToolTypeIndex has no dts, skills_compiler falls back to a three-arm hardcoded stub, and
  // the model then generates against a view of the registry that omits most live tools. Measured: asked to
  // call `whoami`, it declared a `ToolContracts` arm for it *itself* — inventing `{ id: string; type: string }`
  // — which compiled clean and only happened to resemble the real `Principal`. A wrong guess compiles too,
  // and the cast gate cannot see it: nothing was cast, a contract was asserted. Same failure the scaffold's
  // dangling plugin-api link used to cause, and the same fix.
  const pluginApiIndex = anchorPackage(projectRoot, 'plugin-api', '@matatbread/matbot-plugin-api');
  if (!pluginApiIndex) return null;

  // Core is a root too, for the tools `assembleMachine` registers itself (`about_matbot`, `single_turn`,
  // `gate_action`). Nothing else reliably reaches them: no plugin owns them, so no `resolvedUrl` does, and
  // the `plugins/` glob below finds core only through some plugin's import of it — which made those three
  // typed or not by whichever plugins an installation happened to load.
  const coreIndex = anchorPackage(projectRoot, 'core', '@matatbread/matbot-core');
  const roots = new Set<string>([pluginApiIndex, ...(coreIndex !== undefined ? [coreIndex] : [])]);

  // A loaded plugin's `resolvedUrl` → an on-disk type-bearing source file. `.ts`/`.d.ts` used directly;
  // an npm `.js` entry maps to its sibling `.d.ts`; anything else (blob:, bare specifier, missing) skipped.
  const toSource = (u: string): string | undefined => {
    let p: string;
    try { p = u.startsWith('file:') ? fileURLToPath(u) : u; } catch { return undefined; }
    if (/\.d\.ts$|(?<!\.d)\.ts$/.test(p)) return existsSync(p) ? p : undefined;
    if (p.endsWith('.js')) { const d = p.replace(/\.js$/, '.d.ts'); return existsSync(d) ? d : undefined; }
    return undefined;
  };
  for (const u of pluginEntryUrls ?? []) { const p = toSource(u); if (p) roots.add(p); }

  // UNION with a glob of the monorepo `plugins/` tree (not a fallback): the resolvedUrl roots above cover
  // every *loaded* plugin (builtin, compiled, installed), but a static caller has no loaded set at all —
  // the web bundle's build describes every plugin it bakes, none of which is loaded where it runs. The
  // glob is how that caller sees them. In a real deployment there is no `plugins/` tree, so this no-ops
  // and the scan is purely resolvedUrl-driven. Dedup is by path (a Set of roots).
  //
  // So the roots deliberately over-reach: wherever that tree exists — this repo, or an embedder that vendors
  // it — plugins for OTHER runtimes and plugins nobody loaded are scanned too. Two consequences, and they
  // need different answers. A key declared by an unloaded plugin is filtered out by `liveToolNames` at emit
  // (a scanned root may contribute a contract, never the FACT of a tool). A key declared by both — `bash` by
  // `plugins/bash` and `plugins/docker-bash` — still merges by Program file order, so the unloaded one can
  // win and describe the loaded one; that is what `conflicts` makes audible, and it cannot be filtered away
  // because the name IS live.
  //
  // Plugins for another runtime are the exception: those are skipped, by the loader's own pre-import rule
  // (a package whose keywords declare runtimes, and not `runtime`). `liveToolNames` cannot
  // stand in for that, because a static caller has no live set — a typed client generated at build time —
  // and an augmentation of a shared shape (google-drive's `managedBy` on `LoadedPluginSummary`) is
  // no tool name to filter. `runtime` is the runtime being DESCRIBED, not the one this runs on: the web
  // bundle's build runs here to describe a browser. The resolvedUrl roots need no such rule; the loader
  // has already gated them.
  // Generated `matbot-tools.d.ts` files are skipped (don't feed prior output back in).
  if (existsSync(join(projectRoot, 'plugins'))) {
    // Dot-directories wholesale rather than by name: this used to list `compiled-plugins` explicitly,
    // which was both a second spelling of a constant skills_compiler owns (now settings-relocatable, so
    // unknowable here) and unreachable — the walk roots at `plugins/`, and that build dir is its sibling.
    // A source tree keeps no augmentations under a dot-directory; `.git`, `.plugins` and a build root
    // sited there are all covered by one rule that cannot go stale.
    const SKIP = new Set(['node_modules', 'dist']);
    // A directory with no package.json inherits its parent's answer, so each file is judged by its
    // nearest package. Nothing is pruned: a package nested inside an excluded one answers for itself.
    const admits = (dir: string, inherited: boolean): boolean => {
      let declared: readonly Runtime[] | undefined;
      try { declared = runtimesOf(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))); } catch { return inherited; }
      return declared === undefined || declared.includes(runtime);
    };
    const walk = (dir: string, inherited: boolean): void => {
      let entries: string[];
      try { entries = readdirSync(dir); } catch { return; }
      const admitted = admits(dir, inherited);
      for (const name of entries) {
        if (SKIP.has(name) || name.startsWith('.')) continue;
        const p = join(dir, name);
        let isDir: boolean;
        try { isDir = statSync(p).isDirectory(); } catch { continue; }
        if (isDir) { walk(p, admitted); continue; }
        if (!admitted || !name.endsWith('.ts') || name.endsWith('matbot-tools.d.ts')) continue;
        const src = readFileSync(p, 'utf8');
        // Any augmentation of plugin-api, not just one naming `ToolContracts`/`MatbotServices`. Those two
        // are the interfaces EMITTED, but they are not the only ones that change what they mean: a tool
        // result is now a named interface (`LoadedPluginSummary`), so a file adding a field to one — the
        // google-drive `plugin` override does exactly that — alters `ToolContracts['plugin']` without
        // ever mentioning `ToolContracts`. Filtering on the emitted names left such a file unrooted and
        // its field invisible to the very generators the augmentation exists to inform.
        if (/declare\s+module\s+['"]@matatbread\/matbot-plugin-api['"]/.test(src)) roots.add(p);
      }
    };
    walk(join(projectRoot, 'plugins'), true);
  }
  if (roots.size === 1) return null;                          // nothing to scan beyond plugin-api itself
  return { pluginApiIndex, roots: [...roots] };
}

// `pluginEntryUrls` are the resolved import URLs of the LIVE loaded plugins (each plugin's `resolvedUrl`,
// via the `plugin` tool's `list`). Each entry is used as a Program root: it pulls in that plugin's own
// augmenting files transitively, so coverage follows the actual loaded set (npm / `.plugins/` / local),
// not just the monorepo tree. When none resolve to on-disk source, falls back to globbing the monorepo
// `plugins/` tree. Returns null when neither yields anything (the caller then uses its static DTS).
//
// `liveToolNames` is the live tool registry (`machine.tools.list()`), and it is what makes the emitted
// `ToolContracts` a description of what a generator can actually CALL rather than of what happens to be on
// disk: the roots are a superset of the loaded set by construction (see the glob below), so a name absent
// from the registry is declared, typed, and uncallable — `tool.telegram_send(…)` typechecks clean and
// throws "not registered" at runtime, which is the one failure the check gate exists to prevent. Omit it
// only when the caller genuinely wants the whole scanned tree (the clash census test); the registry is not
// optional information for anything that shows the dts to a model.
// `syntheticContracts` maps a tool name to its `toolContract` STRING — the form a tool built at runtime
// must use, having no source to carry a `ToolContracts` augmentation (`function-tools`' generated
// functions, `tool-store`'s per-namespace tools). They are rendered into one virtual augmentation file
// added to THIS Program, so declaration merging puts them in the same `ToolContracts` as every scanned
// arm and the validator generator below reaches them with no second code path and no second Program.
//
// They are then held OUT of the emitted dts and out of `contracts`: the caller splices those verbatim
// from the same strings (`registryBlock`, `splitContract`), which is what the model already sees, and
// re-deriving that text from the resolved type would change it — expanding an alias the author wrote
// deliberately — for no gain. So this argument buys exactly one thing: the validators.
export async function buildToolTypesData(
  projectRoot: string, pluginEntryUrls?: readonly string[], liveToolNames?: readonly string[],
  syntheticContracts?: Readonly<Record<string, SyntheticContract>>, runtime: Runtime = 'node',
): Promise<ToolTypesData | null> {
  const found = await collectToolTypeRoots(projectRoot, pluginEntryUrls, runtime);
  if (!found) return null;
  const ts = await loadTypeScript();
  // One compiler process per build, closed with it: a build is rare (a registry change, a cold start), and
  // a process left running between them would hold every Program it ever made.
  const api = new ts.API({ cwd: projectRoot });
  try {
    return await buildFrom(ts, api, projectRoot, found, liveToolNames, syntheticContracts);
  } finally {
    api.close();
  }
}

async function buildFrom(
  ts: TS, api: Sync.API, projectRoot: string, { pluginApiIndex, roots }: ToolTypeRoots,
  liveToolNames: readonly string[] | undefined, syntheticContracts: Readonly<Record<string, SyntheticContract>> | undefined,
): Promise<ToolTypesData | null> {
  const { join } = await import('node:path');

  // Which package a file is, by the packages this build scanned, never by the shape of its path. Installed
  // from npm, plugin-api is `node_modules/@matatbread/matbot-plugin-api` and EVERY plugin is under
  // `node_modules`, so a `/plugin-api/` fragment found no plugin-api and `/node_modules/` called every
  // plugin external: no source contracts, no bundled types, no wire expansion — while the monorepo, where
  // both fragments happen to hold, was fine (#121). A file is plugin-api's if it is in the package the scan
  // anchored on, and ours if it is in the package of any root; a `node_modules` inside one of those is
  // still someone else's. Both spellings of each directory are kept, as TypeScript names a file by its
  // real path while a root keeps the path it was given.
  const { existsSync, realpathSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  const slashed = (p: string): string => p.replace(/\\/g, '/');
  const packageDirOf = (file: string): string => {
    for (let d = dirname(file); ; d = dirname(d)) {
      if (existsSync(join(d, 'package.json'))) return d;
      if (dirname(d) === d) return dirname(file);
    }
  };
  const prefixesOf = (dir: string): string[] => {
    const given = `${slashed(dir)}/`;
    let real = given;
    try { real = `${slashed(realpathSync(dir))}/`; } catch { /* the given spelling alone */ }
    return real === given ? [given] : [given, real];
  };
  const inPackages = (prefixes: readonly string[]) => (file: string): boolean =>
    prefixes.some(p => file.startsWith(p) && !/(^|\/)node_modules\//.test(file.slice(p.length)));
  const isPluginApiFile = inPackages(prefixesOf(packageDirOf(pluginApiIndex)));
  const isScannedFile   = inPackages([...new Set(roots.flatMap(r => prefixesOf(packageDirOf(r))))]);
  const isExternalFile  = (file: string): boolean => file.includes('/node_modules/') && !isScannedFile(file);

  const options: Sync.RawCompilerOptions = {
    target:                   ts.ScriptTarget.ES2022,
    module:                   ts.ModuleKind.NodeNext,
    moduleResolution:         ts.ModuleResolutionKind.NodeNext,
    strict:                   true,
    exactOptionalPropertyTypes: true,
    noEmit:                   true,
    skipLibCheck:             true,
  };
  const project = api.createSnapshot({ createPrograms: [{ rootFiles: roots, compilerOptions: options }] }).getProjects()[0];
  if (!project) return null;
  const { program, checker } = project;
  const fileNames = program.getSourceFileNames();
  const files = new Set<string>(fileNames);
  // A file's tree is fetched from the compiler on asking, so a walk asks only for the files it needs.
  const sourceFiles = (keep: (fileName: string) => boolean): Ast.SourceFile[] =>
    fileNames.filter(keep).flatMap(f => { const sf = program.getSourceFile(f); return sf ? [sf] : []; });
  // A symbol's declarations arrive as handles, resolved to nodes in the program that produced them.
  const declsOf = (sym: Sync.Symbol): Ast.Declaration[] =>
    sym.declarations.flatMap(h => { const d = h.resolve(); return d ? [d] : []; });

  const apiSf = program.getSourceFile(pluginApiIndex)
    ?? sourceFiles(f => isPluginApiFile(f) && /\/index\.d?\.ts$/.test(f))[0];
  if (!apiSf) return null;
  const apiModule = checker.getSymbolAtLocation(apiSf);
  if (!apiModule) return null;
  const apiExports = checker.getExportsOfModule(apiModule);
  const TYPE_FLAGS = ts.SymbolFlags.Type | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias;
  const apiTypeNames = new Set(apiExports.filter(s => (s.flags & TYPE_FLAGS) !== 0).map(s => s.name));

  // The namespace of contract types (see `contractArms`) that a diagnostic at `at` sits inside, as the tools it serves.
  const namespaceServing = (sf: Ast.SourceFile, at: number, namespaces: ReadonlyMap<string, readonly string[]>): readonly string[] | undefined => {
    for (const st of sf.statements) {
      if (ts.isModuleDeclaration(st) && at >= st.getStart() && at < st.getEnd()) return namespaces.get(st.name.getText());
    }
    return undefined;
  };

  /**
   * Validators for the tools whose contract is a `toolContract` STRING. The emitter needs a `ts.Type`,
   * and a string is not one, so the strings are rendered into a virtual augmentation file and typed.
   *
   * This is a SECOND, deliberately tiny Program — the virtual file plus plugin-api, no workspace scan —
   * rather than an extra root on the one above, because the exact import list is only knowable once
   * plugin-api's exports have been resolved by a checker, and that is the Program above. Guessing the
   * list instead (rewrite every capitalised bare name to an inline `import(...)`) needs a denylist of
   * TypeScript's own utility types, and the first thing it breaks is `Record<string, never>` — which is
   * `NoParams`, the commonest synthetic params type there is. Exactness is worth the second Program;
   * nothing is built at all when no synthetic tool is loaded.
   *
   * Only `paramNodes` is taken from here. The wire text and the dts arm are spliced from the same strings
   * by the caller and are what the model already reads; re-deriving them from the resolved type would
   * expand an alias the author wrote deliberately, for no gain.
   */
  const syntheticValidators = (): Record<string, ValidatorSource> => {
    const out: Record<string, ValidatorSource> = {};
    const usable: Record<string, SyntheticContract> = {};

    // Screened one at a time, BEFORE any is rendered into the shared file: they become properties of one
    // interface, where a single stray brace would swallow every arm after it and take the whole batch
    // down. A malformed string is a stated refusal rather than a silent absence — nothing else in the
    // system parses these, so until now a broken one was merely bad documentation.
    // Each in a file of its own, all parsed by one Program that reads nothing else.
    const candidates = Object.entries(syntheticContracts ?? {});
    const probePath = (i: number): string => `/__probe__/${i}.ts`;
    const probes = candidates.length === 0 ? undefined : api.createSnapshot({
      fileSystem: ts.createFileSystem(candidates.map(([, c], i) => [probePath(i),
        `type __P = ${c.contract};\n${c.types !== undefined ? `declare namespace __N {\n${c.types}\n}\n` : ''}`] as const)),
      createPrograms: [{ rootFiles: candidates.map((_, i) => probePath(i)), compilerOptions: { noLib: true, noResolve: true, types: [] } }],
    });
    try {
      const probeProgram = probes?.getProjects()[0]?.program;
      candidates.forEach(([name, c], i) => {
        const bad = probeProgram?.getSyntacticDiagnostics(probePath(i))[0];
        if (bad !== undefined) {
          out[name] = { refused: `toolContract does not parse as a type: ${ts.flattenDiagnosticMessage(bad, ' ')}` };
        } else out[name] = (usable[name] = c, { refused: 'not resolved' });   // replaced below, or kept as the refusal
      });
    } finally {
      probes?.dispose();
    }
    const names = Object.keys(usable);
    if (names.length === 0) return out;

    // A contract naming types of its own gets them in a namespace beside it, and its arm is the alias there.
    const { preamble, arms, namespaces } = contractArms(names.map(n => ({ name: n, contract: usable[n]!.contract, types: usable[n]!.types })));
    const body = names.map(n => `    ${JSON.stringify(n)}: ${arms.get(n)!};`).join('\n');
    // Exactly the plugin-api types these arms name, from the resolved export set — the same rule
    // `registryBlock` uses for the dts. What a contract declares itself is in the preamble, so what is left
    // is genuine plugin-api exports.
    const referenced = ['ToolContract', ...[...apiTypeNames].filter(t => new RegExp(`\\b${t}\\b`).test(preamble + body))];
    const src = `import type { ${[...new Set(referenced)].join(', ')} } from '@matatbread/matbot-plugin-api';\n${preamble}`
      + `declare module '@matatbread/matbot-plugin-api' {\n  interface ToolContracts {\n${body}\n  }\n}\n`;

    // With `/`, as TypeScript spells the file names it reports: see checker.ts's virtualPath.
    const virtualPath = join(projectRoot, '__matbot_synthetic_contracts__.ts').replace(/\\/g, '/');

    // Anchor the import by PATH, exactly as the checker worker does. Resolving it by name would depend on
    // where `projectRoot` happens to sit relative to a `node_modules` holding plugin-api, and in a pnpm
    // workspace the repo root does not hold one — whereupon the import silently yields `any`, the emitter
    // reports "accepts anything" as a caveat, and the tool looks validated while its params are wide open.
    const snapshot = api.createSnapshot({
      fileSystem: ts.createFileSystemLayer([[virtualPath, src]]),
      createPrograms: [{
        rootFiles: [virtualPath, pluginApiIndex],
        compilerOptions: { ...options, paths: { '@matatbread/matbot-plugin-api': [pluginApiIndex] } },
      }],
    });
    try { return typeSynthetic(snapshot, virtualPath, names, usable, namespaces, out); }
    finally { snapshot.dispose(); }
  };

  const typeSynthetic = (
    snapshot: Sync.Snapshot, virtualPath: string, names: readonly string[], usable: Readonly<Record<string, SyntheticContract>>,
    namespaces: ReadonlyMap<string, readonly string[]>, out: Record<string, ValidatorSource>,
  ): Record<string, ValidatorSource> => {
    const synthetic = snapshot.getProjects()[0];
    if (!synthetic) return out;
    const { program: prog, checker: chk } = synthetic;
    for (const f of prog.getSourceFileNames()) if (f !== virtualPath) files.add(f);
    const sf = prog.getSourceFile(virtualPath);
    if (!sf) return out;

    // The virtual file must typecheck. It is machine-generated from strings, so ANY diagnostic in it means
    // a name did not resolve or an arm is malformed — and the consequence of continuing is not a wrong
    // answer but a silent one: an unresolved reference is `any`, which validates everything. Refusing per
    // tool keeps that visible and confines it, since `ts-validation` then defers to the `inputSchema`
    // instead of claiming the type was enforced.
    const broken = new Map<string, string>();
    for (const d of [...prog.getSemanticDiagnostics(virtualPath), ...prog.getSyntacticDiagnostics(virtualPath)]) {
      // Walk up from the diagnostic to the arm it sits inside; the property's name is the tool's.
      const n: Ast.Node | undefined = (function find(node: Ast.Node): Ast.Node | undefined {
        if (d.pos < node.getStart() || d.pos >= node.getEnd()) return undefined;
        for (const c of node.getChildren()) { const hit = find(c); if (hit) return hit; }
        return ts.isPropertySignatureDeclaration(node) ? node : undefined;
      })(sf);
      const name = n !== undefined && ts.isPropertySignatureDeclaration(n)
        ? (ts.isStringLiteral(n.name) || ts.isIdentifier(n.name) ? n.name.text : undefined)
        : undefined;
      const msg = ts.flattenDiagnosticMessage(d, ' ');
      // Inside a namespace of contract types, it is the fault of the tools that namespace serves, and theirs
      // only. Asked first: a property signature found in there belongs to a declared interface, not to an arm.
      const served = namespaceServing(sf, d.pos, namespaces);
      if (served !== undefined) for (const k of served) broken.set(k, msg);
      else if (name !== undefined) broken.set(name, msg);
      // A file-level diagnostic (a failed import) cannot be attributed to one arm, so it condemns them all.
      else for (const k of names) broken.set(k, msg);
    }

    const aliasedContract = (node: Ast.TypeNode): Ast.TypeNode | undefined => {
      if (!ts.isTypeReferenceNode(node) || !ts.isQualifiedName(node.typeName) || !namespaces.has(node.typeName.left.getText())) return undefined;
      const sym = chk.getSymbolAtLocation(node.typeName.right);
      return sym === undefined ? undefined : declsOf(sym).find(ts.isTypeAliasDeclaration)?.type;
    };

    // Read the arms off the virtual file's own declarations rather than the merged ToolContracts symbol:
    // this Program has no scanned arms to merge, and going via the file keeps each tool's node in hand.
    const walk = (n: Ast.Node): void => {
      if (ts.isPropertySignatureDeclaration(n) && n.type !== undefined
          && (ts.isStringLiteral(n.name) || ts.isIdentifier(n.name))) {
        const name = ts.isStringLiteral(n.name) ? n.name.text : n.name.text;
        if (Object.hasOwn(usable, name)) {
          const fault = broken.get(name);
          if (fault !== undefined) {
            out[name] = { refused: `toolContract does not typecheck: ${fault}` };
            return;
          }
          // An arm that names a contract-types alias is read through to the contract written there.
          const ann = aliasedContract(n.type) ?? n.type;
          const arms = ts.isUnionTypeNode(ann) ? [...ann.types] : [ann];
          const paramNodes: Ast.TypeNode[] = [];
          let ok = true;
          for (const a of arms) {
            // A `toolContract` is by contract `ToolContract<R, A>` or a `|`-union of those, written
            // literally — so there is no alias to resolve here, and anything else is not a contract.
            if (!ts.isTypeReferenceNode(a) || a.typeName.getText() !== 'ToolContract' || a.typeArguments?.length !== 2) { ok = false; break; }
            paramNodes.push(a.typeArguments[1]!);
          }
          out[name] = ok
            ? generateValidator(ts, chk, paramNodes.map(nd => chk.getTypeFromTypeNode(nd)), ann, { excessProperties: 'reject' })
            : { refused: 'toolContract is not `ToolContract<Result, Args>` (or a union of those)' };
        }
      }
      n.forEachChild(walk);
    };
    walk(sf);
    return out;
  };

  // Resolve an augmentable interface from its CANONICAL top-level declaration in plugin-api, not the
  // index.ts re-export: `export * from './plugin.js'` (MatbotServices) exposes a stunted re-export view
  // that drops cross-file augmentations; the canonical declaration's symbol carries the merged set.
  const findCanonicalSymbol = (name: string): Sync.Symbol | undefined => {
    for (const sf of sourceFiles(isPluginApiFile)) {
      let found: Sync.Symbol | undefined;
      const visit = (n: Ast.Node): void => {
        if (found) return;
        if (ts.isInterfaceDeclaration(n) && n.name.text === name && !ts.isModuleBlock(n.parent)) {
          found = checker.getSymbolAtLocation(n.name);
          return;
        }
        n.forEachChild(visit);
      };
      sf.forEachChild(visit);
      if (found) return found;
    }
    return undefined;
  };

  const inPluginApi = (sym: Sync.Symbol): boolean =>
    declsOf(sym).every(d => isPluginApiFile(d.getSourceFile().fileName));

  // Classify a referenced type symbol (resolving import aliases to the real declaration first).
  const classify = (raw: Sync.Symbol): Classification => {
    const wasAlias = (raw.flags & ts.SymbolFlags.Alias) !== 0;
    const sym = wasAlias ? checker.getAliasedSymbol(raw) : raw;
    if ((sym.flags & ts.SymbolFlags.TypeParameter) !== 0) return { tag: 'ignore' };
    const decls = declsOf(sym);
    // An alias resolving to nothing is an unresolved external import (e.g. `IncomingMessage` from
    // `node:http` when @types/node isn't in this program). A non-alias with no declarations is an
    // intrinsic/synthesised type.
    if (decls.length === 0) return wasAlias ? { tag: 'bail', label: `${raw.name} (external)` } : { tag: 'ignore' };
    const files = decls.map(d => d.getSourceFile());
    if (files.every(f => program.isSourceFileDefaultLibrary(f))) return { tag: 'lib' };
    if (files.some(f => isPluginApiFile(f.fileName)))  return { tag: 'api' };
    if (files.some(f => isExternalFile(f.fileName)))   return { tag: 'bail', label: `${sym.name} (external)` };
    const d0 = decls[0]!;
    if (ts.isInterfaceDeclaration(d0) || ts.isTypeAliasDeclaration(d0)) return { tag: 'bundle', sym };
    const kind = ts.isClassDeclaration(d0) ? 'class' : ts.isEnumDeclaration(d0) ? 'enum' : ts.isFunctionDeclaration(d0) ? 'function' : 'value';
    return { tag: 'bail', label: `${kind} ${sym.name}` };
  };
  const classifyEntity = (entity: Ast.EntityName): Classification => {
    const sym = checker.getSymbolAtLocation(entity);
    if (!sym) return { tag: 'bail', label: `${entity.getText()} (unresolved)` };
    return classify(sym);
  };

  const stripModifiers = (text: string): string => text.replace(/^export\s+/, '').replace(/^declare\s+/, '');
  const declKey = (d: Ast.Node): string => `${d.getSourceFile().fileName}:${d.getStart()}`;

  // Emit comment-per-offender once, so a recurring external type doesn't litter every site.
  const commented = new Set<string>();
  const unknownOf = (label: string): string => {
    if (commented.has(label)) return 'unknown';
    commented.add(label);
    return `unknown /* ${label} */`;
  };

  const importNames  = new Set<string>();
  const bundledDecls = new Map<string, string>();

  // Bundling flattens every referenced workspace type into ONE scope, but a type's name is only unique
  // within its own file: two plugins each declaring a file-local type of one name is legal TypeScript, so
  // the generator has to represent it rather than ask the sources not to do it. Emitted side by side they were a TS2300
  // that nothing compiled the dts to catch, and both references then resolved to an error type — the
  // narrowing the contract exists to give, silently gone. So the first symbol to claim a name keeps it
  // and later ones are alpha-renamed (`SkipKind$1`), with every reference rewritten to match.
  //
  // Keyed by SYMBOL, never by declaration: a merged interface is several declarations of one symbol, and
  // renaming those apart would break the merge the source relies on. Names already spoken for by a
  // plugin-api import are reserved up front — which one of those gets imported isn't known until the
  // walk ends, and a needless `$1` is cosmetic where a collision is fatal.
  const bundleNames = new Map<number, string>();
  const usedNames   = new Set<string>(apiTypeNames);
  const bundleName  = (sym: Sync.Symbol): string => {
    const already = bundleNames.get(sym.id);
    if (already !== undefined) return already;
    const base = sym.name;
    let name = base;
    for (let i = 1; usedNames.has(name); i++) name = `${base}$${i}`;
    usedNames.add(name);
    bundleNames.set(sym.id, name);
    return name;
  };

  interface Ctx { imports: Set<string>; seen: Set<string>; heritageBail: string | null; }

  // Emit `node`'s source text with every bailing type-reference replaced in place by `unknown` (leaf
  // substitution). Accumulates imports (plugin-api refs) and bundled declarations (workspace refs,
  // recursively emitted through here too). Sets `ctx.heritageBail` if a bail sits in an `extends` base,
  // where `unknown` can't go — the caller then collapses that whole member.
  const emitNode = (node: Ast.Node, ctx: Ctx, declName?: string): string => {
    const base = node.getStart();
    const repls: Array<{ s: number; e: number; t: string }> = [];
    // Rewrite the declaration's OWN name when it was renamed out of a collision. Claim the name before
    // recursing, so a self-referential type reaches the same entry instead of allocating a second.
    if (declName !== undefined && (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))
        && node.name.getText() !== declName) {
      repls.push({ s: node.name.getStart() - base, e: node.name.getEnd() - base, t: declName });
    }
    const bundle = (sym: Sync.Symbol): void => {
      const name = bundleName(sym);
      for (const d of declsOf(sym)) {
        if (!ts.isInterfaceDeclaration(d) && !ts.isTypeAliasDeclaration(d)) continue;
        const key = declKey(d);
        if (ctx.seen.has(key)) continue;
        ctx.seen.add(key);
        bundledDecls.set(key, stripModifiers(emitNode(d, ctx, name)));
      }
    };
    // A reference names a symbol, not a file, so it also carries the local spelling of an `import { X as Y }`.
    // Rewriting to the allocated name settles both that and the collision rename in one substitution.
    const rename = (ref: Ast.Node, to: string): void => {
      if (ref.getText() === to) return;
      repls.push({ s: ref.getStart() - base, e: ref.getEnd() - base, t: to });
    };
    const visit = (n: Ast.Node): void => {
      if (ctx.heritageBail) return;
      if (ts.isTypeReferenceNode(n)) {
        const c = classifyEntity(n.typeName);
        if (c.tag === 'bail') { repls.push({ s: n.getStart() - base, e: n.getEnd() - base, t: unknownOf(c.label) }); return; }
        if (c.tag === 'api') importNames.add(n.typeName.getText());
        else if (c.tag === 'bundle') { rename(n.typeName, bundleName(c.sym)); bundle(c.sym); }
        n.typeArguments?.forEach(visit);
        return;
      }
      if (ts.isExpressionWithTypeArguments(n) && ts.isIdentifier(n.expression)) {  // heritage base
        const c = classifyEntity(n.expression);
        if (c.tag === 'bail') { ctx.heritageBail = c.label; return; }
        if (c.tag === 'api') importNames.add(n.expression.getText());
        else if (c.tag === 'bundle') { rename(n.expression, bundleName(c.sym)); bundle(c.sym); }
        n.typeArguments?.forEach(visit);
        return;
      }
      n.forEachChild(visit);
    };
    visit(node);
    let text = node.getText();
    for (const r of repls.sort((a, b) => b.s - a.s)) text = text.slice(0, r.s) + r.t + text.slice(r.e);
    return text;
  };

  // Emit one augmentable interface's plugin-contributed members. `onlyAugmented` skips base members
  // already visible via plugin-api (no-op for ToolContracts). `only`, when given, keeps just those keys —
  // for `ToolContracts` that is the live registry, so a scanned-but-unloaded plugin's arm is dropped before
  // `emitNode` runs and its referenced types are never bundled or imported either.
  const emitInterface = (
    interfaceName: string, onlyAugmented: boolean, only?: ReadonlySet<string>,
  ): { lines: string[]; named: Record<string, string>; emitted: string[]; unknown: string[] } => {
    const sym = findCanonicalSymbol(interfaceName);
    const lines: string[] = [], emitted: string[] = [], unknownNames: string[] = [];
    const named: Record<string, string> = {};
    if (!sym) return { lines, named, emitted, unknown: unknownNames };
    const props = [...checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(sym))].sort((a, b) => a.name.localeCompare(b.name));
    for (const prop of props) {
      if (onlyAugmented && inPluginApi(prop)) continue;
      if (only !== undefined && !only.has(prop.name)) continue;
      const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0 ? '?' : '';
      const decl = declsOf(prop).find(ts.isPropertySignatureDeclaration);
      const ann  = decl?.type;
      if (!ann) {
        lines.push(named[prop.name] = `    ${prop.name}${optional}: ${unknownOf('no type annotation')};`);
        unknownNames.push(prop.name);
        continue;
      }
      const ctx: Ctx = { imports: new Set(), seen: new Set(), heritageBail: null };
      const text = emitNode(ann, ctx);
      if (ctx.heritageBail) {                                        // can't substitute in `extends` — whole member unknown
        lines.push(named[prop.name] = `    ${prop.name}${optional}: ${unknownOf(ctx.heritageBail)};`);
        unknownNames.push(prop.name);
        continue;
      }
      ctx.imports.forEach(n => importNames.add(n));
      lines.push(named[prop.name] = `    ${prop.name}${optional}: ${text};`);
      // A member whose own annotation was entirely replaced is effectively unknown; one with only nested
      // substitutions is still a usable typed surface.
      if (/^unknown\b/.test(text.trim())) unknownNames.push(prop.name);
      else emitted.push(prop.name);
    }
    return { lines, named, emitted, unknown: unknownNames };
  };

  // A tool the registry doesn't hold isn't a tool. `MatbotServices` takes no such filter: a member there is
  // consumed as `services.X?.` and its absence is already a type (the `?:` IS the "may not be loaded"
  // signal), whereas a `ToolContracts` key carries no such qualifier — declared means callable.
  const live     = liveToolNames !== undefined ? new Set(liveToolNames) : undefined;
  const tools    = emitInterface('ToolContracts', false, live);
  const services = emitInterface('MatbotServices', true);

  // Re-emit plugin-side augmentations of plugin-api interfaces. A contract that references a plugin-api
  // type is emitted as that NAME plus an import, so the generated compilation resolves it against the
  // real package — which carries none of the `declare module` additions a plugin made. That is precisely
  // where a named result shape earns its keep (google-drive's `plugin` override adds `managedBy` to
  // `LoadedPluginSummary`), so the field has to travel with the dts or it is invisible exactly where it
  // is meant to be used. Members go through `emitNode`, so a reference to a plugin-local type is bundled
  // or `unknown`-substituted like any other — an augmentation cannot leave a dangling name behind and
  // collapse the whole check. `ToolContracts`/`MatbotServices` are excluded: they are computed above from
  // the merged symbol, and re-emitting them here would declare their members twice.
  const COMPUTED_INTERFACES = new Set(['ToolContracts', 'MatbotServices']);
  const augmentations: string[] = [];
  const seenAugments = new Set<string>();
  for (const sf of sourceFiles(f => !isPluginApiFile(f) && !isExternalFile(f))) {
    sf.forEachChild(n => {
      if (!ts.isModuleDeclaration(n) || !ts.isStringLiteral(n.name)
          || n.name.text !== '@matatbread/matbot-plugin-api'
          || n.body === undefined || !ts.isModuleBlock(n.body)) return;
      for (const m of n.body.statements) {
        if (!ts.isInterfaceDeclaration(m) || COMPUTED_INTERFACES.has(m.name.text)) continue;
        const key = declKey(m);
        if (seenAugments.has(key)) continue;
        seenAugments.add(key);
        const ctx: Ctx = { imports: new Set(), seen: new Set(), heritageBail: null };
        const text = emitNode(m, ctx);
        if (ctx.heritageBail) continue;
        ctx.imports.forEach(i => importNames.add(i));
        augmentations.push(`  ${stripModifiers(text)}`);
      }
    });
  }

  // Clash census. Derived from the symbol table already walked above rather than from
  // `getPreEmitDiagnostics`, which costs ~4x this whole build (measured: +750ms on a 40-root scan) and
  // says less: a raw TS2717 filter reports only the losing site, whereas the merged symbol's
  // declaration list names the winner too — and it can't distinguish a real clash from the legal
  // identical re-declaration TypeScript never complains about (`bash` and `mcp_action` are each declared
  // twice here, identically, and are not conflicts; so is `url_for_resource` in a browser build).
  const relPath = (f: string): string => f.startsWith(projectRoot) ? f.slice(projectRoot.length + 1) : f;
  const siteOf  = (d: Ast.Node): string =>
    `${relPath(d.getSourceFile().fileName)}:${d.getSourceFile().getLineAndCharacterOfPosition(d.getStart()).line + 1}`;

  const collectConflicts = (interfaceName: 'ToolContracts' | 'MatbotServices'): ContractConflict[] => {
    const sym = findCanonicalSymbol(interfaceName);
    if (!sym) return [];
    const out: ContractConflict[] = [];
    for (const prop of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(sym))) {
      // Don't warn about a clash between two tools that aren't there: nothing is emitted for them, so
      // there is no wrong shape to act on, and the warning would point at a fix nobody needs to make.
      if (interfaceName === 'ToolContracts' && live !== undefined && !live.has(prop.name)) continue;
      // Declaration order is merge order: `emitInterface` reads the first property signature, so that
      // one is the winner by the same rule that produced the emitted text.
      const sites = declsOf(prop).flatMap(d =>
        ts.isPropertySignatureDeclaration(d) && d.type !== undefined ? [{ node: d, type: d.type }] : []);
      if (sites.length < 2) continue;
      const distinct = new Set(sites.map(s =>
        checker.typeToString(checker.getTypeFromTypeNode(s.type), undefined, ts.TypeFormatFlags.NoTruncation)));
      if (distinct.size < 2) continue;
      out.push({
        registry: interfaceName,
        key:      prop.name,
        winner:   siteOf(sites[0]!.node),
        losers:   sites.slice(1).map(s => siteOf(s.node)),
      });
    }
    return out;
  };
  const conflicts = [...collectConflicts('ToolContracts'), ...collectConflicts('MatbotServices')];
  // Warned here rather than by the caller because both callers (ToolTypeIndex and skills_compiler) need
  // it and neither can act on it — the fix is always in the clashing source, not at the call site.
  for (const c of conflicts) {
    console.warn(`[matbot] ${c.registry}.${c.key} is declared ${c.losers.length + 1}× with different types — `
      + `"${c.winner}" wins, ignoring ${c.losers.join(', ')}. The emitted contract may not match what the tool returns.`);
  }

  // Per-tool wire contract: flatten each `ToolContracts` arm to its `params`/`result` union source text.
  // Only pure `ToolContract<R, P>`-arm entries yield one (a bare/plain entry is skipped — it keeps whatever
  // the tool authored). This is the flat params/result union the wire description needs, from the arms.
  // Follow a bare reference to a type alias through to the alias's own type node, so a tool that NAMES
  // its arm union (`plugin: PluginToolContract`) flattens exactly like one spelled out inline. Naming
  // the union is what lets two implementations of one tool name share ONE declaration rather than two
  // that merge only while they stay textually identical.
  const resolveAlias = (node: Ast.TypeNode): Ast.TypeNode => {
    if (!ts.isTypeReferenceNode(node) || node.typeArguments !== undefined) return node;
    const sym = checker.getSymbolAtLocation(node.typeName);
    if (!sym) return node;
    const target = (sym.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(sym) : sym;
    const decl = declsOf(target).find(ts.isTypeAliasDeclaration);
    return decl?.type ?? node;
  };

  // Expand named shapes to their structure for the WIRE text only. The dts bundles a referenced
  // declaration alongside the reference, so a name resolves there; a tool description carries nothing
  // but this string, so `result: PluginListResult` would tell the model nothing about the fields. Naming
  // a result type is an API-side decision — it is what makes the shape augmentable — and it must not
  // cost the model the shape. Only scanned-package interfaces and aliases expand: a lib or
  // external name stays as written (`Date`, `AbortSignal` mean more as names than as members), and
  // so does anything past the depth cap or already on the path, which is what terminates a recursive
  // shape rather than diverging.
  //
  // The cap is 2 because that is PARITY, not a tuning choice: it reproduces what an inline object
  // literal used to render — the arm's own shape, and the shape of what its members hold, with anything
  // deeper left as a name (`tools: ToolSummary[]` read exactly so before these types were named, and
  // reads so now). Every level costs tokens in every tool description of every turn: unbounded
  // expansion doubled the total wire text across the 38 source tools, mostly by inlining `Session` and
  // `StoreQuery` into `session_action`.
  // A generic alias has no text of its own to expand to, only what its arguments make of it. Where that is a
  // union of objects alike but for their values (an arm per permission gate), it is shown as the one object
  // they share, each property as wide as it is across them: every arm written out would cost tokens in every
  // turn, and the name alone tells the model nothing. That widening is the wire's only: the dts and the
  // validator keep the arms, so a call the wire admits and no arm does is still refused with the reason.
  // Anything that does not merge this plainly keeps its name.
  const mergedForm = (ref: Ast.TypeReferenceNode): string | undefined => {
    const F = ts.TypeFlags;
    const isObject = (t: Sync.Type): boolean =>
      (t.flags & (F.Object | F.Intersection)) !== 0 && !checker.isArrayType(t)
      && t.getCallSignatures().length === 0 && checker.getIndexInfosOfType(t).length === 0;
    const typeOf = (s: Sync.Symbol): readonly Sync.Type[] => {
      const t = checker.getTypeOfSymbolAtLocation(s, s.valueDeclaration?.resolve() ?? ref);
      return (t.isUnionType() ? t.getTypes() : [t]).filter(m => (m.flags & F.Undefined) === 0);
    };
    const isString = (t: Sync.Type): boolean => (t.flags & (F.String | F.StringLiteral)) !== 0;
    const textOf = (types: readonly Sync.Type[]): string | undefined => {
      const texts = new Set(types.map(t => t.isStringLiteralType() ? `'${t.value}'` : checker.typeToString(t)));
      if (texts.size === 1) return [...texts][0];
      if (types.every(isString)) return 'string';
      if (types.every(t => isObject(t) && checker.getPropertiesOfType(t).every(p => typeOf(p).every(isString)))) return 'Record<string, string>';
      return undefined;
    };

    const whole = checker.getTypeFromTypeNode(ref);
    if (!whole.isUnionType() || !whole.getTypes().every(isObject)) return undefined;
    const arms = whole.getTypes().map(t => new Map(checker.getPropertiesOfType(t).map(p => [p.name, p])));
    const members: string[] = [];
    for (const name of new Set(arms.flatMap(a => [...a.keys()]))) {
      const found = arms.flatMap(a => a.get(name) ?? []);
      const text = textOf(found.flatMap(typeOf));
      if (text === undefined) return undefined;
      const optional = found.length < arms.length || found.some(p => (p.flags & ts.SymbolFlags.Optional) !== 0);
      members.push(`${name}${optional ? '?' : ''}: ${text}`);
    }
    return `{ ${members.join('; ')} }`;
  };

  const WIRE_DEPTH = 2;
  const expandNamed = (node: Ast.TypeNode, path: ReadonlySet<string>, depth: number): string => {
    const base = node.getStart();
    const repls: Array<{ s: number; e: number; t: string }> = [];

    const expansionOf = (ref: Ast.TypeReferenceNode): string | undefined => {
      if (depth >= WIRE_DEPTH) return undefined;
      const raw = checker.getSymbolAtLocation(ref.typeName);
      if (!raw) return undefined;
      const sym   = (raw.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(raw) : raw;
      const decls = declsOf(sym);
      if (decls.length === 0) return undefined;
      const files = decls.map(d => d.getSourceFile());
      if (files.some(f => program.isSourceFileDefaultLibrary(f) || isExternalFile(f.fileName))) return undefined;
      if (ref.typeArguments !== undefined) return decls.some(ts.isTypeAliasDeclaration) ? mergedForm(ref) : undefined;

      const key = declKey(decls[0]!);
      if (path.has(key)) return undefined;
      const nextPath = new Set([...path, key]);

      // A union or intersection substituted into a reference position needs its own parentheses:
      // `readonly Runtime[]` with `Runtime = 'node' | 'browser'` would otherwise render as
      // `readonly 'node' | 'browser'[]`, which parses as a union whose second arm is an array.
      const parenthesised = (t: string): string => {
        let d = 0;
        for (let i = 0; i < t.length; i++) {
          const c = t[i];
          if (c === '<' || c === '{' || c === '(' || c === '[') d++;
          else if (c === '>' || c === '}' || c === ')' || c === ']') d--;
          else if (d === 0 && (c === '|' || c === '&')) return `(${t})`;
        }
        return t;
      };

      const alias = decls.find(ts.isTypeAliasDeclaration);
      if (alias) return parenthesised(expandNamed(alias.type, nextPath, depth + 1));
      if (!decls.some(ts.isInterfaceDeclaration)) return undefined;

      // Read members off the MERGED symbol, not one declaration: an interface that a plugin augmented
      // (the whole point of naming these) carries its added members on the merged type only, and
      // inherited members come through the same call.
      const declared = checker.getDeclaredTypeOfSymbol(sym);
      const members: string[] = [];
      // Index signatures are not properties, and dropping one inverts its meaning: `ModelParameters`
      // would read as a closed set of four generation knobs when the whole point of its
      // `[key: string]: unknown` is that a provider takes arbitrary ones.
      for (const info of checker.getIndexInfosOfType(declared)) {
        members.push(`[key: ${checker.typeToString(info.keyType)}]: ${checker.typeToString(info.valueType)}`);
      }
      for (const prop of checker.getPropertiesOfType(declared)) {
        const sig = declsOf(prop).find(ts.isPropertySignatureDeclaration);
        if (!sig?.type) return undefined;                       // a member we can't render ⇒ keep the name
        const opt = (prop.flags & ts.SymbolFlags.Optional) !== 0 ? '?' : '';
        members.push(`${prop.name}${opt}: ${expandNamed(sig.type, nextPath, depth + 1)}`);
      }
      return members.length ? `{ ${members.join('; ')} }` : undefined;
    };

    const visit = (n: Ast.Node): void => {
      if (ts.isTypeReferenceNode(n)) {
        const text = expansionOf(n);
        if (text !== undefined) { repls.push({ s: n.getStart() - base, e: n.getEnd() - base, t: text }); return; }
        n.typeArguments?.forEach(visit);
        return;
      }
      n.forEachChild(visit);
    };
    visit(node);

    let text = node.getText();
    for (const r of repls.sort((a, b) => b.s - a.s)) text = text.slice(0, r.s) + r.t + text.slice(r.e);
    return text;
  };

  const extractArms = (ann: Ast.TypeNode): { params: string; result: string; paramNodes: Ast.TypeNode[] } | undefined => {
    const resolved = resolveAlias(ann);
    const arms = ts.isUnionTypeNode(resolved) ? [...resolved.types] : [resolved];
    const params: string[] = [], results: string[] = [], paramNodes: Ast.TypeNode[] = [];
    for (const raw of arms) {
      const a = resolveAlias(raw);
      // Two arguments, or three with a `Call` signature, which is the proxy's alone: the wire is `Result`/`Args`.
      if (!ts.isTypeReferenceNode(a) || a.typeName.getText() !== 'ToolContract') return undefined;
      const [result, args, ...rest] = a.typeArguments ?? [];
      if (result === undefined || args === undefined || rest.length > 1) return undefined;
      results.push(expandNamed(result, new Set(), 0));
      params.push(expandNamed(args, new Set(), 0));
      paramNodes.push(args);
    }
    return { result: results.join(' | '), params: params.join(' | '), paramNodes };
  };
  const contracts: Record<string, { params: string; result: string }> = {};
  const validators: Record<string, ValidatorSource> = {};
  const toolContractsSym = findCanonicalSymbol('ToolContracts');
  if (toolContractsSym) {
    for (const prop of checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(toolContractsSym))) {
      if (live !== undefined && !live.has(prop.name)) continue;      // same live-registry filter as the dts
      const ann = declsOf(prop).find(ts.isPropertySignatureDeclaration)?.type;
      if (!ann) continue;
      const c = extractArms(ann);
      if (!c) continue;
      contracts[prop.name] = { params: c.params, result: c.result };
      // Excess properties are REJECTED, matching TypeScript's own treatment of a fresh object literal —
      // which is exactly what a model-authored params object is. An invented or misspelled key otherwise
      // fails silently: it is dropped, and the tool runs with a parameter the caller believes it passed
      // (`sessionId` mis-sent as `session_id` reads as "no session given"). Rejecting turns the single
      // most common tool-call hallucination into an error the model can repair. It also makes `NoParams`
      // consistent rather than accidentally special: `Record<string, never>` already refuses every key,
      // via its index signature's `never`, so without this a closed contract was the LOOSER of the two.
      validators[prop.name] = generateValidator(
        ts, checker, c.paramNodes.map(nd => checker.getTypeFromTypeNode(nd)), ann,
        { excessProperties: 'reject' },
      );
    }
  }

  // Source-declared arms WIN: a scanned augmentation is the tool's own compiled contract, whereas a
  // `toolContract` string is a runtime assertion about it. They only collide if a plugin ships source
  // for a tool it also registers dynamically, and then the compiler-checked one is the truth.
  for (const [name, v] of Object.entries(syntheticValidators())) validators[name] ??= v;

  const imports = [...importNames].filter(n => apiTypeNames.has(n)).sort();
  const importLine  = imports.length ? `import type { ${imports.join(', ')} } from '@matatbread/matbot-plugin-api';\n` : '';
  const bundleBlock = bundledDecls.size ? `${[...bundledDecls.values()].join('\n\n')}\n\n` : '';
  const dtsParts: DtsParts = {
    head:  `import '@matatbread/matbot-plugin-api';\n${importLine}${bundleBlock}declare module '@matatbread/matbot-plugin-api' {\n`,
    tools: tools.named,
    tail:  `${interfaceBlock('MatbotServices', services.lines)}${augmentations.length ? `${augmentations.join('\n')}\n` : ''}}\n`,
  };
  return {
    dts: assembleDts(dtsParts),
    dtsParts,
    tools:    { emitted: tools.emitted,    unknown: tools.unknown },
    services: { emitted: services.emitted, unknown: services.unknown },
    conflicts,
    contracts,
    validators,
    apiExports: [...apiTypeNames],
    files: [...files],
  };
}

const interfaceBlock = (name: string, lines: readonly string[]): string =>
  lines.length ? `  interface ${name} {\n${lines.join('\n')}\n  }\n` : '';

function assembleDts(parts: DtsParts): string {
  return `${parts.head}${interfaceBlock('ToolContracts', Object.values(parts.tools))}${parts.tail}`;
}

/**
 * A build narrowed to the live tools, as if `liveToolNames` had been passed to it. Nothing a build derives
 * for one tool depends on which others are live, so a build made over every scanned tool can serve any
 * live set. The one difference: `head` keeps the imports and bundled declarations that only filtered-out
 * tools referenced — extra, unreferenced declarations, which change nothing a snippet is checked against.
 */
export function filterToolTypesData(data: ToolTypesData, liveToolNames: readonly string[]): ToolTypesData {
  const live = new Set(liveToolNames);
  const keep = <V>(r: Readonly<Record<string, V>>): Record<string, V> =>
    Object.fromEntries(Object.entries(r).filter(([name]) => live.has(name)));
  const dtsParts: DtsParts = { ...data.dtsParts, tools: keep(data.dtsParts.tools) };
  return {
    ...data,
    dts:        assembleDts(dtsParts),
    dtsParts,
    tools:      { emitted: data.tools.emitted.filter(n => live.has(n)), unknown: data.tools.unknown.filter(n => live.has(n)) },
    conflicts:  data.conflicts.filter(c => c.registry !== 'ToolContracts' || live.has(c.key)),
    contracts:  keep(data.contracts),
    validators: keep(data.validators),
  };
}

/** {@link buildToolTypesData}, with every validator compiled — the in-process form. */
export async function buildMatbotToolsDts(
  projectRoot: string, pluginEntryUrls?: readonly string[], liveToolNames?: readonly string[],
  syntheticContracts?: Readonly<Record<string, SyntheticContract>>, runtime: Runtime = 'node',
): Promise<MatbotToolsDts | null> {
  const data = await buildToolTypesData(projectRoot, pluginEntryUrls, liveToolNames, syntheticContracts, runtime);
  if (!data) return null;
  const { files: _files, dtsParts: _parts, validators, ...rest } = data;
  return { ...rest, validators: compileToolValidators(validators) };
}

export function compileToolValidators(sources: Readonly<Record<string, ValidatorSource>>): Record<string, ToolValidator> {
  return Object.fromEntries(Object.entries(sources).map(([name, s]) => [name, compileToolValidator(s)]));
}
