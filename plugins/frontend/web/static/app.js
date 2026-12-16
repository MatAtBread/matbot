// NO Web Crypto in this file. `crypto.randomUUID` and `crypto.subtle` require a SECURE CONTEXT, so they
// are undefined over plain HTTP to anything but localhost — which is how a test or LAN deployment is
// normally reached. The web-bundle loader (apps/web-bundle/src/loader.js) shims them, but that loader
// runs only in browser-bundle mode; in server-backed mode this file is served bare and there is no shim.
// "The runtime is Node, where Web Crypto is always available" is true of the RUNTIME and says nothing
// about this page. Need an identity here? Use object identity, an index, or a server-minted id.

// ── State ─────────────────────────────────────────────────────────────────────

// localStorage keys
const LS_FONT_SIZE      = 'fontSize';
const LS_PROVIDER       = 'provider';
const LS_STEER_MODE     = 'steerMode';
const LS_SIDEBAR        = 'sidebarSections';
const LS_SIDEBAR_WIDTH  = 'sidebarWidth';
const LS_THEME          = 'theme';   // read before first paint by index.html's head script

let currentSessionId = null;
let currentSessionSharedIn = false; // the open session was shared IN from another profile (set before it renders)
let profilesActive = false;   // set once initProfiles confirms a profile-aware storage backend (gates sharing UI)
let profileNames = new Set(); // valid profile names, populated by initProfiles — lets hashchange recognise a lone `#<profile>` and refuse a stale one
let composerReadOnly = false; // true while viewing a session shared IN from another profile (writes rejected by backend)
let sending = false;          // current session busy? mirrors the server's 'session-busy' status
const busySessions   = new Set();
const promptingSessions = new Set(); // busy sessions parked on a question for the user
const updatedFiles   = new Set();
// path → owning profile id for files shared IN from another profile (read-only here). Refreshed with the
// file list in one `share`/`owner`/`*` call; empty when profiles are inactive. Gates the per-file share UI.
let   fileOwners     = {};
// Same, for sessions shared IN: session id → owning profile id. Refreshed with the session list.
let   sessionOwners  = {};

// ── Scroll control ────────────────────────────────────────────────────────────
//
// We want to avoid the "chasing the bottom" scroll behaviour that makes it
// impossible to read earlier output while the model is still generating.
//
// Strategy:
//   1. On the *first* content token of a turn we scroll so the assistant
//      wrapper sits at the top of the messages viewport.
//   2. After that we do NOT auto-scroll — the user can read at their own pace.
//   3. When the turn finishes, if the bottom of messages is below the fold
//      we morph the send button into a ▼ down-arrow that scrolls to bottom.
//   4. Any manual scroll by the user suppresses ALL auto-scrolling for 10 s.

let scrollSuppressUntil = 0;    // epoch ms — suppress auto-scroll until this time
let expectedScrollTop = 0;      // messagesEl.scrollTop as we last set it; a 'scroll'
                                // landing elsewhere means the user moved it, not us

function isScrollSuppressed() {
  return Date.now() < scrollSuppressUntil;
}

// ── Frame batching ────────────────────────────────────────────────────────────
//
// A streaming turn delivers hundreds of deltas, and each one wrote the DOM and then measured it —
// a forced synchronous reflow apiece, with no paint in between (turnEvents drains its queue through
// microtasks, so a whole SSE chunk's worth runs in one task). Keyed and last-write-wins, the same
// shape as the machine's own scheduleAtEdge: poke it N times, it runs once per frame against the
// latest closure. A single delta still renders on the very next frame, so there is no added latency
// at low rates — which is what a debounce timer could not say.
const framePending = new Map();   // key -> the work to run at the next frame
let frameArmed = false;

// `key` is whatever identifies the thing being written — a string for a singleton, but usually the
// ELEMENT itself, which is the only key that is right when a turn makes several of them: two text
// blocks either side of a tool call that lands inside one frame share a turn, and keying on the turn
// let the second block's write evict the first's, leaving it permanently empty.
function onNextFrame(key, fn) {
  framePending.set(key, fn);
  if (frameArmed) return;
  frameArmed = true;
  requestAnimationFrame(() => {
    frameArmed = false;
    // Snapshot: work a callback schedules belongs to the NEXT frame, not to this sweep.
    const work = [...framePending.values()];
    framePending.clear();
    for (const w of work) {
      try { w(); } catch (e) { console.error('frame work failed', e); }
    }
  });
}

// Height available to a message between the header and the composer. Cached because it changes when
// the window or one of those two resizes — not per delta, which is what it used to be measured at,
// for three layout reads each time. Invalidated by a ResizeObserver rather than at each site that
// could grow the composer (the textarea autosizing, an attachment strip appearing, the settings
// panel opening, a font-size change): that list is one a later feature omits with no error and no
// symptom, just a fits-the-viewport test quietly answering about the wrong height.
let availHeight = null;
function invalidateViewportMetrics() { availHeight = null; }
function availContentHeight() {
  if (availHeight === null) {
    availHeight = window.innerHeight - (chatHeaderEl?.offsetHeight ?? 0)
                  - (inputAreaEl?.offsetHeight ?? 0);
  }
  return availHeight;
}

// Call this wrapper before any programmatic scroll so the scroll-listener can
// distinguish user-initiated scrolls from our own.
function programmaticScrollTo(fn) {
  fn();
  // Record where we left messagesEl so the 'scroll' handler can tell our own move from
  // the user's. A boolean flag can't: during streaming scrollToOutputStart re-sets it
  // every delta — faster than its rAF reset — so it stays true and every user scroll
  // reads as ours. Comparing the settled position has no such race; instant
  // scrollIntoView / scrollTop assignment both update scrollTop synchronously here.
  expectedScrollTop = messagesEl.scrollTop;
}

// Listen for user-initiated scrolls on the messages pane.
// 'wheel' catches mouse wheels and trackpad gestures.
// 'touchmove' catches finger-drags on touch screens.
// Together they cover the vast majority of deliberate user scrolls.
function onUserScroll() {
  // wheel/touchmove fire synchronously at input time, so arm suppression immediately:
  // the next streaming delta's auto-scroll then bails before it can override — and
  // thereby mask — the user's move. The 'scroll' handler's position check is the
  // backstop for scrollbar drags and keyboard paging, which emit no wheel/touch event.
  scrollSuppressUntil = Date.now() + 5000;
}

// True when the bottom edge of #messages is at or above the bottom of the
// viewport (i.e. the user can see the most recent content without scrolling).
function isMessagesBottomVisible() {
  // True when all content fits in the messages container without scrolling.
  // False when there's overflow — meaning content is hidden off-screen and
  // the user may want the scroll-down button to jump to the bottom.
  const textBlock = messagesEl.querySelector('.message.assistant:last-child .msg-text');
  if (!textBlock) {
    return true;
  }
  const fits = textBlock.offsetHeight <= availContentHeight();
  const atBottom = messagesEl.scrollTop + messagesEl.clientHeight >= messagesEl.scrollHeight - 2;
  return fits || atBottom;
}

// Send-button glyphs (SVG, so they render identically across platforms instead of relying on
// font-dependent unicode). Play triangle for send; down-chevron when the button morphs into a
// scroll-to-bottom control.
const ICON_SEND   = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M9 6v12l9-6z"/></svg>';
const ICON_SCROLL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';

// Morph the send button into a scroll-down button. Stop is now its own button, and the input
// stays enabled while a turn runs (so you can type-ahead and queue), so neither is touched here.
function showScrollDownButton() {
  sendBtn.innerHTML = ICON_SCROLL;
  sendBtn.classList.add('scroll-down-mode');
}

// Scroll to the very bottom of the messages pane and restore the send button. The Stop button's
// visibility is driven independently by the server's busy status, so we don't reason about it here.
function scrollToBottomAndReset() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
  resetSendButton();
  inputEl.focus();
}

// Restore the send button to its normal (play) state.
function resetSendButton() {
  sendBtn.innerHTML = ICON_SEND;
  sendBtn.classList.remove('scroll-down-mode', 'stop-mode');
  sendBtn.disabled = false;
}

// ── Floating scroll-down button ─────────────────────────────────
//
// A separate ▼ button that appears when the current message text is
// taller than the visible area, letting the user jump to the bottom
// without conflating scroll and send/stop actions.

let scrollDownBtn = null; // initialised in init()

function updateScrollDownButton() {
  if (!scrollDownBtn) return;
  // Measured at the frame, not at the call: every caller is a streaming delta or a scroll event,
  // and both arrive faster than a paint. Reading layout and then writing a style inline made each
  // one its own reflow.
  onNextFrame('scroll-down-btn', () => {
    scrollDownBtn.style.display = isMessagesBottomVisible() ? 'none' : 'flex';
  });
}



// ── Elements ──────────────────────────────────────────────────────────────────

const messagesEl     = document.getElementById('messages');
const sessionsBanner = document.getElementById('sessions-banner');
const sessionListEl  = document.getElementById('session-list');
const chatHeaderEl   = document.getElementById('chat-header');
const inputAreaEl    = document.getElementById('input-area');
const chatTitleEl    = document.getElementById('chat-title');
const shareBtn       = document.getElementById('share-btn');
const filesBtn       = document.getElementById('files-btn');
const inputEl        = document.getElementById('input');
const sendBtn        = document.getElementById('send-btn');
const stopBtn        = document.getElementById('stop-btn');
const newBtn         = document.getElementById('new-btn');
const providerSel    = document.getElementById('provider-select');

// Steering mode for /submit: 'queue' (wait for the running turn to finish), 'interrupt' (stop it —
// keeping its committed partial work — and steer immediately) or 'parallel' (answer now, beside it). A
// per-browser three-way switch beside the provider select; defaults to 'interrupt'. Sent explicitly on
// every submit, so it overrides the server's own default. Alt+Enter sends one message parallel regardless.
const modeRadios = [...document.querySelectorAll('#mode-toggle input[name="steer-mode"]')];
{
  const saved = localStorage[LS_STEER_MODE];
  const pick  = modeRadios.find(r => r.value === saved);
  if (pick) pick.checked = true;   // else the markup's default: interrupt
  for (const r of modeRadios) r.addEventListener('change', () => { if (r.checked) localStorage.setItem(LS_STEER_MODE, r.value); });
}
const currentSteerMode = () => modeRadios.find(r => r.checked)?.value ?? 'interrupt';
const burgerBtn      = document.getElementById('burger');
const sidebarOverlay = document.getElementById('sidebar-overlay');

function closeSidebar() { document.body.classList.remove('sidebar-open'); }
if (burgerBtn)      burgerBtn.onclick      = () => document.body.classList.toggle('sidebar-open');
if (sidebarOverlay) sidebarOverlay.onclick = closeSidebar;

// ── Sidebar section collapse / expand ──────────────────────────────────────────


function loadSidebarState() {
  try {
    const raw = localStorage[LS_SIDEBAR];
    if (!raw) return;
    const state = JSON.parse(raw);
    for (const [name, collapsed] of Object.entries(state)) {
      const section = document.querySelector('.sidebar-section[data-section="' + name + '"]');
      if (!section) continue;
      if (collapsed) section.classList.add('collapsed');
      else           section.classList.remove('collapsed');
    }
  } catch { /* ignore */ }
}

function saveSidebarState() {
  const state = {};
  for (const el of document.querySelectorAll('.sidebar-section[data-section]')) {
    state[el.dataset.section] = el.classList.contains('collapsed');
  }
  localStorage.setItem(LS_SIDEBAR, JSON.stringify(state));
}

document.getElementById('sidebar').addEventListener('click', (e) => {
  const heading = e.target.closest('.sidebar-heading');
  if (!heading) return;
  const section = heading.closest('.sidebar-section');
  if (!section) return;
  section.classList.toggle('collapsed');
  saveSidebarState();
});

loadSidebarState();

// ── Sidebar resize ────────────────────────────────────────────────────────────

{
  const sidebarEl  = document.getElementById('sidebar');
  const resizerEl  = document.getElementById('sidebar-resizer');
  const MIN_W = 160, MAX_W = 600;

  const savedW = parseInt(localStorage.getItem(LS_SIDEBAR_WIDTH) ?? '');
  if (savedW >= MIN_W && savedW <= MAX_W) sidebarEl.style.width = savedW + 'px';

  resizerEl?.addEventListener('mousedown', e => {
    e.preventDefault();
    const startX     = e.clientX;
    const startWidth = sidebarEl.offsetWidth;
    resizerEl.classList.add('active');
    document.body.classList.add('sidebar-resizing');

    function onMove(e) {
      const w = Math.max(MIN_W, Math.min(MAX_W, startWidth + e.clientX - startX));
      sidebarEl.style.width = w + 'px';
    }
    function onUp() {
      resizerEl.classList.remove('active');
      document.body.classList.remove('sidebar-resizing');
      localStorage.setItem(LS_SIDEBAR_WIDTH, String(sidebarEl.offsetWidth));
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup',   onUp);
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup',   onUp);
  });
}

// ── Markdown ──────────────────────────────────────────────────────────────────

function escHtml(s) {
  return String(s).replace(/[&<>\"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', "'": '&#39;' }[c] ?? c));
}

// Markdown is model output, and raw HTML in it is wanted — SVG, images, video, <details>, styled blocks,
// embedded pages. What is not wanted is script running as this page, which holds the prompt a gate is waiting
// on: script here could answer it. So the HTML is SANITISED, not escaped: DOMPurify removes what runs (event
// handlers, <script>, `javascript:` URLs) and the elements that change what the page does (<style> restyles
// all of it; <form>, <meta>, <base>, <link>, <object>, <embed>), and keeps the rest. Placement is the CSS's
// job (`contain: paint` on `.md-body`), so a styled reply stays inside its own bubble.
//
// An <iframe> is kept, always sandboxed WITHOUT `allow-same-origin`: a page from this server would otherwise
// run as this page, and that is the one route left to a model that writes a page and embeds it. One that
// points at this server is loaded through the embed bridge below instead of by `src`, so a dashboard keeps
// its tool calls. `allow-popups-to-escape-sandbox` is deliberately absent: a popup it opens stays sandboxed.
const EMBED_SANDBOX = 'allow-scripts allow-popups allow-forms';
const PURIFY = {
  ADD_TAGS:    ['iframe'],
  ADD_ATTR:    ['allowfullscreen', 'frameborder'],
  FORBID_TAGS: ['style', 'form', 'meta', 'base', 'link', 'object', 'embed'],
};
if (typeof DOMPurify !== 'undefined') {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName !== 'IFRAME') return;
    node.removeAttribute('data-mb-embed');           // only this hook marks a frame for the bridge
    node.setAttribute('sandbox', EMBED_SANDBOX);
    const src = node.getAttribute('src');
    if (src === null) return;
    let url;
    try { url = new URL(src, location.href); } catch { node.removeAttribute('src'); return; }
    if (url.origin !== location.origin) return;
    node.removeAttribute('src');
    node.setAttribute('data-mb-embed', url.pathname + url.search);
  });
}

function md(text) {
  if (!text) return '';
  if (typeof marked === 'undefined' || typeof DOMPurify === 'undefined') return '<p>' + escHtml(text) + '</p>';
  const result = DOMPurify.sanitize(marked.parse(text), PURIFY);
  // Open all links in new tab. The code-block copy button is spliced in here rather than via a
  // `renderer.code` override: marked is loaded unpinned from the CDN and that hook's signature changed at
  // v13, whereas `<pre>` in the output has not. Being part of the HTML, it also survives the streaming
  // path re-setting innerHTML on every delta.
  return result
    .replace(/<a /g, '<a target=\"_blank\" rel=\"noopener noreferrer\" ')
    .replace(/<pre>/g, '<pre>' + COPY_BTN_HTML);
}

// The glyph is CSS `::before` content, never a text node, so a message's innerText — which includes its
// code blocks' buttons — copies clean.
const COPY_BTN_HTML = '<button type="button" class="copy-btn" title="Copy" aria-label="Copy"></button>';

// ── Embedded pages ─────────────────────────────────────────────────────────────
//
// A page from this server embedded in a reply (`<iframe src="/files/workspace/report.html">`) is a dashboard,
// and a dashboard calls tools. Sandboxed without `allow-same-origin` it runs as an opaque origin, which this
// server refuses (it answers its own origin only), so it is loaded here instead: its HTML is fetched and set
// as `srcdoc`, behind a `<base>` that keeps its relative URLs pointing where they did and a shim that sends
// its requests for this server to this page. This page makes the ones an embedded page may make — tool calls
// and file reads — and nothing else: in particular never `/sessions/…/prompt`, which is what the sandbox is
// for. A tool call made this way is the same non-interactive door a dashboard in its own tab uses, so a gated
// tool is refused there unless a standing answer allows it.
//
// The ALLOW-LIST is the boundary, not the shim: a sandboxed frame can navigate itself to a page without the
// shim and post to this page directly, and gets the same answers.
//
// Node only. The in-browser build has no HTTP route for files, so an embedded page there says so.

const EMBED_SHIM = `(() => {
  const SERVER = %ORIGIN%;
  const realFetch = window.fetch.bind(window);
  const pending = new Map();
  let next = 0;
  addEventListener('message', (ev) => {
    const m = ev.data;
    if (ev.source !== parent || !m || m.mbBridge !== 1) return;
    pending.get(m.id)?.(m);
  });
  window.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.origin !== SERVER) return realFetch(input, init);
    const body = req.method === 'GET' || req.method === 'HEAD' ? null : await req.arrayBuffer();
    const id = ++next;
    return new Promise((resolve, reject) => {
      let ctl;
      const stream = new ReadableStream({ start(c) { ctl = c; } });
      pending.set(id, (m) => {
        if (m.kind === 'head') {
          resolve(new Response([204, 205, 304].includes(m.status) ? null : stream, { status: m.status, statusText: m.statusText, headers: m.headers }));
        } else if (m.kind === 'chunk') {
          ctl.enqueue(new Uint8Array(m.bytes));
        } else if (m.kind === 'end') {
          pending.delete(id); ctl.close();
        } else {
          pending.delete(id);
          const e = new TypeError(m.message);
          reject(e);
          try { ctl.error(e); } catch {}
        }
      });
      parent.postMessage({ mbBridge: 1, id, method: req.method, path: url.pathname + url.search, headers: [...req.headers], body }, '*', body ? [body] : []);
    });
  };
})();`;

const embedWindows = new WeakSet();
const embedPages = new Map();      // path → { at, html }: a streamed reply re-renders its frames on every delta
const EMBED_PAGE_TTL_MS = 10_000;

function embedRequestAllowed(method, path) {
  if (method === 'POST') return /^\/(?:stream\/)?tools\/[^/]+$/.test(path);
  if (method === 'GET' || method === 'HEAD') return path.startsWith('/files/');
  return false;
}

async function embedPage(path) {
  const hit = embedPages.get(path);
  if (hit && Date.now() - hit.at < EMBED_PAGE_TTL_MS) return hit.html;
  const html = fetch(path).then(async (res) => {
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.text();
  });
  embedPages.set(path, { at: Date.now(), html });
  html.catch(() => embedPages.delete(path));
  return html;
}

async function attachEmbed(frame) {
  const path = frame.getAttribute('data-mb-embed');
  frame.removeAttribute('data-mb-embed');
  if (T.hostRuntime !== 'node') {
    frame.srcdoc = '<p style="font:13px system-ui,sans-serif;color:#6b7280">An embedded page from the workspace opens only when matbot runs as a server.</p>';
    return;
  }
  let html;
  try { html = await embedPage(path); }
  catch (e) {
    frame.srcdoc = '<p style="font:13px system-ui,sans-serif;color:#b91c1c">Could not load ' + escHtml(path) + ': ' + escHtml(e.message) + '</p>';
    return;
  }
  // Ahead of everything the page has, after its doctype (before one, the page would render in quirks mode).
  const head = '<base href="' + escHtml(new URL(path, location.href).href) + '"><script>'
             + EMBED_SHIM.replace('%ORIGIN%', JSON.stringify(location.origin)) + '<\/script>';
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  frame.srcdoc = doctype ? doctype[0] + head + html.slice(doctype[0].length) : head + html;
  if (frame.contentWindow) embedWindows.add(frame.contentWindow);
}

window.addEventListener('message', async (ev) => {
  const m = ev.data;
  if (!m || m.mbBridge !== 1 || !embedWindows.has(ev.source)) return;
  const source = /** @type {Window} */ (ev.source);
  const reply = (msg, transfer) => source.postMessage({ mbBridge: 1, id: m.id, ...msg }, '*', transfer ?? []);
  // Normalised before it is judged, so `/files/../sessions/x/prompt` is judged as where it actually goes.
  let url;
  try { url = new URL(String(m.path), location.origin); } catch { reply({ kind: 'error', message: 'Bad request path.' }); return; }
  if (url.origin !== location.origin || !embedRequestAllowed(m.method, url.pathname)) {
    reply({ kind: 'error', message: m.method + ' ' + url.pathname + ' is not available to an embedded page: it may call tools and read files.' });
    return;
  }
  try {
    const headers = new Headers();
    for (const [k, v] of Array.isArray(m.headers) ? m.headers : []) {
      if (k === 'content-type' || k === 'accept') headers.set(k, v);
    }
    const res = await fetch(url.pathname + url.search, { method: m.method, headers, ...(m.body ? { body: m.body } : {}) });
    reply({ kind: 'head', status: res.status, statusText: res.statusText, headers: [...res.headers] });
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const bytes = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
        reply({ kind: 'chunk', bytes }, [bytes]);
      }
    }
    reply({ kind: 'end' });
  } catch (e) {
    reply({ kind: 'error', message: String(e?.message ?? e) });
  }
});

new MutationObserver((records) => {
  for (const r of records) {
    for (const n of r.addedNodes) {
      if (!(n instanceof Element)) continue;
      const frames = n.matches('iframe[data-mb-embed]') ? [n] : n.querySelectorAll('iframe[data-mb-embed]');
      for (const f of frames) void attachEmbed(/** @type {HTMLIFrameElement} */ (f));
    }
  }
}).observe(document.documentElement, { childList: true, subtree: true });

function makeCopyBtn() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'copy-btn msg-copy-btn';
  btn.title = 'Copy message';
  btn.setAttribute('aria-label', 'Copy message');
  return btn;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* denied */ }
  }
  // Fallback for plain-HTTP contexts where the clipboard API is unavailable.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  let copied = false;
  try { copied = document.execCommand('copy'); } catch { /* */ }
  ta.remove();
  return copied;
}

// What a copy button copies: a code block's code, or a message's prose. For an assistant turn that is its
// text parts only — thinking and tool blocks are chrome, not the answer.
function copySource(btn) {
  const pre = btn.closest('pre');
  if (pre) return pre.querySelector('code')?.innerText ?? pre.innerText;
  const msg = btn.parentElement;
  if (!msg) return '';
  const parts = msg.classList.contains('assistant') ? msg.querySelectorAll('.msg-text') : msg.querySelectorAll('.md-body');
  return [...parts].map(p => p.innerText.trim()).filter(Boolean).join('\n\n');
}

document.addEventListener('click', async (e) => {
  const btn = e.target instanceof Element ? e.target.closest('.copy-btn') : null;
  if (!btn) return;
  e.stopPropagation();
  const ok = await copyText(copySource(btn));
  btn.classList.add(ok ? 'copied' : 'copy-failed');
  setTimeout(() => btn.classList.remove('copied', 'copy-failed'), 1000);
});

// ── Transport ───────────────────────────────────────────────────────────────
//
// All server I/O goes through window.matbotTransport, set up before this script runs:
//   - http-transport.js  (Node-served: fetch + SSE to server.ts)
//   - browser.js         (in-process bundle: drives services.run directly)
// This file is byte-identical in both modes; only the transport behind T differs.
const T = window.matbotTransport;

// ── web_user_environment: run an LLM-supplied expression in a sandboxed Worker ──
// The tool (server.ts) pushes a `web-env-eval` event; we evaluate the expression in a throwaway Web
// Worker built from a blob URL — the only Worker construction that also works from a file:// bundle —
// and post the JSON-serialisable result back. It is meant for read-only introspection of the standard web
// platform (Date, Intl, navigator.*), nothing more.
//
// A Worker built from a blob URL has THIS page's origin, so it is not inert by default: its `fetch` is
// same-origin, cookies and all, and reaches every route the UI does — including the answer to a gate
// prompt — and in the in-browser build this origin's IndexedDB and OPFS are the machine's own storage. So
// before the expression runs, every way it has to send a request, start another realm (a fresh one would
// have them all back) or open this origin's storage is deleted, from the global and its prototypes alike.
const WEB_ENV_WORKER_SRC = `(() => {
  const gone = ['fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport',
                'importScripts', 'Worker', 'SharedWorker', 'BroadcastChannel', 'indexedDB', 'caches'];
  for (let o = self; o; o = Object.getPrototypeOf(o)) for (const n of gone) { try { delete o[n]; } catch (_) {} }
  for (let o = self.navigator; o; o = Object.getPrototypeOf(o)) for (const n of ['storage', 'locks', 'serviceWorker']) { try { delete o[n]; } catch (_) {} }
})();
self.onmessage = async (e) => {
  let out;
  try { out = { ok: true, value: await (0, eval)(e.data) }; }
  catch (err) { out = { ok: false, error: (err && err.message) ? String(err.message) : String(err) }; }
  try { self.postMessage(out); }
  catch (_) { self.postMessage({ ok: false, error: 'Result is not serialisable.' }); }
};`;

function runWebEnv(expression) {
  return new Promise((resolve) => {
    let worker, url, done = false;
    const finish = (out) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (worker) worker.terminate();
      if (url) URL.revokeObjectURL(url);
      resolve(out);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'Timed out after 5s.' }), 5000);
    try {
      url = URL.createObjectURL(new Blob([WEB_ENV_WORKER_SRC], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onmessage = (e) => finish(e.data);
      worker.onerror = (e) => finish({ ok: false, error: (e && e.message) ? e.message : 'Worker error.' });
      worker.postMessage(expression);
    } catch (err) {
      finish({ ok: false, error: (err && err.message) ? String(err.message) : String(err) });
    }
  });
}

// ── API ───────────────────────────────────────────────────────────────────────

async function apiListSessions() {
  try {
    const sessions = await callTool('session_action', { action: 'list' });
    sessionsBanner.style.display = 'none';
    // Ownership is a profiles concern the session tool knows nothing about — resolve the whole list's
    // shared-in owners in one call, exactly as loadFiles() does, so every render can gate on it.
    sessionOwners = {};
    if (profilesActive) {
      try {
        const r = await callTool('share', { action: 'owner', namespace: 'sessions', id: '*' });
        sessionOwners = 'owners' in r ? r.owners : {};
      } catch { sessionOwners = {}; }
    }
    return sessions;
  } catch (e) {
    if (String(e).includes('404')) sessionsBanner.style.display = 'flex';
    return [];
  }
}
// Every trigger for "re-draw the session list" funnels through here, and they coalesce.
//
// `session_action list` is the most expensive call this UI makes: the store has no projection, so
// listing re-reads and JSON-parses every session document in full — whole message histories — to build
// four summary fields per row. It must therefore run once per change, not once per *notice* of a change.
// Before this, deleting a session paid for two: the click handler listed immediately, and the change
// notification listed again ~150ms later, re-rendering a sidebar that had already settled.
//
// A trailing debounce collapses them: the click schedules a run, the notification it causes lands inside
// the window and joins it, and both get the same promise. Nothing depends on the notification arriving —
// the click's own call is what guarantees the refresh — so a disconnected SSE degrades to exactly the
// old behaviour rather than a stale list.
let sessionsRefresh = null;
function refreshSessions(delay = 150) {
  if (sessionsRefresh) return sessionsRefresh;
  sessionsRefresh = new Promise(resolve => {
    setTimeout(async () => {
      sessionsRefresh = null;
      const sessions = await apiListSessions();
      renderSessions(sessions);
      resolve(sessions);
    }, delay);
  });
  return sessionsRefresh;
}

const DWELL_MS = 5000;
let dwellId = null;
let dwellTimer = null;

function endDwell() {
  if (dwellTimer !== null) { clearTimeout(dwellTimer); dwellTimer = null; }
  dwellId = null;
}

// A session the UI opened BY ITSELF — the boot default — rather than one the reader chose. The list is
// sorted by `updatedAt`, so the session a background job has just written to is always the one the boot
// default opens, and marking it read on the way in destroyed the one dot worth having. It stays unread
// for a dwell period, visible on its own row, and only then counts as shown.
function armDwell(id) {
  endDwell();
  dwellId = id;
  dwellTimer = setTimeout(() => {
    const still = dwellId;        // the id at the START of the dwell
    endDwell();
    // The reader moved on: this one was never read, and keeps its dot until they come back to it.
    if (still !== null && still === currentSessionId) markShown(still);
  }, DWELL_MS);
}

// Reading the session on screen, in a page someone can see, is showing it to them — so it is marked read.
// A peer session read for a link, or a page in a background tab, is not.
const shownNow = id => id === currentSessionId && document.visibilityState === 'visible';
// A sessions plugin without read tracking refuses the unknown field, which must not stop the session opening.
async function apiGetSession(id)  {
  // A session inside its dwell is on screen but has not been read yet: the dot it carries is the point.
  if (shownNow(id) && id !== dwellId) {
    try { return await callTool('session_action', { action: 'get', sessionId: id, markRead: true }); } catch { /* read plainly */ }
  }
  try { return await callTool('session_action', { action: 'get', sessionId: id }); }
  catch { return null; }
}
function markShown(id) { if (shownNow(id)) void apiGetSession(id); }
document.addEventListener('visibilitychange', () => { if (currentSessionId) markShown(currentSessionId); });
async function apiSessionBusy(id) { return T.sessionBusy(id); }
// The busy flag of the session in view is the runner's, read from the server, and never inferred from what
// the page has seen: turns, detached turns, jobs and tools all change it. Whatever may have changed it (a
// status from the stream, the session opened or redrawn) asks again, and only the answer to the latest
// asking is applied. Each answer is the server's state at or after it was asked, so the last one asked after
// the last change is right, in whatever order the answers arrive.
let busyAsked = 0;
async function refreshBusy(sid) {
  const asked = ++busyAsked;
  const busy = await apiSessionBusy(sid);
  if (asked === busyAsked && sid === currentSessionId) setBusyState(busy);
}
async function apiListProviders() { try { return (await callTool('provider', { action: 'list' })).providers.filter(p => p.alias === undefined).map(p => p.name); } catch { return []; } }

