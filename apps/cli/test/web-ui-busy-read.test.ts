import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// The busy flag of the session in view is read from the server whenever something may have changed it, and
// only the answer to the latest asking is applied. Landing a detached turn redraws the page, and the redraw's
// read, answered before the runner went idle, used to be applied after the status stream's idle, leaving Stop
// up on an idle session until a refresh.
//
// app.js is a plain browser script, so the read is lifted out of it verbatim. A rename that breaks the
// slice fails here loudly rather than silently testing nothing.

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const from = source.indexOf('async function apiSessionBusy(id)');
const to   = source.indexOf('async function apiListProviders()');
assert.ok(from > 0 && to > from, 'the busy read was found in app.js');

function load() {
  const answers: Array<(busy: boolean) => void> = [];
  const shown: boolean[] = [];
  const ctx = createContext({
    T: { sessionBusy: () => new Promise<boolean>(r => { answers.push(r); }) },
    currentSessionId: 's',
    setBusyState: (busy: boolean) => { shown.push(busy); },
  });
  runInContext(`${source.slice(from, to)}\nthis.refresh = refreshBusy; this.view = id => { currentSessionId = id; };`, ctx);
  return {
    refresh: ctx.refresh as (id: string) => Promise<void>,
    view:    ctx.view as (id: string) => void,
    answer:  (i: number, busy: boolean) => answers[i]!(busy),
    shown,
  };
}

test('only the latest read is applied, in whatever order the answers arrive', async () => {
  const ui = load();
  const early = ui.refresh('s');   // asked while the session was busy
  const late  = ui.refresh('s');   // asked after it went idle
  ui.answer(1, false);
  await late;
  ui.answer(0, true);              // the earlier answer, arriving last
  await early;
  assert.deepEqual(ui.shown, [false]);
});

test('a read for a session no longer in view is not applied', async () => {
  const ui = load();
  const reading = ui.refresh('s');
  ui.view('other');
  ui.answer(0, true);
  await reading;
  assert.deepEqual(ui.shown, []);
});
