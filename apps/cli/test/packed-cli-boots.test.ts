import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DIR_LINK } from './fixtures/dir-link.ts';
import { npm } from './fixtures/npm.ts';

// What npm installs is what `files` lists, not this checkout. A module the loader imports but `files`
// leaves out works here and fails for every npm user at boot, which is how 0.4.9–0.4.16 shipped: their
// ts-hooks.js imported remote-loader.js, and the tarball has no remote-loader.js. So this boots the PACKED
// package — packed by npm itself, unpacked, and given this checkout's dependencies, which a tarball
// carries none of.
const cli = join(import.meta.dirname, '..');

test('the CLI as npm packs it boots', { timeout: 60_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'matbot-packed-'));
  try {
    const [file, args] = npm(['pack', '--json', '--pack-destination', dir]);
    const packed = JSON.parse(execFileSync(file, args, {
      cwd: cli, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    })) as { filename: string }[];
    // From the archive's own directory, by its bare name: GNU tar takes the `C:` of a Windows path for a remote host.
    execFileSync('tar', ['xzf', packed[0]!.filename], { cwd: dir });
    symlinkSync(join(cli, 'node_modules'), join(dir, 'package', 'node_modules'), DIR_LINK);
    const banner = execFileSync(process.execPath, [join(dir, 'package', 'bin.js'), '--version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.match(banner, /\d+\.\d+\.\d+/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
