import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '@matatbread/matbot-plugin-api/storage-base';
import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import { TriggerManager } from '../../../plugins/triggers/src/manager.js';
import type { Trigger } from '../../../plugins/triggers/src/types.js';

// A trigger is found by what it invokes, and a stored document need not keep the order its params' keys were
// written in: compared as JSON text, one written { a, b } and asked for as { b, a } was a different trigger,
// and a seed imported again beside the one it already was.

test('a trigger\'s params match whatever order their keys are in, and an import of the same one adds nothing', async () => {
  const triggers = new TriggerManager(new MemoryStore<Trigger>(), {} as MatbotMachine);
  const first = await triggers.add({ conditions: [], invoke: { tool: 't', params: { a: 1, b: { c: [1, 2], d: 'x' } } } });

  assert.deepEqual((await triggers.query({ tool: 't', params: { b: { d: 'x', c: [1, 2] }, a: 1 } })).map(t => t.id), [first.id]);
  assert.deepEqual(await triggers.query({ tool: 't', params: { a: 1, b: { c: [2, 1], d: 'x' } } }), [], 'an array\'s order still counts');
  assert.deepEqual(await triggers.query({ tool: 't', params: { a: 1 } }), [], 'and so does a key that is missing');

  const again = await triggers.importIfAbsent({ conditions: [], invoke: { tool: 't', params: { b: { d: 'x', c: [1, 2] }, a: 1 } } });
  assert.equal(again.id, first.id);
  const none = await triggers.importIfAbsent({ conditions: [], invoke: { tool: 'u' } });
  assert.equal((await triggers.query({ tool: 'u', params: null })).length, 1, 'a trigger without params is found by null');
  assert.equal((await triggers.importIfAbsent({ conditions: [], invoke: { tool: 'u' } })).id, none.id);
});
