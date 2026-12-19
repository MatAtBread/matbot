import { withFailure } from '@matatbread/matbot-plugin-api';

// Parses a Server-Sent Events stream into data payloads.
// Uses only Web APIs (ReadableStream, TextDecoder) — works in Node 24+ and browsers.
export async function* parseSSE(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const reader  = body.getReader();
  const decoder = new TextDecoder();
  let   buffer  = '';

  try {
    while (true) {
      const { done, value } = await read(reader);
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trimEnd();
        buffer = buffer.slice(nl + 1);
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          if (data !== '[DONE]') yield data;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

// A body being read has already been answered, so the one network failure left is the connection dropping
// mid-response — which fetch reports as a bare TypeError ("terminated" in Node, "network error" in a
// browser) that says neither. An abort rejects with the signal's reason instead, and is left as it is.
async function read(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
  try {
    return await reader.read();
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    const cause = e.cause instanceof Error ? `: ${e.cause.message}` : '';
    throw withFailure(new Error(`The provider dropped the connection before its response was complete (${e.message}${cause})`, { cause: e }), 'unavailable');
  }
}
