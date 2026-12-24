import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { HookRegistry } from '../../../core/src/hooks.js';
import type { MatbotMachine, Tool, ToolTypeIndex } from '@matatbread/matbot-plugin-api';
import { createToolTypesPlugin } from '@matatbread/matbot-tool-types';
import {
  plugin, checkStructure, checkStoreVerbs, bindParams, bindPrompt, holds, PanelError,
} from '@matatbread/matbot-control-ui';
import type { FrontendControlUI, Panel, PanelView, StoreVerbs } from '@matatbread/matbot-control-ui-types';
import { triggersPanel } from '@matatbread/matbot-triggers';
import { filesPanel, plugin as workspacePlugin } from '@matatbread/matbot-tool-workspace';
import { mediaPanel, plugin as mediaPlugin } from '@matatbread/matbot-media-query';
import { functionsPanel } from '@matatbread/matbot-function-tools';
import { storePanel } from '../../../plugins/tool-store/src/index.js';
import { sessionsPanel } from '../../../plugins/panel-example/src/index.js';
import { API, ModuleKind, ScriptTarget } from 'typescript/sync';
import { readdirSync, readFileSync } from 'node:fs';

function machine(extra: Record<string, unknown> = {}): { m: MatbotMachine; notes: unknown[]; reg: Map<string, Tool>; stored: Map<string, unknown> } {
  const reg = new Map<string, Tool>();
  const notes: unknown[] = [];
  const stored = new Map<string, unknown>();
  const m = Object.assign({
    plugins: () => [],
    settings: () => ({
      get: async (k: string) => stored.get(k),
      set: async (k: string, v: unknown) => { stored.set(k, v); },
      delete: async (k: string) => { stored.delete(k); },
      entries: async () => Object.fromEntries(stored),
    }),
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
  return { m, notes, reg, stored };
}

const item = { id: 'id', fields: [{ path: 'name', as: 'label' }] };
const panel = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: 'p', groups: [{ list: { tool: 't', params: { action: 'list' } }, rows: 'rows', item }], ...over });
const at = (p: unknown): string[] => checkStructure(p).problems.map(x => x.at);

test('control-ui: its own panels are well formed and registered, with the tool', async () => {
  const { m, reg } = machine();
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  assert.deepEqual(ui.list().map(p => p.name), ['plugins', 'providers', 'gates', 'panels'], 'only what every machine has');
  for (const p of ui.list()) assert.deepEqual(checkStructure(p).problems, [], p.name);
  assert.ok(reg.has('control_ui'));

  reg.set('gate_action', { name: 'gate_action', description: '', inputSchema: { type: 'object' }, executor: { async *execute() {} } });
  const events = [];
  for await (const e of reg.get('control_ui')!.executor.execute({ action: 'list' }, {} as never)) events.push(e);
  const listed = (events.at(-1) as { value: { panels: Panel[]; registered: string[] } }).value;
  assert.equal(listed.panels.length, 4);
  assert.deepEqual(listed.registered, ['gate_action', 'control_ui'], 'only the tools the panels call that are registered now');
});

test('control-ui: a plugin describes its own panel, registered on the mount and withdrawn at its teardown', async () => {
  const store = storePanel({ id: 'notes', version: '1', namespace: 'store-notes', description: '', shape: '', createdAt: '', updatedAt: '' });
  for (const p of [triggersPanel, filesPanel, mediaPanel, functionsPanel, store, sessionsPanel]) assert.deepEqual(checkStructure(p).problems, [], p.name);
  const { m } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  // The mount table as a plugin sees it once control-ui is loaded: the handler fires against the machine.
  (m as unknown as { mounted: unknown }).mounted = { observe: (o: { key: string }, h: (x: MatbotMachine) => void) => { if (o.key === 'FrontendControlUI') h(m); } };
  await mediaPlugin.setup!(m);
  await workspacePlugin.setup!(m);
  assert.deepEqual(ui.list().map(p => p.name), ['plugins', 'providers', 'gates', 'media', 'files', 'panels'], 'the panels panel last');
  await mediaPlugin.teardown!();
  assert.deepEqual(ui.list().map(p => p.name), ['plugins', 'providers', 'gates', 'files', 'panels'], 'its icon goes with it');
  await workspacePlugin.teardown!();
});

test('control-ui: a prompt may run as a turn of its own, and nothing else may (#135)', async () => {
  const verb = (v: Record<string, unknown>) => panel({ verbs: [{ name: 'V', ...v }] });
  assert.deepEqual(at(verb({ do: 'Do it', ephemeral: true })), []);
  assert.deepEqual(at(verb({ do: { tool: 't' }, ephemeral: true })), ['verbs.0.ephemeral'], 'a call has nobody to ask either way');
  assert.deepEqual(at(verb({ do: 'Do it', ephemeral: false })), ['verbs.0.ephemeral']);

  const { m, reg } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  reg.set('t', { name: 't', description: '', inputSchema: { type: 'object' }, executor: { async *execute() { yield { type: 'result', value: { rows: [] } }; } } });
  ui.register({ name: 'e', title: 'E', groups: [{ list: { tool: 't' }, rows: 'rows', item }],
    verbs: [{ name: 'Alone', do: 'Clear it', ephemeral: true }, { name: 'Here', do: 'Say it' }] });
  const run = async (ref: string): Promise<unknown> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute({ action: 'run', panel: 'e', verb: ref }, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return (last as { value?: unknown }).value;
  };
  assert.deepEqual(await run('verbs.0'), { kind: 'prompt', text: 'Clear it', ephemeral: true });
  assert.deepEqual(await run('verbs.1'), { kind: 'prompt', text: 'Say it' });
});

