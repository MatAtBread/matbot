import {
  type FileStore, type Filter, type Message, type MessageContent, type MimeType, type UserContent, ItemChangeKind, attachmentId,
  collectBytes, decodeBase64, encodeBase64, humanBytes, mediaRejectedError, textOf, tryCurrentPrincipal, type Notifier,
} from '@matatbread/matbot-plugin-api';

/**
 * User-supplied session media: the two ends of the one path. Bytes arrive by value at the submission
 * boundary, are written to the `FileStore` under {@link MEDIA_NAMESPACE} and replaced by a `file-ref` before anything is
 * enqueued ({@link ingestMedia}); the runner resolves those refs back to inline bytes on the *outgoing
 * copy only*, newest-first and inside a byte budget ({@link resolveSessionMedia}).
 *
 * Contrast the tool-media (`model-content`) path, which is wire-only in both directions and never had a
 * store: there the model pulls, here a person pushed. What the two share is the invariant — no base64
 * ever reaches a session document.
 */

/** The namespace session media is written under: what tells an attachment from any other file in the store.
 *  A convention, not a setting — a reader outside core spells it `'session-media'`. */
export const MEDIA_NAMESPACE = 'session-media';

/**
 * How many bytes of media the outgoing copy may carry. Walked newest-first, so the freshest attachment
 * always makes it and an old one falls out; beyond the budget the `file-ref` is left alone and the
 * converters degrade it to `[Attached file: x]` — honest, already written, and the file is still there.
 *
 * A byte budget rather than a turn count because the cost being bounded is denominated in bytes: three
 * turns is a fine window for a thumbnail and a ruinous one for a 40MB PDF, and a count cannot tell them
 * apart. One knob; measure before adding a second.
 */
export const MEDIA_RESIDENCY_BYTES = 8 * 1024 * 1024;

/** Per-file ceiling at the submission boundary. Refusing here — naming the file — is the point: the
 *  alternative is a provider 400 part-way through a turn the user already believes was sent.
 *
 *  It IS the residency budget rather than a second, larger number, because a file bigger than the
 *  window can never be resident: `spent + size > budget` is true on the very first item with
 *  `spent === 0`, so such a file would be stored, charged to the session quota, and then degraded to
 *  `[Attached file: x]` on every turn for the rest of the session — accepted, permanently invisible,
 *  and with no boundary having said a word. Deriving it makes that state unrepresentable rather than a
 *  second check to remember; raise the window and the cap follows. */
export const MAX_MEDIA_BYTES_PER_FILE = MEDIA_RESIDENCY_BYTES;

/** Per-session total, derived by summing what the store already holds for the session rather than kept
 *  as a counter: a counter is wrong after a restart, a swap, or anything deleting a file behind it. */
export const MAX_MEDIA_BYTES_PER_SESSION = 50 * 1024 * 1024;

/**
 * The most text an attachment puts in the prompt whole. A longer one is sent as an excerpt, because an
 * attachment is re-sent on every round of every turn and text is the arm that is charged by length: seven
 * CAD files of 1MB between them are some 400,000 tokens each time, where a photograph of that size is a
 * couple of thousand. The residency budget cannot do this, being one number for media that costs nothing
 * like the same per byte. What is left out is not lost: the model is told, and has the attachment's id.
 */
export const TEXT_INLINE_BYTES = 32 * 1024;

const TEXT_EXCERPT_CHARS = 2000;

const INLINE_ARMS = new Set(['image', 'document', 'audio']);

/**
 * Image types a vision endpoint actually decodes.
 *
 * `image/*` is the one prefix that cannot be admitted by prefix alone: a provider TRIES to decode
 * whatever the image arm carries and 400s on what it cannot, where an unrecognised document or audio
 * type degrades to a text note instead. So HEIC (what an iPhone camera roll hands back, and what a
 * `<input type="file">` with no `accept` will happily offer), SVG (XML — `read` gives the source, which
 * is the better answer anyway), BMP and TIFF have to be refused at the boundary rather than routed to
 * an arm that will fail: by the time the 400 arrives the `file-ref` is in persisted history, where it
 * resolves into every subsequent outgoing copy and fails the session for good.
 *
 * `workspace`'s `showArm` deliberately admits more (any `image/*`): its media is wire-only and dies with
 * the turn, so a type the endpoint rejects costs one turn there, where here it costs the session. Do not
 * unify the two.
 */