async function refreshProviderSelect() {
  const current  = providerSel.value;
  const providers = await apiListProviders();
  providerSel.innerHTML = '';
  for (const p of providers) {
    const opt = document.createElement('option');
    opt.value = opt.textContent = p;
    providerSel.appendChild(opt);
  }
  providerSel.value = providers.includes(current) ? current : (providers[0] ?? '');
  localStorage.setItem(LS_PROVIDER, providerSel.value);
}

// ── Tool API ──────────────────────────────────────────────────────────────────

// Typed against the live `ToolContracts` (see matbot-ui.ts): params are checked against the tool's arms
// and the result narrows to the arm they match, so a panel reading a field the tool no longer returns
// is a compile error here rather than a silently blank row in the browser. Declared as a const bound to
// the transport's own signature rather than re-declared with `@template`: re-instantiating those
// generics per call site asks TS to build the union of every tool's params at once, which it refuses
// (TS2590, "union type too complex"). Borrowing the type instantiates nothing.
/** @type {MatbotTransport['callTool']} */
const callTool = T.callTool.bind(T);

// Join an in-progress server run for sessionId. renderedCount is the number of
// non-system messages already in the DOM so incremental appends start from there.
// If the bottom of messages is not visible in the viewport, transform the
// send button into a ▼ down-arrow that scrolls to bottom on click.
function maybeShowScrollDown() {
  if (sending) return;
  updateScrollDownButton();
}

async function renameSession(id, current) {
  const title = window.prompt('Rename session:', current ?? '');
  if (!title || !title.trim()) return;
  try {
    await callTool('session_action', { action: 'rename', sessionId: id, title: title.trim() });
    if (id === currentSessionId && chatHeaderEl) chatTitleEl.textContent = title.trim();
    refreshSessions();
  } catch (e) { alert('Rename failed: ' + e.message); }
}

// The × on a session. On one you own it hides (archives) it — a write. On one shared IN it must not be a
// write at all: the doc belongs to another partition and is read-only here, so removing it from your view
// is un-sharing it from this profile. (The file list gets there by a different route — its × is a real
// delete, which the profiles backend turns into the same unshare.)
async function hideSession(id) {
  const owner = sessionOwners[id];
  try {
    if (owner != null) await callTool('share', { action: 'unshare', namespace: 'sessions', id, target: currentProfileName() });
    else               await callTool('session_action', { action: 'hide', sessionId: id });
    // Drop the row now rather than after the coalesced list returns: the write has already succeeded,
    // so this is showing the truth early, not guessing. Without it the debounce window would read as lag.
    sessionListEl.querySelector('[data-sid="' + CSS.escape(id) + '"]')?.remove();
    const sessions = await refreshSessions();
    if (id === currentSessionId) {
      currentSessionId = sessions[0]?.id ?? null;
      if (currentSessionId) { await openSession(currentSessionId); return; }
      updateHeaderBtns();
      showEmpty();
      setBusyState(false);
      if (chatHeaderEl) chatTitleEl.textContent = '';
    }
    renderSessions(sessions);
  } catch (e) { alert((owner != null ? 'Unshare failed: ' : 'Hide failed: ') + e.message); }
}

async function apiNewSession() {
  return T.createSession();
}

// ── Workspace files ───────────────────────────────────────────────────────────

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/** @param {ToolResult<'workspace_action', { action: 'list' }>} files */
function renderFiles(files) {
  const el = document.getElementById('file-list');
  if (!el) return;
  el.innerHTML = '';
  if (!files || !files.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:var(--gray-400);font-size:12px;padding:4px 10px;';
    empty.textContent = '(empty)';
    el.appendChild(empty);
    return;
  }
  for (const f of files) {
    // `owner` is '' for the shared base/global partition, a profile id otherwise; absent ⇒ owned here.
    const owner = fileOwners[f.name];
    const sharedBy = owner ? 'shared by "' + owner + '"' : 'shared globally';
    const div = document.createElement('div');
    div.className = 'file-item' + (updatedFiles.has(f.name) ? ' updated' : '') + (owner != null ? ' shared-in' : '');
    div.dataset.name = f.name;
    div.title = f.name + (f.size !== undefined ? ' (' + formatSize(f.size) + ')' : '')
      + (owner != null ? ' — ' + sharedBy + ', read-only here' : '');
    div.onclick = () => {
      updatedFiles.delete(f.name);
      div.classList.remove('updated');
      T.openFile('workspace', f.name);
    };
    const nameEl = document.createElement('span');
    nameEl.className = 'file-name';
    nameEl.textContent = f.name;
    div.appendChild(nameEl);
    if (f.size !== undefined) {
      const sizeEl = document.createElement('span');
      sizeEl.className = 'file-size';
      sizeEl.textContent = formatSize(f.size);
      div.appendChild(sizeEl);
    }
    // A file shared IN from another profile is read-only here — the backend rejects a write to it. Clicking
    // it opens the raw bytes in a new tab, which can carry no banner of its own, so this row is the only
    // place the state can be read: it gets its own always-visible line (outside the hover-only actions)
    // naming the owner, plus a lock and an accent stripe. The share button is withheld too — you can't
    // re-share what you don't own.
    // Shared-in rows get a real second line holding the badge and the (hover-only) actions, so the
    // actions stay right-aligned beside the owner text instead of wrapping onto a third line.
    const line2 = owner != null ? document.createElement('div') : null;
    if (line2) {
      line2.className = 'file-line2';
      div.appendChild(line2);
    }
    if (owner != null) {
      const badge = document.createElement('span');
      badge.className = 'file-ro-badge';
      badge.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
      const label = document.createElement('span');
      label.textContent = sharedBy + ' · read-only';
      badge.appendChild(label);
      line2.appendChild(badge);
    }
    const actions = document.createElement('div');
    actions.className = 'file-actions';
    if (profilesActive && owner == null) {
      const shareFileBtn = document.createElement('button');
      shareFileBtn.className = 'file-action-btn file-share-btn';
      shareFileBtn.title = 'Share with another profile';
      shareFileBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/></svg>';
      shareFileBtn.onclick = (e) => { e.stopPropagation(); openFileShareMenu(shareFileBtn, f.name); };
      actions.appendChild(shareFileBtn);
    }
    const delBtn = document.createElement('button');
    delBtn.className = 'file-action-btn';
    delBtn.textContent = '\u00d7';
    delBtn.title = owner != null ? 'Remove from my view (unshare)' : 'Delete';
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await callTool('workspace_action', { action: 'delete', name: f.name });
        loadFiles();
      } catch (err) {
        alert('Delete failed: ' + err.message);
      }
    };
    actions.appendChild(delBtn);
    (line2 ?? div).appendChild(actions);
    el.appendChild(div);
  }
}

async function loadFiles() {
  try {
    const files = await callTool('workspace_action', { action: 'list' });
    // The workspace tool is profile-agnostic — it lists whatever the routed file store returns (shared-in
    // files included, via symlinks) with no ownership. Ownership is a profiles concern, so ask the `share`
    // tool once for the whole `files` namespace's shared-in owners and gate the per-file UI on it.
    fileOwners = {};
    if (profilesActive) {
      try {
        const r = await callTool('share', { action: 'owner', namespace: 'files', id: '*' });
        fileOwners = 'owners' in r ? r.owners : {};
      } catch { fileOwners = {}; }
    }
    renderFiles(files);
  } catch (e) {
    const msg = String(e);
    if (msg.includes('not found') || msg.includes('404')) {
      const el = document.getElementById('file-list');
      if (el) {
        el.innerHTML = '';
        const prompt = document.createElement('div');
        prompt.className = 'plugin-prompt-banner';
        prompt.style.display = 'block';
        prompt.innerHTML = `Workspace plugin not loaded - workspace file management is unavailable.<button style="display:block;margin:6px 10px;padding:4px 12px;font-size:0.86em;color:#fff;background:#d97706;border:none;border-radius:5px;cursor:pointer;font-family:inherit;font-weight:500;">Enable workspace</button>`;
        const btn = prompt.querySelector('button');
        btn.onmouseover = () => { btn.style.background = '#b45309'; };
        btn.onmouseout  = () => { btn.style.background = '#d97706'; };
        btn.onclick = () => {
          submit('Add the plugin named exactly @matatbread/matbot-tool-workspace to enable file management. First run the plugin discover_local action to check whether it is already available locally and add it from there; only if it is not found locally, install it from npm or github by that exact package name. Do not guess or try other name variations.');
        };
        el.appendChild(prompt);
      }
    } else {
      renderFiles([]);
    }
  }
}

// Per-file share picker — mirrors the session share menu (setupShare) but for the `files` namespace, keyed
// by the file's path (its id). Reuses the shared `#share-menu` element (only one menu is open at a time)
// and its outside-click close, registered once in setupShare; the anchoring button's own click stops
// propagation so opening doesn't immediately re-close. Targets are profiles that isolate `files`.
async function openFileShareMenu(anchor, name) {
  const menu = document.getElementById('share-menu');
  if (!menu) return;
  menu.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'sm-title'; loading.textContent = 'Loading profiles…';
  menu.appendChild(loading);
  const r = anchor.getBoundingClientRect();
  menu.style.left  = 'auto';
  menu.style.right = (window.innerWidth - r.right) + 'px';
  menu.style.top   = (r.bottom + 6) + 'px';
  menu.hidden = false;

  let profiles;
  try { profiles = (await callTool('profile_action', { action: 'list' })).profiles; }
  catch { menu.hidden = true; return; }
  const active = currentProfileName();
  const others = profiles.filter(p => p.name !== active);

  menu.innerHTML = '';
  const title = document.createElement('div');
  title.className = 'sm-title';
  title.textContent = others.length ? 'Share this file with:' : 'No other profiles to share into.';
  menu.appendChild(title);

  // Show every profile (the full list), but a file can only be shared into one that isolates `files` — a
  // profile that doesn't read the shared base area, so there is nothing to share into. Those stay visible
  // but disabled with the reason, rather than being dropped from the list.
  for (const p of others) {
    const canShare = (p.isolated || []).includes('files');
    const item   = document.createElement('div');
    item.className = 'pm-item' + (canShare ? '' : ' pm-disabled');
    const nm     = document.createElement('span'); nm.className = 'pm-name';   nm.textContent = p.name;
    const status = document.createElement('span'); status.className = 'sm-status';
    item.appendChild(nm); item.appendChild(status);
    if (canShare) {
      item.addEventListener('click', async (e) => {
        e.stopPropagation();
        status.textContent = '…'; item.title = '';
        try {
          await callTool('share', { namespace: 'files', id: name, target: p.name });
          status.textContent = '✓';
        } catch (err) {
          status.textContent = '✗'; item.title = String(err && err.message || err);
        }
      });
    } else {
      status.textContent = '—';
      item.title = 'This profile does not isolate "files" — it reads the shared base files, so there is nothing to share into.';
    }
    menu.appendChild(item);
  }
}

function makePluginLabel(name) {
  const container = document.createElement('span');
  container.className = 'plugin-name-label';
  // Split at the last non-alpha char so the trailing word is always visible.
  const idx = name.search(/[^a-zA-Z][a-zA-Z]+$/);
  const prefix = document.createElement('span');
  prefix.className = 'plugin-name-prefix';
  const suffix = document.createElement('span');
  suffix.className = 'plugin-name-suffix';
  if (idx >= 0) {
    prefix.textContent = name.slice(0, idx + 1); // includes the separator
    suffix.textContent = name.slice(idx + 1);
    container.appendChild(prefix);
    container.appendChild(suffix);
  } else {
    prefix.textContent = name;
    container.appendChild(prefix);
  }
  return container;
}

async function loadPlugins() {
  let listResult;
  try {
    listResult = await callTool('plugin', { action: 'list' });
  } catch {
    return;
  }
  let localResult = [];
  try {
    localResult = await callTool('plugin', { action: 'discover_local' });
  } catch { /* discover_local optional */ }
  // Per-tool trigger counts drive the trigger icon on each tool row (blue = has triggers, grey = none).
  // One `list` call, grouped by invoke.tool. If the triggers plugin isn't loaded the call throws and we
  // pass null, so renderPlugins omits the icon entirely rather than showing an inert one.
  let triggerCounts = null;
  try {
    const tr = await callTool('trigger_action', { action: 'list' });
    triggerCounts = new Map();
    for (const t of (Array.isArray(tr?.triggers) ? tr.triggers : [])) {
      const tool = t?.invoke?.tool;
      if (typeof tool === 'string') triggerCounts.set(tool, (triggerCounts.get(tool) ?? 0) + 1);
    }
  } catch { /* triggers plugin not loaded — no icons */ }
  renderPlugins(listResult.loaded ?? [], Array.isArray(localResult) ? localResult : [], listResult.failed ?? [], triggerCounts);
}

// A plugin can run here only if its declared matbotRuntime includes the host runtime. The transport
// reports it ('node' when served over HTTP, 'browser' for the in-process bundle); default 'node'.
// An absent/empty declaration means "unknown" — allow it (the backend's load/rollback gate is the
// real arbiter; we only suppress installs that are guaranteed to fail).
const HOST_RUNTIME = T.hostRuntime || 'node';
function runsHere(p) {
  const rt = p && p.matbotRuntime;
  if (!Array.isArray(rt) || rt.length === 0) return true;
  return rt.includes(HOST_RUNTIME);
}

function renderPlugins(loaded, local, failed, triggerCounts) {
  const el = document.getElementById('plugin-list');
  if (!el) return;
  el.innerHTML = '';

  const loadedNames = new Set(loaded.map(p => p.name));

  // Configured plugins the loader skipped (bad source, wrong runtime, setup() threw). Graceful failure
  // keeps them out of `loaded`, but not silent: show them with a failed badge and the reason, plus a
  // retry (reload) and a remove action. A fixed + reloaded plugin clears itself off the backend list.
  for (const f of failed || []) {
    const det = document.createElement('details');
    det.className = 'plugin-entry plugin-entry-failed';
    const sum = document.createElement('summary');
    sum.title = f.error || 'Failed to load';
    const main = document.createElement('div');
    main.className = 'plugin-summary-main';
    main.appendChild(makePluginLabel(f.name || f.specifier));
    const badges = document.createElement('div');
    badges.className = 'plugin-badges';
    const badge = document.createElement('span');
    badge.className = 'plugin-badge';
    badge.dataset.type = 'failed';
    badge.textContent = 'failed';
    badges.appendChild(badge);
    main.appendChild(badges);
    sum.appendChild(main);
    const actions = document.createElement('div');
    actions.className = 'plugin-actions';
    const retryBtn = document.createElement('button');
    retryBtn.className = 'plugin-action-btn';
    retryBtn.textContent = '↻';
    retryBtn.title = 'Retry load';
    retryBtn.onclick = (e) => {
      e.stopPropagation();
      closeSidebar();
      submit(`Reload the plugin '${f.specifier}'`);
    };
    const removeBtn = document.createElement('button');
    removeBtn.className = 'plugin-action-btn remove';
    removeBtn.textContent = '×';
    removeBtn.title = 'Remove from configuration';
    removeBtn.onclick = (e) => {
      e.stopPropagation();
      closeSidebar();
      submit(`Remove the plugin '${f.specifier}'`);
    };
    actions.appendChild(retryBtn);
    actions.appendChild(removeBtn);
    sum.appendChild(actions);
    det.appendChild(sum);
    const body = document.createElement('div');
    body.className = 'plugin-tool-list';
    const reason = document.createElement('div');
    reason.className = 'plugin-fail-reason';
    reason.textContent = f.error || 'Failed to load.';
    body.appendChild(reason);
    if (f.name && f.specifier && f.name !== f.specifier) {
      const spec = document.createElement('div');
      spec.className = 'plugin-fail-reason';
      spec.textContent = f.specifier;
      body.appendChild(spec);
    }
    det.appendChild(body);
    el.appendChild(det);
  }

  for (const p of loaded) {
    const det = document.createElement('details');
    det.className = 'plugin-entry';
    const sum = document.createElement('summary');
    if (p.description) sum.title = p.description;
    const main = document.createElement('div');
    main.className = 'plugin-summary-main';
    main.appendChild(makePluginLabel(p.name));
    const types = p.types ?? [];
    const displaced = p.displaced ?? [];
    if (types.length || displaced.length) {
      const badges = document.createElement('div');
      badges.className = 'plugin-badges';
      for (const ty of types) {
        const isService = ty.startsWith('service:');
        const badge = document.createElement('span');
        badge.className = 'plugin-badge';
        badge.dataset.type = isService ? 'service' : ty;
        badge.textContent = isService ? ty.slice('service:'.length) : ty;
        if (isService) badge.title = ty;
        badges.appendChild(badge);
      }
      // Registered, but another plugin's registration is the one in force (a displaced storage backend).
      for (const key of displaced) {
        const badge = document.createElement('span');
        badge.className = 'plugin-badge displaced';
        badge.textContent = key;
        badge.title = `${key}: registered by this plugin, but another now provides it`;
        badges.appendChild(badge);
      }
      main.appendChild(badges);
    }
    sum.appendChild(main);
    if (p.specifier) {
      const actions = document.createElement('div');
      actions.className = 'plugin-actions';
      const removeBtn = document.createElement('button');
      removeBtn.className = 'plugin-action-btn remove';
      removeBtn.textContent = '×';
      removeBtn.title = 'Remove plugin';
      removeBtn.onclick = (e) => {
        e.stopPropagation();
        closeSidebar();
        // The canonical name is the unambiguous handle for a LOADED plugin — the tool maps it back to
        // whatever matbot.yaml says, so this works whether the entry is a name, a path or a URL. (A
        // FAILED plugin is not registered, so those rows keep addressing the config entry itself.)
        // Direct submit so it queues during a turn instead of being blocked by the input.
        submit(`Remove the plugin '${p.name || p.specifier}'`);
      };
      actions.appendChild(removeBtn);
      sum.appendChild(actions);
    }
    det.appendChild(sum);
    const tools = p.tools ?? [];
    if (tools.length) {
      const toolList = document.createElement('div');
      toolList.className = 'plugin-tool-list';
      for (const t of tools) {
        const name = typeof t === 'string' ? t : t.name;
        const desc = typeof t === 'object' && t !== null ? t.description : undefined;
        const row = document.createElement('div');
        row.className = 'plugin-tool-row';
        const label = document.createElement('span');
        label.className = 'plugin-tool-name';
        label.textContent = name;
        if (desc) label.title = desc;
        row.appendChild(label);
        // The trigger icon is only meaningful when the triggers plugin is loaded (else there's nothing
        // to manage). triggerCounts is null in that case; grey vs. blue is driven by the per-tool count.
        if (triggerCounts) row.appendChild(makeTriggerIcon(name, triggerCounts.get(name) ?? 0));
        toolList.appendChild(row);
      }
      det.appendChild(toolList);
    }
    el.appendChild(det);
  }

  for (const p of local) {
    if (loadedNames.has(p.name)) continue;
    const row = document.createElement('div');
    row.className = 'plugin-entry-inactive';
    // This is the node-hosted web frontend, so a plugin whose declared matbotRuntime excludes 'node'
    // can never activate here. Show it struck-through with no add button rather than offering an
    // install that would only fail (and roll back) on the runtime gate.
    const compatible = runsHere(p);
    if (!compatible) row.classList.add('plugin-incompatible');
    const runtimeNote = !compatible ? `requires runtime: ${(p.matbotRuntime ?? []).join(', ')} — cannot run on this host` : '';
    if (p.description || runtimeNote) row.title = [p.description, runtimeNote].filter(Boolean).join(' — ');
    row.appendChild(makePluginLabel(p.name));
    if (compatible) {
      const actions = document.createElement('div');
      actions.className = 'plugin-actions';
      const addBtn = document.createElement('button');
      addBtn.className = 'plugin-action-btn add';
      addBtn.textContent = '+';
      addBtn.title = 'Add plugin';
      addBtn.onclick = (e) => {
        e.stopPropagation();
        closeSidebar();
        // Name a LOCAL discovery by its package name, not the path it was found at: the name resolves
        // here and in an installed deployment, and it is what the tool records either way. A cached
        // remote keeps its URL — that URL *is* how it resolves.
        const spec = p.source?.type === 'local' && p.name ? p.name : p.specifier;
        // Direct submit so it queues during a turn instead of being blocked by the input.
        submit(`Add the plugin '${spec}'`);
      };
      actions.appendChild(addBtn);
      row.appendChild(actions);
    }
    el.appendChild(row);
  }

  if (!loaded.length && !local.length && !(failed || []).length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:var(--gray-400);font-size:12px;padding:4px 10px;';
    empty.textContent = '(none)';
    el.appendChild(empty);
  }
}

// ── Skills ──────────────────────────────────────────────────────────────────

async function loadSkills() {
  let result;
  try {
    result = await callTool('skill_action', { action: 'list' });
  } catch {
    // skills plugin not loaded — leave the section empty.
    renderSkills([]);
    return;
  }
  renderSkills(Array.isArray(result.skills) ? result.skills : []);
}

/** @param {ToolResult<'skill_action', { action: 'list' }>['skills']} skills */
function renderSkills(skills) {
  const el = document.getElementById('skill-list');
  if (!el) return;
  el.innerHTML = '';

  // Visible skills first, then candidates (proposed by dream-time, awaiting adoption), then hidden ones
  // (withheld from the model); alphabetical within each band.
  const band = (s) => (s.hidden ? 2 : s.candidate ? 1 : 0);
  skills = [...skills].sort((a, b) => {
    if (band(a) !== band(b)) return band(a) - band(b);
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  for (const s of skills) {
    const row = document.createElement('div');
    row.className = 'skill-entry' + (s.hidden ? ' skill-entry-hidden' : '') + (s.candidate ? ' skill-entry-candidate' : '');
    if (s.candidate) row.title = 'Candidate skill, proposed by dream-time: withheld from the model until adopted';
    row.onclick = () => openSkillEditor(s.name);

    // Skill names are short phrases, not long unbreakable identifiers — place them
    // plainly rather than reusing the plugin-name prefix/suffix split.
    const label = document.createElement('span');
    label.className = 'skill-name-label';
    label.textContent = s.name;
    row.appendChild(label);

    const actions = document.createElement('div');
    actions.className = 'plugin-actions';

    if (s.candidate) {
      const adoptBtn = document.createElement('button');
      adoptBtn.className = 'plugin-action-btn';
      adoptBtn.textContent = '✓';
      adoptBtn.title = 'Adopt this candidate (make it an ordinary skill the model can use)';
      adoptBtn.onclick = async (e) => {
        e.stopPropagation();
        try {
          await callTool('skill_action', { action: 'adopt', name: s.name });
        } catch (err) {
          alert('Failed to adopt skill: ' + (err?.message ?? err));
          return;
        }
        loadSkills();
      };
      actions.appendChild(adoptBtn);
    }

    const hideBtn = document.createElement('button');
    hideBtn.className = 'plugin-action-btn';
    hideBtn.textContent = s.hidden ? '⊙' : '⊘';
    hideBtn.title = s.hidden ? 'Unhide skill (restore to the model)' : 'Hide skill (withhold from the model)';
    hideBtn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await callTool('skill_action', { action: s.hidden ? 'unhide' : 'hide', name: s.name });
      } catch (err) {
        alert('Failed to update skill: ' + (err?.message ?? err));
        return;
      }
      loadSkills();
    };
    actions.appendChild(hideBtn);

    const editBtn = document.createElement('button');
    editBtn.className = 'plugin-action-btn edit';
    editBtn.textContent = '✎';
    editBtn.title = 'Edit skill';
    editBtn.onclick = (e) => { e.stopPropagation(); openSkillEditor(s.name); };
    actions.appendChild(editBtn);

    const removeBtn = document.createElement('button');
    removeBtn.className = 'plugin-action-btn remove';
    removeBtn.textContent = '×';
    removeBtn.title = 'Delete skill';
    removeBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(s.candidate
        ? `Reject candidate "${s.name}"? It is deleted, and its facts go back to dream-time's backlog.`
        : `Delete skill "${s.name}"?`)) return;
      try {
        await callTool('skill_action', { action: 'delete', name: s.name });
      } catch (err) {
        alert('Failed to delete skill: ' + (err?.message ?? err));
        return;
      }
      loadSkills();
    };
    actions.appendChild(removeBtn);

    row.appendChild(actions);
    el.appendChild(row);
  }

  if (!skills.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:var(--gray-400);font-size:12px;padding:4px 10px;';
    empty.textContent = '(none)';
    el.appendChild(empty);
  }
}

const skillEditorOverlay = document.getElementById('skill-editor-overlay');
const skillEditorText    = document.getElementById('skill-editor-text');
const skillEditorTitle   = document.getElementById('skill-editor-title');
const skillEditorError   = document.getElementById('skill-editor-error');
const skillEditorSave    = document.getElementById('skill-editor-save');
const skillEditorRoot    = document.getElementById('skill-editor');
const skillTriggerList    = document.getElementById('skill-trigger-list');
const skillTriggerSuspend = document.getElementById('skill-trigger-suspend');
const skillTriggerCooldown = document.getElementById('skill-trigger-cooldown');
const TRIGGER_KINDS = ['ephemeral', 'contextual', 'retract', 'followup'];
let editingSkillName = null;
let skillEditor = null;   // TinyMDE.Editor, created lazily on first open
// A skill is fired by one or more Triggers whose invoke is skill_action(use, {name}); their
// `conditions` are what the Triggers tab edits. Multiple such triggers are equivalent to a single
// one holding the union of their conditions (conditions OR within a trigger, triggers OR with each
// other), so the editor flattens them: `editingTriggerId` is the primary trigger we update (null
// when the skill has no trigger yet — created on save if conditions are added) and
// `editingTriggerExtraIds` are any redundant duplicates, removed on save to consolidate.
let editingTriggerId = null;
let editingTriggerExtraIds = [];

function setSkillTab(tab) {
  for (const btn of document.querySelectorAll('.skill-tab')) btn.classList.toggle('active', btn.dataset.tab === tab);
  document.getElementById('skill-editor-pane-content').classList.toggle('active', tab === 'content');
  document.getElementById('skill-editor-pane-triggers').classList.toggle('active', tab === 'triggers');
  document.getElementById('skill-editor-pane-metadata').classList.toggle('active', tab === 'metadata');
  skillEditorRoot.classList.toggle('tab-triggers', tab === 'triggers');
  skillEditorRoot.classList.toggle('tab-metadata', tab === 'metadata');
}

// Render the skill's metadata pane: the "system skill" toggle (always), then the read-only derived
// LLM analysis. `knowledge` is null until the background analysis has run and cached it (see
// SkillManager) — show a note rather than empty sections. `catalogue` is the current advertise flag.
function renderSkillMetadata(catalogue, knowledge) {
  const el = document.getElementById('skill-metadata');
  el.innerHTML = '';

  // System-skill toggle — advertise this skill in the system prompt (using its summary). Independent
  // of whether analysis has run; the editor persists it (with content + triggers) on Save.
  const sysRow = document.createElement('label');
  sysRow.className = 'meta-system';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = 'skill-system-checkbox';
  cb.checked = catalogue === true;
  const sysLbl = document.createElement('span');
  sysLbl.textContent = 'This is a system skill';
  sysRow.append(cb, sysLbl);
  el.appendChild(sysRow);
  const sysHint = document.createElement('div');
  sysHint.className = 'meta-note';
  sysHint.textContent = 'When set, the skill is advertised in the system prompt using the generated summary below.';
  el.appendChild(sysHint);

  if (!knowledge) {
    const note = document.createElement('div');
    note.className = 'meta-note';
    note.textContent = 'No analysis yet. Metadata (summary, entities, tags, classification) is generated in the background after a skill is saved.';
    el.appendChild(note);
    return;
  }

  const section = (label, build) => {
    const wrap = document.createElement('div');
    wrap.className = 'meta-section';
    const lbl = document.createElement('div');
    lbl.className = 'meta-label';
    lbl.textContent = label;
    wrap.appendChild(lbl);
    wrap.appendChild(build());
    el.appendChild(wrap);
  };

  const chips = (items, cls) => {
    if (!Array.isArray(items) || items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'meta-empty';
      empty.textContent = '(none)';
      return empty;
    }
    const row = document.createElement('div');
    row.className = 'meta-chips';
    for (const item of items) {
      const chip = document.createElement('span');
      chip.className = 'meta-chip ' + cls;
      chip.textContent = item;
      row.appendChild(chip);
    }
    return row;
  };

  section('Summary', () => {
    const p = document.createElement('div');
    if (knowledge.summary) {
      p.className = 'meta-summary';
      p.textContent = knowledge.summary;
    } else {
      p.className = 'meta-empty';
      p.textContent = '(none)';
    }
    return p;
  });
  section('Entities', () => chips(knowledge.entities, 'entity'));
  section('Tags', () => chips(knowledge.tags, 'tag'));

  // Procedural/informational split: two independent 0–1 confidences derived by the analysis pass.
  // The skill compiler gates on these (only a primarily-procedural skill compiles to a tool).
  section('Classification', () => {
    const c = knowledge.classification;
    if (!c || (typeof c.procedural !== 'number' && typeof c.informational !== 'number')) {
      const empty = document.createElement('div');
      empty.className = 'meta-empty';
      empty.textContent = '(none)';
      return empty;
    }
    const bar = (name, value, cls) => {
      const v = typeof value === 'number' ? Math.max(0, Math.min(1, value)) : 0;
      const row = document.createElement('div');
      row.className = 'meta-class-row';
      const label = document.createElement('span');
      label.className = 'meta-class-name';
      label.textContent = name;
      const track = document.createElement('div');
      track.className = 'meta-class-track';
      const fill = document.createElement('div');
      fill.className = 'meta-class-fill ' + cls;
      fill.style.width = (v * 100) + '%';
      track.appendChild(fill);
      const val = document.createElement('span');
      val.className = 'meta-class-val';
      val.textContent = v.toFixed(2);
      row.append(label, track, val);
      return row;
    };
    const wrap = document.createElement('div');
    wrap.append(
      bar('Procedural', c.procedural, 'procedural'),
      bar('Informational', c.informational, 'informational'),
    );
    return wrap;
  });
}

