import type {
  CompletionRequest, CoreMatbotImpls, DerivedKeys, ImplementationOf, MatbotMachine, MatbotServices, Mounted, SingleTurnRequest,
} from './plugin.js';
import { RegistryChangeKind } from './notify.js';
import { createMessage } from './session.js';

/*
 * Host-side machine assembly — the wiring an *embedder* does once at boot, not API a plugin author
 * writes against. It lives behind `@matatbread/matbot-plugin-api/host` so the package root can answer
 * exactly one question: what does a plugin need in order to be a plugin? Publishing these at the root
 * made boot mechanics look like stable author-facing surface, and no plugin in this repo imports one.
 *
 * Split out of plugin.ts as a *file* boundary rather than an export list, so the distinction cannot
 * quietly erode the next time something is added. The plugin-facing halves of the same subsystems stay
 * where they are: `Mounted`/`MountConsumeOptions` (the contract of `services.mounted`) in plugin.ts,
 * `runAs`/`currentPrincipal` in principal-context.ts.
 */

/**
 * Wrap a services object so every registered service is reachable as a member (`services.InterfaceName`),
 * not only via `services.get('InterfaceName')` — one access surface for base members and plugin-registered
 * services alike. A member read of a key the object doesn't carry falls back to its own `get()` (the
 * registry), so the augmentation that declares `InterfaceName?: InterfaceName` is also the access path;
 * the optional `?` is the single call-site signal of "may be absent, null-check it". Assignment throws,
 * directing callers to `register()` (the swap-aware write path). Applied to both the host services object
 * and the per-plugin scoped object, so plugins see the same surface the host does.
 *
 * Only `get` and `set` are trapped. `has` used to fall through to the registry too, which made the plain
 * language construct `'Foo' in services` perform a registry lookup — no side effect, but a surprise, and
 * inconsistent with `ownKeys`, which never listed registered services. `in` is therefore structural, and
 * the presence check remains the documented one: `services.Foo !== undefined`, or `?.`.
 */
export function unifyServices(services: MatbotMachine): MatbotMachine {
  return new Proxy(services, {
    get(target, key, receiver) {
      if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
      return typeof key === 'string' ? target.get(key as keyof MatbotServices) : undefined;
    },
    set(_target, key) {
      throw new Error(
        `Cannot assign services.${String(key)} directly — use services.register('${String(key)}', impl) to register or replace a service.`,
      );
    },
  });
}

/** {@link DerivedKeys} at run time: typed by it, so a key added there must be added here. */
export const DERIVED_KEYS: DerivedKeys = { FileStore: 'StorageBackend' };

export const isDerivedKey = (key: string): key is keyof DerivedKeys => Object.hasOwn(DERIVED_KEYS, key);

/** `key` with every key derived from it, which a change of `key` changes too. */
function withDerived(key: string): string[] {
  return [key, ...Object.entries(DERIVED_KEYS).filter(([, from]) => from === key).map(([derived]) => derived)];
}

// ── Capture-safe swap proxies ───────────────────────────────────────────────────

export type SwapFn<T extends object> = (next: T) => void;

/**
 * A capture-safe forwarding proxy: every trap routes to whatever `getCurrent()` returns *now*, so a
 * reference captured before a register()-driven swap keeps resolving to the live impl. getPrototypeOf
 * is forwarded so `instanceof` sees the real impl (the StorageBackend identity checks depend on it);
 * ownKeys + getOwnPropertyDescriptor keep object spread faithful. A nullish current (an optional service
 * with nothing registered yet) reads as empty.
 *
 * **Method identity is not stable**, and callers do need to know: a `get` binds to the impl current at
 * that moment, so each read produces a NEW function and `store.get !== store.get`. That is what makes a
 * captured method follow a swap instead of calling into the displaced impl — the point of the whole
 * proxy — but it means anything keyed on a method's identity silently never matches: a `Set` of
 * callbacks it is asked to remove one from, a memo keyed by function, an `===` comparison against a
 * previously-read method. Capture the SERVICE and call through it; do not capture its methods.
 */
export function forwardingProxy<T extends object>(getCurrent: () => T | undefined): T {
  return proxyOver<T>(getCurrent, () => undefined);
}

/** For each entry of {@link CoreMatbotImpls}, the members core supplies, made over the implementation in force. */
export type CoreSupplies = {
  readonly [K in keyof CoreMatbotImpls]: (current: ImplementationOf<K>) => CoreMatbotImpls[K];
};

