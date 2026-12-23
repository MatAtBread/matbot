// NO Web Crypto in this file. `crypto.randomUUID` and `crypto.subtle` require a SECURE CONTEXT, so they
// are undefined over plain HTTP to anything but localhost — which is how a test or LAN deployment is
// normally reached. host-web's page loader (host-web/src/page-loader.js) shims them, but that loader
// runs only where matbot itself runs in the page; in server-backed mode this file is served bare and there is no shim.
// "The runtime is Node, where Web Crypto is always available" is true of the RUNTIME and says nothing
// about this page. Need an identity here? Use object identity, an index, or a server-minted id.

// ── State ─────────────────────────────────────────────────────────────────────

// localStorage keys
const LS_FONT_SIZE      = 'fontSize';
const LS_PROVIDER       = 'provider';
const LS_STEER_MODE     = 'steerMode';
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
// Session id → owning profile id for sessions shared IN from another profile (read-only here). Refreshed
// with the session list in one `share`/`owner`/`*` call; empty when profiles are inactive.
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
const archivedBadge  = /** @type {HTMLButtonElement} */ (document.getElementById('archived-badge'));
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
// `blob:` is allowed beside DOMPurify's own schemes because in-process that is what url_for_resource
// returns; a blob: URL resolves only in the origin that minted it, so it names nothing from elsewhere.
const PURIFY = {
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|blob):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  ADD_TAGS:    ['iframe'],
  ADD_ATTR:    ['allowfullscreen', 'frameborder'],
  FORBID_TAGS: ['style', 'form', 'meta', 'base', 'link', 'object', 'embed'],
};
if (typeof DOMPurify !== 'undefined') {
  DOMPurify.setConfig(PURIFY);   // passed with each call it is parsed again each time, which is half the cost of a message
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName !== 'IFRAME') return;
    node.removeAttribute('data-mb-embed');           // only this hook marks a frame for the bridge
    node.setAttribute('sandbox', EMBED_SANDBOX);
    const src = node.getAttribute('src');
    if (src === null) return;
    let url;
    try { url = new URL(src, location.href); } catch { node.removeAttribute('src'); return; }
    if (url.origin !== location.origin || url.protocol === 'blob:') return;
    node.removeAttribute('src');
    node.setAttribute('data-mb-embed', url.pathname + url.search);
  });
}

// The browser's own sanitiser, where it has one: about ten times quicker, and a streaming reply is sanitised
// again on every frame. It takes only what markdown itself makes. A text with raw HTML in it goes to DOMPurify,
// because this one never keeps an <iframe> and lets an `id` or `name` shadow the page's own. Which of the two
// a text goes to decides how much of it survives, never whether it is safe: both remove what runs.
//
// `removeUnsafe` tells the standard API from the trial of the same name that came before it.
const MARKDOWN = 'setHTML' in Element.prototype && typeof Sanitizer !== 'undefined' && 'removeUnsafe' in Sanitizer.prototype
  ? new Sanitizer({
      elements: [
        'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'em', 'strong', 'del', 'blockquote', 'ul', 'li', 'pre',
        'table', 'thead', 'tbody', 'tr',
        { name: 'ol',    attributes: ['start'] },
        { name: 'code',  attributes: ['class'] },
        { name: 'th',    attributes: ['align'] },
        { name: 'td',    attributes: ['align'] },
        { name: 'input', attributes: ['type', 'checked', 'disabled'] },
        { name: 'a',     attributes: ['href', 'title'] },
        { name: 'img',   attributes: ['src', 'alt', 'title'] },
      ],
      attributes: [], comments: false, dataAttributes: false,
    })
  : null;

// It refuses `javascript:` and no other scheme, so the rest are held to DOMPurify's rule here, read as it reads
// them: without the white space and control characters a browser ignores in a URL.
/** @param {Element} el @param {string} attr */
function dropOddUrl(el, attr) {
  const url = (el.getAttribute(attr) ?? '').replace(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g, '');
  if (url && !PURIFY.ALLOWED_URI_REGEXP.test(url) && !(el.localName === 'img' && url.startsWith('data:'))) el.removeAttribute(attr);
}

/** @param {Element} el @param {string} text */
function drawMd(el, text) {
  if (!text) { el.textContent = ''; return; }
  const tokens = typeof marked === 'undefined' ? null : marked.lexer(text);
  let raw = false;
  if (tokens) marked.walkTokens(tokens, t => { raw ||= t.type === 'html'; });
  if (tokens && MARKDOWN && !raw) {
    el.setHTML(marked.parser(tokens), { sanitizer: MARKDOWN });
    for (const a of el.querySelectorAll('a[href]'))  dropOddUrl(a, 'href');
    for (const i of el.querySelectorAll('img[src]')) dropOddUrl(i, 'src');
  }
  else if (tokens && typeof DOMPurify !== 'undefined') el.innerHTML = DOMPurify.sanitize(marked.parser(tokens));
  else { el.innerHTML = '<p>' + escHtml(text) + '</p>'; return; }
  for (const a of el.querySelectorAll('a')) { a.setAttribute('target', '_blank'); a.setAttribute('rel', 'noopener noreferrer'); }
  // Added here rather than by a `renderer.code` override, whose signature is marked's to change.
  for (const pre of el.querySelectorAll('pre')) if (!pre.hasAttributes()) pre.insertAdjacentHTML('afterbegin', COPY_BTN_HTML);
}

// The glyph is CSS `::before` content, never a text node, so a message's innerText — which includes its
// code blocks' buttons — copies clean.
const COPY_BTN_HTML = '<button type="button" class="copy-btn" title="Copy" aria-label="Copy"></button>';

// Nearly all the time it takes to draw a conversation is sanitising it, and most of it is off screen. So opening
// one puts every message in place as its plain text, draws the ones in view before the page is painted, and the
// rest a few milliseconds at a time after. Every element is there from the start, for whatever looks one up.
/** @type {Map<Element, string>} element → its markdown, not drawn yet; in document order */
let undrawn = new Map();
let deferDrawing = false;

/** @param {Element} el @param {string} text */
function setMd(el, text) {
  if (deferDrawing) { el.textContent = text ?? ''; undrawn.set(el, text); return; }
  undrawn.delete(el);
  drawMd(el, text);
}

// Whether anything in view was still to be drawn.
function drawInView() {
  const view = messagesEl.getBoundingClientRect();
  const due  = [...undrawn.keys()].filter(el => {
    const r = el.getBoundingClientRect();
    return r.bottom > view.top && r.top < view.bottom;
  });
  for (const el of due) setMd(el, undrawn.get(el));
  return due.length > 0;
}

// Drawing a message changes its height, so what is on screen is put back where it was after each slice. The
// browser's own scroll anchoring is off meanwhile: Safari has none, and two corrections would make a jump.
function drawRest() {
  const mine = undrawn;
  messagesEl.style.overflowAnchor = 'none';
  let owed = 0;   // a scroll lands on a whole pixel, and what is left over adds up across slices
  const slice = () => {
    if (mine !== undrawn) return;
    for (const el of mine.keys()) if (!el.isConnected) mine.delete(el);
    if (mine.size === 0) { messagesEl.style.overflowAnchor = ''; return; }
    const top    = messagesEl.getBoundingClientRect().top;
    const anchor = [...messagesEl.children].find(el => el.getBoundingClientRect().bottom > top);
    const want   = anchor ? anchor.getBoundingClientRect().top - owed : 0;
    const until  = performance.now() + 4;   // laying out what this draws takes longer than drawing it
    drawInView();
    for (const el of [...mine.keys()].reverse()) {
      if (performance.now() >= until) break;
      setMd(el, mine.get(el));
    }
    const off = () => anchor ? anchor.getBoundingClientRect().top - want : 0;
    if (Math.abs(off()) >= 1) programmaticScrollTo(() => { messagesEl.scrollTop += off(); });
    owed = Math.abs(off()) < 1 ? off() : 0;   // more than that is the end of the scroll range
    requestAnimationFrame(slice);
  };
  requestAnimationFrame(slice);
}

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

/** The sessions named, or every one; null when they could not be read. @param {string[]} [sessionIds] */
async function apiListSessions(sessionIds) {
  try {
    const sessions = await callTool('session_action', { action: 'list', ...(sessionIds ? { sessionIds } : {}) });
    sessionsBanner.style.display = 'none';
    // Ownership is a profiles concern the session tool knows nothing about — resolve the whole list's
    // shared-in owners in one call, so every render can gate on it.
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
    return null;
  }
}
// Every trigger for "re-draw the session list" funnels through here, and they coalesce.
//
// Listing everything is the most expensive call this UI makes: the store has no projection, so it reads every
// session document in full — whole message histories — to build a few fields per row. A change says which
// session it was to, so only that one is read and its row replaced; naming none reads the whole list, for
// when what changed is unknown or is all of it.
//
// The trailing debounce joins a click's own refresh and the notification its write causes. Nothing depends on
// the notification arriving: the click names the session itself.
//
// One read at a time, or a whole list asked for earlier could land after a row read later and undo it. What
// is asked for during a read waits for it, as one more read.
let listedSessions   = null;   // as last read; null until it has been, and after a failure, when one row is no use
let sessionsDue      = null;
let sessionsReading  = Promise.resolve();
/** @param {string} [id] the session that changed; omitted, all of them */
function refreshSessions(id, delay = 150) {
  if (!sessionsDue) {
    const due = sessionsDue = { all: false, ids: new Set(), done: null };
    const before = sessionsReading;
    due.done = new Promise(resolve => setTimeout(resolve, delay)).then(() => before).then(async () => {
      sessionsDue = null;
      const rows = due.all || !listedSessions ? null : await apiListSessions([...due.ids]);
      if (rows) {
        // One asked for and not returned is hidden or gone.
        const replaced = new Set([...due.ids, ...rows.map(s => s.id)]);
        listedSessions = [...listedSessions.filter(s => !replaced.has(s.id)), ...rows]
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      } else {
        listedSessions = await apiListSessions();
      }
      renderSessions(listedSessions ?? []);
      return listedSessions ?? [];
    });
    sessionsReading = due.done.catch(() => {});
  }
  if (id === undefined) sessionsDue.all = true; else sessionsDue.ids.add(id);
  return sessionsDue.done;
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
  return fetchSession(id, shownNow(id) && id !== dwellId);
}
async function fetchSession(id, markRead) {
  if (markRead) {
    try { return await callTool('session_action', { action: 'get', sessionId: id, markRead: true }); } catch { /* read plainly */ }
  }
  try { return await callTool('session_action', { action: 'get', sessionId: id }); }
  catch { return null; }
}
// The page already shows it, so nothing comes back but the acknowledgement: a long session is megabytes.
function markShown(id) {
  if (shownNow(id) && id !== dwellId) callTool('session_action', { action: 'mark_read', sessionId: id }).catch(() => { /* stays unread */ });
}
document.addEventListener('visibilitychange', () => { if (currentSessionId) markShown(currentSessionId); });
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
    refreshSessions(id);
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
    const sessions = await refreshSessions(id);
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
  // Its reader is looking at it: a reply that lands after they have moved on is then unread.
  return T.createSession({ read: true });
}

