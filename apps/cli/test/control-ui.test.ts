import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { HookRegistry } from '@matatbread/matbot-core';
import type { MatbotMachine, Tool, ToolTypeIndex } from '@matatbread/matbot-core';
import { createToolTypesPlugin } from '@matatbread/matbot-tool-types';
import { plugin, checkStructure, bindParams, bindPrompt, holds, PanelError } from '@matatbread/matbot-control-ui';
import type { FrontendControlUI, Panel } from '@matatbread/matbot-control-ui';

function machine(extra: Record<string, unknown> = {}): { m: MatbotMachine; notes: unknown[]; reg: Map<string, Tool> } {
  const reg = new Map<string, Tool>();
  const notes: unknown[] = [];
  const m = Object.assign({
    tools: {
      list: () => [...reg.values()],
      resolve: (n: string) => reg.get(n) ?? null,
      register: (t: Tool) => { reg.set(t.name, t); },
      remove: (n: string) => { reg.delete(n); },
      removeByPlugin: () => {},
    },
    hooks: new HookRegistry(),
    Notifier: { notify(n: unknown) { notes.push(n); }, consume() {} },
    mounted: { observe() {} },
    register: async (k: string, v: unknown) => { (m as unknown as Record<string, unknown>)[k] = v; },
  }, extra) as unknown as MatbotMachine;
  return { m, notes, reg };
}

const item = { id: 'id', fields: [{ path: 'name', as: 'label' }] };
const panel = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: 'p', groups: [{ list: { tool: 't', params: { action: 'list' } }, rows: 'rows', item }], ...over });
const at = (p: unknown): string[] => checkStructure(p).problems.map(x => x.at);

test('control-ui: its own panels are well formed and registered, with the tool', async () => {
  const { m, reg } = machine();
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  assert.deepEqual(ui.list().map(p => p.name), ['plugins', 'gates', 'triggers', 'files', 'media']);
  for (const p of ui.list()) assert.deepEqual(checkStructure(p).problems, [], p.name);
  assert.ok(reg.has('control_ui'));

  reg.set('gate_action', { name: 'gate_action', description: '', inputSchema: { type: 'object' }, executor: { async *execute() {} } });
  const events = [];
  for await (const e of reg.get('control_ui')!.executor.execute({ action: 'list' }, {} as never)) events.push(e);
  const listed = (events.at(-1) as { value: { panels: Panel[]; registered: string[] } }).value;
  assert.equal(listed.panels.length, 5);
  assert.deepEqual(listed.registered, ['gate_action'], 'only the tools the panels call that are registered now');
});

test('control-ui: the structure check names each problem where it is', () => {
  assert.deepEqual(at(panel()), []);
  assert.deepEqual(at({ name: 'p', groups: [] }), ['groups']);
  assert.deepEqual(at(panel({ verbs: [{ name: 'v', do: { tool: 't', params: { ids: '$selected' } } }] })), ['verbs.0.do.params.ids'],
    'a panel verb has no row');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, verbs: [{ name: 'v', do: { tool: 't', params: { ids: '$visible' } } }] } }] })),
    ['groups.0.item.verbs.0.do.params.ids'], '$visible is for panel verbs');
  assert.deepEqual(at(panel({ verbs: [{ name: 'v', do: 'Install $input.spec' }] })), ['verbs.0.do'], 'an undeclared input');
  assert.deepEqual(at(panel({ verbs: [{ name: 'v', input: { spec: { prompt: '?' } }, do: 'Install $input.spec for $$5' }] })), []);
  assert.deepEqual(at(panel({ verbs: [{ name: 'v', do: 'Pay $amount' }] })), ['verbs.0.do'], 'a stray $');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: 'a[0]', item: { ...item, fields: [{ path: 'x', as: 'fancy', when: 'a=' }] } }] })),
    ['groups.0.rows', 'groups.0.item.fields.0.as']);
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', by: 'gate', item }, { list: { tool: 't' }, rows: '', by: '', item }] })),
    ['groups.1.by'], 'sections by a path, never the row itself');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, fields: [{ path: 'x', as: 'badge', when: '!' }] } }] })),
    ['groups.0.item.fields.0.when']);
  const fields = (...fs: unknown[]): Record<string, unknown> => panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, fields: fs } }] });
  assert.deepEqual(at(fields({ path: 'x', as: ['label', 'strike', 'error'] }, { path: 'y', as: ['text'] })), []);
  assert.deepEqual(at(fields({ path: 'x', as: ['strike'] }, { path: 'y', as: ['label', 'id'] }, { path: 'z', as: ['label', 'bold'] }, { path: 'w', as: 'strike' })),
    ['groups.0.item.fields.0.as', 'groups.0.item.fields.1.as', 'groups.0.item.fields.2.as', 'groups.0.item.fields.3.as'],
    'exactly one kind, and only known styles');
  assert.deepEqual(at(fields({ path: 'x', as: 'label', when: '!rt=$runtime' }, { path: 'y', as: 'label', when: 'rt=$selected' })),
    ['groups.0.item.fields.1.when'], 'a condition compares with what is known without a row');
});

