// `fetch`, with every URL a request reaches — the one asked for and each one a redirect leads to — put to
// `admit` before anything is sent there. A gate on the first URL alone is a gate on nothing: an approved
// host that answers 302 hands the request, and whatever it carries, to an origin nobody was asked about.
//
// So a `follow` request (the default) is followed here, one hop at a time, as the platform would: 303, and
// 301/302 after a POST, become a bodiless GET; 307/308 resend the body; credentials are dropped on a change
// of origin; twenty hops at most. What is lost is cosmetic: the final `Response` reports the last hop's URL
// and `redirected: false`. A `manual` or `error` request is one hop, admitted and handed to `fetch` as is.
//
// A browser's `manual` redirect is opaque, with no Location to read, so there it is refused rather than
// followed blind.

const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = ['content-type', 'content-length', 'content-encoding', 'content-language', 'content-location'];
const CREDENTIAL_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

export async function originGatedFetch(
  admit: (url: URL) => Promise<void>,
  input: Request | string | URL,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const first = new Request(input, init);
  await admit(new URL(first.url));
  if (first.redirect !== 'follow') return fetchImpl(first);

  // Read once, up front: a Request body is a stream, and a 307 or 308 sends it again.
  const payload = first.body === null ? null : await first.clone().arrayBuffer();
  let current = first;
  let res = await fetchImpl(first, { redirect: 'manual' });
  for (let hops = 0; ; hops++) {
    if (res.type === 'opaqueredirect') {
      throw new TypeError(`A redirect from ${current.url} was not followed: this platform does not say where it leads. Request the destination directly.`);
    }
    const location = res.headers.get('location');
    if (!REDIRECTS.has(res.status) || location === null) return res;
    if (hops >= MAX_REDIRECTS) throw new TypeError(`Too many redirects from ${first.url}.`);
    await res.body?.cancel();

    const next = new URL(location, current.url);
    const toGet = (res.status === 303 && current.method !== 'HEAD')
               || ((res.status === 301 || res.status === 302) && current.method === 'POST');
    const headers = new Headers(current.headers);
    if (toGet) for (const h of BODY_HEADERS) headers.delete(h);
    if (next.origin !== new URL(current.url).origin) for (const h of CREDENTIAL_HEADERS) headers.delete(h);

    await admit(next);
    current = new Request(next, {
      method:   toGet ? 'GET' : current.method,
      headers,
      body:     toGet ? null : payload,
      signal:   first.signal,
      redirect: 'manual',
    });
    res = await fetchImpl(current);
  }
}

/**
 * A `WebSocket` that asks before it opens. The constructor is synchronous and a decision is not, so this is
 * a stand-in rather than the real thing: it is `CONNECTING` while the gate decides, then forwards to a real
 * socket, re-dispatching each event as its own. A refusal fails the connection as a network error would —
 * `error`, then `close` with code 1006 — with the refusal as the close `reason`, the one field a body
 * listening for the failure will read.
 */
export function originGatedWebSocket(admit: (url: URL) => Promise<void>): typeof WebSocket {
  const Real = globalThis.WebSocket;
  // Read off the global rather than named: Node's types declare `CloseEvent` only inside `node:http`, so a
  // node-only consumer type-checking this source would not find it. It is a global at run time in browsers
  // and Node 23+.
  const Closed = (globalThis as unknown as { CloseEvent: new (type: 'close', init: { code: number; reason: string; wasClean: boolean }) => Event }).CloseEvent;
  type BinaryType = WebSocket['binaryType'];
  type Handler = ((ev: Event) => unknown) | null;

  class GatedWebSocket extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN       = 1;
    static readonly CLOSING    = 2;
    static readonly CLOSED     = 3;
    readonly CONNECTING = 0;
    readonly OPEN       = 1;
    readonly CLOSING    = 2;
    readonly CLOSED     = 3;
    readonly url: string;
    onopen: Handler = null;
    onmessage: Handler = null;
    onerror: Handler = null;
    onclose: Handler = null;
    #real: WebSocket | undefined;
    #state = 0;
    #binaryType: BinaryType = 'blob';

    constructor(url: string | URL, protocols?: string | string[]) {
      super();
      const target = new URL(url);
      if (target.protocol === 'http:')  target.protocol = 'ws:';
      if (target.protocol === 'https:') target.protocol = 'wss:';
      this.url = target.href;
      admit(target).then(() => {
        if (this.#state !== 0) return;
        const real = new Real(target, protocols);
        real.binaryType = this.#binaryType;
        this.#real = real;
        real.addEventListener('open',    () => this.#emit(new Event('open')));
        real.addEventListener('message', ev => this.#emit(new MessageEvent('message', { data: ev.data, origin: ev.origin })));
        real.addEventListener('error',   () => this.#emit(new Event('error')));
        real.addEventListener('close',   ev => this.#emit(new Closed('close', { code: ev.code, reason: ev.reason, wasClean: ev.wasClean })));
      }, (e: unknown) => {
        if (this.#state !== 0) return;
        this.#state = 3;
        this.#emit(new Event('error'));
        this.#emit(new Closed('close', { code: 1006, reason: e instanceof Error ? e.message : String(e), wasClean: false }));
      });
    }

    get readyState(): number { return this.#real?.readyState ?? this.#state; }
    get protocol(): string { return this.#real?.protocol ?? ''; }
    get extensions(): string { return this.#real?.extensions ?? ''; }
    get bufferedAmount(): number { return this.#real?.bufferedAmount ?? 0; }
    get binaryType(): BinaryType { return this.#real?.binaryType ?? this.#binaryType; }
    set binaryType(t: BinaryType) { this.#binaryType = t; if (this.#real) this.#real.binaryType = t; }

    send(data: Parameters<WebSocket['send']>[0]): void {
      if (this.#real === undefined) throw new DOMException('WebSocket is not open.', 'InvalidStateError');
      this.#real.send(data);
    }

    close(code?: number, reason?: string): void {
      if (this.#real !== undefined) { this.#real.close(code, reason); return; }
      if (this.#state !== 0) return;
      this.#state = 3;
      this.#emit(new Closed('close', { code: 1006, reason: '', wasClean: false }));
    }

    #emit(ev: Event): void {
      const handlers: Record<string, Handler> = { open: this.onopen, message: this.onmessage, error: this.onerror, close: this.onclose };
      handlers[ev.type]?.call(this, ev);
      this.dispatchEvent(ev);
    }
  }
  return GatedWebSocket as unknown as typeof WebSocket;
}
