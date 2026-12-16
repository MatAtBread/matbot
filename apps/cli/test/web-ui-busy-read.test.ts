import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// Landing a detached turn re-reads the session and its busy flag together. The busy read was answered
// before the pump's idle, the idle's broadcast cleared Stop, and the slower session read then let the stale
// `busy: true` be applied after it, leaving Stop up on an idle session until a refresh. A read overtaken by
// a status from the stream is discarded.
//
// app.js is a plain browser script, so the read is lifted out of it verbatim. A rename that breaks the
// slice fails here loudly rather than silently testing nothing.

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const from = source.indexOf('async function apiSessionBusy(id)');
const to   = source.indexOf('async function apiListProviders()');
assert.ok(from > 0 && to > from, 'the busy read was found in app.js');
assert.ok(source.includes('busyEpochs.set(sessionId, (busyEpochs.get(sessionId) ?? 0) + 1);'), 'the status stream bumps the epoch');

function load() {
  let answer = (_: boolean): void => {};
  const ctx = createContext({
    T: { sessionBusy: () => new Promise<boolean>(r => { answer = r; }) },
  });
  runInContext(`${source.slice(from, to)}\nthis.read = busyUnlessStreamed; this.streamed = id => busyEpochs.set(id, (busyEpochs.get(id) ?? 0) + 1);`, ctx);
  return {
    read:     ctx.read as (id: string) => Promise<boolean | undefined>,
    streamed: ctx.streamed as (id: string) => void,
    answer:   (busy: boolean) => answer(busy),
  };
}

test('a busy read overtaken by a status from the stream is discarded', async () => {
  const ui = load();
  const reading = ui.read('s');
  ui.streamed('s');
  ui.answer(true);
  assert.equal(await reading, undefined);
});

test('a busy read nothing overtook is applied', async () => {
  const ui = load();
  ui.streamed('other');
  const reading = ui.read('s');
  ui.answer(true);
  assert.equal(await reading, true);
});
