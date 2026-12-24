/**
 * Structured-text types that are text without saying `text/`. A `+json`/`+xml` suffix (RFC 6839) is
 * matched too, so `application/vnd.api+json` needs no entry.
 */
const TEXTUAL: ReadonlySet<string> = new Set([
  'application/json', 'application/ld+json', 'application/x-ndjson',
  'application/xml', 'application/yaml', 'application/x-yaml',
  'application/toml', 'application/csv', 'application/sql',
  'application/javascript', 'application/x-javascript', 'application/ecmascript',
  'application/x-sh', 'application/x-httpd-php', 'application/graphql',
]);

const baseOf = (mimeType: string): string => mimeType.split(';')[0]!.trim().toLowerCase();

function declaredText(base: string): boolean {
  return base.startsWith('text/') || base.endsWith('+json') || base.endsWith('+xml') || TEXTUAL.has(base);
}

// The control characters text does not contain: all of C0 but tab, the line breaks and ESC (a terminal log).
const BINARY = /[\u0000-\u0008\u000e-\u001a\u001c-\u001f\u007f]/;

/**
 * The text `bytes` hold, or null if they are not text.
 *
 * Any type but PDF is judged on its content, because the declared one says little: it is whatever the
 * sender's OS had for the extension, so a CAD file that is plain ASCII arrives as `application/octet-stream`
 * and a `.ts` source as `video/mp2t`. A list of extensions is never finished, and what it misses reaches
 * the model as a name with nothing behind it. The test is strict enough to trust: every byte must decode as
 * UTF-8 (the decode is `fatal`, which also keeps a mislabelled binary out of a prompt) and none may be a
 * control character, and a binary format has a NUL or an invalid sequence within its first few bytes. PDF is
 * excluded by name, being the one format an endpoint reads itself that can be ASCII throughout.
 */
export function textOf(bytes: Uint8Array, mimeType: string): string | null {
  const base = baseOf(mimeType);
  if (base === 'application/pdf') return null;
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  return declaredText(base) || !BINARY.test(text) ? text : null;
}

export function humanBytes(n: number): string {
  if (n < 1024)        return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
