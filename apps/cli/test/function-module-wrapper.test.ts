import { test } from 'node:test';
import assert from 'node:assert/strict';
import { permitted, refused } from '@matatbread/matbot-core';
import { createVmFunctionRunner, createModuleWrapperRegistry, plugin as runnerPlugin } from '@matatbread/matbot-function-runner-node';
import type { ImportedModuleWrapper, WorkerFunctionRunner } from '@matatbread/matbot-function-runner-node';
import type { FunctionRunner, MatbotMachine } from '@matatbread/matbot-core';
import type { ImportCaller, PermissionRequest } from '@matatbread/matbot-core';

// The ImportedModuleWrapper seam: function-runner-node owns a registry of per-module wrappers and applies
// them where the body runs — in its worker — before the body sees a granted module. A wrapper is named by
// module URL and export, since it must be loaded there. Policy is the registrant's; an unwrapped specifier
// passes through raw.

const WRAPPERS = new URL('./fixtures/module-wrappers.ts', import.meta.url).href;
const ref = (name: string) => ({ module: WRAPPERS, export: name });

const asked: PermissionRequest[] = [];
const caller: ImportCaller = {
  fn: 'probe@0', who: 'function "probe"',
  gate: async req => { asked.push(req); return permitted('user'); },
  snapshot: async () => req => req.subject.endsWith(' known') ? permitted('configuration') : refused('fallback'),
};

// A body's `import(…)`, routed as function-tools routes it: the gate is the consumer's, then the runner.
async function runBody(runner: FunctionRunner, body: string): Promise<unknown> {
  return runner.compile(`(async function () { ${body} })`)({ importModule: (spec, options) => runner.import!(spec, caller, options) });
}

test('the registry composes wrappers in order and canonicalises keys both ways', () => {
  const canonical = (s: string): string => s.includes(':') ? s : `node:${s}`;
  const reg = createModuleWrapperRegistry(canonical);
  reg.service.wrapModule('node:os', ref('first'));
  // Registered under the bare spelling; must meet the same module as 'node:os'.
  const handle = reg.service.wrapModule('os', ref('second'));
  assert.deepEqual(reg.list('os').map(r => r.export), ['first', 'second'], 'both, in registration order');
  assert.deepEqual(reg.list('node:os').map(r => r.export), ['first', 'second']);
  handle.remove();
  assert.deepEqual(reg.list('node:os').map(r => r.export), ['first'], 'remove() drops exactly one');
  assert.deepEqual(reg.list('node:net'), [], 'an unwrapped specifier is handed through unchanged');
});

test('the runner applies registered wrappers to a granted module in the body\'s worker', async () => {
  const reg = createModuleWrapperRegistry(s => s);
  const runner = createVmFunctionRunner(2000, { wrappers: reg.list });
  try {
    reg.service.wrapModule('node:os', ref('first'));
    reg.service.wrapModule('node:os', ref('second'));
    assert.deepEqual(
      await runBody(runner, "const os = await import('os'); const path = await import('node:path'); return [os.hostname(), os.order, path.basename('/a/b.txt')];"),
      ['WRAPPED for probe@0 as node:os', ['a', 'b'], 'b.txt'],
      'wrapped for its caller, under the canonical name, in order, async awaited; an unwrapped module is unchanged');
  } finally { runner.close(); }
});

test('a wrapper reaches the main thread\'s gate and its snapshot, and is offered hiding', async () => {
  const reg = createModuleWrapperRegistry(s => s);
  const runner = createVmFunctionRunner(2000, { wrappers: reg.list });
  try {
    reg.service.wrapModule('node:os', ref('asks'));
    asked.length = 0;
    const got = await runBody(runner, "const os = await import('node:os'); return [os.asked, os.known, os.canHide];");
    assert.deepEqual(got, [true, [true, 'configuration'], true]);
    assert.deepEqual(asked.map(r => r.subject), ['probe@0 x'], 'asked once, through the importing caller');
  } finally { runner.close(); }
});

test('a reloaded runner keeps the wrappers registered with the one it replaced', async () => {
  // As the plugin's setup registers them: one machine per load, the second standing in for a reload.
  const setupOnce = async () => {
    const registered: Record<string, unknown> = {};
    const services = {
      register: async (key: string, value: unknown) => { registered[key] = value; },
      tools:    { register() {} },
      settings: () => ({ get: async () => undefined }),
    } as unknown as MatbotMachine;
    await runnerPlugin.setup!(services);
    return registered as { FunctionRunner: WorkerFunctionRunner; ImportedModuleWrapper: ImportedModuleWrapper };
  };
  const first = await setupOnce();
  const handle = first.ImportedModuleWrapper.wrapModule('node:os', ref('first'));
  try {
    const second = await setupOnce();
    assert.equal(await runBody(second.FunctionRunner, "return (await import('node:os')).hostname();"), 'WRAPPED for probe@0 as node:os',
                 'the new runner applies what was registered before it');
  } finally {
    handle.remove();
    await runnerPlugin.teardown!();
  }
});
