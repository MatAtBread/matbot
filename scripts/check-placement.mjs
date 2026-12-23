#!/usr/bin/env node
// The package placement check (docs/design/architecture.md, "Package placement").
//
// A rule the code breaks fails the run. Root exports nothing outside their package uses (A4) are reported
// and never fail: whether a name is for an outside audience is a judgement, not a rule.
//
// Imports are read with regular expressions, not the compiler: every rule here is about which package a
// specifier names, which a regex reads reliably, and the check stays fast with no program to build.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runtimesOf, searchText, withoutSearchText } from '../plugin-api/src/runtimes.ts';
import { regenerated, regeneratedHeaders } from './plugin-table.mjs';

// A path within the repo is always written with `/`, whatever the platform: the rules below match on it.
const { posix } = path;
const fromRoot = (file) => path.relative(root, file).split(path.sep).join('/');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SCOPE = '@matatbread/';
const PLUGIN_API = '@matatbread/matbot-plugin-api';
const CORE = '@matatbread/matbot-core';
const DISPOSITIONS = ['standard', 'optional', 'example'];

function workspaceDirs() {
  const block = readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8').match(/^packages:\n((?:\s+-.*\n)+)/m);
  const globs = [...block[1].matchAll(/-\s+'([^']+)'/g)].map((m) => m[1]);
  const dirs = [];
  for (const g of globs) {
    let level = [''];
    for (const part of g.split('/')) {
      level = level.flatMap((base) => part === '*'
        ? readdirSync(path.join(root, base), { withFileTypes: true })
          .filter((e) => e.isDirectory() && e.name !== 'node_modules').map((e) => posix.join(base, e.name))
        : [posix.join(base, part)]);
    }
    dirs.push(...level.filter((d) => existsSync(path.join(root, d, 'package.json'))));
  }
  return [...new Set(dirs)];
}

function kindOf(dir, pkg) {
  if (pkg.name === PLUGIN_API) return 'plugin-api';
  if (pkg.name === CORE) return 'core';
  if (dir.startsWith('host-')) return 'host';
  if (dir.startsWith('apps/')) return 'app';
  if (dir.startsWith('examples/')) return 'example';
  if (runtimesOf(pkg) !== undefined) return 'plugin';
  return 'library';
}

const packages = workspaceDirs().map((dir) => {
  const pkg = JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
  return { dir, name: pkg.name, pkg, kind: kindOf(dir, pkg) };
});
const byName = new Map(packages.map((p) => [p.name, p]));
const nested = new Set(packages.map((p) => p.dir));

const isTest = (rel) => /(^|\/)test\//.test(rel) || /\.test\.[cm]?[jt]sx?$/.test(rel);

function sources(dir, all = false) {
  const out = [];
  for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = posix.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', 'dist', '.data', '.plugins'].includes(e.name) || nested.has(rel)) continue;
      out.push(...sources(rel, all));
    } else if (/\.(ts|tsx|js|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts') && (all || !isTest(rel))) {
      out.push(rel);
    }
  }
  return out;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const STATEMENT = /\b(import|export)\s+(type\s+)?([\w*\s{},$]*?)\s*from\s*['"]([^'"]+)['"]/g;
const BARE = /\bimport\s*(?:\(\s*)?['"]([^'"]+)['"]/g;

function parseNames(clause) {
  const names = [];
  const braces = clause.match(/\{([^}]*)\}/);
  if (braces) {
    for (let part of braces[1].split(',')) {
      part = part.trim().replace(/^type\s+/, '');
      if (!part) continue;
      const [orig, alias] = part.split(/\s+as\s+/);
      names.push({ orig: orig.trim(), local: (alias ?? orig).trim() });
    }
  }
  const rest = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
  if (/^\*/.test(rest)) names.push({ orig: '*', local: rest.replace(/^\*\s*(as\s+)?/, '') || '*' });
  else if (rest && rest !== 'type') names.push({ orig: 'default', local: rest });
  return names;
}

function statements(file) {
  const src = stripComments(readFileSync(path.join(root, file), 'utf8'));
  const out = [];
  for (const m of src.matchAll(STATEMENT)) {
    out.push({ verb: m[1], typeOnly: Boolean(m[2]), names: parseNames(m[3]), spec: m[4] });
  }
  for (const m of src.matchAll(BARE)) out.push({ verb: 'import', typeOnly: false, names: [], spec: m[1] });
  return out;
}

function target(spec) {
  if (!spec.startsWith(SCOPE)) return null;
  const owner = [...byName.keys()].filter((n) => spec === n || spec.startsWith(n + '/'))
    .sort((a, b) => b.length - a.length)[0];
  if (!owner) return null;
  return { pkg: byName.get(owner), subpath: spec.slice(owner.length) || '.' };
}

function resolveRelative(fromFile, spec) {
  const base = posix.join(posix.dirname(fromFile), spec);
  for (const c of [base.replace(/\.js$/, '.ts'), base + '.ts', posix.join(base, 'index.ts'), base]) {
    if (existsSync(path.join(root, c)) && statSync(path.join(root, c)).isFile()) return c;
  }
  return null;
}

