// In-process provider for the matbot web UI (browser bundle side).
//
// The browser counterpart of http-transport.js + server.ts: it sets `window.matbotTransport` to an
// implementation that drives `services.run` / `services.tools` directly (no HTTP, no wire), then
// mounts the *same* index.html scaffold + app.js that Node serves. app.js is byte-identical in both
// modes; only the transport behind `window.matbotTransport` differs.
//
// Resolved by the assembler via the `browser` export condition (frontend/web/package.json), so this
// file — not server.ts — is what enters the browser graph. Never served raw by Node.
//
// The in-process transport is server.ts re-expressed without HTTP: per-session subscribe, the busy
// push, prompt parking, and the buffered tool-call ctx, all ported faithfully.

import {
  createSession, runEphemeralTurn, currentPrincipal, promptCancelledError, PLUGIN_API_VERSION, SessionBusyKind,
  bindGate, HTTP_TOOL_SESSION,
} from '@matatbread/matbot-plugin-api';
// The SAME tool definition the Node frontend registers (server.ts/plugin.ts) — identical name,
// description, and schema in both UIs; only the evalInBrowser transport differs (hub vs HTTP SSE).
import { makeWebEnvTool } from '../src/web-env.js';
import { clientEvent } from '../src/client-event.js';

// ── In-process transport ──────────────────────────────────────────────────────

