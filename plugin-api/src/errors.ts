/**
 * matbot's typed errors are **duck-typed, not class-based**: each is a plain `Error` carrying a
 * `matbot` brand string (the discriminant) plus its data fields. Callers test the brand through the
 * exported `isX` guards — never `instanceof`.
 *
 * Why not classes: plugin-api can be physically duplicated in a skewed install (two copies at
 * different versions). A class is a per-copy object, so `instanceof MissingSecretError` returns
 * `false` when the host throws from one copy and a plugin tests with another — silently breaking
 * error handling across the boundary. A brand string is identity-independent, so the guard holds no
 * matter how many copies are loaded. See docs/duplicate-singletons.md.
 *
 * The interfaces are kept named `XError` so existing `import type { XError }` annotations and field
 * access (`e.missingKeys`) survive; only construction (`new XError()` → `xError()`) and detection
 * (`instanceof XError` → `isXError()`) change.
 */

import type { StoreQueryErrorCode } from './store-query.js';

const BRAND = 'matbot';

export type MatbotErrorKind = 'MissingSecret' | 'InvalidSecretName' | 'IncompatibleRuntime' | 'NotAPlugin' | 'PromptCancelled' | 'ReadOnly' | 'MediaRejected' | 'StoreQuery';

function isKind(e: unknown, kind: MatbotErrorKind): boolean {
  return typeof e === 'object' && e !== null && (e as Record<string, unknown>)[BRAND] === kind;
}

/**
 * Why an operation failed, as far as whoever called it needs to know in order to decide what to do next —
 * which is chiefly whether to try again. matbot does not retry on a caller's behalf: it reports, and the
 * caller (a person, a frontend, a model) chooses. That choice needs this, because the message alone does
 * not carry it, and an error that does not say is one the caller can only guess about.
 *
 * - `unavailable` — it may work if tried again later: a lost race, an endpoint overloaded or rate-limited,
 *   a store that could not be reached.
 * - `denied` — the caller is not allowed to do this, and trying again will not change that.
 * - `invalid` — the request itself is wrong (a malformed input, a thing that does not exist, a request too
 *   large); trying it again unchanged will not help.
 *
 * It describes what happened, never what to do, so the caller still does the reasoning. Absent is
 * UNCLASSIFIED — whoever raised the error did not say — and is reported as such rather than guessed at:
 * only the layer that raised an error knows whether it is transient (a reset socket and a failed DNS lookup
 * reach a caller as the same `TypeError`). Any `Store`, provider adapter or tool may set it on what it
 * throws ({@link withFailure}), and matbot carries it to the caller unchanged.
 *
 * A property beside the `matbot` brand rather than another brand, because the two answer different
 * questions: a {@link ReadOnlyError} is what happened, `denied` is what that means to a caller. Open at
 * runtime like every other duck-typed field — {@link failureOf} answers `undefined` for a value it does not
 * know, rather than passing it on.
 */
export type FailureClass = 'unavailable' | 'denied' | 'invalid';

/** The HTTP status each class answers with, for a transport that has to give one. */
export const FAILURE_STATUS: Readonly<Record<FailureClass, number>> = {
  unavailable: 503,
  denied:      403,
  invalid:     400,
};

export function failureOf(e: unknown): FailureClass | undefined {
  const f = typeof e === 'object' && e !== null ? (e as Record<string, unknown>)['failure'] : undefined;
  return f === 'unavailable' || f === 'denied' || f === 'invalid' ? f : undefined;
}

/** Marks `e` with its class and returns it, for `throw withFailure(new Error(…), 'unavailable')`. */
export function withFailure<E extends Error>(e: E, failure: FailureClass | undefined): E & { failure?: FailureClass } {
  return failure === undefined ? e : Object.assign(e, { failure });
}

/**
 * The class an HTTP status implies. 408, 409, 425 and 429 are the client-range statuses that say "not now"
 * rather than "not this"; 501 and 505 are server-range statuses that will answer the same way every time.
 * Anything outside 4xx/5xx is not a failure this can classify.
 */
export function failureForStatus(status: number): FailureClass | undefined {
  if (status === 408 || status === 409 || status === 425 || status === 429) return 'unavailable';
  if (status === 401 || status === 403) return 'denied';
  if (status >= 400 && status <= 499) return 'invalid';
  if (status === 501 || status === 505) return 'invalid';
  if (status >= 500 && status <= 599) return 'unavailable';
  return undefined;
}

// A failure's class in words, for a reader that gets only the text — a model that delegated the work. It
// says what happened and leaves the decision to that reader; unclassified is said too, since silence would
// read as "nothing to add" rather than "nobody said".
export function withFailureNote(text: string, failure: FailureClass | undefined): string {
  switch (failure) {
    case 'unavailable': return `${text} [temporary: the same request may work if tried again later]`;
    case 'denied':      return `${text} [refused: trying again will not change this]`;
    case 'invalid':     return `${text} [the request itself is wrong: trying it again unchanged will not help]`;
    case undefined:     return `${text} [not classified: nothing said whether trying again could help]`;
    default:            return text;
  }
}

