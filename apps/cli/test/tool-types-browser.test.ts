import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MatbotMachine, MatbotPlugin, Tool, ToolTypeIndex } from '@matatbread/matbot-plugin-api';
import { plugin } from '../../../plugins/tool-types-browser/src/index.js';
import { contractsOf } from '../../../host-web/src/contracts.js';

const tool = (name: string, extra: Partial<Tool> = {}): Tool =>
  ({ name, description: '', inputSchema: { type: 'object', properties: { n: { type: 'number' } } }, ...extra }) as Tool;

async function indexOver(plugins: MatbotPlugin[], tools: Tool[]): Promise<ToolTypeIndex> {
  let index: ToolTypeIndex | undefined;
  const machine = {
    plugins:  () => plugins,
    tools:    { list: () => tools },
    register: async (_key: string, impl: ToolTypeIndex) => { index = impl; },
  } as unknown as MatbotMachine;
  await plugin.setup!(machine);
  return index!;
}

test('the browser index reads contracts from the plugins loaded now, and from a tool\'s own contract first', async () => {
  const plugins = [{ name: 'a', specifier: 'a', apiVersion: '0.1', toolContracts: { stamped: { params: '{ q: string }', result: 'Hit[]' } } }] as MatbotPlugin[];
  const tools = [tool('stamped'), tool('own', { toolContract: 'ToolContract<boolean, { x: number }>' }), tool('bare')];
  const index = await indexOver(plugins, tools);

  assert.deepEqual(await index.wireContracts(), {
    stamped: { params: '{ q: string }', result: 'Hit[]' },
    own:     { params: '{ x: number }', result: 'boolean' },
  }, 'a tool with no contract anywhere is left out rather than given an unknown result');
  const dts = await index.dts();
  assert.match(dts, /"stamped": ToolContract<Hit\[\], \{ q: string \}>/);
  assert.match(dts, /"bare": ToolContract<unknown, \{ n\?: number \}>/, 'its params come from its inputSchema');

  plugins.length = 0;
  assert.deepEqual(await index.wireContracts(), { own: { params: '{ x: number }', result: 'boolean' } }, 'an unloaded plugin takes its contracts with it');
  assert.deepEqual(await index.check(''), { ok: true, checked: false, total: 0, diagnostics: [] });
});

test('contractsOf follows a named arm-union declared in another of the plugin\'s modules', () => {
  const arms = `export type ThingContract = ToolContract<{ ok: true }, { action: 'go' }> | ToolContract<number, { action: 'count' }>;\n`;
  const use  = `declare module '@matatbread/matbot-plugin-api' { interface ToolContracts { thing: ThingContract; } }\n`;
  const found = contractsOf([use, arms]);
  assert.ok(found['thing'], 'the alias is resolved although the module declaring it came second');
  assert.match(found['thing']!.params, /'go'/);
  assert.match(found['thing']!.params, /'count'/);
});
