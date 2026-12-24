import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePluginSettings, type SettingsDoc } from '@matatbread/matbot-core';
import { createDefaultGate, DEFAULT_GATE_SETTINGS_NS } from '../../../core/src/default-gate/gate.js';
import { slugSettingsNamespace } from '../../../core/src/settings.js';
import {
  permitted, refused, type MatbotMachine, type PermissionDecision, type PermissionRequest, type PluginSettings, type Store,
  type ToolContext,
} from '@matatbread/matbot-plugin-api';
import { Grants, sessionGrants } from '../../../plugins/function-tools/src/grants.ts';

// A grant names the function. A model that redefines a function — the one door it controls — would otherwise
// inherit what the reviewed text was allowed, so a redefinition forgets the function's allows unless the user
// permits that edit to keep them; its denials, which the user chose, are kept either way.

/** Settings over an in-memory store, and the stored document alone, as a host hands both to the policy. */
function settingsFor(namespace: string): { settings: PluginSettings; stored: () => Promise<Record<string, unknown>> } {
  const docs = new Map<string, unknown>();
  const store = {
    get:    async (id: string) => docs.get(id) ?? null,
    set:    async (id: string, doc: unknown) => { docs.set(id, doc); },
    cas:    async (id: string, _v: string, doc: unknown) => { docs.set(id, doc); return { ok: true }; },
    delete: async (id: string) => { docs.delete(id); },
  } as unknown as Store<SettingsDoc>;
  const id = slugSettingsNamespace(namespace);
  return { settings: makePluginSettings(store, namespace), stored: async () => (docs.get(id) as SettingsDoc | undefined)?.data ?? {} };
}

function policy() {
  const { settings, stored } = settingsFor(DEFAULT_GATE_SETTINGS_NS);
  const gate = createDefaultGate(settings, undefined, stored, () => ({}));
  return { gate, settings, machine: { PermissionGate: gate } as unknown as MatbotMachine };
}

function ctxIn(session: string, decide: (r: PermissionRequest) => PermissionDecision, asked: PermissionRequest[] = []): ToolContext {
  return {
    callId: 'c', session: { id: session, messages: [] }, signal: new AbortController().signal,
    gate: async (r: PermissionRequest) => { asked.push(r); return decide(r); },
  } as unknown as ToolContext;
}

const V1 = `probe() { return import('node:os').then(() => 1); }`;
const V2 = `probe() { return import('node:os').then(() => 2); }`;

const IMPORTS = {
  '*': [{ function: 'probe', module: 'node:os' }, { module: 'node:path' }, { function: 'other', module: 'node:os' }, { function: 'probe#S9', module: 'node:os' }],
};
const DENIED = { '*': [{ function: 'probe', module: 'node:fs' }] };

test('a permitted edit keeps the grants, asking about the function for this session only', async () => {
  const { settings, machine } = policy();
  await settings.set('tool_function.import', IMPORTS);
  const asked: PermissionRequest[] = [];
  assert.equal(await new Grants(machine).carry(ctxIn('S1', () => permitted('user'), asked), { kind: 'function', name: 'probe' },
    [{ tool: 'probe', before: V1, after: V2 }]), 'kept');
  assert.deepEqual(asked.map(r => [r.gate, r.subject, r.fallback, r.lifetimes]),
    [['tool_function.edit', { name: 'probe' }, false, ['session']]]);
  assert.deepEqual(await settings.get('tool_function.import'), IMPORTS);
});