test('control-ui: every prompt of the plugins panel runs as a turn of its own, not in the open conversation (#135)', async () => {
  const { m } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  const verbs: { name: string; do: unknown; ephemeral?: true }[] = [];
  const walk = (x: unknown): void => {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x === null || typeof x !== 'object') return;
    for (const [k, v] of Object.entries(x)) {
      if (k === 'verbs' && Array.isArray(v)) verbs.push(...(v as typeof verbs));
      walk(v);
    }
  };
  walk(ui.get('plugins'));
  const prompts = verbs.filter(v => typeof v.do === 'string');
  assert.deepEqual(prompts.map(v => v.name), ['Reload', 'Remove', 'Retry', 'Remove', 'Add', 'Add', 'Install']);
  for (const v of prompts) assert.equal(v.ephemeral, true, v.name);
});

test('control-ui-types is types alone: every file compiles to nothing, so it is never loaded', () => {
  const dir = join(import.meta.dirname, '../../../plugins/frontend/control-ui-types/src');
  const api = new API();
  try {
    for (const f of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
      const out = api.transpileModule(readFileSync(join(dir, f), 'utf8'), {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022, verbatimModuleSyntax: true, removeComments: true },
      }).outputText;
      assert.equal(out.replace(/\s+/g, ' ').trim(), 'export {};', `${f} emits code`);
    }
  } finally {
    api.close();
  }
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
        { path: 'gone', as: ['badge', 'strike'], title: 'gone' }, { path: 'effect', as: 'text', when: { op: 'eq', field: 'effect', value: 'deny' }, title: 'effect' },
        { path: 'n', as: 'number', title: 'count' },
      ],
      verbs: [
        { name: 'Only allowed', when: { op: 'eq', field: 'effect', value: 'allow' }, do: { tool: 'act', params: { id: '$selected', how: '$row.effect', session: '$session' } }, result: 'said' },
        { name: 'Ask', do: 'Explain $row.subject' },
        { name: 'Absent', do: { tool: 'missing' } },
      ],
      links: [{ panel: 'things', text: 'Same gate', where: { op: 'eq', field: 'gate', value: '$row.gate' } }] } }],
    verbs: [{ name: 'Choose', input: { which: { prompt: 'Which?', choices: { panel: 'things' } } }, do: 'Pick $input.which' },
      { name: 'Clear shown', do: { tool: 'act', params: { id: '$visible' } }, result: 'said' }],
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
  assert.deepEqual(a!.links, [{ panel: 'things', text: 'Same gate', where: { op: 'eq', field: 'gate', value: 'fs.read' }, count: 2 }]);
  assert.deepEqual(view.verbs[0]!.input!.which!.choices, [{ value: 'a', text: '/x' }, { value: 'b', text: '/y' }, { value: 'c', text: 'h' }, { value: 'd', text: 'nameless' }]);

  const filtered = await exec({ action: 'view', panel: 'things', where: { op: 'eq', field: 'gate', value: 'http' } }) as PanelView;
  ui.register({ name: 'kept', title: 'Kept', groups: [{ list: { tool: 'things' }, rows: 'entries', when: { op: 'and', clauses: [{ op: 'exists', field: 'gate', value: true }, { op: 'not', clause: { op: 'eq', field: 'gone', value: true } }] },
    item: { id: 'id', fields: [{ path: 'subject', as: 'label' }] } }] });
  const kept = await exec({ action: 'view', panel: 'kept' }) as PanelView;
  assert.deepEqual(kept.groups[0]!.rows.map(r => r.id), ['a', 'b'], 'a group\'s when leaves out the rows it does not hold for');
  assert.deepEqual(filtered.groups[0]!.sections!.map(s => s.key), ['http']);
  assert.deepEqual(g!.sections![2]!.rows[0]!.links, [], 'a row with nothing to filter by has no filtered link');
  const literal = await exec({ action: 'view', panel: 'things', where: { op: 'eq', field: 'gate', value: '$row.gate' } }) as PanelView;
  assert.deepEqual((literal.groups[0]!.sections ?? []).flatMap(s => s.rows), [], 'a filter given to view is values: a "$" in one is not a placeholder');
  assert.match(String((await exec({ action: 'view', panel: 'things', where: { op: 'eq', field: 'gate' } }) as { message: string }).message),
    /^where/, 'and one that is no condition is refused, naming where in it');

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
  const unshown = await exec({ action: 'run', panel: 'things', verb: 'verbs.1' }) as { message?: string };
  assert.match(String(unshown.message ?? unshown), /no "visible" list/, 'a $visible verb is refused without the list, not run on every row');
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'verbs.1', visible: [] }), { kind: 'done', message: 'did  as undefined in undefined' },
    'an empty list still runs');
  const err = await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.2', selected: 'a' }) as { message?: string };
  assert.match(String(err.message ?? err), /not registered/);
});

