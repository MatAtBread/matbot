import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { exportsEntry } from './fetch/package-exports.js';

// Where a package's code is, read the way Node will import it. Shared by plugin loading
// (createHost) and by PluginResolver.locate (plugin-resolver), which must agree: a specifier a plugin
// locates is the one the host would load.

/** The import URL of a package directory: its `exports["."]` entry, else the directory itself. So config
 *  can name the package folder rather than a deep `src/` path. */
export async function packageEntry(dir: string): Promise<string> {
  try {
    const pkg  = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const main = exportsEntry(pkg['exports']);
    if (typeof main === 'string') return pathToFileURL(path.resolve(dir, main)).href;
  } catch { /* no package.json or unparseable — import the directory */ }
  return pathToFileURL(dir).href;
}

/** The import URL of an installed package, resolved from each of `fromDirs` in turn; undefined when none
 *  has it on disk. */
export function installedEntry(spec: string, fromDirs: readonly string[]): string | undefined {
  for (const dir of fromDirs) {
    try { return pathToFileURL(createRequire(path.join(dir, '_')).resolve(spec)).href; } catch { /* try the next */ }
  }
  return undefined;
}

