import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { npm, pnpmPack } from './fixtures/npm.ts';

// What a user does: an empty directory, `npm i @matatbread/matbot-cli`, run it, and have the model add a plugin.
// Nothing of this checkout is linked in: every package is packed by pnpm (which rewrites `workspace:` ranges, as
// a publish does) and served by a registry in this process, so npm resolves the tree itself, peer ranges and all.
//
// MATBOT_STANDALONE_FROM_NPM=1 serves a package npm already holds at its local version from npm's own tarball
// instead: the registry as it will be once this release is out, unchanged packages and all. That is the mode
// that sees a published plugin whose peer range refuses the new core, which no local pack ever shows.

const run = promisify(execFile);
const root = join(import.meta.dirname, '..', '..', '..');
const ADDED = '@matatbread/matbot-tool-whoami';
const fromNpm = process.env.MATBOT_STANDALONE_FROM_NPM === '1';
const source  = process.env.MATBOT_STANDALONE_REGISTRY ?? 'https://registry.npmjs.org';

interface Workspace { dir: string; manifest: { name: string; version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> } }

function workspacePackages(): Map<string, Workspace> {
  const found = new Map<string, Workspace>();
  const visit = (dir: string): void => {
    const pj = join(dir, 'package.json');
    if (existsSync(pj)) {
      const manifest = JSON.parse(readFileSync(pj, 'utf8')) as Workspace['manifest'];
      if (manifest.name) found.set(manifest.name, { dir, manifest });
    }
    for (const e of readdirSync(dir, { withFileTypes: true }))
      if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) visit(join(dir, e.name));
  };
  for (const top of ['plugin-api', 'core', 'host-node', 'host-web', 'plugins', 'apps']) visit(join(root, top));
  return found;
}

function closure(all: Map<string, Workspace>, roots: string[]): Workspace[] {
  const seen = new Map<string, Workspace>();
  const visit = (name: string): void => {
    const p = all.get(name);
    if (!p || seen.has(name)) return;
    seen.set(name, p);
    for (const dep of Object.keys({ ...p.manifest.dependencies, ...p.manifest.peerDependencies })) visit(dep);
  };
  roots.forEach(visit);
  return [...seen.values()];
}

async function published(name: string, version: string): Promise<Buffer | undefined> {
  const res = await fetch(`${source}/${name.replace('/', '%2f')}/${version}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`${source} answered ${res.status} for ${name}@${version}`);
  const { dist } = await res.json() as { dist: { tarball: string } };
  const tgz = await fetch(dist.tarball);
  if (!tgz.ok) throw new Error(`${source} answered ${tgz.status} for ${dist.tarball}`);
  return Buffer.from(await tgz.arrayBuffer());
}

async function tarballs(packages: Workspace[], dest: string): Promise<Map<string, { manifest: Record<string, unknown>; bytes: Buffer }>> {
  const served = new Map<string, { manifest: Record<string, unknown>; bytes: Buffer }>();
  await Promise.all(packages.map(async ({ dir, manifest: { name, version } }) => {
    let bytes = fromNpm ? await published(name, version) : undefined;
    if (!bytes) {
      const stdout = await pnpmPack(dir, dest);
      bytes = await readFile((JSON.parse(stdout) as { filename: string }).filename);
    }
    served.set(name, { manifest: await manifestOf(bytes, dest), bytes });
  }));
  return served;
}

async function manifestOf(bytes: Buffer, scratch: string): Promise<Record<string, unknown>> {
  const file = join(scratch, `${createHash('sha1').update(bytes).digest('hex')}.tgz`);
  await writeFile(file, bytes);
  // By name within its directory: GNU tar, which Git Bash puts first on Windows, takes `C:` for a remote host.
  const { stdout } = await run('tar', ['xzf', basename(file), '-O', 'package/package.json'], { cwd: scratch, encoding: 'utf8' });
  return JSON.parse(stdout) as Record<string, unknown>;
}

function registry(packages: Map<string, { manifest: Record<string, unknown>; bytes: Buffer }>): Promise<{ url: string; close(): void }> {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? '');
    const origin = `http://${req.headers.host}`;
    const tarball = /^\/-\/(.+)\.tgz$/.exec(path);
    const p = packages.get(tarball ? tarball[1]! : path.slice(1));
    if (!p) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"Not found"}'); return; }
    if (tarball) { res.writeHead(200); res.end(p.bytes); return; }
    const { name, version } = p.manifest as { name: string; version: string };
    const dist = {
      tarball: `${origin}/-/${encodeURIComponent(name)}.tgz`,
      integrity: `sha512-${createHash('sha512').update(p.bytes).digest('base64')}`,
      shasum: createHash('sha1').update(p.bytes).digest('hex'),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: { ...p.manifest, dist } } }));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    close: () => server.close(),
  })));
}

// Plays parameters.script, one tool call a round, then reports every tool result it was given.
// It imports nothing: under npx there is no plugin-api for a file in the project to find.
const scripted = `
const adapter = {
  name: 'scripted',
  async health() { return { ok: true }; },
  async *complete(messages, config) {
    const script = config.parameters?.script ?? [];
    const lastUser = messages.findLastIndex(m => m.role === 'user');
    const after = messages.slice(lastUser + 1);
    const round = after.filter(m => m.role === 'assistant').length;
    const step = script[round];
    if (step !== undefined) yield { type: 'tool-call', id: 'c' + round, name: step.name, input: step.input };
    else yield { type: 'text-delta', delta: 'RESULT ' + JSON.stringify(after.filter(m => m.role === 'tool').map(m => m.content)) };
    yield { type: 'done' };
  },
};
export const plugin = { apiVersion: '${PLUGIN_API_VERSION}', manifest: { description: 'scripted provider' }, provider: () => adapter };
`;