test('control-ui: a grouping\'s verbs act on each section: by its key, its rows, or each row in turn', async () => {
  const { m, reg } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  const tool = (name: string, run: (p: Record<string, unknown>) => unknown): void => reg.set(name, {
    name, description: '', inputSchema: { type: 'object' },
    executor: { async *execute(p) { yield { type: 'result', value: run(p as Record<string, unknown>) }; } },
  });
  const entries = [
    { id: 'a', gate: 'fs.read', subject: '/x', sid: 's-a', n: 1 },
    { id: 'b', gate: 'fs.read', subject: '/y', n: 2 },
    { id: 'c', gate: 'http',    subject: 'h',  gone: true },
    { id: 'd', subject: 'nameless' },
  ];
  const zapped: unknown[] = [];
  tool('things', () => ({ entries }));
  tool('bulk', p => ({ said: `${(p.ids as string[]).join(',')} in ${String(p.key)}` }));
  tool('zap', p => { if (p.id === 'b') throw new Error('no b'); zapped.push([p.id, p.why]); return {}; });
  ui.register({
    name: 'things',
    groups: [{ list: { tool: 'things' }, rows: 'entries', item: { id: 'id',
      fields: [{ path: 'subject', as: ['label', 'color: teal'] }, { path: 'gate', as: 'id' }, { path: 'n', as: 'number' }, { path: 'sid', as: 'session' }],
      verbs: [
        { name: 'Open conversation', when: { op: 'exists', field: 'sid', value: true }, do: { session: '$row.sid' } },
        { name: 'Zap', when: { op: 'not', clause: { op: 'eq', field: 'gone', value: true } }, input: { why: { prompt: 'Why?' } }, do: { tool: 'zap', params: { id: '$selected', why: '$input.why' } } },
        { name: 'Show', when: { op: 'exists', field: 'gate', value: true }, do: { file: { namespace: 'logs', name: '$row.subject' } } },
      ] },
      by: [{ path: 'gate', verbs: [
        { name: 'Open', when: { op: 'exists', field: 'key', value: true }, do: { session: '$key' } },
        { name: 'Bulk', do: { tool: 'bulk', params: { ids: '$rows', key: '$key' } }, result: 'said' },
        { name: 'Zap all', do: { each: 'Zap' } },
        { name: 'Big', when: { op: 'eq', field: 'count', value: 2 }, do: 'Look at $key' },
        { name: 'Log', when: { op: 'exists', field: 'key', value: true }, do: { file: { namespace: 'logs', name: '$key' } } },
      ] }, 'n'] }],
  });
  const exec = async (req: Record<string, unknown>): Promise<unknown> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute(req, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return (last as { value?: unknown; message?: string }).value ?? last;
  };
  const view = await exec({ action: 'view', panel: 'things' }) as PanelView;
  const sections = view.groups[0]!.sections!;
  assert.deepEqual(sections.map(s => [s.key, s.verbs.map(v => v.name)]),
    [['fs.read', ['Open', 'Bulk', 'Zap all', 'Big', 'Log']], ['http', ['Open', 'Bulk', 'Zap all', 'Log']], [null, ['Bulk', 'Zap all']]],
    'a section verb\'s when is tested against { key, count }');
  assert.deepEqual(sections[0]!.verbs.slice(0, 3), [
    { ref: 'groups.0.by.0.verbs.0', name: 'Open', opens: 'session' },
    { ref: 'groups.0.by.0.verbs.1', name: 'Bulk' },
    { ref: 'groups.0.by.0.verbs.2', name: 'Zap all', input: { why: { prompt: 'Why?' } } },
  ], 'what a verb opens is said, and each carries the inputs of the verb it names');
  const a = sections[0]!.rows[0]!;
  assert.deepEqual(a.verbs.map(v => [v.name, v.opens]), [['Open conversation', 'session'], ['Zap', undefined], ['Show', 'file']]);
  assert.deepEqual(a.fields.at(-1), { kind: 'session', styles: [], value: 's-a' });
  assert.deepEqual(a.fields[0], { kind: 'label', styles: ['color: teal'], value: '/x' }, 'a colour is a style like the others, passed on as written');
  const byN = await exec({ action: 'view', panel: 'things', group: 'n' }) as PanelView;
  assert.equal(byN.groups[0]!.sections, undefined, 'an ordering has no sections, so no section verbs');

  const run = (verb: number, req: Record<string, unknown> = {}): Promise<unknown> =>
    exec({ action: 'run', panel: 'things', verb: `groups.0.by.0.verbs.${verb}`, ...req });
  assert.deepEqual(await run(0, { key: 'http' }), { kind: 'session', id: 'http' });
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.0', selected: 'a' }), { kind: 'session', id: 's-a' },
    'a conversation is opened by a verb, with $row read afresh');
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.2', selected: 'a' }),
    { kind: 'file', namespace: 'logs', name: '/x' }, 'a file is opened by its namespace and name, for the frontend to open its own way');
  assert.deepEqual(await run(4, { key: 'http' }), { kind: 'file', namespace: 'logs', name: 'http' });
  assert.deepEqual(await run(1, { key: 'fs.read' }), { kind: 'done', message: 'a,b in fs.read' });
  assert.deepEqual(await run(1, { key: 'fs.read', where: { op: 'eq', field: 'subject', value: '/x' } }), { kind: 'done', message: 'a in fs.read' },
    '$rows are the section\'s rows the view\'s where passed');
  assert.deepEqual(await run(1, { key: null }), { kind: 'done', message: 'd in null' }, 'the section without a value has the key null');
  assert.deepEqual(await run(3, { key: 'fs.read' }), { kind: 'prompt', text: 'Look at "fs.read"' });
  const each = await run(2, { key: 'fs.read', input: { why: 'tidy' } }) as { kind: string; message: string };
  assert.equal(each.kind, 'done');
  assert.match(each.message, /^Zap all: 1 done, 1 failed\nb: .*no b/, 'a failure is reported and the rest still run');
  assert.deepEqual(zapped, [['a', 'tidy']], 'the named verb runs on each row, with the inputs asked once');
  assert.deepEqual(await run(2, { key: 'http' }), { kind: 'done', message: 'Zap all: 0 done, 1 passed over' }, 'a row its when does not hold for is passed over');
  const err = await run(0, {}) as { message?: string };
  assert.match(String(err.message ?? err), /no "key"/);
});

