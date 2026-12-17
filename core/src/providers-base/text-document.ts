import { textOf } from '@matatbread/matbot-plugin-api';

/**
 * A `document` arm holding text, rendered as a plain text block.
 *
 * Every adapter needs this and none should use its protocol's document block for it. A document block
 * buys a title and citation support on the one endpoint that natively implements it, and is DISCARDED
 * by the Anthropic- and OpenAI-compatible shims most vendors front their models with: DeepSeek
 * substitutes the literal "[Unsupported Document]" server-side, so the model is told a file is attached
 * and shown nothing — strictly worse than either sending the bytes or refusing them at the boundary.
 * A text block is the one content shape every endpoint implements, and for text it is lossless: the
 * model reads the same characters either way.
 *
 * The name is folded into the framing because the alternative is a bare CSV dump with nothing saying
 * it is a file, which is the other half of what went wrong — a model that cannot tell content from
 * attachment goes looking for the attachment.
 */

/** The text of a document arm that should be inlined as text, or null to leave the adapter's own handling
 *  in place (a PDF, or bytes that are not text: {@link textOf}). */
export function textDocument(doc: { mimeType: string; data: string; name?: string | undefined }): string | null {
  // `atob` yields one byte per char, so re-widen rather than trusting it for anything outside ASCII.
  const text = textOf(Uint8Array.from(atob(doc.data), ch => ch.charCodeAt(0)), doc.mimeType);
  if (text === null) return null;
  const label = doc.name ?? doc.mimeType;
  return `--- ${label} ---\n${text}\n--- end of ${label} ---`;
}

/** What stands in for a document an adapter has no way to send. It says the contents are missing and why,
 *  because a bare name reads to a model as a file it has been given and cannot find. */
export function undeliveredDocument(doc: { mimeType: string; data: string; name?: string | undefined }): string {
  const bytes = Math.floor(doc.data.length * 3 / 4);
  return `[Document: ${doc.name ?? 'unnamed'} (${doc.mimeType.split(';')[0]!.trim()}, ${humanBytes(bytes)}). Its contents are not shown: ` +
    `this model cannot be sent a file of this type. A tool can still read it.]`;
}

export function humanBytes(n: number): string {
  if (n < 1024)        return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
