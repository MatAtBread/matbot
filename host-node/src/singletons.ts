// Detecting a second physical copy of a host singleton.
//
// `plugin-api` and `core` are shared across the plugin/host boundary, and a second copy is a different
// module object: separate module state, and `instanceof` false across the seam. matbot is deliberately
// hardened against that — state lives on `globalThis`, errors are brand-checked rather than
// `instanceof`'d (docs/duplicate-singletons.md) — so duplication degrades rather than corrupts. Which is
// exactly why this only REPORTS. Nothing here re-links anything: replacing a package-manager-installed
// directory with a symlink invites the next `install` to quietly undo it, and the failure being prevented
// is one the design already survives.
//
// The test is `realpath`, not path existence, because most of the paths that look like duplicates are not.
// The symlink farm under `.plugins/node_modules`, a compiled plugin's scaffold link, and a provisioned
// plugin dir all contain an entry named `@matatbread/matbot-plugin-api` that points AT the host's copy —
// so they collapse to the host's realpath and are silent. What survives the comparison is a genuinely
// separate directory, which in practice means one a package manager fetched from a registry.
//
// A copy of plugin-api whose imports singleton-hooks.js sends to the host's is never loaded, so it is no
// duplicate, with one exception still worth saying: a newer minor may export what the host's does not.

import { realpathSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { hostPackageDirFrom, hostOwnPackageDir } from './fetch/remote-cache.js';
import { redirectsCopy, minorOf } from './singleton-hooks.js';
import { importedCopies, packageOf } from './import-record.js';
import type { DuplicateSingleton } from '@matatbread/matbot-plugin-api';

const API = '@matatbread/matbot-plugin-api';
const SINGLETONS = [API, '@matatbread/matbot-core'];

function versionOf(dir: string): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' ? pkg.version : '?';
  } catch { return '?'; }
}

const realOrSelf = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

// The application's own dependencies are importers too, and the ones nobody configures: host-node, a storage
// backend and the bundled adapters each resolve the singletons from where the application's install put them,
// so a copy nested under one of them is found even when no loaded plugin leads there.
function appDependencyDirs(appDir: string): { label: string; dir: string }[] {
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(appDir, 'package.json'), 'utf8')) as
    { dependencies?: Record<string, string> };
  return Object.keys(dependencies).flatMap(name => {
    const dir = SINGLETONS.includes(name) ? undefined : hostPackageDirFrom(name, appDir);
    return dir === undefined ? [] : [{ label: name, dir }];
  });
}

/** The directory a `file:`-resolved plugin lives in; undefined for anything with no local location. */
function dirOfPlugin(resolvedUrl: string | undefined): string | undefined {
  if (resolvedUrl === undefined || !resolvedUrl.startsWith('file:')) return undefined;
  try { return path.dirname(fileURLToPath(resolvedUrl.split('?')[0]!)); } catch { return undefined; }
}

interface DuplicateOptions {
  configDir?: string;
  appDir?:    string;
  plugins:    readonly { name: string; resolvedUrl?: string | undefined }[];
}

interface Base { label: string; dir: string }
type Found = Map<string, DuplicateSingleton & { reachedFrom: string[] }>;

function add(found: Found, d: Omit<DuplicateSingleton, 'reachedFrom'>, from: string): void {
  const key = `${d.package}\0${d.dir}`;
  const existing = found.get(key);
  if (existing === undefined) found.set(key, { ...d, reachedFrom: [from] });
  else if (!existing.reachedFrom.includes(from)) existing.reachedFrom.push(from);
}