test('control-ui: a keys grouping offers one per key the rows have, and its section verbs find the same sections', async () => {
  const { m, reg } = machine({ Vault: {} });
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  const tool = (name: string, run: (p: Record<string, unknown>) => unknown): void => reg.set(name, {
    name, description: '', inputSchema: { type: 'object' },
    executor: { async *execute(p) { yield { type: 'result', value: run(p as Record<string, unknown>) }; } },
  });
  const entries = [
    { id: 'a', gate: 'connect', subject: { function: 'f', origin: 'https://x' } },
    { id: 'b', gate: 'connect', subject: { function: 'g', origin: 'https://x' } },
    { id: 'c', gate: 'read',    subject: { path: '/tmp/', 'a.b': 1 } },
    { id: 'd', gate: 'read',    subject: {} },
  ];
  tool('things', () => ({ entries }));
  tool('bulk', p => ({ said: `${(p.ids as string[]).join(',')} in ${String(p.key)}` }));
  const verbs = [{ name: 'Bulk', do: { tool: 'bulk', params: { ids: '$rows', key: '$key' } }, result: 'said' }];
  ui.register({
    name: 'things',
    groups: [{ list: { tool: 'things' }, rows: 'entries', by: ['gate', { keys: 'subject', verbs }],
      item: { id: 'id', fields: [{ path: 'gate', as: 'label' }, { path: 'subject.path', as: 'id', title: 'Path' }] } }],
  } as Panel);
  const exec = async (req: Record<string, unknown>): Promise<unknown> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute(req, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return (last as { value?: unknown; message?: string }).value ?? last;
  };
  const view = await exec({ action: 'view', panel: 'things' }) as PanelView;
  assert.deepEqual(view.grouping, { current: 'gate', options: [
    { path: 'gate', label: 'gate', kind: 'label' },
    { path: 'subject.function', label: 'function' },
    { path: 'subject.origin', label: 'origin' },
    { path: 'subject.path', label: 'Path', kind: 'id' },
  ] }, 'one per key any row has, by name, labelled with the key or its field\'s title; a key no path can name is passed over');
  const byOrigin = await exec({ action: 'view', panel: 'things', group: 'subject.origin' }) as PanelView;
  const sections = byOrigin.groups[0]!.sections!;
  assert.deepEqual(sections.map(s => [s.key, s.rows.map(r => r.id)]), [['https://x', ['a', 'b']], [null, ['c', 'd']]],
    'a row without the key is in the section without one');
  assert.deepEqual(sections[0]!.verbs, [{ ref: 'groups.0.by.1.key.origin.verbs.0', name: 'Bulk' }], 'the ref carries the key');
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.by.1.key.origin.verbs.0', key: 'https://x' }),
    { kind: 'done', message: 'a,b in https://x' });
  assert.deepEqual(await exec({ action: 'run', panel: 'things', verb: 'groups.0.by.1.key.function.verbs.0', key: 'g' }),
    { kind: 'done', message: 'b in g' });
  for (const verb of ['groups.0.by.1.verbs.0', 'groups.0.by.0.key.origin.verbs.0']) {
    const err = await exec({ action: 'run', panel: 'things', verb, key: 'x' }) as { message?: string };
    assert.match(String(err.message ?? err), /No verb at/, `${verb}: a keys grouping's ref names a key, and only its ref does`);
  }
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item, by: [{ keys: '' }, { keys: 's', path: 'p' }, { keys: 's', verbs: [{ name: 'x' }] }] }] })),
    ['groups.0.by.0.keys', 'groups.0.by.1', 'groups.0.by.2.verbs.0']);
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
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: 'a[0]', item: { ...item, fields: [{ path: 'x', as: 'fancy', when: { op: 'eq', field: 'a', value: '' } }] } }] })),
    ['groups.0.rows', 'groups.0.item.fields.0.as']);
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', by: ['gate', 'a.b'], item }, { list: { tool: 't' }, rows: '', by: [''], item },
    { list: { tool: 't' }, rows: '', by: 'gate', item }, { list: { tool: 't' }, rows: '', by: [], item }] })),
    ['groups.1.by.0', 'groups.2.by', 'groups.3.by'], 'a list of paths, never the row itself');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, fields: [{ path: 'x', as: 'badge', when: '!x' }] } }] })),
    ['groups.0.item.fields.0.when'], 'a condition is a filter, not the old string form');
  const fields = (...fs: unknown[]): Record<string, unknown> => panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, fields: fs } }] });
  assert.deepEqual(at(fields({ path: 'x', as: ['label', 'strike', 'error'] }, { path: 'y', as: ['text'] })), []);
  assert.deepEqual(at(fields({ path: 'x', as: ['strike'] }, { path: 'y', as: ['label', 'id'] }, { path: 'z', as: ['label', 'bold'] }, { path: 'w', as: 'strike' })),
    ['groups.0.item.fields.0.as', 'groups.0.item.fields.1.as', 'groups.0.item.fields.2.as', 'groups.0.item.fields.3.as'],
    'exactly one kind, and only known styles');
  assert.deepEqual(at(fields({ path: 'x', as: ['badge', 'color: green'] }, { path: 'y', as: ['label', 'color:#2a7'] }, { path: 'z', as: ['id', 'color: oklch(70% 0.1 150 / 50%)'] })), []);
  assert.deepEqual(at(fields({ path: 'x', as: ['badge', 'color: red; background: url(x)'] }, { path: 'y', as: ['badge', 'color: red', 'color: blue'] },
    { path: 'z', as: ['badge', 'background: red'] })),
    ['groups.0.item.fields.0.as', 'groups.0.item.fields.1.as', 'groups.0.item.fields.2.as'], 'a colour is one CSS colour, and nothing more');
  assert.deepEqual(at(fields({ path: 'x', as: 'label', when: { op: 'not', clause: { op: 'arrayContains', field: 'rt', value: '$runtime' } } },
    { path: 'y', as: 'label', when: { op: 'arrayContains', field: 'rt', value: '$selected' } })),
    ['groups.0.item.fields.1.when.value'], 'a condition compares with what is known without a row');
  assert.deepEqual(at(fields({ path: 'x', as: 'label', when: { op: 'and', clauses: [{ op: 'exists', field: 'a', value: true }, { op: 'or', clauses: [{ op: 'eq', field: 'c', value: '$runtime' }, { op: 'eq', field: 'b', value: 3 }] }] } })), []);
  assert.deepEqual(at(fields({ path: 'x', as: 'label', when: { op: 'and', clauses: [] } },
    { path: 'y', as: 'label', when: { op: 'or', clauses: [{ op: 'exists', field: 'a', value: true }, { op: 'not', clause: { op: 'truthy', field: 'b' } }] } },
    { path: 'z', as: 'label', when: { op: 'not', clause: { op: 'eq', field: 'b', value: null } } },
    { path: 'v', as: 'label', when: { op: 'or', clauses: [{ op: 'eq', field: 'c', value: '$session' }, { op: 'in', field: 'c', value: ['a', '$row.x'] }] } })),
    ['groups.0.item.fields.0.when.clauses', 'groups.0.item.fields.1.when.clauses.1.clause.op', 'groups.0.item.fields.2.when.clause.value',
     'groups.0.item.fields.3.when.clauses.1.value'], 'a filter is checked as a store query is, and each placeholder where it sits');

  const verbed = { ...item, fields: [{ path: 'name', as: 'label' }, { path: 'n', as: 'number' }],
    verbs: [{ name: 'Del', do: { tool: 't', params: { id: '$selected' } } }, { name: 'Ask', do: 'Explain $selected' }] };
  const by = (...verbs: unknown[]): Record<string, unknown> =>
    panel({ groups: [{ list: { tool: 't' }, rows: '', item: verbed, by: [{ path: 'g', verbs }] }] });
  assert.deepEqual(at(by({ name: 'a', do: { session: '$key' } }, { name: 'b', do: { tool: 't', params: { ids: '$rows' } } }, { name: 'c', do: { each: 'Del' } })), []);
  assert.deepEqual(at(by({ name: 'a', do: { tool: 't', params: { id: '$selected' } } }, { name: 'b', do: 'Look at $row.x' })),
    ['groups.0.by.0.verbs.0.do.params.id', 'groups.0.by.0.verbs.1.do'], 'a section has no row');
  assert.deepEqual(at(by({ name: 'a', do: { each: 'Nope' } }, { name: 'b', do: { each: 'Ask' } }, { name: 'c', do: { each: 'Del' }, input: { x: { prompt: '?' } } })),
    ['groups.0.by.0.verbs.0.do.each', 'groups.0.by.0.verbs.1.do.each', 'groups.0.by.0.verbs.2'],
    'each names a verb of the item that calls a tool, and asks its inputs');
  assert.deepEqual(at(by({ name: 'a', do: { session: '$key' }, url: 'u' })), ['groups.0.by.0.verbs.0'], 'opening a conversation has no url');
  assert.deepEqual(at(by({ name: 'a', do: { file: { namespace: 'ws', name: '$key' } } })), []);
  assert.deepEqual(at(by({ name: 'a', do: { file: { namespace: 'ws' } } }, { name: 'b', do: { file: 'x' } },
    { name: 'c', do: { file: { namespace: '$row.ns', name: 'x/$key' } } }, { name: 'd', do: { file: { namespace: 'ws', name: '$key' } }, result: 'r' })),
    ['groups.0.by.0.verbs.0.do.file', 'groups.0.by.0.verbs.1.do.file', 'groups.0.by.0.verbs.2.do.file.namespace', 'groups.0.by.0.verbs.3'],
    'a file is { namespace, name }, each a literal or one placeholder in scope, and opening it has no result');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: verbed, by: [{ path: 'n', verbs: [{ name: 'a', do: 'x' }] }] }] })),
    ['groups.0.by.0.verbs'], 'an ordering has no sections, so no verbs');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, verbs: [
    { name: 'a', do: { each: 'b' } }, { name: 'b', do: { tool: 't', params: { k: '$key', r: '$rows' } } }] } }] })),
    ['groups.0.item.verbs.0.do', 'groups.0.item.verbs.1.do.params.k', 'groups.0.item.verbs.1.do.params.r'], '$key, $rows and each are a section\'s');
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