// A trigger's conditions say WHEN it is relevant; its cool-down says how often it may ACT on that —
// a rule can be correctly matched turn after turn while firing every time is a spin rather than a
// service (a critique trigger matches the very response it caused). Two integers, both optional:
// blank is unlimited, which stays the default. Shared by the skill editor and the tool-trigger cards.
function makeCooldownFields(cooldown) {
  const wrap = document.createElement('div');
  wrap.className = 'trigger-cooldown';

  const lbl = document.createElement('div');
  lbl.className = 'tt-field-label';
  lbl.textContent = 'Cool-down — how often it may fire, whatever its conditions judge (blank = no limit)';
  wrap.appendChild(lbl);

  const fields = document.createElement('div');
  fields.className = 'cooldown-fields';
  const field = (cls, text, title, min, value) => {
    const l = document.createElement('label');
    l.title = title;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.step = '1';
    input.className = cls;
    input.placeholder = '∞';
    input.value = Number.isInteger(value) ? String(value) : '';
    const span = document.createElement('span');
    span.textContent = text;
    l.append(input, span);
    fields.appendChild(l);
  };
  // A turn is one genuine user message and everything that follows it — a retract redo or a follow-up
  // robo turn belongs to the turn that caused it, so neither hands the trigger a fresh budget.
  // The two minimums differ because the quantities have opposite polarity: `maxPerTurn` counts
  // PERMITTED fires, so 0 would mean "never fires" — which is the Suspend toggle's job, reached
  // silently through a number box — while `quietTurns` counts BLOCKED turns, where 0 is a plain "no
  // delay" and agrees with blank.
  field('cd-max', 'max fires per turn', 'Most times this trigger may fire within one turn, counting both the user and agent surfaces. Blank for no limit; to stop it firing entirely, suspend it instead.', 1, cooldown?.maxPerTurn);
  field('cd-quiet', 'quiet turns after firing', 'Later turns the trigger is held off for after it fires. 1 = never on consecutive turns; 0 or blank = no delay.', 0, cooldown?.quietTurns);
  wrap.appendChild(fields);
  return wrap;
}

// Read a cool-down back out of `scope`, or null when both fields are blank — null is what
// trigger_action's update takes to clear every limit, so emptying the boxes really does mean
// unlimited rather than "leave whatever was stored". A value that isn't a whole number at or above
// the field's minimum THROWS to the modal's error line: silently treating it as blank would save the
// opposite of what was typed (unlimited), and both save paths already surface a throw.
function readCooldown(scope) {
  const num = (cls, min, label) => {
    const raw = scope.querySelector(cls)?.value.trim() ?? '';
    if (raw === '') return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      throw new Error(`"${label}" must be a whole number of ${min} or more, or blank for no limit.`);
    }
    return n;
  };
  const maxPerTurn = num('.cd-max', 1, 'max fires per turn');
  const quietTurns = num('.cd-quiet', 0, 'quiet turns after firing');
  if (maxPerTurn === undefined && quietTurns === undefined) return null;
  return {
    ...(maxPerTurn !== undefined ? { maxPerTurn } : {}),
    ...(quietTurns !== undefined ? { quietTurns } : {}),
  };
}

// One condition row: a phase <select> + the rubric <textarea>, both disabled (read-only) until ✎ is
// clicked; × removes the row. New rows (no `c`) start editable. Nothing is persisted until Save,
// which replaces the skill's trigger conditions wholesale (conditions have no stable id).
function makeTriggerRow(c) {
  const editable = !c;
  const row = document.createElement('div');
  row.className = 'trigger-row';

  const sel = document.createElement('select');
  sel.className = 'trigger-kind';
  for (const k of TRIGGER_KINDS) {
    const o = document.createElement('option');
    o.value = k;
    o.textContent = { 'ephemeral': 'User Ephemeral', 'contextual': 'User Contextual', 'retract': 'Agent Retract', 'followup': 'Agent Follow-up' }[k];
    sel.appendChild(o);
  }
  // ephemeral/contextual = fire on the user message (route knowledge in for this turn / fold it in
  // durably); retract/followup = fire on the assistant response (discard+redo / keep+steer). Most
  // skill triggers route on user input.
  sel.value = c?.kind ?? 'ephemeral';
  sel.disabled = !editable;

  const txt = document.createElement('textarea');
  txt.className = 'trigger-text';
  txt.rows = 2;
  txt.value = c?.rule ?? '';
  txt.disabled = !editable;
  txt.placeholder = '"MATCH if the message is …; DO NOT MATCH if …" — judged against the latest turn';

  const editBtn = document.createElement('button');
  editBtn.className = 'trigger-edit';
  editBtn.title = 'Edit';
  editBtn.textContent = '✎';
  editBtn.classList.toggle('editing', editable);
  editBtn.onclick = () => {
    const enable = txt.disabled;
    txt.disabled = sel.disabled = !enable;
    editBtn.classList.toggle('editing', enable);
    if (enable) txt.focus();
  };

  const delBtn = document.createElement('button');
  delBtn.className = 'trigger-del';
  delBtn.title = 'Remove';
  delBtn.textContent = '×';
  delBtn.onclick = () => row.remove();

  row.append(sel, txt, editBtn, delBtn);
  return row;
}

function renderTriggers(conditions) {
  skillTriggerList.innerHTML = '';
  for (const c of conditions) skillTriggerList.appendChild(makeTriggerRow(c));
}

// The cool-down belongs to the primary trigger (save consolidates a skill's triggers to one), so the
// editor shows a single control rather than one per flattened condition row.
function renderSkillCooldown(cooldown) {
  if (!skillTriggerCooldown) return;
  skillTriggerCooldown.innerHTML = '';
  skillTriggerCooldown.appendChild(makeCooldownFields(cooldown));
}

// Reflect the suspend toggle: check the box and light up the amber "on" styling. A suspended trigger
// keeps its conditions but is excluded from evaluation (the `disable` action), so it stops firing
// without being deleted — the fix for a trigger that matches too eagerly.
function setTriggerSuspend(suspended) {
  if (!skillTriggerSuspend) return;
  skillTriggerSuspend.checked = suspended;
  skillTriggerSuspend.closest('.trigger-suspend')?.classList.toggle('on', suspended);
}

// Collect the live rows into a `conditions` array and reconcile the skill's load-trigger(s): update
// the primary trigger (or create it if absent) when there are conditions, remove it when the last
// one is cleared, and always drop any redundant duplicates so the skill is left with a single
// trigger. Conditions have no stable id, so this is a wholesale replace, not a per-row diff.
async function saveTriggers(name) {
  const conditions = [];
  for (const row of skillTriggerList.querySelectorAll('.trigger-row')) {
    const kind = row.querySelector('.trigger-kind').value;
    const rule = row.querySelector('.trigger-text').value.trim();
    if (!rule) continue; // an empty row is a no-op, not a delete
    conditions.push({ kind, rule });
  }

  // Consolidate: the editor flattened every matching trigger's conditions into the rows above, so
  // the extras are now redundant — remove them regardless of what happens to the primary.
  for (const id of editingTriggerExtraIds) await callTool('trigger_action', { action: 'remove', id });
  editingTriggerExtraIds = [];

  // null clears every limit — the update action's documented way back to unlimited, since an omitted
  // `cooldown` means "leave the stored one alone".
  const cooldown = skillTriggerCooldown ? readCooldown(skillTriggerCooldown) : null;

  if (editingTriggerId) {
    if (conditions.length) {
      await callTool('trigger_action', { action: 'update', id: editingTriggerId, conditions, cooldown });
    } else {
      await callTool('trigger_action', { action: 'remove', id: editingTriggerId });
      editingTriggerId = null;
    }
  } else if (conditions.length) {
    const res = await callTool('trigger_action', {
      action: 'add', conditions, tool: 'skill_action', params: { action: 'use', name },
      ...(cooldown ? { cooldown } : {}),
    });
    editingTriggerId = res?.id ?? null;
  }

  // Apply the suspend toggle to the reconciled primary trigger. `disable`/`enable` only flip whether
  // the trigger is evaluated — the conditions saved above are untouched — so this is orthogonal to
  // the condition edit. Nothing to suspend if the skill has no trigger (all conditions cleared).
  if (editingTriggerId) {
    await callTool('trigger_action', {
      action: skillTriggerSuspend?.checked ? 'disable' : 'enable', id: editingTriggerId,
    });
  }
}

function ensureSkillEditor() {
  if (!skillEditor) {
    skillEditor = new TinyMDE.Editor({ textarea: skillEditorText });
    new TinyMDE.CommandBar({
      element: 'skill-editor-toolbar',
      editor: skillEditor,
      commands: [
        { name: 'h1', action: 'h1', title: 'Level 1 heading', innerHTML: '<span style="font-size:1.3em;font-weight:700">H</span>' },
        { name: 'h2', action: 'h2', title: 'Level 2 heading', innerHTML: '<span style="font-size:1.05em;font-weight:700">H</span>' },
        { name: 'h3', action: 'h3', title: 'Level 3 heading', innerHTML: '<span style="font-size:0.82em;font-weight:700">H</span>' },
        '|', 'bold', 'italic', 'strikethrough', '|', 'code', 'blockquote', '|', 'ul', 'ol', '|', 'insertLink',
      ],
    });
  }
  return skillEditor;
}

async function openSkillEditor(name) {
  editingSkillName = name;
  skillEditorError.textContent = '';
  skillEditorTitle.textContent = name;
  editingTriggerId = null;
  editingTriggerExtraIds = [];
  renderTriggers([]);
  setTriggerSuspend(false);
  renderSkillCooldown(null);
  renderSkillMetadata(false, null);
  setSkillTab('content');
  skillEditorOverlay.classList.add('open');
  // Triggers live in their own store now, keyed by the tool they invoke — find the one that loads
  // this skill. Independent of the markdown editor, so load it even if TinyMDE is absent.
  callTool('trigger_action', { action: 'query', tool: 'skill_action', params: { action: 'use', name } })
    .then((res) => {
      // A skill may have accreted more than one trigger with this same invoke. They're equivalent to
      // one trigger holding the union of their conditions, so flatten every match into the row list
      // and remember the primary (updated on save) vs. the extras (removed on save to consolidate).
      const trigs = Array.isArray(res?.triggers) ? res.triggers : [];
      editingTriggerId = trigs[0]?.id ?? null;
      editingTriggerExtraIds = trigs.slice(1).map((t) => t.id);
      renderTriggers(trigs.flatMap((t) => (Array.isArray(t.conditions) ? t.conditions : [])));
      // Like the conditions, the primary's cool-down is the one that survives consolidation.
      renderSkillCooldown(trigs[0]?.cooldown ?? null);
      // Suspended only when every trigger firing this skill is disabled — since save consolidates them
      // to one, a mixed state resolves to that single primary's state on the next save anyway.
      setTriggerSuspend(trigs.length > 0 && trigs.every((t) => t.enabled === false));
    })
    .catch(() => { /* triggers plugin not loaded — leave the triggers tab empty. */ });
  // Derived analysis, likewise independent of TinyMDE; absent until the background pass has cached it.
  callTool('skill_action', { action: 'metadata', name })
    .then((meta) => renderSkillMetadata(meta?.catalogue ?? false, meta?.knowledge ?? null))
    .catch(() => { /* old skills plugin without the metadata action — leave the note. */ });
  // The editor needs TinyMDE (CDN, http(s) only). On an offline file:// bundle it never loaded —
  // degrade with a message rather than throwing on `new TinyMDE.Editor`.
  if (typeof TinyMDE === 'undefined') {
    skillEditorError.textContent = 'Markdown editor unavailable offline (TinyMDE failed to load).';
    skillEditorSave.disabled = true;
    return;
  }
  const editor = ensureSkillEditor();
  editor.setContent('Loading…');
  skillEditorSave.disabled = true;
  try {
    const result = await callTool('skill_action', { action: 'load', name });
    editor.setContent(result.content ?? '');
  } catch (err) {
    editor.setContent('');
    skillEditorError.textContent = 'Failed to load: ' + (err?.message ?? err);
  }
  skillEditorSave.disabled = false;
  skillEditorOverlay.querySelector('.TinyMDE')?.focus();
}

function closeSkillEditor() {
  skillEditorOverlay.classList.remove('open');
  editingSkillName = null;
}

if (skillEditorOverlay) {
  skillEditorOverlay.addEventListener('click', (e) => {
    if (e.target === skillEditorOverlay) closeSkillEditor();
  });
  document.getElementById('skill-editor-close').onclick  = closeSkillEditor;
  document.getElementById('skill-editor-cancel').onclick = closeSkillEditor;
  for (const btn of document.querySelectorAll('.skill-tab')) btn.onclick = () => setSkillTab(btn.dataset.tab);
  document.getElementById('skill-trigger-add').onclick = () => {
    const row = makeTriggerRow();
    skillTriggerList.appendChild(row);
    row.querySelector('.trigger-text').focus();
  };
  if (skillTriggerSuspend) skillTriggerSuspend.onchange = () => setTriggerSuspend(skillTriggerSuspend.checked);
  skillEditorSave.onclick = async () => {
    if (editingSkillName === null) return;
    skillEditorSave.disabled = true;
    skillEditorError.textContent = '';
    try {
      if (skillEditor) {
        const sysCb = document.getElementById('skill-system-checkbox');
        await callTool('skill_action', {
          action: 'save', name: editingSkillName, content: skillEditor.getContent(),
          ...(sysCb ? { catalogue: sysCb.checked } : {}),
        });
      }
      await saveTriggers(editingSkillName);
    } catch (err) {
      skillEditorError.textContent = 'Failed to save: ' + (err?.message ?? err);
      skillEditorSave.disabled = false;
      return;
    }
    closeSkillEditor();
    loadSkills();
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && skillEditorOverlay.classList.contains('open')) closeSkillEditor();
  });
}

// ── Tool-trigger manager ──────────────────────────────────────────────────────
// The trigger icon on every tool row opens this modal, which lists/edits the triggers that invoke that
// tool (via trigger_action's query/add/update/remove keyed on invoke.tool). A skill's load-trigger is
// edited in the skill editor; this is the general surface for every other tool (and works for those too).

// Material "flash on" bolt — inherits currentColor so the .empty class can grey it out.
const BOLT_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M11 21h-1l1-7H7.5c-.58 0-.57-.32-.38-.66.19-.34.05-.08.07-.12C8.48 10.94 10.42 7.54 13 3h1l-1 7h3.5c.49 0 .56.33.47.51l-.07.15C12.96 17.55 11 21 11 21z"/></svg>';

// ── About overlay ────────────────────────────────────────────────────────────
// Clicking the version runs about_matbot over HTTP. Re-run on each open rather than reusing the copy
// taken at boot: the interesting half is the system prompt, which changes while the page is up — a
// plugin loads, a skill is flagged for the catalogue — and a stale answer to "what are you being told?"
// is worse than none.
const aboutOverlay = document.getElementById('about-overlay');

function aboutRow(key, value, dim) {
  const row = document.createElement('div');
  row.className = 'about-row';
  const k = document.createElement('span');
  k.className = 'about-key';
  k.textContent = key;
  const v = document.createElement('span');
  v.className = 'about-val';
  v.textContent = value;
  if (dim) {
    const note = document.createElement('span');
    note.className = 'about-dim';
    note.textContent = ' ' + dim;
    v.appendChild(note);
  }
  row.appendChild(k);
  row.appendChild(v);
  return row;
}

async function openAbout() {
  if (!aboutOverlay) return;
  const title = document.getElementById('about-title');
  const body  = document.getElementById('about-body');
  aboutOverlay.classList.add('open');
  title.textContent = 'About matbot';
  body.textContent  = 'Loading…';

  let about;
  try { about = await callTool('about_matbot'); }
  catch (e) {
    body.textContent = 'about_matbot failed: ' + (e instanceof Error ? e.message : String(e));
    return;
  }

  title.textContent = 'matbot v' + about.version;
  body.replaceChildren();
  body.appendChild(aboutRow('Harness', about.about));
  // The tool reports the provider of the TURN it runs in, and this call has no turn — the direct tool
  // endpoint builds a session-less context. So name the tab's selection instead, and say which it is.
  body.appendChild(about.currentProvider
    ? aboutRow('Provider', about.currentProvider)
    : aboutRow('Provider', providerSel.value || '(none selected)', '— selected in this tab; this call runs outside a turn'));

  const parts = Array.isArray(about.systemContext) ? about.systemContext : [];
  const chars = (about.systemPrompt || '').length;
  const section = document.createElement('div');
  section.className = 'about-section';
  const h = document.createElement('h3');
  h.textContent = 'System prompt';
  const count = document.createElement('span');
  count.className = 'about-count';
  count.textContent = parts.length
    ? parts.length + (parts.length === 1 ? ' contribution, ' : ' contributions, ') + chars.toLocaleString() + ' chars'
    : '';
  section.appendChild(h);
  section.appendChild(count);
  body.appendChild(section);

  if (!parts.length) {
    const empty = document.createElement('div');
    empty.className = 'about-empty';
    empty.textContent = 'Nothing — no plugin contributed to the system prompt, so turns carry no system message at all.';
    body.appendChild(empty);
    return;
  }

  for (const part of parts) {
    const wrap = document.createElement('div');
    wrap.className = 'about-part';
    const head = document.createElement('div');
    head.className = 'about-part-plugin';
    const name = document.createElement('span');
    // A contributor registered outside the plugin facade has no name to report — the host's own.
    name.textContent = part.plugin || '(host)';
    const size = document.createElement('span');
    size.className = 'about-chars';
    size.textContent = (part.text || '').length.toLocaleString() + ' chars';
    head.appendChild(name);
    head.appendChild(size);
    const pre = document.createElement('pre');
    pre.textContent = part.text || '';
    wrap.appendChild(head);
    wrap.appendChild(pre);
    body.appendChild(wrap);
  }

  const note = document.createElement('div');
  note.className = 'about-note';
  note.textContent = 'Built now, for a session-less call: a contributor that varies with the conversation '
    + 'would read differently inside a turn. Every contributor loaded here is session-independent.';
  body.appendChild(note);
}

if (aboutOverlay) {
  aboutOverlay.addEventListener('click', (e) => { if (e.target === aboutOverlay) aboutOverlay.classList.remove('open'); });
  document.getElementById('about-close').onclick = () => aboutOverlay.classList.remove('open');
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && aboutOverlay.classList.contains('open')) aboutOverlay.classList.remove('open');
  });
}

const toolTriggerOverlay = document.getElementById('tool-trigger-overlay');
const toolTriggerTitle   = document.getElementById('tool-trigger-title');
const toolTriggerCards   = document.getElementById('tool-trigger-cards');
const toolTriggerError   = document.getElementById('tool-trigger-error');
const toolTriggerSave    = document.getElementById('tool-trigger-save');
let toolTriggerTool = null;
let toolTriggerOriginals = [];   // triggers as loaded, so save can remove the ones whose card was deleted

function makeTriggerIcon(toolName, count) {
  const btn = document.createElement('button');
  btn.className = count > 0 ? 'tool-trigger-icon' : 'tool-trigger-icon empty';
  btn.innerHTML = BOLT_SVG;
  btn.title = count > 0
    ? `${count} trigger${count === 1 ? '' : 's'} — click to manage`
    : 'No triggers — click to add one';
  // The row is otherwise inert; stop propagation so a future row click handler wouldn't also fire.
  btn.onclick = (e) => { e.stopPropagation(); openToolTriggers(toolName); };
  return btn;
}

// One card = one trigger: its enabled toggle, the params passed to the tool on fire (JSON, since params
// are tool-specific and can't be formed), and its OR-ed conditions (reusing the skill editor's row). A
// card with no id is a new trigger; deleting a card drops the trigger on save.
function makeToolTriggerCard(trigger) {
  const card = document.createElement('div');
  card.className = 'tt-card';
  if (trigger?.id) card.dataset.triggerId = trigger.id;

  const head = document.createElement('div');
  head.className = 'tt-card-head';
  const enabledLbl = document.createElement('label');
  enabledLbl.className = 'tt-enabled';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = trigger ? trigger.enabled !== false : true;
  const enabledTxt = document.createElement('span');
  enabledTxt.textContent = 'Enabled';
  enabledLbl.append(cb, enabledTxt);
  const del = document.createElement('button');
  del.className = 'tt-card-del';
  del.textContent = 'Delete trigger';
  del.title = 'Remove this trigger on Save';
  del.onclick = () => card.remove();
  head.append(enabledLbl, del);
  card.appendChild(head);

  const pLbl = document.createElement('label');
  pLbl.className = 'tt-field-label';
  pLbl.textContent = 'Parameters (JSON) — passed to the tool when it fires';
  const params = document.createElement('textarea');
  params.className = 'tt-params';
  params.rows = 2;
  params.spellcheck = false;
  params.placeholder = '{ } — leave blank for none';
  const p = trigger?.invoke?.params;
  params.value = p !== undefined && p !== null ? JSON.stringify(p, null, 2) : '';
  card.append(pLbl, params);

  const cLbl = document.createElement('label');
  cLbl.className = 'tt-field-label';
  cLbl.textContent = 'Conditions — fire when ANY matches';
  const conds = document.createElement('div');
  conds.className = 'tt-conditions';
  const list = Array.isArray(trigger?.conditions) ? trigger.conditions : [];
  if (list.length) for (const c of list) conds.appendChild(makeTriggerRow(c));
  else conds.appendChild(makeTriggerRow());   // start a new trigger with one editable row
  card.append(cLbl, conds);

  card.appendChild(makeCooldownFields(trigger?.cooldown));

  const addCond = document.createElement('button');
  addCond.className = 'tt-add-cond skill-editor-btn';
  addCond.textContent = '+ Add condition';
  addCond.onclick = () => {
    const row = makeTriggerRow();
    conds.appendChild(row);
    row.querySelector('.trigger-text').focus();
  };
  card.appendChild(addCond);
  return card;
}

async function openToolTriggers(toolName) {
  toolTriggerTool = toolName;
  toolTriggerOriginals = [];
  toolTriggerError.textContent = '';
  toolTriggerTitle.textContent = 'Triggers · ';
  const toolSpan = document.createElement('span');
  toolSpan.className = 'tt-tool';
  toolSpan.textContent = toolName;
  toolTriggerTitle.appendChild(toolSpan);
  toolTriggerCards.innerHTML = '';
  toolTriggerSave.disabled = false;
  toolTriggerOverlay.classList.add('open');
  try {
    const res = await callTool('trigger_action', { action: 'query', tool: toolName });
    const trigs = Array.isArray(res?.triggers) ? res.triggers : [];
    toolTriggerOriginals = trigs;
    if (trigs.length) for (const t of trigs) toolTriggerCards.appendChild(makeToolTriggerCard(t));
    else toolTriggerCards.appendChild(makeToolTriggerCard());   // land ready to author the first one
  } catch (err) {
    toolTriggerError.textContent = 'Failed to load triggers: ' + (err?.message ?? err);
  }
}

// Reconcile the cards against what was loaded: update/add cards that have conditions, remove any original
// whose card was deleted or emptied. Always pass `tool` on update so the invoke is rebuilt — that's how
// clearing the params field clears the stored params (tools.ts rebuilds invoke from tool + params).
async function saveToolTriggers() {
  const keptIds = new Set();
  for (const card of toolTriggerCards.querySelectorAll('.tt-card')) {
    const id = card.dataset.triggerId || null;
    const conditions = [];
    for (const row of card.querySelectorAll('.trigger-row')) {
      const kind = row.querySelector('.trigger-kind').value;
      const rule = row.querySelector('.trigger-text').value.trim();
      if (!rule) continue;   // an empty row is a no-op, not a condition
      conditions.push({ kind, rule });
    }
    const raw = card.querySelector('.tt-params').value.trim();
    let params;
    if (raw) {
      try { params = JSON.parse(raw); }
      catch { throw new Error('Parameters must be valid JSON (or left blank).'); }
    }
    const enabled = card.querySelector('.tt-enabled input').checked;
    // null on update clears every limit, so emptying both boxes means unlimited rather than "leave
    // the stored cool-down alone"; on add there is nothing to clear, so it is simply omitted.
    const cooldown = readCooldown(card);

    if (!conditions.length) continue;   // no conditions ⇒ never fires; not persisted (removed below if it had an id)
    if (id) {
      keptIds.add(id);
      await callTool('trigger_action', {
        action: 'update', id, conditions, tool: toolTriggerTool, enabled, cooldown,
        ...(params !== undefined ? { params } : {}),
      });
    } else {
      await callTool('trigger_action', {
        action: 'add', conditions, tool: toolTriggerTool, enabled,
        ...(params !== undefined ? { params } : {}),
        ...(cooldown ? { cooldown } : {}),
      });
    }
  }
  for (const t of toolTriggerOriginals) {
    if (!keptIds.has(t.id)) await callTool('trigger_action', { action: 'remove', id: t.id });
  }
}

function closeToolTriggers() {
  toolTriggerOverlay.classList.remove('open');
  toolTriggerTool = null;
}

if (toolTriggerOverlay) {
  toolTriggerOverlay.addEventListener('click', (e) => {
    if (e.target === toolTriggerOverlay) closeToolTriggers();
  });
  document.getElementById('tool-trigger-close').onclick  = closeToolTriggers;
  document.getElementById('tool-trigger-cancel').onclick = closeToolTriggers;
  document.getElementById('tool-trigger-add').onclick = () => {
    const card = makeToolTriggerCard();
    toolTriggerCards.appendChild(card);
    card.querySelector('.trigger-text')?.focus();
  };
  toolTriggerSave.onclick = async () => {
    if (toolTriggerTool === null) return;
    toolTriggerSave.disabled = true;
    toolTriggerError.textContent = '';
    try {
      await saveToolTriggers();
    } catch (err) {
      toolTriggerError.textContent = 'Failed to save: ' + (err?.message ?? err);
      toolTriggerSave.disabled = false;
      return;
    }
    closeToolTriggers();
    loadPlugins();   // refresh the icon states (counts changed)
  };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && toolTriggerOverlay.classList.contains('open')) closeToolTriggers();
  });
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList);
  if (!files.length) return;
  for (const file of files) {
    try {
      const buffer = await file.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      const CHUNK = 0x8000;
      let bin = '';
      for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
      await callTool('workspace_action', { action: 'write', name: file.name, content: btoa(bin), encoding: 'base64' });
    } catch (err) {
      alert('Upload failed for ' + file.name + ': ' + err.message);
    }
  }
  loadFiles();
}

// ── DOM builders ──────────────────────────────────────────────────────────────

function makeThinkingBlock(label, openByDefault) {
  const details = document.createElement('details');
  details.className = 'thinking-block';
  if (openByDefault) details.open = true;
  const summary = document.createElement('summary');
  summary.className = 'thinking-summary';
  summary.textContent = label;
  const content = document.createElement('div');
  content.className = 'thinking-content';
  details.appendChild(summary);
  details.appendChild(content);
  return { details, content };
}

function makeToolBlock(name, input, callId) {
  const det = document.createElement('details');
  det.className = 'tool-block';
  if (callId) det.dataset.callId = callId;
  const sum = document.createElement('summary');
  sum.className = 'tool-header';
  sum.textContent = '\u2699 ' + name;
  det.appendChild(sum);
  const inputStr = input !== undefined && input !== null
    ? (typeof input === 'string' ? input : JSON.stringify(input, null, 2))
    : '';
  if (inputStr && inputStr !== '{}') {
    const pre = document.createElement('pre');
    pre.className = 'tool-args';
    pre.textContent = inputStr;
    det.appendChild(pre);
  }
  return det;
}

function makeToolResultBlock(result, isError) {
  const wrap = document.createElement('div');
  wrap.className = 'tool-result' + (isError ? ' tool-result-error' : '');
  const icon = document.createElement('span');
  icon.className = 'tool-result-icon';
  icon.textContent = isError ? '\u2717' : '\u2713';
  const pre = document.createElement('pre');
  pre.className = 'tool-result-text';
  const s = result === null || result === undefined ? ''
    : typeof result === 'string' ? result
    : JSON.stringify(result, null, 2);
  pre.textContent = s.length > 2000 ? s.slice(0, 2000) + '\n[\u2026 truncated]' : s;
  wrap.appendChild(icon);
  wrap.appendChild(pre);
  return wrap;
}

// Aggregate the token accounting persisted on a session's messages, keyed by the provider billed.
// Accounting entries are anchored on turn heads and are self-describing (each names the turn that
// caused it and the site that produced it), so this filters on the ENTRY's traceId rather than the
// message's: a completion recorded after its turn committed \u2014 a detached trigger classifier, a
// followup hook \u2014 is flushed later and can land on a message belonging to a different turn.
// Mirrors core's usageEntries/usageByProvider; the static client can't import core, so it reduces
// inline. Tolerates sessions written before accounting moved onto the turn head.
function turnActivity(messages) {
  const out = [];
  for (const m of (messages || [])) {
    if (Array.isArray(m.activity)) out.push(...m.activity);
    // Sessions written before accounting moved onto the turn head.
    else if (m.usage && m.providerName) out.push({ kind: 'call', provider: m.providerName, usage: m.usage, traceId: m.traceId });
    for (const c of (m.content || [])) {
      if (c && c.type === 'tool-result' && Array.isArray(c.usage)) {
        for (const r of c.usage) out.push({ kind: 'call', ...r });
      }
    }
  }
  return out;
}

function usageEntries(messages) {
  return turnActivity(messages).filter(e => e.kind === 'call');
}

function usageByProvider(messages, traceId) {
  const map = new Map();
  for (const e of usageEntries(messages)) {
    if (traceId && e.traceId !== traceId) continue;
    const u = e.usage;
    if (!e.provider || !u) continue;
    const cur = map.get(e.provider) || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 };
    cur.inputTokens         += u.inputTokens         || 0;
    cur.outputTokens        += u.outputTokens        || 0;
    cur.cacheReadTokens     += u.cacheReadTokens     || 0;
    cur.cacheCreationTokens += u.cacheCreationTokens || 0;
    map.set(e.provider, cur);
  }
  return [...map].map(([provider, usage]) => ({ provider, usage }));
}

// The turn's wall-clock time: the createdAt of its last message. Messages only acquire a timestamp when
// the pump commits them, so this reads the persisted session (the `done` event's copy, or the reload) —
// never the live delta, which carries none.
// `traceId` undefined ⇒ the last timestamp in the list given, whatever its trace. A visible turn can
// span two traceIds (a retract-and-rerun answers under a fresh one), so the caller slices the span and
// asks for its end rather than naming a trace.
function turnTimestamp(messages, traceId) {
  let at;
  for (const m of (messages || [])) {
    if ((traceId === undefined || m.traceId === traceId) && m.createdAt) at = m.createdAt;
  }
  return at;
}

