import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseSSE } from '@matatbread/matbot-plugin-api/providers-base';
import { failureOf } from '@matatbread/matbot-plugin-api';

async function resettingServer(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"n":1}\n\n');
    setTimeout(() => req.socket.resetAndDestroy(), 50);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
}

async function drain(body: ReadableStream<Uint8Array>): Promise<{ got: string[]; error: unknown }> {
  const got: string[] = [];
  try { for await (const d of parseSSE(body)) got.push(d); return { got, error: undefined }; }
  catch (error) { return { got, error }; }
}

test('a connection reset mid-stream is reported as a dropped provider connection, unavailable', async () => {
  const { server, url } = await resettingServer();
  try {
    const res = await fetch(url);
    assert.ok(res.body);
    const { got, error } = await drain(res.body);
    assert.deepEqual(got, ['{"n":1}']);
    assert.ok(error instanceof Error);
    assert.match(error.message, /^The provider dropped the connection before its response was complete \(terminated: .*ECONNRESET\)$/);
    assert.equal(failureOf(error), 'unavailable');
    assert.ok(error.cause instanceof TypeError);
  } finally { server.close(); }
});

test('an abort mid-stream rejects with the abort reason, unchanged', async () => {
  const { server, url } = await resettingServer();
  try {
    const ac = new AbortController();
    const res = await fetch(url, { signal: ac.signal });
    assert.ok(res.body);
    setTimeout(() => ac.abort('user-abort'), 10);
    const { error } = await drain(res.body);
    assert.equal(error, 'user-abort');
  } finally { server.close(); }
});
