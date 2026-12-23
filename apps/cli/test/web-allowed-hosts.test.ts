import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createNotifier, installPrincipalCarrier, type Session, type SessionRunner, type Store, type Vault } from '@matatbread/matbot-plugin-api';
import { createWebServer } from '../../../plugins/frontend/web/src/server.js';
import { isAllowedHost, parseAllowedHosts } from '../../../plugins/frontend/web/src/allowed-hosts.js';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';

installPrincipalCarrier(createAlsPrincipalCarrier());

// A page that points its own DNS name at this server is same-origin with it, so only the name in `Host` tells
// its requests from the UI's.

const accepts = (allowed: string, host: string | undefined): boolean =>
  isAllowedHost({ headers: { ...(host !== undefined ? { host } : {}) } } as never, parseAllowedHosts(allowed));

test('a listed host is accepted however it is spelled, and an unlisted name is not', () => {
  const allowed = 'matbot.example.com, https://other.example:8443';
  for (const host of ['matbot.example.com', 'matbot.example.com:19778', 'MATBOT.example.com', 'matbot.example.com.', 'other.example'])
    assert.equal(accepts(allowed, host), true, host);
  for (const host of ['evil.example', 'x.matbot.example.com', 'matbot.example.com.evil.example', '127.0.0.1.evil.example', 'localhost.evil.example', '', undefined])
    assert.equal(accepts(allowed, host), false, String(host));
});

test('localhost and addresses are always accepted: no page can repoint them', () => {
  for (const host of ['localhost', 'localhost:19778', '127.0.0.1:19778', '192.168.1.20', '[::1]:19778'])
    assert.equal(accepts('matbot.example.com', host), true, host);
});

test('a list that names no host, or a wildcard, is an error and not an open door', () => {
  for (const list of [' , ', 'http://', '*.example.com', 'a b'])
    assert.throws(() => parseAllowedHosts(list), list);
});

async function statusFor(allowed: string | undefined, host: string): Promise<number> {
  const web = createWebServer({
    store: { get: async () => null } as unknown as Store<Session>,
    run: {} as SessionRunner, notifier: createNotifier(), vault: {} as Vault,
    loadPlugin: async () => { throw new Error('unused'); }, unloadPlugin: async () => false,
    ...(allowed !== undefined ? { allowedHosts: parseAllowedHosts(allowed) } : {}),
  });
  await new Promise<void>(r => web.server.listen(0, '127.0.0.1', r));
  try {
    return await new Promise((resolve, reject) => {
      // `request`, because `fetch` does not let its caller set `Host`.
      request({ host: '127.0.0.1', port: (web.server.address() as { port: number }).port, path: '/health', headers: { host } },
              res => { res.resume(); resolve(res.statusCode!); }).on('error', reject).end();
    });
  } finally { await web.close(); }
}

test('the server refuses an unlisted host, and checks nothing without the setting', { timeout: 20000 }, async () => {
  assert.equal(await statusFor('matbot.example.com', 'evil.example'), 421);
  assert.equal(await statusFor('matbot.example.com', 'matbot.example.com'), 200);
  assert.equal(await statusFor(undefined, 'evil.example'), 200);
});