/**
 * A {@link forwardingProxy} over an implementation that may leave out what core supplies: a member the
 * implementation in force has is its own, and one it lacks is answered by `supply` over that implementation.
 * Asked per read, as the implementation is, so a swap to a store that has the member makes its own the answer.
 */
export function supplyingProxy<K extends keyof CoreMatbotImpls>(
  getCurrent: () => ImplementationOf<K>,
  supply:     CoreSupplies[K],
): NonNullable<MatbotServices[K]> {
  return proxyOver<NonNullable<MatbotServices[K]>>(getCurrent, () => supply(getCurrent()));
}

function proxyOver<T extends object>(getCurrent: () => object | undefined, getSupplied: () => object | undefined): T {
  // The supplied members are made only for a member the implementation lacks: most reads are of its own.
  const holder = (cur: object, prop: PropertyKey): object | undefined => Reflect.has(cur, prop) ? cur : getSupplied();
  return new Proxy({} as T, {
    get(_t, prop) {
      const cur = getCurrent();
      if (cur === undefined) return undefined;
      const from = holder(cur, prop);
      if (from === undefined) return undefined;
      const val = Reflect.get(from, prop, from);
      return typeof val === 'function' ? (val as (...a: unknown[]) => unknown).bind(from) : val;
    },
    has(_t, prop) {
      const cur = getCurrent();
      if (cur === undefined) return false;
      const from = holder(cur, prop);
      return from !== undefined && Reflect.has(from, prop);
    },
    getPrototypeOf() { const cur = getCurrent(); return cur === undefined ? null : Reflect.getPrototypeOf(cur); },
    ownKeys() {
      const cur = getCurrent();
      if (cur === undefined) return [];
      const own = Reflect.ownKeys(cur);
      const supplied = getSupplied();
      return supplied === undefined ? own : [...own, ...Reflect.ownKeys(supplied).filter(k => !Reflect.has(cur, k))];
    },
    getOwnPropertyDescriptor(_t, prop) {
      const cur = getCurrent();
      if (cur === undefined) return undefined;
      const from = holder(cur, prop);
      if (from === undefined) return undefined;
      const d = Reflect.getOwnPropertyDescriptor(from, prop);
      if (d !== undefined) d.configurable = true; // Proxy invariant: props absent from the {} target must be configurable.
      return d;
    },
  });
}

/**
 * Returns [proxy, swap]: the Store/FileStore handle plugins capture, plus the fn register() calls to
 * repoint it at a new backend's store. Built on forwardingProxy so capture-safety is uniform.
 */
export function makeSwappable<T extends object>(initial: T): [T, SwapFn<T>] {
  let current = initial;
  return [forwardingProxy<T>(() => current), (next: T) => { current = next; }];
}

// ── Mount table (host half) ──────────────────────────────────

/** The host-side mount table: {@link Mounted} for plugins, plus the producer half the host drives from
 *  its register/unregister and quiescent-edge flush. */
export interface MountTable {
  readonly mounted: Mounted;
  /** Record that a key's presence may have changed since the last edge (called by register/unregister). */
  markDirty(key: keyof MatbotServices): void;
  /** At a quiescent edge, compute each dirty key's net presence transition and multicast it. */
  flush(): void;
}

interface MountInterest {
  readonly handler:   (machine: MatbotMachine) => void | Promise<void>;
  readonly onUnmount: ((machine: MatbotMachine) => void | Promise<void>) | undefined;
  readonly signal:    AbortSignal | undefined;
}

function reportMountHandlerError(e: unknown): void {
  console.error('[matbot] mounted handler threw:', e instanceof Error ? e.message : e);
}

/**
 * Build a {@link MountTable} over a lazily-read machine. Notifications batch to the quiescent edge
 * ({@link flush}), where each dirty key's net presence (absent→present = mount, present→present =
 * remount, present→absent = committed unload) is multicast to that key's subscribers. The clock holds
 * the last-committed presence per key, so a reload collapses to one remount and a committed unload is
 * well-defined. Presence is read by member access on the unified machine, which resolves both the core
 * getters (StorageBackend/Vault/KnowledgeIndex) and the registry-backed augmented keys.
 *
 * Each transition is ALSO published onto the bus as a `RegistryChange` on the `services` registry — the
 * mount table reaches in-process subscribers only, and a service being replaced is exactly the kind of
 * fact a reader outside this process has no other way to learn. It matters most for `StorageBackend`:
 * `notifyingStore` announces writes made THROUGH it, so replacing the medium wholesale — every document
 * in every namespace now coming from somewhere else — passes it silently, and a browser listing sessions,
 * skills and files went on showing the displaced backend's contents until something unrelated happened
 * to make it re-query.
 *
 * Published AFTER that key's handlers settle, and independently of whether any exist. The handlers are
 * how the in-process caches a remote reader queries THROUGH (a SkillManager's documents, function-tools'
 * compiled set) get rebuilt, so announcing first would invite exactly the stale read this exists to fix.
 * A subscriber-less key still announces: the interests map holds this process's plugins, and says nothing
 * about who is listening on the bus.
 */
