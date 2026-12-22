import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listAttachments } from '../../../plugin-api/src/attachment.ts';
import type { Message, MessageContent } from '@matatbread/matbot-plugin-api';
import { compactBefore } from '../../../plugins/edit-session/src/compaction.ts';
import { expandHidden } from '../../../plugins/edit-session/src/summarise.ts';
import { toAnthropicMessages } from '../../../plugins/providers/anthropic/src/convert.ts';

// A tool call can be made again; an attachment or a form answer is what a person supplied, and cannot be
// asked for again. Compaction stripped both, which left the bytes in the file store with nothing naming
// them: an attachment id is an address within the messages, so the ref was the only way back to the file.
//
// What it does take out of the model's sight it hides rather than deletes: a `compacted` marker beside the
// text holds it, for a person to open and a later summarise to read.

const at = new Date(0).toISOString();
const message = (id: string, role: Message['role'], content: MessageContent[]): Message =>
  ({ id, role, content, createdAt: at, traceId: 't' }) as Message;

const image = (fileId: string): MessageContent => ({ type: 'file-ref', fileId, name: `${fileId}.png`, mimeType: 'image/png' }) as MessageContent;

test('compaction keeps attachments and form answers, and the attachment ids still name them', () => {
  const messages = [
    message('u1', 'user', [image('a'), { type: 'text', text: 'what is this?' }, image('b')]),
    message('a1', 'assistant', [{ type: 'tool-call', id: 'c1', name: 'workspace_action', input: {} } as MessageContent, { type: 'text', text: 'a cat' }]),
    message('t1', 'tool', [{ type: 'tool-result', id: 'c1', result: 'x' } as MessageContent]),
    message('u2', 'user', [image('c')]),
    message('u3', 'user', [{ type: 'form-response', values: { colour: 'red' } }]),
    message('a2', 'assistant', [{ type: 'text', text: 'tail' }]),
  ];
  const before = listAttachments(messages);

  const { messages: compacted, stripped } = compactBefore(messages, -1);

  assert.deepEqual(compacted.filter(m => m.role !== 'marker').map(m => m.id), ['u1', 'a1', 'u2', 'u3', 'a2'],
    'the tool message goes; a message that is only an attachment or a form answer stays');
  assert.equal(stripped, 2, 'the tool call hidden from a1, and t1 whole');
  assert.deepEqual(compacted.find(m => m.id === 'u3')!.content, [{ type: 'form-response', values: { colour: 'red' } }]);
  assert.deepEqual(listAttachments(compacted), before, 'every attachment keeps its id');
  assert.equal(compactBefore(compacted, -1).stripped, 0, 'and a second pass finds nothing to do');
});

const call   = (id: string): MessageContent => ({ type: 'tool-call', id, name: 'look', input: { id } }) as MessageContent;
const result = (id: string): MessageContent => ({ type: 'tool-result', id, result: `SECRET-${id}` }) as MessageContent;
const think  = (thinking: string): MessageContent => ({ type: 'thinking', thinking, signature: 's' }) as MessageContent;
const text   = (t: string): MessageContent => ({ type: 'text', text: t });

const held = (m: Message): Message[] => {
  const c = m.content[0];
  assert.ok(c?.type === 'marker');
  const data = c.data as { relation: string; messages: Message[] };
  assert.equal(data.relation, 'compacted');
  return data.messages;
};

const worked = (): Message[] => [
  message('u1', 'user', [text('look')]),
  message('a1', 'assistant', [think('hm'), text('looking'), call('c1')]),
  message('t1', 'tool', [result('c1')]),
  message('k1', 'marker', [{ type: 'marker', creator: 'other', data: 1 }]),
  message('a2', 'assistant', [call('c2')]),
  message('t2', 'tool', [result('c2')]),
  message('a3', 'assistant', [text('found it')]),
  message('u2', 'user', [text('thanks')]),
];

test('what compaction hides is in markers beside the text, a call with its result, and no model is sent it', () => {
  const { messages } = compactBefore(worked(), -1);
  assert.deepEqual(messages.map(m => m.role), ['user', 'marker', 'assistant', 'marker', 'marker', 'assistant', 'user']);
  assert.deepEqual(held(messages[1]!).map(m => m.id), ['a1'], 'thinking stays ahead of the text it led to');
  assert.equal(messages[3]!.id, 'k1', 'another marker is lifted out, not wrapped');
  assert.deepEqual(held(messages[4]!).map(m => m.id), ['a1', 't1', 'a2', 't2']);

  const wire = JSON.stringify(toAnthropicMessages(messages, { type: 'ephemeral' }));
  assert.doesNotMatch(wire, /SECRET|tool_use|tool_result/);
  assert.match(wire, /looking/);
});

test('expanding a compacted history gives back the original messages', () => {
  const original = worked().filter(m => m.id !== 'k1');
  assert.deepEqual(expandHidden(compactBefore(original, -1).messages), original);
  const twice = compactBefore(compactBefore(original, 3).messages, -1).messages;
  assert.deepEqual(expandHidden(twice), original, 'and so does one compacted in two passes');
  const marked = expandHidden(compactBefore(worked(), -1).messages);
  assert.deepEqual(marked.filter(m => m.role !== 'marker'), original, 'and one with a marker amid the work');
});

test('a cutoff between a call and its result leaves both', () => {
  const { messages, stripped } = compactBefore(worked(), 5);
  assert.deepEqual(messages.slice(-4).map(m => m.id), ['a2', 't2', 'a3', 'u2']);
  assert.equal(stripped, 2);
});