// Asks what each base WOULD resolve, not by walking the filesystem for candidate directories. A plugin whose
// imports the module hook serves (one fetched over http) resolves nothing here and is skipped: absence is not
// duplication.
function probe(found: Found, bases: readonly Base[], singletons: readonly string[]): void {
  for (const pkg of singletons) {
    const hostDir = hostOwnPackageDir(pkg);
    if (hostDir === undefined) continue;              // this host does not have it: nothing to duplicate
    const hostReal = realOrSelf(hostDir);
    for (const base of bases) {
      const dir = hostPackageDirFrom(pkg, base.dir);
      if (dir === undefined) continue;
      const real = realOrSelf(dir);
      if (real === hostReal) continue;               // a link to the host's copy, which is the point of it
      const hostVersion = versionOf(hostReal), version = versionOf(real);
      const redirected = pkg === API && redirectsCopy(real);
      if (redirected && minorOf(version) <= minorOf(hostVersion)) continue;
      add(found, { package: pkg, hostVersion, version, dir: real, ...(redirected ? { redirected } : {}) }, base.label);
    }
  }
}

/** What a host that registers no module hooks can say: nothing there records an import, so it asks what each
 *  place would resolve. Not of `core` from a plugin, which never imports it: a copy there is its tests'. */
export function probeSingletons(opts: DuplicateOptions): DuplicateSingleton[] {
  const found: Found = new Map();
  probe(found, opts.configDir !== undefined ? [{ label: `${path.basename(opts.configDir)}/`, dir: opts.configDir }] : [], SINGLETONS);
  probe(found, appBases(opts.appDir), SINGLETONS);
  probe(found, opts.plugins.flatMap(p => {
    const dir = dirOfPlugin(p.resolvedUrl);
    return dir === undefined ? [] : [{ label: p.name, dir }];
  }), [API]);
  return [...found.values()];
}

const appBases = (appDir: string | undefined): Base[] =>
  appDir === undefined ? [] : [{ label: 'the application', dir: appDir }, ...appDependencyDirs(appDir)];

/**
 * Report every second copy of a host singleton that something here imported, naming what imported it.
 *
 * The application at `appDir` (the directory of its package.json) and its dependencies are asked what they
 * would resolve as well, since `--version` reports them before anything of theirs is loaded. Where the module
 * hooks are not registered nothing records an import, and everything is asked (`probeSingletons`).
 */
export function findDuplicateSingletons(opts: DuplicateOptions): DuplicateSingleton[] {
  const imported = importedCopies();
  if (imported === undefined) return probeSingletons(opts);

  const found: Found = new Map();
  probe(found, appBases(opts.appDir), SINGLETONS);
  const pluginAt = new Map(opts.plugins.flatMap(p => {
    const dir = dirOfPlugin(p.resolvedUrl);
    const pkg = dir === undefined ? undefined : packageOf(path.join(dir, '_'));
    return pkg === undefined ? [] : [[realOrSelf(pkg.dir), p.name] as const];
  }));
  for (const copy of imported) {
    const hostDir = hostOwnPackageDir(copy.package);
    if (hostDir === undefined) continue;
    const hostReal = realOrSelf(hostDir), dir = realOrSelf(copy.dir);
    if (dir === hostReal) continue;
    const hostVersion = versionOf(hostReal);
    if (copy.redirected && minorOf(copy.version) <= minorOf(hostVersion)) continue;
    const importer = packageOf(copy.importer);
    add(found, { package: copy.package, hostVersion, version: copy.version, dir, ...(copy.redirected ? { redirected: true } : {}) },
      importer === undefined ? copy.importer : pluginAt.get(realOrSelf(importer.dir)) ?? importer.name);
  }
  return [...found.values()];
}

/** One line per duplicate, for a host that has somewhere to print it. */
export function describeDuplicateSingleton(d: DuplicateSingleton): string {
  if (d.redirected === true) {
    return `${d.reachedFrom.join(', ')} would resolve ${d.package} ${d.version} (${d.dir}), newer than this host's ` +
      `${d.hostVersion}, and is given the host's instead. If it fails on an export the host's does not have, update matbot.`;
  }
  return `Two copies of ${d.package} are in play: this host runs ${d.hostVersion}, and ${d.dir} holds ` +
    `${d.version} (reached from ${d.reachedFrom.join(', ')}). Survivable by design — singleton state lives on ` +
    `globalThis and errors are brand-checked, not \`instanceof\`'d — but they are separate module objects. ` +
    `Aligning that copy's version with the host's, or removing it, is what makes it one again.`;
}