test('control-ui: a row that is a stored item is offered the verbs added for every stored item (#140)', async () => {
  const { m, reg, notes } = machine();
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  const calls: unknown[] = [];
  const tool = (name: string, run: (p: Record<string, unknown>) => unknown): void => reg.set(name, {
    name, description: '', inputSchema: { type: 'object' },
    executor: { async *execute(p) { calls.push([name, p]); yield { type: 'result', value: run(p as Record<string, unknown>) }; } },
  });
  tool('docs', () => ({ rows: [{ id: 'a', key: 'doc-a', name: 'A' }, { id: 'b', name: 'B' }] }));
  tool('notes', () => ({ rows: [{ id: 'n1', name: 'N' }] }));
  // Destinations per namespace: `notes` has none, so nothing on its rows can be answered.
  tool('dest', p => ({ to: p.namespace === 'docs' ? [{ id: 'x', label: 'Ex' }, { id: 'y' }, { label: 'no id' }] : [] }));
  tool('give', p => ({ said: `${String(p.ns)}/${String(p.id)} to ${String(p.to)}` }));

  ui.register({ name: 'docs', groups: [{ list: { tool: 'docs' }, rows: 'rows',
    item: { id: 'id', store: { namespace: 'docs', id: 'key' }, fields: [{ path: 'name', as: 'label' }], verbs: [{ name: 'Own', do: 'Look at $selected' }] } }] });
  ui.register({ name: 'notes', groups: [{ list: { tool: 'notes' }, rows: 'rows',
    item: { id: 'id', store: { namespace: 'notes' }, fields: [{ path: 'name', as: 'label' }] } }] });
  ui.register({ name: 'plain', groups: [{ list: { tool: 'notes' }, rows: 'rows', item: { id: 'id', fields: [{ path: 'name', as: 'label' }] } }] });
  notes.length = 0;
  const set: StoreVerbs = { name: 'give', verbs: [
    { name: 'Give', input: { to: { prompt: 'To whom?', choices: { call: { tool: 'dest', params: { namespace: '$store.namespace' } }, rows: 'to', value: 'id', text: 'label' } } },
      do: { tool: 'give', params: { ns: '$store.namespace', id: '$store.id', to: '$input.to' } }, result: 'said' },
    { name: 'Absent', do: { tool: 'missing', params: { id: '$store.id' } } },
  ] };
  const added = ui.addStoreVerbs(set);
  assert.deepEqual(notes.map(n => (n as { name: string }).name), ['give'], 'announced as a change to what the panels draw');

  const exec = async (req: Record<string, unknown>): Promise<unknown> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute(req, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return (last as { value?: unknown; message?: string }).value ?? last;
  };
  const docs = await exec({ action: 'view', panel: 'docs' }) as PanelView;
  const [a, b] = docs.groups[0]!.rows;
  assert.deepEqual(a!.verbs.map(v => v.ref), ['groups.0.item.verbs.0', 'groups.0.item.store.give.0'],
    'after the row\'s own, and not one whose tool is not registered');
  assert.deepEqual(a!.verbs[1]!.input!.to!.choices, [{ value: 'x', text: 'Ex' }, { value: 'y', text: 'y' }], 'an entry without a value is left out');
  assert.deepEqual(b!.verbs.map(v => v.ref), ['groups.0.item.verbs.0'], 'a row without an id where its item says is no stored item');
  assert.equal(calls.filter(c => (c as [string])[0] === 'dest').length, 1, 'the choices of every row of one namespace are one call');

  const notesView = await exec({ action: 'view', panel: 'notes' }) as PanelView;
  assert.deepEqual(notesView.groups[0]!.rows[0]!.verbs, [], 'nothing to choose from: the verb is not offered');
  const plain = await exec({ action: 'view', panel: 'plain' }) as PanelView;
  assert.deepEqual(plain.groups[0]!.rows[0]!.verbs, [], 'a row that is no stored item is offered none');

  assert.deepEqual(await exec({ action: 'run', panel: 'docs', verb: 'groups.0.item.store.give.0', selected: 'a', input: { to: 'x' } }),
    { kind: 'done', message: 'docs/doc-a to x' }, '$store.id is the row\'s, read afresh, at the path its item says');
  const gone = await exec({ action: 'run', panel: 'docs', verb: 'groups.0.item.store.give.0', selected: 'b', input: { to: 'x' } }) as { message?: string };
  assert.match(String(gone.message ?? gone), /no stored item/);
  const stale = await exec({ action: 'run', panel: 'docs', verb: 'groups.0.item.store.other.0', selected: 'a' }) as { message?: string };
  assert.match(String(stale.message ?? stale), /No verb at/);
  const listed = await exec({ action: 'list' }) as { registered: string[] };
  assert.ok(listed.registered.includes('dest') && listed.registered.includes('give'), 'the tools a store verb calls are reported with the panels\'');

  added.withdraw();
  const after = await exec({ action: 'view', panel: 'docs' }) as PanelView;
  assert.deepEqual(after.groups[0]!.rows[0]!.verbs.map(v => v.ref), ['groups.0.item.verbs.0'], 'withdrawn, the rows offer their own alone');
  assert.deepEqual(ui.storeVerbs(), []);

  const problems = (v: unknown): string[] => checkStoreVerbs(v).problems.map(p => p.at);
  assert.deepEqual(problems(set), []);
  assert.deepEqual(problems({ name: 'a.b', verbs: [] }), ['name', 'verbs']);
  assert.deepEqual(problems({ name: 's', verbs: [{ name: 'v', do: { tool: 't', params: { a: '$store.other', b: '$visible' } } },
    { name: 'w', input: { x: { prompt: '?', choices: { call: { tool: 't', params: { y: '$input.x' } }, rows: 'r' } } }, do: 'x' }] }),
    ['verbs.0.do.params.a', 'verbs.0.do.params.b', 'verbs.1.input.x.choices.call.params.y', 'verbs.1.input.x.choices'],
    'only namespace and id are a stored item\'s; choices are listed before any input is answered, and need a value');
  assert.throws(() => ui.addStoreVerbs({ name: '', verbs: [] }), PanelError);
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, verbs: [{ name: 'v', do: { tool: 't', params: { id: '$store.id' } } }] } }] })),
    ['groups.0.item.verbs.0.do.params.id'], 'a row that is no stored item has no $store');
  assert.deepEqual(at(panel({ groups: [{ list: { tool: 't' }, rows: '', item: { ...item, store: { namespace: '' } } },
    { list: { tool: 't' }, rows: '', item: { ...item, store: 'docs' } }] })), ['groups.0.item.store.namespace', 'groups.1.item.store']);
});

