import type { Message, MessageContent } from '@matatbread/matbot-plugin-api';

import { markerMessage, now } from './marker.js';

/** Content types compaction leaves where they are; tool calls and results, thinking and reasoning are
 *  hidden. What a person supplied stays, because the model may still need it: a tool can be run again, an
 *  attachment or a form answer cannot be asked for again. A `file-ref` costs nothing to keep (past the
 *  residency budget it goes to the model as a one-line note), and an attachment id is an address within the
 *  messages, so every ref of a message stays and the ids do not shift. */
const KEEP_TYPES = new Set(['text', 'refusal', 'marker', 'file-ref', 'form-response']);

// A cutoff between a tool call and its result would hide the call and leave the result, which no provider
// accepts, so it moves back to the message that made the call.
function pairedCutoff(messages: readonly Message[], idx: number): number {
  const calledAt = new Map<string, number>();
  messages.slice(0, idx).forEach((m, i) => {
    for (const c of m.content) if (c.type === 'tool-call') calledAt.set(c.id, i);
  });
  const split = messages.slice(idx).flatMap(m => m.content.flatMap(c => c.type === 'tool-result' ? calledAt.get(c.id) ?? [] : []));
  return Math.min(idx, ...split);
}

/**
 * Hide every non-kept block of the messages before `msgIndex` (negative counts from the end, like
 * `Array.slice`) from the model, by moving it into a `compacted` marker beside the text it came with.
 *
 * The one implementation of what compaction *means*, shared by the `session_edit` `compact` action and
 * the `compact_sessions` policy — the two differ in which sessions and which cutoff, never in this.
 *
 * The markers are messages of their own, not blocks of the message they came from, because every reader of
 * markers looks for marker-role messages. A run of messages with nothing kept shares one, so a tool call is
 * beside its result. Marker messages already in the run are lifted ahead of it rather than wrapped, each
 * being a record some reader finds by scanning the session.
 *
 * `stripped` counts messages changed, which is what makes the whole thing idempotent at the caller: a
 * second pass finds nothing to do and reports zero.
 */
export function compactBefore(messages: Message[], msgIndex: number): { messages: Message[]; stripped: number } {
  const from = msgIndex < 0 ? messages.length + msgIndex : msgIndex;
  if (from <= 0) return { messages, stripped: 0 };
  const idx = pairedCutoff(messages, from);

  let stripped = 0;
  const out: Message[] = [];
  let hidden: Message[] = [];
  const compactedAt = now();
  const flush = () => {
    const last = hidden.at(-1);
    if (last === undefined) return;
    out.push(markerMessage({ relation: 'compacted', messages: hidden, compactedAt }, last.createdAt));
    hidden = [];
  };

  for (const m of messages.slice(0, idx)) {
    if (m.role === 'marker') { out.push(m); continue; }
    const kept = m.content.filter(c => KEEP_TYPES.has(c.type));
    if (kept.length < m.content.length || kept.length === 0) stripped++;
    if (kept.length === 0) {
      // An empty shell holds nothing to hide, and a frontend draws it as an empty bubble: it just goes.
      if (m.content.length > 0) hidden.push(m);
      continue;
    }
    // Split around the first kept block, so thinking stays ahead of the text it led to and a call stays with
    // the result that follows. A part shares its message's id, which is how `expandHidden` rejoins them.
    const first = m.content.findIndex(c => KEEP_TYPES.has(c.type));
    const { activity: _activity, ...bare } = m;
    const part = (content: MessageContent[]) => { if (content.length > 0) hidden.push({ ...bare, content }); };
    part(m.content.slice(0, first));
    flush();
    out.push(kept.length === m.content.length ? m : { ...m, content: kept });
    part(m.content.slice(first).filter(c => !KEEP_TYPES.has(c.type)));
  }
  flush();
  return { messages: [...out, ...messages.slice(idx)], stripped };
}
