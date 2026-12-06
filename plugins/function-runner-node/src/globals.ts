/** What a rewritten `import(…)` resolves to. Private to this runner: it is bound in a wrapper of its own
 *  and the loader behind it arrives as an ordinary argument, so nothing outside needs to know the name —
 *  not the consumer that supplies the loader, not the type-check, and not the body's author. */
export const ROUTE = '__matbotImport$';

/**
 * Globals bound to `undefined` for a body, in two kinds because a consumer may want to word them
 * differently.
 * {@link WITHHELD} genuinely EXIST here and are being kept away. A worker's `process` is the real process
 * (`kill`, `dlopen`, `getBuiltinModule`), so running a body in one changes none of this. `Function` is not
 * among them: a name cannot keep a body from it, every function's `.constructor` being the same object, so
 * the object itself refuses a body instead (`host-only.ts`). `eval` is, because replacing the global would
 * change what a DIRECT `eval(…)` means in every library that uses one. {@link PHANTOM} never existed in a
 * bare function expression at all, and are shadowed so that node's types — which the check gate loads to
 * type `import('node:…')` — cannot make one of them typecheck and then fail at the first call.
 *
 * One list, read twice: bound here, and published as `withheldGlobals` so a checker can REJECT these
 * rather than keeping a copy that cannot be kept in step — a name shadowed but not rejected typechecks
 * and then fails at the first call.
 *
 * `console`, `fetch`, `WebSocket` and the timers are deliberately absent: a body legitimately logs, waits
 * and makes requests. The two network globals are REPLACED instead, by ones built over the gate each call
 * is handed, which put every origin to it.
 *
 * So is `Buffer`, which reaches no capability — it is a view over memory and does no IO — and is the one
 * way to base64 bytes on node 24, which has no `Uint8Array.fromBase64`. Withholding it only put a prompt
 * in front of `import('node:buffer')` that described it as carrying matbot's full access. What it does
 * expose is memory: `Buffer.from('a').buffer` is the whole shared allocation pool and `allocUnsafe` is not
 * zeroed, so a body can read leftover bytes of other recent allocations in its worker. That was equally
 * true after the import, and a body that can `fetch` is not being kept from data.
 */
export const WITHHELD = ['process', 'globalThis', 'global', 'eval'] as const;
export const PHANTOM  = ['require', 'module', 'exports', '__dirname', '__filename'] as const;
export const SHADOWED = [...WITHHELD, ...PHANTOM] as const;

/**
 * The text a body is compiled as: two wrappers, both parameter lists called with values rather than
 * assignments inside the body, so neither can be reassigned from it. The outer shadows the withheld globals —
 * a parameter shadows a global lexically for the whole body. The inner binds the loader to the name the
 * rewrite used, and `fetch` and `WebSocket` to the gated pair; that name is private to this runner, which is
 * why a body may have a parameter called the same thing. `globalThis.fetch` is out of reach with
 * `globalThis`, and code compiled in the global scope, which would see the real ones, is refused.
 *
 * The inner one is strict, so the body is: called with no receiver, a sloppy body's `this` is the real
 * global, and `this.process` would hand back everything the outer one shadows. Strictness goes on the INNER
 * wrapper because a strict function may not bind `eval` as a parameter, and nests into every function the
 * body declares. The newline keeps a trailing line comment in the body from swallowing the closing
 * parenthesis.
 */
export function wrapperSource(js: string): string {
  return `(function (${SHADOWED.join(', ')}) { return function (${ROUTE}, fetch, WebSocket) { 'use strict'; return (${js}\n); }; })`;
}

/** The filename body code is compiled under; no real module can have it. */
export const BODY_FILE = 'tool_function';

/** How often a worker's event loop says it is still turning. */
export const HEARTBEAT_MS = 50;
