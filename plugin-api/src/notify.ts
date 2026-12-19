import type { Principal, Store } from './types.js';
import { createBroadcaster } from './broadcast.js';
import { tryCurrentPrincipal } from './principal-context.js';

/**
 * What every notification carries, whoever produced it and however it arrived.
 *
 * Two independent axes ride here, and conflating them is the mistake this shape exists to prevent:
 *
 *   - **attribution** — `instance`/`plugin`/`source`: who *produced* the fact. Drives per-producer
 *     filtering, and lets a bridge suppress its own echo.
 *   - **ownership** — `principal`: whose *data* the fact is about. This is the visibility axis, the
 *     input to `WatchVisibility.visible`. A notification with no principal is a global fact.
 *
 * A producer never sets `instance`: undefined means "this matbot". A bridge stamps it on ingress, so a
 * forwarded event stays attributable to the server that produced it and never loops back out.
 *
 * `kind` is deliberately absent here: it is not something an arm declares but something its
 * {@link Notifications} key *is*, grafted on by {@link Notification}. Declaring it on the arm as well
 * would be the same string written twice with nothing keeping the two honest.
 */
export interface NotificationBase {
  /** Producing plugin's name; `core` is reserved for the host and core itself. Defaulted from the
   *  emitting plugin's scope, so an ordinary producer never sets it. It stays overridable rather than
   *  enforced because relaying another producer's event is a legitimate act — that is exactly what a
   *  bridge does with a notification it received from another instance. */
  readonly plugin:     string;
  /** Producer-defined sub-channel within that plugin (`tools`, `save`, `job-output`, …). Opaque to core. */
  readonly source:     string;
  /** Originating matbot instance. Undefined ⇒ produced locally. Set only by a bridge, on ingress. */
  readonly instance?:  string;
  /** Whose data this is about — the visibility axis, NOT attribution. Undefined ⇒ a global fact. */
  readonly principal?: Principal;
}

/**
 * The thing addressed by `(namespace, id)` is no longer what you last read — re-read it.
 *
 * Deliberately named for that contract and not for a medium: this is published by `Store` writes
 * (via {@link notifyingStore}, which wraps every store a plugin opens), by the writers of files
 * (workspace, attachments; a `FileStore` announces nothing itself), and by a share/unshare that passes
 * through neither. **Use it whenever the change is an invalidation of an addressable item**, wherever the item
 * lives — including a plugin watching something matbot doesn't own. Define a `kind` of your own only
 * when you carry information a consumer *cannot* get by re-reading (progress, a measurement, an
 * external event); squeezing that in here as `detail` is the mistake this note exists to prevent.
 *
 * Carries identity, never the value: an event is queued per subscriber and is stale the moment a
 * concurrent writer lands, so a consumer that acts on a payload races the source it is mirroring.
 *
 * `namespace` is the ROUTING namespace (`files`, `skills`, `sessions`, a document namespace) — the axis
 * a profile isolates and `visible` routes on — not a content sub-namespace. `detail` is advisory only:
 * a cheap payload for an in-place UI update (a file's size) that a consumer may render but must never
 * treat as authoritative.
 */
export interface ItemChange extends NotificationBase {
  readonly namespace: string;
  readonly id:        string;
  /**
   * The **caller's** key for this item, where `id` is derived from it rather than equal to it.
   *
   * `id` is the medium's address, and a medium is entitled to shape it: settings namespaces are plugin
   * package names slugged to satisfy the filesystem store's `/^[\w-]+$/`, and another backend could
   * legitimately hash or truncate. A consumer routing on identity — "is this MY document?" — otherwise
   * has to reproduce a transformation it does not own, in a copy that keeps compiling after the rule
   * changes and simply stops matching. That failure is silent and indistinguishable from "nothing
   * changed", which is the opposite of what an invalidation is for.
   *
   * So the producer states the key it was addressed by, and a consumer compares names. Present only
   * where the two genuinely differ — `sessions` and `files` address items by the id they were given,
   * and an absent `key` means exactly that.
   */
  readonly key?:      string;
  readonly operation: 'saved' | 'deleted';
  readonly detail?:   unknown;
}