const exportCache = new Map();
// name -> { file } where it is declared, or { external: spec } where it comes from another package.
function exportsOf(file, seen = new Set()) {
  if (exportCache.has(file)) return exportCache.get(file);
  if (seen.has(file)) return new Map();
  seen.add(file);
  const src = stripComments(readFileSync(path.join(root, file), 'utf8'));
  const out = new Map();
  const declared = /^\s*export\s+(?:declare\s+)?(?:default\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|const|let|var|class|enum|interface|type|namespace)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of src.matchAll(declared)) out.set(m[1], { file });
  const imported = new Map();
  for (const s of statements(file)) {
    if (s.verb === 'import') for (const n of s.names) imported.set(n.local, { spec: s.spec, orig: n.orig });
  }
  for (const m of src.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}\s*(?:from\s*['"]([^'"]+)['"])?/g)) {
    const spec = m[2];
    const inner = spec?.startsWith('.') ? exportsOf(resolveRelative(file, spec) ?? file, seen) : null;
    for (const { orig, local } of parseNames(`{${m[1]}}`)) {
      if (spec && !spec.startsWith('.')) { out.set(local, { external: spec }); continue; }
      if (inner) { out.set(local, inner.get(orig) ?? { file }); continue; }
      const via = imported.get(orig);
      if (via && !via.spec.startsWith('.')) out.set(local, { external: via.spec });
      else if (via) out.set(local, exportsOf(resolveRelative(file, via.spec) ?? file, seen).get(via.orig) ?? { file });
      else out.set(local, { file });
    }
  }
  for (const m of src.matchAll(/\bexport\s+(?:type\s+)?\*\s*(as\s+(\w+)\s+)?from\s*['"]([^'"]+)['"]/g)) {
    const [, asClause, ns, spec] = m;
    if (asClause) { out.set(ns, spec.startsWith('.') ? { file } : { external: spec }); continue; }
    if (!spec.startsWith('.')) { out.set(`* from ${spec}`, { external: spec }); continue; }
    const tgt = resolveRelative(file, spec);
    if (tgt) for (const [k, v] of exportsOf(tgt, seen)) if (k !== 'default' && !out.has(k)) out.set(k, v);
  }
  exportCache.set(file, out);
  return out;
}

function entryFile(p, subpath) {
  const exp = p.pkg.exports;
  const key = subpath === '.' ? '.' : '.' + subpath;
  const rel = typeof exp === 'string' && key === '.' ? exp : exp?.[key];
  const file = typeof rel === 'string' ? rel : rel?.import ?? rel?.default;
  return file ? posix.join(p.dir, file) : null;
}

// ---- gather every cross-package import ----
const edges = [];
const used = new Map();
for (const p of packages) {
  for (const file of sources(p.dir, true)) {
    for (const s of statements(file)) {
      const t = target(s.spec);
      if (!t || t.pkg === p) continue;
      if (!isTest(file)) edges.push({ from: p, file, ...s, to: t.pkg, subpath: t.subpath });
      if (s.verb === 'export') continue;
      const key = `${t.pkg.name}${t.subpath === '.' ? '' : t.subpath}`;
      if (!used.has(key)) used.set(key, new Map());
      for (const n of s.names) {
        const u = used.get(key);
        if (!u.has(n.orig)) u.set(n.orig, { outside: false });
        if (!isTest(file)) u.get(n.orig).outside = true;
      }
    }
  }
}

const coreRoot = entryFile(byName.get(CORE), '.');
const definedIn = (name) => {
  const all = exportsOf(coreRoot);
  const d = all.get(name);
  if (d) return d.external ? `re-exported from ${d.external}` : d.file;
  const star = [...all.keys()].filter((k) => k.startsWith('* from ')).map((k) => k.slice(7));
  return star.length ? `re-exported from ${star.join(' or ')}` : 'not exported by core';
};