/**
 * Thrown by Vault.resolve() when one or more ${NAME} placeholders cannot be resolved.
 * `missingKeys` carries the unresolved key names (e.g. `ANTHROPIC_API_KEY`) so callers
 * can prompt for and store them.
 */
export interface MissingSecretError extends Error {
  matbot: 'MissingSecret';
  readonly missingKeys: readonly string[];
}
export function missingSecretError(missingKeys: readonly string[]): MissingSecretError {
  const e = new Error(`Vault: secret(s) not found: ${missingKeys.join(', ')}`);
  e.name = 'MissingSecretError';
  return Object.assign(e, { matbot: 'MissingSecret' as const, missingKeys });
}
export function isMissingSecretError(e: unknown): e is MissingSecretError {
  return isKind(e, 'MissingSecret');
}

/**
 * Thrown by a vault write when the backend cannot store a secret under the requested name — the
 * name is the caller's, and most callers are an LLM inventing one, so it is regularly unstorable
 * (a `.env`-backed vault takes environment-variable names; `email:abc:password` is silently
 * dropped by systemd on the next boot). Refusing at the write is the only point that still knows
 * which name was asked for.
 *
 * `rule` states what IS storable, not what went wrong: it is written for whoever must pick another
 * name, and the caller that surfaces this — a prompt, a tool error — has no other source for it.
 * Which names qualify is the backend's own business (`VaultSpec.unstorableKey`), so `rule` comes
 * from there verbatim.
 */
export interface InvalidSecretNameError extends Error {
  matbot: 'InvalidSecretName';
  /** The rejected name. `key`, not `name` — `Error.name` is already the error's own type name. */
  readonly key:  string;
  readonly rule: string;
}
export function invalidSecretNameError(key: string, rule: string): InvalidSecretNameError {
  const e = new Error(`Vault: cannot store a secret named "${key}" — ${rule}`);
  e.name = 'InvalidSecretNameError';
  return Object.assign(e, { matbot: 'InvalidSecretName' as const, key, rule });
}
export function isInvalidSecretNameError(e: unknown): e is InvalidSecretNameError {
  return isKind(e, 'InvalidSecretName');
}

/**
 * Thrown by the loader when an explicit, single, user-initiated load (the `plugin`/`provider`
 * tools via `services.loadPlugin`) targets a plugin whose declared runtimes exclude this host.
 * Unlike a setup() failure — which may be transient (a missing secret) and is left in config to
 * fix — this is permanent for the host, so the `add` flow catches it specifically and rolls the
 * specifier back out of matbot.yaml rather than persisting a plugin that can never activate here.
 */
export interface IncompatibleRuntimeError extends Error {
  matbot: 'IncompatibleRuntime';
  readonly specifier:   string;
  readonly declared:    readonly string[];
  readonly hostRuntime: string;
}
export function incompatibleRuntimeError(specifier: string, declared: readonly string[], hostRuntime: string): IncompatibleRuntimeError {
  const e = new Error(`Cannot load plugin "${specifier}": runs on [${declared.join(', ')}], host runtime is "${hostRuntime}".`);
  e.name = 'IncompatibleRuntimeError';
  return Object.assign(e, { matbot: 'IncompatibleRuntime' as const, specifier, declared, hostRuntime });
}
export function isIncompatibleRuntimeError(e: unknown): e is IncompatibleRuntimeError {
  return isKind(e, 'IncompatibleRuntime');
}

/**
 * Thrown by the loader when an explicit, single, user-initiated load targets a module that imports
 * cleanly but is not plugin-shaped — no `plugin` export, a `plugin` without `apiVersion`, or a
 * non-function lifecycle member. Like {@link IncompatibleRuntimeError} this is *permanent* for the
 * specifier (the code is a library, not a plugin), so the `add` flow catches it specifically and
 * rolls the specifier back out of matbot.yaml — distinct from a transient setup() failure (a missing
 * secret), which is left in config to fix. `reason` is the precise shape defect for logs; callers
 * surfacing this to an LLM should prefer a terminal "not a plugin" message over echoing `reason`,
 * which is phrased as a code-fix instruction the model may try to act on.
 */
export interface NotAPluginError extends Error {
  matbot: 'NotAPlugin';
  readonly specifier: string;
  readonly reason:    string;
}
export function notAPluginError(specifier: string, reason: string): NotAPluginError {
  const e = new Error(reason);
  e.name = 'NotAPluginError';
  return Object.assign(e, { matbot: 'NotAPlugin' as const, specifier, reason });
}
export function isNotAPluginError(e: unknown): e is NotAPluginError {
  return isKind(e, 'NotAPlugin');
}