// ── Formatting ────────────────────────────────────────────────────────────────

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// ── Sidebar search ──
// A box over each sidebar list filters what the page has drawn, asking nothing of the server. Every word typed
// must appear; one found in a row counts for every row inside it, so "bash exec" finds the exec tool under
// the bash plugin. A row closed over a match (in a row inside it, or in its code) is opened to show it, and
// closed again when the filter no longer needs it open.

/** @typedef {{ el: HTMLElement, text: string, body?: string, kids?: SearchNode[] }} SearchNode */
/** The rows a list is searched by, as last drawn. `text` and `body` are lower case. */
const searchTrees = new WeakMap();
/** Per view, what is typed in its box: kept while the page is open, as the view is redrawn and revisited. */
const searchQueries = new Map();
/** Each row of a described panel, for the row it is drawn inside. */
const searchNodeOf = new WeakMap();

/** @param {string} key @param {() => HTMLElement | null} listOf */
function makeSearchBox(key, listOf) {
  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'sidebar-search';
  input.placeholder = 'Filter';
  input.setAttribute('aria-label', 'Filter this list');
  input.value = searchQueries.get(key) ?? '';
  const apply = () => {
    if (input.value === '') searchQueries.delete(key); else searchQueries.set(key, input.value);
    const list = listOf();
    if (list) applySearch(list, input.value);
  };
  input.addEventListener('input', apply);
  input.addEventListener('keydown', e => { if (e.key === 'Escape' && input.value !== '') { e.stopPropagation(); input.value = ''; apply(); } });
  return input;
}

/** @param {SearchNode} n @param {string[]} terms */
function searchNode(n, terms) {
  const left = terms.filter(t => !n.text.includes(t) && !n.body?.includes(t));
  let inside = false;
  for (const k of n.kids ?? []) if (searchNode(k, left)) inside = true;
  const shown = left.length === 0 || inside;
  n.el.hidden = !shown;
  if (shown && n.el instanceof HTMLDetailsElement && !n.el.open
      && ((inside && left.length > 0) || terms.some(t => !n.text.includes(t) && n.body?.includes(t)))) {
    n.el.open = true;
    n.el.dataset.searchOpened = '';
  }
  return shown;
}

/** @param {HTMLElement} list @param {string} query */
function applySearch(list, query) {
  /** @type {SearchNode[]} */
  const nodes = searchTrees.get(list) ?? [];
  for (const d of /** @type {NodeListOf<HTMLDetailsElement>} */ (list.querySelectorAll('details[data-search-opened]'))) {
    d.open = false;
    delete d.dataset.searchOpened;
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  let any = false;
  for (const n of nodes) if (searchNode(n, terms)) any = true;
  let none = list.querySelector(':scope > .search-none');
  if (nodes.length > 0 && !any) {
    if (!none) {
      none = document.createElement('div');
      none.className = 'cp-empty search-none';
      none.textContent = 'None match.';
      list.appendChild(none);
    }
  } else none?.remove();
}

/** @param {HTMLElement} list @param {string} key @param {SearchNode[]} nodes */
function searchable(list, key, nodes) {
  searchTrees.set(list, nodes);
  applySearch(list, searchQueries.get(key) ?? '');
}

const searchText = (...parts) => parts.filter(p => p !== undefined && p !== null && p !== '').join('\n').toLowerCase();

{
  const skillList = document.getElementById('skill-list');
  skillList?.before(makeSearchBox('skills', () => skillList));
  sessionListEl.parentElement?.before(makeSearchBox('conversations', () => sessionListEl));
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

  /** @type {SearchNode[]} */
  const nodes = [];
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
    nodes.push({ el: row, text: searchText(s.name, s.toolBinding, s.hidden ? 'hidden' : '', s.candidate ? 'candidate' : '') });
  }
  searchable(el, 'skills', nodes);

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
// blank is unlimited, which stays the default.
function makeCooldownFields(cooldown) {
  const wrap = document.createElement('div');
  wrap.className = 'trigger-cooldown';

  const lbl = document.createElement('div');
  lbl.className = 'cooldown-label';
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
  if (timeEl && at) {                          // accounting that comes later says nothing of the time
    timeEl.textContent = formatTurnTime(at);
    timeEl.title = new Date(at).toLocaleString();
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
// Footers are drawn per VISIBLE turn — a user message and everything up to the next one — not per
// traceId. The two are usually the same and diverge exactly where it matters: a retract-and-rerun
// answers a user turn under a *fresh* traceId, so the turn the reader sees spans two of them, with the
// accounting on the first and the surviving answer on the second. Keying on traceId drew a footer for a
// turn with no answer left (nowhere to put it) and a second, empty one under the answer.
function applyTurnUsageBlocks(messages) {
  const msgs = messages || [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role !== 'user') continue;
    let end = i + 1;
    while (end < msgs.length && msgs[end].role !== 'user') end++;
    const span = msgs.slice(i, end);

    // Everything anchored on this head, whichever traceId within the span produced it.
    const activity = fullestActivity(msgs[i]);
    const entries = activity.length
      ? usageByProvider([{ activity }])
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
    // marker, a robo message). Matching only the last appends a second footer, which shows up as a turn
    // with two timestamps.
    if (wraps.some(w => w.querySelector(':scope > .token-stats'))) continue;
    const footer = makeTurnFooter(entries, at);
    if (!footer) continue;
    // Last in DOM order, which `traces` order does not guarantee.
    wraps.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    wraps[wraps.length - 1].appendChild(footer);
  }
}

// What the open session's turns have spent, by the turn whose user message keeps it: pushed on the session's
// stream (`accounting`) when it is written, which is after the `done` that drew the footer, because a turn's
// spend is not final at its own end (a followup hook runs post-commit, a detached classifier settles whenever
// it settles).
//
// Held as well as drawn, because nothing orders it against what else draws a footer. It can come in one chunk
// with the `done` whose renderer has yet to run, or while a re-read of the session (a detached turn landing)
// that missed it is on its way. Each says all its turn carries, so whichever is fuller is the later.
const turnAccounts = new Map();   // traceId -> TurnEntry[]
function fullestActivity(head) {
  const stored = head.activity ?? [];
  const pushed = turnAccounts.get(head.traceId) ?? [];
  return pushed.length > stored.length ? pushed : stored;
}

// By traceId alone, wherever the turn is: a parallel turn's is in its pane or has been placed ahead of
// another, and a retract-and-rerun's answer is under a traceId of its own, which its entries name. A turn
// with no footer has not finished, and its `done` looks here.
function noteAccounting(turns) {
  for (const { traceId, activity } of turns) {
    turnAccounts.set(traceId, activity);
    for (const t of new Set([traceId, ...activity.map(e => e.traceId)])) {
      const footer = document.querySelector('.message.assistant[data-trace="' + t + '"] > .token-stats');
      if (footer) { fillTurnFooter(footer, usageByProvider([{ activity }])); break; }
    }
  }
}
// What is known of the spend of the turn that `traceId` answered, which a retract-and-rerun keeps on another.
function accountOf(traceId) {
  return turnAccounts.get(traceId) ?? [...turnAccounts.values()].find(a => a.some(e => e.traceId === traceId)) ?? [];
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
  // The list leaves archived sessions out, so the open one being listed means it was restored, here or elsewhere.
  if (sessions.some(s => s.id === currentSessionId)) showArchived(false);
  /** @type {SearchNode[]} */
  const nodes = [];
  for (const s of sessions) {
    const label = (s.title || s.preview || s.id.slice(0, 8)).slice(0, 44);
    const el = document.createElement('div');
    // Busy and prompting are the status stream's, which is never behind; the list's `state` can be, being
    // read when the list was. Unread is the server's alone: it is stored, so it holds across reloads and devices.
    const prompting = promptingSessions.has(s.id);
    const busy      = busySessions.has(s.id) || prompting;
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
    nodes.push({ el, text: searchText(s.title, s.preview, s.id) });
  }
  searchable(sessionListEl, 'conversations', nodes);
}

function makeBubble(className, text, media) {
  const div = document.createElement('div');
  div.className = 'message ' + className;
  // Editing is offered on the bubble itself rather than from the turn divider: the thing being changed
  // is the text you are pointing at. The handler is attached unconditionally: whether there is a stored
  // message behind the bubble is asked when it is used (`storedHead`).
  if (className.startsWith('user')) div.addEventListener('dblclick', (e) => {
    if (e.target.closest('a, button, img, audio, textarea, .bubble-media')) return;
    void editUserTurn(div);
  });
  if (media?.length) div.appendChild(makeMediaStrip(media));
  const inner = document.createElement('div');
  inner.className = 'md-body';
  setMd(inner, text);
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

    pane.append(chrome, summary, body, makePaneGrip(pane));
    parallelOverlayEl.appendChild(pane);
    parallelPanes.set(traceId, pane);
    // The overlay is a flex sibling of #messages, so a new pane shortens the scrollport: re-pin the
    // tail of the running turn, which the user is most likely reading.
    scrollMessagesToBottom();
  }
  return pane;
}

// The bottom-right corner, dragged to size the pane. Bounded by the conversation it floats over, so the
// corner cannot be left under the composer or off the page, out of reach.
function makePaneGrip(pane) {
  const grip = document.createElement('div');
  grip.className = 'parallel-grip';
  grip.title = 'Drag to resize';
  grip.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M15 6l-9 9M15 11l-4 4"/></svg>';
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();                     // no text selection, no focus taken from the composer
    grip.setPointerCapture(e.pointerId);
    const r = pane.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, w: r.width, h: r.height };
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const maxW = parallelOverlayEl.clientWidth;
    const maxH = messagesEl.getBoundingClientRect().bottom - pane.getBoundingClientRect().top - 8;
    const w = Math.max(Math.min(240, maxW), Math.min(maxW, drag.w + e.clientX - drag.x));
    const h = Math.max(80, Math.min(maxH, drag.h + e.clientY - drag.y));
    pane.style.setProperty('--pane-w', `${w}px`);
    pane.style.setProperty('--pane-h', `${h}px`);
    pane.classList.add('resized');
  });
  grip.addEventListener('lostpointercapture', () => { drag = null; });
  return grip;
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
  markEditable(div);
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
function appendUserTurn(content, msgIdx, traceId, msgId) {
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
    messagesEl.appendChild(createMsgDivider(msgIdx, traceId, msgId));
  }
  let last = null;
  for (const run of runs) {
    last = makeBubble(run.robo ? 'robo' : 'user', run.text, run.media);
    if (!run.robo) markEditable(last);
    if (msgId) last.dataset.msgId = msgId;
    // Tag with the turn's traceId so a replayed `queued` for this still-running turn adopts the
    // existing bubble (renderTurn) instead of drawing a second one.
    if (traceId) last.dataset.trace = traceId;
    messagesEl.appendChild(last);
  }
  if (!deferDrawing) scrollMessagesToBottom();   // a whole conversation is scrolled once, not laid out per message
  return last;
}

