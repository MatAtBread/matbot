import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';

// Opening a conversation draws what is in view at once and the rest over the frames after. Two things can
// arrive in between: a newer text for a message still waiting, and another conversation.

const source = readFileSync(join(import.meta.dirname, '..', '..', '..', 'plugins', 'frontend', 'web', 'static', 'app.js'), 'utf8');
const slice = (from: string, to: string): string => {
  const a = source.indexOf(from), b = source.indexOf(to, a);
  assert.ok(a > 0 && b > a, `found in app.js: ${from}`);
  return source.slice(a, b);
};

interface El { textContent: string; innerHTML: string; isConnected: boolean; getBoundingClientRect(): { top: number; bottom: number } }

// Messages 100 high, in a view 200 high scrolled to its end.
function page(count: number) {
  const frames: Array<() => void> = [];
  const messagesEl = { style: { overflowAnchor: '' }, scrollTop: count * 100 - 200, children: [] as El[], getBoundingClientRect: () => ({ top: 0, bottom: 200 }) };
  const els = Array.from({ length: count }, (_, i): El => ({
    textContent: '', innerHTML: '', isConnected: true,
    getBoundingClientRect: () => ({ top: i * 100 - messagesEl.scrollTop, bottom: i * 100 + 100 - messagesEl.scrollTop }),
  }));
  messagesEl.children = els;
  let clock = 0;
  const ctx = createContext({
    messagesEl, drawMd: (el: El, t: string) => { clock += 3; el.innerHTML = `<p>${t}</p>`; },      // two to a slice of 4
    performance: { now: () => clock },
    requestAnimationFrame: (fn: () => void) => { frames.push(fn); },
    programmaticScrollTo: (fn: () => void) => { fn(); },
  });
  runInContext(`${slice('let undrawn = new Map();', '// ── Embedded pages ──')}
    this.setMd = setMd;
    this.open = els => { undrawn = new Map(); deferDrawing = true; els.forEach((el, i) => setMd(el, 'm' + i)); deferDrawing = false; while (drawInView()); drawRest(); };`, ctx);
  return {
    els, messagesEl,
    open:  ctx.open  as (els: El[]) => void,
    setMd: ctx.setMd as (el: El, text: string) => void,
    drawn: () => els.flatMap((el, i) => el.innerHTML ? [i] : []),
    frame: () => { for (const f of frames.splice(0)) f(); return frames.length > 0; },
  };
}

test('what is in view is drawn at once, and the rest over the next frames, nearest first', () => {
  const ui = page(8);
  ui.open(ui.els);
  assert.deepEqual(ui.drawn(), [6, 7]);
  assert.equal(ui.els[0]!.textContent, 'm0', 'the others are there to be found, as text');
  ui.frame();
  assert.deepEqual(ui.drawn(), [4, 5, 6, 7]);
  while (ui.frame());
  assert.deepEqual(ui.els.map(e => e.innerHTML), ui.els.map((_, i) => `<p>m${i}</p>`));
  assert.equal(ui.messagesEl.style.overflowAnchor, '', 'and the browser has its scroll anchoring back');
});

test('scrolling to what is not drawn yet draws it next', () => {
  const ui = page(20);
  ui.open(ui.els);
  ui.messagesEl.scrollTop = 0;
  ui.frame();
  assert.ok([0, 1].every(i => ui.drawn().includes(i)));
});

test('a newer text for a message still waiting is not overwritten', () => {
  const ui = page(8);
  ui.open(ui.els);
  ui.setMd(ui.els[0]!, 'newer');
  while (ui.frame());
  assert.equal(ui.els[0]!.innerHTML, '<p>newer</p>');
});

test('another conversation, or an empty page, ends the drawing of the first', () => {
  const ui = page(8);
  ui.open(ui.els.slice(0, 7));
  ui.open(ui.els.slice(7));
  while (ui.frame());
  assert.equal(ui.els[0]!.innerHTML, '');
  const cleared = page(8);
  cleared.open(cleared.els);
  for (const el of cleared.els) el.isConnected = false;
  assert.equal(cleared.frame(), false);
  assert.equal(cleared.messagesEl.style.overflowAnchor, '');
});

test('a conversation that arrives after another was opened is not drawn over it', async () => {
  const waiting = new Map<string, (s: object) => void>(), did: string[] = [];
  const nothing = () => {};
  const ctx = createContext({
    location: {}, currentSessionId: null, currentSessionSharedIn: false, streamSessionId: null, chatHeaderEl: null,
    busySessions: new Set(), turnAccounts: new Map(), inputEl: { focus: nothing }, sessionListEl: { querySelector: () => null, querySelectorAll: () => [] },
    closeSidebar: nothing, armDwell: nothing, endDwell: nothing, showArchived: nothing, refreshShareState: nothing, setBusyState: nothing,
    sessionOwner: async () => null, sessionHash: (id: string) => id,
    apiGetSession: (id: string) => new Promise(resolve => { waiting.set(id, resolve); }),
    renderSession: (s: { id: string }) => { did.push('draw ' + s.id); },
    connectSessionStream: (id: string) => { did.push('stream ' + id); },
  });
  runInContext(`${slice('async function openSession(', '// An archived (hidden) session is off the list')}\nthis.open = openSession;`, ctx);
  const open = ctx.open as (id: string) => Promise<void>;
  const slow = open('slow'), quick = open('quick');
  waiting.get('quick')!({ id: 'quick' }); await quick;
  waiting.get('slow')!({ id: 'slow' });   await slow;
  assert.deepEqual(did, ['draw quick', 'stream quick']);
});

// What each sanitiser lets through is held in real browsers, by plugins/frontend/web/scripts/check-sanitise.mjs.
test('the browser\'s sanitiser is given markdown, and DOMPurify whatever holds raw HTML or finds no other', () => {
  const drawn = (sanitizer: object, raw: boolean): string => {
    const used: string[] = [];
    const el = { set innerHTML(_: string) { used.push('innerHTML'); }, setHTML: () => { used.push('setHTML'); }, querySelectorAll: () => [] };
    class Element {}
    if ('setHTML' in sanitizer) (Element.prototype as { setHTML?: unknown }).setHTML = el.setHTML;
    class Sanitizer {}
    if ('removeUnsafe' in sanitizer) (Sanitizer.prototype as { removeUnsafe?: unknown }).removeUnsafe = () => {};
    const ctx = createContext({
      Element, Sanitizer, PURIFY: {}, escHtml: String,
      marked: { lexer: () => [{ type: raw ? 'html' : 'text' }], parser: () => '', walkTokens: (ts: object[], fn: (t: object) => void) => { ts.forEach(fn); } },
      DOMPurify: { sanitize: () => { used.push('DOMPurify'); return ''; } },
    });
    runInContext(`${slice('const MARKDOWN = ', '// The glyph is CSS')}\nthis.draw = drawMd;`, ctx);
    (ctx.draw as (el: object, text: string) => void)(el, 'x');
    return used.join();
  };
  const standard = { setHTML: true, removeUnsafe: true };
  assert.equal(drawn(standard, false), 'setHTML');
  assert.equal(drawn(standard, true), 'DOMPurify,innerHTML');
  assert.equal(drawn({}, false), 'DOMPurify,innerHTML');
  assert.equal(drawn({ setHTML: true }, false), 'DOMPurify,innerHTML', 'an older trial of the API is not used');
});
