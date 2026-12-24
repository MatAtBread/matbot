import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createMessage, type CompletionEvent, type MatbotPlugin, type Message, type ProviderAdapter,
         type ProviderConfig } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';

// 0.4.0 removed CompletionRequest.parameters / SingleTurnRequest.parameters as deprecated surface, on the
// evidence that no caller in this repo set them. No caller in *this* repo is not no caller, and it broke a
// downstream consumer. The field is the only way to poke one call's transient behaviour (classify at a lower
// temperature, thinking off for a cheap sub-call) without minting a whole provider profile in global config
// that differs from its sibling in one field. These tests pin it so the argument has to be made against a
// failing test next time, not against a grep.

const PROFILE: ProviderConfig = {
  name:       'p',
  module:     'recording-adapter',
  model:      'claude-sonnet-4-6',
  parameters: { maxTokens: 4096, temperature: 1, thinking: { type: 'enabled', budget_tokens: 2048 } },
};

async function recording(t: { after(fn: () => Promise<void>): void }) {
  const calls: { messages: Message[]; config: ProviderConfig }[] = [];
  const adapter: ProviderAdapter = {
    name: 'recording',
    async health() { return { ok: true } as never; },
    complete(messages, config): AsyncIterable<CompletionEvent> {
      calls.push({ messages, config });
      return (async function* () { yield { type: 'text-delta' as const, delta: 'ok' }; yield { type: 'done' as const }; })();
    },
  };
  const { services, dispose } = assembleMachine({
    bootBackend: new MemoryStorageBackend(),
    vault:       new VaultImpl(),
    providers:   new ProviderRegistryImpl([['p', PROFILE]]),
    version:     'test',
    host: () => ({
      loadPlugin:   async () => ({ provider: () => adapter }) as unknown as MatbotPlugin,
      unloadPlugin: async () => false,
      isSubAgent:   () => false,
      TypeScriptStripper: { strip: (s: string) => s },
    }),
  });
  t.after(dispose);
  return { services, calls };
}

test('per-call parameters shallow-merge over the profile, request winning per key', async t => {
  const { services, calls } = await recording(t);
  await services.singleTurn({ provider: 'p', prompt: 'yes or no?', parameters: { temperature: 0 } });
  const merged = calls[0]!.config;
  assert.equal(merged.parameters?.temperature, 0, 'the request wins on a key it names');
  assert.equal(merged.parameters?.maxTokens, 4096, 'a key it does not name survives from the profile');
  assert.deepEqual(merged.parameters?.thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.equal(merged.model, 'claude-sonnet-4-6', 'the rest of the profile is untouched');

  await services.singleTurn({ provider: 'p', prompt: 'hi' });
  assert.deepEqual(calls[1]!.config.parameters, PROFILE.parameters, 'no override ⇒ profile verbatim');
});

test('a prompt is sent as one user message, and messages as they stand, after any system', async t => {
  const { services, calls } = await recording(t);
  const answer = await services.singleTurn({ provider: 'p', system: 'be brief', prompt: 'hi' });
  assert.equal(answer.text, 'ok');
  assert.deepEqual(calls[0]!.messages.map(m => [m.role, m.content]), [
    ['system', [{ type: 'text', text: 'be brief' }]],
    ['user',   [{ type: 'text', text: 'hi' }]],
  ]);

  const conversation = [
    createMessage({ role: 'user', traceId: 't', content: [{ type: 'text', text: 'one' }] }),
    createMessage({ role: 'assistant', traceId: 't', content: [{ type: 'text', text: 'two' }] }),
    createMessage({ role: 'user', traceId: 't', content: [{ type: 'text', text: 'three' }] }),
  ];
  await services.singleTurn({ provider: 'p', messages: conversation });
  assert.deepEqual(calls[1]!.messages, conversation);
});
