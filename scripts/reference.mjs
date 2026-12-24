#!/usr/bin/env node
// The generated reference pages, read from source with the TypeScript API:
//   docs/TOOLS-REFERENCE.md — every first-party tool's `ToolContracts` entry, as authored;
//   docs/API-REFERENCE.md   — every export of the TypeScript entry points plugins and hosts import.
//
//   node scripts/reference.mjs           # rewrite both pages
//   node scripts/reference.mjs --check   # exit 1 if either is stale

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runtimesOf } from '../plugin-api/src/runtimes.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS_PAGE = path.join(root, 'docs', 'TOOLS-REFERENCE.md');
const API_PAGE = path.join(root, 'docs', 'API-REFERENCE.md');
const API_PACKAGES = ['plugin-api', 'core', 'host-node', 'host-web'];

const rel = (file) => path.relative(root, file).split(path.sep).join('/');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function pluginDirs() {
  const out = [];
  const walk = (dir, depth) => {
    for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'node_modules') continue;
      const d = path.join(dir, e.name);
      if (existsSync(path.join(root, d, 'package.json'))) out.push(d);
      else if (depth < 1) walk(d, depth + 1);
    }
  };
  walk('plugins', 0);
  return out.sort();
}

// A package's TypeScript entry points, by the subpath they are imported as. Module hooks (`.js`) are not
// imported for their names, so they are not here.
function entries(dir) {
  const pkg = readJson(path.join(root, dir, 'package.json'));
  const exp = typeof pkg.exports === 'string' ? { '.': pkg.exports } : pkg.exports ?? {};
  return Object.entries(exp).filter(([, f]) => typeof f === 'string' && f.endsWith('.ts'))
    .map(([sub, f]) => ({ spec: sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`, file: path.join(root, dir, f) }));
}

const packageOf = (() => {
  const cache = new Map();
  return (file) => {
    for (let d = path.dirname(file); d !== path.dirname(d); d = path.dirname(d)) {
      if (cache.has(d)) return cache.get(d);
      const pj = path.join(d, 'package.json');
      if (existsSync(pj)) { const name = readJson(pj).name; cache.set(d, name); return name; }
    }
    return undefined;
  };
})();

function loadTypeScript() {
  const r = createRequire(path.join(root, 'package.json'));
  return Object.assign({}, r('typescript/ast'), r('typescript/fs'), r('typescript/sync'));
}

// The first sentence of the comment directly above a declaration (`/** … */` or `//` lines), if any.
function summaryOf(decl) {
  const full = decl.getFullText();
  const lead = full.slice(0, full.length - decl.getText().length);
  const blocks = [...lead.matchAll(/\/\*\*?([\s\S]*?)\*\/|((?:^[ \t]*\/\/.*\n?)+)/gm)];
  const last = blocks.at(-1);
  if (!last || lead.slice(last.index + last[0].length).trim() !== '') return '';
  const text = (last[1] ?? last[2]).split('\n').map((l) => l.replace(/^\s*(\*|\/\/)\s?/, '').trim())
    .filter((l) => !l.startsWith('@')).join(' ').replace(/\s+/g, ' ').trim();
  const sentence = text.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? text;
  return sentence.length > 220 ? `${sentence.slice(0, 217)}…` : sentence;
}

const cell = (s) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function build() {
  const ts = loadTypeScript();
  const plugins = pluginDirs().filter((d) => runtimesOf(readJson(path.join(root, d, 'package.json'))) !== undefined);
  const apiEntries = API_PACKAGES.flatMap(entries);
  const roots = [...apiEntries.map((e) => e.file), ...plugins.flatMap((d) => entries(d).map((e) => e.file))];
  const api = new ts.API({ cwd: root });
  try {
    const project = api.createSnapshot({ createPrograms: [{ rootFiles: roots, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      strict: true, exactOptionalPropertyTypes: true, noEmit: true, skipLibCheck: true,
    } }] }).getProjects()[0];
    if (!project) throw new Error('could not create the TypeScript program');
    const { program, checker } = project;
    const declsOf = (sym) => sym.declarations.flatMap((h) => { const d = h.resolve(); return d ? [d] : []; });
    const exportsOf = (file) => {
      const sf = program.getSourceFile(file);
      const mod = sf && checker.getSymbolAtLocation(sf);
      return mod ? checker.getExportsOfModule(mod) : [];
    };
    return { tools: toolsPage(ts, checker, declsOf, exportsOf), api: apiPage(ts, checker, declsOf, exportsOf, apiEntries) };
  } finally {
    api.close();
  }
}

function toolsPage(ts, checker, declsOf, exportsOf) {
  const contracts = exportsOf(path.join(root, 'plugin-api/src/index.ts')).find((s) => s.name === 'ToolContracts');
  const byPackage = new Map();
  for (const decl of declsOf(contracts)) {
    const file = decl.getSourceFile().fileName;
    const pkg = packageOf(file);
    for (const m of decl.members ?? []) {
      if (!m.type || !m.name) continue;
      const name = m.name.getText().replace(/^['"]|['"]$/g, '');
      // A contract named rather than written inline (`plugin: PluginToolContract`) is shown with its alias.
      const aliases = [];
      const ref = m.type.typeName ? checker.getSymbolAtLocation(m.type.typeName) : undefined;
      for (const d of ref ? declsOf(ref) : []) if (d.type) aliases.push(d.getText());
      if (!byPackage.has(pkg)) byPackage.set(pkg, new Map());
      const tools = byPackage.get(pkg);
      const type = m.type.getText();
      if (!tools.has(name)) tools.set(name, { file, text: type.startsWith('|') ? `${name}:\n  ${type}` : `${name}: ${type}`, aliases });
    }
  }
  const out = [
    '# Tools reference', '',
    '<!-- Generated by scripts/reference.mjs from each tool\'s ToolContracts augmentation. Do not edit by hand. -->', '',
    'Every first-party tool\'s contract, as its `ToolContracts` augmentation declares it: one',
    '`ToolContract<Result, Params>` arm per action, so a call\'s result follows from its `action`. Named types',
    'are the declaring package\'s own; [API-REFERENCE.md](API-REFERENCE.md) lists plugin-api\'s. What each',
    'tool is for, and its gates and settings, are in its plugin\'s README. A tool built at run time (a',
    '`tool_function` function, a store\'s tool) declares its contract as it is made, so it is not here.', '',
    'The built-in tools (`plugin`, `provider`, `single_turn`, `about_matbot`, `gate_action`) are core\'s, declared',
    'in plugin-api so that a plugin can call them typed.', '',
  ];
  const pkgs = [...byPackage.keys()].sort((a, b) => a === '@matatbread/matbot-plugin-api' ? -1 : b === '@matatbread/matbot-plugin-api' ? 1 : a.localeCompare(b));
  for (const pkg of pkgs) {
    const tools = byPackage.get(pkg);
    if (tools.size === 0) continue;
    out.push(`## ${pkg === '@matatbread/matbot-plugin-api' ? 'Built in (declared in `@matatbread/matbot-plugin-api`)' : `\`${pkg}\``}`, '');
    for (const [name, t] of [...tools].sort(([a], [b]) => a.localeCompare(b))) {
      out.push(`### \`${name}\``, '', `Declared in [${rel(t.file)}](../${rel(t.file)}).`, '', '```ts', t.text + ';');
      for (const a of t.aliases) out.push('', a);
      out.push('```', '');
    }
  }
  return out.join('\n');
}

function kindOf(ts, sym, decl) {
  const f = sym.flags, F = ts.SymbolFlags;
  if (f & F.Function) return 'function';
  if (f & F.Class) return 'class';
  if (f & F.Interface) return 'interface';
  if (f & F.TypeAlias) return 'type';
  if (f & F.Enum) return 'enum';
  if (f & F.Variable) return decl?.parent?.flags & 2 ? 'const' : 'variable';
  if (f & F.Module) return 'namespace';
  return 'export';
}

function apiPage(ts, checker, declsOf, exportsOf, apiEntries) {
  const out = [
    '# API reference', '',
    '<!-- Generated by scripts/reference.mjs from each entry point\'s exports. Do not edit by hand. -->', '',
    'Every name a TypeScript entry point exports, with the first sentence of the comment above it and, for a',
    'function, its signature. matbot is published as TypeScript source, so each name links to its',
    'declaration, which is the full reference. Which package a reader imports is set out in',
    '[DEVELOPING.md](DEVELOPING.md) (plugins) and [EMBEDDING.md](EMBEDDING.md) (hosts).', '',
  ];
  for (const { spec, file } of apiEntries) {
    const rows = [];
    for (let sym of exportsOf(file)) {
      const name = sym.name;
      if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      const decl = declsOf(sym)[0];
      if (!decl) continue;
      const kind = kindOf(ts, sym, decl);
      let sig = '';
      if (kind === 'function') {
        const s = checker.getSignaturesOfType(checker.getTypeOfSymbol(sym), 0)[0];
        if (s) sig = checker.signatureToString(s);
      }
      const where = rel(decl.getSourceFile().fileName);
      const summary = summaryOf(decl);
      rows.push(`| [\`${name}\`](../${where}) | ${kind} | ${cell([sig && `\`${sig}\``, summary].filter(Boolean).join(' — '))} |`);
    }
    rows.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    out.push(`## \`${spec}\``, '', `${rows.length} exports.`, '', '| Name | Kind | Signature — summary |', '|---|---|---|', ...rows, '');
  }
  return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pages = build();
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [file, next] of [[TOOLS_PAGE, pages.tools], [API_PAGE, pages.api]]) {
    const was = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (next === was) { console.log(`${rel(file)}: current`); continue; }
    if (check) { stale = true; console.error(`${rel(file)}: stale — run node scripts/reference.mjs`); }
    else { writeFileSync(file, next); console.log(`${rel(file)}: rewritten`); }
  }
  if (stale) process.exit(1);
}