/**
 * A process-global registry gained or lost a member. No owner, no item identity.
 *
 * `registry` is `tools`, `plugins`, or `services` — the last published by the mount table at the
 * quiescent edge, where `name` is the `MatbotServices` key and a remount reads as `added` (the key
 * has a member; it is not the one it had). It is how "the medium under everything was replaced" reaches
 * a reader outside this process, which no {@link ItemChange} can say: that addresses one item, and a
 * `StorageBackend` swap invalidates every item in every namespace at once without writing any of them.
 */
export interface RegistryChange extends NotificationBase {
  readonly registry:  string;
  readonly name:      string;
  readonly operation: 'added' | 'removed';
}

/**
 * Messages were appended to a session outside any turn (see `SessionAppender`) — not by the session's
 * own pump, so nothing on that session's turn stream says so.
 *
 * The same write raises an {@link ItemChange} for the session; this exists beside it because it carries
 * the one thing a re-read cannot recover: WHICH messages arrived this way. A turn adds messages too, so a
 * consumer diffing the document would have to keep a copy of it to tell them apart. A frontend draws
 * these into the open conversation; a chat bridge forwards them to the chat the session belongs to.
 * Identity only, as ever — a consumer re-reads the session for the content.
 */
export interface SessionAppend extends NotificationBase {
  readonly sessionId:  string;
  readonly messageIds: readonly string[];
}

/**
 * A session went from idle to busy, or back (`SessionRunner.status(sessionId).busy` changed). Raised by the
 * runner at the edge itself, so every change is announced, whatever caused it: a submission, a turn
 * detached or queued by a tool, a robo-submit, a parallel reply placed. A consumer re-reads `status()`;
 * announcements arrive in order, so the last one read is the state now.
 */
export interface SessionBusy extends NotificationBase {
  readonly sessionId: string;
}

/**
 * The wire tags for the kinds defined here. A `kind` is a globally-scoped token — unlike a type
 * name, which an importer can rename out of a clash — so these exist to give one back: import the const
 * under whatever local name suits (`import { ItemChangeKind as Changed }`) and use it as a `case` label
 * or in a filter. `satisfies` ties each to a real key, so a typo fails the build here instead of
 * becoming a predicate that silently never matches.
 */
export const ItemChangeKind     = '@matatbread/matbot-plugin-api#ItemChange'     satisfies keyof Notifications;
export const RegistryChangeKind = '@matatbread/matbot-plugin-api#RegistryChange' satisfies keyof Notifications;
export const SessionAppendKind  = '@matatbread/matbot-plugin-api#SessionAppend'  satisfies keyof Notifications;
export const SessionBusyKind    = '@matatbread/matbot-plugin-api#SessionBusy'    satisfies keyof Notifications;

/**
 * The registry of notification shapes, keyed by `kind` — augment it exactly like `MatbotServices` /
 * `MarkerData` / `ToolContracts` to add your own:
 *
 *   export interface JobProgress extends NotificationBase { done: number; total: number }
 *
 *   declare module '@matatbread/matbot-plugin-api' {
 *     interface Notifications { '@fnarr/jobs#JobProgress': JobProgress }
 *   }
 *
 * **The key is `<package-name>#<InterfaceName>` — no translation, no invention.** As with the service
 * registry, the string is the erasure-time stand-in for a type identity; unlike a type name, it is
 * globally scoped and an importer cannot rename it out of a collision, so the package name (already
 * unique, npm guarantees it) qualifies it. The prefix names the package that *defines* the shape, never
 * the one emitting it — `plugin` is the emitter, and four different plugins emit `ItemChange`. The rule
 * is enforced by {@link Qualified} at the `notify` call; export the key as a const beside the interface
 * (see {@link ItemChangeKind}) so consumers get a renameable handle back.
 *
 * **The set is open at runtime.** A kind can arrive from a plugin that isn't in this build, or bridged
 * from another server — so a `switch (n.kind)` over notifications must always have a `default`, and
 * exhaustiveness checking is unsound here (unlike a closed discriminated union). A bridge that wants a
 * foreign kind typed augments this itself; otherwise it validates at its own boundary, like any other
 * system edge.
 *
 * One of matbot's six open-registry augmentation points — same technique at each; see
 * docs/DEVELOPING.md *Open-registry augmentation* for the shared shape and the rules that follow from it.
 */
