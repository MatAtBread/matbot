import type { Runtime }          from '@matatbread/matbot-core';
import { readFile }              from 'node:fs/promises';
import { fileURLToPath }         from 'node:url';
import { createRequire }         from 'node:module';
import path                      from 'node:path';

export function normalizeRuntimes(raw: unknown): Runtime[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((r): r is Runtime => r === 'node' || r === 'browser');
}

// Read a plugin's canonical package.json `name` by walking up from the specifier — the same boundary
// the node PluginResolver uses, so a declaration on the plugin (not an enclosing monorepo root) wins.
// file://, paths, and (once installed) bare npm names resolve; a remote github:/https URL does not
// (→ undefined; callers holding a fetched manifest read its name directly).
export async function nameFromSpecifier(specifier: string, projectDir: string): Promise<string | undefined> {
  let dir: string;
  if (specifier.startsWith('file://')) {
    dir = path.dirname(fileURLToPath((specifier.split('?')[0]) ?? specifier));
  } else if (specifier.startsWith('./') || specifier.startsWith('../') || path.isAbsolute(specifier)) {
    dir = path.resolve(projectDir, specifier);
  } else {
    try {
      dir = path.dirname(createRequire(path.join(projectDir, '_')).resolve(specifier));
    } catch {
      return undefined;
    }
  }
  while (true) {
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as { name?: string };
      if (pkg.name) return pkg.name;
    } catch { /* no package.json here, keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
