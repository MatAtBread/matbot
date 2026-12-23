import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// What the page opens as it loads: the conversation its fragment names, a new one for `#new` (the + button
// opened in a new tab), or the latest.

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const slice = (from: string, to: string): string => {
  const a = source.indexOf(from), b = source.indexOf(to, a);
  assert.ok(a > 0 && b > a, `found in app.js: ${from}`);
  return source.slice(a, b);
};

async function start(fragment: string, ids: string[]): Promise<string[]> {
  const did: string[] = [];
  const ctx = createContext({
    sessions: ids.map(id => ({ id })), profileNames: new Set(['work']),
    location: { hash: fragment, pathname: '/', search: '' },
    history: { replaceState: (_s: unknown, _t: string, url: string) => { did.push(`url ${url}`); } },
    handleNewSession: async () => { did.push('new'); },
    openSession: async (id: string, _msg: unknown, origin: string) => { did.push(`${origin} ${id}`); },
    showEmpty: () => { did.push('empty'); }, setBusyState: () => {},
  });
  await runInContext(`${slice('function hashFragment()', '// Copy `text` to the clipboard')}
    (async () => { ${slice('  const rawFragment = splitHashProfile', '  fillIn();\n')} })()`, ctx);
  return did;
}

test('the + button opened in a new tab starts a conversation, and leaves no #new to come back to', async () => {
  assert.deepEqual(await start('#new', ['latest', 'older']), ['url /', 'new']);
  assert.deepEqual(await start('#new', []), ['url /', 'new']);
});

test('otherwise the conversation named, or the latest', async () => {
  assert.deepEqual(await start('#older', ['latest', 'older']), ['user older']);
  assert.deepEqual(await start('#work:older', ['latest', 'older']), ['user older']);
  assert.deepEqual(await start('#gone', ['latest', 'older']), ['boot latest']);
  assert.deepEqual(await start('', ['latest', 'older']), ['boot latest']);
  assert.deepEqual(await start('', []), ['empty']);
});