// Same-day turns show just the clock; older ones need the date to be worth reading at all.
function formatTurnTime(at) {
  const d = new Date(at);
  if (isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  const now  = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? time : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ', ' + time;
}

// The turn's footer: per-provider usage (eliding any zero count) with the turn's time trailing the
// summary. `perProvider` is the output of usageByProvider; with no usage the footer degrades to the
// bare time, so a turn whose provider reported nothing still gets one. Both empty ⇒ null (caller skips).
function makeTurnFooter(perProvider, at) {
  if (!perProvider.length && !at) return null;
  const det = document.createElement('details');
  det.className = 'token-stats';
  const sum = document.createElement('summary');
  sum.appendChild(document.createTextNode('tokens'));
  const timeEl = document.createElement('span');
  timeEl.className = 'turn-time';
  sum.appendChild(timeEl);
  det.appendChild(sum);
  const body = document.createElement('div');
  body.className = 'token-stats-body';
  det.appendChild(body);
  fillTurnFooter(det, perProvider, at);
  return det;
}

// Fill an existing footer in place. Separate from building it because a turn's numbers arrive AFTER the
// footer is drawn \u2014 accounting is flushed when the queue drains, which is later than `done` \u2014 and the
// footer must not visibly change shape when they land. Swapping the element (or, as this did before,
// swapping a bare-time `div` for a `details`) moves the timestamp and restyles it, so the turn twitches
// a second after it finishes. Only the rows and the time text change here; the shell, its classes and
// its open state are untouched.
function fillTurnFooter(det, perProvider, at) {
  const timeEl = det.querySelector(':scope > summary > .turn-time');
  if (timeEl) {
    timeEl.textContent = at ? formatTurnTime(at) : '';
    if (at) timeEl.title = new Date(at).toLocaleString();
  }
  // A footer with nothing in it yet still occupies its final shape; the class is a styling hook only,
  // and must not be used to change the layout, or filling it would move things again.
  det.classList.toggle('is-empty', !perProvider.length);

  const body = det.querySelector(':scope > .token-stats-body');
  if (!body) return;
  body.textContent = '';
  const s = (t, cls) => { const el = document.createElement('span'); if (cls) el.className = cls; el.textContent = t; return el; };
  for (const { provider, usage } of perProvider) {
    const row = document.createElement('div');
    row.className = 'token-stats-row';
    if (perProvider.length > 1) row.appendChild(s(provider, 'token-stats-provider'));
    if (usage.inputTokens > 0) {
      let inLabel = '\u2191 ' + usage.inputTokens.toLocaleString() + ' in';
      if (usage.cacheReadTokens > 0) inLabel += ' (' + usage.cacheReadTokens.toLocaleString() + ' cached)';
      row.appendChild(s(inLabel));
    }
    if (usage.outputTokens > 0)        row.appendChild(s('\u2193 ' + usage.outputTokens.toLocaleString() + ' out'));
    if (usage.cacheCreationTokens > 0) row.appendChild(s('\u2601 ' + usage.cacheCreationTokens.toLocaleString() + ' written'));
    body.appendChild(row);
  }
}

// Attach the footer to each turn already rendered into the DOM, exactly as the live `done` path does —
// appended to the turn's last assistant wrap (the turn's bottom). Used on reload, so historical turns show
// the same accounting as if they had just streamed.
//
// `replace` REBUILDS a footer that is already there, rather than skipping it, and creates none. That is
// not a refinement, and the asymmetry is the point:
//
//   - rebuilding is required because accounting is flushed when the pump's queue drains, which is after
//     the `done` that drew the footer, so the live footer is necessarily built before the numbers exist;
//   - creating nothing is what makes the refresh safe to run on ANY session write. A turn writes the
//     session several times before it ends (persist-at-turn-start, the end-of-turn commit), and an
//     in-flight turn has no footer yet — so it is left alone, rather than having one painted into a wrap
//     that is still streaming, which lands the tokens above text the turn has yet to render.
//
// The presence of a footer therefore *is* the "this turn has finished" signal, already maintained by the
// two paths that draw it. No timing assumption is needed, and none would be sound: the busy→idle signal
// and the flush's write are announced on different streams, which keep no order between them.
// Footers are drawn per VISIBLE turn — a user message and everything up to the next one — not per
// traceId. The two are usually the same and diverge exactly where it matters: a retract-and-rerun
// answers a user turn under a *fresh* traceId, so the turn the reader sees spans two of them, with the
// accounting on the first and the surviving answer on the second. Keying on traceId drew a footer for a
// turn with no answer left (nowhere to put it) and a second, empty one under the answer.
function applyTurnUsageBlocks(messages, replace) {
  const msgs = messages || [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role !== 'user') continue;
    let end = i + 1;
    while (end < msgs.length && msgs[end].role !== 'user') end++;
    const span = msgs.slice(i, end);

    // Everything anchored on this head, whichever traceId within the span produced it.
    const entries = (msgs[i].activity || []).length
      ? usageByProvider([msgs[i]])
      : usageByProvider(span, msgs[i].traceId);        // sessions written before the move
    const at = turnTimestamp(span, undefined);
    if (!entries.length && !at) continue;

    // Any wrap belonging to any trace in the span — the answer may carry the redo's traceId.
    const traces = [...new Set(span.map(m => m.traceId).filter(Boolean))];
    const wraps  = traces.flatMap(t =>
      [...messagesEl.querySelectorAll('.message.assistant[data-trace="' + t + '"]')]);
    if (wraps.length === 0) continue;
    // Search ALL of the span's wraps for an existing footer, not just the last: the live path appends
    // to whichever wrap was current at `done`, and a turn can acquire further wraps afterwards (a
    // marker, a robo message). Matching only the last appends a second footer instead of replacing the
    // first, which shows up as a turn with two timestamps.
    const existing = wraps.map(w => w.querySelector(':scope > .token-stats')).find(Boolean);
    if (existing) {
      // Fill in place — never swap the element. The open state survives for free, and nothing moves.
      if (replace) fillTurnFooter(existing, entries, at);
      continue;
    }
    if (replace) continue;                       // an unfinished turn: leave it to `done` to draw
    const footer = makeTurnFooter(entries, at);
    if (!footer) continue;
    // Last in DOM order, which `traces` order does not guarantee.
    wraps.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    wraps[wraps.length - 1].appendChild(footer);
  }
}

// Re-read the open session and rebuild its turn footers — nothing else, so scroll position, open
// thinking blocks and streamed DOM all survive.
//
// This is how accounting reaches a live turn at all: it is flushed when the pump's queue drains, which
// is necessarily after the `done` that drew the footer, because a turn's spend is not final at its own
// end (a followup hook runs post-commit, a detached classifier settles whenever it settles).
//
// Driven by the session write itself, which needs no timing assumption because this only ever REPLACES
// an existing footer (see `applyTurnUsageBlocks`): an in-flight turn has none, so a mid-turn write
// leaves it alone, and the flush's own write is what fills in the numbers. Deliberately not keyed on the
// busy→idle transition — it arrives on a different stream from the write's announcement, so it can be
// seen before the re-read would find the numbers, and there would be no second transition to recover on.
//
// `seq` guards ordering rather than a timer: two reads in flight can settle out of order and paint an
// older session over a newer one, and only the last read issued is allowed to paint.
let footerSeq = 0;
async function refreshTurnFooters() {
  const id = currentSessionId;
  if (!id) return;
  const seq = ++footerSeq;
  const session = await apiGetSession(id);
  if (seq !== footerSeq) return;                            // a later read already landed
  if (!session || session.id !== currentSessionId) return;  // or the reader moved on
  applyTurnUsageBlocks(session.messages, true);
}

// ── Rendering ─────────────────────────────────────────────────────────────────

function showEmpty() {
  messagesEl.innerHTML =
    '<div class=\"empty-state\">' +
    '<strong>Start a conversation</strong>' +
    '<span>Type a message below to begin.</span>' +
    '</div>';
}

/** @param {ToolResult<'session_action', { action: 'list' }>} sessions */
function renderSessions(sessions) {
  sessionListEl.innerHTML = '';
  for (const s of sessions) {
    const label = (s.title || s.preview || s.id.slice(0, 8)).slice(0, 44);
    const el = document.createElement('div');
    // `state` is the server's at the time of the list; the status stream keeps busy/prompting live between
    // lists. Unread is the server's alone: it is stored, so it holds across reloads and devices.
    const prompting = promptingSessions.has(s.id) || s.state === 'prompting';
    const busy      = busySessions.has(s.id) || prompting || s.state === 'running';
    el.className = 'session-item' +
      (s.id === currentSessionId ? ' active' : '') +
      (busy ? ' busy' : '') +
      (prompting ? ' prompting' : '') +
      // The open session is excluded — it is being read. A dwelling one is the exception: on screen, not yet
      // read, so its dot is exactly what the reader is owed.
      (!busy && s.state === 'unread' && (s.id !== currentSessionId || s.id === dwellId) ? ' unread' : '');
    el.dataset.sid = s.id;

    const labelEl = document.createElement('span');
    labelEl.className = 'session-label';
    labelEl.textContent = label;
    labelEl.title = label;
    labelEl.onclick = () => openSession(s.id);

    const actions = document.createElement('div');
    actions.className = 'session-actions';

    const renameBtn = document.createElement('button');
    renameBtn.className = 'session-action-btn';
    renameBtn.textContent = '\u2710';
    renameBtn.title = 'Rename';
    renameBtn.onclick = e => { e.stopPropagation(); renameSession(s.id, s.title || ''); };

    const owner = sessionOwners[s.id];
    const hideBtn = document.createElement('button');
    hideBtn.className = 'session-action-btn';
    hideBtn.textContent = '\u00d7';
    hideBtn.title = owner != null ? 'Remove from my view (unshare)' : 'Hide';
    hideBtn.onclick = e => { e.stopPropagation(); hideSession(s.id); };

    if (owner == null) actions.appendChild(renameBtn);   // rename is a write — refused on a shared-in session
    actions.appendChild(hideBtn);
    el.appendChild(labelEl);
    el.appendChild(actions);
    sessionListEl.appendChild(el);
  }
}

function makeBubble(className, text, media) {
  const div = document.createElement('div');
  div.className = 'message ' + className;
  // Editing is offered on the bubble itself rather than from the turn divider: the thing being changed
  // is the text you are pointing at. The handler is attached unconditionally and refuses without a
  // msgIdx — a parallel pane's bubble has no index in this session, and a live one has none until the
  // turn commits (see the `done` back-fill).
  if (className.startsWith('user')) div.addEventListener('dblclick', (e) => {
    if (e.target.closest('a, button, img, audio, textarea, .bubble-media')) return;
    void editUserTurn(div);
  });
  if (media?.length) div.appendChild(makeMediaStrip(media));
  const inner = document.createElement('div');
  inner.className = 'md-body';
  inner.innerHTML = md(text);
  div.appendChild(inner);
  div.appendChild(makeCopyBtn());
  return div;
}

// Memoising happens in the TRANSPORT, not here: minting a `blob:` costs a full read of the store, and
// only the layer that read the bytes knows what keeping one costs or how to revoke it. This used to hold
// a Map keyed by fileId that nothing ever cleared, so every file a long-lived page had rendered stayed
// resident — the claim that it was "bounded by the distinct media in a session" was wrong twice over: it
// was never per-session, and the wire's residency budget bounds one turn's outgoing copy, not a page's
// lifetime.
const resolveMediaUrl = (fileId) => T.mediaUrl(fileId).catch(() => null);

// Render the media blocks of a user turn. Two sources, one look: a live submission may still have the
// bytes in hand, while a reloaded one has only a `file-ref` and must ask the transport where they live —
// a path on the node server, a freshly minted `blob:` in-process. Items arrive as
// { mimeType, name, src? , fileId? }; a `fileId` resolves asynchronously, so the element goes in now and
// gets its source when the answer lands.
function makeMediaStrip(items) {
  const strip = document.createElement('div');
  strip.className = 'bubble-media';
  for (const it of items) {
    // Each arm owns its own `apply`, so a resolved (or refused) URL lands on the right property. A
    // store that will not serve the file answers null, and a broken-image glyph says nothing useful
    // about why — fall back to the chip, which at least names what was attached.
    let el, apply;
    // The in-process transport bounds its blob cache in bytes, so a URL can be revoked while its element
    // is still on screen. One re-resolve re-mints it; only a second failure is a real one, and then the
    // chip at least names the file. Without this, eviction would silently downgrade a visible image —
    // which is what makes a bounded cache safe to have at all.
    let retried = false;
    const recover = (retry, giveUp) => {
      if (retried || !it.fileId) { giveUp(); return; }
      retried = true;
      void resolveMediaUrl(it.fileId).then(u => (u ? retry(u) : giveUp()));
    };
    if (it.mimeType.startsWith('image/')) {
      const img = document.createElement('img');
      img.alt = it.name; img.title = it.name; img.loading = 'lazy';
      el = img;
      apply = (src) => {
        if (!src) { img.replaceWith(makeFileChip(it)); return; }
        img.onerror = () => recover(u => { img.src = u; }, () => img.replaceWith(makeFileChip({ ...it, src })));
        img.onclick  = () => window.open(src, '_blank', 'noopener');
        img.src = src;
      };
    } else if (it.mimeType.startsWith('audio/')) {
      const audio = document.createElement('audio');
      audio.controls = true; audio.title = it.name;
      el = audio;
      apply = (src) => {
        if (!src) { audio.replaceWith(makeFileChip(it)); return; }
        audio.onerror = () => recover(u => { audio.src = u; }, () => audio.replaceWith(makeFileChip(it)));
        audio.src = src;
      };
    } else {
      const chip = makeFileChip(it);
      el = chip;
      apply = (src) => { if (src) chip.href = src; };
    }
    strip.appendChild(el);
    if (it.src) apply(it.src);
    else void resolveMediaUrl(it.fileId).then(apply);
  }
  return strip;
}

function makeFileChip(it) {
  const chip = document.createElement('a');
  chip.className = 'file-chip';
  chip.target = '_blank'; chip.rel = 'noopener';
  if (it.src) chip.href = it.src;
  chip.textContent = (it.mimeType.startsWith('audio/') ? '🔊 ' : '📄 ') + it.name;
  return chip;
}

// The media blocks of a stored message, as the strip wants them. Only `file-ref` survives into history
// — inline bytes are never persisted — so this is the reload path and the reload path only.
function storedMedia(content) {
  return (content ?? [])
    .filter(c => c.type === 'file-ref')
    .map(c => ({ mimeType: c.mimeType, name: c.name, fileId: c.fileId }));
}

// The media blocks of a LIVE event. A submission that has just been enqueued is echoed back as
// `file-ref`s (the runner rewrote it at the boundary before announcing), so this is usually the same
// shape — but a caller submitting inline bytes directly would land here too, hence both arms.
function liveMedia(content) {
  return (content ?? [])
    .filter(c => c.type === 'file-ref' || c.type === 'image' || c.type === 'document' || c.type === 'audio')
    .map(c => c.type === 'file-ref'
      ? { mimeType: c.mimeType, name: c.name, fileId: c.fileId }
      : { mimeType: c.mimeType, name: c.name ?? 'attachment', src: `data:${c.mimeType};base64,${c.data}` });
}

// Scroll the latest message into view (e.g. the user just sent it). Respect the suppression timer
// in case they scrolled away earlier.
function scrollMessagesToBottom() {
  if (!isScrollSuppressed()) {
    programmaticScrollTo(() => { messagesEl.scrollTop = messagesEl.scrollHeight; });
  }
}

// ── Parallel turns: the in-flight overlay ─────────────────────────────────────
//
// A `mode: 'parallel'` submission has no position in the thread while it runs. It is answered on a
// private copy of the session's completed turns, and its submission and whole span — tool calls and
// all — are written back ahead of the running turn's user message, where that copy ended, announced by
// `merged`. Drawing it inline at the tail, where its events arrive, therefore puts it somewhere a
// refresh will not: it belongs ABOVE the turn it ran beside. So it is drawn in a pane docked above
// the composer, outside #messages, and its nodes are moved into place when `merged` says where they
// landed. The pane is also the honest rendering of what it is: in flight, beside the conversation,
// not yet part of it.
const parallelOverlayEl = document.getElementById('parallel-overlay');
const parallelPanes     = new Map();   // traceId -> pane element, while that turn is unlanded
const parallelMerges    = new Map();   // traceId -> `into`, once `merged` has said where the pair went
const parallelEnded     = new Set();   // traceIds whose renderer has drained its terminal

function paneFor(traceId) {
  let pane = parallelPanes.get(traceId);
  if (!pane) {
    pane = document.createElement('div');
    pane.className = 'parallel-pane';
    pane.dataset.trace = traceId;

    // The pane's own chrome, kept OUT of `.parallel-body`: landing moves the body's children into the
    // thread, and a stop button must not travel with them.
    const chrome = document.createElement('div');
    chrome.className = 'parallel-chrome';

    const minBtn = document.createElement('button');
    minBtn.className = 'parallel-btn parallel-min';
    minBtn.type = 'button';
    minBtn.title = 'Minimise';
    minBtn.setAttribute('aria-label', 'Minimise');
    minBtn.textContent = '\u2013';          // en dash; the glyph swaps with the state
    minBtn.onclick = () => {
      const min = pane.classList.toggle('minimized');
      minBtn.textContent = min ? '\u25a1' : '\u2013';
      minBtn.title = min ? 'Restore' : 'Minimise';
      minBtn.setAttribute('aria-label', minBtn.title);
    };

    // Stops THIS parallel turn and nothing else — not the turn it runs beside, not its siblings. It
    // still settles and writes back its span, with a note where the reply would have been, so the pane
    // lands as any other does rather than vanishing.
    const stopBtn = document.createElement('button');
    stopBtn.className = 'parallel-btn parallel-stop';
    stopBtn.type = 'button';
    stopBtn.title = 'Stop this parallel turn';
    stopBtn.setAttribute('aria-label', 'Stop this parallel turn');
    stopBtn.textContent = '\u25a0';         // filled square, as Stop is elsewhere
    stopBtn.onclick = () => {
      stopBtn.disabled = true;
      void T.abort(streamSessionId, traceId).catch(() => { stopBtn.disabled = false; });
    };

    chrome.append(minBtn, stopBtn);

    // What the pane shows once minimised: the submission, on one line. Filled by appendPaneUserBubble.
    const summary = document.createElement('div');
    summary.className = 'parallel-summary';

    const body = document.createElement('div');
    body.className = 'parallel-body';

    pane.append(chrome, summary, body);
    parallelOverlayEl.appendChild(pane);
    parallelPanes.set(traceId, pane);
    // The overlay is a flex sibling of #messages, so a new pane shortens the scrollport: re-pin the
    // tail of the running turn, which the user is most likely reading.
    scrollMessagesToBottom();
  }
  return pane;
}

// Where a pane's MESSAGES live. Everything landing moves comes from here, so the chrome stays behind.
const paneBody = (traceId) => paneFor(traceId).querySelector('.parallel-body');

// A parallel submission's bubble. Deliberately not appendUserBubble: no turn divider (the pane has no
// position to divide, and an unindexed divider would be mis-backfilled by the running turn's `done`),
// and the pane is the container. Adopts an existing bubble so a replayed `parallel` on a late connect
// doesn't draw a second one.
function appendPaneUserBubble(traceId, text, media) {
  const pane = paneFor(traceId);
  const body = pane.querySelector('.parallel-body');
  const existing = body.querySelector('.message.user');
  if (existing) return existing;
  const div = makeBubble('user', text, media);
  div.dataset.trace = traceId;
  body.appendChild(div);
  // The minimised line says which submission this is; without it a collapsed pane is anonymous.
  const summary = pane.querySelector('.parallel-summary');
  if (summary) summary.textContent = text || '(attachment)';
  scrollMessagesToBottom();
  return div;
}

function clearParallelPanes() {
  parallelOverlayEl.replaceChildren();
  parallelPanes.clear();
  parallelMerges.clear();
  parallelEnded.clear();
  detachedTraces.clear();
}

// A detached turn goes on beside the conversation, so from here it is drawn as a parallel turn: what it
// has drawn so far moves into a pane of its own, with its own ■, and everything it draws next goes there
// (`parallelTraces`). The nodes are MOVED, so the renderer's handles on them stay good. Its divider is
// dropped: the index it carried is where the turn no longer is.
const detachedTraces = new Set();
function detachToPane(traceId, reason) {
  parallelTraces.add(traceId);
  detachedTraces.add(traceId);
  const mine  = [...messagesEl.children].filter(n => n.dataset.trace === traceId || n.dataset.markerTrace === traceId);
  for (const d of mine) if (d.classList.contains('msg-divider')) d.remove();
  const nodes = mine.filter(n => !n.classList.contains('msg-divider'));
  const pane = paneFor(traceId);
  pane.querySelector('.parallel-body').append(...nodes);
  const asked = nodes.find(n => n.classList.contains('user') || n.classList.contains('robo'));
  const summary = pane.querySelector('.parallel-summary');
  if (summary) summary.textContent = asked?.querySelector('.md-body')?.textContent || '(detached turn)';
  // Outside the body, so it is pane chrome and never lands in the thread; the minimised pane keeps it as a tooltip.
  if (reason) {
    const why = document.createElement('div');
    why.className = 'parallel-reason';
    why.textContent = reason;
    pane.insertBefore(why, pane.querySelector('.parallel-body'));
    pane.title = reason;
  }
}

// Where the pair went, from `merged`: `into` is the turn it landed inside (ahead of that turn's user
// message), absent ⇒ nothing was running and it was appended.
function noteParallelMerge(traceId, into) { parallelMerges.set(traceId, into); tryLandParallel(traceId); }

// This turn's renderer has drained its terminal, so its pane now holds everything it is going to hold.
// If it does not land right now, it is waiting on the write-back, which the runner defers to the running
// turn's next ROUND boundary — `interject` is polled at the top of a round, so a turn parked in one long
// tool call reaches no boundary; and a reply that settles during that turn's `followup` cannot be placed
// at all until the hooks have decided whether one of them retracts the turn. Say so on the pane: a
// finished reply sitting in a pane is otherwise indistinguishable from a stalled one.
function noteParallelEnd(traceId) {
  parallelEnded.add(traceId);
  tryLandParallel(traceId);
  // Only if it is still waiting a moment later. The runner now places a settled pair as it settles, so
  // `merged` usually arrives in the same chunk as the terminal; flashing the waiting state for two frames
  // on every parallel turn would be noise. Self-cancelling — a landed pane is off the map.
  setTimeout(() => parallelPanes.get(traceId)?.classList.add('pending-merge'), 400);
  // Its reply is in; there is nothing left to stop.
  parallelPanes.get(traceId)?.classList.add('settled');
}

// Take the pane's place in the thread — but only once BOTH facts are in: where the pair went, and that
// the pane is complete. Either can arrive first. `merged` is yielded on the RUNNING turn's stream at its
// next round boundary, so it may precede this turn's own terminal — and landing on whichever came first
// moved a pane the renderer then kept adding to, which re-created a second pane (`paneFor`) that nothing
// would ever land. A pane with no `merged` at all (the store refused the write) is left where it is,
// which is correct: that reply is not in the session.
function tryLandParallel(traceId) {
  if (!parallelMerges.has(traceId) || !parallelEnded.has(traceId)) return;
  const into = parallelMerges.get(traceId);
  parallelMerges.delete(traceId);
  parallelEnded.delete(traceId);
  const pane = parallelPanes.get(traceId);
  if (!pane) return;
  parallelPanes.delete(traceId);
  // A detached turn's place in the thread is not where it was drawn, and what was placed may be only its
  // conclusion, with the rest folded into a trail its live nodes do not have: so draw what was stored, as
  // a refresh would, rather than move the nodes.
  if (detachedTraces.delete(traceId)) {
    pane.remove();
    void resyncSession(currentSessionId);
    return;
  }
  // The pane's own nodes are MOVED, never redrawn, so nothing the renderer captured is invalidated.
  // `into`'s first tagged node is its user bubble, and the divider in front of that bubble belongs to
  // it, so go ahead of the divider too — otherwise the pair lands between a turn and its own label.
  const anchor = into ? messagesEl.querySelector(`.message[data-trace="${into}"]`) : null;
  const prev   = anchor?.previousElementSibling;
  const before = prev?.classList.contains('msg-divider') ? prev : anchor;
  messagesEl.querySelector('.empty-state')?.remove();
  const nodes = [...pane.querySelector('.parallel-body').children];
  // Where each node is NOW, while it is still in the pane: the "first" half of the FLIP below.
  const from  = nodes.map(n => n.getBoundingClientRect());
  for (const n of nodes) {
    if (before) messagesEl.insertBefore(n, before);
    else messagesEl.appendChild(n);
  }
  pane.remove();
  // No divider is added in front of the group: the only index it could carry is the running turn's to
  // assign, and the next load of the session draws the canonical ones anyway. The flight plus the ring
  // are what say "it landed here" instead.
  flyToPlace(nodes, from);
}

// A ring that fades, once a node is where it belongs.
function ringLanded(n) {
  if (!n.classList.contains('message')) return;
  n.classList.add('parallel-landed');
  setTimeout(() => n.classList.remove('parallel-landed'), 1100);
}

// Animate the move the pane just made: FLIP. The nodes are already in their final place and laid out —
// `from` is where each one was while still in the pane — so each is offset BACK to where it was and then
// released, and only `transform` changes. Measuring after the move is what makes this self-correcting:
// collapsing the overlay and inserting above the viewport both shift the list, and the flight still
// starts wherever the node visually was.
function flyToPlace(nodes, from) {
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  nodes.forEach((n, i) => {
    const was = from[i];
    const now = n.getBoundingClientRect();
    const dx  = was ? was.left - now.left : 0;
    const dy  = was ? was.top  - now.top  : 0;
    // Nothing worth animating; or a flight across the whole conversation, which reads as a glitch rather
    // than a journey — the pair can land far above the fold, and the ring says where it went.
    if (reduced || !was || (Math.abs(dx) < 2 && Math.abs(dy) < 2) || Math.abs(dy) > window.innerHeight * 1.5) {
      ringLanded(n);
      return;
    }
    n.classList.add('parallel-flying');
    n.style.transform = `translate(${dx}px, ${dy}px)`;
    let settled = false;
    // `transitionend` BUBBLES, so a descendant's own transition (a copy button, a details toggle) would
    // otherwise end the flight early: only this node's own transform counts.
    const settle = (ev) => {
      if (settled || (ev !== undefined && (ev.target !== n || ev.propertyName !== 'transform'))) return;
      settled = true;
      n.removeEventListener('transitionend', settle);
      n.classList.remove('parallel-flying', 'parallel-settling');
      n.style.transform = '';
      ringLanded(n);
    };
    // Next frame, so the offset is painted before the transition towards zero starts; in the same frame
    // the browser coalesces the two and nothing moves.
    requestAnimationFrame(() => {
      n.classList.add('parallel-settling');
      n.style.transform = '';
      n.addEventListener('transitionend', settle);
      // `transitionend` does not fire if the tab is hidden or the node is re-rendered mid-flight, and a
      // node left `pointer-events: none` would be permanently unclickable.
      setTimeout(() => settle(), 700);
    });
  });
}

function appendUserBubble(text, msgIdx, pending, traceId, media) {
  messagesEl.querySelector('.empty-state')?.remove();
  if (messagesEl.querySelector('.message')) {
    messagesEl.appendChild(createMsgDivider(msgIdx, traceId));
  }
  const div = makeBubble('user' + (pending ? ' pending' : ''), text, media);
  markEditable(div, msgIdx);
  if (traceId) div.dataset.trace = traceId;
  messagesEl.appendChild(div);
  scrollMessagesToBottom();
  return div;
}

// A machine-authored turn (a followup resubmission). Presented agent-side with the robot badge.
// `ownTurn` false is robo content folded onto a turn already drawn (`robo-user`): it is part of that
// turn's stored user message, so a reload draws it under that turn's divider and so must the live view.
function appendRoboBubble(text, msgIdx, traceId, media, ownTurn = true) {
  messagesEl.querySelector('.empty-state')?.remove();
  if (ownTurn && messagesEl.querySelector('.message')) {
    messagesEl.appendChild(createMsgDivider(msgIdx, traceId));
  }
  const div = makeBubble('robo', text, media);
  if (traceId) div.dataset.trace = traceId;
  messagesEl.appendChild(div);
  scrollMessagesToBottom();
  return div;
}

// Render one stored user turn, split by block provenance: contiguous human blocks render as the user
// bubble, contiguous robo blocks (a hook-injected fragment) as an agent-side robo bubble. One stored
// message can therefore become two bubbles, under a single turn divider. Returns the last bubble.
function appendUserTurn(content, msgIdx, traceId) {
  const runs = [];
  for (const c of content) {
    const isText  = c.type === 'text' && c.text;
    const isMedia = c.type === 'file-ref';
    if (!isText && !isMedia) continue;
    const robo = c.origin === 'robo';
    const prev = runs[runs.length - 1];
    // A media block joins the run beside it rather than starting one of its own: "here, look at this"
    // is one bubble with a photo in it, not a bubble and then a photo.
    const run = prev && prev.robo === robo ? prev : (runs.push({ robo, text: '', media: [] }), runs[runs.length - 1]);
    if (isText)  run.text = run.text ? run.text + '\n' + c.text : c.text;
    if (isMedia) run.media.push(...storedMedia([c]));
  }
  if (!runs.length) return null;
  messagesEl.querySelector('.empty-state')?.remove();
  if (messagesEl.querySelector('.message')) {
    messagesEl.appendChild(createMsgDivider(msgIdx));
  }
  let last = null;
  for (const run of runs) {
    last = makeBubble(run.robo ? 'robo' : 'user', run.text, run.media);
    if (!run.robo) markEditable(last, msgIdx);
    // Tag with the turn's traceId so a replayed `queued` for this still-running turn adopts the
    // existing bubble (renderTurn) instead of drawing a second one.
    if (traceId) last.dataset.trace = traceId;
    messagesEl.appendChild(last);
  }
  scrollMessagesToBottom();
  return last;
}