const DECODABLE_IMAGE: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * Which inline arm a stored file comes back as, or null for a type that must not be sent at all. What
 * each adapter then does with an arm differs: google inlines all three; anthropic inlines images and
 * PDF/text documents and degrades the rest to a note; openai-compat inlines images only. A degraded arm
 * becomes a text note, never nothing — which is precisely why only `image/*` needs gating.
 *
 * Exported because `single_turn` resolves attachments through the same mapping: a mime-routing rule
 * with two copies is one that gets fixed in one of them.
 */
export function armFor(mimeType: string): 'image' | 'audio' | 'document' | null {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  if (base.startsWith('image/')) return DECODABLE_IMAGE.has(base) ? 'image' : null;
  if (base.startsWith('audio/')) return 'audio';
  return 'document';
}

/**
 * Leading bytes that unambiguously identify a format. Only the types where a mismatch is a GUARANTEED
 * provider rejection — a model endpoint decodes these itself and 400s on anything it cannot parse.
 * Nothing else is sniffed: for `text/*`, audio, or an octet-stream we genuinely do not know, and
 * guessing would refuse valid files.
 */
const MAGIC: ReadonlyArray<{ mime: string; at: number; sig: readonly number[] }> = [
  { mime: 'image/png',  at: 0, sig: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mime: 'image/jpeg', at: 0, sig: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif',  at: 0, sig: [0x47, 0x49, 0x46, 0x38] },                        // "GIF8"
  { mime: 'image/webp', at: 0, sig: [0x52, 0x49, 0x46, 0x46] },                        // "RIFF" (…WEBP at 8)
  { mime: 'image/webp', at: 8, sig: [0x57, 0x45, 0x42, 0x50] },                        // "WEBP"
  { mime: 'application/pdf', at: 0, sig: [0x25, 0x50, 0x44, 0x46] },                   // "%PDF"
];

/**
 * Does this file's content match the type it claims? Returns false only when we KNOW it does not.
 *
 * This is the boundary doing the one check it can: a provider decodes these formats itself and 400s
 * on anything it cannot parse, and a 400 arrives mid-turn — after the message is persisted, with the
 * `file-ref` now in history where it resolves into EVERY subsequent outgoing copy and fails the
 * session for good. A renamed file, a truncated upload or a placeholder is caught here instead, while
 * refusing still costs the user nothing but re-picking the file.
 *
 * It is not a validity check: a well-formed header on a structurally broken document still passes,
 * because only the provider can know that.
 */
function contentMatchesType(bytes: Uint8Array, mimeType: string): boolean {
  const base = mimeType.split(';')[0]!.trim().toLowerCase();
  const rules = MAGIC.filter(m => m.mime === base);
  if (rules.length === 0) return true;                       // nothing known about this type — don't guess
  return rules.every(r =>
    bytes.length >= r.at + r.sig.length && r.sig.every((b, i) => bytes[r.at + i] === b));
}

function describe(name: string | undefined, mimeType: string): string {
  return name ?? `attachment.${mimeType.split('/')[1] ?? 'bin'}`;
}

/**
 * The submission boundary, in one place so every frontend inherits it: rewrite each by-value media arm
 * to a `file-ref` against the `FileStore`, leave text untouched, and VET each ref a caller supplied
 * itself.
 *
 * A text-only submission never touches the store, so a runner given no file store is
 * completely unaffected — it only hears about one when someone actually attaches something, and then it
 * is told why rather than silently dropping it.
 *
 * Vetting the refs belongs here and nowhere else. A submission crosses a wire boundary, so a `fileId`
 * is the client's word about which bytes to send, and `resolveSessionMedia` inlines whatever it is
 * handed — no session, no namespace, no `allowed` consulted — which made "describe this" a read of any
 * file in the store. This is the only point that knows the session AND has a channel to say no: the
 * runner could only drop the block silently, mid-turn, for something the user watched itself attach.
 */
export async function ingestMedia(
  content:   readonly UserContent[],
  sessionId: string,
  store:     FileStore | undefined,
  notifier?: Notifier,
): Promise<MessageContent[]> {
  // A ref counts: it is the arm that needs CHECKING rather than rewriting, and one cannot be honoured
  // without a store any more than a by-value arm can be stored without one.
  if (!content.some(c => INLINE_ARMS.has(c.type) || c.type === 'file-ref')) return content as MessageContent[];

  if (store === undefined) {
    throw mediaRejectedError('no-store',
      'This deployment cannot accept attachments: it has no file store, so there is nowhere to put the ' +
      'bytes. Send the message as text.');
  }

  // Derived, not counted — see MAX_MEDIA_BYTES_PER_SESSION. One listing for the whole batch.
  //
  // Filtered by NAMESPACE as well as session: the media store is routinely the host's own file area, so
  // a `sessionId`-tagged workspace file or a detached job's output shares the listing and was being
  // charged to the media quota. The quota is over what THIS path stored, which is what the namespace
  // names — and it is the same pair the per-ref ownership check below tests against.
  let sessionBytes = 0;
  const where: Filter = { op: 'and', clauses: [
    { op: 'eq', field: 'sessionId', value: sessionId },
    { op: 'eq', field: 'namespace', value: MEDIA_NAMESPACE },
  ] };
  let cursor: string | undefined;
  do {
    const page = await store.query({ where, cursor, immutable: true });
    for (const held of page.items) sessionBytes += held.size;
    cursor = page.cursor;
  } while (cursor !== undefined);

  const out: MessageContent[] = [];
  for (const c of content) {
    if (c.type === 'file-ref') {
      // Ownership, not `allowed`: every put below sets `allowed: true`, so the flag the HTTP read route
      // gates on cannot separate this session's media from another's. `sessionId` + namespace can, and
      // together they are strictly the stronger check. Reported as unknown rather than forbidden, for
      // the reason `GET /media/:id` gives: a refusal must not confirm that an id exists.
      const held = await store.get(c.fileId).catch(() => null);
      if (held === null || held.sessionId !== sessionId || held.namespace !== MEDIA_NAMESPACE) {
        throw mediaRejectedError('unknown-ref',
          `"${c.name}" is not media attached to this session. Attach the file itself, rather than a ` +
          'reference to one.', c.name);
      }
      out.push(c as MessageContent);
      continue;
    }
    if (!INLINE_ARMS.has(c.type)) { out.push(c as MessageContent); continue; }
    const arm  = c as Extract<UserContent, { data: string }>;
    const name = describe(arm.name, arm.mimeType);

    // Before the decode, because it needs no bytes and this is the cheapest of the three refusals.
    if (armFor(arm.mimeType) === null) {
      throw mediaRejectedError('unsupported-type',
        `"${name}" is ${arm.mimeType}, which no model endpoint decodes — sending it would fail the ` +
        'whole conversation, not just this message. Convert it to PNG or JPEG and attach that.', name);
    }

    let bytes: Uint8Array;
    try { bytes = decodeBase64(arm.data); }
    catch { throw mediaRejectedError('unreadable', `"${name}" is not valid base64 and could not be read.`, name); }

    if (!contentMatchesType(bytes, arm.mimeType)) {
      throw mediaRejectedError('unreadable',
        `"${name}" does not contain valid ${arm.mimeType} data — the file may be corrupt, truncated, or ` +
        `misnamed. Sending it would fail the whole conversation, not just this message.`, name);
    }
    if (bytes.byteLength > MAX_MEDIA_BYTES_PER_FILE) {
      throw mediaRejectedError('too-large',
        `"${name}" is ${humanBytes(bytes.byteLength)}, over the ${humanBytes(MAX_MEDIA_BYTES_PER_FILE)} per-file limit.`, name);
    }
    sessionBytes += bytes.byteLength;
    if (sessionBytes > MAX_MEDIA_BYTES_PER_SESSION) {
      throw mediaRejectedError('session-quota',
        `Attaching "${name}" (${humanBytes(bytes.byteLength)}) would take this session over its ` +
        `${humanBytes(MAX_MEDIA_BYTES_PER_SESSION)} media limit. Start a new session, or attach less.`, name);
    }

    // Anonymous put: a UUID id, so two uploads of "photo.jpg" in one session are two files rather than
    // an upsert over each other. The display name rides on the `file-ref` block, which every FileStore
    // therefore preserves without having to; `originalName` is the store's copy, for asking the store
    // what it holds, which a store that predates it drops.
    const handle = await store.put(undefined, arm.mimeType, (async function *() { yield bytes; })(),
      { sessionId, namespace: MEDIA_NAMESPACE, allowed: true, originalName: name });
    announceMedia(notifier, 'saved', handle.id, handle.name);
    out.push({ type: 'file-ref', fileId: handle.id, name, mimeType: arm.mimeType });
  }
  return out;
}

/**
 * The opening of a text attachment too long to send whole, cut at a line break, and what the model can do
 * about the rest. `single_turn` is named because core registers it, so the route exists on any machine.
 */
function excerpt(name: string, text: string, bytes: number): string {
  const head = text.slice(0, TEXT_EXCERPT_CHARS);
  const line = head.lastIndexOf('\n');
  // Never half of a surrogate pair: an unpaired one is not valid in a request body.
  const shown = (line > 0 ? head.slice(0, line) : head).replace(/[\ud800-\udbff]$/, '');
  return `--- ${name}: the first ${shown.length} characters of a ${humanBytes(bytes)} text file ---\n${shown}\n` +
    `--- ${name} is cut here, being too long to show. Its id reads the whole file, in any tool that takes an ` +
    `attachment id; \`single_turn\` without tools puts it in front of a model in full. ---`;
}

const NOT_SHOWN = '[Its contents are not in this request. A tool that takes an attachment id can read it.]';

/**
 * A message as the model is sent it: each `file-ref` preceded by the id naming it, and replaced by its inline
 * arm where `refs` has one. Per block rather than per array, because a raced verdict folds durable blocks
 * onto the user message mid-turn (see {@link resolveSessionMedia}).
 */
export function withAttachmentsShown(message: Message, refs: ReadonlyMap<string, MessageContent> | undefined): Message {
  if (!message.content.some(c => c.type === 'file-ref')) return message;
  let index = 0;
  return { ...message, content: message.content.flatMap((c): MessageContent[] => {
    if (c.type !== 'file-ref') return [c];
    const arm = refs?.get(c.fileId);
    const tag = `[Attachment "${c.name}", id ${attachmentId(message.id, index++)}]`;
    return [{ type: 'text', text: arm === undefined ? `${tag} ${NOT_SHOWN}` : tag }, arm ?? c];
  }) };
}

/** How much of a provider's refusal a note quotes. Enough for any real error body; a cap because it is
 *  repeated per withdrawn item and re-sent every remaining round. */
const REFUSAL_QUOTE_CHARS = 1000;

/**
 * Withdraws every piece of media on the outgoing copy — session media resolved for this turn, and tool
 * media pinned so far — replacing each with a note quoting the provider's refusal, in place. Answers
 * whether there was anything to withdraw, which is how the runner knows another call can differ from
 * the one refused.
 *
 * It exists because what an endpoint decodes is not knowable in advance: an Anthropic-compatible shim
 * may take the protocol and refuse a PDF source, and a provider may start or stop accepting a type
 * without notice, so no list of types per provider would stay true. The request is therefore sent as
 * is, and a refusal is put in front of the model, which can tell the person or reach the file another
 * way with whatever tools it has (a `single_turn` to another provider, attaching it by id). Before
 * this, the refusal ended the turn as an error the model never saw, and every later turn of the
 * session failed the same way while the file stayed inside the residency budget.
 *
 * Nothing records which media was withdrawn: the next turn sends it again, so an endpoint that starts
 * accepting it is used without anything to clear.
 */
export function withdrawMedia(
  session: Map<string, Map<string, MessageContent>>,
  tool:    Map<string, Message>,
  error:   string,
): boolean {
  const reason = error.length > REFUSAL_QUOTE_CHARS ? `${error.slice(0, REFUSAL_QUOTE_CHARS)}…` : error;
  let withdrawn = false;
  for (const refs of session.values()) {
    for (const [fileId, arm] of refs) {
      if (arm.type === 'text') continue;
      refs.set(fileId, { type: 'text',
        text: `[Not sent: the provider refused the request carrying this attachment. It is still in the session under its id. The provider said: ${reason}]` });
      withdrawn = true;
    }
  }
  for (const [id, msg] of tool) {
    if (msg.content.every(c => c.type === 'text')) continue;
    tool.set(id, { ...msg, content: [{ type: 'text',
      text: `[Not sent: the provider refused the request carrying the media this tool returned. The provider said: ${reason}]` }] });
    withdrawn = true;
  }
  return withdrawn;
}

/**
 * Turn-side resolution: which `file-ref`s get swapped for inline bytes on the outgoing copy. Returns
 * message-id → (file-id → the inline arm to stand in for that ref); a message with nothing resolvable
 * is absent from it, and so is a ref left outside the budget.
 *
 * Keyed per REF rather than returning each message's finished content array, because the array is not
 * final when this runs: a raced `screen` verdict folds durable blocks onto the user message *inside* the
 * round loop, and a caller splicing a whole array resolved at turn start would drop them from every
 * later round — persisted and on screen, but never sent. Handing back the substitutions instead leaves
 * the caller mapping blocks it still owns.
 *
 * Computed ONCE per turn rather than per round: the bytes cannot change mid-turn, and re-deciding each
 * round would let a message drop out of the window between two provider calls — busting the prompt
 * cache and leaving the model referring to something no longer there.
 */
export async function resolveSessionMedia(
  messages: readonly Message[],
  store:    FileStore | undefined,
  budget    = MEDIA_RESIDENCY_BYTES,
  signal?:  AbortSignal,
): Promise<Map<string, Map<string, MessageContent>>> {
  const resolved = new Map<string, Map<string, MessageContent>>();
  if (store === undefined) return resolved;

  let spent = 0;
  // Newest-first: the attachment the user is talking about right now is the one that must survive.
  for (let i = messages.length - 1; i >= 0 && spent < budget; i--) {
    const msg = messages[i]!;
    if (!msg.content.some(c => c.type === 'file-ref')) continue;

    const byFileId = new Map<string, MessageContent>();
    for (const c of msg.content) {
      if (c.type !== 'file-ref') continue;
      // Left out of the map, the ref stays exactly as it is — the converters already render it as
      // `[Attached file: x]`, which is true and the file is still fetchable by name. Three ways to
      // land there: a type no endpoint decodes, a ref the store no longer has, and the budget.
      const arm = armFor(c.mimeType);
      if (arm === null) continue;
      // One resolution per id: the same ref twice in a message must not be paid for twice, and both
      // blocks render from the one entry.
      if (byFileId.has(c.fileId)) continue;
      const handle = spent < budget ? await store.get(c.fileId).catch(() => null) : null;
      if (handle === null || spent + handle.size > budget) continue;
      const bytes = await collectBytes(handle.stream(signal));
      const text  = arm === 'document' && bytes.byteLength > TEXT_INLINE_BYTES ? textOf(bytes, c.mimeType) : null;
      if (text !== null) {
        const cut = excerpt(c.name, text, bytes.byteLength);
        spent += cut.length;
        byFileId.set(c.fileId, { type: 'text', text: cut });
        continue;
      }
      spent += handle.size;
      const data = encodeBase64(bytes);
      byFileId.set(c.fileId, arm === 'document'
        ? { type: 'document', data, mimeType: c.mimeType as MimeType, name: c.name }
        : { type: arm,        data, mimeType: c.mimeType as MimeType });
    }
    if (byFileId.size > 0) resolved.set(msg.id, byFileId);
  }
  return resolved;
}

/** A media file written or removed, announced under `files`, the namespace the file store is routed by.
 *  `detail` is what workspace's announcement carries: where the file sits, for an in-place update. */
export function announceMedia(notifier: Notifier | undefined, operation: 'saved' | 'deleted', id: string, name: string): void {
  const principal = tryCurrentPrincipal();
  notifier?.notify({
    kind: ItemChangeKind, source: 'media', operation, namespace: 'files', id,
    detail: { namespace: MEDIA_NAMESPACE, name },
    ...(principal !== undefined ? { principal } : {}),
  });
}
