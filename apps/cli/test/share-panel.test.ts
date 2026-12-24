import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPrincipalCarrier, runAs, type MatbotMachine, type Tool } from '@matatbread/matbot-plugin-api';
import { HookRegistry } from '../../../core/src/hooks.js';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { ProfilesStorageBackend, shareVerbs, sharedPanel } from '@matatbread/matbot-storage-profiles';
import { plugin as controlUi, checkStoreVerbs, checkStructure } from '@matatbread/matbot-control-ui';
import type { FrontendControlUI, PanelView, RunOutcome } from '@matatbread/matbot-control-ui-types';
import { NO_FILE_SYMLINKS } from './fixtures/file-symlinks.ts';

// #140: sharing offered wherever a row is a stored item, and a panel of what is shared in and out. Driven
// through control-ui against the real backend and the real `share` tool, as two profiles see it.
installPrincipalCarrier(createAlsPrincipalCarrier());

type Doc = { id: string; version: string; title?: string };
const A = { id: 'alice', type: 'user' as const };
const B = { id: 'bob',   type: 'user' as const };

async function withMachine(fn: (x: { backend: ProfilesStorageBackend; exec: (as: typeof A, req: Record<string, unknown>) => Promise<unknown>; ui: FrontendControlUI }) => Promise<void>): Promise<void> {
  const dir     = await mkdtemp(join(tmpdir(), 'matbot-share-panel-'));
  const backend = await ProfilesStorageBackend.open(dir);
  const reg = new Map<string, Tool>();
  const m = {
    settings: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {}, entries: async () => ({}) }),
    tools: { list: () => [...reg.values()], resolve: (n: string) => reg.get(n) ?? null, register: (t: Tool) => { reg.set(t.name, t); }, remove: (n: string) => { reg.delete(n); }, removeByPlugin: () => {} },
    hooks: new HookRegistry(),
    Notifier: { notify() {}, consume() {} },
    mounted: { observe() {} },
    register: async (k: string, v: unknown) => { (m as unknown as Record<string, unknown>)[k] = v; },
  } as unknown as MatbotMachine;
  try {
    await controlUi.setup!(m);
    const ui = (m as unknown as { FrontendControlUI: FrontendControlUI }).FrontendControlUI;
    const { createShareTool } = await import('../../../plugins/storage/profiles/src/tool.ts');
    reg.set('share', createShareTool(() => backend, () => undefined) as Tool);
    ui.addStoreVerbs(shareVerbs);
    ui.register(sharedPanel);
    ui.register({ name: 'notes', groups: [{ list: { tool: 'notes' }, rows: 'items',
      item: { id: 'id', store: { namespace: 'sessions' }, fields: [{ path: 'id', as: 'label' }] } }] });
    reg.set('notes', { name: 'notes', description: '', inputSchema: { type: 'object' }, executor: { async *execute() {
      yield { type: 'result', value: { items: (await backend.createStore<Doc>('sessions').query({})).items } };
    } } });
    await backend.createProfile('alice', ['sessions']);
    await backend.createProfile('bob', ['sessions']);
    await backend.createProfile('carol', ['skills']);
    const exec = (as: typeof A, req: Record<string, unknown>): Promise<unknown> => runAs(as, async () => {
      let last: { type: string; value?: unknown; message?: string } | undefined;
      for await (const e of reg.get('control_ui')!.executor.execute({ ...req, context: { profile: as.id } }, { session: { id: 's' }, signal: new AbortController().signal } as never)) last = e as typeof last;
      if (last?.type === 'error') throw new Error(last.message);
      return last?.value;
    });
    await fn({ backend, exec, ui });
  } finally {
    await backend.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('share: its verbs and panel are well formed', () => {
  assert.deepEqual(checkStoreVerbs(shareVerbs).problems, []);
  assert.deepEqual(checkStructure(sharedPanel).problems, []);
});

test('share: a stored row offers Share to the profiles that can take it, and the Shared panel lists both sides (#140)', { skip: NO_FILE_SYMLINKS }, async () => {
  await withMachine(async ({ backend, exec }) => {
    await runAs(A, () => backend.createStore<Doc>('sessions').set('s1', { id: 's1', version: '1' }));

    const view = await exec(A, { action: 'view', panel: 'notes' }) as PanelView;
    const [share, copy] = view.groups[0]!.rows[0]!.verbs;
    assert.deepEqual([share?.name, copy?.name], ['Share', 'Copy to']);
    assert.deepEqual(share!.input!.target!.choices, [{ value: 'bob', text: 'bob' }],
      'not alice, who is asking, nor carol, who does not isolate sessions');

    assert.deepEqual(await exec(A, { action: 'run', panel: 'notes', verb: share!.ref, selected: 's1', input: { target: 'bob' } }), { kind: 'done' } satisfies RunOutcome);
    const refused = await exec(A, { action: 'run', panel: 'notes', verb: share!.ref, selected: 's1', input: { target: 'carol' } }).then(() => '', (e: Error) => e.message);
    assert.match(refused, /doesn't isolate "sessions"/, 'what the UI would not offer, the tool refuses');

    const mine = await exec(A, { action: 'view', panel: 'shared' }) as PanelView;
    const [withMe, byMe] = mine.groups;
    assert.deepEqual(withMe!.sections ?? withMe!.rows, [], 'nothing shared with alice');
    const out = byMe!.sections!.flatMap(s => s.rows);
    assert.deepEqual([byMe!.sections!.map(s => s.key), out.map(r => r.id)], [['sessions'], ['sessions/s1>bob']], 'grouped by kind');
    assert.ok(out[0]!.fields.some(f => f.title === 'shared with' && f.value === 'bob'));

    const theirs = await exec(B, { action: 'view', panel: 'shared' }) as PanelView;
    const into = theirs.groups[0]!.sections!.flatMap(s => s.rows);
    assert.deepEqual([theirs.groups[0]!.sections!.map(s => s.key), into.map(r => r.id)], [['sessions'], ['sessions/s1']]);
    assert.ok(into[0]!.fields.some(f => f.title === 'shared by' && f.value === 'alice'));
    assert.deepEqual(into[0]!.verbs.map(v => v.name), ['Open conversation', 'Unshare']);
    const bobsNotes = await exec(B, { action: 'view', panel: 'notes' }) as PanelView;
    const shareFromBob = bobsNotes.groups[0]!.rows.find(r => r.id === 's1')!.verbs.find(v => v.name === 'Share')!;
    const reshare = await exec(B, { action: 'run', panel: 'notes', verb: shareFromBob.ref, selected: 's1', input: { target: 'alice' } }).then(() => '', (e: Error) => e.message);
    assert.match(reshare, /shared in/, 'offered on a shared-in row, and refused by the tool');

    // Bob takes it out of his own view; alice sees it is no longer shared.
    const unshare = into[0]!.verbs.find(v => v.name === 'Unshare')!;
    await exec(B, { action: 'run', panel: 'shared', verb: unshare.ref, selected: 'sessions/s1' });
    assert.equal(await runAs(B, () => backend.createStore<Doc>('sessions').get('s1')), null);
    const after = await exec(A, { action: 'view', panel: 'shared' }) as PanelView;
    assert.deepEqual(after.groups[1]!.sections ?? after.groups[1]!.rows, []);

    // And alice can withdraw what she shared from her side.
    await exec(A, { action: 'run', panel: 'notes', verb: share!.ref, selected: 's1', input: { target: 'bob' } });
    const again = (await exec(A, { action: 'view', panel: 'shared' }) as PanelView).groups[1]!.sections!.flatMap(s => s.rows);
    await exec(A, { action: 'run', panel: 'shared', verb: again[0]!.verbs.find(v => v.name === 'Unshare')!.ref, selected: again[0]!.id });
    assert.equal(await runAs(B, () => backend.createStore<Doc>('sessions').get('s1')), null);
    assert.ok(await runAs(A, () => backend.createStore<Doc>('sessions').get('s1')), 'the owner keeps it');
  });
});

test('share: with nowhere to share into, a stored row offers neither verb (#140)', async () => {
  await withMachine(async ({ backend, exec }) => {
    await runAs(B, () => backend.createStore<Doc>('sessions').set('s2', { id: 's2', version: '1' }));
    await backend.setIsolated('alice', ['skills']);
    const view = await exec(B, { action: 'view', panel: 'notes' }) as PanelView;
    assert.deepEqual(view.groups[0]!.rows[0]!.verbs, []);
  });
});
