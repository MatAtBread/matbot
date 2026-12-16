import type { Message, MessageContent } from './types.js';

type FileRef = Extract<MessageContent, { type: 'file-ref' }>;

/**
 * How a model names an attachment: the message holding it and its place among that message's attachments.
 * A model never sees a `file-ref`, which reaches it as bytes or as a note, so without this it has no way to
 * point at what a person attached. Being an address within a session, it can only ever find that session's
 * attachments, so a tool handed one (with `ctx.session.messages`) has no ownership question of its own to
 * ask before reading the bytes from `services.MediaStore`.
 */
export const attachmentId = (messageId: string, index: number): string => `${messageId}#${index}`;

/** Every attachment of `messages`, oldest first, with the id a model names it by. */
export function listAttachments(messages: readonly Message[]): { id: string; ref: FileRef }[] {
  return messages.flatMap(m => m.content
    .filter((c): c is FileRef => c.type === 'file-ref')
    .map((ref, i) => ({ id: attachmentId(m.id, i), ref })));
}

export function findAttachment(messages: readonly Message[], id: string): FileRef | undefined {
  return listAttachments(messages).find(a => a.id === id)?.ref;
}
