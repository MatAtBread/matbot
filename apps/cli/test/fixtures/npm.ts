import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

// npm as a file to execute and the arguments to give it. On Windows `npm` is a `.cmd` shim, which Node runs only
// through a shell, and a shell splits a path with a space in it; npm's own script, beside node, runs as is.
const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

export function npm(args: readonly string[]): [string, string[]] {
  return process.platform === 'win32' && existsSync(cli) ? [process.execPath, [cli, ...args]] : ['npm', [...args]];
}

// `pnpm pack` of the package in `cwd` into `dest`, answering its JSON. pnpm is a `.cmd` shim on Windows too, and may be
// installed anywhere, so there it does go through a shell, with the one path quoted.
export async function pnpmPack(cwd: string, dest: string): Promise<string> {
  const run = promisify(execFile);
  const { stdout } = process.platform === 'win32'
    ? await run(`pnpm pack --json --pack-destination "${dest}"`, [], { cwd, shell: true })
    : await run('pnpm', ['pack', '--json', '--pack-destination', dest], { cwd });
  return stdout;
}
