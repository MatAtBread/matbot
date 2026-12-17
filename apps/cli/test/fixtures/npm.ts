import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

// npm as a file to execute and the arguments to give it. On Windows `npm` is a `.cmd` shim, which Node runs only
// through a shell, and a shell splits a path with a space in it; npm's own script, beside node, runs as is.
const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

export function npm(args: readonly string[]): [string, string[]] {
  return process.platform === 'win32' && existsSync(cli) ? [process.execPath, [cli, ...args]] : ['npm', [...args]];
}
