// Which copy of `plugin-api` and `core` each module that imports them was given, kept by singleton-hooks.js as
// it resolves the import: what was loaded, where asking a resolver only says what would be. One entry per
// importing file, so a file imported again (a reload) after its copy was replaced says what it has now.
import { readFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The directory, name and version of the package `file` is in: the nearest package.json that names one. */
export function packageOf(file, name) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (name === undefined ? typeof pkg.name === 'string' : pkg.name === name) return { dir, name: pkg.name, version: String(pkg.version) };
    } catch { /* no package.json here, keep walking up */ }
    if (dirname(dir) === dir) return undefined;
  }
}

let hostDirs;   // package → the host's own directory; undefined until the hook is registered
const copies = new Map();

export function startImportRecord(dirs) { hostDirs = dirs; }

/** `redirected`: the import was given the host's copy instead of the one at `file`. */
export function recordImport(name, file, parentURL, redirected) {
  if (hostDirs === undefined || parentURL === undefined || !parentURL.startsWith('file:')) return;
  const importer = fileURLToPath(parentURL);
  const key = `${name}\0${importer}`;
  const own = hostDirs[name];
  if (own === undefined || file.startsWith(own + sep)) { copies.delete(key); return; }
  const at = packageOf(file, name);
  if (at !== undefined) copies.set(key, { package: name, dir: at.dir, version: at.version, importer, redirected });
}

/** Every import given, or redirected from, a copy other than the host's; undefined where no hook records them. */
export function importedCopies() { return hostDirs === undefined ? undefined : [...copies.values()]; }