/** @returns {MatbotTransport} */
function makeInProcessTransport(services) {
  const run = services.run;

  // sid → its queue of parked prompts, promptId → prompt, of which only the head is shown (mirror
  // server.ts pendingPrompts, which says why a queue and why ids). resolve applies the default fallback;
  // cancel rejects with PromptCancelledError (the "give up" path). `event` is the `prompt` event itself,
  // kept so a stream that starts draining LATER is told about it: injecting is one fire-and-forget pass
  // over whatever hubs exist, and a session the user is not currently looking at has none — so the
  // question reached nobody and the turn parked with nothing on screen. A prompt is state, not an event.
  // (No socket here, so none of the liveness machinery the HTTP transport needs applies; this half of the
  // problem is not about sockets at all, which is why it bites in-process too.)
  const pendingPrompts = new Map();
  // Newest first, so cancelling in this order never promotes one only to cancel it.
  const parkedIn = (sid, traceId) =>
    [...pendingPrompts.get(sid)?.values() ?? []].filter(p => traceId === undefined || p.traceId === traceId).reverse();
  const shownIn = sid => pendingPrompts.get(sid)?.values().next().value;
  // The turns running beside each session, parallel or detached, whose prompts a Stop leaves (mirror server.ts).
  const lanes = new Map();
  // callId → settlers for an in-flight web_user_environment round-trip (mirror server.ts
  // pendingEvalCalls). Keyed by the tool call's callId, answered via answerEnv.
  const pendingEvalCalls = new Map();
  // sid → set of live sessionEvents() injectors, so a turn's promptFn can push a synthetic `prompt`
  // event into whatever stream the UI is currently draining (mirror server.ts sendToSession).
  const hubs = new Map();
  function hub(sid) {
    let h = hubs.get(sid);
    if (h === undefined) { h = new Set(); hubs.set(sid, h); }
    return h;
  }

  // Busy read from the runner at each edge it announces, prompting as a prompt is parked or settled,
  // deduped + pushed to statusEvents subscribers (mirror server.ts updateBusy / busyState).
  const statusListeners = new Set();
  // sid → 'busy' | 'prompting'; absent = idle.
  const busyState = new Map();
  const busyTrackers = new Set();
  function updateBusy(sid) {
    const busy = run.status(sid).busy;
    const state = !busy ? undefined : pendingPrompts.has(sid) ? 'prompting' : 'busy';
    if (busyState.get(sid) === state) return;
    if (state !== undefined) busyState.set(sid, state); else busyState.delete(sid);
    for (const l of statusListeners) l({ sessionId: sid, busy, prompting: state === 'prompting' });
  }
  services.Notifier.consume(n => { if (n.kind === SessionBusyKind) updateBusy(n.sessionId); });

  // The single interactive prompt implementation for direct tool calls has no answer channel, so it
  // can't prompt — take the offered default or fail loudly (mirror server.ts nonInteractivePrompt).
  const nonInteractivePrompt = (p, def) => {
    const fallback = typeof p === 'string' ? def : p.default;
    return fallback !== undefined
      ? Promise.resolve(fallback)
      : Promise.reject(new Error(`Non-interactive context (use submit for interactive prompts): "${typeof p === 'string' ? p : p.label}"`));
  };

  function makeToolCtx(ac, tool) {
    const now = new Date().toISOString();
    // The id the server's tool route uses, so a standing permission answer for that door holds here too.
    const stubSession = {
      id: HTTP_TOOL_SESSION, version: crypto.randomUUID(),
      ownerPrincipalId: currentPrincipal().id,
      status: 'active', contexts: [], messages: [],
      createdAt: now, updatedAt: now,
    };
    return {
      callId:       crypto.randomUUID(),
      session:      stubSession,
      signal:       ac.signal,
      vault:        services.vault,
      loadPlugin:   services.loadPlugin.bind(services),
      unloadPlugin: services.unloadPlugin.bind(services),
      prompt:       nonInteractivePrompt,
      // No one to ask, as on the server's route: a gate decides by its standing answers, or refuses.
      ...bindGate(services.PermissionGate, tool, undefined, { session: HTTP_TOOL_SESSION }, services.tools),
      ...(services.workdir    !== undefined ? { workdir:    services.workdir    } : {}),
      ...(services.files      !== undefined ? { files:      services.files      } : {}),
    };
  }

  // Two failure modes the UI depends on (see the plan's contract):
  //  - tool not installed → throw with "404"/"not found" so app.js offers the install banner.
  //  - any other failure  → throw without those substrings so app.js reports it instead.
  async function callTool(name, input) {
    const tool = services.tools.resolve(name);
    if (!tool) throw new Error(`Tool "${name}" not found (404)`);
    const ac = new AbortController();
    const ctx = makeToolCtx(ac, tool);
    // `input ?? {}` for the same reason the HTTP route defaults an empty body to `{}`: a no-argument
    // call reaches here as `undefined`, and every tool reads its params as an object. Kept in step with
    // the HTTP transport so the two are interchangeable.
    for await (const ev of tool.executor.execute(input ?? {}, ctx)) {
      if (ev.type === 'result') return ev.value;
      if (ev.type === 'error')  throw new Error(ev.message);
    }
    throw new Error('Tool returned no result');
  }

  async function createSessionFn(opts) {
    const session = createSession(opts?.status === undefined ? {} : { status: opts.status });
    if (opts?.read === true) session.readAt = session.createdAt;
    await services.sessions.set(session.id, session);
    return { id: session.id };
  }

  function makePromptFn(sid, traceId) {
    return (p, defaultValue) => new Promise((resolve, reject) => {
      const def = typeof p === 'string' ? defaultValue : p.default;
      // Mirror server.ts: every settle path funnels through these, and each announces the prompt dead so
      // an attached UI can retire its dialog (one window here, but app.js is shared with the HTTP build).
      const promptId = crypto.randomUUID();
      const settled = () => {
        const parked = pendingPrompts.get(sid);
        const shown  = shownIn(sid) === parked?.get(promptId);
        if (parked?.delete(promptId) !== true) return false;
        if (shown) {
          for (const inject of hub(sid)) inject({ type: 'prompt-resolved', traceId, promptId });
          const next = shownIn(sid);
          if (next !== undefined) for (const inject of hub(sid)) inject(next.event);
        }
        if (parked.size === 0) pendingPrompts.delete(sid);
        updateBusy(sid);
        return true;
      };
      const ev = {
        type: 'prompt',
        traceId,
        promptId,
        question: typeof p === 'string' ? p : p.label,
        ...(def !== undefined ? { defaultValue: def } : {}),
        ...(typeof p === 'string' ? {} : { field: p }),
      };
      let parked = pendingPrompts.get(sid);
      if (parked === undefined) { parked = new Map(); pendingPrompts.set(sid, parked); }
      parked.set(promptId, {
        traceId,
        event:   ev,
        resolve: answer => { if (settled()) resolve(answer || def || ''); },
        cancel:  ()     => { if (settled()) reject(promptCancelledError()); },
      });
      if (parked.size === 1) for (const inject of hub(sid)) inject(ev);
      updateBusy(sid);
    });
  }

  // In-process twin of server.ts evalInBrowser: push a `web-env-eval` event into the session's hub
  // (app.js runs it in a Worker and answers via answerEnv), park the settlers on pendingEvalCalls, and
  // backstop a missing/hung UI with a timeout. Same event + same app.js path as the HTTP transport.
  const EVAL_TIMEOUT_MS = 10_000;
  function evalInBrowser(sessionId, callId, expression, signal) {
    if (hub(sessionId).size === 0) {
      return Promise.reject(new Error('No browser is attached to this session, so the user environment cannot be read.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingEvalCalls.delete(callId);
        signal.removeEventListener('abort', onAbort);
        reject(new Error('The browser did not return a result in time.'));
      }, EVAL_TIMEOUT_MS);
      const onAbort = () => {
        pendingEvalCalls.delete(callId);
        clearTimeout(timer);
        reject(new Error('Aborted.'));
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      pendingEvalCalls.set(callId, {
        resolve: value => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); resolve(value); },
        reject:  e     => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); reject(e); },
      });
      const ev = { type: 'web-env-eval', callId, expression };
      for (const inject of hub(sessionId)) inject(ev);
    });
  }

  // Register the identical tool here (the in-process analogue of plugin.ts): makeInProcessTransport
  // holds the hub + pendingEvalCalls the round-trip needs, just as createWebServer does on Node.
  services.tools.register(makeWebEnvTool(evalInBrowser));
  services.tools.register(makeUrlForResourceTool());

  // url_for_resource in-process: there is no route to name, so the URL is a `blob:` of the bytes, which
  // lives as long as the page. It is kept apart from the media cache, which revokes to stay within its
  // budget, because this URL may be quoted in a reply and must still open when clicked. One per file name:
  // asking again revokes the last (its bytes may be stale), so what is held is bounded by the files there are.
  function makeUrlForResourceTool() {
    const minted = new Map();
    return {
      name: 'url_for_resource',
      description:
        'Return a URL at which the user can view a stored file, or null when it is not viewable. Use this to ' +
        'hand the user a link to a file rather than guessing one. Pass the same path the file was stored ' +
        'under. Only files marked viewable get one.\n' +
        'This matbot runs in the user\'s browser page, with no server: the URL is a `blob:` URL, quoted ' +
        'exactly as returned. It works only in this page and only while it stays open, and asking again for ' +
        'the same file replaces the last one.',
      inputSchema: {
        type:     'object',
        required: ['name'],
        properties: {
          name: { type: 'string', description: 'The path the file was stored under (e.g. "report.md", "charts/data.csv").' },
        },
      },
      executor: {
        async *execute(input, ctx) {
          const name = input?.name;
          if (!name) { yield { type: 'error', message: 'url_for_resource requires "name".' }; return; }
          const handle = await ctx.files?.getByName(name);
          if (!handle || !handle.allowed) { yield { type: 'result', value: { url: null } }; return; }
          const chunks = [];
          for await (const chunk of handle.stream()) chunks.push(chunk);
          const url = URL.createObjectURL(new Blob(chunks, { type: handle.mimeType }));
          const last = minted.get(name);
          if (last) URL.revokeObjectURL(last);
          minted.set(name, url);
          yield { type: 'result', value: { url } };
        },
      },
    };
  }

  // Fire-and-forget enqueue: the turn's output reaches the UI over the separate sessionEvents()
  // subscription, not here (mirror the server's submit handler). The first submit of a busy period
  // owns a tracker that drains its own view to idle, releasing the prompts its turns leave behind.
  async function submit(sid, body) {
    // Three shapes, because the UI sends all three: a bare string (a typed message), an array (a
    // submission carrying attachments), or a single block (a form response). No validation here,
    // unlike the HTTP handler — in-process there is no untrusted client on the other side, only this
    // app's own code.
    const contentArr = typeof body.content === 'string'
      ? [{ type: 'text', text: body.content }]
      : Array.isArray(body.content) ? body.content : [body.content];
    const traceId = crypto.randomUUID();

    const isTracker = !busyTrackers.has(sid);
    if (isTracker) busyTrackers.add(sid);
    const trackAc = new AbortController();
    try {
      const view = await run.open({
        sessionId:   sid,
        signal:      isTracker ? trackAc.signal : new AbortController().signal,
        content:     contentArr,
        provider:    body.provider,
        principal:   currentPrincipal(),
        prompt:      makePromptFn(sid, traceId),
        traceId,
        concatQueue: body.concatQueue ?? false,
        mode:        body.mode ?? 'auto',
      });

      if (isTracker) {
        (async () => {
          try {
            for await (const ev of view.events) {
              // A turn that has ended waits on nothing: its prompts are released at its terminal, and any
              // left at idle (mirror server.ts, which says why — a prompt nobody awaited outlives its turn).
              if (ev.type === 'done' || ev.type === 'aborted' || ev.type === 'error' || ev.type === 'cancelled') {
                for (const parked of parkedIn(sid, ev.traceId)) parked.cancel();
                lanes.get(sid)?.delete(ev.traceId);
              }
              if (ev.type === 'parallel' || (ev.type === 'detach' && ev.state === 'detached')) {
                lanes.set(sid, (lanes.get(sid) ?? new Set()).add(ev.traceId));
              }
              if (ev.type === 'idle' && !run.status(sid).busy) {
                for (const parked of parkedIn(sid)) parked.cancel();
                break;
              }
            }
          } catch { /* stream torn down */ }
          finally { busyTrackers.delete(sid); lanes.delete(sid); trackAc.abort(); }
        })();
      }
      return { queued: view.queued, traceId: view.traceId };
    } catch (e) {
      if (isTracker) busyTrackers.delete(sid);
      throw e;
    }
  }

  // One persistent per-session stream carrying ALL turn output, exactly like GET /events/sessions/:id:
  // the runner's events merged with the synthetic `prompt` events promptFn injects. `idle` is runner
  // bookkeeping (drives busy) and is not forwarded — app.js has no case for it.
  async function* sessionEvents(sid, signal) {
    const queue = [];
    let wake = null;
    let done = false;
    const pump = () => { if (wake) { const w = wake; wake = null; w(); } };
    const inject = ev => { queue.push(ev); pump(); };
    hub(sid).add(inject);

    // An outstanding question for this session, asked while nothing was draining it (the user was on
    // another conversation). Queued ahead of the runner's replay below, which is where it belongs: the
    // UI creates a turn's render state lazily, and the running turn's user message is already in the
    // committed history it renders before subscribing.
    const parked = shownIn(sid);
    if (parked !== undefined) inject(parked.event);

    let view;
    try {
      view = await run.open({ sessionId: sid, signal });
    } catch {
      hub(sid).delete(inject);
      return;
    }

    const feed = (async () => {
      try {
        for await (const ev of view.events) {
          if (ev.type === 'idle') continue;
          queue.push(clientEvent(ev)); pump();
        }
      } catch { /* torn down */ }
      finally { done = true; pump(); }
    })();

    if (signal) signal.addEventListener('abort', () => { done = true; pump(); });

    try {
      while (!done || queue.length) {
        while (queue.length) yield queue.shift();
        if (done) break;
        await new Promise(r => { wake = r; });
      }
    } finally {
      const h = hubs.get(sid);
      if (h) { h.delete(inject); if (h.size === 0) hubs.delete(sid); }
      void feed;
    }
  }

  // The turns of ephemeral(), by session id, each stopped through its controller: they run on a run of their
  // own, which `run` cannot reach (mirror server.ts).
  const ephemerals = new Map();

  // One turn on a session made for it (mirror server.ts POST /ephemeral): its events, with the `prompt`
  // events makePromptFn injects into its hub, to its end. Ending the iteration stops the turn.
  async function* ephemeral(body, signal) {
    const eph = services.ephemeral?.({ transient: true });
    if (eph === undefined) throw new Error('This installation offers no ephemeral runs.');
    const sessionId = crypto.randomUUID();
    const traceId   = crypto.randomUUID();
    const ac = new AbortController();
    signal?.addEventListener('abort', () => ac.abort(), { once: true });
    ephemerals.set(sessionId, ac);
    const queue = [];
    let wake = null;
    let done = false;
    const pump = () => { if (wake) { const w = wake; wake = null; w(); } };
    const inject = ev => { queue.push(ev); pump(); };
    hub(sessionId).add(inject);
    inject({ type: 'ephemeral', sessionId, traceId });
    const feed = (async () => {
      try {
        const turn = runEphemeralTurn(eph, {
          content: [{ type: 'text', text: body.content }], provider: body.provider, principal: currentPrincipal(),
          signal: ac.signal, prompt: makePromptFn(sessionId, traceId), sessionId, traceId,
        });
        for await (const ev of turn) inject(ev);
      } catch (e) { inject({ type: 'error', error: String(e), traceId }); }
      finally { done = true; pump(); }
    })();
    try {
      while (!done || queue.length) {
        while (queue.length) yield queue.shift();
        if (done) break;
        await new Promise(r => { wake = r; });
      }
    } finally {
      ac.abort();
      for (const parked of parkedIn(sessionId)) parked.cancel();
      ephemerals.delete(sessionId);
      hubs.delete(sessionId);
      void feed;
    }
  }

  async function answerPrompt(sid, body) {
    // The shown prompt, and only if it is the one named (mirror server.ts).
    const entry = shownIn(sid);
    if (!entry || (body.promptId !== undefined && pendingPrompts.get(sid)?.get(body.promptId) !== entry)) return;
    if (body.cancel) {
      // Give up: reject the prompt (the tool closes its call with an error result) and abandon the
      // turn without disturbing the queue, its other prompts with it (mirror server.ts).
      for (const parked of parkedIn(sid, entry.traceId)) parked.cancel();
      const eph = ephemerals.get(sid);
      if (eph !== undefined) eph.abort();
      else if (!run.abortParallel(sid, entry.traceId)) run.cancelTurn(sid);
    } else {
      entry.resolve(body.answer ?? '');
    }
  }

  async function answerEnv(_sid, body) {
    const entry = body.callId ? pendingEvalCalls.get(body.callId) : undefined;
    if (!entry) return;
    pendingEvalCalls.delete(body.callId);
    if (body.ok) entry.resolve(body.value);
    else entry.reject(new Error(typeof body.error === 'string' && body.error ? body.error : 'Browser evaluation failed.'));
  }

  async function abort(sid, traceId) {
    const eph = ephemerals.get(sid);
    if (eph !== undefined) { for (const parked of parkedIn(sid)) parked.cancel(); eph.abort(); return; }
    // A traceId names ONE parallel turn: stop that and nothing else, its prompts included.
    if (traceId !== undefined) {
      for (const parked of parkedIn(sid, traceId)) parked.cancel();
      run.abortParallel(sid, traceId); return;
    }
    // Release any pending prompt first so a turn parked on ctx.prompt() observes the abort rather
    // than hangs, then drop the queue + abort the running turn (mirror server.ts). Cancel, not
    // resolve(''): that hands the tool the field's default as though it had been chosen.
    for (const parked of parkedIn(sid)) parked.cancel();
    run.abort(sid);
  }

  async function stop(sid) {
    // The running turn and the queue, leaving the turns beside the session and their prompts (mirror server.ts).
    const lane = lanes.get(sid);
    for (const parked of parkedIn(sid)) if (!lane?.has(parked.traceId)) parked.cancel();
    run.stop(sid);
  }

  async function* statusEvents(signal) {
    const queue = [];
    let wake = null;
    let closed = false;
    const pump = () => { if (wake) { const w = wake; wake = null; w(); } };
    const l = ev => { queue.push(ev); pump(); };
    statusListeners.add(l);
    // Every busy session as one snapshot, which a page puts in place of what it holds (mirror server.ts).
    queue.push({ snapshot: [...busyState].map(([sessionId, state]) => ({ sessionId, busy: true, prompting: state === 'prompting' })) });
    if (signal) signal.addEventListener('abort', () => { closed = true; pump(); });
    try {
      while (!closed) {
        while (queue.length) yield queue.shift();
        if (closed) break;
        await new Promise(r => { wake = r; });
      }
    } finally { statusListeners.delete(l); }
  }

  // The same single notification stream app.js consumes over HTTP — here it is the bus itself, with no
  // SSE in between. In-process is single-principal, so nothing is filtered.
  function notifications(signal) {
    return services.Notifier.subscribe(signal);
  }

  // No HTTP file route in-process, so materialise the bytes into a blob: URL (mirror the dom
  // frontend's url_for_resource). Default-deny: only files marked `allowed` get a URL.
  async function openFile(namespace, name) {
    const handle = await services.files?.getByName(name, namespace);
    if (!handle || !handle.allowed) return false;
    const chunks = [];
    let total = 0;
    for await (const chunk of handle.stream()) { chunks.push(chunk); total += chunk.byteLength; }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    window.open(URL.createObjectURL(new Blob([bytes], { type: handle.mimeType })), '_blank');
    return true;
  }

  // How many bytes of minted `blob:` URLs to keep alive. Bounded in BYTES rather than entries for the
  // same reason MEDIA_RESIDENCY_BYTES is: a 20-entry cache is 400KB of thumbnails or 160MB of PDFs, and
  // a count cannot tell them apart. A first guess — one knob; measure before adding a second.
  const MEDIA_CACHE_BYTES = 32 * 1024 * 1024;

  // fileId → { url, size }, in LRU order: a Map iterates in insertion order, and a hit re-inserts.
  const mediaCache = new Map();
  const mediaInflight = new Map();
  let mediaBytes = 0;

  // The cache lives in the TRANSPORT, not in app.js, because this is the only layer that knows what an
  // entry costs — it just read the bytes — and the only one that can undo it. A `blob:` URL keeps its
  // Blob alive because it is REGISTERED, not because anything still references it, so dropping an entry
  // without revoking leaks the whole file for the life of the page. The node transport needs none of
  // this: there `mediaUrl` is string concatenation.
  function retain(fileId, url, size) {
    mediaCache.set(fileId, { url, size });
    mediaBytes += size;
    // Oldest first, and never the entry just requested — so a single file larger than the whole budget
    // is still served (it simply evicts everything else, and is itself dropped by the next retain).
    for (const [id, entry] of mediaCache) {
      if (mediaBytes <= MEDIA_CACHE_BYTES) break;
      if (id === fileId) continue;
      URL.revokeObjectURL(entry.url);
      mediaCache.delete(id);
      mediaBytes -= entry.size;
    }
  }

  // Same story as openFile: no HTTP media route in-process, so materialise a blob: URL. Reads the file
  // area and applies the store's own default-deny `allowed` flag — the identical gate the node route reads.
  async function mintMediaUrl(fileId) {
    const handle = await services.FileStore.get(fileId);
    if (!handle || !handle.allowed) return null;
    const chunks = [];
    let total = 0;
    for await (const chunk of handle.stream()) { chunks.push(chunk); total += chunk.byteLength; }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    const url = URL.createObjectURL(new Blob([bytes], { type: handle.mimeType }));
    retain(fileId, url, bytes.byteLength);
    return url;
  }

  function mediaUrl(fileId) {
    const hit = mediaCache.get(fileId);
    // Touch: delete-then-set moves it to the young end, so the eviction walk above stays LRU rather
    // than first-in-first-out — the file being looked at right now must not be the next one dropped.
    if (hit) { mediaCache.delete(fileId); mediaCache.set(fileId, hit); return Promise.resolve(hit.url); }
    // In-flight dedup, and not merely to save a read: two <img>s for one file resolving concurrently
    // would each mint a Blob, and only the second would reach the cache — the first would be
    // unreachable AND unrevoked, which is the leak this whole change is about.
    let pending = mediaInflight.get(fileId);
    if (!pending) {
      pending = mintMediaUrl(fileId).finally(() => mediaInflight.delete(fileId));
      mediaInflight.set(fileId, pending);
    }
    return pending;
  }

  return {
    hostRuntime: 'browser',
    callTool, createSession: createSessionFn, submit,
    sessionEvents, ephemeral, answerPrompt, answerEnv, abort, stop, statusEvents, notifications, openFile, mediaUrl,
  };
}

