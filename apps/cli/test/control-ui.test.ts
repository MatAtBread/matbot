import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { HookRegistry } from '@matatbread/matbot-core';
import type { MatbotMachine, Tool, ToolTypeIndex } from '@matatbread/matbot-core';
import { createToolTypesPlugin } from '@matatbread/matbot-tool-types';
import { plugin, checkStructure, bindParams, bindPrompt, holds, PanelError } from '@matatbread/matbot-control-ui';
import type { FrontendControlUI, Panel, PanelView } from '@matatbread/matbot-control-ui';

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
  assert.deepEqual(ui.list().map(p => p.name), ['plugins', 'providers', 'gates', 'triggers', 'files', 'media']);
  for (const p of ui.list()) assert.deepEqual(checkStructure(p).problems, [], p.name);
  assert.ok(reg.has('control_ui'));

  reg.set('gate_action', { name: 'gate_action', description: '', inputSchema: { type: 'object' }, executor: { async *execute() {} } });
  const events = [];
  for await (const e of reg.get('control_ui')!.executor.execute({ action: 'list' }, {} as never)) events.push(e);
  const listed = (events.at(-1) as { value: { panels: Panel[]; registered: string[] } }).value;
  assert.equal(listed.panels.length, 6);
  assert.deepEqual(listed.registered, ['gate_action'], 'only the tools the panels call that are registered now');
});

