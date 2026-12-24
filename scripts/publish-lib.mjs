// The decisions publish.mjs makes, kept free of the registry, pnpm and git so they can be tested
// against fixtures. Everything here takes plain values (or a directory to read) and returns a verdict.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// ── target registry ──────────────────────────────────────────────────────────

export const NPMJS = 'https://registry.npmjs.org';

export function parseRegistry(value) {
  if (!/^https?:\/\//.test(value ?? '') || !URL.canParse(value)) throw new Error(`--registry needs an http(s) URL, got ${value ?? 'nothing'}`);
  return value.replace(/\/+$/, '');
}

// Both names, always: npm and changesets read only `npm_config_registry`, pnpm only `pnpm_config_registry`.
// Setting one alone checks one registry and publishes to another. Any other casing the caller has is dropped.
export function registryEnv(env, registry) {
  const rest = Object.entries(env).filter(([k]) => !/^p?npm_config_registry$/i.test(k));
  return { ...Object.fromEntries(rest), npm_config_registry: `${registry}/`, pnpm_config_registry: `${registry}/` };
}

// ── tests ────────────────────────────────────────────────────────────────────

// The tests a run skipped, from node's spec reporter: one line per reason, with how many gave it.
export function skippedTests(output) {
  const byReason = new Map();
  for (const [, reason] of output.matchAll(/^\s*﹣ .* \([\d.]+ms\) # (.+?)\s*$/gm)) {
    const why = reason === 'SKIP' ? 'no reason given' : reason;
    byReason.set(why, (byReason.get(why) ?? 0) + 1);
  }
  return [...byReason].map(([why, n]) => `${n}: ${why}`);
}

// ── versions ─────────────────────────────────────────────────────────────────

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(v) {
  const m = SEMVER.exec(v);
  if (!m) return null;
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

// Semver precedence, prereleases included: 1.0.0-rc.1 < 1.0.0, numeric identifiers compare
// numerically and sort below alphanumeric ones. Unparseable versions sort below everything, so a
// junk entry on npm can never make a real local version look BEHIND.
export function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  if (!pa.pre.length || !pb.pre.length) return pa.pre.length === pb.pre.length ? 0 : pa.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1; continue; }
    if (nx !== ny) return nx ? -1 : 1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function highestVersion(versions) {
  let best;
  for (const v of versions) if (best === undefined || compareVersions(v, best) > 0) best = v;
  return best;
}

// The next patch above `version` that npm has not already had. Taken versions include unpublished
// ones — npm never lets a number be reused, which is the collision 0.4.14 hit.
export function nextFreePatch(version, taken) {
  const p = parseVersion(version);
  if (!p) return null;
  let [major, minor, patch] = p.core;
  const all = new Set(taken);
  do patch++; while (all.has(`${major}.${minor}.${patch}`));
  return `${major}.${minor}.${patch}`;
}

// ── release version ──────────────────────────────────────────────────────────

// One version per release. The harness (core, plugin-api and the apps) always sits at it, and every
// package being released — anything whose current contents npm does not have — is moved to it, so
// the number a package carries says which release last changed it. Unchanged packages keep theirs.
//
// The release version is what the REGISTRY makes necessary, not the highest number anyone wrote: the
// lowest version every releasing package can take. A changed package needs a patch above anything npm
// has had for it; an unchanged harness member needs only what npm already has. A patch bump written on
// top of that is pulled back down — otherwise `changeset version`, run over a tree already aligned to
// 0.4.15, bumps each named package to 0.4.16 from its own number and drags the whole harness past a
// release that never shipped. A jump in major or minor is a decision, not an increment, and is kept.
//
// `pkgs` are `{ name, version }`; `differs` the names whose contents are not on npm; `taken` maps a
// name to every version npm has had for it.
export function planRelease(pkgs, harness, differs, taken) {
  const releasing = pkgs.filter(p => harness.includes(p.name) || differs.has(p.name));
  if (!releasing.length) return { version: undefined, moves: [] };

  const lowest = p => {
    const versions = taken.get(p.name) ?? [];
    const highest = highestVersion(versions);
    // A package npm has never had sets no floor: its written number is `changeset version`'s patch bump.
    if (highest === undefined) return undefined;
    return differs.has(p.name) ? nextFreePatch(highest, versions) : highest;
  };
  const written = highestVersion(releasing.map(p => p.version));
  let version = highestVersion(releasing.map(lowest).filter(v => v !== undefined)) ?? written;
  const [wm, wn] = parseVersion(written)?.core ?? [];
  const [vm, vn] = parseVersion(version)?.core ?? [];
  // The jump is the minor, not the patch written on top of it: 0.5.0 bumped to 0.5.1 before 0.5.0 shipped
  // is still 0.5.0.
  if (wm > vm || (wm === vm && wn > vn)) version = `${wm}.${wn}.0`;

  const blocks = (p, v) => {
    const versions = taken.get(p.name) ?? [];
    if (p.version === v && !differs.has(p.name)) return false;
    const highest = highestVersion(versions);
    return versions.includes(v) || (highest !== undefined && compareVersions(v, highest) < 0);
  };
  while (releasing.some(p => blocks(p, version))) version = nextFreePatch(version, []);

  const moves = releasing.filter(p => p.version !== version).map(p => ({ name: p.name, from: p.version, to: version }));
  return { version, moves };
}

// A changesets CHANGELOG: `# name`, then `## <version>` sections newest first. Only a TOP section headed
// `from` is touched; anything else is returned unchanged.
export function renameTopSection(text, from, to) {
  const headings = [...text.matchAll(/^## (\S+)[ \t]*$/gm)];
  const top = headings[0];
  if (!top || top[1] !== from) return text;
  const existing = headings.find(h => h[1] === to);
  if (!existing) return text.replace(top[0], `## ${to}`);
  const bodyEnd = headings[1]?.index ?? text.length;
  const body = text.slice(top.index + top[0].length, bodyEnd).replace(/^\n+|\n+$/g, '');
  const without = text.slice(0, top.index) + text.slice(bodyEnd);
  const at = without.indexOf(existing[0]) + existing[0].length;
  return `${without.slice(0, at)}\n\n${body}${without.slice(at)}`;
}

// ── contents ─────────────────────────────────────────────────────────────────

// An unpacked tarball as path → bytes, posix-separated so npm's and pnpm's trees key identically.
export function readTree(dir) {
  const out = new Map();
  const walk = rel => {
    for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile()) out.set(child, readFileSync(path.join(dir, child)));
    }
  };
  walk('');
  return out;
}

// ── publish guard ────────────────────────────────────────────────────────────

// Every publishable package refuses `pnpm publish` / `changeset publish` unless publish.mjs is the
// caller, since those skip every check here. `prepublishOnly` runs only when publishing from source —
// never for a consumer installing the tarball, and not for `pnpm pack` — so it costs nothing downstream.
export const PUBLISH_GUARD_ENV = 'MATBOT_PUBLISH_ALL';
export const PUBLISH_GUARD = `node -e "process.env.${PUBLISH_GUARD_ENV} || (console.error('Refused: publish with pnpm publish-all from the repo root. It checks versions, contents and the web bundle first.'), process.exit(1))"`;

// Adding the guard must not make every package differ from npm, or installing it would force a release
// of all of them. So this exact script is invisible to the content comparison; any OTHER
// prepublishOnly is a real change.
function withoutGuard(manifest) {
  if (manifest?.scripts?.prepublishOnly !== PUBLISH_GUARD) return manifest;
  const { prepublishOnly: _, ...scripts } = manifest.scripts;
  const { scripts: __, ...rest } = manifest;
  return Object.keys(scripts).length ? { ...rest, scripts } : rest;
}

// The manifest with the guard installed. A package with its own prepublishOnly is left alone, and so
// keeps failing the check, rather than having its script silently replaced.
export function addGuard(text) {
  const manifest = JSON.parse(text);
  if (manifest.scripts?.prepublishOnly !== undefined) return text;
  manifest.scripts = { ...manifest.scripts, prepublishOnly: PUBLISH_GUARD };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

const DEP_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies'];

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}

// 'same', 'ranges' (only the version ranges of existing dependencies moved — a sibling was bumped,
// the code is identical) or 'changed'. Adding or dropping a dependency is 'changed': that alters
// what the package can import, not just which copy it resolves.
export function classifyManifestChange(localText, npmText) {
  let local, npm;
  try { local = withoutGuard(JSON.parse(localText)); npm = withoutGuard(JSON.parse(npmText)); } catch { return localText === npmText ? 'same' : 'changed'; }
  if (JSON.stringify(canonical(local)) === JSON.stringify(canonical(npm))) return 'same';
  const blank = m => {
    const copy = { ...m };
    for (const f of DEP_FIELDS) if (copy[f] && typeof copy[f] === 'object') copy[f] = Object.fromEntries(Object.keys(copy[f]).map(k => [k, '']));
    return JSON.stringify(canonical(copy));
  };
  return blank(local) === blank(npm) ? 'ranges' : 'changed';
}

export function rangeChanges(localText, npmText) {
  const local = JSON.parse(localText), npm = JSON.parse(npmText), out = new Set();
  for (const f of DEP_FIELDS) {
    for (const [dep, range] of Object.entries(local[f] ?? {})) {
      const before = npm[f]?.[dep];
      if (before !== undefined && before !== range) out.add(`${dep} ${before} → ${range}`);
    }
  }
  return [...out];
}

// Whether `range` admits `version`, for the ranges a workspace publishes: `^`, `~` or an exact x.y.z. Any
// other range is taken to admit it: this decides only whether a range is known NOT to.
export function admits(range, version) {
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  const r = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  if (!v || !r) return true;
  const [ma, mi, pa] = v.slice(1).map(Number), [op] = [r[1]], [rma, rmi, rpa] = r.slice(2).map(Number);
  const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (cmp([ma, mi, pa], [rma, rmi, rpa]) < 0) return false;
  if (op === '') return cmp([ma, mi, pa], [rma, rmi, rpa]) === 0;
  if (op === '~' || (rma === 0 && rmi !== 0)) return ma === rma && mi === rmi;
  if (rma === 0) return ma === 0 && mi === 0 && pa === rpa;
  return ma === rma;
}

// The ranges npm holds that refuse the version this release depends on. A sibling's minor on 0.x does this
// (`^0.6.0` refuses 0.7.0): the copy on npm then cannot be installed beside the release, however identical
// its code, so it must be published again. The local range is `workspace:^` as pnpm packs it, `^<version>`.
export function excludedRanges(localText, npmText) {
  const local = JSON.parse(localText), npm = JSON.parse(npmText), out = [];
  // devDependencies are not installed with the package, so a refusal there breaks nothing.
  for (const f of DEP_FIELDS.filter(f => f !== 'devDependencies')) {
    for (const [dep, range] of Object.entries(local[f] ?? {})) {
      const before = npm[f]?.[dep];
      const wants = /^[~^]?(\d+\.\d+\.\d+)$/.exec(range)?.[1];
      if (before !== undefined && wants !== undefined && !admits(before, wants)) out.push(`${f}.${dep} ${before} refuses ${wants}`);
    }
  }
  return out;
}

// The top-level manifest keys whose values differ, dotted one level into dependency fields so a
// STALE report says `dependencies.@x/c` rather than just "package.json".
export function manifestKeysChanged(localText, npmText) {
  const local = withoutGuard(JSON.parse(localText)), npm = withoutGuard(JSON.parse(npmText)), out = [];
  for (const key of [...new Set([...Object.keys(local), ...Object.keys(npm)])].sort()) {
    const a = canonical(local[key]), b = canonical(npm[key]);
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (DEP_FIELDS.includes(key) && a && b && typeof a === 'object' && typeof b === 'object') {
      for (const dep of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        if (!(dep in a) || !(dep in b)) out.push(`${key}.${dep} ${dep in a ? 'added' : 'removed'}`);
      }
    } else out.push(key);
  }
  return out;
}

// Compares two unpacked trees file by file. Tarball hashes are useless for this: compression level
// and mtimes change them when every file is identical.
export function diffTrees(local, npm) {
  const changed = [], onlyLocal = [], onlyNpm = [];
  let manifest = 'same', ranges = [], manifestKeys = [];
  for (const [file, bytes] of local) {
    const other = npm.get(file);
    if (!other) { onlyLocal.push(file); continue; }
    if (file === 'package.json') {
      const [l, n] = [bytes.toString('utf8'), other.toString('utf8')];
      manifest = classifyManifestChange(l, n);
      if (manifest === 'ranges') {
        ranges = rangeChanges(l, n);
        const refused = excludedRanges(l, n);
        if (refused.length) { manifest = 'changed'; changed.push(file); manifestKeys = refused; }
      } else if (manifest === 'changed') {
        changed.push(file);
        try { manifestKeys = manifestKeysChanged(l, n); } catch { /* unparseable: the file name is all there is to say */ }
      }
    } else if (!bytes.equals(other)) changed.push(file);
  }
  for (const file of npm.keys()) if (!local.has(file)) onlyNpm.push(file);
  const status = changed.length || onlyLocal.length || onlyNpm.length ? 'stale' : manifest === 'ranges' ? 'ranges' : 'same';
  return { status, changed: changed.sort(), onlyLocal: onlyLocal.sort(), onlyNpm: onlyNpm.sort(), ranges, manifestKeys };
}

// ── changesets ───────────────────────────────────────────────────────────────

// The frontmatter of a changeset: `"@scope/name": patch` per line between two `---` fences.
export function parseChangeset(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const releases = new Map();
  if (!m) return releases;
  for (const line of m[1].split(/\r?\n/)) {
    const entry = /^\s*["']?([^"':]+(?::[^"':]+)?)["']?\s*:\s*(major|minor|patch|none)\s*$/.exec(line);
    if (entry) releases.set(entry[1].trim(), entry[2]);
  }
  return releases;
}

// `differs` is every package whose current contents are NOT on npm (missing version or stale).
// A changeset naming only packages outside it would bump them for nothing.
export function classifyChangeset(releases, differs) {
  const pending = [...releases.keys()].filter(n => differs.has(n));
  const needlessMinor = [...releases].filter(([n, bump]) => (bump === 'minor' || bump === 'major') && !differs.has(n)).map(([n]) => n);
  return { status: pending.length ? 'pending' : 'redundant', pending, needlessMinor };
}

// ── publish errors ───────────────────────────────────────────────────────────

// npm refuses these only when the version was already written — by this run, a moment ago — so
// they are proof of a landing that the CDN has not caught up with, not a failure.
const PUBLISH_CONFLICT = /EPUBLISHCONFLICT|previously (been )?staged|cannot publish over|\bE409\b|409 Conflict/i;

export function isPublishConflict(output) {
  return PUBLISH_CONFLICT.test(output);
}

// ── concurrency ──────────────────────────────────────────────────────────────

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
