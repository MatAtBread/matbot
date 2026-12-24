// What a page needs to run matbot, built from this checkout: matbot's modules type-stripped at build time,
// for src/page-loader.js to install. Not a bundler — it transforms nothing but types away, and each module
// stays a module of its own, wired up in the page by an import map.
//
//   node build.mjs            → dist/matbot-host-web.js: core, plugin-api and host-web, for a page to load
//                               with a <script> before its own modules (the CDN file)
//
// The web bundle's assemble.mjs builds matbot.html from the same functions, with its plugins and bootstrap.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runtimesOf, withoutSearchText } from '../plugin-api/src/runtimes.ts';

const localRequire = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '..');

// sucrase, which is pure JavaScript: no native binary, no postinstall. disableESTransforms and
// keepUnusedImports strip types ONLY — no `??`/`?.` down-levelling, no import elision — so the output is the
// source less its type syntax, as Node's own stripper leaves it.
export const stripTypes = (src, filePath) =>
  localRequire('sucrase').transform(src, { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true, filePath, preserveDynamicImport: true }).code;

export const idOf  = (abs) => '/' + path.relative(repoRoot, abs).split(path.sep).join('/');
const absOf = (id) => path.join(repoRoot, id);

// exports["."] may be a string or a condition/subpath map. Everything built here runs in a page, so a
// `browser` condition wins: it is how a dual-runtime package (frontend/web) names its browser entry while
// Node keeps resolving `import` to its server. Then import > default > first.
export function resolveExportsEntry(value) {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return undefined;
  if ('.' in value) return resolveExportsEntry(value['.']);
  for (const k of ['browser', 'import', 'default', ...Object.keys(value)]) if (k in value) return resolveExportsEntry(value[k]);
  return undefined;
}

// Every package in the checkout a page might import, by each name it exports (`@matatbread/matbot-core`,
// `@matatbread/matbot-plugin-api/storage-base`, …) → the module id of its source.
export async function buildNameMap() {
  const dirsAt = async (rel) => {
    try { return (await readdir(path.join(repoRoot, rel), { withFileTypes: true }))
      .filter(d => d.isDirectory()).map(d => path.join(rel, d.name)); }
    catch { return []; }
  };
  const plugins1 = await dirsAt('plugins');
  const plugins2 = (await Promise.all(plugins1.map(d => dirsAt(d)))).flat();
  const roots = ['core', 'plugin-api', 'host-web', ...plugins1, ...plugins2];

  const map = {};
  for (const rel of roots) {
    try {
      const pkg = JSON.parse(await readFile(path.join(repoRoot, rel, 'package.json'), 'utf8'));
      if (!pkg.name) continue;
      const exp = pkg.exports;
      const entries = (typeof exp === 'object' && exp !== null && !Array.isArray(exp)
                       && Object.keys(exp).some(k => k.startsWith('.')))
        ? Object.entries(exp)
        : [['.', exp]];
      for (const [sub, val] of entries) {
        const entry = resolveExportsEntry(val);
        if (typeof entry !== 'string' || entry.includes('dist/') || !/\.[cm]?[jt]s$/.test(entry)) continue;
        const spec = sub === '.' ? pkg.name : pkg.name + sub.slice(1);
        map[spec] = idOf(path.join(repoRoot, rel, entry));
      }
    } catch { /* no/invalid package.json */ }
  }
  return map;
}

/** A package's entry module id, with what its package.json says of it. */
export async function entryForPath(rel) {
  const dir = path.join(repoRoot, rel);
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  const entry = resolveExportsEntry(pkg.exports);
  if (typeof entry !== 'string') throw new Error(`No exports["."] for ${rel}`);
  const runtimes = runtimesOf(pkg);
  return { id: idOf(path.join(dir, entry)), name: pkg.name ?? rel, runtimes, description: pkg.description && withoutSearchText(pkg.description), version: pkg.version };
}

const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g;
const isRelative = (s) => s.startsWith('./') || s.startsWith('../');

function resolveRel(importerId, spec) {
  const parts = (importerId.slice(0, importerId.lastIndexOf('/')) + '/' + spec).split('/');
  const out   = [];
  for (const p of parts) { if (p === '' || p === '.') continue; if (p === '..') out.pop(); else out.push(p); }
  const id = '/' + out.join('/');
  return id.endsWith('.js') ? id.slice(0, -3) + '.ts' : id;
}

/**
 * The static import graph from `rootIds`: each module's raw source, and the package names it reached by
 * a bare import. A bare import of something outside the checkout is not followed.
 */
export async function collect(rootIds, nameMap) {
  const sources = {};
  const usedNames = {};
  const queue = [...rootIds];
  const seen = new Set();

  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);

    let src;
    try { src = await readFile(absOf(id), 'utf8'); }
    catch {
      // `./x.js` that really is a `.js` file
      const js = id.endsWith('.ts') ? id.slice(0, -3) + '.js' : undefined;
      try { if (js === undefined) throw 0; src = await readFile(absOf(js), 'utf8'); seen.add(js); }
      catch { console.warn(`[build] missing source: ${id}`); continue; }
      sources[js] = src;
      continue;
    }
    sources[id] = src;

    for (const m of src.matchAll(SPEC_RE)) {
      const spec = m[2];
      if (isRelative(spec)) {
        queue.push(resolveRel(id, spec));
      } else if (nameMap[spec] !== undefined) {
        usedNames[spec] = nameMap[spec];
        queue.push(nameMap[spec]);
      } else if (!spec.startsWith('node:') && !spec.includes(' ') && /^[@a-z]/.test(spec)) {
        console.warn(`[build] unknown bare import "${spec}" (from ${id}) — not inlined.`);
      }
    }
  }
  return { sources, usedNames };
}

/** The page loader's source, to inline after the modules it installs. */
export const pageLoader = () => readFile(path.join(here, 'src/page-loader.js'), 'utf8');

// What a page with matbot and nothing else imports: every export of the three packages, so an embedder's
// own module and a fetched plugin can name any of them.
const HOST_PACKAGES = ['@matatbread/matbot-core', '@matatbread/matbot-plugin-api', '@matatbread/matbot-host-web'];

export async function buildHostWeb(outFile = path.join(here, 'dist', 'matbot-host-web.js')) {
  const nameMap = await buildNameMap();
  const names = Object.keys(nameMap).filter(n => HOST_PACKAGES.some(p => n === p || n.startsWith(p + '/')));
  const { sources: raw } = await collect(names.map(n => nameMap[n]), nameMap);
  const sources = {};
  for (const [id, src] of Object.entries(raw)) sources[id] = id.endsWith('.ts') ? stripTypes(src, id) : src;
  const packageEntries = Object.fromEntries(names.map(n => [n, nameMap[n]]));
  const version = JSON.parse(await readFile(path.join(here, 'package.json'), 'utf8')).version;

  const js = `// matbot ${version}: @matatbread/matbot-core, -plugin-api and -host-web, for a page. Load it with a <script>\n` +
             `// before any module script; then import them by name. Built by host-web/build.mjs.\n` +
             `globalThis.__MB__ = ${JSON.stringify({ sources, packageEntries, version })};\n` +
             await pageLoader();
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, js, 'utf8');
  console.log(`[host-web] ${Object.keys(sources).length} modules, ${names.length} package names → ${outFile} (${(Buffer.byteLength(js) / 1e6).toFixed(2)} MB)`);
  return outFile;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await buildHostWeb(process.argv[2] !== undefined ? path.resolve(process.argv[2]) : undefined);
}
