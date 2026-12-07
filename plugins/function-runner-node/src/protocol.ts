import type { MessagePort } from 'node:worker_threads';
import type { PermissionRequest } from '@matatbread/matbot-plugin-api';

/** A module wrapper as the worker loads it: a module URL and the export to call. */
export interface WrapperRef { readonly module: string; readonly export: string }

/** What the worker is started with. */
export interface WorkerData {
  /** `[0]` the heartbeat, bumped by the worker's event loop; `[1]` the flag a blocking request waits on. */
  readonly sab:  SharedArrayBuffer;
  /** The port blocking requests go over (`sync-channel.js`). */
  readonly port: MessagePort;
}

/** An `import(…)` the gate allowed, as the worker is told to perform it. */
export interface GrantReply {
  readonly target:    string;
  readonly canonical: string;
  readonly wrappers:  readonly WrapperRef[];
  /** The importing invocation, lent once: the same id for each import it makes. */
  readonly caller:    { id: number; fn: string; who: string; gate: unknown };
}

/** Main thread → worker. */
export type ToWorker =
  | { t: 'run'; inv: number; js: string; args: unknown[]; admit?: unknown }
  | { t: 'reply'; req: number; ok: true; value: unknown }
  | { t: 'reply'; req: number; ok: false; error: unknown }
  | { t: 'abort'; sig: number; reason: unknown };

/** Worker → main thread. */
export type FromWorker =
  | { t: 'ready' }
  | { t: 'done'; inv: number; ok: true; value: unknown }
  | { t: 'done'; inv: number; ok: false; error: unknown }
  | { t: 'call'; inv: number; req: number; fn: number; args: unknown[] }
  | { t: 'tool'; inv: number; req: number; target: number; name: string; params: unknown }
  | { t: 'boxed'; inv: number; req: number; box: number; opts: unknown; name: string; params: unknown }
  | { t: 'import'; inv: number; req: number; spec: string; options: unknown }
  | { t: 'snapshot'; inv: number; req: number; caller: number }
  | { t: 'abort'; sig: number; reason: unknown };

/** Worker → main thread, blocking: the worker waits for the answer (`sync-channel.js`). */
export type SyncRequest =
  | { t: 'source'; url: string }
  | { t: 'snap'; inv: number; snap: number; req: PermissionRequest };

export type SyncReply = { value: unknown } | { error: string };