function createMsgDivider(msgIdx, traceId) {
  const div = document.createElement('div');
  div.className = 'msg-divider';
  if (msgIdx !== undefined) div.dataset.msgIdx = msgIdx;
  if (traceId) div.dataset.trace = traceId;   // what the `done` back-fill matches a live divider by

  const line = document.createElement('div');
  line.className = 'msg-divider-line';
  div.appendChild(line);

  const menu = document.createElement('div');
  menu.className = 'msg-divider-menu';
  for (const [icon, label, action, danger] of /** @type {[string, string, string, boolean][]} */ ([
    ['🔗', 'Copy link', 'copy-link', false],
    ['✂',  'Cut',             'cut',       true],
    ['⎇',  'Fork',            'fork',      false],
    ['🗜', 'Compact',   'compact',   true],
    ['📝', 'Summarise', 'summarise', true],
    ['⇉',  'Split',          'split',      false],
  ])) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-divider-btn' + (danger ? ' danger' : '');
    const iconSpan = document.createElement('span');
    iconSpan.className = 'msg-divider-btn-icon';
    iconSpan.textContent = icon;
    const labelSpan = document.createElement('span');
    labelSpan.className = 'msg-divider-btn-label';
    labelSpan.textContent = label;
    btn.appendChild(iconSpan);
    btn.appendChild(labelSpan);
    btn.addEventListener('click', (e) => { e.stopPropagation(); handleDividerAction(div, action); });
    menu.appendChild(btn);
  }
  div.appendChild(menu);

  div.addEventListener('click', (e) => {
    e.stopPropagation();
    document.querySelectorAll('.msg-divider.open').forEach(d => { if (d !== div) d.classList.remove('open'); });
    div.classList.toggle('open');
  });

  return div;
}

async function handleDividerAction(divider, action) {
  divider.classList.remove('open');
  const msgIdx = divider.dataset.msgIdx !== undefined ? parseInt(divider.dataset.msgIdx) : undefined;

  if (action === 'copy-link') {
    const hash = sessionHash(currentSessionId, msgIdx !== undefined ? { msg: msgIdx } : undefined);
    const url = location.origin + location.pathname + '#' + hash;
    if (await copyText(url)) {
      const line = divider.querySelector('.msg-divider-line');
      if (line) {
        line.style.cssText = 'background:#6366f1;transition:none';
        setTimeout(() => { line.style.cssText = ''; }, 600);
      }
    } else {
      prompt('Copy this link:', url);
    }
    return;
  }

  if (!currentSessionId || msgIdx === undefined) return;

  try {
    if (action === 'fork') {
      const result = await callTool('session_edit', { action: 'fork', sessionId: currentSessionId, msgIndex: msgIdx });
      if (result?.newSessionId) {
        await openSession(result.newSessionId);
        refreshSessions();
      }
    } else if (action === 'cut') {
      if (!confirm('Delete all messages from this point forward?')) return;
      await callTool('session_edit', { action: 'cut', sessionId: currentSessionId, msgIndex: msgIdx });
      const session = await apiGetSession(currentSessionId);
      if (session) renderSession(session);
    } else if (action === 'split') {
      if (!confirm('Split session at this point? Messages before will be moved to a new session.')) return;
      const result = await callTool('session_edit', { action: 'split', sessionId: currentSessionId, msgIndex: msgIdx });
      // `deferred` is the running turn's own session; this endpoint runs outside any turn (a stub
      // ctx.session), so the edit is always applied inline here and the ids are present.
      if (result && 'newSessionId' in result) {
        // Navigate to the current (trimmed) session
        await openSession(result.currentSessionId);
        refreshSessions();
      }
    } else if (action === 'compact') {
      if (!confirm('Strip thinking blocks and tool calls from messages before this point?')) return;
      await callTool('session_edit', { action: 'compact', sessionId: currentSessionId, msgIndex: msgIdx });
      const session = await apiGetSession(currentSessionId);
      if (session) renderSession(session);
    } else if (action === 'summarise') {
      // The provider is the one selected above the composer: summarising with the model you are talking
      // to is the sane default, and it is REQUIRED here — this endpoint builds a session-less tool context
      // with no provider on it, so the tool has nothing to fall back to (unlike a call made inside a turn).
      const provider = providerSel.value;
      if (!provider) { alert('Choose a provider above the message box first — summarising needs a model to write the summary.'); return; }
      if (!confirm(
        'Summarise every message before this point?\n\n'
        + provider + ' rewrites them as a two-part hand-off: what you wanted, and what is known now. '
        + 'The originals are not deleted — they are kept in a collapsed marker the model never sees, so a '
        + 'later summarise still reads the real history.\n\nThis takes a few seconds.')) return;
      const line = divider.querySelector('.msg-divider-line');
      line?.classList.add('working');
      try {
        await callTool('session_edit', { action: 'summarise', sessionId: currentSessionId, msgIndex: msgIdx, provider });
        const session = await apiGetSession(currentSessionId);
        if (session) renderSession(session);
      } finally {
        // renderSession replaces the dividers, so this only matters on the failure path — where the line
        // must stop pulsing, or it advertises work that is no longer happening.
        line?.classList.remove('working');
      }
    }
  } catch (e) {
    if (String(e).includes('404')) {
      showEditSessionBanner();
    } else {
      alert(action + ' failed: ' + e.message);
    }
  }
}

// A user bubble knows which stored message it came from, which is what makes it editable. Marked here
// rather than in makeBubble because the index arrives from three places (a reload, a live submission's
// divider index, the `done` back-fill) and the title is the only affordance the bubble has.
function markEditable(bubble, msgIdx) {
  if (msgIdx === undefined) return;
  bubble.dataset.msgIdx = msgIdx;
  bubble.title = 'Double-click to edit and resend';
}

// Edit a committed user turn in place and send it again. Replaces the rendered markdown with a plain
// textarea over the stored text — the bubble shows `md()` output, so the source has to come from the
// session, not the DOM. Only the human blocks are offered: robo blocks were injected by hooks (a
// `contextual` trigger) and will be injected afresh by the new turn, so carrying them would double them.
async function editUserTurn(bubble) {
  if (bubble.querySelector('.bubble-editor')) return;
  const msgIdx = bubble.dataset.msgIdx !== undefined ? parseInt(bubble.dataset.msgIdx) : undefined;
  if (!currentSessionId || msgIdx === undefined) return;
  if (sending) { alert('Wait for the running turn to finish (or stop it) before editing a message.'); return; }
  const session = await apiGetSession(currentSessionId);
  const msg = session?.messages[msgIdx];
  const human = msg?.role === 'user'
    ? msg.content.filter(c => c.origin !== 'robo' && ((c.type === 'text' && c.text) || c.type === 'file-ref'))
    : [];
  if (!human.length) { alert('There is no user message here to edit.'); return; }
  const text  = human.filter(c => c.type === 'text').map(c => c.text).join('\n');
  // A `file-ref` survives the cut — session media is scoped to the session, not the message — so
  // attachments go back by reference, unedited.
  const media = human.filter(c => c.type === 'file-ref');

  const body = bubble.querySelector('.md-body');
  const editor = document.createElement('div');
  editor.className = 'bubble-editor';
  const area = document.createElement('textarea');
  area.className = 'bubble-edit-text';
  area.value = text;
  const actions = document.createElement('div');
  actions.className = 'bubble-edit-actions';
  const note = document.createElement('span');
  note.className = 'bubble-edit-note';
  note.textContent = 'Resending deletes this message and everything after it.';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'bubble-edit-btn';
  cancel.textContent = 'Cancel';
  const send = document.createElement('button');
  send.type = 'button';
  send.className = 'bubble-edit-btn primary';
  send.textContent = 'Resend';
  actions.append(note, cancel, send);
  editor.append(area, actions);

  const close = () => { editor.remove(); if (body) body.style.display = ''; bubble.classList.remove('editing'); };
  cancel.addEventListener('click', close);
  send.addEventListener('click', () => void resendEdited(msgIdx, area.value, media, send));
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    // Same convention as the composer: plain Enter is a newline, Ctrl/Cmd+Enter sends.
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void resendEdited(msgIdx, area.value, media, send); }
  });

  if (body) body.style.display = 'none';
  bubble.classList.add('editing');
  bubble.appendChild(editor);
  area.style.height = Math.min(area.scrollHeight || 0, 320) + 'px';
  area.focus();
  area.setSelectionRange(area.value.length, area.value.length);
}

// Cut the session at this turn and submit the edited content as a fresh one. renderSession redraws from
// the cut session, which drops the editor with the bubble it was in.
async function resendEdited(msgIdx, text, media, btn) {
  const content = [...(text.trim() ? [{ type: 'text', text }] : []), ...media];
  if (!content.length) { alert('Nothing to send — the message is empty.'); return; }
  btn.disabled = true;
  try {
    await callTool('session_edit', { action: 'cut', sessionId: currentSessionId, msgIndex: msgIdx });
  } catch (e) {
    btn.disabled = false;
    if (String(e).includes('404')) showEditSessionBanner(); else alert('edit failed: ' + e.message);
    return;
  }
  const cut = await apiGetSession(currentSessionId);
  if (cut) renderSession(cut);
  await submit(content, false);
}

function showEditSessionBanner() {
  if (document.getElementById('edit-session-banner')) return;
  const banner = document.createElement('div');
  banner.id = 'edit-session-banner';
  banner.className = 'plugin-prompt-banner';
  banner.style.display = 'flex';
  const span = document.createElement('span');
  span.textContent = 'edit-session plugin not loaded — Cut, Fork, Split, Compact, Summarise and editing a sent message are unavailable.';
  banner.appendChild(span);
  const btn = document.createElement('button');
  btn.textContent = 'Install edit-session';
  btn.onclick = () => {
    banner.remove();
    submit('Add the plugin named exactly @matatbread/matbot-edit-session, which enables Cut, Fork, Split, and Compact. First run the plugin discover_local action to check whether it is already available locally and add it from there; only if it is not found locally, install it from npm or github by that exact package name. Do not guess or try other name variations.');
  };
  banner.appendChild(btn);
  const inputArea = document.getElementById('input-area');
  inputArea?.parentElement?.insertBefore(banner, inputArea);
}

function flashMessage(el) {
  if (!el) return;
  el.classList.remove('msg-nav-flash');
  void el.offsetWidth; // force reflow to restart animation if already flashing
  el.classList.add('msg-nav-flash');
  setTimeout(() => el.classList.remove('msg-nav-flash'), 1200);
}

function scrollToMsgIdx(msgIdx) {
  // rAF defers until after the browser has laid out the newly-rendered messages.
  requestAnimationFrame(() => {
    const divider = messagesEl.querySelector(`.msg-divider[data-msg-idx="${msgIdx}"]`);
    const target = divider?.nextElementSibling;
    if (!target) return;
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
    flashMessage(target);
  });
}

// anchorAfter: insert the wrap immediately after this node (its turn's user bubble) rather than at
// the container tail. Live, several submissions can be queued — and their user bubbles drawn — before
// any response streams; appending each response at the tail would group all bubbles then all
// responses. Anchoring each turn's wrap to its own user bubble keeps responses interleaved, matching
// the reload (renderSession) order. A joined in-progress turn has no user bubble (it's in committed
// history); passing nothing falls back to tail-append, which is correct there.
function createAssistantWrap(labelText, anchorAfter, container = messagesEl) {
  messagesEl.querySelector('.empty-state')?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'message assistant';
  // Not sure we like the label in the UI — it takes up space and is redundant with the robot badge. Keep it commented out for now.
  // const label = document.createElement('div');
  // label.className = 'msg-label';
  // label.textContent = labelText || 'assistant';
  // wrap.appendChild(label);
  wrap.appendChild(makeCopyBtn());
  // The bubble's own parent, not messagesEl: a parallel turn's bubble lives in its pane and its wrap
  // belongs beside it there. A detached bubble (never appended, or already removed) has no parent and
  // falls through to the container, as it did when this tested for messagesEl explicitly.
  if (anchorAfter?.parentNode) {
    anchorAfter.parentNode.insertBefore(wrap, anchorAfter.nextSibling);
  } else {
    container.appendChild(wrap);
  }
  return wrap;
}

// Render marker blocks as centered cross-thread notices. Markers are opaque to the LLM; the UI
// is free to interpret known creators. Unknown creators get a generic, non-navigating chip.
function appendMarker(content, traceId) {
  const into = (traceId ? parallelPanes.get(traceId)?.querySelector('.parallel-body') : null) ?? messagesEl;
  messagesEl.querySelector('.empty-state')?.remove();
  for (const part of content) {
    if (part.type !== 'marker') continue;
    // A retraction supersedes the turn's original response: drop that response from the live view so
    // the thread matches what a refresh shows (the original is popped from the session and survives
    // only inside this marker). Idempotent — a no-op on reload, where the original was never rendered
    // (renderSession doesn't tag assistant wraps with a traceId).
    if (part.creator === 'matbot-retraction' && traceId) {
      messagesEl.querySelectorAll(`.message.assistant[data-trace="${traceId}"]`).forEach(el => el.remove());
    }
    const el = renderMarker(part);
    // Not `data-trace`, which a retraction reads as the turn's response: this is so a detach can find what
    // the turn drew (`detachToPane`).
    if (traceId) el.dataset.markerTrace = traceId;
    into.appendChild(el);
  }
}

function renderMarker(part) {
  const note = document.createElement('div');
  note.className = 'marker-note';
  const data = part.data || {};

  const EDIT_SESSION_RELATIONS = {
    'continued-in': { icon: '↪', text: 'Conversation continued in another thread' },
    'split-from':   { icon: '↩', text: 'Earlier messages split to another thread' },
    'forked-from':  { icon: '⎇', text: 'Forked from another thread' },
  };
  const rel = EDIT_SESSION_RELATIONS[data.relation];
  if (part.creator === '@matatbread/matbot-edit-session' && data.peerSessionId && rel) {
    const icon = document.createElement('span');
    icon.className = 'marker-icon';
    icon.textContent = rel.icon;
    note.appendChild(icon);
    const text = document.createElement('span');
    text.textContent = rel.text;
    note.appendChild(text);
    const link = document.createElement('a');
    const hasTarget = typeof data.targetMsg === 'number';
    link.href = '#' + sessionHash(data.peerSessionId, hasTarget ? { msg: data.targetMsg } : undefined);
    link.textContent = 'Open →';
    link.addEventListener('click', (e) => { e.preventDefault(); openSession(data.peerSessionId, hasTarget ? data.targetMsg : undefined); });
    note.appendChild(link);
    // A session shared in appears in the viewer's profile, but its fork or split is a separate session that
    // was made in the owner's, and is visible here only if it was shared too. Offer the link only if it is:
    // pointing at the owner's profile instead would send the viewer somewhere that need not be theirs.
    if (currentSessionSharedIn) {
      link.hidden = true;
      void apiGetSession(data.peerSessionId).then(peer => {
        if (peer) { link.hidden = false; return; }
        const unshared = document.createElement('span');
        unshared.textContent = '(not shared with you)';
        link.replaceWith(unshared);
      });
    }
    return note;
  }

  // A retract-and-rerun: show a collapsed, thinking-styled block titled "Retraction" holding ONLY the
  // final text of the superseded response (no thinking/tool blocks). The response itself was removed
  // from the thread (see appendMarker), so this is the sole, de-emphasised trace of what was said.
  if (part.creator === 'matbot-retraction') {
    const retracted = Array.isArray(data.retracted) ? data.retracted : [];
    const text = retracted
      .flatMap(m => (m.content || []).filter(c => c.type === 'text').map(c => c.text))
      .join('\n\n').trim();
    const wrap = document.createElement('div');
    wrap.className = 'message assistant marker-block retraction';
    const { details, content: body } = makeThinkingBlock('↩️ Retraction', false);
    details.classList.add('retraction-block');
    body.classList.add('md-body');
    body.style.whiteSpace = 'normal';   // thinking-content defaults to pre-wrap; rendered markdown needs normal flow
    body.innerHTML = md(text || '_(no text content)_');
    wrap.appendChild(details);
    return wrap;
  }

  // A turn's work between its request and its conclusion (`resultDetail: 'conclusion'`), folded away:
  // drawn collapsed, as the thinking-styled block a retraction is, and opened to read its steps.
  if (part.creator === 'matbot-trail') {
    const msgs  = Array.isArray(data.messages) ? data.messages : [];
    const calls = msgs.reduce((n, m) => n + (m.content || []).filter(c => c.type === 'tool-call').length, 0);
    const wrap  = document.createElement('div');
    wrap.className = 'message assistant marker-block trail';
    const why   = typeof data.reason === 'string' && data.reason ? ` · ${data.reason}` : '';
    const { details, content: body } = makeThinkingBlock(`🧾 Working — ${calls} tool call${calls === 1 ? '' : 's'}${why}`, false);
    details.classList.add('trail-block');
    body.style.whiteSpace = 'normal';
    for (const m of msgs) {
      if (m.role === 'assistant') { renderContentParts(body, m.content || []); continue; }
      if (m.role !== 'tool') continue;
      // A result joins its call, which is in this block, not yet in the thread renderContentParts searches.
      for (const c of m.content || []) {
        if (c.type !== 'tool-result') continue;
        const block = c.id ? body.querySelector(`[data-call-id="${CSS.escape(c.id)}"]`) : null;
        (block ?? body).appendChild(makeToolResultBlock(c.result, c.isError));
      }
    }
    wrap.appendChild(details);
    return wrap;
  }

  // A hook threw and was skipped — surface it as a warning so a misconfigured hook (e.g. a provider
  // with an unresolved secret) is visible rather than silently degrading.
  if (part.creator === 'matbot-hooks') {
    note.classList.add('marker-warn');
    const icon = document.createElement('span');
    icon.className = 'marker-icon';
    icon.textContent = '⚠️';
    note.appendChild(icon);
    const text = document.createElement('span');
    const who = data.pluginName ? ` (${data.pluginName})` : '';
    text.textContent = `A ${data.channel || 'hook'} hook${who} failed and was skipped: ${data.message || 'unknown error'}`;
    note.appendChild(text);
    return note;
  }

  // Everything else: render like a tool block — a collapsible whose title is the creator and whose
  // body is the marker's JSON data. Generic, so any creator (remember_fact, triggers, future ones)
  // gets a useful surface with no per-creator UI. Wrapped in an assistant-style container so it
  // inherits the same width/alignment a tool block has *inside a turn* — a bare .tool-block dropped
  // at the message-list top level full-bleeds and its overflow:hidden clips the content. The
  // `marker-block` class on the wrapper makes it easy to restyle or suppress later.
  const wrap = document.createElement('div');
  wrap.className = 'message assistant marker-block';
  const det = document.createElement('details');
  det.className = 'tool-block';
  const sum = document.createElement('summary');
  sum.className = 'tool-header';
  sum.textContent = String.fromCodePoint(0x1F4CC) + ' ' + part.creator;
  det.appendChild(sum);
  const pre = document.createElement('pre');
  pre.className = 'tool-args';
  pre.textContent = JSON.stringify(data, null, 2);
  det.appendChild(pre);
  wrap.appendChild(det);
  return wrap;
}

// Populate a wrapper from historical message content parts
function renderContentParts(wrap, content) {
  for (const part of content) {
    switch (part.type) {
      case 'text': {
        if (!part.text) break;
        const div = document.createElement('div');
        div.className = 'msg-text md-body';
        div.innerHTML = md(part.text);
        wrap.appendChild(div);
        break;
      }
      case 'thinking': {
        const { details, content: c } = makeThinkingBlock('\ud83d\udcad Thinking', false);
        c.textContent = part.thinking || '';
        wrap.appendChild(details);
        break;
      }
      case 'reasoning': {
        const { details, content: c } = makeThinkingBlock('\ud83d\udcad Reasoning', false);
        c.textContent = part.reasoning || '';
        wrap.appendChild(details);
        break;
      }
      case 'redacted-thinking': {
        const div = document.createElement('div');
        div.className = 'thinking-redacted';
        div.textContent = '\ud83d\udcad Thinking (redacted)';
        wrap.appendChild(div);
        break;
      }
      case 'tool-call':
        wrap.appendChild(makeToolBlock(part.name, part.input, part.id));
        break;
      case 'tool-result': {
        const toolBlock = part.id ? messagesEl.querySelector('[data-call-id="' + part.id + '"]') : null;
        if (toolBlock) {
          toolBlock.appendChild(makeToolResultBlock(part.result, part.isError));
        } else {
          wrap.appendChild(makeToolResultBlock(part.result, part.isError));
        }
        break;
      }
      case 'refusal': {
        const div = document.createElement('div');
        div.className = 'msg-refusal';
        div.textContent = part.text;
        wrap.appendChild(div);
        break;
      }
      case 'form': {
        const block = document.createElement('div');
        block.className = 'form-block';
        const inputs = {};
        for (const field of part.fields) {
          const labelEl = document.createElement('div');
          labelEl.className = 'form-field-label';
          labelEl.textContent = field.label;
          block.appendChild(labelEl);
          if (field.type === 'select') {
            const sel = document.createElement('select');
            sel.className = 'form-select';
            sel.name = field.name;
            // An option is a bare string (value === label) or a { value, label } pair: render the
            // label, submit the value. A caller that branches on the answer compares values, never the
            // prose it rendered — see FormOption in plugin-api.
            for (const opt of field.options ?? []) {
              const o = document.createElement('option');
              o.value       = typeof opt === 'string' ? opt : opt.value;
              o.textContent = typeof opt === 'string' ? opt : opt.label;
              sel.appendChild(o);
            }
            if (field.default) sel.value = field.default;
            inputs[field.name] = sel;
            block.appendChild(sel);
          } else {
            const inp = document.createElement('input');
            inp.type = field.type === 'password' ? 'password' : 'text';
            inp.className = 'form-text-input';
            inp.name = field.name;
            inp.value = field.default ?? '';
            inputs[field.name] = inp;
            block.appendChild(inp);
          }
        }
        const actions = document.createElement('div');
        actions.className = 'form-actions';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'form-submit-btn';
        btn.textContent = part.submitLabel ?? 'Submit';
        btn.onclick = () => {
          const values = {};
          for (const [name, el] of Object.entries(inputs)) values[name] = el.value;
          btn.disabled = true;
          Object.values(inputs).forEach(el => { el.disabled = true; });
          block.closest('.message')?.remove();
          submitFormResponse(currentSessionId, values);
        };
        actions.appendChild(btn);
        block.appendChild(actions);
        wrap.appendChild(block);
        break;
      }
      default: {
        const div = document.createElement('div');
        div.className = 'msg-text';
        div.textContent = JSON.stringify(part);
        wrap.appendChild(div);
        break;
      }
    }
  }
}

// startIdx > 0 appends only messages from that index — used for incremental updates.
// origIdx (index in session.messages including system) is passed to dividers so
// the edit-session plugin tools can reference exact positions.
// One committed message, drawn as a reload draws it. Shared with `showAppended`, so a message arriving
// outside any turn looks exactly as it will after a refresh.
function renderStoredMessage(msg, origIdx) {
  if (msg.role === 'user') {
    // Stored history is pure committed messages; queued/pending items arrive via the live stream,
    // not from here. Split by block provenance: genuine user blocks → user bubble, robo blocks
    // (a hook-injected fragment) → agent-side robo bubble. A wholly-robo turn (followup resubmit)
    // is just one whose blocks are all robo.
    appendUserTurn(msg.content, origIdx, msg.traceId);
  } else if (msg.role === 'assistant') {
    const wrap = createAssistantWrap('assistant');
    if (msg.traceId) wrap.dataset.trace = msg.traceId;
    if (msg.id) wrap.dataset.msgId = msg.id;
    renderContentParts(wrap, msg.content);
  } else if (msg.role === 'tool') {
    // Results are attached to their matching .tool-block via data-call-id; no wrapper needed.
    const dummy = document.createDocumentFragment();
    renderContentParts(dummy, msg.content);
  } else if (msg.role === 'marker') {
    appendMarker(msg.content, msg.traceId);
  }
}

