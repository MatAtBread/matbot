import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toOAIMessages } from '../../../plugins/providers/openai-compat/src/convert.js';
import { toGeminiContents } from '../../../plugins/providers/google/src/convert.js';
import { toChatMessages as webllmMessages } from '../../../plugins/providers/webllm/src/format.js';
import { toChatMessages as chatjimmyMessages } from '../../../plugins/providers/chatjimmy/src/format.js';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import { HookRegistry } from '../../../core/src/hooks.js';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';
import { MemoryStore } from '@matatbread/matbot-plugin-api/storage-base';
import {
  createSession, installPrincipalCarrier, type CompletionEvent, type Message, type MessageContent, type ProviderAdapter,
  type Session, type Tool, type ToolRegistry,
} from '@matatbread/matbot-plugin-api';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// The runner folds a turn's ephemeral context (a trigger's output, a retract-redo's correction) onto the last
// message before every provider call, and after a tool round that message is the tool results. A converter that
// rendered only the results lost the context for the rest of the turn.

const msg = (role: Message['role'], content: MessageContent[]): Message =>
  ({ id: 'm', role, content, createdAt: '', traceId: 't' });

const NOTE = 'Prices are in pounds.';
const MODEL = 'gemini-3';
const signed = { google: { thoughtSignature: 'sig', model: MODEL } };

const turn = (meta?: typeof signed, extra: MessageContent[] = [{ type: 'text', text: NOTE }]): Message[] => [
  msg('user',      [{ type: 'text', text: 'what did I pay?' }]),
  msg('assistant', ['a', 'b'].map(id => ({ type: 'tool-call', id, name: 'price', input: { id }, ...(meta ? { meta } : {}) }))),
  msg('tool',      [...['a', 'b'].map((id): MessageContent => ({ type: 'tool-result', id, result: { price: 8 } })), ...extra]),
];

test('openai-compat sends context folded onto tool results, after all of them', () => {
  const wire = toOAIMessages(turn());
  assert.deepEqual(wire.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(wire.at(-1)!.content, NOTE);
});

test('openai-compat in gemini mode sends it, for signed calls and for foreign ones', () => {
  const own = toOAIMessages(turn(signed), false, true, MODEL);
  assert.deepEqual(own.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(own.at(-1)!.content, NOTE);

  assert.equal(toOAIMessages(turn(), false, true, MODEL).at(-1)!.content, NOTE);
});

test('openai-compat caches the turn before the context, which is gone next turn', () => {
  const wire = toOAIMessages(turn(), true);
  assert.deepEqual(wire[0]!.content, [{ type: 'text', text: 'what did I pay?', cache_control: { type: 'ephemeral' } }]);
  assert.equal(wire.at(-1)!.content, NOTE);
});

test('google sends context folded onto tool results, after all of them', () => {
  const last = toGeminiContents(turn(signed), { name: 'g', model: MODEL }).at(-1)!;
  assert.equal(last.role, 'user');
  assert.deepEqual(last.parts.map(p => 'functionResponse' in p ? 'response' : p), ['response', 'response', { text: NOTE }]);
});

test('google sends it when the calls are foreign and become notes', () => {
  assert.deepEqual(toGeminiContents(turn(), { name: 'g', model: MODEL }).at(-1)!.parts.at(-1), { text: NOTE });
});

test('a tool message with only results, or a marker beside them, adds nothing', () => {
  for (const extra of [[], [{ type: 'marker', creator: 'x', data: {} }]] satisfies MessageContent[][]) {
    assert.deepEqual(toOAIMessages(turn(undefined, extra)).map(m => m.role), ['user', 'assistant', 'tool', 'tool']);
    assert.equal(toGeminiContents(turn(signed, extra), { name: 'g', model: MODEL }).at(-1)!.parts.length, 2);
  }
});

test('a redo that calls a tool still has its correction in the request after it', { timeout: 15000 }, async () => {
  const session = createSession();
  const store = new MemoryStore<Session>();
  await store.set(session.id, session);

  const price: Tool = {
    name: 'price', description: '', inputSchema: { type: 'object' },
    executor: { async *execute() { yield { type: 'result', value: 8 }; } },
  };
  const tools = { resolve: (n: string) => n === 'price' ? price : null, list: () => [price], has: (n: string) => n === 'price' } as unknown as ToolRegistry;

  let retracted = false;
  const hooks = new HookRegistry();
  hooks.register({
    on: 'followup', pluginName: 'retractor',
    handler: () => {
      if (retracted) return undefined;
      retracted = true;
      return { retractAndRerun: { context: [{ type: 'text', text: NOTE }] } };
    },
  });

  const requests: Message[][] = [];
  const adapter: ProviderAdapter = {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(messages): AsyncIterable<CompletionEvent> {
      const n = requests.push(structuredClone(messages));
      return (async function* () {
        if (n % 2 === 1) yield { type: 'tool-call', id: `c${n}`, name: 'price', input: {}, meta: signed };
        else yield { type: 'text-delta', delta: 'done' };
        yield { type: 'done' };
      })();
    },
  };
  const runner = createSessionRunner({
    store, tools, hooks,
    resolveProvider: async () => ({ adapter, config: { name: 'g', module: 'fake', model: MODEL } }),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });
  const view = await runner.open({
    sessionId: session.id, signal: new AbortController().signal,
    content: [{ type: 'text', text: 'what did I pay?' }], provider: 'g', principal: { id: 'tester', type: 'user' },
  });
  // The redo is head-enqueued, so the first `idle` is the real end of both attempts.
  for await (const ev of view.events) if (ev.type === 'idle') break;
  assert.equal(requests.length, 4, 'two rounds, retracted, and two more');
  const afterTool = requests[3]!;
  assert.equal(afterTool.findLast(m => m.role !== 'marker')!.role, 'tool');
  assert.equal(toOAIMessages(afterTool).at(-1)!.content, NOTE);
  assert.deepEqual(toGeminiContents(afterTool, { name: 'g', model: MODEL }).at(-1)!.parts.at(-1), { text: NOTE });
});

test('webllm sends context folded onto tool results, after them', () => {
  const chat = webllmMessages(turn(), []);
  assert.deepEqual(chat.map(m => m.role), ['user', 'assistant', 'user']);
  assert.ok(chat.at(-1)!.content.endsWith(`</tool_response>\n${NOTE}`));
});

test('chatjimmy sends it ahead of the results, whose framing stays last, and with tools off', () => {
  const [question, , last] = chatjimmyMessages(turn(), { tools: [], offered: true }).messages;
  assert.equal(question!.content, 'what did I pay?');
  assert.ok(last!.content.startsWith(`${NOTE}\n<tool_response>`));
  assert.match(last!.content, /The user asked: "what did I pay\?"\n.*or answer the user\.$/);

  assert.equal(chatjimmyMessages(turn(), { tools: [], offered: false }).messages.at(-1)!.content.split('\n').at(-1), NOTE);
});
