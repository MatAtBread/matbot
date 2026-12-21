import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlugins, makePluginSettings, type SettingsDoc } from '@matatbread/matbot-core';
import { installSettingsDefaults, slugSettingsNamespace } from '../../../core/src/settings.js';
import { createDefaultGate, DEFAULT_GATE_SETTINGS_NS } from '../../../core/src/default-gate/gate.js';
import { type FormOption, type PromptFn, type Store, optionLabel, optionValue } from '@matatbread/matbot-plugin-api';
import { collider, twinCollider, machine } from './fixtures/collision-harness.ts';

// Own file: this is about what ANSWERING "always" writes, and a sibling test in the same file would
// find the answer already written (the plugin registry, and hence the load path, is module-global).

// The install already exempts a subject of its own. Answering "always" for one more must not drop it:
// a stored key wins over the default wholesale, so the write has to carry the list in effect.
installSettingsDefaults(new Map([[DEFAULT_GATE_SETTINGS_NS, { 'tools.overwrite': { '*': [{ tool: 'already-exempt' }] } }]]));

test('"Always allow <subject>" adds it to the list, keeping what the install already exempted', async () => {
  const asked: string[] = [];
  const prompt = (async (f: { label: string; options?: FormOption[] }) => {
    asked.push(f.label);
    // Picked the way a frontend does: find the option by its LABEL, answer with its VALUE.
    const chosen = f.options?.find(o => optionLabel(o).startsWith('Always allow any plugin replacing'));
    assert.ok(chosen, 'the prompt offers "always, this tool, by any plugin"');
    return optionValue(chosen);
  }) as PromptFn;
  const { services, tools, docs } = machine(settings =>
    createDefaultGate(makePluginSettings(settings as unknown as Store<SettingsDoc>, DEFAULT_GATE_SETTINGS_NS)));

  await loadPlugins([{ spec: collider, importSpec: collider }], services, false, prompt, 'skip');
  await new Promise(r => setTimeout(r, 20));

  assert.equal(asked.length, 1);
  assert.equal(tools.get('contested')?.pluginName, 'collides-tool');
  const stored = docs.get(slugSettingsNamespace(DEFAULT_GATE_SETTINGS_NS)) as { data: Record<string, unknown> } | undefined;
  assert.deepEqual(stored?.data, { 'tools.overwrite': { '*': [{ tool: 'already-exempt' }, { tool: 'contested' }] } },
    'the answer is persisted as the list in effect plus this subject — one key, one write, no index');

  // And it takes effect: the next plugin to claim that name is not asked about.
  await loadPlugins([{ spec: twinCollider, importSpec: twinCollider }], services, false, prompt, 'skip');
  await new Promise(r => setTimeout(r, 20));

  assert.equal(asked.length, 1, 'the same subject is not asked about twice');
  assert.equal(tools.get('contested')?.pluginName, 'collides-tool-twin');
});