function createMsgDivider(msgIdx, traceId, msgId) {
  const div = document.createElement('div');
  div.className = 'msg-divider';
  if (msgIdx !== undefined) div.dataset.msgIdx = msgIdx;
  if (traceId) div.dataset.trace = traceId;
  if (msgId) div.dataset.msgId = msgId;

  const line = document.createElement('div');
  line.className = 'msg-divider-line';
  div.appendChild(line);

  /** @type {Promise<{ index: number, message: any } | undefined>} */
  let head = Promise.resolve(undefined);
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
    btn.addEventListener('click', (e) => { e.stopPropagation(); handleDividerAction(div, action, head); });
    // Asked before the click, which a browser may refuse the clipboard to if it has to wait.
    if (action === 'copy-link') btn.addEventListener('pointerenter', () => { head = storedHead(div).catch(() => undefined); });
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

// The stored user message of the turn a divider or bubble was drawn for: `{ index, message }`, or undefined.
//
// Asked when it is needed, never remembered from when it was drawn. A place in the session does not keep: a
// parallel reply is placed ahead of the turn that is running, or that has answered while its followup hooks
// judge it, and everything from there on moves. A page that kept an index then cut, forked or edited at the
// message before the one pointed at. So a node carries its message's id, or, drawn from the stream, which
// tells no id, its turn's traceId; and an edit is made by id.
async function storedHead(el) {
  const { msgId, trace } = el.dataset;
  if (!currentSessionId || (!msgId && !trace)) return undefined;
  const { messages } = await callTool('session_action', { action: 'messages', sessionId: currentSessionId,
    ...(msgId ? { messageIds: [msgId] } : { traceId: trace }) });
  return messages.find(m => m.message.role === 'user');
}

async function handleDividerAction(divider, action, opened) {
  divider.classList.remove('open');
  const head  = (action === 'copy-link' ? await opened : undefined) ?? await storedHead(divider).catch(() => undefined);
  const msgId = head?.message.id ?? divider.dataset.msgId;

  if (action === 'copy-link') {
    const hash = sessionHash(currentSessionId, head !== undefined ? { msg: head.index } : undefined);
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

  if (!currentSessionId) return;
  if (msgId === undefined) { alert('That message is no longer in this conversation.'); return; }

  try {
    if (action === 'fork') {
      const result = await callTool('session_edit', { action: 'fork', sessionId: currentSessionId, msgId });
      if (result?.newSessionId) {
        await openSession(result.newSessionId);
        refreshSessions(result.newSessionId);
      }
    } else if (action === 'cut') {
      if (!confirm('Delete all messages from this point forward?')) return;
      await callTool('session_edit', { action: 'cut', sessionId: currentSessionId, msgId });
      const session = await apiGetSession(currentSessionId);
      if (session) renderSession(session);
    } else if (action === 'split') {
      if (!confirm('Split session at this point? Messages before will be moved to a new session.')) return;
      const result = await callTool('session_edit', { action: 'split', sessionId: currentSessionId, msgId });
      // `deferred` is the running turn's own session; this endpoint runs outside any turn (a stub
      // ctx.session), so the edit is always applied inline here and the ids are present.
      if (result && 'newSessionId' in result) {
        // Navigate to the current (trimmed) session
        await openSession(result.currentSessionId);
        refreshSessions(result.currentSessionId);
        refreshSessions(result.newSessionId);
      }
    } else if (action === 'compact') {
      if (!confirm('Hide thinking blocks and tool calls before this point from the model?\n\nThey are not deleted: each stays in the conversation, collapsed, for you to open.')) return;
      await callTool('session_edit', { action: 'compact', sessionId: currentSessionId, msgId });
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
        await callTool('session_edit', { action: 'summarise', sessionId: currentSessionId, msgId, provider });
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

// The title is the only affordance the bubble has.
function markEditable(bubble) {
  bubble.title = 'Double-click to edit and resend';
}

// Edit a committed user turn in place and send it again. Replaces the rendered markdown with a plain
// textarea over the stored text — the bubble shows it drawn, so the source has to come from the
// session, not the DOM. Only the human blocks are offered: robo blocks were injected by hooks (a
// `contextual` trigger) and will be injected afresh by the new turn, so carrying them would double them.
async function editUserTurn(bubble) {
  if (bubble.querySelector('.bubble-editor')) return;
  if (!currentSessionId) return;
  if (sending) { alert('Wait for the running turn to finish (or stop it) before editing a message.'); return; }
  const msg = (await storedHead(bubble).catch(() => undefined))?.message;
  const human = msg !== undefined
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
  send.addEventListener('click', () => void resendEdited(msg.id, area.value, media, send));
  area.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    // Same convention as the composer: plain Enter is a newline, Ctrl/Cmd+Enter sends.
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void resendEdited(msg.id, area.value, media, send); }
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
async function resendEdited(msgId, text, media, btn) {
  const content = [...(text.trim() ? [{ type: 'text', text }] : []), ...media];
  if (!content.length) { alert('Nothing to send — the message is empty.'); return; }
  btn.disabled = true;
  try {
    await callTool('session_edit', { action: 'cut', sessionId: currentSessionId, msgId });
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
  if (!messagesEl.querySelector(`.msg-divider[data-msg-idx="${msgIdx}"]`)) return false;
  // rAF defers until after the browser has laid out the newly-rendered messages.
  requestAnimationFrame(() => {
    const divider = messagesEl.querySelector(`.msg-divider[data-msg-idx="${msgIdx}"]`);
    const target = divider?.nextElementSibling;
    if (!target) return;
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
    flashMessage(target);
  });
  return true;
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
      void callTool('session_action', { action: 'messages', sessionId: data.peerSessionId, messageIds: [] }).then(() => true, () => false).then(peer => {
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
    setMd(body, text || '_(no text content)_');
    wrap.appendChild(details);
    return wrap;
  }

  // Work no model is sent any more, folded away: a turn's between its request and its conclusion
  // (`resultDetail: 'conclusion'`), or what a compaction hid. Drawn collapsed, as the thinking-styled block a
  // retraction is, and opened to read its steps.
  const compacted = part.creator === '@matatbread/matbot-edit-session' && data.relation === 'compacted';
  if (part.creator === 'matbot-trail' || compacted) {
    const msgs  = Array.isArray(data.messages) ? data.messages : [];
    const calls = msgs.reduce((n, m) => n + (m.content || []).filter(c => c.type === 'tool-call').length, 0);
    const wrap  = document.createElement('div');
    wrap.className = 'message assistant marker-block trail';
    const why   = typeof data.reason === 'string' && data.reason ? ` · ${data.reason}` : '';
    const what  = compacted && calls === 0 ? '🗜️ Compacted' : `${compacted ? '🗜️ Compacted' : '🧾 Working'} — ${calls} tool call${calls === 1 ? '' : 's'}`;
    const { details, content: body } = makeThinkingBlock(what + why, false);
    details.classList.add('trail-block');
    body.style.whiteSpace = 'normal';
    // Drawn when first opened: a long compacted session holds megabytes of this, most of it never looked at.
    details.addEventListener('toggle', () => {
      for (const m of msgs) {
        if (m.role === 'assistant' || (compacted && m.role === 'user')) { renderContentParts(body, m.content || []); continue; }
        if (m.role !== 'tool') continue;
        // A result joins its call, which is in this block: renderContentParts searches the whole thread.
        for (const c of m.content || []) {
          if (c.type !== 'tool-result') continue;
          const block = c.id ? body.querySelector(`[data-call-id="${CSS.escape(c.id)}"]`) : null;
          (block ?? body).appendChild(makeToolResultBlock(c.result, c.isError));
        }
      }
    }, { once: true });
    wrap.appendChild(details);
    return wrap;
  }

  // A question a turn asked, and what came of it (core's `matbot-prompt`). Live, it takes the place of the
  // dialog once that settles (renderTurn's `marker` case); on a reload, where the dialog is gone, it is all
  // that is left of the question. Only a pick's label is ever recorded: what was typed is not kept.
  if (part.creator === 'matbot-prompt') {
    note.classList.add('marker-prompt');
    const icon = document.createElement('span');
    icon.className = 'marker-icon';
    // `pending` is this page's own, never core's: where a question floating over the page was asked.
    icon.textContent = data.outcome === 'answered' ? '❓' : data.outcome === 'cancelled' ? '✕' : data.outcome === 'pending' ? '❔' : '⏸';
    note.appendChild(icon);
    const body = document.createElement('div');
    body.className = 'marker-prompt-body';
    const q = document.createElement('div');
    q.className = 'marker-prompt-q md-body';
    setMd(q, String(data.question ?? ''));
    body.appendChild(q);
    const a = document.createElement('div');
    a.className = 'marker-prompt-a';
    if (data.outcome === 'answered' && typeof data.answer === 'string') {
      a.append('You said: ');
      const b = document.createElement('strong');
      b.textContent = data.answer;
      a.appendChild(b);
    } else {
      a.textContent = data.outcome === 'answered'  ? 'You answered. What you typed is not kept.'
                    : data.outcome === 'cancelled' ? 'You cancelled it.'
                    : data.outcome === 'pending'   ? 'Waiting for your answer…'
                    : `Nobody was there to ask, so it was ${data.allowed ? 'allowed' : 'refused'} by default.`;
    }
    body.appendChild(a);
    note.appendChild(body);
    if (data.outcome === 'pending') note.classList.add('pending');
    return note;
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
        setMd(div, part.text);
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
    appendUserTurn(msg.content, origIdx, msg.traceId, msg.id);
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
  const found = await callTool('session_action', { action: 'messages', sessionId: sid, messageIds: ids }).catch(() => undefined);
  if (!found || sid !== currentSessionId) return;
  markShown(sid);
  // An append lands where no turn is running, so a turn live here now started AFTER it: stored order has
  // the append first, but drawing it now would put it under that turn's live messages. Re-read instead.
  if ([...turnQueues.values()].some(q => !q.done)) { void resyncSession(sid); return; }
  let drew = false;
  for (const { index, message } of found.messages) {
    if (messagesEl.querySelector(`[data-msg-id="${CSS.escape(message.id)}"]`)) continue;
    renderStoredMessage(message, index);
    drew = true;
  }
  if (drew) messagesEl.scrollTop = messagesEl.scrollHeight;
}

function renderSession(session, startIdx, scrollTarget) {
  const allMsgs = session.messages;
  if (!startIdx) {
    if (!allMsgs.some(m => m.role !== 'system')) { showEmpty(); return; }
    messagesEl.innerHTML = '';
  }
  let nonSysCount = 0;
  undrawn = new Map();
  deferDrawing = true;
  try {
    for (let origIdx = 0; origIdx < allMsgs.length; origIdx++) {
      const msg = allMsgs[origIdx];
      if (msg.role === 'system') continue;
      const fi = nonSysCount++;
      if (startIdx && fi < startIdx) continue;
      renderStoredMessage(msg, origIdx);
    }
  } finally { deferDrawing = false; }
  applyTurnUsageBlocks(allMsgs);
  // Drawing what is in view moves it, and can bring more in.
  const show = place => { do place(); while (drawInView()); drawRest(); };
  if (scrollTarget !== undefined) {
    const divider = messagesEl.querySelector(`.msg-divider[data-msg-idx="${scrollTarget}"]`);
    const target  = divider?.nextElementSibling;
    if (target) { show(() => target.scrollIntoView({ block: 'start', behavior: 'instant' })); flashMessage(target); return; }
  }
  show(() => { messagesEl.scrollTop = messagesEl.scrollHeight; });
}

// ── Actions ───────────────────────────────────────────────────────────────────

// `origin` is who chose this session: 'user' (a click, a hash, a fork) counts as being shown to the
// reader at once; 'boot' is the UI opening something by itself, which dwells before it counts.
// `prefetched` is the session when the caller already asked for it (boot asks before anything else).
async function openSession(id, scrollTarget, origin = 'user', prefetched) {
  closeSidebar();
  if (origin === 'boot') armDwell(id); else endDwell();
  currentSessionId = id;
  showArchived(false);
  const ownerOf = sessionOwner(id);
  void refreshShareState(id, ownerOf);
  // A dwelling session keeps its dot: it has not been read yet, and clearing it here is what hid the
  // one indicator worth having.
  if (origin !== 'boot') sessionListEl.querySelector('[data-sid="' + id + '"]')?.classList.remove('unread');
  location.hash = sessionHash(id);
  // The rows already drawn say which is open; listing again re-read every session to move one class. A row
  // whose content did change (read state, a fork) arrives by its own notification.
  for (const el of sessionListEl.querySelectorAll('.session-item')) el.classList.toggle('active', /** @type {HTMLElement} */ (el).dataset.sid === id);
  // The owner is needed before rendering, not just for the badge: a shared-in session's markers link to
  // its forks and splits, which were not necessarily shared with it.
  setBusyState(busySessions.has(id));
  const [session, owner] = await Promise.all([prefetched ?? apiGetSession(id), ownerOf]);
  if (id !== currentSessionId) return;           // another was opened while this one was being fetched
  currentSessionSharedIn = owner !== null;
  showArchived(session?.status === 'archived');
  if (streamSessionId !== id) turnAccounts.clear();
  if (session) {
    renderSession(session, undefined, scrollTarget);
    if (chatHeaderEl) chatTitleEl.textContent = session.title ?? '';
  }
  // One persistent stream for this session; it replays any in-progress turn and carries all future
  // turns. Renders happen via renderTurn() keyed by traceId.
  connectSessionStream(id);
  inputEl.focus();
}

// An archived (hidden) session is off the list but still opens from a link; the badge says so and puts it back.
function showArchived(on) {
  archivedBadge.hidden = !on;
  archivedBadge.disabled = false;
  archivedBadge.textContent = 'hidden · restore';
}
archivedBadge.addEventListener('click', async () => {
  const id = currentSessionId;
  if (!id) return;
  try {
    const r = await callTool('session_action', { action: 'unhide', sessionId: id });
    if (id !== currentSessionId) return;
    // A turn running in it holds the edit until it ends; the list showing it again is what clears the badge.
    if (r.deferred) { archivedBadge.disabled = true; archivedBadge.textContent = 'restoring…'; }
    else showArchived(false);
    void refreshSessions(id);
  } catch (e) { alert('Restore failed: ' + e.message); }
});

// Shared: create a new session and navigate to it (used by click + hash).
async function handleNewSession() {
  closeSidebar();
  try {
    const { id } = await apiNewSession();
    currentSessionId = id;
    currentSessionSharedIn = false;
    showArchived(false);
    void refreshShareState(id);
    location.hash = sessionHash(id);
    showEmpty();
    setBusyState(false); // a brand-new session is idle; clear any Stop carried over from the last view
    if (chatHeaderEl) chatTitleEl.textContent = '';
    await refreshSessions(id);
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

  // A parallel turn runs on a COPY of the session and is drawn in a pane: noted here so its renderer never
  // titles or redraws the page. Its write-back (`merged`) is handled here rather than
  // through the turn's queue, for two reasons: it can arrive in the same chunk as the terminal, before
  // the renderer has seen either, and by then that trace's queue may already be gone — a `merged` must
  // not spawn a renderer for a finished turn. Moving the pane's nodes is pure DOM keyed by traceId, so
  // it needs nothing the renderer holds. The note itself is dropped by the renderer's own stream once
  // it has handled the last event (`turnEvents`), never here.
  if (ev.type === 'parallel') parallelTraces.add(ev.traceId);
  if (ev.type === 'merged') { noteParallelMerge(ev.traceId, ev.into); return; }
  // Of the session's, not one turn's, and of turns whose queues are gone.
  if (ev.type === 'accounting') { noteAccounting(ev.turns); return; }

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
  const session = await apiGetSession(sid);
  if (sid !== currentSessionId) return;          // navigated away while we were asking
  if (session) renderSession(session);
  connectSessionStream(sid);                     // aborts the stream this was called from
}

async function connectSessionStream(sid) {
  retireFloats(sid);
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

// One question's dialog, not yet placed: the caller puts `block` where it belongs and calls `focus` once it is
// in the page. `answered` settles once: with `{ answer }`, `{ cancelled }`, or `{ dismissed }` when `dismiss`
// retires it because another browser answered first.
function makePromptDialog(ev) {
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
  let block, dismiss, focus;
  const answered = new Promise(resolve => {
    block = document.createElement('div');
    block.className = 'prompt-block';
    // As core records it: a field's label, or the question as it was put.
    block.dataset.question = field ? field.label : rawQ;
    // Settle the dialog: disable every control (incl. the cancel ×) once answered or cancelled.
    const done = () => block.querySelectorAll('button, input, select').forEach(el => { el.disabled = true; });
    // Settled with no choice made (cancelled, or answered elsewhere): the default wasn't picked either.
    const unmark = () => block.querySelectorAll('.prompt-choice-btn.primary').forEach(b => b.classList.remove('primary'));
    // Retire the dialog without answering — someone else got there first. Resolving with
    // `dismissed` keeps the single settle path below from POSTing an answer nobody asked for.
    dismiss = () => {
      unmark();
      done();
      block.classList.add('settled');
      const note = document.createElement('div');
      note.className = 'prompt-note';
      note.textContent = 'Answered elsewhere.';
      block.appendChild(note);
      resolve({ dismissed: true });
    };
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
    setMd(q, questionText);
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
      focus = () => focusPromptSafely(block, q, cancelX);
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
      focus = () => focusPromptSafely(block, q, cancelX);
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
      focus = () => inp.focus();
    }
  });
  return { block, answered, dismiss, focus };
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
  // This turn's dialogs, oldest first, each until the `matbot-prompt` marker recording its question arrives
  // and is drawn in its place.
  /** @type {HTMLElement[]} */
  const askedBlocks = [];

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
            if (inner) setMd(inner, userBubbleText);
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
            setMd(el, snapshot);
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
          const dialog = makePromptDialog(ev);
          // The question floats over the conversation; here, where it was asked, a note waits for the
          // `matbot-prompt` marker that records what came of it, and is replaced by it.
          const asked = renderMarker({ creator: 'matbot-prompt', data: { question: dialog.block.dataset.question, outcome: 'pending' } });
          asked.dataset.question = dialog.block.dataset.question;
          askedBlocks.push(asked);
          turnWrap.appendChild(asked);
          livePrompt = { promptId: ev.promptId, dismiss: dialog.dismiss };
          // The context it asks about is usually just above: keep it in view.
          if (!isScrollSuppressed()) {
            programmaticScrollTo(() => {
              messagesEl.scrollTop = messagesEl.scrollHeight;
            });
          }
          floatPrompt(dialog, { sid, promptId: ev.promptId });
          const answered = dialog.answered;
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
          const rest = [];
          for (const part of ev.content ?? []) {
            const at = part.type === 'marker' && part.creator === 'matbot-prompt'
              ? askedBlocks.findIndex(b => b.dataset.question === part.data?.question) : -1;
            if (at < 0) { rest.push(part); continue; }
            const [block] = askedBlocks.splice(at, 1);
            block.replaceWith(renderMarker(part));
          }
          if (rest.length) appendMarker(rest, ev.traceId);
          break;
        }

        case 'aborted': {
          removeLoading();
          if (ev.reason === 'user-abort' || ev.reason === 'steer') {
            // Partial content already in DOM and saved to store — nothing to re-render. For a steer
            // (mid-turn interrupt) the interrupted turn's work is deliberately kept — the steer bubble
            // and its continuation render after it. Re-rendering from the session here would wipe the
            // live steer bubble, which isn't persisted until its own turn runs (persist-at-turn-start).
          } else if (!parallelTraces.has(traceId)) {
            if (turnWrap) turnWrap.remove();
            void resyncSession(sid);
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
          if (ev.turn?.title && chatHeaderEl && !parallelTraces.has(traceId)) chatTitleEl.textContent = ev.turn.title;
          // Its accounting is usually still to come (`noteAccounting` fills it in), but can be here already.
          const turnFooter = makeTurnFooter(usageByProvider([{ activity: accountOf(traceId) }]), turnTimestamp(ev.turn?.messages, traceId));
          if (turnWrap && turnFooter) turnWrap.appendChild(turnFooter);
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
    // A question the turn left behind, released at its end, has no marker coming, and waits for nothing now.
    for (const b of askedBlocks.splice(0)) b.remove();
    if (progress) { progress.el.remove(); progress = null; }
    refreshSessions(sid);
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

  // The session the reader came for is the first request and is drawn as soon as it arrives; the list,
  // the providers and the panels fill in around it. The sidebar shows the view it was left on at once,
  // empty until the panels are described, rather than Conversations and then a jump.
  const early = fragmentSessionFirst();
  renderActivityBar();
  showView(activeView);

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
    // Nothing to adopt: let the shell come up and wire the profile UI in when the answer arrives. The
    // session list renders ownership and has already loaded by then with profilesActive false, so re-read it.
    void initProfiles().then(() => {
      if (!profilesActive) return;
      void refreshSessions();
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

  // Opened only now, once initProfiles has settled who is asking; and only if that is still who asked.
  // The skills and panels are asked for after the session is drawn, so they do not compete with it.
  const fillIn = () => { loadSkills(); void loadPanelList(); };
  const drawnEarly = early && early.profile === currentProfileName()
    ? early.session.then(async s => {
        if (!s) return false;
        await openSession(early.id, early.msg, 'user', s);
        fillIn();
        return true;
      }).catch(e => { console.error(e); return false; })
    : Promise.resolve(false);

  const [sessions, providers, aboutMatbot] = await Promise.all([refreshSessions(undefined, 0), apiListProviders(), callTool('about_matbot')]);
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

  // Session busy/idle/prompting, pushed by the server as the runner announces each change, in order: the
  // last one applied is the state now, so nothing here asks. Each (re)connect opens with a snapshot of
  // every busy session, which replaces what the page held — a session that went idle while the stream was
  // down is told so by its absence. The transport owns the wire and the reconnect.
  function applyStatus(sessionId, busy, prompting) {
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
    if (sessionId === currentSessionId) setBusyState(busy);
  }
  (async function connectStatusStream() {
    let connected = false;
    for await (const ev of T.statusEvents(new AbortController().signal)) {
      if (!('snapshot' in ev)) { applyStatus(ev.sessionId, ev.busy, ev.prompting); continue; }
      const now = new Set(ev.snapshot.map(e => e.sessionId));
      for (const sid of new Set([...busySessions, ...promptingSessions])) if (!now.has(sid)) applyStatus(sid, false, false);
      for (const e of ev.snapshot) applyStatus(e.sessionId, e.busy, e.prompting);
      // A later snapshot is a reconnection, and which sessions changed while it was down was never said.
      if (connected) refreshSessions();
      connected = true;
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
    // A session appearing or vanishing — a second browser on this profile creating one, a fork, a
    // session shared in from another profile. Not debounced here: it shares the module-level
    // `refreshSessions`, so a change this browser just made coalesces with the refresh its own click
    // already scheduled instead of paying for a second read.

    for await (const n of T.notifications(new AbortController().signal)) {
      panelsNotified(n);
      // A notification kind is `<package>#<Interface>` — globally unique, because a bridged instance or a
      // plugin this build has never seen can publish one. plugin-api exports these two as consts for TS
      // consumers; this is a plain script, so they are spelled out.
      switch (n.kind) {
        case '@matatbread/matbot-plugin-api#ItemChange':
          switch (n.namespace) {
            case 'skills':   refreshSkills(); break;
            case 'sessions':
              refreshSessions(n.id);
              break;
            default: break;                                  // a namespace no panel shows
          }
          break;
        // A message added to a conversation outside any turn. The same write raises an ItemChange for the
        // session (refreshing the list above); this one says WHICH messages, so the open thread can show them.
        case '@matatbread/matbot-plugin-api#SessionAppend':
          if (n.sessionId === currentSessionId) void showAppended(n.sessionId, n.messageIds ?? []);
          break;
        // Tool churn refreshes skills: skills are tools, and one may be registered out of band (the Drive
        // backend restoring matbot-skills at boot).
        //
        // A `services` change is the mount table announcing that a registry service was replaced. Only
        // StorageBackend concerns this UI, and it concerns all of it: the lists below are read out of the
        // system of record, and swapping it invalidates the lot at once without writing anything, so no
        // per-item ItemChange arrives to say so. Re-read rather than wait for an unrelated change.
        // Described panels follow both in panelsNotified.
        case '@matatbread/matbot-plugin-api#RegistryChange':
          if (n.registry === 'tools') {
            refreshSkills(); refreshSessions(); syncCapabilities();
            // A "plugin not loaded" notice is derived state too, and this banner has no list that re-reads
            // to take it away. Keyed on the name so it is not dismissed while still true.
            if (n.name === 'session_edit' && n.operation === 'added') {
              document.getElementById('edit-session-banner')?.remove();
            }
          }
          else if (n.registry === 'services' && n.name === 'StorageBackend') { refreshSessions(); refreshSkills(); }
          break;
        default: break;
      }
    }
  })();

  renderSessions(listedSessions ?? []);

  // Dismiss open divider menus on any background click.
  document.addEventListener('click', () => {
    document.querySelectorAll('.msg-divider.open').forEach(d => d.classList.remove('open'));
  });

  if (await drawnEarly) return;

  const rawFragment = splitHashProfile(hashFragment(), profileNames).rest;
  const tildeIdx    = rawFragment.indexOf('~');
  const fragmentSid = tildeIdx >= 0 ? rawFragment.slice(0, tildeIdx) : rawFragment;
  const fragmentNav = tildeIdx >= 0 ? (() => { try { return JSON.parse(rawFragment.slice(tildeIdx + 1)); } catch { return null; } })() : null;
  // A session named in the fragment is one the reader navigated to; the fallback is the UI choosing the
  // most recently updated session by itself, which must dwell before it is marked read.
  const fromFragment = fragmentSid !== '' && sessions.some(s => s.id === fragmentSid);
  const startId      = fromFragment ? fragmentSid : sessions[0]?.id;
  if (fragmentSid === 'new') {
    // Taken out of the history: coming back to it would create another.
    history.replaceState(null, '', location.pathname + location.search);
    await handleNewSession();
  } else if (startId) {
    await openSession(startId, fragmentNav?.msg, fromFragment ? 'user' : 'boot');
  } else {
    showEmpty();
    setBusyState(false);
  }
  fillIn();
}

// The session the fragment names, asked for at once: `{ id, msg, profile, session }`, or null when the
// fragment names none or names another profile than the active one — initProfiles is about to adopt that
// one, and a request now would go out as the wrong principal. A lone `#<profile>` reads as a session id
// here (only the profile list tells them apart); it finds nothing, or init sees the profile changed.
function fragmentSessionFirst() {
  const { profile, rest } = splitHashProfile(hashFragment(), new Set());
  const ti = rest.indexOf('~');
  const id = ti >= 0 ? rest.slice(0, ti) : rest;
  if (!id || id === 'new' || (profile ?? null) !== currentProfileName()) return null;
  const nav = ti >= 0 ? (() => { try { return JSON.parse(rest.slice(ti + 1)); } catch { return null; } })() : null;
  return { id, msg: nav?.msg, profile: currentProfileName(), session: fetchSession(id, document.visibilityState === 'visible') };
}

// ── Activity bar and described panels ───────────────────────────────────────────
//
// The icon strip chooses what the column beside it shows: Conversations (the session list, and the
// default), Skills (the skill list and its editor), and one icon per panel described to the FrontendControlUI
// registry of the control-ui plugin. A described panel is JSON: which tool call lists its rows, how a row's
// fields are shown, and what can be done to a row, as a tool call or a prompt submitted to the open
// conversation. control_ui resolves a panel and runs its verbs; what follows draws the result and knows no panel
// by name. How it draws each slot is tabled in plugins/frontend/control-ui/README.md: keep the two in step.

const LS_VIEW = 'sidebarView';
const activityBarEl = document.getElementById('activity-bar');
const panelViewEl   = document.getElementById('panel-view');
const ICON_CHATS  = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
const ICON_SKILLS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>';

/** @type {any[]} */
let describedPanels = [];
/** The names of the panels to offer: a group's tool is registered, or the panel says how to get one. */
let shownPanels = new Set();
/** Whether `control_ui list` failed: no panels, and the strip offers to add the plugin that has them. */
let panelsMissing = false;
/** Whether `control_ui list` has answered: until then a saved panel view is kept, shown empty. */
let panelsListed = false;
let activeView = localStorage.getItem(LS_VIEW) || 'conversations';
/** A filtered link's target: only the rows whose paths equal these values. */
let panelFilter = null;
/** An id link's target: the row to select once the panel is drawn. */
let panelSelect = null;
/** The outcome of the last verb, shown until the view changes. */
let panelStatus = null;
/** Per panel, the grouping chosen from its view's options ('' for none), kept across visits. */
const LS_GROUP = 'panelGroup:';
const panelGroup = name => { try { return localStorage.getItem(LS_GROUP + name) ?? undefined; } catch { return undefined; } };
const setPanelGroup = (name, path) => { try { if (path === undefined) localStorage.removeItem(LS_GROUP + name); else localStorage.setItem(LS_GROUP + name, path); } catch { /* private mode */ } };
let panelRender = 0;

// ── The registry ──

async function loadPanelList() {
  try {
    const listed = await callTool('control_ui', { action: 'list' });
    describedPanels = Array.isArray(listed.panels) ? listed.panels : [];
    shownPanels = new Set(listed.shown ?? []);
    panelsMissing = false;
  } catch {
    describedPanels = [];                                 // no control-ui plugin: Conversations and Skills only
    shownPanels = new Set();
    panelsMissing = true;
  }
  panelsListed = true;
  renderActivityBar();
  showView(activeView);
}

const panelByName = name => describedPanels.find(p => p.name === name);
const panelShown  = p => shownPanels.has(p.name);

function renderActivityBar() {
  activityBarEl.innerHTML = '';
  const add = (key, icon, title, svg) => {
    const btn = document.createElement('button');
    btn.className = 'activity-btn';
    btn.dataset.view = key;
    btn.setAttribute('role', 'tab');
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (svg) btn.innerHTML = icon; else btn.textContent = icon;
    btn.onclick = () => { panelFilter = null; panelSelect = null; showView(key); };
    activityBarEl.appendChild(btn);
  };
  add('conversations', ICON_CHATS, 'Conversations', true);
  add('skills', ICON_SKILLS, 'Skills', true);
  for (const p of describedPanels.filter(panelShown)) {
    add('panel:' + p.name, p.icon || (p.title || p.name).slice(0, 1).toUpperCase(), p.title || p.name, false);
  }
  if (panelsMissing) {
    const prompt = 'Add the plugin @matatbread/matbot-control-ui';
    const btn = document.createElement('button');
    btn.className = 'activity-btn activity-add';
    btn.title = prompt + ', for the plugins, providers, permissions and files panels';
    btn.setAttribute('aria-label', prompt);
    btn.textContent = '+';
    btn.onclick = () => { closeSidebar(); void submit(prompt); };
    activityBarEl.appendChild(btn);
  }
}

function showView(key) {
  const panel = key.startsWith('panel:') ? panelByName(key.slice(6)) : undefined;
  if (key.startsWith('panel:') && panelsListed && (!panel || !panelShown(panel))) key = 'conversations';
  if (key !== activeView) panelStatus = null;
  activeView = key;
  try { localStorage.setItem(LS_VIEW, key); } catch { /* private mode */ }
  for (const b of activityBarEl.querySelectorAll('.activity-btn')) {
    const on = b.dataset.view === key;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  const view = key.startsWith('panel:') ? 'panel' : key;
  for (const v of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll('#sidebar-body > .sidebar-view'))) v.hidden = v.dataset.view !== view;
  if (panel) void renderPanel(panel);
}

/** A change elsewhere: redraw the open panel when it names that namespace or registry in `refresh`. */
const refreshOpenPanel = (() => {
  let timer = null;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      const p = activeView.startsWith('panel:') ? panelByName(activeView.slice(6)) : undefined;
      if (p) void renderPanel(p);
    }, 150);
  };
})();

const refreshPanelList = (() => {
  let timer = null;
  return () => { if (!timer) timer = setTimeout(() => { timer = null; void loadPanelList(); }, 150); };
})();

function panelsNotified(n) {
  switch (n.kind) {
    case '@matatbread/matbot-plugin-api#RegistryChange':
      // A panel described or withdrawn, or a tool arriving or leaving: which icons, groups and verbs show.
      if (n.registry === 'panels' || n.registry === 'tools') { refreshPanelList(); return; }
      if (n.registry === 'services' && n.name === 'StorageBackend') { refreshOpenPanel(); return; }
      if (openPanelRefreshes(n.registry)) refreshOpenPanel();
      return;
    case '@matatbread/matbot-plugin-api#ItemChange':
      if (openPanelRefreshes(n.namespace)) refreshOpenPanel();
      return;
    default: return;
  }
}

function openPanelRefreshes(name) {
  const p = activeView.startsWith('panel:') ? panelByName(activeView.slice(6)) : undefined;
  return p !== undefined && Array.isArray(p.refresh) && p.refresh.includes(name);
}

// ── A view ──
// `control_ui view` lists the panel, settles its conditions and placeholders, and returns what each row
// shows; `control_ui run` runs a verb by the ref the view gave it. Nothing here reads a description.

/** What only this page knows, for `$session` and `$profile`. */
const cpContext = () => ({ session: currentSessionId ?? undefined, profile: currentProfileName() ?? undefined });

async function renderPanel(panel) {
  const gen = ++panelRender;
  const filter = panelFilter?.panel === panel.name ? panelFilter.where : null;
  const group = panelGroup(panel.name);
  let view = null, failure = null;
  try {
    view = await callTool('control_ui', { action: 'view', panel: panel.name, ...(filter ? { where: filter } : {}), ...(group !== undefined ? { group } : {}), context: cpContext() });
  } catch (e) {
    failure = String(e?.message ?? e);
  }
  // A grouping kept from before the panel changed comes back as the default: keep the one used.
  if (view && group !== undefined && (view.grouping?.current ?? '') !== group) setPanelGroup(panel.name, undefined);
  if (gen !== panelRender || activeView !== 'panel:' + panel.name) return;

  // A redraw (a notification, say) while the filter is being typed in hands the new box the focus and caret.
  const typing = document.activeElement instanceof HTMLInputElement && document.activeElement.classList.contains('sidebar-search')
    && panelViewEl.contains(document.activeElement) ? document.activeElement : null;
  const caret = typing ? [typing.selectionStart, typing.selectionEnd] : null;
  panelViewEl.innerHTML = '';
  const list = document.createElement('div');
  list.className = 'sidebar-list cp-list';
  // `$visible`: the rows shown now, so not those in a closed section, nor those the filter leaves out. Read
  // when the verb runs.
  const visible = () => [...list.querySelectorAll(':scope > .cp-row:not([hidden]), :scope > details.cp-section[open]:not([hidden]) > .cp-row:not([hidden])')].map(el => el.dataset.cpId);

  const head = document.createElement('div');
  head.className = 'view-heading';
  const title = document.createElement('span');
  title.className = 'view-title';
  title.textContent = view?.title ?? panel.title ?? panel.name;
  head.appendChild(title);
  const verbs = document.createElement('span');
  verbs.className = 'cp-verbs';
  for (const v of (view?.verbs ?? []).filter(cpCanRun)) verbs.appendChild(verbButton(v, () => runVerb(panel, v, { visible: visible() }), false, inFlightKey(panel, v, {})));
  if (view?.grouping) {
    const pick = document.createElement('select');
    pick.className = 'cp-group-by';
    pick.title = 'Group by';
    for (const o of [...view.grouping.options, { path: '', label: 'no groups' }]) {
      const opt = document.createElement('option');
      opt.value = o.path;
      opt.textContent = o.path === '' ? o.label : o.kind === 'date' ? o.label + ', newest first'
        : o.kind === 'size' || o.kind === 'number' ? o.label + ', largest first' : 'by ' + o.label;
      pick.appendChild(opt);
    }
    pick.value = view.grouping.current ?? '';
    pick.onchange = () => { setPanelGroup(panel.name, pick.value); void renderPanel(panel); };
    head.appendChild(pick);
  }
  head.appendChild(verbs);
  panelViewEl.appendChild(head);
  if (view) {
    const box = makeSearchBox('panel:' + panel.name, () => list);
    panelViewEl.appendChild(box);
    if (typing && caret) { box.focus(); box.setSelectionRange(caret[0], caret[1]); }
  }

  if (filter) {
    const chip = document.createElement('div');
    chip.className = 'cp-filter';
    chip.textContent = Object.entries(filter).map(([p, v]) => `${p} = ${v}`).join(', ');
    const clear = document.createElement('button');
    clear.textContent = '×';
    clear.title = 'Show every row';
    clear.onclick = () => { panelFilter = null; void renderPanel(panel); };
    chip.appendChild(clear);
    panelViewEl.appendChild(chip);
  }
  const status = failure !== null ? { text: failure, error: true } : panelStatus?.panel === panel.name ? panelStatus : null;
  if (status) {
    const st = document.createElement('div');
    st.className = 'cp-status' + (status.error ? ' error' : '');
    st.textContent = status.text;
    panelViewEl.appendChild(st);
  }
  if (!view) return;

  if (view.groups.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cp-empty';
    empty.textContent = 'Not available here.';
    list.appendChild(empty);
    if (view.absent) {
      const absent = view.absent;
      list.appendChild(verbButton({ name: absent, icon: '+' }, async () => { closeSidebar(); await submit(absent); }, true));
    }
  }
  /** @type {SearchNode[]} */
  const nodes = [];
  for (const g of view.groups) {
    const count = g.sections ? g.sections.reduce((n, s) => n + s.rows.length, 0) : g.rows.length;
    // A group's label is shown while any row of it is, and a match in it shows them all.
    /** @type {SearchNode[]} */
    let inGroup = nodes;
    if (g.label && (count > 0 || g.error)) {
      const label = document.createElement('div');
      label.className = 'cp-group-label';
      label.textContent = g.label;
      list.appendChild(label);
      if (!g.error) { inGroup = []; nodes.push({ el: label, text: searchText(g.label), kids: inGroup }); }
    }
    if (g.error) {
      const err = document.createElement('div');
      err.className = 'cp-status error';
      err.textContent = g.error;
      list.appendChild(err);
      continue;
    }
    for (const s of g.sections ?? []) {
      const section = document.createElement('details');
      section.className = 'cp-section';
      if (filter) section.open = true;
      const sh = document.createElement('summary');
      sh.className = 'cp-section-head';
      const name = document.createElement('span');
      name.className = 'cp-section-name';
      name.textContent = s.key === null ? '(none)' : s.kind === 'session' ? cpSessionTitle(s.key) : s.key;
      if (s.key !== null) name.title = s.key;
      const n = document.createElement('span');
      n.className = 'cp-section-count';
      n.textContent = String(s.rows.length);
      sh.append(name);
      const sverbs = s.verbs.filter(cpCanRun);
      if (sverbs.length > 0) {
        const actions = document.createElement('span');
        actions.className = 'plugin-actions';
        for (const v of sverbs) actions.appendChild(verbButton(v, () => runVerb(panel, v, { key: s.key, ...(filter ? { where: filter } : {}) }), false, inFlightKey(panel, v, { key: s.key })));
        sh.appendChild(actions);
      }
      sh.appendChild(n);
      section.appendChild(sh);
      /** @type {SearchNode[]} */
      const rows = [];
      for (const r of s.rows) {
        const row = renderItem(panel, r);
        section.appendChild(row);
        rows.push(searchNodeOf.get(row));
      }
      list.appendChild(section);
      inGroup.push({ el: section, text: searchText(name.textContent, s.key), kids: rows });
    }
    for (const r of g.rows) {
      const row = renderItem(panel, r);
      list.appendChild(row);
      inGroup.push(searchNodeOf.get(row));
    }
    if (count === 0 && (view.groups.length === 1 || filter)) {
      const empty = document.createElement('div');
      empty.className = 'cp-empty';
      empty.textContent = filter ? 'None match.' : 'Nothing here yet.';
      list.appendChild(empty);
    }
  }
  panelViewEl.appendChild(list);
  searchable(list, 'panel:' + panel.name, nodes);

  if (panelSelect?.panel === panel.name) {
    const el = list.querySelector('[data-cp-id="' + CSS.escape(panelSelect.id) + '"]');
    if (el) {
      for (let d = el.parentElement?.closest('details'); d; d = d.parentElement?.closest('details')) d.open = true;
      el.classList.add('cp-selected');
      el.scrollIntoView({ block: 'nearest' });
    }
  }
}

// ── A row ──

function cpDate(v) {
  const d = new Date(v);
  if (isNaN(d.getTime())) return { text: String(v), full: String(v) };
  const s = (Date.now() - d.getTime()) / 1000;
  const text = s < 0 ? d.toLocaleDateString() : s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h`
    : s < 7 * 86400 ? `${Math.floor(s / 86400)}d` : d.toLocaleDateString();
  return { text, full: d.toLocaleString() };
}

// A badge's colour comes from its text, so one word is one colour in every row and every panel: an FNV-1a
// hash picks one of 27 RGB points (three levels a channel), mixed toward the theme's background and ink.
function cpTint(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h >>>= 0;
  const level = n => [0, 128, 255][n % 3];
  return `rgb(${level(h)} ${level(Math.floor(h / 3))} ${level(Math.floor(h / 9))})`;
}

// A style is a class, but for a colour, which is a hint: it tints as a badge's hashed colour does, mixed toward
// the theme, and one the browser does not take for a colour is passed over. Returns whether it tinted.
function cpStyle(el, styles) {
  let tinted = false;
  for (const st of styles) {
    if (!st.startsWith('color:')) { el.classList.add('cp-' + st); continue; }
    const c = st.slice('color:'.length).trim();
    if (!CSS.supports('color', c)) continue;
    el.style.setProperty('--cp-tint', c);
    el.classList.add('cp-tinted');
    tinted = true;
  }
  return tinted;
}

function cpBadge(f) {
  const text = String(f.value);
  const span = document.createElement('span');
  span.className = 'cp-badge';
  span.textContent = text;
  if (!cpStyle(span, f.styles) && !f.styles.includes('error')) span.style.setProperty('--cp-tint', cpTint(text));
  span.title = f.title && f.title !== text ? `${f.title}: ${text}` : text;
  return span;
}

function renderItem(panel, r) {
  const codes = r.fields.filter(f => f.kind === 'code');
  const expandable = r.children.length > 0 || codes.length > 0 || r.links.length > 0;

  const el = document.createElement(expandable ? 'details' : 'div');
  el.className = 'cp-row';
  el.dataset.cpId = r.id;
  const line = document.createElement(expandable ? 'summary' : 'div');
  line.className = 'cp-line';
  const main = document.createElement('div');
  main.className = 'cp-main';
  const top = document.createElement('div');
  top.className = 'cp-top';
  main.appendChild(top);
  const badges = document.createElement('div');
  badges.className = 'cp-badges';

  for (const f of r.fields) {
    const span = document.createElement('span');
    switch (f.kind) {
      case 'badge':   badges.appendChild(cpBadge(f)); continue;
      case 'label':   span.className = 'cp-label'; span.textContent = String(f.value); break;
      case 'id':      span.className = 'cp-id';    span.textContent = String(f.value); break;
      case 'size':    span.className = 'cp-meta';  span.textContent = typeof f.value === 'number' ? formatSize(f.value) : String(f.value); break;
      case 'number':  span.className = 'cp-meta';  span.textContent = typeof f.value === 'number' ? f.value.toLocaleString() : String(f.value); break;
      case 'date': {
        const d = cpDate(f.value);
        span.className = 'cp-meta';
        span.textContent = d.text;
        span.title = d.full;
        break;
      }
      default: continue;                                  // text and session are the row's tooltip; code is drawn in the body
    }
    cpStyle(span, f.styles);
    if (f.title) span.title = span.title ? `${f.title}: ${span.title}` : f.title;
    top.appendChild(span);
  }
  if (badges.childElementCount) main.appendChild(badges);
  line.appendChild(main);
  // Text is not drawn: a description is too long for a sidebar line, so hovering the row shows it. So is a
  // conversation's title, which says little there; a verb opens it.
  const full = r.fields.filter(f => f.kind === 'text' || f.kind === 'session')
    .map(f => (f.title ? f.title + ': ' : '') + (f.kind === 'session' ? cpSessionTitle(String(f.value)) : f.value));
  if (full.length) line.title = full.join('\n');

  // Verbs come in order of preference. The first is also a click on the label, but only when it opens
  // something: a label is clicked casually, and must not delete or reload.
  const verbs = r.verbs.filter(cpCanRun);
  const first = verbs[0];
  if (first?.opens) {
    el.classList.add('cp-opens');
    const label = top.querySelector('.cp-label') ?? top.firstElementChild;
    if (label) label.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); void runVerb(panel, first, { selected: r.id }); });
  }
  if (verbs.length > 0) {
    const actions = document.createElement('span');
    actions.className = 'plugin-actions';
    for (const v of verbs) actions.appendChild(verbButton(v, () => runVerb(panel, v, { selected: r.id }), false, inFlightKey(panel, v, { selected: r.id })));
    line.appendChild(actions);
  }
  el.appendChild(line);

  for (const f of codes) {
    const pre = document.createElement('pre');
    pre.className = 'cp-code';
    pre.textContent = String(f.value);
    cpStyle(pre, f.styles);
    if (f.title) pre.title = f.title;
    el.appendChild(pre);
  }
  if (r.links.length > 0) {
    const box = document.createElement('div');
    box.className = 'cp-links';
    for (const l of r.links) box.appendChild(renderLink(l));
    el.appendChild(box);
  }
  /** @type {SearchNode[]} */
  const kids = [];
  if (r.children.length > 0) {
    const box = document.createElement('div');
    box.className = 'cp-children';
    for (const k of r.children) {
      const child = renderItem(panel, k);
      box.appendChild(child);
      kids.push(searchNodeOf.get(child));
    }
    el.appendChild(box);
  }
  // Searched by every field, drawn or in the tooltip; code is the body, drawn only when the row is open.
  searchNodeOf.set(el, {
    el,
    text: searchText(...r.fields.filter(f => f.kind !== 'code').map(f => f.kind === 'session' ? cpSessionTitle(String(f.value)) : String(f.value))),
    body: searchText(...codes.map(f => String(f.value))),
    kids,
  });
  return el;
}

const cpSessionTitle = sid => sessionListEl.querySelector('[data-sid="' + CSS.escape(sid) + '"] .session-label')?.textContent || 'a conversation';

// A frontend draws only the verbs it can carry out. This one opens URLs, conversations and files, so all of
// them, for now: the rule is here so a new kind of `opens` is left out until it is handled.
const cpCanRun = v => v.opens === undefined || v.opens === 'url' || v.opens === 'session' || v.opens === 'file';

function renderLink(l) {
  const btn = document.createElement('button');
  btn.className = 'cp-link';
  btn.textContent = l.count !== undefined ? `${l.text} ${l.count}` : l.text;
  if (l.count === 0) btn.classList.add('cp-none');
  btn.onclick = e => {
    e.stopPropagation();
    panelFilter = l.where ? { panel: l.panel, where: l.where } : null;
    panelSelect = !l.where && l.id !== undefined ? { panel: l.panel, id: l.id } : null;
    searchQueries.delete('panel:' + l.panel);             // what the link points at must not be filtered out
    showView('panel:' + l.panel);
  };
  return btn;
}

function verbButton(verb, run, wide = false, busy = undefined) {
  const btn = document.createElement('button');
  btn.className = 'plugin-action-btn cp-verb';
  btn.textContent = wide ? `${verb.icon ?? ''} ${verb.name}`.trim() : (verb.icon || verb.name);
  btn.title = verb.name;
  if (busy !== undefined) {
    btn.dataset.busy = busy;
    btn.disabled = verbsInFlight.has(busy);
  }
  btn.onclick = e => { e.preventDefault(); e.stopPropagation(); void run(); };
  return btn;
}

// Verbs whose call is in flight, by panel, verb and target. A second click on one starts nothing, and its
// button is drawn disabled until the call settles, in whichever redraw it lands. A verb that runs a turn
// takes a second or more, long enough to be clicked again.
const verbsInFlight = new Set();
/** @param {{ selected?: string, key?: string | null }} req */
const inFlightKey = (panel, verb, req) => JSON.stringify([panel.name, verb.ref, req.selected ?? null, req.key ?? null]);
const markInFlight = (key, busy) => {
  if (busy) verbsInFlight.add(key); else verbsInFlight.delete(key);
  for (const b of document.querySelectorAll('button.cp-verb')) if (/** @type {HTMLElement} */ (b).dataset.busy === key) /** @type {HTMLButtonElement} */ (b).disabled = busy;
};

// ── A verb ──

/** @param {{ selected?: string, visible?: string[], key?: string | null, where?: import('@matatbread/matbot-plugin-api').Filter }} req */
async function runVerb(panel, verb, req) {
  const busy = inFlightKey(panel, verb, req);
  if (verbsInFlight.has(busy)) return;
  markInFlight(busy, true);
  try { await runVerbOnce(panel, verb, req); }
  finally { markInFlight(busy, false); }
}

/** @param {{ selected?: string, visible?: string[], key?: string | null, where?: import('@matatbread/matbot-plugin-api').Filter }} req */
async function runVerbOnce(panel, verb, req) {
  let input;
  if (verb.input) {
    input = await askInputs(verb);
    if (!input) return;
  }
  panelStatus = { panel: panel.name, text: `${verb.name}…`, error: false };
  try {
    const out = await callTool('control_ui', { action: 'run', panel: panel.name, verb: verb.ref, ...req, ...(input ? { input } : {}), context: cpContext() });
    panelStatus = null;
    switch (out.kind) {
      case 'prompt':
        if (out.ephemeral) {
          panelStatus = { panel: panel.name, text: `${verb.name}…`, error: false };
          if (activeView === 'panel:' + panel.name) await renderPanel(panel);
          const said = await runEphemeral(out.text);
          panelStatus = said ? { panel: panel.name, text: said, error: false } : null;
          break;
        }
        // The model does the work, so a gate can ask and be answered in the conversation.
        closeSidebar();
        await submit(out.text);
        return;
      case 'open':
        window.open(out.url, '_blank', 'noopener');
        return;
      case 'session':
        closeSidebar();
        await openSession(out.id);
        return;
      case 'file':
        if (!await T.openFile(out.namespace, out.name)) throw new Error(`"${out.name}" is not there, or not viewable.`);
        return;
      default:
        if (out.message !== undefined) panelStatus = { panel: panel.name, text: out.message, error: false };
    }
  } catch (e) {
    panelStatus = { panel: panel.name, text: String(e?.message ?? e), error: true };
  }
  if (activeView === 'panel:' + panel.name) await renderPanel(panel);
}

// A panel's `ephemeral` verb: its prompt run as a turn of its own (`T.ephemeral`), on the provider selected.
// It has no conversation to draw its questions in, so they float over the page wherever the user is. What
// the model said after its last tool call is what the verb reports.
async function runEphemeral(text) {
  const provider = providerSel.value;
  if (!provider) throw new Error('Choose a provider first.');
  let sessionId;
  let reply = '';
  let failure;
  let finished = false;
  /** @type {{ promptId?: string, dismiss: () => void } | null} */
  let live = null;
  for await (const ev of T.ephemeral({ content: text, provider })) {
    switch (ev.type) {
      case 'ephemeral': sessionId = ev.sessionId; break;
      case 'prompt': {
        const dialog = makePromptDialog(ev);
        live = { promptId: ev.promptId, dismiss: dialog.dismiss };
        floatPrompt(dialog);
        void dialog.answered.then(result => {
          live = null;
          if (result.dismissed) return;
          const id = ev.promptId !== undefined ? { promptId: ev.promptId } : {};
          return T.answerPrompt(sessionId, result.cancelled ? { ...id, cancel: true } : { ...id, answer: result.answer });
        });
        break;
      }
      case 'prompt-resolved':
        if (ev.promptId === undefined || live?.promptId === undefined || live.promptId === ev.promptId) live?.dismiss();
        break;
      case 'tool:start': reply = ''; break;
      case 'text-delta': reply += ev.delta; break;
      case 'error':      failure = ev.error; break;
      case 'aborted':    failure = ev.reason === 'user-abort' ? 'Cancelled.' : ev.reason; break;
      case 'cancelled':  failure = 'Cancelled.'; break;
      case 'done':       finished = true; break;
    }
  }
  live?.dismiss();
  // A stop (its question's ✕) ends the stream, with no terminal of the turn's to say so.
  if (failure === undefined && !finished) failure = 'Cancelled.';
  if (failure !== undefined) throw new Error(failure);
  return reply.trim();
}

// Questions drawn over the page: centred, but not modal, so the conversation underneath stays visible and
// scrollable, which matters for a gate, whose context is usually the tool call just above. Each has its own ✕
// and goes when it settles. Several stack: the server still shows one per session at a time, so more than one
// is a conversation's and ephemeral turns'. A conversation's (`owner.sid`) is shown only while it is open:
// another opened retires it unanswered, and the server sends it again when it is reopened.
/** @type {Map<string | object, { sid?: string, dismiss: () => void }>} */
const floating = new Map();
/** @param {{ sid?: string, promptId?: string }} [owner] */
function floatPrompt(dialog, owner = {}) {
  let layer = document.getElementById('prompt-float');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'prompt-float';
    document.body.appendChild(layer);
  }
  // The same question sent again (a reconnect) replaces the one drawn before.
  const key = owner.promptId ?? dialog;
  floating.get(key)?.dismiss();
  floating.set(key, { sid: owner.sid, dismiss: dialog.dismiss });
  dialog.block.classList.add('floating');
  layer.appendChild(dialog.block);
  void dialog.answered.then(() => {
    dialog.block.remove();
    if (floating.get(key)?.dismiss === dialog.dismiss) floating.delete(key);
  });
  dialog.focus();
}
// Every conversation's question but `sid`'s goes; an ephemeral turn's (no `sid`) stays wherever the user is.
function retireFloats(sid) {
  for (const f of [...floating.values()]) if (f.sid !== undefined && f.sid !== sid) f.dismiss();
}

async function askInputs(verb) {
  const dlg = /** @type {HTMLDialogElement} */ (document.getElementById('cp-input'));
  dlg.innerHTML = '';
  const form = document.createElement('form');
  form.method = 'dialog';
  const h = document.createElement('h3');
  h.textContent = verb.name;
  form.appendChild(h);
  const controls = {};
  for (const [name, inp] of Object.entries(verb.input)) {
    const label = document.createElement('label');
    label.textContent = inp.prompt;
    let control;
    if (inp.choices) {
      control = document.createElement('select');
      for (const o of inp.choices) {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.text;
        control.appendChild(opt);
      }
    } else {
      control = document.createElement('input');
      control.type = 'text';
      control.required = true;
    }
    if (inp.default !== undefined) control.value = inp.default;
    controls[name] = control;
    label.appendChild(control);
    form.appendChild(label);
  }
  const buttons = document.createElement('div');
  buttons.className = 'cp-buttons';
  const cancel = document.createElement('button');
  cancel.value = 'cancel';
  cancel.textContent = 'Cancel';
  cancel.formNoValidate = true;
  const ok = document.createElement('button');
  ok.value = 'ok';
  ok.textContent = verb.name;
  buttons.append(cancel, ok);
  form.appendChild(buttons);
  dlg.appendChild(form);
  dlg.returnValue = '';
  return new Promise(resolve => {
    dlg.onclose = () => resolve(dlg.returnValue === 'ok'
      ? Object.fromEntries(Object.entries(controls).map(([k, c]) => [k, c.value]))
      : null);
    dlg.showModal();
    Object.values(controls)[0]?.focus();
  });
}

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
    if (!scrollToMsgIdx(nav.msg)) await openSession(id, nav.msg).catch(console.error);   // drawn live, so with no index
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
        if (profilesActive) refreshSessions();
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
}

// ── Sharing (chat-header) ─────────────────────────────────────────────────────────
// The share button is capability-gated on the same `profile` tool as the profile selector, and only
// appears once a session is open (there's nothing to share otherwise). Clicking pops a small menu of
// target profiles (`share targets`: those that isolate `sessions`, minus the active one) and POSTs `share` per pick.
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

    // The profiles a conversation can go to, by the share tool's own account: those isolating `sessions`, not this one.
    let targets;
    try { targets = (await callTool('share', { action: 'targets', namespace: 'sessions' })).targets.map(name => ({ name })); }
    catch { menu.hidden = true; return; }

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
    remove: async () => { await callTool('workspace_action', { action: 'delete', name: f.name }); },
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
    if (!item.fileId) { void T.openFile('workspace', item.name); return; }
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
