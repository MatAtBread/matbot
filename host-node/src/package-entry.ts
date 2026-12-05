import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Where a package's code is, read the way Node will import it. Shared by plugin loading
// (plugin-members) and by PluginResolver.locate (plugin-resolver), which must agree: a specifier a plugin
// locates is the one the host would load.

/**
 * Given a package exports field (or any nested value), return the first
 * string entry point, preferring "import" > "default" > first value.
 */
function resolveExportsEntry(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  // Subpath map: { ".": ... } → unwrap the "." entry
  if ('.' in obj) return resolveExportsEntry(obj['.']);
  // Condition map: prefer import > default > first
  for (const key of ['import', 'default', ...Object.keys(obj)]) {
    if (key in obj) return resolveExportsEntry(obj[key]);
  }
  return undefined;
}

/** The import URL of a package directory: its `exports["."]` entry, else the directory itself. So config
 *  can name the package folder rather than a deep `src/` path. */
export async function packageEntry(dir: string): Promise<string> {
  try {
    const pkg  = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    const main = resolveExportsEntry(pkg['exports']);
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

