import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import { DIR_LINK } from './fixtures/dir-link.ts';

// core-alone.test.ts and embedder.test.ts build their machines inside this process, which runs under the
// CLI's own module hooks — so neither shows that an application gets by with what host-node documents:
// `node --import @matatbread/matbot-host-node/register app.ts` and nothing else. This runs that, in a fresh
// process with none of the CLI's hooks loaded.
//
// The application is laid out as an installed one would be: its own directory, with a node_modules beside
// it. matbot's packages are linked in (they resolve to their source, outside any node_modules), and the
// provider plugin is a REAL directory inside node_modules, written in TypeScript — which is the case Node
// refuses to strip by itself, and the reason the register hook exists.

const cliModules = join(import.meta.dirname, '..', 'node_modules', '@matatbread');

const app = `
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createSession, runAs, type Principal } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';

installCarriers();

const me: Principal = { id: 'me', type: 'user' };
const { services, loaded } = assembleMachine({
  bootBackend: new MemoryStorageBackend(),
  vault:       new VaultImpl({}),
  providers:   new ProviderRegistryImpl([['p', { name: 'p', module: 'echo-provider', model: 'm' }]]),
  version:     'embedded',
  host: createHost({ projectDir: import.meta.dirname }),
});
loaded();

let reply = '';
await runAs(me, async () => {
  const session = createSession();
  await services.sessions.set(session.id, session);
  const turn = await services.run.open({
    sessionId: session.id, provider: 'p', principal: me,
    content: [{ type: 'text', text: 'hi' }], signal: AbortSignal.timeout(10_000),
  });
  for await (const event of turn.events) {
    if (event.type === 'text-delta') reply += event.delta;
    if (event.type === 'error') throw new Error(event.error);
    if (event.type === 'idle') break;
  }
});
console.log(JSON.stringify({ reply }));
process.exit(0);
`;

const provider = `
interface Adapter { name: string; health(): Promise<{ ok: boolean }>; complete(): AsyncIterable<unknown> }
const adapter: Adapter = {
  name: 'echo-provider',
  async health() { return { ok: true }; },
  async *complete() { yield { type: 'text-delta', delta: 'hello from node_modules' }; yield { type: 'done' }; },
};
export const plugin = { apiVersion: ${JSON.stringify(PLUGIN_API_VERSION)}, provider: () => adapter };
`;

async function layOut(dir: string): Promise<void> {
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'embedder', private: true, type: 'module' }));
  await writeFile(join(dir, 'app.ts'), app);
  await mkdir(join(dir, 'node_modules', 'echo-provider'), { recursive: true });
  await symlink(cliModules, join(dir, 'node_modules', '@matatbread'), DIR_LINK);
  await writeFile(join(dir, 'node_modules', 'echo-provider', 'package.json'), JSON.stringify({
    name: 'echo-provider', version: '1.0.0', type: 'module', keywords: ['matbot-plugin-node'], exports: './index.ts',
  }));
  await writeFile(join(dir, 'node_modules', 'echo-provider', 'index.ts'), provider);
}

function run(dir: string, args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  // NODE_OPTIONS is dropped so nothing of the caller's — a --import of the CLI's hooks included — reaches the child.
  const { NODE_OPTIONS: _, ...env } = process.env;
  const child = spawn(process.execPath, [...args, 'app.ts'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
  child.stderr.setEncoding('utf8').on('data', (c: string) => { err += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  return new Promise(resolve => child.once('close', code => { clearTimeout(timer); resolve({ code, out, err }); }));
}

test('an application started with only host-node\'s register hook boots, loads a plugin from node_modules and runs a turn', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-embedder-process-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await layOut(dir);

  const { code, out, err } = await run(dir, ['--import', '@matatbread/matbot-host-node/register']);
  assert.equal(code, 0, `the application exited cleanly\n--- stderr ---\n${err}`);
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1) ?? 'null'), { reply: 'hello from node_modules' }, `stdout:\n${out}\nstderr:\n${err}`);
});

// A first load imports the plugin as it is: an application that imported it already shares the module, and
// nothing is evaluated twice. A reload is an unload and a load again. Core stamps that entry fresh, and
// host-node's register carries the stamp to what the entry imports: without that, the entry re-evaluates
// and its imports are the cached copies.
const reloadApp = `
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';

installCarriers();
const { services, loaded } = assembleMachine({
  bootBackend: new MemoryStorageBackend(),
  vault:       new VaultImpl({}),
  providers:   new ProviderRegistryImpl([]),
  version:     'embedded',
  host: createHost({ projectDir: import.meta.dirname }),
});
loaded();

const g = globalThis as { __seen?: string; __evaluated?: number };
const seen = () => g.__seen;
await import('reloading');
await services.loadPlugin('reloading');
const before = seen();
const firstLoad = g.__evaluated;
await writeFile(join(import.meta.dirname, 'node_modules', 'reloading', 'value.ts'), "export const value: string = 'after';\\n");
await services.unloadPlugin('reloading');
await services.loadPlugin('reloading');
console.log(JSON.stringify({ before, firstLoad, after: seen(), reloaded: g.__evaluated }));
process.exit(0);
`;

test('an embedder loads a plugin it imported as the same module, and reloading it gets the changed code of a module it imports', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'matbot-embedder-reload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, 'node_modules', 'reloading');
  await mkdir(pkg, { recursive: true });
  await symlink(cliModules, join(dir, 'node_modules', '@matatbread'), DIR_LINK);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'embedder', private: true, type: 'module' }));
  await writeFile(join(dir, 'app.ts'), reloadApp);
  await writeFile(join(pkg, 'package.json'), JSON.stringify({
    name: 'reloading', version: '1.0.0', type: 'module', keywords: ['matbot-plugin-node'], exports: './index.ts',
  }));
  await writeFile(join(pkg, 'value.ts'), `export const value: string = 'before';\n`);
  await writeFile(join(pkg, 'index.ts'), `
import { value } from './value.js';
const g = globalThis as { __evaluated?: number };
g.__evaluated = (g.__evaluated ?? 0) + 1;
export const plugin = { apiVersion: ${JSON.stringify(PLUGIN_API_VERSION)}, setup() { (globalThis as { __seen?: string }).__seen = value; } };
`);

  const { code, out, err } = await run(dir, ['--import', '@matatbread/matbot-host-node/register']);
  assert.equal(code, 0, `the application exited cleanly\n--- stderr ---\n${err}`);
  assert.deepEqual(JSON.parse(out.trim().split('\n').at(-1) ?? 'null'), { before: 'before', firstLoad: 1, after: 'after', reloaded: 2 }, `stdout:\n${out}\nstderr:\n${err}`);
});
