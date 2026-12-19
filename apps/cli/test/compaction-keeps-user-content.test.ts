import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listAttachments } from '../../../plugin-api/src/attachment.ts';
import type { Message, MessageContent } from '@matatbread/matbot-plugin-api';
import { compactBefore } from '../../../plugins/edit-session/src/compaction.ts';

// A tool call can be made again; an attachment or a form answer is what a person supplied, and cannot be
// asked for again. Compaction stripped both, which left the bytes in the file store with nothing naming
// them: an attachment id is an address within the messages, so the ref was the only way back to the file.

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

  assert.deepEqual(compacted.map(m => m.id), ['u1', 'a1', 'u2', 'u3', 'a2'],
    'the tool message goes; a message that is only an attachment or a form answer stays');
  assert.equal(stripped, 2, 'the tool call stripped from a1, and t1 dropped');
  assert.deepEqual(compacted.find(m => m.id === 'u3')!.content, [{ type: 'form-response', values: { colour: 'red' } }]);
  assert.deepEqual(listAttachments(compacted), before, 'every attachment keeps its id');
  assert.equal(compactBefore(compacted, -1).stripped, 0, 'and a second pass finds nothing to do');
});
