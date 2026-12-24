import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPluginTool } from '@matatbread/matbot-core';
import type { ToolContext } from '@matatbread/matbot-plugin-api';
import { cliPlugins } from '../src/plugins/cli-plugins.js';

// `discover_local` answers "is this already configured?", and it used to answer it by string-matching the
// path form it had just built (`./plugins/foo`) against the `plugins:` list. Once `plugin add` began
// recording the canonical package NAME, a plugin that was both configured and loaded started reporting
// `configuredVia: null` — the report contradicting the running process. The same blindness covered an
// absolute path or a `file:` URL naming the very same directory.
//
// A specifier is not an identity. What follows fixes the config entry, not the plugin, and expects the
// answer never to change.

const NAME = '@fixture/matbot-discoverable';

async function project(entry: string): Promise<{ configPath: string; dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-discover-'));
  const pluginDir = join(dir, 'plugins', 'discoverable');
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, 'package.json'), JSON.stringify({
    name: NAME, version: '1.0.0', type: 'module', keywords: ['matbot-plugin-node'],
    exports: { '.': './index.ts' },
    // The pre-filter: a package that declares plugin-api is a candidate. Not imported by the fixture, so
    // nothing has to resolve for the discovery walk to import it.
    peerDependencies: { '@matatbread/matbot-plugin-api': '*' },
  }));
  await writeFile(join(pluginDir, 'index.ts'), `export const plugin = { apiVersion: '1.0' };\n`);

  const configPath = join(dir, 'matbot.yaml');
  await writeFile(configPath, `plugins:\n  - ${entry}\n\nproviders: {}\n`);
  return { configPath, dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Drive the real tool — the config file is all `discover_local` needs, and it is handed over at build. */
async function discover(configPath: string): Promise<Array<{ name: string; specifier: string; configuredVia: string | null }>> {
  const ctx = {} as unknown as ToolContext;
  for await (const ev of createPluginTool(cliPlugins(configPath)).executor.execute({ action: 'discover_local' }, ctx)) {
    if (ev.type === 'result') return ev.value as never;
    if (ev.type === 'error') throw new Error(ev.message);
  }
  throw new Error('discover_local yielded no result');
}

test('a plugin is reported configured however its config entry names it', async () => {
  const cases: Array<[string, (dir: string) => string]> = [
    ['the path discovery builds',   () => './plugins/discoverable'],
    ['the canonical package name',  () => NAME],                          // what `plugin add` now records
    ['an absolute path',            dir => join(dir, 'plugins', 'discoverable')],
    ['a file: URL',                 dir => pathToFileURL(join(dir, 'plugins', 'discoverable')).href],
  ];

  for (const [why, entryFor] of cases) {
    const { configPath, dir, cleanup } = await project('PLACEHOLDER');
    try {
      await writeFile(configPath, `plugins:\n  - ${entryFor(dir)}\n\nproviders: {}\n`);
      const found = await discover(configPath);
      const mine  = found.find(p => p.name === NAME);
      assert.ok(mine, `the fixture must be discovered (${why})`);
      assert.equal(mine.configuredVia, 'plugins', `configured via ${why}, but reported ${String(mine.configuredVia)}`);
    } finally {
      await cleanup();
    }
  }
});

test('a plugin nothing configures is still reported as unconfigured', async () => {
  const { configPath, dir, cleanup } = await project('./plugins/something-else');
  try {
    const found = await discover(configPath);
    const mine  = found.find(p => p.name === NAME);
    assert.ok(mine, 'discovered');
    assert.equal(mine.configuredVia, null, 'a near-miss entry must not read as configured');
    assert.ok(!dir.includes('\0'));
  } finally {
    await cleanup();
  }
});

// What discovery offers is what a panel's Add or the model passes straight to `add`, so a local plugin is
// offered by the package name `add` would record, not by the path discovery walked to find it.
test('a local plugin is offered by its package name', async () => {
  const { configPath, cleanup } = await project('./plugins/something-else');
  try {
    const mine = (await discover(configPath)).find(p => p.name === NAME);
    assert.equal(mine?.specifier, NAME);
  } finally {
    await cleanup();
  }
});