test('control-ui: a hidden panel is not there but for list, and its tools are not called', async () => {
  const { m, reg, notes, stored } = machine();
  await plugin.setup!(m);
  const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
  let listings = 0;
  reg.set('things', { name: 'things', description: '', inputSchema: { type: 'object' },
    executor: { async *execute() { listings++; yield { type: 'result', value: { rows: [{ id: 'a', name: 'A' }] } }; } } });
  ui.register(panel({ name: 'things', title: 'Things', groups: [{ list: { tool: 'things' }, rows: 'rows', item: { id: 'id', fields: [{ path: 'name', as: 'label' }] } }] }) as unknown as Panel);
  ui.register(panel({ name: 'other', groups: [{ list: { tool: 'things' }, rows: 'rows', item: { id: 'id', fields: [{ path: 'name', as: 'label' }],
    links: [{ panel: 'things', where: { op: 'eq', field: 'id', value: '$selected' } }] } }],
    verbs: [{ name: 'Pick', input: { which: { prompt: 'Which?', choices: { panel: 'things' } } }, do: 'Pick $input.which' }] }) as unknown as Panel);
  const exec = async (req: Record<string, unknown>): Promise<{ type: string; value?: unknown; message?: string }> => {
    let last: unknown;
    for await (const e of reg.get('control_ui')!.executor.execute(req, { session: { id: 's1' }, signal: new AbortController().signal } as never)) last = e;
    return last as { type: string; value?: unknown; message?: string };
  };
  type Listed = { panels: (Panel & { hidden?: boolean })[]; registered: string[]; shown: string[] };

  notes.length = 0;
  assert.deepEqual(await exec({ action: 'hide', panel: 'things' }), { type: 'result', value: { panel: 'things', hidden: true } });
  assert.deepEqual(stored.get('hidden'), ['things'], 'kept in settings, as a list');
  assert.deepEqual(notes.map(n => (n as { operation: string }).operation), ['removed'], 'gone, to a frontend');
  await exec({ action: 'hide', panel: 'things' });
  assert.equal(notes.length, 1, 'hiding it again changes nothing');

  const listed = (await exec({ action: 'list' })).value as Listed;
  assert.deepEqual(listed.panels.map(p => [p.name, p.hidden]),
    [['plugins', false], ['providers', false], ['gates', false], ['things', true], ['other', false], ['panels', undefined]],
    'list names every panel, saying which are hidden; the panels panel last, and not hideable');
  assert.ok(!listed.shown.includes('things') && listed.shown.includes('other') && listed.shown.includes('panels'));

  listings = 0;
  assert.equal((await exec({ action: 'view', panel: 'things' })).message, 'No panel "things"');
  assert.equal(listings, 0, 'its tools are not called');
  const other = (await exec({ action: 'view', panel: 'other' })).value as PanelView;
  assert.deepEqual(other.groups[0]!.rows[0]!.links, [], 'nor linked to');
  assert.deepEqual(other.verbs, [], 'nor offered as choices: so the verb choosing from it, with none, is not offered');
  assert.equal((await exec({ action: 'run', panel: 'things', verb: 'groups.0.item.verbs.0', selected: 'a' })).message, 'No panel "things"');

  const cog = (await exec({ action: 'view', panel: 'panels' })).value as PanelView;
  const verbsOf = (id: string): string[] => cog.groups[0]!.rows.find(r => r.id === id)!.verbs.map(v => v.name);
  assert.deepEqual([verbsOf('things'), verbsOf('other'), verbsOf('panels')], [['Show'], ['Hide'], []]);
  assert.deepEqual(cog.groups[0]!.rows.find(r => r.id === 'things')!.fields.map(f => [f.kind, f.styles, f.value]),
    [['label', ['strike'], 'Things'], ['badge', [], 'hidden'], ['text', [], 'things']]);
  assert.equal((await exec({ action: 'hide', panel: 'panels' })).type, 'error', 'the panels panel cannot be hidden');
  assert.equal((await exec({ action: 'hide', panel: 'nonesuch' })).message, 'No panel "nonesuch"');

  const show = cog.groups[0]!.rows.find(r => r.id === 'things')!.verbs[0]!;
  assert.deepEqual((await exec({ action: 'run', panel: 'panels', verb: show.ref, selected: 'things' })).value, { kind: 'done' });
  assert.deepEqual(stored.get('hidden'), [], 'stored without it, which overrides an install\'s default');
  assert.equal(((await exec({ action: 'view', panel: 'things' })).value as PanelView).groups[0]!.rows.length, 1);
});