// ── Mount: inject the baked scaffold + app.js ───────────────────────────────────

function reviveScript(src) {
  const s = document.createElement('script');
  for (const a of src.attributes) s.setAttribute(a.name, a.value);
  s.textContent = src.textContent;
  return s;
}

// Append a (revived) script and resolve when it's ready. External scripts resolve on load/error (so
// an offline file:// CDN miss degrades rather than hangs); inline scripts execute synchronously.
function runScript(src) {
  return /** @type {Promise<void>} */ (new Promise(resolve => {
    const s = reviveScript(src);
    if (s.src) { s.onload = () => resolve(); s.onerror = () => resolve(); document.head.appendChild(s); }
    else { document.head.appendChild(s); resolve(); }
  }));
}

async function mountUI() {
  const assets = (globalThis.__MB__ && globalThis.__MB__.assets) || {};
  if (!assets.scaffold || !assets.appJs) {
    console.error('[frontend-web] no baked UI assets (scaffold/appJs) — was the bundle assembled with the assets config?');
    return;
  }
  const doc = new DOMParser().parseFromString(assets.scaffold, 'text/html');

  // 1. Head styles/links (synchronous), keeping the scaffold's look.
  for (const node of doc.head.querySelectorAll('style, link')) document.head.appendChild(node.cloneNode(true));

  // 2. Body markup. Drop the Node-only <script src> tags (they'd 404 in the bundle, and innerHTML
  //    scripts don't execute anyway); app.js is injected as a live script below.
  for (const s of doc.body.querySelectorAll('script[src="/app.js"], script[src="/http-transport.js"]')) s.remove();
  document.getElementById('mb-loading')?.remove();
  document.body.innerHTML = doc.body.innerHTML;

  // 3. Head scripts: marked / tiny-mde from a CDN (http(s) only; offline file:// degrades), plus the
  //    inline font-size restore. Awaited so the libs are ready before app.js' init() runs.
  for (const s of doc.head.querySelectorAll('script')) await runScript(s);

  // 4. app.js last — DOM, transport global, and libs all in place. It runs top-level and init()s.
  const appScript = document.createElement('script');
  appScript.textContent = assets.appJs;
  document.body.appendChild(appScript);
}

export const plugin = {
  apiVersion: PLUGIN_API_VERSION,
  manifest: { description: 'Browser web frontend (in-process): the served UI, mounted without a server.' },
  async setup(services) {
    services.registerFrontend({ name: 'frontend-web' });
    window.matbotTransport = makeInProcessTransport(services);
    await mountUI();
  },
};