export interface Notifications {
  '@matatbread/matbot-plugin-api#ItemChange':    ItemChange;
  '@matatbread/matbot-plugin-api#RegistryChange': RegistryChange;
  '@matatbread/matbot-plugin-api#SessionAppend':  SessionAppend;
  '@matatbread/matbot-plugin-api#SessionBusy':    SessionBusy;
}

/** A notification as a consumer sees it: the arm, plus the `kind` its registry key supplies. Grafting
 *  `kind` on here rather than declaring it per-arm is what makes "the tag equals the key" unrepresentable
 *  rather than a convention to police. */
export type Notification = {
  [K in keyof Notifications]: Notifications[K] & { readonly kind: K };
}[keyof Notifications];

/** One arm as a standalone type, for the rare annotation that wants a single kind rather than the union. */
export type Notified<K extends keyof Notifications> = Notifications[K] & { readonly kind: K };

/** Fails an arm whose key isn't `<package>#<Name>`. Intersected into {@link NotifyInput}, so a malformed
 *  key surfaces at the `notify` call — in the compilation that declared the augmentation, since the
 *  mapped type is resolved at the use site. Nothing at runtime; see `createNotifier` for the producers
 *  TypeScript can't see. */
type Qualified<K> = K extends `${string}#${string}` ? unknown
  : { 'ERROR — notification kind must be `<package-name>#<InterfaceName>`': K };

/** What a producer passes to {@link Notifier.notify}: any registered arm, plus its key as `kind`, minus
 *  the `plugin` the runtime stamps. Mapped over the registry (not `Omit<Notification, …>`) so it
 *  distributes across arms and picks up augmentations. `plugin` stays settable for the one caller that
 *  legitimately relays another's event — a bridge replaying a remote notification. */
export type NotifyInput = {
  [K in keyof Notifications]: Qualified<K> & Omit<Notifications[K], 'plugin'> & { readonly kind: K; plugin?: string };
}[keyof Notifications];

/** Per-subscriber predicate. Applied at emit time, so a subscriber never queues what it didn't ask for. */
export type NotificationFilter = (notification: Notification) => boolean;

/**
 * The notification bus: one fan-out for every "something changed" fact a frontend, cache, or bridge
 * needs, replacing the per-kind bespoke streams each producer used to hand out.
 *
 * A swappable {@link MatbotServices} member, not fixed runtime plumbing. The host boots an in-process
 * broadcaster; `register('Notifier', …)` swaps in a distributed one (Redis, NATS, a matbot-to-matbot
 * bridge) behind the usual capture-safe proxy, and unloading that plugin reverts to the host's default.
 * Matbot owns the envelope and the registration surface; it does not own delivery.
 *
 * **What matbot guarantees, and an alternative implementation must preserve:**
 *   - `notify` never throws and never blocks — enqueue and return; a slow subscriber blocks nobody.
 *   - Ordered per producer to each subscriber. No ordering across producers.
 *   - Local delivery is at-most-once, in-memory. **No persistence, no replay, no delivery guarantee.**
 *     A sink attaching mid-flight has missed whatever preceded it — so a sink re-queries on attach and
 *     treats notifications purely as invalidation. Never put current state in the bus.
 *   - Filters are applied before queueing.
 *   - An implementation that forwards off-box MUST stamp `instance` on ingress and MUST NOT forward a
 *     notification that already carries a foreign `instance` — that is the loop break.
 */
export interface Notifier {
  /** Publish. `plugin` is stamped from the calling plugin's scope unless explicitly relayed. */
  notify(notification: NotifyInput): void;
  subscribe(signal?: AbortSignal, filter?: NotificationFilter): AsyncIterable<Notification>;
  /** Detached observation loop: awaits each handler before pulling the next, isolates a throwing
   *  handler, ends when `signal` aborts. The fire-and-forget form of the for-await every sink writes. */
  consume(handler: (notification: Notification) => void | Promise<void>, signal?: AbortSignal, filter?: NotificationFilter): void;
}