export function createMountTable(
  getMachine: () => MatbotMachine,
  /** Bring about a quiescent edge, which calls {@link MountTable.flush}. Given, `mounted.invalidate` marks
   *  a key and calls it; absent, the table has no way to deliver an invalidation, so it offers none. */
  scheduleFlush?: () => void,
): MountTable {
  const interests = new Map<string, Set<MountInterest>>();
  const committed = new Map<string, boolean>();   // last-committed presence per key (the clock)
  const dirty     = new Set<string>();

  const present = (key: string): boolean => (getMachine() as unknown as Record<string, unknown>)[key] !== undefined;

  // Returns when the handler has settled, so flush can hold the bus announcement until the in-process
  // caches are rebuilt. Still isolates a throw: an announcement must not be lost to a bad subscriber.
  const run = (fn: (machine: MatbotMachine) => void | Promise<void>, machine: MatbotMachine): Promise<void> => {
    try {
      const r = fn(machine);
      return r instanceof Promise ? r.catch(reportMountHandlerError) : Promise.resolve();
    } catch (e) { reportMountHandlerError(e); return Promise.resolve(); }
  };

  const mounted: Mounted = {
    observe(options, handler) {
      const { key, replay, signal, onUnmount } = options;
      if (signal?.aborted === true) return;
      const interest: MountInterest = {
        handler:   handler as MountInterest['handler'],
        onUnmount: onUnmount as MountInterest['onUnmount'],
        signal,
      };
      let set = interests.get(key);
      if (set === undefined) { set = new Set(); interests.set(key, set); }
      const subs = set;
      subs.add(interest);
      signal?.addEventListener('abort', () => { subs.delete(interest); }, { once: true });
      // Replay on the next microtask (async-iterator parity — never inline in the consume() frame).
      // Reads the live machine, not `committed`: replay is "current state", separate from the clock.
      if (replay === true) queueMicrotask(() => {
        if (signal?.aborted === true) return;
        if (present(key as string)) run(interest.handler, getMachine());
      });
    },
    // Marked as a register marks it; the flush reads present→present, which is a remount.
    ...(scheduleFlush !== undefined ? {
      invalidate(key: keyof MatbotServices) { for (const k of withDerived(key as string)) dirty.add(k); scheduleFlush(); },
    } : {}),
  };

  return {
    mounted,
    markDirty(key) { for (const k of withDerived(key as string)) dirty.add(k); },
    flush() {
      if (dirty.size === 0) return;
      const keys = [...dirty];
      dirty.clear();
      const machine = getMachine();
      for (const key of keys) {
        const before = committed.get(key) ?? false;
        const after  = present(key);
        committed.set(key, after);
        if (!after && !before) continue;                    // marked dirty, but never present: nothing happened
        const subs    = interests.get(key) ?? [];
        const settled: Promise<void>[] = [];
        if (after) {
          for (const i of subs) settled.push(run(i.handler, machine));                                  // mount / remount
        } else {
          for (const i of subs) if (i.onUnmount !== undefined) settled.push(run(i.onUnmount, machine));  // committed unload
        }
        // Detached: the edge does not wait on fan-out, only on the flushers that asked to suspend it.
        void Promise.allSettled(settled).then(() => machine.Notifier.notify({
          kind: RegistryChangeKind, source: 'services', registry: 'services',
          name: key, operation: after ? 'added' : 'removed',
        }));
      }
    },
  };
}

/**
 * Build the one-message CompletionRequest for a {@link MatbotRuntime.singleTurn} call, hiding the
 * otherwise-mandatory Message fields an out-of-band one-shot has no use for. The host invokes its own
 * complete() with the result.
 */
export function singleTurnRequest(req: SingleTurnRequest): CompletionRequest {
  return {
    provider: req.provider,
    messages: [createMessage({
      role:    'user',
      traceId: '',
      content: typeof req.prompt === 'string' ? [{ type: 'text', text: req.prompt }] : req.prompt,
    })],
    ...(req.system     !== undefined ? { system: req.system } : {}),
    ...(req.parameters !== undefined ? { parameters: req.parameters } : {}),
    ...(req.signal     !== undefined ? { signal: req.signal } : {}),
  };
}