test('control-ui: placeholders keep their type in params and are quoted in prompts', () => {
  const b = { selected: 'a"b', visible: ['x', 'y'], row: { invoke: { tool: 'bash' } }, input: { spec: 'pkg' } };
  assert.deepEqual(bindParams({ ids: '$visible', one: ['$selected'], t: '$row.invoke.tool', lit: '$$selected', n: 3 }, b),
    { ids: ['x', 'y'], one: ['a"b'], t: 'bash', lit: '$selected', n: 3 });
  assert.equal(bindPrompt('Remove $selected, not $$5 ($input.spec)', b), 'Remove "a\\"b", not $5 ("pkg")');
  const eq = (field: string, value: string | number | boolean) => ({ op: 'eq', field, value }) as const;
  assert.equal(holds({ effect: 'deny' }, eq('effect', 'deny')), true);
  assert.equal(holds({ count: 2 }, eq('count', '2')), false, 'type-strict, as in a store query');
  assert.equal(holds({}, { op: 'not', clause: eq('enabled', true) }), true, 'absent is not true');
  assert.equal(holds({ configuredVia: null }, { op: 'exists', field: 'configuredVia', value: false }), true, 'null is missing');
  assert.equal(holds({}, { op: 'neq', field: 'name', value: '' }), false, 'neq never holds for a missing value');
  const runs = { op: 'arrayContains', field: 'rt', value: '$runtime' } as const;
  assert.equal(holds({ rt: ['node', 'browser'] }, runs, { runtime: 'node' }), true);
  assert.equal(holds({ rt: ['browser'] }, { op: 'not', clause: runs }, { runtime: 'node' }), true);
  assert.equal(holds({ rt: ['node'] }, runs), false, 'a placeholder with nothing to bind: the condition does not hold');
  assert.equal(holds({ rt: ['node'] }, { op: 'not', clause: runs }), false, 'not even negated');
  assert.equal(holds({ price: '$5' }, eq('price', '$$5')), true);
  assert.equal(holds({ b: 1 }, { op: 'or', clauses: [eq('a', 1), { op: 'and', clauses: [eq('b', 1), { op: 'exists', field: 'c', value: false }] }] }), true);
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