test('control-ui: view resolves a panel where its tools are, and run runs a verb by its ref', async () => {
  const { m, reg } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  const calls: unknown[] = [];
  const tool = (name: string, run: (p: Record<string, unknown>) => unknown): void => reg.set(name, {
    name, description: '', inputSchema: { type: 'object' },
    executor: { async *execute(p) { calls.push([name, p]); yield { type: 'result', value: run(p as Record<string, unknown>) }; } },
  });
  const entries = [
    { id: 'a', gate: 'fs.read', subject: '/x', effect: 'allow', tags: ['t1', 't2'], n: 2 },
    { id: 'b', gate: 'fs.read', subject: '/y', effect: 'deny',  tags: [], n: 30 },
    { id: 'c', gate: 'http',    subject: 'h',  effect: 'allow', tags: ['t1'], gone: true },
    { id: 'd', subject: 'nameless', n: 5 },
  ];
  tool('things', () => ({ entries }));
  tool('act', p => ({ said: `did ${String(p.id)} as ${String(p.how)} in ${String(p.session)}` }));
  ui.register({
    name: 'things', title: 'Things',
    groups: [{ list: { tool: 'things' }, rows: 'entries', by: ['gate', 'effect', 'n'], item: { id: 'id',
      fields: [
        { path: 'subject', as: 'label' }, { path: 'gate', as: 'id' }, { path: 'tags', as: 'badge' },
        { path: 'gone', as: ['badge', 'strike'], title: 'gone' }, { path: 'effect', as: 'text', when: 'effect=deny', title: 'effect' },
        { path: 'n', as: 'number', title: 'count' },
      ],
      verbs: [
        { name: 'Only allowed', when: 'effect=allow', do: { tool: 'act', params: { id: '$selected', how: '$row.effect', session: '$session' } }, result: 'said' },
        { name: 'Ask', do: 'Explain $row.subject' },
        { name: 'Absent', do: { tool: 'missing' } },
      ],
      links: [{ panel: 'things', text: 'Same gate', where: { gate: '$row.gate' } }] } }],
    verbs: [{ name: 'Choose', input: { which: { prompt: 'Which?', choices: { panel: 'things' } } }, do: 'Pick $input.which' }],
  });
  const exec = async (req: Record<string, unknown>): Promise<unknown> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute(req, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return (last as { value?: unknown; message?: string }).value ?? last;
  };
  const view = await exec({ action: 'view', panel: 'things', context: { session: 's1' } }) as PanelView;
  assert.equal(calls.length, 1, 'the panel and its link counts share one listing');
  const [g] = view.groups;
  assert.deepEqual(g!.sections!.map(s => [s.key, s.rows.map(r => r.id)]), [['fs.read', ['a', 'b']], ['http', ['c']], [null, ['d']]],
    'rows without the value come last');
  const [a, b] = g!.sections![0]!.rows;
  assert.deepEqual(a!.fields, [
    { kind: 'label', styles: [], value: '/x' }, { kind: 'badge', styles: [], value: 't1' }, { kind: 'badge', styles: [], value: 't2' },
    { kind: 'number', styles: [], value: 2, title: 'count' },
  ], 'the section\'s field is left out, and a badge array is one badge each');
  assert.deepEqual(b!.fields.map(f => f.kind), ['label', 'text', 'number'], 'an empty array and a false condition show nothing');
  assert.deepEqual(g!.sections![1]!.rows[0]!.fields.at(-1), { kind: 'badge', styles: ['strike'], value: 'gone', title: 'gone' });
  assert.deepEqual(a!.verbs.map(v => v.ref), ['groups.0.item.verbs.0', 'groups.0.item.verbs.1'], 'an unregistered tool\'s verb is not offered');
  assert.deepEqual(b!.verbs.map(v => v.ref), ['groups.0.item.verbs.1'], 'a verb\'s ref is its place in the description, not in the filtered list');
  assert.deepEqual(a!.links, [{ panel: 'things', text: 'Same gate', where: { gate: 'fs.read' }, count: 2 }]);
  assert.deepEqual(view.verbs[0]!.input!.which!.choices, [{ value: 'a', text: '/x' }, { value: 'b', text: '/y' }, { value: 'c', text: 'h' }, { value: 'd', text: 'nameless' }]);

  const filtered = await exec({ action: 'view', panel: 'things', where: { gate: 'http' } }) as PanelView;
  assert.deepEqual(filtered.groups[0]!.sections!.map(s => s.key), ['http']);

  assert.deepEqual(view.grouping, { options: [{ path: 'gate', label: 'gate', kind: 'id' }, { path: 'effect', label: 'effect', kind: 'text' },
    { path: 'n', label: 'count', kind: 'number' }], current: 'gate' },
    'the first offered is the default, each named by its field\'s title or its path');
  assert.equal(g!.sections![0]!.kind, 'id', 'a section carries the kind of the field it groups by');
  const byEffect = await exec({ action: 'view', panel: 'things', group: 'effect' }) as PanelView;
  assert.deepEqual(byEffect.groups[0]!.sections!.map(s => [s.key, s.rows.map(r => r.id)]), [['allow', ['a', 'c']], ['deny', ['b']], [null, ['d']]]);
  const byN = await exec({ action: 'view', panel: 'things', group: 'n' }) as PanelView;
  assert.deepEqual([byN.groups[0]!.sections, byN.groups[0]!.rows.map(r => r.id)], [undefined, ['b', 'd', 'a', 'c']],
    'a number orders the rows, largest first and those without one last, in no sections');
  assert.ok(byN.groups[0]!.rows[0]!.fields.some(f => f.kind === 'number'), 'and the rows keep it');
  assert.equal(byEffect.grouping!.current, 'effect');
  const flat = await exec({ action: 'view', panel: 'things', group: '' }) as PanelView;
  assert.deepEqual([flat.groups[0]!.sections, flat.groups[0]!.rows.map(r => r.id), flat.grouping!.current], [undefined, ['a', 'b', 'c', 'd'], null]);
  assert.ok(flat.groups[0]!.rows[0]!.fields.some(f => f.kind === 'id'), 'ungrouped, the gate field is drawn again');
  const stale = await exec({ action: 'view', panel: 'things', group: 'subject' }) as PanelView;
  assert.deepEqual([stale.grouping!.current, stale.groups[0]!.sections!.map(s => s.key)], ['gate', ['fs.read', 'http', null]],
    'a grouping not offered gets the default, with the data, not a refusal');

  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.0', selected: 'a', context: { session: 's1' } }),
    { kind: 'done', message: 'did a as allow in s1' }, '$row is read afresh by listing the verb\'s group');
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.1', selected: 'c' }), { kind: 'prompt', text: 'Explain "h"' });
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'verbs.0', input: { which: 'b' } }), { kind: 'prompt', text: 'Pick "b"' });
  const err = await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.2', selected: 'a' }) as { message?: string };
  assert.match(String(err.message ?? err), /not registered/);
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
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', by: ['gate', 'a.b'], item }, { list: { tool: 't' }, rows: '', by: [''], item },
    { list: { tool: 't' }, rows: '', by: 'gate', item }, { list: { tool: 't' }, rows: '', by: [], item }] })),
    ['groups.1.by', 'groups.2.by', 'groups.3.by'], 'a list of paths, never the row itself');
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
