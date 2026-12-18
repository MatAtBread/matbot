import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachmentId, createMessage, createSession } from '@matatbread/matbot-core';
import { MemoryFileStore } from '@matatbread/matbot-core/storage-base';
import type { FileStore, MatbotMachine, MimeType, Session, ToolContext, ToolEvent } from '@matatbread/matbot-core';
import { plugin as workspacePlugin } from '../../../plugins/workspace/src/index.js';

// A person's attachment is in the MediaStore, not the workspace, and no tool could open one: a model handed
// seven STEP files it was not shown spent 27 calls finding a way to read them. The id it is shown beside each
// is now a name `read`, `show` and `copy` take.

const tool = workspacePlugin.tools!.find(t => t.name === 'workspace_action')!;
const STEP = 'ISO-10303-21;\r\nHEADER;\r\n';
const PNG  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function setup(attached: { name: string; mimeType: string; bytes: Uint8Array }[]) {
  const media: FileStore = new MemoryFileStore();
  const files: FileStore = new MemoryFileStore();
  await workspacePlugin.setup!({ MediaStore: media, Notifier: { notify: () => {} }, isSubAgent: () => false, mounted: { observe() {} } } as unknown as MatbotMachine);
  const content = [];
  for (const a of attached) {
    const h = await media.put(undefined, a.mimeType as MimeType, (async function* () { yield a.bytes; })(), { namespace: 'session-media' });
    content.push({ type: 'file-ref' as const, fileId: h.id, name: a.name, mimeType: a.mimeType as MimeType });
  }
  const message = createMessage({ role: 'user', content: [{ type: 'text', text: 'here' }, ...content], traceId: 't' });
  const session: Session = { ...createSession(), messages: [message] };
  const run = async (input: Record<string, unknown>, within = session): Promise<ToolEvent[]> => {
    const ctx = { callId: 'c', session: within, signal: new AbortController().signal, files } as unknown as ToolContext;
    const out: ToolEvent[] = [];
    for await (const ev of tool.executor.execute(input, ctx)) out.push(ev);
    return out;
  };
  return { run, files, content, session, id: (i: number) => attachmentId(message.id, i) };
}

const valueOf = (events: ToolEvent[]): unknown => {
  const r = events.find(e => e.type === 'result');
  assert.ok(r, JSON.stringify(events));
  return r.value;
};
const errorOf = (events: ToolEvent[]): string => {
  const e = events.find(ev => ev.type === 'error');
  assert.ok(e, JSON.stringify(events));
  return e.message;
};

const step = { name: 'Base.step', mimeType: 'application/octet-stream', bytes: new TextEncoder().encode(STEP) };
const shot = { name: 'shot.png', mimeType: 'image/png', bytes: PNG };

test('an attachment is read, shown and copied by its id', async () => {
  const { run, id, files } = await setup([step, shot]);
  assert.equal(valueOf(await run({ action: 'read', name: id(0) })), STEP);

  const shown = await run({ action: 'show', name: id(1) });
  assert.deepEqual(shown.map(e => e.type), ['model-content', 'result']);
  assert.deepEqual(valueOf(shown), { name: 'shot.png', mimeType: 'image/png', bytes: PNG.byteLength });

  const copied = valueOf(await run({ action: 'copy', from: id(0), name: 'trv-1/Base.step' })) as { name: string; bytes: number };
  assert.deepEqual([copied.name, copied.bytes], ['trv-1/Base.step', STEP.length]);
  assert.equal(valueOf(await run({ action: 'read', name: 'trv-1/Base.step' })), STEP);

  // A name whose extension says nothing keeps the type the attachment came with.
  await run({ action: 'copy', from: id(1), name: 'picture' });
  assert.equal((await files.getByName('picture', 'workspace'))!.mimeType, 'image/png');
});

test('copy takes a workspace file too, onto itself included', async () => {
  const { run } = await setup([]);
  await run({ action: 'write', name: 'a.txt', content: 'hello' });
  await run({ action: 'copy', from: 'a.txt', name: 'b.txt' });
  await run({ action: 'copy', from: 'a.txt', name: 'a.txt' });
  assert.equal(valueOf(await run({ action: 'read', name: 'a.txt' })), 'hello');
  assert.equal(valueOf(await run({ action: 'read', name: 'b.txt' })), 'hello');
});

test("an attachment's own name is answered with its id, not a bare not-found", async () => {
  const { run, id, content } = await setup([step]);
  assert.ok(errorOf(await run({ action: 'read', name: 'Base.step' })).includes(id(0)));
  assert.ok(errorOf(await run({ action: 'copy', from: content[0]!.fileId, name: 'x' })).includes(id(0)));
  assert.equal(errorOf(await run({ action: 'read', name: 'Other.step' })), 'File not found: "Other.step"');
});

test("another conversation's attachment is not found", async () => {
  const { run, id } = await setup([step]);
  assert.match(errorOf(await run({ action: 'read', name: id(0) }, createSession())), /^File not found/);
});

test('text under an unknown type is read, not shown on every round left in the turn', async () => {
  const { run, id } = await setup([step]);
  assert.match(errorOf(await run({ action: 'show', name: id(0) })), /is text.*"read"/);
});

test('a write or copy is credited to the session that made it, and a call with no conversation to none', async () => {
  const { run, files, session } = await setup([]);
  await run({ action: 'write', name: 'a.txt', content: 'hello' });
  await run({ action: 'copy', from: 'a.txt', name: 'b.txt' });
  assert.equal((await files.getByName('a.txt', 'workspace'))!.sessionId, session.id);
  assert.equal((await files.getByName('b.txt', 'workspace'))!.sessionId, session.id);

  // The HTTP tool door calls on a session holding no messages; a turn's always holds its request.
  await run({ action: 'write', name: 'a.txt', content: 'again' }, createSession());
  assert.equal((await files.getByName('a.txt', 'workspace'))!.sessionId, undefined, 'the last write is the one kept');
});