/**
 * Thrown by a `PromptFn` implementation when the user cancels — the "give up" path, not a graceful
 * decline. Callers awaiting `ctx.prompt()` need not branch on it: the surrounding try/catch turns
 * it into a tool error that closes the tool call, while the host separately abandons the turn.
 */
export interface PromptCancelledError extends Error {
  matbot: 'PromptCancelled';
}
export function promptCancelledError(message = 'User cancelled — cannot proceed.'): PromptCancelledError {
  const e = new Error(message);
  e.name = 'PromptCancelledError';
  return Object.assign(e, { matbot: 'PromptCancelled' as const });
}
export function isPromptCancelledError(e: unknown): e is PromptCancelledError {
  return isKind(e, 'PromptCancelled');
}

/**
 * Thrown by a `Store` write when the target item is not owned by the current principal — e.g. a session
 * shared read-only into another profile's partition (see `@matatbread/matbot-storage-profiles`). This is
 * a per-operation condition, **not** a process fault: the turn pump catches it (via {@link isReadOnlyError},
 * never `instanceof`) and surfaces it as a turn error rather than letting it escape the detached pump and
 * crash the host. `namespace`/`id` name the item; `owner` is the owning principal id (`''` for the shared
 * base/global partition).
 */
export interface ReadOnlyError extends Error {
  matbot: 'ReadOnly';
  readonly failure:   'denied';
  readonly namespace: string;
  readonly id:        string;
  readonly owner:     string;
}
export function readOnlyError(namespace: string, id: string, owner: string): ReadOnlyError {
  const e = new Error(`${namespace} "${id}" was shared by "${owner || 'global'}" and is read-only.`);
  e.name = 'ReadOnlyError';
  return Object.assign(e, { matbot: 'ReadOnly' as const, failure: 'denied' as const, namespace, id, owner });
}
export function isReadOnlyError(e: unknown): e is ReadOnlyError {
  return isKind(e, 'ReadOnly');
}

/**
 * Thrown by `SessionRunner.open()` when media attached to a submission cannot be accepted. Refusing at
 * the boundary is the whole point: the alternative is a provider 400 part-way through a turn the user
 * already believes was sent, with no way back. `reason` says which limit bit, and the message NAMES the
 * offending file and its size — a bare "too large" leaves a person guessing which of five attachments
 * to drop.
 *
 * A frontend catches this (via {@link isMediaRejectedError}, never `instanceof`) and tells the user;
 * nothing has been enqueued, so there is no turn to clean up.
 */
export interface MediaRejectedError extends Error {
  matbot: 'MediaRejected';
  readonly failure: 'invalid';
  /** `no-store` — the runner was given no file store, so there is nowhere to put the bytes.
   *  `too-large` — one file exceeds the per-file cap. `session-quota` — this session's stored media
   *  would exceed its total. `unreadable` — the bytes were malformed: not valid base64, or not the file
   *  type they claim (a renamed, truncated or placeholder file, caught by a magic-byte check).
   *  `unsupported-type` — a type no provider decodes (an iPhone HEIC, an SVG), which would 400 the
   *  request rather than degrade. `unknown-ref` — a submitted `file-ref` does not name media attached
   *  to this session; phrased as unknown rather than forbidden, exactly as `GET /media/:id` reports a
   *  file it will not serve, so a refusal never confirms that an id exists. */
  readonly reason: 'no-store' | 'too-large' | 'session-quota' | 'unreadable' | 'unsupported-type' | 'unknown-ref';
  /** The attachment's display name, when one file is to blame. */
  readonly file?:  string;
}
export function mediaRejectedError(reason: MediaRejectedError['reason'], message: string, file?: string): MediaRejectedError {
  const e = new Error(message);
  e.name = 'MediaRejectedError';
  return Object.assign(e, { matbot: 'MediaRejected' as const, failure: 'invalid' as const, reason, ...(file !== undefined ? { file } : {}) });
}
export function isMediaRejectedError(e: unknown): e is MediaRejectedError {
  return isKind(e, 'MediaRejected');
}

/**
 * Thrown at the query boundary (before any backend touches data) with a JSON pointer into the offending
 * node, so an LLM author can locate and fix the clause and retry.
 */
export interface StoreQueryError extends Error {
  matbot: 'StoreQuery';
  readonly pointer: string;
  readonly code:    StoreQueryErrorCode;
}
export function storeQueryError(message: string, pointer: string, code: StoreQueryErrorCode): StoreQueryError {
  const e = new Error(message);
  e.name = 'StoreQueryError';
  return Object.assign(e, { matbot: 'StoreQuery' as const, pointer, code });
}
export function isStoreQueryError(e: unknown): e is StoreQueryError {
  return isKind(e, 'StoreQuery');
}