/**
 * The host's boot default: in-process fan-out over the shared broadcaster, one queue per subscriber.
 * `defaultPlugin` is stamped on anything published without one — the host passes `core`, and the
 * per-plugin scope built in setupPlugin passes the plugin's own name.
 */
export function createNotifier(defaultPlugin: string): Notifier {
  const events = createBroadcaster<Notification>();
  const warned = new Set<string>();
  return {
    notify(notification) {
      const plugin = notification.plugin ?? defaultPlugin;
      // The type-level rule is erased by the time this runs, and TypeScript never saw the producers that
      // matter most here: a plain-JS plugin, or a bridge injecting another instance's traffic. Warn, don't
      // throw — `notify` is contractually non-throwing, and a badly-named kind is a hygiene fault, not a
      // delivery failure. Only the shape is checkable; that the prefix names the *definer* is not, since
      // the emitter legitimately differs from it. Once per emitter and kind: the fault is in the source,
      // so repeating it on every publish only buries the log.
      const warning = `${plugin} published unqualified notification kind "${notification.kind}"`;
      if (!notification.kind.includes('#') && !warned.has(warning)) {
        warned.add(warning);
        console.warn(`[matbot] ${warning} — expected <package-name>#<InterfaceName>`);
      }
      events.emit({ ...notification, plugin } as Notification);
    },
    async *subscribe(signal?: AbortSignal, filter?: NotificationFilter) {
      for await (const event of events.subscribe(signal, filter ? e => filter(e.value) : undefined)) yield event.value;
    },
    consume(handler, signal?, filter?) {
      events.consume(e => handler(e.value), signal, filter ? e => filter(e.value) : undefined);
    },
  };
}

/** Re-scope a notifier so everything published through it is attributed to `plugin`. */
export function scopedNotifier(notifier: Notifier, plugin: string): Notifier {
  return {
    notify(notification) { notifier.notify({ ...notification, plugin: notification.plugin ?? plugin } as NotifyInput); },
    subscribe: (signal, filter) => notifier.subscribe(signal, filter),
    consume:   (handler, signal, filter) => notifier.consume(handler, signal, filter),
  };
}

/**
 * Wrap a store so every successful write announces itself. Core wraps every store a plugin opens with
 * `createStore`, so a plugin never calls this: it is for the host's own stores (`sessions`, settings).
 * One wrapper per store, not an explicit `notify` per writer, because a writer that forgets leaves a
 * panel or watcher that never sees its change — `sessions` alone is written by the turn pump, the
 * `session_action` tool, `session_edit`, and the frontend.
 *
 * It sits ABOVE the backend, so it is storage-independent (no backend implements anything) and profile-
 * independent (the principal is read ambiently at write time, which is also what makes it the correct
 * partition for visibility filtering). It observes writes made THROUGH it — a second process, or a
 * writer that bypassed this store, is not seen; that is what a backend's own watch, where one exists,
 * is for.
 *
 * `keyOf` supplies {@link ItemChange.key} for a namespace whose document ids are DERIVED from the
 * caller's key (settings: a plugin name slugged to a legal id) — a function of the id rather than a
 * constant, because this wraps a whole store and a per-document answer is the only honest shape.
 * Omit it where the id IS the key, which is every other namespace today.
 */
export function notifyingStore<T extends { id: string; version: string }>(
  store: Store<T>, notifier: Notifier, namespace: string, source: string,
  keyOf?: (id: string) => string | undefined,
): Store<T> {
  const announce = (operation: 'saved' | 'deleted', id: string): void => {
    const principal = tryCurrentPrincipal();
    const key       = keyOf?.(id);
    notifier.notify({
      kind: ItemChangeKind, source, operation, namespace, id,
      ...(key !== undefined ? { key } : {}),
      ...(principal !== undefined ? { principal } : {}),
    });
  };
  return {
    get:   id => store.get(id),
    query: q  => store.query(q),
    async set(id, value)          { await store.set(id, value); announce('saved', id); },
    async cas(id, expected, next) {
      const res = await store.cas(id, expected, next);
      if (res.ok) announce('saved', id);
      return res;
    },
    async delete(id, expectedVersion) {
      const deleted = await store.delete(id, expectedVersion);
      if (deleted) announce('deleted', id);
      return deleted;
    },
  };
}