test('control-ui: a later registration replaces, and withdrawing it restores the earlier', async () => {
  const { m, notes } = machine();
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  notes.length = 0;
  const shield = ui.get('gates')!.icon;
  const theme = ui.register({ ...ui.get('gates')!, icon: '🔒' });
  assert.equal(ui.get('gates')?.icon, '🔒');
  theme.withdraw();
  assert.equal(ui.get('gates')?.icon, shield);
  const own = ui.register(panel() as unknown as Panel);
  own.withdraw();
  own.withdraw();
  assert.equal(ui.get('p'), undefined);
  assert.deepEqual(notes.map(n => { const { name, operation, registry } = n as Record<string, string>; return [registry, name, operation]; }),
    [['panels', 'gates', 'added'], ['panels', 'gates', 'added'], ['panels', 'p', 'added'], ['panels', 'p', 'removed']]);
  assert.throws(() => ui.register({ name: 'bad', groups: [] } as unknown as Panel), PanelError);
});

test('control-ui: placeholders keep their type in params and are quoted in prompts', () => {
  const b = { selected: 'a"b', visible: ['x', 'y'], row: { invoke: { tool: 'bash' } }, input: { spec: 'pkg' } };
  assert.deepEqual(bindParams({ ids: '$visible', one: ['$selected'], t: '$row.invoke.tool', lit: '$$selected', n: 3 }, b),
    { ids: ['x', 'y'], one: ['a"b'], t: 'bash', lit: '$selected', n: 3 });
  assert.equal(bindPrompt('Remove $selected, not $$5 ($input.spec)', b), 'Remove "a\\"b", not $5 ("pkg")');
  assert.equal(holds({ effect: 'deny' }, 'effect=deny'), true);
  assert.equal(holds({ enabled: false }, '!enabled'), true);
  assert.equal(holds({}, 'enabled'), false);
  assert.equal(holds({ effect: 'deny' }, '!effect=deny'), false);
  assert.equal(holds({ rt: ['node', 'browser'] }, 'rt=browser'), true, 'membership in an array');
  assert.equal(holds({ rt: ['browser'] }, '!rt=$runtime', { runtime: 'node' }), true);
  assert.equal(holds({ rt: ['node'] }, '!rt=$runtime', { runtime: 'node' }), false);
  assert.equal(holds({ price: '$5' }, 'price=$$5'), true);
});

test('control-ui: check type-checks each call against the live tool types', { timeout: 120000 }, async () => {
  let index: ToolTypeIndex | undefined;
  const { m, reg } = machine({
    projectDir: join(import.meta.dirname, '..', '..', '..'),
  });
  Object.assign(m, { register: async (k: string, v: unknown) => { if (k === 'ToolTypeIndex') index = v as ToolTypeIndex; (m as unknown as Record<string, unknown>)[k] = v; } });
  await createToolTypesPlugin().setup!(m);
  await plugin.setup!(m);
  reg.set('plugin', { name: 'plugin', description: '', inputSchema: { type: 'object' }, executor: { async *execute() {} } });
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  assert.ok(index);

  const plugins = ui.get('plugins')!;
  const good = await ui.check(plugins);
  assert.equal(good.typed, true, JSON.stringify(good));
  assert.equal(good.ok, true, JSON.stringify(good));

  const wrong = structuredClone(plugins);
  wrong.groups[1]!.list = { tool: 'plugin', params: { action: 'lst' } };
  const bad = await ui.check(wrong);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.problems.map(p => p.at), ['groups.1.list'], JSON.stringify(bad.problems));

  const gates = await ui.check(ui.get('gates')!);
  assert.equal(gates.ok, true, 'a tool not registered now is noted, not failed');
  assert.ok(gates.problems.every(p => p.message.includes('not type-checked')));
});