const config = `providers:
  scripted:
    module: ./scripted
    model: scripted
    parameters:
      script:
        -
          name: plugin
          input:
            action: add
            specifier: "${ADDED}"
        -
          name: whoami
          input: {}

default_settings:
  '@matatbread/matbot-default-gate':
    'plugin.add': { '*': [{}] }
`;

async function seed(project: string): Promise<void> {
  await mkdir(join(project, 'scripted'));
  await writeFile(join(project, 'scripted', 'package.json'), JSON.stringify({
    name: 'scripted', version: '1.0.0', type: 'module', keywords: ['matbot-plugin-node'], exports: './index.js',
  }));
  await writeFile(join(project, 'scripted', 'index.js'), scripted);
  await writeFile(join(project, 'matbot.yaml'), config);
}

test('an empty directory, npm i @matatbread/matbot-cli, and the model adds a plugin', { timeout: 300_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-standalone-'));
  const packs = join(dir, 'packs'), project = join(dir, 'project'), cache = join(dir, 'npm-cache');
  await Promise.all([mkdir(packs), mkdir(project)]);
  const reg = await registry(await tarballs(closure(workspacePackages(), ['@matatbread/matbot-cli', ADDED]), packs));
  try {
    // Nothing of the caller's npm or pnpm reaches the child: no registry, no auth, no workspace, no hooks.
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
      .filter(([k]) => !/^(npm_|pnpm_|NODE_OPTIONS$|INIT_CWD$)/i.test(k)));
    await writeFile(join(dir, 'npmrc'), '');
    Object.assign(env, {
      npm_config_registry: reg.url, npm_config_cache: cache, npm_config_userconfig: join(dir, 'npmrc'),
      // A peer range nothing satisfies is an error, not a nested copy (or, with one version served, a spin).
      npm_config_strict_peer_deps: 'true',
      npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    });
    const exec = (file: string, args: string[]) => run(file, args, { cwd: project, env, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 120_000 });

    const [npmFile, npmArgs] = npm(['install', '@matatbread/matbot-cli']);
    await exec(npmFile, npmArgs);
    assert.ok(existsSync(join(project, 'package.json')), 'npm i made the package.json');

    await seed(project);

    const bin = join(project, 'node_modules', '@matatbread', 'matbot-cli', 'bin.js');
    const { stdout } = await exec(process.execPath, [bin, 'add the whoami plugin and ask it who I am']);
    assert.match(stdout, /RESULT /, stdout);
    const results = stdout.slice(stdout.indexOf('RESULT '));
    assert.match(results, new RegExp(`${ADDED}.*installed and is now active`), results);
    assert.match(results, /"id":"c1","result":\{"id":/, `whoami ran in the turn that added it: ${results}`);

    assert.match(await readFile(join(project, 'matbot.yaml'), 'utf8'), new RegExp(`plugins:\\s*\\n\\s*- ${ADDED}`));
    const deps = (JSON.parse(await readFile(join(project, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies;
    assert.ok(deps[ADDED], `the plugin is a dependency of the project: ${JSON.stringify(deps)}`);

    // One plugin-api, or a plugin and the core it plugs into disagree about every singleton.
    const { stdout: tree } = await exec(...npm(['ls', '--all', '--parseable', '@matatbread/matbot-plugin-api']));
    const copies = new Set(tree.split('\n').filter(l => l.trim().endsWith(join('@matatbread', 'matbot-plugin-api'))));
    assert.equal(copies.size, 1, `one copy of plugin-api: ${[...copies].join(', ')}`);

    const dump = join(dir, 'tools.json');
    await exec(process.execPath, [bin, '--dump-tools', dump]);
    const tools = JSON.parse(await readFile(dump, 'utf8')) as { name: string }[];
    assert.ok(tools.some(t => t.name === 'whoami'), `a restart loads it from matbot.yaml: ${tools.map(t => t.name).join(', ')}`);

    // The other way in, `npx`: the CLI is in npm's cache and the directory has no package.json at all.
    const bare = join(dir, 'bare');
    await mkdir(bare);
    await seed(bare);
    const [npxFile, npxArgs] = npm(['exec', '--yes', '--', '@matatbread/matbot-cli', 'add the whoami plugin and ask it who I am']);
    const { stdout: npx } = await run(npxFile, npxArgs, { cwd: bare, env, encoding: 'utf8', maxBuffer: 1 << 24, timeout: 120_000 });
    const added = npx.slice(npx.indexOf('RESULT '));
    assert.match(added, new RegExp(`${ADDED}.*installed and is now active`), npx);
    assert.match(added, /"id":"c1","result":\{"id":/, `whoami ran under npx: ${added}`);
    const made = JSON.parse(await readFile(join(bare, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    assert.deepEqual(Object.keys(made.dependencies), [ADDED]);
  } finally {
    reg.close();
    await rm(dir, { recursive: true, force: true });
  }
});
