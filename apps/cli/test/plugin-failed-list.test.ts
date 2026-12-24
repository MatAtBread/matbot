import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPluginTool, loadPlugins, getFailedPlugins } from '@matatbread/matbot-core';
import { createNotifier, ItemChangeKind, type MatbotMachine, type ToolContext } from '@matatbread/matbot-plugin-api';
import { installNotifier } from '../../../core/src/registry.js';

// A plugin that is configured and did not load has to be in some list: the Plugins panel shows what is
// loaded, failed or addable, and one in none of them has vanished from it.

const NAME = '@x/matbot-old';
const services = { resolver: undefined, Notifier: { notify() {} } } as unknown as MatbotMachine;

function host() {
  const configured: string[] = [];
  const tool = createPluginTool({
    list:   async () => configured,
    add:    async s => { configured.push(s); },
    remove: async s => { configured.splice(configured.indexOf(s), 1); },
  });
  const ctx = {
    signal: new AbortController().signal,
    gate:   async () => ({ allowed: true, source: 'user' }),
    unloadPlugin: async () => false,
    loadPlugin: async (spec: string) => (await loadPlugins(
      [{ spec, name: NAME, runtimes: ['node'], importSpec: `data:text/javascript,export const plugin = { apiVersion: '0.4' };` }],
      services, false, undefined, 'throw'))[0],
  } as unknown as ToolContext;
  const call = async (action: string, specifier: string): Promise<string> => {
    let said = '';
    for await (const ev of tool.executor.execute({ action, specifier }, ctx)) {
      if (ev.type === 'result') said = (ev.value as { message: string }).message;
      if (ev.type === 'error') said = ev.message;
    }
    return said;
  };
  return { configured, call };
}

test('a plugin added, and refused for its API version, says so and is listed as failed until removed', async () => {
  const bus = createNotifier();
  installNotifier(bus);
  const ac = new AbortController();
  const seen: string[] = [];
  bus.consume(n => { if (n.kind === ItemChangeKind) seen.push(`${n.namespace} ${n.id} ${n.operation}`); }, ac.signal);
  try {
    const { configured, call } = host();
    assert.match(await call('add', NAME), /requires API 0\.4/);
    assert.deepEqual(configured, [NAME]);
    assert.deepEqual(getFailedPlugins().map(f => f.specifier), [NAME]);
    assert.match(getFailedPlugins()[0]!.error, /requires API 0\.4/);

    await call('remove', NAME);
    assert.deepEqual(getFailedPlugins(), []);
    while (seen.length < 2) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(seen, [`plugins ${NAME} saved`, `plugins ${NAME} deleted`]);
  } finally { installNotifier(undefined); ac.abort(); }
});

test('a reload that fails is listed as failed, and one of a plugin that is not configured is not', async () => {
  const { configured, call } = host();
  assert.match(await call('reload', NAME), /requires API 0\.4/);
  assert.deepEqual(getFailedPlugins(), []);
  configured.push(NAME);
  assert.match(await call('reload', NAME), /requires API 0\.4/);
  assert.deepEqual(getFailedPlugins().map(f => f.specifier), [NAME]);
  await call('remove', NAME);
});
