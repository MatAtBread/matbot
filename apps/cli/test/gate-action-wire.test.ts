import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildMatbotToolsDts } from '@matatbread/matbot-tool-types';

// gate_action's contract has an arm per declared gate, written through a generic alias. The model is shown the
// one shape those arms share, never the alias's name, which nothing on the wire defines. What a call is
// validated against stays the arms: a misspelled part would otherwise be stored as a denial that refuses nothing.
const root = join(import.meta.dirname, '..', '..', '..');

test('gate_action is described by the shape its arms share, and validated by the arms', async () => {
  const built = await buildMatbotToolsDts(root);
  assert.ok(built);
  const params = built.contracts['gate_action']!.params;
  assert.doesNotMatch(params, /PerGate/);
  for (const arm of [
    "{ action: 'deny'; gate: string; subject?: Record<string, string> }",
    "{ action: 'allow'; gate: string; subject: Record<string, string>; door?: string }",
  ]) assert.ok(params.includes(arm), params);

  const entry = built.validators['gate_action'];
  assert.ok(entry && !('refused' in entry));
  assert.deepEqual(entry.validate({ action: 'deny', gate: 'http.request', subject: { origin: 'https://x' } }), []);
  assert.ok(entry.validate({ action: 'deny', gate: 'http.request', subject: { host: 'https://x' } }).length, 'not a part of that gate');
});