// Messages appended to the open conversation outside any turn — a background job's report. Announced
// after the write, so they are read back rather than carried. Skipped if already drawn: a reload that
// raced the announcement has them.
async function showAppended(sid, ids) {
  const session = await apiGetSession(sid);
  if (!session || sid !== currentSessionId) return;
  // An append lands where no turn is running, so a turn live here now started AFTER it: stored order has
  // the append first, but drawing it now would put it under that turn's live messages. Re-read instead.
  if ([...turnQueues.values()].some(q => !q.done)) { void resyncSession(sid); return; }
  let drew = false;
  session.messages.forEach((msg, i) => {
    if (!ids.includes(msg.id) || messagesEl.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)) return;
    renderStoredMessage(msg, i);
    drew = true;
  });
  if (drew) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderSession(session, startIdx, scrollTarget) {
  const allMsgs = session.messages;
  if (!startIdx) {
    if (!allMsgs.some(m => m.role !== 'system')) { showEmpty(); return; }
    messagesEl.innerHTML = '';
  }
  let nonSysCount = 0;
  for (let origIdx = 0; origIdx < allMsgs.length; origIdx++) {
    const msg = allMsgs[origIdx];
    if (msg.role === 'system') continue;
    const fi = nonSysCount++;
    if (startIdx && fi < startIdx) continue;
    renderStoredMessage(msg, origIdx);
  }
  applyTurnUsageBlocks(allMsgs);
  if (scrollTarget !== undefined) {
    const divider = messagesEl.querySelector(`.msg-divider[data-msg-idx="${scrollTarget}"]`);
    const target  = divider?.nextElementSibling;
    if (target) { target.scrollIntoView({ block: 'start', behavior: 'instant' }); flashMessage(target); return; }
  }
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ── Actions ───────────────────────────────────────────────────────────────────

// `origin` is who chose this session: 'user' (a click, a hash, a fork) counts as being shown to the
// reader at once; 'boot' is the UI opening something by itself, which dwells before it counts.
async function openSession(id, scrollTarget, origin = 'user') {
  closeSidebar();
  if (origin === 'boot') armDwell(id); else endDwell();
  currentSessionId = id;
  const ownerOf = sessionOwner(id);
  void refreshShareState(id, ownerOf);
  // A dwelling session keeps its dot: it has not been read yet, and clearing it here is what hid the
  // one indicator worth having.
  if (origin !== 'boot') sessionListEl.querySelector('[data-sid="' + id + '"]')?.classList.remove('unread');
  location.hash = sessionHash(id);
  void refreshSessions();
  // The owner is needed before rendering, not just for the badge: a shared-in session's markers link to
  // its forks and splits, which were not necessarily shared with it.
  const busyRead = refreshBusy(id);
  const [session, owner] = await Promise.all([apiGetSession(id), ownerOf]);
  currentSessionSharedIn = owner !== null;
  if (session) {
    renderSession(session, undefined, scrollTarget);
    if (chatHeaderEl) chatTitleEl.textContent = session.title ?? '';
  }
  await busyRead;
  // One persistent stream for this session; it replays any in-progress turn and carries all future
  // turns. Renders happen via renderTurn() keyed by traceId.
  connectSessionStream(id);
  loadFiles();
  inputEl.focus();
}

// Shared: create a new session and navigate to it (used by click + hash).
async function handleNewSession() {
  closeSidebar();
  try {
    const { id } = await apiNewSession();
    currentSessionId = id;
    currentSessionSharedIn = false;
    void refreshShareState(id);
    location.hash = sessionHash(id);
    showEmpty();
    setBusyState(false); // a brand-new session is idle; clear any Stop carried over from the last view
    if (chatHeaderEl) chatTitleEl.textContent = '';
    await refreshSessions();
    inputEl.focus();
  } catch (e) {
    alert('New session failed: ' + e.message);
  }
}

// Left-click creates a new session in the current tab.
// Right-click / middle-click on the <a href="#new"> opens in a new tab naturally.
newBtn.addEventListener('click', async (e) => {
  if (e.button !== 0) return; // let right-click / middle-click open in new tab
  e.preventDefault();
  await handleNewSession();
});

// ── Form submission ───────────────────────────────────────────────────────────

async function submitFormResponse(sessionId, values) {
  if (!sessionId) return;
  // A form answer is just another submission; it renders over the persistent stream like any turn.
  await postSubmit(sessionId, { type: 'form-response', values });
}

// ── Send ──────────────────────────────────────────────────────────────────────

// ── Per-session event stream (one persistent connection; submits are fire-and-forget) ──────────
//
// A single GET /events/sessions/:id SSE carries ALL turns for the session. Events are demuxed by
// traceId into per-turn queues, each drained by renderTurn(). One connection per session (not per
// submission) is what keeps queued submits off the browser's ~6-socket-per-host limit — the cause
// of both the missing-queued-badge and the prompt-stall bugs.

let streamSessionId = null;       // session the persistent stream is bound to
let streamAc        = null;       // AbortController for the current stream
const turnQueues    = new Map();  // traceId -> { items, wake, done, started }
const parallelTraces = new Set(); // traceIds of parallel turns (see pushTurnEvent)

// Concat policy (the runner merges submissions queued behind a running turn into one turn, answered
// under the first/head submission's traceId). Mirror it in the UI: a submission that arrives while an
// earlier one is still queued-and-unanswered folds its text into that head bubble instead of getting
// its own turn — whose traceId the runner dropped, so it would never receive a response. activeBatchHead
// is the head's traceId; it resets the moment the head turn produces real output (its response has
// started, so the next submission begins a fresh batch). Tracked synchronously here — not via the DOM —
// so the refresh-replay, which delivers all pending `queued` events in one synchronous batch, folds
// correctly without racing the async bubble creation in renderTurn.
let activeBatchHead = null;   // { traceId, concat } | null — the open batch a follower may fold into
const foldedTraces  = new Set();

function queueFor(traceId) {
  let q = turnQueues.get(traceId);
  if (!q) { q = { items: [], wake: null, done: false, started: false }; turnQueues.set(traceId, q); }
  return q;
}

function wake(q) { if (q.wake) { const w = q.wake; q.wake = null; w(); } }

function pushTurnEvent(ev) {
  if (foldedTraces.has(ev.traceId)) return;   // a folded submission's later events (incl. cancelled) are noise

  // A parallel turn runs on a COPY of the session, so its terminal's `session` is that copy: noted here so
  // its renderer never redraws the page from it. Its write-back (`merged`) is handled here rather than
  // through the turn's queue, for two reasons: it can arrive in the same chunk as the terminal, before
  // the renderer has seen either, and by then that trace's queue may already be gone — a `merged` must
  // not spawn a renderer for a finished turn. Moving the pane's nodes is pure DOM keyed by traceId, so
  // it needs nothing the renderer holds. The note itself is dropped by the renderer's own stream once
  // it has handled the last event (`turnEvents`), never here.
  if (ev.type === 'parallel') parallelTraces.add(ev.traceId);
  if (ev.type === 'merged') { noteParallelMerge(ev.traceId, ev.into); return; }

  // Markers can arrive after a turn's terminal event (e.g. a followup hook's, emitted post-commit).
  // If the turn's queue is gone/finished, render directly rather than re-spawning a renderTurn for a
  // done traceId; otherwise let it flow through the queue so it renders inline at the right spot.
  if (ev.type === 'marker') {
    const q = turnQueues.get(ev.traceId);
    if (!q || q.done) { appendMarker(ev.content ?? [], ev.traceId); return; }
  }

  if (ev.type === 'queued') {
    // Fold a follower into the head only when BOTH the head and this submission are concat — mirroring
    // the runner, which absorbs consecutive concat submissions into the head's turn and treats any
    // non-concat (Ctrl+Enter / robo) submission as a boundary that runs as its own turn.
    if (activeBatchHead !== null && activeBatchHead.concat && ev.concatQueue === true && ev.traceId !== activeBatchHead.traceId) {
      const headQ = turnQueues.get(activeBatchHead.traceId);
      if (headQ && !headQ.done) {
        headQ.items.push({ ...ev, type: 'queued-append' });
        wake(headQ);
        foldedTraces.add(ev.traceId);
        return;
      }
    }
    // Only a head still waiting behind a running turn (queued > 0) can absorb later concat
    // submissions: it sits in the runner's queue long enough for them to land behind it. A head that
    // runs immediately (queued === 0) is dequeued and its batch sealed by pump *synchronously* — before
    // any follower's submit POST can reach the queue — so it never merges one. Opening a foldable batch
    // for it would fold a quickly-queued next message into its bubble even though the runner ran it as
    // its own separate turn (visible only as the live/reload mismatch this guards against).
    activeBatchHead = ev.queued > 0 ? { traceId: ev.traceId, concat: ev.concatQueue === true } : null;
  } else if (activeBatchHead !== null && ev.traceId === activeBatchHead.traceId) {
    activeBatchHead = null;   // head turn has started responding → next submission opens a new batch
  }

  const q = queueFor(ev.traceId);
  q.items.push(ev);
  if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error' || ev.type === 'cancelled') q.done = true;
  wake(q);
  // First time we see this traceId, spin up its renderer. Every turn — ours or one we joined —
  // is created here from the stream; there is no optimistic/pre-registered path to race against.
  if (!q.started) { q.started = true; void renderTurn(streamSessionId, ev.traceId); }
}

async function* turnEvents(traceId) {
  const q = queueFor(traceId);
  for (;;) {
    while (q.items.length) yield q.items.shift();
    if (q.done) {
      turnQueues.delete(traceId);
      // The pane is complete now that the terminal has been handled, so this is the other half of the
      // landing condition. Before dropping the parallel note — `tryLandParallel` is reached from here
      // and from `merged`, in either order.
      if (parallelTraces.has(traceId)) noteParallelEnd(traceId);
      parallelTraces.delete(traceId);
      return;
    }
    await new Promise(res => { q.wake = res; });
  }
}

// Re-read the conversation from the server and rebind its stream — what a page refresh does, without
// losing the page. Deliberately the same three steps openSession() takes (get + render + connect), and
// in the same order, so a resync is not a second way to reach this state: the stream's replay of the
// running turn lands on top of freshly-rendered committed history exactly as it does at open, and the
// `queued` event adopts the bubble history just drew rather than adding a second one.
async function resyncSession(sid) {
  if (sid !== currentSessionId) return;
  const busyRead = refreshBusy(sid);
  const session = await apiGetSession(sid);
  if (sid !== currentSessionId) return;          // navigated away while we were asking
  if (session) renderSession(session);
  await busyRead;
  connectSessionStream(sid);                     // aborts the stream this was called from
}

async function connectSessionStream(sid) {
  if (streamAc) streamAc.abort();
  streamAc = new AbortController();
  streamSessionId = sid;
  turnQueues.clear();
  parallelTraces.clear();
  clearParallelPanes();
  // The replay says again whether a detach is pending.
  setDetaching(null);
  activeBatchHead = null;
  foldedTraces.clear();
  const ac = streamAc;
  // The transport owns the wire (reconnect, parsing); we just demux each turn event. Switching
  // sessions aborts ac (above), which ends the prior stream.
  try {
    for await (const ev of T.sessionEvents(sid, ac.signal)) {
      if (ac.signal.aborted || sid !== currentSessionId) break;
      // A session-scoped side-channel, not a turn-render event (it carries no traceId): a parked
      // web_user_environment tool call asking us to evaluate an expression in the browser. Handle it
      // here, before the per-trace demux, and answer out-of-band. Fire-and-forget so the Worker never
      // stalls the stream; the tool call is parked server-side (with its own timeout) until answerEnv.
      if (ev.type === 'web-env-eval') {
        const callId = ev.callId;
        void runWebEnv(ev.expression).then(out => T.answerEnv(sid, { callId, ...out }));
        continue;
      }
      // The transport reconnected. Anything that happened while it was gone is unrecoverable from the
      // stream — it replays the RUNNING turn and nothing else — so a turn we still show as in flight may
      // have finished, committed, and left our loading dots up forever (the symptom being a turn that
      // "never completes" until you refresh). Committed history is the only source for that, so re-read
      // it. Guarded on there being an open turn: an idle session's reconnect needs no work.
      if (ev.type === 'stream-resumed') { if (turnQueues.size > 0) void resyncSession(sid); continue; }
      pushTurnEvent(ev);
    }
  } catch {
    /* aborted or stream torn down */
  }
}

// ── Composer attachments ─────────────────────────────────────────────────────
//
// Attachments are held here as base64 and posted BY VALUE inside the submit body; the runner's own
// boundary rewrite turns each into a `file-ref` before anything is enqueued. No upload-first leg, and
// deliberately so: the web client creates its session lazily on first send, so uploading in advance
// would need either a draft key or an eagerly-created session that is abandoned when the user thinks
// better of it. This way the one ingestion path is the same one Telegram uses, where bytes arrive with
// the message and there is no upload leg to have.
//
// Client-side caps mirror the server's so the common mistake is caught before a pointless round trip;
// the server still enforces them, since a client's limits are a courtesy, not a control. Keep the
// per-file number equal to core's MEDIA_RESIDENCY_BYTES: a file bigger than the outgoing-copy window
// can never be shown to the model, so accepting one here only defers the refusal.
const MAX_ATTACH_BYTES  = 8 * 1024 * 1024;
const MAX_SESSION_BYTES = 50 * 1024 * 1024;

/** @type {{ name: string, mimeType: string, data: string, size: number, url: string }[]} */
let attachments = [];

const attachmentsEl = document.getElementById('attachments');
const attachBtn     = document.getElementById('attach-btn');
const attachInput   = document.getElementById('attach-input');

// Which inline arm this becomes on the wire, or null for a type that must not be sent at all. Mirrors
// core's `armFor`: anything not image/* or audio/* is a document, which the converters degrade per
// provider rather than dropping — which is why only image/* is gated. A provider TRIES to decode
// whatever the image arm carries and 400s on what it cannot, and by then the ref is in history.
const DECODABLE_IMAGE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
function attachArm(mimeType) {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  if (base.startsWith('image/')) return DECODABLE_IMAGE.has(base) ? 'image' : null;
  if (base.startsWith('audio/')) return 'audio';
  return 'document';
}

// A file the OS could not type arrives with an empty `file.type` — ".yaml" and ".toml" on most installs,
// and whatever the user's mime database happens to be missing. The model does not depend on this table:
// text is recognised by content on its way there. The type is what the file is stored and served under, so
// a common text file opened from its chip displays rather than downloads. Text types only; a wrong guess at
// a binary's 400s an image.
const TEXT_EXT = {
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.txt': 'text/plain',
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.log': 'text/plain',
  '.json': 'application/json', '.ndjson': 'application/x-ndjson', '.jsonl': 'application/x-ndjson',
  '.yaml': 'application/yaml', '.yml': 'application/yaml', '.toml': 'application/toml',
  '.xml': 'application/xml', '.ini': 'text/plain', '.cfg': 'text/plain', '.conf': 'text/plain',
  '.sql': 'application/sql', '.html': 'text/html', '.css': 'text/css',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain', '.py': 'text/plain',
  '.sh': 'text/plain', '.rs': 'text/plain', '.go': 'text/plain', '.c': 'text/plain', '.h': 'text/plain',
};
function typeOf(file) {
  if (file.type) return file.type;
  const dot = file.name.lastIndexOf('.');
  return (dot !== -1 ? TEXT_EXT[file.name.slice(dot).toLowerCase()] : undefined) ?? 'application/octet-stream';
}

let attachErrorTimer;
function showAttachError(msg) {
  let el = document.querySelector('.attach-error');
  if (!el) {
    el = document.createElement('div');
    el.className = 'attach-error';
    attachmentsEl.parentNode.insertBefore(el, attachmentsEl);
  }
  el.textContent = msg;
  clearTimeout(attachErrorTimer);
  attachErrorTimer = setTimeout(() => el.remove(), 8000);
}

function renderAttachments() {
  attachmentsEl.replaceChildren();
  attachmentsEl.hidden = attachments.length === 0;
  for (const a of attachments) {
    const chip = document.createElement('div');
    chip.className = 'attach-chip';
    if (a.mimeType.startsWith('image/')) {
      const img = document.createElement('img');
      img.src = a.url; img.alt = a.name;
      chip.appendChild(img);
    } else {
      const glyph = document.createElement('span');
      glyph.className = 'attach-glyph';
      glyph.textContent = a.mimeType.startsWith('audio/') ? '🔊' : '📄';
      chip.appendChild(glyph);
    }
    const name = document.createElement('span');
    name.className = 'attach-name'; name.textContent = a.name; name.title = a.name;
    const size = document.createElement('span');
    size.className = 'attach-size'; size.textContent = formatSize(a.size);
    const rm = document.createElement('button');
    rm.type = 'button'; rm.textContent = '×'; rm.title = 'Remove';
    rm.onclick = () => {
      URL.revokeObjectURL(a.url);
      attachments = attachments.filter(x => x !== a);
      renderAttachments();
    };
    chip.append(name, size, rm);
    attachmentsEl.appendChild(chip);
  }
}

function clearAttachments() {
  for (const a of attachments) URL.revokeObjectURL(a.url);
  attachments = [];
  renderAttachments();
}

async function addAttachments(fileList) {
  if (composerReadOnly) return;
  for (const file of Array.from(fileList)) {
    if (file.size > MAX_ATTACH_BYTES) {
      showAttachError(`"${file.name}" is ${formatSize(file.size)}, over the ${formatSize(MAX_ATTACH_BYTES)} per-file limit.`);
      continue;
    }
    const staged = attachments.reduce((n, a) => n + a.size, 0);
    if (staged + file.size > MAX_SESSION_BYTES) {
      showAttachError(`Attaching "${file.name}" would take this message over the ${formatSize(MAX_SESSION_BYTES)} media limit.`);
      continue;
    }
    // The third mirrored refusal. `accept` on the picker covers the common case (and is what makes iOS
    // transcode a camera-roll photo to JPEG rather than handing over HEIC), but drag and paste bypass it
    // entirely — and the round trip this saves is the whole file.
    const mime = typeOf(file);
    if (attachArm(mime) === null) {
      showAttachError(`"${file.name}" is ${mime}, which no model can read. Convert it to PNG or JPEG first.`);
      continue;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const CHUNK = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += CHUNK) bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    attachments.push({
      name:     file.name,
      mimeType: mime,
      data:     btoa(bin),
      size:     file.size,
      url:      URL.createObjectURL(file),
    });
  }
  renderAttachments();
  inputEl.focus();
}

// Read the input box and submit it. The single entry point for *typed* messages; canned/programmatic
// messages (plugin install banners, etc.) call submit() directly so they aren't gated by the input.
// concat = true (Shift+Enter / send button): fold into the running turn's batch — fastest way to
// add more context. concat = false (Ctrl+Enter): a distinct queued turn, run in order — use when the
// next ask depends on this one's tools/state (e.g. install a plugin, then use it).
async function sendMessage(concat = true, mode = currentSteerMode()) {
  if (composerReadOnly) return;                          // shared-in session: writes are rejected by the backend
  const text = inputEl.value.trim();
  // An attachment on its own IS a submission — "what is this?" is often the photo alone.
  if (!text && attachments.length === 0) return;
  const content = [
    ...(text ? [{ type: 'text', text }] : []),
    ...attachments.map(a => ({ type: attachArm(a.mimeType), data: a.data, mimeType: a.mimeType, name: a.name })),
  ];
  inputEl.value = '';
  inputEl.style.height = 'auto';
  // Cleared before the await, not after: the post can take seconds with bytes on it, and leaving the
  // chips up invites a second send of the same files.
  const sent = attachments;
  attachments = [];
  renderAttachments();
  const ok = await submit(content, concat, mode);
  if (ok) {
    for (const a of sent) URL.revokeObjectURL(a.url);
  } else if (sent.length) {
    // A refused submission (over a limit, no media store, a dead socket) never reached a turn — put the
    // files back rather than making the user find them again. The text is already surfaced inline by
    // showSubmitError, so only the attachments need restoring.
    attachments = [...sent, ...attachments];
    renderAttachments();
  }
}

// Submit typed content to the current session, fire-and-forget. The server enqueues it and the
// turn (its 'queued' user bubble + response) renders entirely over the persistent stream — there's
// no optimistic rendering here, so there's a single source of truth.
// concat defaults false: robo/programmatic submits (plugin install/remove banners, etc.) must each be
// their own ordered turn — one's tools/state are a precondition for the next ("add plugin X" then "use
// X", X only visible to a later turn). The human path passes its choice explicitly via sendMessage.
async function submit(content, concat = false, mode = currentSteerMode()) {
  const provider = providerSel.value;
  // An array submission is empty when it has no blocks — `!content` only catches the string case.
  if (!provider || !content || (Array.isArray(content) && content.length === 0)) return;
  if (!currentSessionId) {
    const { id } = await apiNewSession();
    currentSessionId = id;
    updateHeaderBtns();
  }
  // Ensure the persistent event stream is bound to this session before we enqueue, so the turn's
  // events have a consumer (covers the just-created session and the "New session" button path).
  if (streamSessionId !== currentSessionId) connectSessionStream(currentSessionId);
  return postSubmit(currentSessionId, content, concat, mode);
}

// POST a submission and return. The user bubble + response arrive on the stream as a 'queued' event
// then turn events. Only *failures* are surfaced here (the stream can't, since no turn was created):
// a timeout (incl. the socket-exhaustion stall that never errors on its own), network error, or
// non-2xx is shown inline so the message is never silently lost.
async function postSubmit(sid, content, concat = false, mode = currentSteerMode()) {
  const provider = providerSel.value;
  if (!provider) return false;
  try {
    await T.submit(sid, { content, provider, concatQueue: concat, mode });
    return true;
  } catch (e) {
    showSubmitError(content, e.name === 'TimeoutError' ? 'submit timed out (no response)' : (e.message || String(e)));
    return false;
  }
}

// The submission never reached a turn, so show what was typed plus the failure, inline.
function showSubmitError(content, msg) {
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      : '';
  if (text) appendUserBubble(text);
  const div = document.createElement('div');
  div.className = 'msg-error';
  div.textContent = 'send failed: ' + msg;
  messagesEl.appendChild(div);
}

// A prompt can open while the person is typing, and a key already on its way — Space or Enter pressed just
// before it appeared — lands on whatever the prompt focused. Focusing an answer button turned that into an
// answer nobody gave: a silent deny, found only as a permission missing later. So a prompt with buttons
// focuses itself instead (announced, Escape cancels, Tab reaches the buttons by choice), and input reaching
// it in its first moments is dropped, with the key-up of any key pressed then. Escape is the × — a cancel,
// which a permission gate reads as a refusal — never an answer, and does nothing where there is no ×.
const PROMPT_SETTLE_MS = 300;
let promptSeq = 0;
function focusPromptSafely(block, question, cancelBtn) {
  block.tabIndex = -1;
  block.setAttribute('role', 'alertdialog');
  question.id = `prompt-q-${++promptSeq}`;
  block.setAttribute('aria-labelledby', question.id);
  const openedAt = performance.now();
  const settling = () => performance.now() - openedAt < PROMPT_SETTLE_MS;
  const held = new Set();
  const swallow = e => { e.preventDefault(); e.stopPropagation(); };
  for (const type of ['keydown', 'keypress', 'click']) block.addEventListener(type, e => {
    if (!settling()) return;
    if (type === 'keydown') held.add(e.code);
    swallow(e);
  }, true);
  block.addEventListener('keyup', e => { if (held.delete(e.code) || settling()) swallow(e); }, true);
  block.addEventListener('keydown', e => {
    if (e.key === 'Escape' && cancelBtn && !cancelBtn.disabled) { e.preventDefault(); cancelBtn.click(); }
  });
  block.focus();
}

// Render one turn by draining its event queue, keyed by traceId. The user bubble is created from
// the 'queued' event (so it lands in the live delta in stream order); the assistant wrap + loading
// dots are created lazily on first activity. A turn we merely joined (the in-progress run, replayed
// on connect) gets no 'queued' — its user message is already in committed/stored history.
async function renderTurn(sid, traceId) {
  /** @type {Element} */
  let userBubble = null;   // set by the 'queued' event when this turn is a fresh submission
  let userBubbleText = ''; // raw markdown of the bubble; grows as concat'd submissions fold in
  /** @type {Element} */
  let turnWrap   = null;   // assistant wrap, created lazily
  /** @type {Element} */
  let loadingEl  = null;
  let started    = false;
  // The turn's outstanding interactive prompt, if any: `{ dismiss }`. The dialog is drawn in every
  // browser attached to the session but answered in only one, so the others are retired by the
  // server's `prompt-resolved`. Cleared as soon as it settles here, so our own answer's echo is a no-op.
  // One at a time: the server queues a turn's concurrent prompts and shows the next once this settles.
  /** @type {{ promptId?: string, dismiss: () => void }} */
  let livePrompt = null;

  // First visible activity for this turn: drop the queued egg-timer and create the assistant wrap
  // with loading dots. Idempotent.
  function markStarted() {
    if (started) return;
    started = true;
    if (userBubble) userBubble.classList.remove('pending');
    turnWrap = parallelTraces.has(traceId)
      ? createAssistantWrap('assistant', userBubble, paneBody(traceId))
      : createAssistantWrap('assistant', userBubble);
    turnWrap.dataset.trace = traceId;   // so a retraction marker for this turn can drop this wrap live
    loadingEl = document.createElement('div');
    loadingEl.className = 'msg-loading';
    turnWrap.appendChild(loadingEl);
    // The dots sit below the just-appended user bubble, so the bubble's own scroll-to-bottom (which
    // ran before the dots existed) left them under the fold. Re-pin to the bottom now they're in the DOM.
    scrollMessagesToBottom();
  }
  function removeLoading() { markStarted(); if (loadingEl) { loadingEl.remove(); loadingEl = null; } }

  // Per-turn streaming state
  /** @type {Element} */
  let textEl          = null;
  let textAccum       = '';
  let textElFinalised = false;
  // "a .msg-text exists in this wrap" — what the scroll guards below ask. `textEl` cannot answer it
  // (finalisation nulls the handle while the node stays), and a querySelector per delta was the
  // question asked hundreds of times a turn.
  let hasText         = false;
  let thinkingContent = null;
  let thinkingAccum   = '';
  /** @type {{ el: Element, label: Element, bar: HTMLElement }} */
  let progress        = null;
  let currentTool     = null;
  let providerToolPending = false;


  function getOrMakeTextEl() {
    markStarted();
    if (!textEl) {
      textEl = document.createElement('div');
      textEl.className = 'msg-text md-body';
      turnWrap.appendChild(textEl);
      hasText = true;
    }
    return textEl;
  }

  // Called on the first content event of each turn.  Scrolls the
  // assistant message wrapper to the top of the messages viewport so
  // the user can read the output from the beginning.  Honours the
  // 10-second suppression window set by manual user scrolling.
  // `el` is passed rather than read from `textEl`, which a deferred frame may find already nulled
  // by the next tool call's finalisation.
  function scrollToOutputStart(el) {
    if (isScrollSuppressed()) return;
    programmaticScrollTo(() => {
      // While the text block fits within the viewport, scroll its bottom
      // into view so the user sees the message filling in from the bottom.
      // Once the content is taller than the container, stop scrolling so
      // the user can read from the top without it being pushed away.
      if (el && el.offsetHeight <= availContentHeight()) {
        el.scrollIntoView({ block: 'end', behavior: 'instant' });
      }
      updateScrollDownButton();
    });
  }

  try {
    for await (const ev of turnEvents(traceId)) {
      // Provider progress describes the wait before anything else happens, so whatever comes next ends it.
      if (progress && ev.type !== 'progress') { progress.el.remove(); progress = null; }
      switch (ev.type) {
        case 'progress': {
          // Above the loading dots, not instead of them: a full bar still has an answer to wait for.
          markStarted();
          if (!progress) {
            const el    = document.createElement('div');
            const label = document.createElement('div');
            const track = document.createElement('div');
            const bar   = document.createElement('div');
            el.className = 'msg-progress';
            track.className = 'msg-progress-track';
            bar.className = 'msg-progress-bar';
            track.appendChild(bar);
            el.append(label, track);
            turnWrap.insertBefore(el, loadingEl);
            progress = { el, label, bar };
          }
          const pct = Math.max(0, Math.min(100, ev.pct));
          progress.label.textContent = (ev.message ?? 'Preparing') + ' — ' + pct + '%';
          progress.bar.style.width = pct + '%';
          break;
        }

        case 'queued': {
          // The submission itself, delivered on the stream. Render its user bubble here (in delta
          // order). queued > 0 ⇒ it's waiting behind a running turn → float the egg-timer; queued
          // === 0 ⇒ it runs immediately → show loading dots. A content event later promotes it.
          if (!userBubble) {
            const text  = (ev.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
            const media = liveMedia(ev.content);
            // Adopt an already-rendered bubble for this turn rather than draw a second one: on reload /
            // navigate-back the running turn's user message is in committed history (renderSession drew
            // it, tagged with traceId), and the server now also seeds this turn's replay with a `queued`
            // so a late-connecting stream still gets the bubble. Idempotent: whichever arrived first wins.
            const existing = messagesEl.querySelector(`.message[data-trace="${traceId}"]`);
            if (existing) {
              userBubble = existing;
              userBubbleText = existing.querySelector('.md-body')?.textContent ?? text;
            } else if (text || media.length) {
              // A robo turn (followup resubmit) arrives all-robo → agent-side bubble. Live submissions
              // are never mixed (a hook-augmented turn only shows its split on reload, from committed
              // history), so an all-or-nothing check here is enough.
              const robo = (ev.content ?? []).some(c => c.type === 'text' && c.origin === 'robo');
              userBubble = robo
                ? appendRoboBubble(text, undefined, traceId, media)
                : appendUserBubble(text, undefined, ev.queued > 0, traceId, media);
              userBubbleText = text;
            }
          }
          if (ev.queued === 0) markStarted();
          break;
        }

        // A parallel submission: answered beside the running turn rather than interrupting it, and
        // written back ahead of that turn's user message when it settles. It has no position in the
        // thread until then, so its bubble (and, via markStarted, its wrap) goes in a floating pane
        // and `merged` moves the pair into place. Live only, like a steer: a reconnect replays this
        // event and the pane is rebuilt, having been cleared with the rest of the stream state.
        case 'parallel': {
          if (!userBubble) {
            const text  = (ev.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
            const media = liveMedia(ev.content);
            if (text || media.length) {
              userBubble = appendPaneUserBubble(traceId, text, media);
              userBubbleText = userBubble.querySelector('.md-body')?.textContent ?? text;
            } else {
              paneFor(traceId);   // nothing to show for the submission, but the reply still needs the pane
            }
          }
          markStarted();
          break;
        }

        // A detach of this turn: asked for (`pending`), not happening after all (`dropped`), or landed
        // (`detached`) — from which point it is a parallel turn, still running, under this traceId.
        case 'detach': {
          if (ev.state === 'pending') setDetaching(traceId, ev.reason);
          else if (detachingTrace === traceId) setDetaching(null);
          if (ev.state === 'detached') detachToPane(traceId, ev.reason);
          break;
        }

        case 'steer': {
          // A mid-turn steer that interrupted a running turn. Its user bubble arrives here, live only:
          // on reload / late-connect the message is in committed history (renderSession draws it) and
          // the runner also seeds this turn's replay with a `queued`, so this event fires just once, at
          // the interrupt moment. Render like an immediately-running submission — it runs next, right
          // after the interrupted turn commits its partial work.
          if (!userBubble) {
            const text  = (ev.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
            const media = liveMedia(ev.content);
            const existing = messagesEl.querySelector(`.message[data-trace="${traceId}"]`);
            if (existing) {
              userBubble = existing;
              userBubbleText = existing.querySelector('.md-body')?.textContent ?? text;
            } else if (text || media.length) {
              userBubble = appendUserBubble(text, undefined, false, traceId, media);
              userBubbleText = text;
            }
          }
          markStarted();
          break;
        }

        case 'queued-append': {
          // A later submission the runner folded into this turn (concat policy). Grow the head bubble
          // so the UI matches the single merged user message that gets persisted. Joined with '\n' to
          // match how renderSession concatenates a multi-block user message on reload.
          const text  = (ev.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('\n');
          const media = liveMedia(ev.content);
          if (userBubble && text) {
            userBubbleText = userBubbleText ? `${userBubbleText}\n${text}` : text;
            const inner = userBubble.querySelector('.md-body');
            if (inner) inner.innerHTML = md(userBubbleText);
          }
          // Media grows the head bubble's strip, creating it if the folded-into turn had none — the
          // merged user message that gets persisted carries every batch item's blocks, so the live view
          // has to as well or the reload disagrees with what you just watched.
          if (userBubble && media.length) {
            let strip = userBubble.querySelector('.bubble-media');
            if (!strip) { strip = makeMediaStrip([]); userBubble.prepend(strip); }
            // Snapshot: `children` is live, and appendChild removes each node from it as we go.
            for (const el of [...makeMediaStrip(media).children]) strip.appendChild(el);
          }
          break;
        }

        case 'text-delta': {
          removeLoading();
          if (textElFinalised) { textEl = null; textAccum = ''; textElFinalised = false; }
          textAccum += ev.delta;
          // The element is created NOW, so it takes its place in the stream ahead of any tool block
          // that follows; only the markdown render and the measurement wait for the frame. The text
          // is captured rather than read at fire time — `tool:end` resets textAccum, and a frame
          // landing after it would blank the message it was meant to complete.
          const el       = getOrMakeTextEl();
          const snapshot = textAccum;
          onNextFrame(el, () => {
            el.innerHTML = md(snapshot);
            scrollToOutputStart(el);
          });
          break;
        }

        case 'thinking': {
          removeLoading();
          if (!thinkingContent) {
            const { details, content: c } = makeThinkingBlock('\ud83d\udcad Thinking', true);
            // Insert before text so thinking appears above the response
            turnWrap.insertBefore(details, textEl);
            thinkingContent = c;
          }
          thinkingAccum += ev.delta;
          const block   = thinkingContent;
          const thought = thinkingAccum;
          const wrap    = turnWrap;
          onNextFrame(block, () => {
            block.textContent = thought;
            // If no text content yet, scroll to show the user processing is happening — bounded by
            // the same fits-the-viewport test the text path uses. Past that the block is taller than
            // the viewport, and chasing its bottom pushes away the words being read: the
            // bottom-chasing this whole section exists to be rid of, reached through thinking.
            if (hasText || isScrollSuppressed()) return;
            if (wrap.offsetHeight > availContentHeight()) return;
            programmaticScrollTo(() => {
              wrap.scrollIntoView({ block: 'end', behavior: 'instant' });
            });
          });
          break;
        }

        case 'tool:start': {
          removeLoading();
          if (ev.name === 'provider') providerToolPending = true;
          currentTool = makeToolBlock(ev.name, ev.input, ev.callId);
          currentTool.open = true;
          turnWrap.appendChild(currentTool);
            // If no text content yet, scroll to show the user processing is happening.
            if (!hasText && !isScrollSuppressed()) {
              programmaticScrollTo(() => {
                turnWrap.scrollIntoView({ block: 'end', behavior: 'instant' });
              });
            }
          break;
        }

        case 'tool:stdout':
        case 'tool:stderr': {
          if (currentTool) {
            let outEl = currentTool.querySelector('.tool-output');
            if (!outEl) {
              outEl = document.createElement('pre');
              outEl.className = 'tool-output';
              currentTool.appendChild(outEl);
            }
            outEl.textContent += ev.chunk;
            // Pinning the pane to its tail is a read-after-write, and a shell tool streams as fast
            // as a provider does.
            const pane = outEl;
            onNextFrame(pane, () => { pane.scrollTop = pane.scrollHeight; });
          }
          break;
        }

        case 'tool:progress': {
          // Locate by callId rather than `currentTool` so a late event can't bleed onto the wrong
          // block. Invert `pct`% of the block (left→right wipe), and surface any message as a floating
          // pill in the block (plus a title, so the full text is on hover when the pill truncates).
          const block = ev.callId ? messagesEl.querySelector('[data-call-id="' + ev.callId + '"]') : currentTool;
          if (block) {
            let bar = block.querySelector(':scope > .tool-progress');
            if (!bar) { bar = document.createElement('div'); bar.className = 'tool-progress'; block.appendChild(bar); }
            bar.style.width = Math.max(0, Math.min(100, ev.pct)) + '%';
            if (ev.message) {
              let pill = block.querySelector(':scope > .tool-progress-pill');
              if (!pill) { pill = document.createElement('div'); pill.className = 'tool-progress-pill'; block.appendChild(pill); }
              pill.textContent = ev.message;
              block.title = ev.message;
            }
          }
          break;
        }

        case 'tool:end': {
          if (currentTool) {
            const bar = currentTool.querySelector(':scope > .tool-progress');
            if (bar) bar.remove();
            const pill = currentTool.querySelector(':scope > .tool-progress-pill');
            if (pill) pill.remove();
            currentTool.removeAttribute('title');
            currentTool.appendChild(makeToolResultBlock(ev.result, ev.isError));
            currentTool.open = false;
          }
          currentTool = null;
          textElFinalised = true;
          textAccum = '';
          if (providerToolPending && !ev.isError) { providerToolPending = false; refreshProviderSelect(); }
          break;
        }

        case 'prompt': {
          removeLoading();
          const field      = ev.field;
          const rawQ       = ev.question ?? '';
          // Buttons come from a structured select/confirm field; failing that, from a
          // legacy trailing [A/B] in the question text. Otherwise it's a free-text input.
          const choiceMatch = field ? null : /\[([^\/\]]+)\/([^\/\]]+)\]\s*$/.exec(rawQ);
          // { value, label } throughout: the button shows the label and answers with the value. A bare
          // string option (and a legacy [A/B] question) is both, so nothing else here changes.
          const asChoice = o => typeof o === 'string' ? { value: o, label: o } : { value: o.value, label: o.label };
          const choices = field
            ? (field.type === 'select'  ? (field.options ?? []).map(asChoice)
             : field.type === 'confirm' ? ['yes', 'no'].map(asChoice)
             : null)
            : (choiceMatch ? [choiceMatch[1], choiceMatch[2]].map(asChoice) : null);
          const questionText = field ? field.label
            : (choiceMatch ? rawQ.slice(0, choiceMatch.index).trimEnd() : rawQ);
          const defaultValue = field ? field.default : ev.defaultValue;
          const inputType    = field && field.type === 'password' ? 'password' : 'text';
          // Cancel is the "give up" path (default on); only an explicit cancelable:false suppresses it.
          const cancelable   = !(field && field.cancelable === false);
          const allowOther   = !!(field && field.type === 'select' && field.allowOther);
          const answered = new Promise(resolve => {
            const block = document.createElement('div');
            block.className = 'prompt-block';
            // Settle the dialog: disable every control (incl. the cancel ×) once answered or cancelled.
            const done = () => block.querySelectorAll('button, input, select').forEach(el => { el.disabled = true; });
            // Settled with no choice made (cancelled, or answered elsewhere): the default wasn't picked either.
            const unmark = () => block.querySelectorAll('.prompt-choice-btn.primary').forEach(b => b.classList.remove('primary'));
            // Retire the dialog without answering — someone else got there first. Resolving with
            // `dismissed` keeps the single settle path below from POSTing an answer nobody asked for.
            livePrompt = { promptId: ev.promptId, dismiss: () => {
              unmark();
              done();
              block.classList.add('settled');
              const note = document.createElement('div');
              note.className = 'prompt-note';
              note.textContent = 'Answered elsewhere.';
              block.appendChild(note);
              resolve({ dismissed: true });
            } };
            let cancelX = null;
            if (cancelable) {
              const x = cancelX = document.createElement('button');
              x.type = 'button';
              x.className = 'prompt-cancel-x';
              x.title = 'Cancel';
              x.setAttribute('aria-label', 'Cancel');
              x.textContent = '×';
              x.onclick = () => { unmark(); done(); resolve({ cancelled: true }); };
              block.appendChild(x);
            }
            const q = document.createElement('div');
            q.className = 'prompt-question';
            q.innerHTML = md(questionText);
            block.appendChild(q);
            // A select that is the product of independent choices (a permission's subject, lifetime and
            // effect) gets one control per axis. The answer is the chosen values joined by '|' in axis order —
            // the encoding every flat option's value already uses — and the initial choices are the default
            // split the same way. An axis marked `submit` (allow / deny) is drawn as the buttons that send the
            // answer, so the row reads as a phrase ending in its verb; with none, an OK button sends it. A
            // frontend that ignores `axes` answers from the flat options instead.
            const axes = field && field.type === 'select' && Array.isArray(field.axes) && field.axes.length > 0 ? field.axes : null;
            if (axes) {
              const row = document.createElement('div');
              row.className = 'prompt-row prompt-axes';
              const initial = (defaultValue ?? '').split('|');
              const submitAt = axes.findIndex(a => a.submit === true);
              const selects = axes.map((axis, i) => {
                if (i === submitAt) return null;
                const wrap = document.createElement('label');
                wrap.className = 'prompt-axis';
                if (axis.label) {
                  const cap = document.createElement('span');
                  cap.className = 'prompt-axis-label';
                  cap.textContent = axis.label;
                  wrap.appendChild(cap);
                }
                const sel = document.createElement('select');
                sel.className = 'prompt-axis-select';
                const opts = (axis.options ?? []).map(asChoice);
                for (const o of opts) {
                  const opt = document.createElement('option');
                  opt.value = o.value;
                  opt.textContent = o.label;
                  sel.appendChild(opt);
                }
                if (opts.some(o => o.value === initial[i])) sel.value = initial[i];
                wrap.appendChild(sel);
                row.appendChild(wrap);
                return sel;
              });
              const answerWith = (value, btn) => {
                if (btn) row.querySelectorAll('.prompt-choice-btn').forEach(b => b.classList.toggle('primary', b === btn));
                done();
                resolve({ answer: axes.map((_, i) => i === submitAt ? value : selects[i].value).join('|') });
              };
              const buttons = document.createElement('div');
              buttons.className = 'prompt-axis-buttons';
              if (submitAt >= 0) {
                for (const o of (axes[submitAt].options ?? []).map(asChoice)) {
                  const btn = document.createElement('button');
                  btn.type = 'button';
                  btn.className = 'prompt-choice-btn' + (o.value === initial[submitAt] ? ' primary' : '');
                  btn.textContent = o.label;
                  btn.onclick = () => answerWith(o.value, btn);
                  buttons.appendChild(btn);
                }
              } else {
                const ok = document.createElement('button');
                ok.type = 'button';
                ok.className = 'prompt-submit';
                ok.textContent = 'OK';
                ok.onclick = () => answerWith();
                buttons.appendChild(ok);
              }
              row.appendChild(buttons);
              block.appendChild(row);
              turnWrap.appendChild(block);
              if (!isScrollSuppressed()) {
                programmaticScrollTo(() => {
                  messagesEl.scrollTop = messagesEl.scrollHeight;
                });
              }
              focusPromptSafely(block, q, cancelX);
            } else if (choices) {
              const row = document.createElement('div');
              row.className = 'prompt-choices';
              // Once answered, the highlight moves from the default to what was actually picked — a
              // settled dialog left showing the default reads as though the default had been chosen.
              const markChosen = btn => row.querySelectorAll('button').forEach(b => b.classList.toggle('primary', b === btn));
              for (const choice of choices) {
                const btn = document.createElement('button');
                btn.type = 'button';
                // The default names a VALUE, so a reworded label still highlights the right button.
                const isDefault = choice.value.toLowerCase() === (defaultValue ?? '').toLowerCase();
                btn.className = 'prompt-choice-btn' + (isDefault ? ' primary' : '');
                const cl = choice.value.toLowerCase();
                btn.textContent = cl === 'y' || cl === 'yes' ? 'Yes'
                  : cl === 'n' || cl === 'no' ? 'No'
                  : choice.label;
                btn.onclick = () => { markChosen(btn); done(); resolve({ answer: choice.value }); };
                row.appendChild(btn);
              }
              if (allowOther) {
                const otherBtn = document.createElement('button');
                otherBtn.type = 'button';
                otherBtn.className = 'prompt-choice-btn';
                otherBtn.textContent = 'Other…';
                otherBtn.onclick = () => {
                  row.querySelectorAll('button').forEach(b => { b.disabled = true; });
                  const orow = document.createElement('div');
                  orow.className = 'prompt-row';
                  const inp = document.createElement('textarea');
                  inp.className = 'prompt-input';
                  inp.rows = 2;
                  const sbtn = document.createElement('button');
                  sbtn.type = 'button';
                  sbtn.className = 'prompt-submit';
                  sbtn.textContent = 'Submit';
                  const submitOther = () => {
                    const v = inp.value.trim();
                    if (field.required && !v) return;
                    markChosen(otherBtn);
                    done();
                    resolve({ answer: v });
                  };
                  sbtn.onclick = submitOther;
                  inp.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submitOther(); } });
                  orow.appendChild(inp);
                  orow.appendChild(sbtn);
                  block.appendChild(orow);
                  inp.focus();
                };
                row.appendChild(otherBtn);
              }
              block.appendChild(row);
              turnWrap.appendChild(block);
              // Prompt requires user attention — scroll to show it.
              if (!isScrollSuppressed()) {
                programmaticScrollTo(() => {
                  messagesEl.scrollTop = messagesEl.scrollHeight;
                });
              }
              focusPromptSafely(block, q, cancelX);
            } else {
              const row = document.createElement('div');
              row.className = 'prompt-row';
              const inp = document.createElement('input');
              inp.type = inputType;
              inp.className = 'prompt-input';
              inp.value = defaultValue ?? '';
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'prompt-submit';
              btn.textContent = 'Submit';
              const submit = () => {
                done();
                resolve({ answer: inp.value.trim() || defaultValue || '' });
              };
              btn.onclick = submit;
              inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
              row.appendChild(inp);
              row.appendChild(btn);
              block.appendChild(row);
              turnWrap.appendChild(block);
              if (!isScrollSuppressed()) {
                programmaticScrollTo(() => {
                  messagesEl.scrollTop = messagesEl.scrollHeight;
                });
              }
              inp.focus();
            }
          });
          // Deliberately NOT awaited: this loop must keep consuming the turn's events while the dialog is
          // up. Parking here stalls everything behind it — including the `prompt-resolved` that retires
          // this very dialog when another browser answers, which is a deadlock, not just a lag.
          void answered.then(result => {
            livePrompt = null;
            if (result.dismissed) return;
            // Named, so an answer that arrives after this prompt has settled is refused rather than
            // given to whichever prompt the server is showing by then.
            const id = ev.promptId !== undefined ? { promptId: ev.promptId } : {};
            return T.answerPrompt(sid, result.cancelled ? { ...id, cancel: true } : { ...id, answer: result.answer });
          });
          break;
        }

        case 'prompt-resolved': {
          if (ev.promptId === undefined || livePrompt?.promptId === undefined || livePrompt.promptId === ev.promptId) livePrompt?.dismiss();
          break;
        }

        case 'robo-user': {
          // Machine-authored content folded onto the running turn's user message (a screen hook's
          // `durable` result — e.g. a fired `contextual` trigger). Draw it as an agent-side robo
          // bubble so the live view matches the reload, where appendUserTurn splits the user turn's
          // robo blocks into exactly such a bubble.
          const text = (ev.content ?? [])
            .filter(c => c.type === 'text')
            .map(c => c.text)
            .join('\n');
          const media = liveMedia(ev.content);
          if (text || media.length) appendRoboBubble(text, undefined, ev.traceId, media, false);
          break;
        }

        case 'marker': {
          // A marker appended to the session this turn (e.g. a hook that threw). Render it inline now;
          // on a later reload it comes back through renderSession's role==='marker' path identically.
          removeLoading();
          appendMarker(ev.content ?? [], ev.traceId);
          break;
        }

        case 'aborted': {
          removeLoading();
          if (ev.reason === 'user-abort' || ev.reason === 'steer') {
            // Partial content already in DOM and saved to store — nothing to re-render. For a steer
            // (mid-turn interrupt) the interrupted turn's work is deliberately kept — the steer bubble
            // and its continuation render after it. Re-rendering from ev.session here would wipe the
            // live steer bubble, which isn't persisted until its own turn runs (persist-at-turn-start).
          } else if (!parallelTraces.has(traceId)) {
            if (turnWrap) turnWrap.remove();
            if (ev.session) renderSession(ev.session);
          }
          break;
        }

        case 'cancelled': {
          // This queued submission was dropped (Stop pressed before it ran). It never executed and
          // was never persisted, so remove its bubble and (if any) its empty turn entirely.
          if (loadingEl) { loadingEl.remove(); loadingEl = null; }
          if (turnWrap) turnWrap.remove();
          if (userBubble) userBubble.remove();
          break;
        }

        case 'done':
          if (thinkingContent) {
            const det = thinkingContent.closest('details');
            if (det) det.open = false;
          }
          // Not from a parallel turn's copy, which titles itself from its own message when the session has none.
          if (ev.session?.title && chatHeaderEl && !parallelTraces.has(traceId)) chatTitleEl.textContent = ev.session.title;
          // Per-provider token accounting for this turn, from the persisted session — so it includes
          // spend by tools that ran their own completions (single_turn, ask_inner_voice, dream_time).
          const perProvider = usageByProvider(ev.session?.messages, traceId);
          const turnFooter  = makeTurnFooter(perProvider, turnTimestamp(ev.session?.messages, traceId));
          if (turnWrap && turnFooter) turnWrap.appendChild(turnFooter);
          loadFiles();
          // Back-fill the index on dividers and user bubbles drawn live without one, so a cut/fork from the
          // divider and a double-click edit address the stored message. Not from a parallel turn's copy,
          // whose indexes are not the session's: a cut or fork from that divider would miss.
          // Matched by traceId, never by position. Pairing the n-th unindexed node with the n-th new user
          // message drifted for good the first time the live view drew a node a reload would not (a robo
          // bubble's divider, a merged parallel pair): every later turn took its predecessor's index and
          // the latest was left with none — the one thing a refresh appeared to fix.
          if (ev.session && !parallelTraces.has(traceId)) {
            const userIdx = new Map();
            ev.session.messages.forEach((m, i) => {
              if (m.role === 'user' && m.traceId && !userIdx.has(m.traceId)) userIdx.set(m.traceId, i);
            });
            for (const d of messagesEl.querySelectorAll('.msg-divider[data-trace]:not([data-msg-idx])')) {
              const i = userIdx.get(d.dataset.trace);
              if (i !== undefined) d.dataset.msgIdx = i;
            }
            for (const b of messagesEl.querySelectorAll('.message.user[data-trace]:not([data-msg-idx])')) {
              markEditable(b, userIdx.get(b.dataset.trace));
            }
          }
          break;

        case 'error': {
          removeLoading();
          const errDiv = document.createElement('div');
          errDiv.className = 'msg-error';
          errDiv.textContent = (ev.error ?? ev.message ?? 'unknown');
          turnWrap.appendChild(errDiv);
          break;
        }
      }
      // NOTE: deliberately NO messagesEl.scrollTop = messagesEl.scrollHeight here.
      // We scrolled once to the output start; continuous bottom-chasing is gone.
    }
  } catch (e) {
    removeLoading();
    const errDiv = document.createElement('div');
    errDiv.className = 'msg-error';
    errDiv.textContent = e.message;
    turnWrap.appendChild(errDiv);
  } finally {
    // Don't markStarted() here — a turn that was only queued then cancelled must not spawn an empty
    // assistant wrap. Just clear any loading dots that are still showing.
    if (loadingEl) { loadingEl.remove(); loadingEl = null; }
    if (progress) { progress.el.remove(); progress = null; }
    refreshSessions();
    loadFiles();
    // If the output extends below the viewport fold, morph the send button
    // into a ▼ down-arrow so the user can jump to the bottom with one click.
    maybeShowScrollDown();
  }
}