test('an edit not permitted forgets the function\'s allows, and keeps its denials and everyone else\'s', async () => {
  const { settings, machine } = policy();
  await settings.set('tool_function.import', IMPORTS);
  await settings.set('deny:tool_function.import', DENIED);
  await settings.set('tool_function.connect', { '*': [{ function: 'probe', origin: 'https://a' }] });
  // What a tool it calls was allowed to do for it alone, under that tool's gate.
  await settings.set('http.request', { '*': [{ origin: 'https://a', caller: 'probe' }, { origin: 'https://a', caller: 'other' }] });
  // Nobody to ask (a background job, an HTTP call) is not permission either.
  for (const answer of [refused('user'), refused('fallback')]) {
    assert.equal(await new Grants(machine).carry(ctxIn('S1', () => answer), { kind: 'function', name: 'probe' },
      [{ tool: 'probe', before: V1, after: V2 }]), 'reset');
  }
  assert.deepEqual(await settings.get('tool_function.import'), { '*': IMPORTS['*'].filter(s => s.function !== 'probe') },
    'any function\'s, another function\'s and another session\'s same-named function\'s stay');
  assert.deepEqual(await settings.get('deny:tool_function.import'), DENIED);
  assert.equal(await settings.get('tool_function.connect'), undefined, 'every gate the function was granted under');
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://a', caller: 'other' }] }, 'and as the caller of another tool');
});

test('a text that only called tools is asked about too: a tool it called may have been allowed something for it', async () => {
  const { settings, machine } = policy();
  await settings.set('http.request', { '*': [{ origin: 'https://a', caller: 'probe' }] });
  const asked: PermissionRequest[] = [];
  const before = `probe() { return tool.http({ url: 'https://a' }); }`;
  assert.equal(await new Grants(machine).carry(ctxIn('S1', () => permitted('user'), asked), { kind: 'function', name: 'probe' },
    [{ tool: 'probe', before, after: before + ' ' }]), 'kept');
  assert.equal(asked.length, 1);
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://a', caller: 'probe' }] });
});

test('an edit of a text that reached for nothing asks nothing, and still forgets what was granted in advance', async () => {
  const { settings, machine } = policy();
  await settings.set('tool_function.import', IMPORTS);
  const asked: PermissionRequest[] = [];
  const grants = new Grants(machine);
  const ctx = ctxIn('S1', () => permitted('user'), asked);
  assert.equal(await grants.carry(ctx, { kind: 'function', name: 'probe' }, [{ tool: 'probe', before: undefined, after: V1 }]), undefined, 'a new function');
  assert.equal(await grants.carry(ctx, { kind: 'function', name: 'probe' }, [{ tool: 'probe', before: V1, after: V1 }]), undefined, 'no change');
  assert.deepEqual(await settings.get('tool_function.import'), IMPORTS, 'neither touches a grant');
  assert.equal(await grants.carry(ctx, { kind: 'function', name: 'probe' }, [{ tool: 'probe', before: 'probe() { return 1; }', after: V1 }]), undefined);
  assert.equal(asked.length, 0);
  assert.equal((await settings.get<{ '*': { function?: string }[] }>('tool_function.import'))?.['*'].some(s => s.function === 'probe'), false);
});

test('a package is asked about once for all its exports, and forgets all of them when refused', async () => {
  const { settings, machine } = policy();
  await settings.set('tool_function.connect', { '*': [{ function: 'Pkg__a', origin: 'http://x' }, { function: 'Pkg__b', origin: 'http://x' }] });
  const P1 = `export async function a(x: {}): Promise<void> { await fetch('http://x'); }\nexport async function b(x: {}): Promise<void> {}`;
  const P2 = P1 + '\n// edited';
  const asked: PermissionRequest[] = [];
  assert.equal(await new Grants(machine).carry(ctxIn('S1', () => refused('user'), asked), { kind: 'package', name: 'Pkg' },
    [{ tool: 'Pkg__a', before: P1, after: P2 }, { tool: 'Pkg__b', before: P1, after: P2 }]), 'reset');
  assert.deepEqual(asked.map(r => r.subject), [{ name: 'Pkg' }]);
  assert.equal(await settings.get('tool_function.connect'), undefined);
});

test('a session function\'s grants are filed under its session, and forgotten there alone', async () => {
  const { settings, machine } = policy();
  await settings.set('tool_function.import', IMPORTS);
  assert.equal(sessionGrants('probe', 'S9'), 'probe#S9');
  await new Grants(machine).forget([sessionGrants('probe', 'S9')]);
  assert.deepEqual(await settings.get('tool_function.import'), { '*': IMPORTS['*'].filter(s => s.function !== 'probe#S9') });
});

test('a machine with no policy has nothing to forget', async () => {
  await new Grants({} as MatbotMachine).forget(['probe']);
});