// ---- the rules ----
const rules = [
  {
    id: 'plugin-api-imports-core',
    why: 'plugin-api describes the machine and never imports its implementation',
    check: () => edges.filter((e) => e.from.kind === 'plugin-api' && e.to.kind === 'core')
      .map((e) => `${e.file}: imports '${e.spec}'`),
  },
  {
    id: 'plugin-imports-embedder-package',
    why: 'host-* are for whoever stands a machine up; a plugin needing one is doing a host\'s job',
    check: () => edges.filter((e) => ['plugin', 'library'].includes(e.from.kind) && e.to.kind === 'host')
      .map((e) => `${e.file}: imports '${e.spec}'`),
  },
  {
    id: 'invalid-disposition',
    why: `matbotDisposition is one of ${DISPOSITIONS.join(', ')}, and only a plugin carries it`,
    check: () => packages.filter((p) => p.pkg.matbotDisposition !== undefined
      && (p.kind !== 'plugin' || !DISPOSITIONS.includes(p.pkg.matbotDisposition)))
      .map((p) => `${p.dir}: matbotDisposition ${JSON.stringify(p.pkg.matbotDisposition)} on a ${p.kind}`),
  },
  {
    id: 'plugin-without-disposition',
    why: 'every plugin in this repo says what it is for: standard, optional or example',
    check: () => packages.filter((p) => p.kind === 'plugin' && p.pkg.matbotDisposition === undefined).map((p) => p.dir),
  },
  {
    id: 'plugin-keywords',
    why: 'matbot-plugin-node and matbot-plugin-browser are what make a package a plugin, and verdaccio finds it by its description ending with "keywords:" and each',
    check: () => packages.flatMap((p) => {
      const { description = '', matbotRuntime } = p.pkg;
      const text = searchText(runtimesOf(p.pkg) ?? []);
      return [
        ...(matbotRuntime !== undefined ? [`${p.dir}: matbotRuntime is no longer read`] : []),
        ...(withoutSearchText(description) + text !== description ? [`${p.dir}: its description must end "${text}"`] : []),
        // What npmjs keeps of a description in its search results, which verdaccio passes on.
        ...(text !== '' && description.length > 255 ? [`${p.dir}: its description is ${description.length} characters, over 255`] : []),
      ];
    }),
  },
  {
    id: 'readme-plugin-table-stale',
    why: 'the README\'s plugin table is generated from each package.json: run node scripts/plugin-table.mjs',
    check: () => { const r = regenerated(); return !r ? ['README.md: no plugin-table markers'] : r.next !== r.text ? ['README.md'] : []; },
  },
  {
    id: 'plugin-readme-header-stale',
    why: 'each plugin README opens with a header generated from its package.json: run node scripts/plugin-table.mjs',
    check: () => regeneratedHeaders().flatMap((h) => h.problem ? [`${fromRoot(h.file)}: ${h.problem}`]
      : h.next !== h.text ? [fromRoot(h.file)] : []),
  },
  {
    id: 'plugin-depends-on-core',
    why: 'a plugin needs plugin-api alone; core may be a devDependency, for tests that assemble a machine',
    check: () => packages.filter((p) => p.kind === 'plugin').flatMap((p) => {
      const fields = ['dependencies', 'peerDependencies', 'optionalDependencies'].filter((f) => p.pkg[f]?.[CORE]);
      return fields.length ? [`${p.dir}/package.json: ${fields.join(', ')}`] : [];
    }),
  },
  {
    id: 'plugin-imports-core',
    why: 'no plugin imports core; what a plugin needs from it belongs in plugin-api or on the machine',
    check: () => edges.filter((e) => ['plugin', 'library'].includes(e.from.kind) && e.to.kind === 'core')
      .flatMap((e) => (e.names.length ? e.names : [{ orig: '(module)' }]).map((n) =>
        `${e.file}: ${n.orig} from '${e.spec}'` + (e.subpath === '.' ? ` — ${definedIn(n.orig)}` : ''))),
  },
  {
    id: 'cross-package-reexport',
    why: 'one import path per name: no package re-exports another package\'s API',
    check: () => edges.filter((e) => e.verb === 'export')
      .map((e) => `${e.file}: re-exports ${e.names.map((n) => n.orig).join(', ') || '*'} from '${e.spec}'`),
  },
  {
    id: 'standard-depends-on-nonstandard',
    why: 'a standard plugin cannot need an optional or example one to load',
    check: () => packages.filter((p) => p.pkg.matbotDisposition === 'standard').flatMap((p) =>
      Object.keys({ ...p.pkg.dependencies, ...p.pkg.peerDependencies }).flatMap((dep) => {
        const d = byName.get(dep)?.pkg.matbotDisposition;
        return d && d !== 'standard' ? [`${p.dir}: depends on ${dep} (${d})`] : [];
      })),
  },
];

// ---- report ----
let failed = false;
for (const r of rules) {
  const found = r.check();
  const fails = found.length > 0;
  failed ||= fails;
  const state = fails ? 'FAIL' : 'ok';
  console.log(`${state.padEnd(7)} ${r.id}${found.length ? ` (${found.length})` : ''}`);
  if (found.length) {
    console.log(`        ${r.why}`);
    for (const f of found) console.log(`        ${f}`);
  }
}

// plugin-api is left out: its root's audience is every plugin author, so what this repo leaves unused says
// nothing about it. An embedder-facing root's audience is this repo's hosts and apps.
const roots = packages.filter((p) => ['core', 'host'].includes(p.kind));
console.log('\nreport  root exports used by nothing outside their package and its tests (A4)');
for (const p of roots) {
  const entry = entryFile(p, '.');
  if (!entry) continue;
  const u = used.get(p.name) ?? new Map();
  if (u.get('*')?.outside) continue;
  const own = [...exportsOf(entry)].filter(([, d]) => !d.external);
  const unused = own.filter(([name]) => !u.get(name)?.outside).map(([n]) => n);
  const tests = unused.filter((n) => u.has(n));
  const none = unused.filter((n) => !u.has(n));
  console.log(`        ${p.name}: ${unused.length} of its own ${own.length}`);
  if (tests.length) console.log(`          tests only: ${tests.sort().join(', ')}`);
  if (none.length) console.log(`          nothing:    ${none.sort().join(', ')}`);
}

if (failed) process.exit(1);