// ── Send / Stop button handlers ───────────────────────────────────────────────
//
// Send has two modes: scroll-down (▼ — jump to bottom) or default (▶ — send/queue). Stop is a
// separate button shown only while a turn is running; it stops that turn and clears the queue, and a
// long press detaches the turn instead. Send and the input stay live during a turn so you can
// type-ahead and queue.
sendBtn.onclick = () => {
  // A long press has already sent this one, in parallel. The click that ends the press is part of the
  // same gesture, so it must not send a second time. A self-expiring stamp rather than a flag: a press
  // released off the button fires no click at all, and a flag left standing would swallow a later one.
  if (Date.now() - longPressSentAt < 1000) { longPressSentAt = 0; return; }
  if (sendBtn.classList.contains('scroll-down-mode')) scrollToBottomAndReset();
  else sendMessage();
};

// Long-press Send → parallel, the pointer equivalent of Alt+Enter: answered now, beside the running
// turn, rather than queued behind it. The mode switch still overrides the server default for an
// ordinary tap; this is the one-off, same as the keyboard shortcut it mirrors.
const LONG_PRESS_MS = 500;
let pressTimer      = null;
let longPressSentAt = 0;

function disarmLongPress() {
  if (pressTimer !== null) { clearTimeout(pressTimer); pressTimer = null; }
  sendBtn.classList.remove('send-arming');
}

// Mirrors `sendMessage`'s own guard — an attachment with no text IS a submission. Checked before
// arming rather than after the delay: `sendMessage` is async, so its return says nothing about whether
// it submitted, and a ring that fills and then does nothing reads as a broken button.
const hasSubmission = () => !composerReadOnly && (inputEl.value.trim() !== '' || attachments.length > 0);

sendBtn.addEventListener('pointerdown', e => {
  // Primary button only; not while the button is a scroll-to-bottom control, and not with nothing to
  // send — there is no submission behind it then, so arming would promise what it cannot do.
  if (e.button !== 0 || sendBtn.classList.contains('scroll-down-mode') || !hasSubmission()) return;
  sendBtn.classList.add('send-arming');
  pressTimer = setTimeout(() => {
    pressTimer = null;
    sendBtn.classList.remove('send-arming');
    longPressSentAt = Date.now();
    void sendMessage(false, 'parallel');
  }, LONG_PRESS_MS);
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
  sendBtn.addEventListener(ev, disarmLongPress);
}
// A long press on a touch screen otherwise raises the OS callout (copy / share), which both interrupts
// the gesture and leaves the button armed.
sendBtn.addEventListener('contextmenu', e => e.preventDefault());

// Long-press Stop → detach, the counterpart of long-press Send: the running turn is moved out of the way
// to finish beside the conversation, which is free for the next question at once, and only its
// conclusion is placed when it settles. A plain click stops — and a click while a detach is pending
// stops too, which cancels the detach: Stop means stop. Not while a prompt is showing: a call in the
// turn is awaiting that answer, and the runner refuses (its message is for other callers).
let stopPressTimer  = null;
let stopLongPressAt = 0;

function disarmStopPress() {
  if (stopPressTimer !== null) { clearTimeout(stopPressTimer); stopPressTimer = null; }
  stopBtn.classList.remove('stop-arming');
}

stopBtn.addEventListener('pointerdown', e => {
  if (e.button !== 0 || stopBtn.disabled || detachingTrace !== null || !currentSessionId
      || promptingSessions.has(currentSessionId)) return;
  stopBtn.classList.add('stop-arming');
  stopPressTimer = setTimeout(() => {
    stopPressTimer = null;
    stopBtn.classList.remove('stop-arming');
    stopLongPressAt = Date.now();
    void requestDetach();
  }, LONG_PRESS_MS);
});
for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) {
  stopBtn.addEventListener(ev, disarmStopPress);
}
stopBtn.addEventListener('contextmenu', e => e.preventDefault());

// The click that ends a long press is part of the same gesture (see the Send button's).
stopBtn.onclick = () => {
  if (Date.now() - stopLongPressAt < 1000) { stopLongPressAt = 0; return; }
  requestStop();
};

document.getElementById('sessions-enable-btn').onclick = () => {
  submit('Add the plugin named exactly @matatbread/matbot-sessions to enable persistent conversations. First run the plugin discover_local action to check whether it is already available locally and add it from there; only if it is not found locally, install it from npm or github by that exact package name. Do not guess or try other name variations.');
};

inputEl.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  // Ctrl/Cmd+Enter → queued (own turn, run in order). Shift+Enter → concat (fold into the running
  // batch). Alt+Enter → parallel (answered now, beside a running turn; an ordinary turn otherwise).
  // Plain Enter keeps the textarea's newline behaviour.
  if (e.altKey)               { e.preventDefault(); sendMessage(false, 'parallel'); }
  else if (e.ctrlKey || e.metaKey) { e.preventDefault(); sendMessage(false); }
  else if (e.shiftKey)        { e.preventDefault(); sendMessage(true); }
});

inputEl.addEventListener('input', () => {
  inputEl.style.height = 'auto';
  inputEl.style.height = Math.min(inputEl.scrollHeight, 180) + 'px';
});

// innerHeight can change without either box resizing (a mobile URL bar), so both are watched.
window.addEventListener('resize', invalidateViewportMetrics);
if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(invalidateViewportMetrics);
  if (chatHeaderEl) ro.observe(chatHeaderEl);
  if (inputAreaEl)  ro.observe(inputAreaEl);
}

// ── Composer attachment bindings ──────────────────────────────────────────────
// Three ways in, because each is the natural one for a different source: the button for a file you
// have, drop for one on your desktop, paste for a screenshot that exists nowhere else.
if (attachBtn && attachInput) {
  attachBtn.onclick = () => attachInput.click();
  attachInput.addEventListener('change', () => {
    if (attachInput.files?.length) void addAttachments(attachInput.files);
    attachInput.value = '';   // so re-picking the same file fires `change` again
  });
}

if (inputAreaEl) {
  inputAreaEl.addEventListener('dragover', (e) => {
    if (composerReadOnly) return;
    e.preventDefault();
    inputAreaEl.classList.add('drag-over');
  });
  inputAreaEl.addEventListener('dragleave', (e) => {
    if (!inputAreaEl.contains(e.relatedTarget)) inputAreaEl.classList.remove('drag-over');
  });
  inputAreaEl.addEventListener('drop', (e) => {
    e.preventDefault();
    inputAreaEl.classList.remove('drag-over');
    if (e.dataTransfer?.files.length) void addAttachments(e.dataTransfer.files);
  });
}

// The cog reveals #input-meta — the provider select and the steering toggle — as a panel above the
// composer on narrow screens. It is the SAME element the desktop meta row shows inline, restyled by the
// breakpoint, so there is one #provider-select and one steer-mode group however the composer is laid out
// and nothing here has to know which layout is in force.
const composerCog = document.getElementById('composer-cog');
if (composerCog && inputAreaEl) {
  const closeOptions = () => inputAreaEl.classList.remove('settings-open');
  composerCog.onclick = (e) => {
    e.stopPropagation();
    inputAreaEl.classList.toggle('settings-open');
  };
  // Dismiss the way a sheet should: anywhere outside it, or Escape. Tapping the textarea to resume
  // typing is an outside click, which is the common exit and needs no button of its own.
  document.addEventListener('click', (e) => {
    if (!inputAreaEl.classList.contains('settings-open')) return;
    if (!document.getElementById('input-meta')?.contains(e.target)) closeOptions();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeOptions(); });
}

inputEl.addEventListener('paste', (e) => {
  // Only intercept when the clipboard actually carries files. Pasting text that happens to arrive
  // alongside an image flavour must still paste as text, so the default is left alone otherwise.
  const files = Array.from(e.clipboardData?.files ?? []);
  if (files.length === 0) return;
  e.preventDefault();
  void addAttachments(files);
});

// Busy is now authoritative from the server (the per-session 'session-busy' status events), not a
// client-side count. Show/hide the Stop button accordingly; Send + input stay live throughout so
// you can type-ahead and queue. The input is never disabled.
function setStop(visible) {
  stopBtn.style.visibility = visible ? 'visible' : 'hidden';
  if (visible) stopBtn.disabled = false;
}

// Sync every send/stop affordance to a session's busy state. Called from each path that changes which
// session is in view (open/new/hide) and from the live status stream, so the buttons always reflect the
// session on screen — never a stale state carried over from the previously-viewed session.
function setBusyState(busy) {
  sending = busy;
  setStop(busy);
  if (!busy) setDetaching(null);
}

function requestStop() {
  const target = currentSessionId;
  if (!target) return;
  stopBtn.disabled = true;
  // Stops the running turn AND drops everything still queued for the session, leaving parallel turns
  // (each has its own ■); the resulting aborted/cancelled events tidy the rendered turns over the
  // persistent stream.
  Promise.resolve(T.stop(target))
    .catch(() => {})
    .finally(() => { stopBtn.disabled = false; });
}

// What the detach answered is on the session stream (`detach`), since it lands at the turn's next round
// boundary; only a refusal comes back here.
async function requestDetach() {
  const target = currentSessionId;
  if (!target) return;
  try {
    await callTool('session_action', { action: 'detach', sessionId: target, resultDetail: 'conclusion', reason: 'Detached by UI request' });
  } catch (e) {
    if (target === currentSessionId) alert('Detach failed: ' + (e?.message ?? e));
  }
}

// The running turn whose detach is pending, as the session stream reports it — whoever asked for it.
let detachingTrace = null;
function setDetaching(traceId, reason) {
  detachingTrace = traceId;
  const on = traceId !== null;
  stopBtn.classList.toggle('detaching', on);
  stopBtn.title = on
    ? `Detaching${reason ? ` (${reason})` : ''}… the turn moves aside in a moment. Click to stop it instead.`
    : 'Stop the running turn and drop anything queued. Hold to detach it: it finishes beside the conversation, which is free at once.';
  const label = stopBtn.querySelector('.ctl-label');
  if (label) label.textContent = on ? 'Detaching…' : 'Stop';
  stopBtn.setAttribute('aria-label', on ? 'Detaching — click to stop instead' : 'Stop');
}

// ── Init ──────────────────────────────────────────────────────────────────────

async function init() {
  // Configure marked
  if (typeof marked !== 'undefined') {
    marked.use({ breaks: true, gfm: true });
  }

  // Profiles are optional, so this is a probe: it calls a tool that may not exist and reads the 404 as
  // "feature off". Awaiting it put the whole shell behind an optional capability — and behind the server's
  // boot grace, which parks an unknown name rather than 404ing it, so an install without the profiles
  // plugin paid up to 30s of blank page for a question whose answer was "no".
  //
  // Not unconditionally async, though: initProfiles adopts a `#<profile>:…` deep-link, and it must do so
  // BEFORE anything opens a session under the old identity (the transport reads the active profile from
  // localStorage per request). That ordering is only load-bearing when there is a fragment to interpret,
  // and a profile name is indistinguishable from a bare session id without the profile list — so the test
  // is the presence of a fragment, not its shape.
  if (location.hash) {
    await initProfiles();
  } else {
    // Nothing to adopt: let the shell come up and wire the profile UI in when the answer arrives. The two
    // panels that render ownership have already loaded by then with profilesActive false, so re-read them.
    void initProfiles().then(() => {
      if (!profilesActive) return;
      void refreshSessions();
      loadFiles();
    });
  }

  {
    const MIN = 10, MAX = 22;
    function adjust(delta) {
      const cur = parseFloat(getComputedStyle(document.body).fontSize);
      const next = Math.min(MAX, Math.max(MIN, Math.round(cur) + delta));
      document.documentElement.style.setProperty('--fs', next + 'px');
      localStorage.setItem(LS_FONT_SIZE, String(next));
    }
    document.getElementById('fs-down').addEventListener('click', () => adjust(-1));
    document.getElementById('fs-up').addEventListener('click',   () => adjust(+1));
  };

  {
    const btn = document.getElementById('theme-btn');
    const root = document.documentElement;
    const label = () => { btn.title = root.dataset.theme === 'dark' ? 'Light mode' : 'Dark mode'; };
    label();
    btn.addEventListener('click', () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem(LS_THEME, root.dataset.theme);
      label();
    });
    // Until a choice is saved the page follows the system, including a change while it is open.
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => {
      if (localStorage.getItem(LS_THEME)) return;
      root.dataset.theme = e.matches ? 'dark' : 'light';
      label();
    });
  }

  // ── Attach scroll listeners for user-scroll detection ─────────
  // 'wheel' / 'touchmove' catch mouse-wheel, trackpad and touch gestures at input time.
  // The 'scroll' event additionally catches scrollbar drags and keyboard paging (PgUp /
  // PgDn / arrows) — which emit no wheel/touch event — by noticing the position landed
  // somewhere we didn't put it (see programmaticScrollTo). 4px absorbs sub-pixel jitter.
  messagesEl.addEventListener('wheel', onUserScroll, { passive: true });
  messagesEl.addEventListener('touchmove', onUserScroll, { passive: true });
  messagesEl.addEventListener('scroll', () => {
    if (Math.abs(messagesEl.scrollTop - expectedScrollTop) > 4) {
      scrollSuppressUntil = Date.now() + 5000;
      updateScrollDownButton();
    }
  });

  // ── Floating scroll-down button ──
  scrollDownBtn = document.getElementById('scroll-down-btn');
  if (scrollDownBtn) {
    scrollDownBtn.onclick = () => {
      messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
      inputEl.focus();
    };
  }

  const [sessions, providers, aboutMatbot] = await Promise.all([apiListSessions(), apiListProviders(), callTool('about_matbot')]);
  if (aboutMatbot?.version) {
    const versionElt = document.getElementById('matbot-version');
    if (versionElt) {
      versionElt.textContent = 'v'+aboutMatbot.version;
      versionElt.title = aboutMatbot.about + ' — click for the system prompt in force';
      versionElt.onclick = openAbout;
    }
  }

  for (const p of providers) {
    const opt = document.createElement('option');
    opt.value = opt.textContent = p;
    providerSel.appendChild(opt);
  }

  const savedProvider = localStorage[LS_PROVIDER];
  if (savedProvider && providers.includes(savedProvider)) {
    providerSel.value = savedProvider;
  }

  providerSel.addEventListener('change', () => {
    localStorage.setItem(LS_PROVIDER, providerSel.value);
  });

  // Subscribe to session busy/idle transitions (the transport owns the wire + reconnect).
  (async function connectStatusStream() {
    for await (const { sessionId, busy, prompting } of T.statusEvents(new AbortController().signal)) {
      const item = sessionListEl.querySelector('[data-sid="' + sessionId + '"]');
      if (prompting) promptingSessions.add(sessionId); else promptingSessions.delete(sessionId);
      item?.classList.toggle('prompting', !!prompting);
      if (busy) {
        busySessions.add(sessionId);
        if (item) { item.classList.add('busy'); item.classList.remove('unread'); }
      } else {
        busySessions.delete(sessionId);
        // Shown at once; the list the turn's write refreshes then says whether it is still unread.
        if (sessionId !== currentSessionId) item?.classList.add('unread');
        else markShown(sessionId);
        item?.classList.remove('busy');
      }
      // Drive the Stop button + the busy flag for the session currently in view: shown at once, then read back.
      if (sessionId === currentSessionId) { setBusyState(busy); void refreshBusy(sessionId); }
    }
  })();

  // ONE notification stream drives every live panel. Each notification is a self-describing fact —
  // `kind` selects the shape, `namespace`/`id` say what changed — already filtered server-side to what
  // this connection's principal may see. Never treat one as a delta to apply: it carries identity, not
  // state, so the only sound reaction is to re-read what changed (the file row's advisory `detail` is
  // the one exception, and only ever cosmetic).
  //
  // NOTE the `default` fall-through: `kind` is open at runtime — a plugin, or a bridge from another
  // matbot, can publish a kind this build has never heard of — so an unrecognised notification must be
  // ignored, never treated as an error.
  (async function connectNotificationStream() {
    // Panel re-queries are debounced: one plugin load fires many registry notifications, and we want a
    // single re-query per burst rather than one per event.
    const debounced = (fn, ms = 150) => {
      let timer = null;
      return () => { if (timer) return; timer = setTimeout(() => { timer = null; fn(); }, ms); };
    };
    const refreshSkills   = debounced(loadSkills);
    const refreshPlugins  = debounced(loadPlugins);
    const refreshFiles    = debounced(loadFiles);
    // A session appearing or vanishing — a second browser on this profile creating one, a fork, a
    // session shared in from another profile. Not debounced here: it shares the module-level
    // `refreshSessions`, so a change this browser just made coalesces with the refresh its own click
    // already scheduled instead of paying for a second full list.

    for await (const n of T.notifications(new AbortController().signal)) {
      // A notification kind is `<package>#<Interface>` — globally unique, because a bridged instance or a
      // plugin this build has never seen can publish one. plugin-api exports these two as consts for TS
      // consumers; this is a plain script, so they are spelled out.
      switch (n.kind) {
        case '@matatbread/matbot-plugin-api#ItemChange':
          switch (n.namespace) {
            case 'files':    onFileChanged(n, refreshFiles); break;
            case 'skills':   refreshSkills();                break;
            case 'sessions':
              refreshSessions();
              if (n.id === currentSessionId) void refreshTurnFooters();
              break;
            default: break;                                  // a namespace no panel shows
          }
          break;
        // A message added to a conversation outside any turn. The same write raises an ItemChange for the
        // session (refreshing the list above); this one says WHICH messages, so the open thread can show them.
        case '@matatbread/matbot-plugin-api#SessionAppend':
          if (n.sessionId === currentSessionId) void showAppended(n.sessionId, n.messageIds ?? []);
          break;
        // Tool churn refreshes skills (skills are tools, and one may be registered out of band — e.g.
        // the Drive backend restoring matbot-skills at boot); plugin churn refreshes the plugins panel,
        // covering the tool-less plugins the tool registry can't see.
        //
        // A `services` change is the mount table announcing that a registry service was replaced. Only
        // StorageBackend concerns this UI, and it concerns all of it: every panel below lists documents
        // or files read out of the system of record, and swapping it invalidates the lot at once without
        // writing anything — so no per-item ItemChange arrives to say so. Re-read everything rather than
        // waiting for an unrelated change to happen past and refresh a panel by luck.
        case '@matatbread/matbot-plugin-api#RegistryChange':
          // Every panel here is rendered from a tool's output, so all of them follow tool churn — a plugin
          // arriving or leaving changes what they should show. Each refresher is debounced, so a boot's
          // burst of registrations collapses to one pass per panel.
          if (n.registry === 'tools') {
            refreshSkills(); refreshFiles(); refreshSessions(); syncCapabilities();
            // A "plugin not loaded" notice is derived state too, and the one banner not attached to a panel
            // that re-reads had no way to go away — it sat there contradicting a feature that now works.
            // Keyed on the name so it is not dismissed while still true: the workspace banner self-heals
            // because refreshFiles redraws its panel, and this one has no panel to redraw.
            if (n.name === 'session_edit' && n.operation === 'added') {
              document.getElementById('edit-session-banner')?.remove();
            }
          }
          else if (n.registry !== 'services')                             refreshPlugins();
          else if (n.name === 'StorageBackend') { refreshSessions(); refreshSkills(); refreshFiles(); }
          break;
        default: break;
      }
    }
  })();

  // A file changed. The workspace panel shows one content namespace, so ignore the rest. An already-
  // listed row updates in place from the advisory `detail` (cosmetic only — size and the updated dot);
  // anything else re-lists, which is also how a first share, a copy, or a delete reaches the list.
  function onFileChanged(n, refreshFiles) {
    if (n.operation === 'deleted') { refreshFiles(); return; }
    const meta = n.detail || {};
    if (meta.namespace !== 'workspace') return;
    const { name } = meta;
    const item = document.getElementById('file-list')?.querySelector('[data-name="' + CSS.escape(name) + '"]');
    updatedFiles.add(name);
    if (!item) { refreshFiles(); return; }
    item.classList.add('updated');
    const sizeEl = item.querySelector('.file-size');
    if (sizeEl && meta.size !== undefined) sizeEl.textContent = formatSize(meta.size);
  }

  renderSessions(sessions);

  // Dismiss open divider menus on any background click.
  document.addEventListener('click', () => {
    document.querySelectorAll('.msg-divider.open').forEach(d => d.classList.remove('open'));
  });

  const rawFragment = splitHashProfile(hashFragment(), profileNames).rest;
  const tildeIdx    = rawFragment.indexOf('~');
  const fragmentSid = tildeIdx >= 0 ? rawFragment.slice(0, tildeIdx) : rawFragment;
  const fragmentNav = tildeIdx >= 0 ? (() => { try { return JSON.parse(rawFragment.slice(tildeIdx + 1)); } catch { return null; } })() : null;
  // A session named in the fragment is one the reader navigated to; the fallback is the UI choosing the
  // most recently updated session by itself, which must dwell before it is marked read.
  const fromFragment = fragmentSid !== '' && sessions.some(s => s.id === fragmentSid);
  const startId      = fromFragment ? fragmentSid : sessions[0]?.id;
  if (startId === 'new') {
    await handleNewSession();
  } else if (startId) {
    await openSession(startId, fragmentNav?.msg, fromFragment ? 'user' : 'boot');
  } else {
    showEmpty();
    setBusyState(false);
  }
  loadFiles();
  loadPlugins();
  loadSkills();
}

