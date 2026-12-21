import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugins } from '@matatbread/matbot-core';
import { PLUGIN_API_VERSION, type MatbotMachine } from '@matatbread/matbot-plugin-api';

// The gate compares majors exactly and warns only on a *newer* declared minor. A plugin declaring
// `apiVersion: PLUGIN_API_VERSION` reads the host's own copy, so only a literal can differ: these
// fixtures declare theirs literally.
const declaring = (apiVersion: string): string =>
  `data:text/javascript,export const plugin = { apiVersion: '${apiVersion}' };`;

const noopServices = {
  resolver:   undefined,
  tools:      { register() {}, remove() {}, resolve: () => null, list: () => [], removeByPlugin() {} },
  Notifier:   { notify() {}, subscribe: () => (async function* () {})(), consume() {} },
  createStore: () => ({ get: async () => null, set: async () => {}, cas: async () => ({ ok: true }), delete: async () => {} }),
  mounted:    { observe() {} },
  hooks:      { register() {}, removeByPlugin() {} },
  systemContext: { register() {}, removeByPlugin() {}, build: async () => '', parts: async () => [] },
  register:   async () => {},
  unregister: () => {},
  registerFrontend: () => {},
  get: () => undefined,
} as unknown as MatbotMachine;

test('PLUGIN_API_VERSION is a major.minor pair', () => {
  assert.match(PLUGIN_API_VERSION, /^\d+\.\d+$/);
});

test('a plugin declaring a 0.x version is refused at 1.0, naming both versions', async () => {
  assert.equal(PLUGIN_API_VERSION.split('.')[0], '1', 'revisit this fixture when the major moves');
  const spec = declaring('0.5');
  const said: string[] = [];
  const [warn, error] = [console.warn, console.error];
  console.warn = console.error = (...a: unknown[]) => { said.push(a.join(' ')); };
  try {
    const loaded = await loadPlugins([{ spec, importSpec: spec }], noopServices, false, undefined, 'skip');
    assert.equal(loaded.length, 0);
  } finally { [console.warn, console.error] = [warn, error]; }
  assert.ok(said.some(s => /requires API 0\.5 \(major 0\) but runtime provides 1\.\d+/.test(s)), said.join('\n'));
});

test('a plugin declaring a newer minor of the same major loads, with a warning', async () => {
  const [major, minor] = PLUGIN_API_VERSION.split('.');
  const spec = declaring(`${major}.${Number(minor) + 1}`);
  const warnings: string[] = [];
  const orig = console.warn;
  console.warn = (...a: unknown[]) => { warnings.push(a.join(' ')); };
  try {
    const loaded = await loadPlugins([{ spec, importSpec: spec }], noopServices, false, undefined, 'skip');
    assert.equal(loaded.length, 1);
  } finally { console.warn = orig; }
  assert.ok(warnings.some(w => /Some features may not be available/.test(w)), warnings.join('\n'));
});
