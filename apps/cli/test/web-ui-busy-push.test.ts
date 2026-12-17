import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// The page never asks whether a session is busy: the server pushes each change the runner announces, in
// order, and each (re)connect opens with a snapshot of every busy session. A page that asked used to catch
// its own write of the session (marking it read) mid-way, read busy, and keep Stop up on an idle session.
//
// app.js is a plain browser script, so the status handling is lifted out of it verbatim. A rename that
// breaks the slice fails here loudly rather than silently testing nothing.

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const from = source.indexOf('  function applyStatus(sessionId, busy, prompting)');
const to   = source.indexOf('  // ONE notification stream drives every live panel.');
assert.ok(from > 0 && to > from, 'the status handling was found in app.js');
assert.ok(!/sessionBusy|refreshBusy/.test(source), 'nothing in the page asks');

type Frame = { sessionId: string; busy: boolean; prompting: boolean } | { snapshot: Array<{ sessionId: string; busy: boolean; prompting: boolean }> };

async function run(frames: Frame[], held: { busy?: string[]; prompting?: string[] } = {}) {
  const shown: boolean[] = [];
  const busySessions = new Set(held.busy ?? []);
  const promptingSessions = new Set(held.prompting ?? []);
  const ctx = createContext({
    busySessions, promptingSessions,
    currentSessionId: 'open',
    sessionListEl: { querySelector: () => null },
    markShown: () => {},
    setBusyState: (busy: boolean) => { shown.push(busy); },
    T: { statusEvents: async function* () { yield* frames; } },
    AbortController,
  });
  runInContext(source.slice(from, to), ctx);
  await new Promise(r => setTimeout(r, 0));
  return { shown, busySessions, promptingSessions };
}

test('each pushed change is applied as it comes, the last one standing', async () => {
  const ui = await run([
    { snapshot: [] },
    { sessionId: 'open', busy: true, prompting: false },
    { sessionId: 'other', busy: true, prompting: false },
    { sessionId: 'open', busy: false, prompting: false },
  ]);
  assert.deepEqual(ui.shown, [true, false]);
  assert.deepEqual([...ui.busySessions], ['other']);
});

test('a snapshot replaces what the page held: what it leaves out went idle while the stream was down', async () => {
  const ui = await run([
    { snapshot: [{ sessionId: 'other', busy: true, prompting: true }] },
  ], { busy: ['open', 'gone'], prompting: ['gone'] });
  assert.deepEqual(ui.shown, [false], 'the open session is idle');
  assert.deepEqual([...ui.busySessions], ['other']);
  assert.deepEqual([...ui.promptingSessions], ['other']);
});