// ── File drag-drop + upload button ───────────────────────────────────────────

const filesSectionEl = document.querySelector('[data-section="files"]');
if (filesSectionEl) {
  filesSectionEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    filesSectionEl.classList.add('drop-over');
  });
  filesSectionEl.addEventListener('dragleave', (e) => {
    if (!filesSectionEl.contains(e.relatedTarget)) filesSectionEl.classList.remove('drop-over');
  });
  filesSectionEl.addEventListener('drop', (e) => {
    e.preventDefault();
    filesSectionEl.classList.remove('drop-over');
    if (e.dataTransfer?.files.length) uploadFiles(e.dataTransfer.files);
  });
}

document.getElementById('upload-btn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('upload-input')?.click();
});
document.getElementById('upload-input')?.addEventListener('change', function() {
  if (this.files?.length) { uploadFiles(this.files); this.value = ''; }
});

window.addEventListener('hashchange', async () => {
  // Mirror the load-time parse in initProfiles. A profile that differs from the active one is a switch —
  // adopt it and reload, keeping the fragment so the reloaded page opens what the link names. One that
  // matches stays in the fragment: the address bar is what gets shared.
  const { profile: hashProfile, rest } = splitHashProfile(hashFragment(), profileNames);
  if (profilesActive && hashProfile !== undefined && hashProfile !== currentProfileName()
      && (hashProfile === null || profileNames.has(hashProfile))) { adoptProfile(hashProfile); return; }
  const raw      = rest;
  const ti       = raw.indexOf('~');
  const id       = ti >= 0 ? raw.slice(0, ti) : raw;
  const nav      = ti >= 0 ? (() => { try { return JSON.parse(raw.slice(ti + 1)); } catch { return null; } })() : null;
  if (id === 'new') {
    await handleNewSession();
  } else if (id && id !== currentSessionId) {
    await openSession(id, nav?.msg).catch(console.error);
  } else if (id === currentSessionId && nav?.msg !== undefined) {
    history.replaceState(null, '', location.pathname + '#' + sessionHash(id));
    scrollToMsgIdx(nav.msg);
  }
});

// ── Profile selector ────────────────────────────────────────────────────────────
// Capability-gated on the `profile` storage tool: if it isn't registered (no profile-aware storage
// backend), the whole feature stays hidden and the UI is unchanged. The active profile lives per-browser
// in localStorage; the transport sends it as the x-matbot-principal header so the server routes this
// browser's sessions to that profile's partition. Switching reloads the page — the least-code way to
// re-open every stream/list under the new identity. "Global" (no profile) is the shared base storage.
const PROFILE_LS = 'matbot.profile';

function currentProfileName() { try { return localStorage.getItem(PROFILE_LS) || null; } catch { return null; } }

// Switching rewrites the fragment for the new profile before reloading: it is read on load, and would
// otherwise switch straight back to the profile it names.
function selectProfile(name) {
  history.replaceState(null, '', location.pathname + '#' + sessionHash(currentSessionId ?? '', undefined, name));
  adoptProfile(name);
}

function adoptProfile(name) {
  try { if (name) localStorage.setItem(PROFILE_LS, name); else localStorage.removeItem(PROFILE_LS); } catch { /* ignore */ }
  location.reload();
}

// The fragment that addresses a session (and optionally a message in it): `[<profile>:]<session>~<params>`.
// The profile is always written, because the receiver of a link resolves it under whatever profile THEIR
// browser has active — and Global is written as no prefix, so Global links are unchanged.
function sessionHash(id, nav, profile = currentProfileName()) {
  return (profile ? profile + ':' : '') + id + (nav ? '~' + JSON.stringify(nav) : '');
}

function hashFragment() {
  const raw = location.hash.slice(1);
  try { return decodeURIComponent(raw); } catch { return raw; }
}

// Split the profile off a fragment. `profile` is a name, `null` for Global — a session with no prefix,
// which is what such a link has always meant — or `undefined` when the fragment names no session to
// place (empty, or `new`, which is a command to this tab rather than a link). The colon split is
// syntactic: session ids never contain one, and `<params>`' colons come after the `~`. Only a lone
// `<profile>` (the profile menu's link) needs `validNames`, being otherwise indistinguishable from a
// session id.
function splitHashProfile(raw, validNames) {
  const ti    = raw.indexOf('~');
  const colon = (ti >= 0 ? raw.slice(0, ti) : raw).indexOf(':');
  if (colon >= 0) return { profile: raw.slice(0, colon) || null, rest: raw.slice(colon + 1) };
  if (raw && ti < 0 && validNames.has(raw)) return { profile: raw, rest: '' };
  return { profile: raw && raw !== 'new' ? null : undefined, rest: raw };
}

// Copy `text` to the clipboard, falling back to a hidden textarea + execCommand on plain-HTTP contexts
// where the async clipboard API is unavailable (mirrors the message copy-link path).
async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* denied — fall through */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand('copy'); } catch { /* */ }
  ta.remove();
  return ok;
}

// A checklist of isolatable namespaces for the profile menu. `available` is the backend's observed set (a
// lower bound); `selected` is the profile's current isolated set. Their union is shown, so a namespace the
// profile already isolates appears even if nothing has touched it yet this session. Returns the element and
// a `current()` reading the checked namespaces.
function namespaceChecklist(available, selected) {
  const box  = document.createElement('div');
  box.className = 'pm-ns';
  const all  = [...new Set([...available, ...selected])].sort();
  const cbs  = new Map();
  if (!all.length) {
    const empty = document.createElement('div');
    empty.className = 'pm-ns-empty';
    empty.textContent = 'No namespaces observed yet.';
    box.appendChild(empty);
  }
  for (const ns of all) {
    const lab = document.createElement('label');
    lab.className = 'pm-ns-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = selected.includes(ns);
    cbs.set(ns, cb);
    lab.appendChild(cb);
    lab.appendChild(document.createTextNode(ns));
    box.appendChild(lab);
  }
  return { box, current: () => [...cbs].filter(([, cb]) => cb.checked).map(([ns]) => ns) };
}

// A control this UI built out of a tool call is DERIVED from the tool registry, so it has to track the
// registry — in both directions. Neither direction is hypothetical: a plugin's `setup()` may itself call
// `loadPlugin()` (google-drive, per-user bootstrap plugins), so a capability can register arbitrarily late
// and beat any deadline the server picks for "boot is over"; and a plugin can be unloaded from this very
// UI's plugins panel, so one can leave while the page is up.
//
// `profilesActive` used to be a one-way latch set at boot, which got both wrong: an install whose profiles
// plugin loaded late never showed the panel however long you waited, and one that unloaded it went on
// offering sharing operations that 404. So re-derive rather than remember.
//
// Debounced, because a boot announces dozens of tools and each one arrives as its own notification.
let profilesWired       = false;  // the menu's listeners, attached once regardless of arrivals/departures
let capabilitySyncTimer = null;
let capabilitySyncing   = false;
function syncCapabilities() {
  if (capabilitySyncTimer !== null) return;
  capabilitySyncTimer = setTimeout(async () => {
    capabilitySyncTimer = null;
    // One at a time. Mid-boot a probe for an absent tool does not 404 immediately — the server holds an
    // unknown name until the tool registry settles — so without this the burst of registrations would
    // stack several long requests instead of asking again once the first has answered.
    if (capabilitySyncing) { syncCapabilities(); return; }
    capabilitySyncing = true;
    try {
      if (!profilesActive) {
        await initProfiles();                          // probes; a 404 leaves it off and costs nothing
        if (profilesActive) { refreshSessions(); loadFiles(); }
        return;
      }
      try { await callTool('profile_action', { action: 'list' }); }
      catch { withdrawProfiles(); }
    } finally { capabilitySyncing = false; }
  }, 400);
}

async function initProfiles() {
  let profiles;
  try { profiles = (await callTool('profile_action', { action: 'list' })).profiles; }
  catch { return; }                                   // tool absent ⇒ no profile-aware storage ⇒ feature off

  profilesActive = true;                               // storage is profile-aware ⇒ the sharing UI can appear
  updateHeaderBtns();

  const btn   = document.getElementById('profile-btn');
  const menu  = document.getElementById('profile-menu');
  const label = document.getElementById('profile-btn-label');
  if (!btn || !menu || !label) return;

  // Honour the fragment's profile BEFORE any session/tool call reads the active profile (the transport
  // sends it from localStorage per request). Done here at load — no reload, since nothing has opened under
  // the old identity yet (unlike a live switch). A name that is no longer a profile is ignored. The fragment
  // keeps its prefix: init() splits it again, and the address bar is what gets shared.
  const validNames = new Set(profiles.map(p => p.name));
  profileNames = validNames;                            // share with the hashchange handler
  const { profile: hashProfile } = splitHashProfile(hashFragment(), validNames);
  if (hashProfile === null) {
    try { localStorage.removeItem(PROFILE_LS); } catch { /* ignore */ }
  } else if (hashProfile !== undefined && validNames.has(hashProfile)) {
    try { localStorage.setItem(PROFILE_LS, hashProfile); } catch { /* ignore */ }
  }

  const active = currentProfileName();
  label.textContent = active || 'Global';
  btn.hidden = false;

  const render = (list, namespaces) => {
    menu.innerHTML = '';
    // `p` is a profile { name, isolated } or null for the base/"global" identity (no isolation, not editable).
    const row = (p) => {
      const name = p && p.name;
      const item = document.createElement('div');
      item.className = 'pm-item' + ((name || null) === active ? ' active' : '');
      const nm = document.createElement('span');
      nm.className = 'pm-name';
      nm.textContent = name || 'Global (shared)';
      item.appendChild(nm);
      item.addEventListener('click', () => selectProfile(name));
      if (!name) { menu.appendChild(item); return; }

      // Isolated-namespaces editor: the gear toggles a checklist panel (a menu sibling of the row, so its
      // clicks never bubble into the row's select-and-reload handler). Apply writes the whole set at once.
      const panel = document.createElement('div');
      panel.className = 'pm-ns-panel'; panel.hidden = true;
      const gear = document.createElement('button');
      gear.className = 'pm-ns-btn'; gear.title = 'Edit isolated namespaces'; gear.textContent = '⚙';
      gear.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!panel.hidden) { panel.hidden = true; return; }
        panel.innerHTML = '';
        const { box, current } = namespaceChecklist(namespaces, p.isolated || []);
        const actions = document.createElement('div');
        actions.className = 'pm-ns-actions';
        const apply  = document.createElement('button'); apply.textContent = 'Apply';
        const status = document.createElement('span');   status.className = 'pm-ns-status';
        apply.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const next = current();
          try { await callTool('profile_action', { action: 'set_isolated', name, isolated: next }); }
          catch (err) { status.textContent = String(err); return; }
          p.isolated = next;                            // reflect the persisted set without collapsing the panel
          status.textContent = 'Saved';
        });
        actions.appendChild(apply); actions.appendChild(status);
        panel.appendChild(box); panel.appendChild(actions);
        panel.hidden = false;
      });

      const link = document.createElement('button');
      link.className = 'pm-link'; link.title = 'Copy shareable link'; link.textContent = '\u{1F517}';
      link.addEventListener('click', async (e) => {
        e.stopPropagation();
        const url = location.origin + location.pathname + '#' + encodeURIComponent(name);
        const ok  = await copyToClipboard(url);
        const was = link.textContent;
        link.textContent = ok ? '✓' : '✗';
        setTimeout(() => { link.textContent = was; }, 1200);
      });

      const del = document.createElement('button');
      del.className = 'pm-del'; del.title = 'Delete profile'; del.textContent = '✕';
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm('Delete profile "' + name + '"? Its stored data is left on disk.')) return;
        try { await callTool('profile_action', { action: 'delete', name }); } catch (err) { alert(String(err)); return; }
        if (currentProfileName() === name) { selectProfile(null); return; }
        refresh();
      });

      item.appendChild(gear); item.appendChild(link); item.appendChild(del);
      menu.appendChild(item);
      menu.appendChild(panel);
    };
    row(null);                                        // the base / "global" identity
    for (const p of list) row(p);

    const newRow = document.createElement('div');
    newRow.className = 'pm-new';
    const input = document.createElement('input');
    input.type = 'text'; input.placeholder = 'New profile name';
    const add = document.createElement('button');
    add.textContent = 'Create';
    newRow.appendChild(input); newRow.appendChild(add);

    // Namespace chooser for the new profile — collapsed, defaulting to `sessions` (the backend's default),
    // so `create` sends the same set unless the user opens it and changes the selection.
    const choose = document.createElement('div');
    choose.className = 'pm-ns-choose';
    const toggle = document.createElement('button');
    toggle.type = 'button'; toggle.className = 'pm-ns-toggle'; toggle.textContent = 'Isolated namespaces ▾';
    const { box: createBox, current: createCurrent } =
      namespaceChecklist(namespaces, namespaces.includes('sessions') ? ['sessions'] : []);
    createBox.hidden = true;
    toggle.addEventListener('click', (e) => { e.stopPropagation(); createBox.hidden = !createBox.hidden; });
    choose.appendChild(toggle); choose.appendChild(createBox);

    const create = async () => {
      const name = input.value.trim();
      if (!name) return;
      try { await callTool('profile_action', { action: 'create', name, isolated: createCurrent() }); }
      catch (err) { alert(String(err)); return; }
      selectProfile(name);                            // switch to the freshly-created profile
    };
    add.addEventListener('click', create);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') create(); });
    menu.appendChild(newRow);
    menu.appendChild(choose);
  };

  const refresh = async () => {
    let list = [], namespaces = [];
    try {
      const [listed, ns] = await Promise.all([
        callTool('profile_action', { action: 'list' }),
        callTool('profile_action', { action: 'available_namespaces' }),
      ]);
      list = listed.profiles; namespaces = ns;
    } catch { /* keep last */ }
    render(list, namespaces);
  };

  // Wired once, however many times this runs. The plugin can come and go (see syncCapabilities), and the
  // menu is re-rendered per open by `refresh` anyway — so re-attaching here would only stack duplicate
  // handlers, one per arrival. `menu` and `btn` are looked up by id, so the first closure stays valid.
  if (!profilesWired) {
    profilesWired = true;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (menu.hidden) {
        const r = btn.getBoundingClientRect();
        menu.style.left = r.left + 'px';
        menu.style.top  = (r.bottom + 4) + 'px';
        refresh();
        menu.hidden = false;
      } else {
        menu.hidden = true;
      }
    });
    document.addEventListener('click', (e) => {
      if (!menu.hidden && !menu.contains(e.target) && e.target !== btn && !btn.contains(e.target)) menu.hidden = true;
    });
  }

  refresh();                                          // initial render, also pulling the isolatable-namespace set
}

// Withdraw the profile UI: its tool has gone, so every control built out of it is now offering operations
// that 404. Leaves the listeners attached (they are harmless with the button hidden) and re-reads the two
// panels that render ownership, since theirs went with it.
function withdrawProfiles() {
  profilesActive = false;
  profileNames   = new Set();
  const btn  = document.getElementById('profile-btn');
  const menu = document.getElementById('profile-menu');
  if (btn)  btn.hidden  = true;
  if (menu) menu.hidden = true;
  updateHeaderBtns();
  refreshSessions();
  loadFiles();
}

// ── Sharing (chat-header) ─────────────────────────────────────────────────────────
// The share button is capability-gated on the same `profile` tool as the profile selector, and only
// appears once a session is open (there's nothing to share otherwise). Clicking pops a small menu of
// target profiles (those that isolate `sessions`, minus the active one) and POSTs `share` per pick.
function updateHeaderBtns() {
  if (filesBtn) filesBtn.hidden = !currentSessionId;
  const filesMenu = document.getElementById('files-menu');
  if (filesMenu) filesMenu.hidden = true;            // it lists the session it was opened on
  if (shareBtn) shareBtn.hidden = !(profilesActive && currentSessionId);
}

// Resolve ownership of the open session and reflect it: a session shared IN from another profile can't be
// re-shared (hide the button) and is read-only (show a badge — writes to it are rejected by the backend
// and surface as a turn error). Owned/new sessions clear the badge and show the button. Guarded against a
// late resolve after the user navigated away.
async function refreshShareState(sessionId, ownerOf = sessionOwner(sessionId)) {
  const badge = document.getElementById('readonly-badge');
  if (badge) badge.hidden = true;
  setComposerReadOnly(false);                          // optimistic: owned/new until the owner call says otherwise
  updateHeaderBtns();
  const owner = await ownerOf;
  if (sessionId !== currentSessionId) return;
  if (owner != null) {                                 // '' = owned by global/base; null = owned by me
    if (shareBtn) shareBtn.hidden = true;
    if (badge) { badge.textContent = 'read-only · ' + (owner || 'global'); badge.hidden = false; }
    setComposerReadOnly(true, owner);
  }
}

// The owner of a session, from the viewer's side: null = the viewer, '' = Global (the base storage), else
// the owning profile. Only a session shared IN is owned by anyone else.
async function sessionOwner(sessionId) {
  if (!profilesActive || !sessionId) return null;
  try {
    const r = await callTool('share', { action: 'owner', namespace: 'sessions', id: sessionId });
    return 'owner' in r ? r.owner : null;
  } catch { return null; }
}

// Disable the composer for a shared-in (read-only) session: the textarea is disabled and the send button
// is gated via CSS (a class, not `disabled`, so setStop's busy handling doesn't fight it). The backend
// rejects the write regardless — this just spares the user a doomed submit. `owner` (the partition that
// can modify it; '' = global/base) is named in the placeholder so the user knows who to ask.
function setComposerReadOnly(ro, owner) {
  composerReadOnly = ro;
  const row = document.getElementById('input-row');
  if (row) row.classList.toggle('read-only', ro);
  inputEl.disabled = ro;
  inputEl.placeholder = ro
    ? `This conversation was shared by "${owner || 'global'}" and is read-only.`
    : 'Shift+⬅️ to send, ⬅️ for newline';
}

function setupShare() {
  const menu = document.getElementById('share-menu');
  if (!shareBtn || !menu) return;

  const open = async () => {
    if (!currentSessionId) return;
    menu.innerHTML = '';
    const loading = document.createElement('div');
    loading.className = 'sm-title'; loading.textContent = 'Loading profiles…';
    menu.appendChild(loading);
    const r = shareBtn.getBoundingClientRect();
    menu.style.left = 'auto';
    menu.style.right = (window.innerWidth - r.right) + 'px';
    menu.style.top   = (r.bottom + 6) + 'px';
    menu.hidden = false;

    let profiles;
    try { profiles = (await callTool('profile_action', { action: 'list' })).profiles; }
    catch { menu.hidden = true; return; }
    const active  = currentProfileName();
    const targets = profiles.filter(p => p.name !== active && (p.isolated || []).includes('sessions'));

    menu.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'sm-title';
    title.textContent = targets.length
      ? 'Share this conversation with:'
      : 'No other profile isolates "sessions" to share into.';
    menu.appendChild(title);

    for (const p of targets) {
      const item   = document.createElement('div');
      item.className = 'pm-item';
      const nm     = document.createElement('span'); nm.className = 'pm-name'; nm.textContent = p.name;
      const status = document.createElement('span'); status.className = 'sm-status';
      item.appendChild(nm); item.appendChild(status);
      item.addEventListener('click', async (e) => {
        e.stopPropagation();
        status.textContent = '…'; item.title = '';
        try {
          await callTool('share', { namespace: 'sessions', id: currentSessionId, target: p.name });
          status.textContent = '✓';
        } catch (err) {
          status.textContent = '✗'; item.title = String(err && err.message || err);
        }
      });
      menu.appendChild(item);
    }
  };

  shareBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const filesMenu = document.getElementById('files-menu');
    if (filesMenu) filesMenu.hidden = true;
    if (menu.hidden) open(); else menu.hidden = true;
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && e.target !== shareBtn && !shareBtn.contains(e.target)) menu.hidden = true;
  });
}

setupShare();

// ── Session files (chat-header) ───────────────────────────────────────────────────
// What this conversation made and what it was given: workspace files a turn of it last wrote, and the media
// people attached to it. Each half is a query on `sessionId` through its own tool, so a half whose plugin
// is not loaded says so and the other still lists. A pick is opened at the address url_for_resource gives,
// the server's own answer to where it serves a stored file, rather than a path assembled here.
const SESSION_FILES_LIMIT = 200;

async function openSessionFiles(menu) {
  const sid = currentSessionId;
  if (!sid) return;
  menu.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'fm-note'; loading.textContent = 'Loading files…';
  menu.appendChild(loading);
  const r = filesBtn.getBoundingClientRect();
  menu.style.left  = 'auto';
  menu.style.right = (window.innerWidth - r.right) + 'px';
  menu.style.top   = (r.bottom + 6) + 'px';
  menu.hidden = false;

  /** @type {import('@matatbread/matbot-plugin-api').Filter} */
  const where = { op: 'eq', field: 'sessionId', value: sid };
  const [work, media] = await Promise.allSettled([
    callTool('workspace_action', { action: 'query', where, sort: [{ field: 'name', dir: 'asc' }], limit: SESSION_FILES_LIMIT }),
    callTool('media_action',     { action: 'query', where, limit: SESSION_FILES_LIMIT }),
  ]);
  if (sid !== currentSessionId || menu.hidden) return;   // closed, or the reader moved on
  menu.innerHTML = '';
  addSessionFiles(menu, 'Workspace', work, f => ({
    label: f.name, name: f.name, size: f.size, title: f.name + ' · ' + f.mimeType,
    remove: async () => { await callTool('workspace_action', { action: 'delete', name: f.name }); loadFiles(); },
  }));
  // A media file's name in the store is its id; what the person called it is `originalName`.
  addSessionFiles(menu, 'Attached', media, m => ({
    label: m.originalName ?? m.id, name: m.id, fileId: m.id, size: m.size, image: m.mimeType.startsWith('image/'),
    title: (m.originalName ?? m.id) + ' · ' + m.mimeType + ' · ' + new Date(m.createdAt).toLocaleString(),
    remove: () => callTool('media_action', { action: 'delete', id: m.id }),
  }));
}

function addSessionFiles(menu, heading, settled, describe) {
  const head = document.createElement('div');
  head.className = 'fm-head'; head.textContent = heading;
  menu.appendChild(head);
  const note = (text, title) => {
    const el = document.createElement('div');
    el.className = 'fm-note'; el.textContent = text;
    if (title) el.title = title;
    menu.appendChild(el);
  };
  if (settled.status === 'rejected') { note('unavailable', String(settled.reason?.message ?? settled.reason)); return; }
  const { items, cursor } = settled.value;
  if (!items.length) { note('none'); return; }
  for (const raw of items) {
    const item = describe(raw);
    const row  = document.createElement('div');
    row.className = 'pm-item' + (item.image ? ' fm-image' : ''); row.title = item.title;
    if (item.image) {
      // Through the same URL the conversation's own thumbnails use; one that will not load leaves the name.
      const img = document.createElement('img');
      img.className = 'fm-thumb'; img.alt = ''; img.loading = 'lazy';
      img.onerror = () => img.remove();
      void resolveMediaUrl(item.fileId).then(u => { if (u) img.src = u; else img.remove(); });
      row.appendChild(img);
    }
    const nm   = document.createElement('span'); nm.className = 'pm-name'; nm.textContent = item.label;
    const size = document.createElement('span'); size.className = 'fm-size'; size.textContent = formatSize(item.size);
    // The size gives way to a delete on hover: one cell, so the row does not reflow.
    const end  = document.createElement('span'); end.className = 'fm-end';
    const del  = document.createElement('button');
    del.className = 'fm-del'; del.textContent = '\u00d7'; del.title = 'Delete ' + item.label;
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (row.classList.contains('fm-busy')) return;
      row.classList.add('fm-busy');
      try { await item.remove(); row.remove(); }
      catch (err) { row.classList.remove('fm-busy'); alert('Delete failed: ' + (err?.message ?? err)); }
    });
    end.appendChild(size); end.appendChild(del);
    row.appendChild(nm); row.appendChild(end);
    row.addEventListener('click', (e) => { e.stopPropagation(); void openSessionFile(item, row); });
    menu.appendChild(row);
  }
  if (cursor) note('first ' + items.length + ' shown');
}

async function openSessionFile(item, row) {
  if (row.classList.contains('fm-busy')) return;
  // url_for_resource is the node server's: in-process there is no route to name, so the transport
  // materialises the bytes itself.
  if (T.hostRuntime !== 'node') {
    if (!item.fileId) { T.openFile('workspace', item.name); return; }
    const url = await T.mediaUrl(item.fileId).catch(() => null);
    if (url) window.open(url, '_blank', 'noopener'); else alert('"' + item.label + '" is not viewable.');
    return;
  }
  // Opened before the lookup, while this is still a click: some browsers block a window opened after an await.
  const win = window.open('', '_blank');
  row.classList.add('fm-busy');
  try {
    const { url } = await callTool('url_for_resource', { name: item.name });
    if (!url) { win?.close(); alert('"' + item.label + '" is not viewable.'); return; }
    const href = new URL(url, location.href).href;
    if (win) { win.opener = null; win.location.replace(href); }
    else window.open(href, '_blank', 'noopener');
  } catch (e) {
    win?.close();
    alert('Could not open "' + item.label + '":\n\n' + (e?.message ?? e));
  } finally {
    row.classList.remove('fm-busy');
  }
}

function setupSessionFiles() {
  const menu = document.getElementById('files-menu');
  if (!filesBtn || !menu) return;
  // Not stopped: the share menu's outside-click closes it, and this menu's own ignores its button.
  filesBtn.addEventListener('click', () => {
    if (menu.hidden) void openSessionFiles(menu); else menu.hidden = true;
  });
  document.addEventListener('click', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && !filesBtn.contains(e.target)) menu.hidden = true;
  });
}

setupSessionFiles();

init().catch(console.error);
