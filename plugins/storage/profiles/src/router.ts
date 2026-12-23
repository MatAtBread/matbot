import { AsyncLocalStorage } from 'node:async_hooks';
import type { Store, Notifier, VisibilityQuery } from '@matatbread/matbot-plugin-api';
import { ItemChangeKind } from '@matatbread/matbot-plugin-api';
import { tryCurrentPrincipal } from '@matatbread/matbot-core';
import type { Profile } from './directory.js';

// The namespace holding the profile registry itself. Lives at the base layout (never routed), so the
// directory of profiles is identical from every principal, including the default.
export const PROFILE_REGISTRY_NS = 'profile-registry';

// Namespaces that are always served from the base partition, whatever the current principal:
//   - `settings` is a single shared bucket keyed by plugin name *above* the store, so it can't be
//     split per profile without moving every plugin's settings;
//   - the profile registry must be global or profiles would be invisible from other principals.
export const ALWAYS_BASE: ReadonlySet<string> = new Set<string>(['settings', PROFILE_REGISTRY_NS]);

// The base partition, denoted by the empty partition id throughout.
export const BASE = '';

// Namespaces a freshly-created profile isolates by default when the caller doesn't specify. Sessions only.
export const DEFAULT_ISOLATED: readonly string[] = ['sessions'];

// The single isolation key for the file store: files are one axis, not per-file-namespace. A profile whose
// isolated set includes it keeps its whole file area partitioned. No document store uses this namespace,
// so it never collides with a routed createStore.
export const FILES_NS = 'files';

/**
 * Everything about profiles that is not the medium: the registry, routing an operation to a partition,
 * the set of items shared into each partition (which `visible` must answer synchronously, per connection
 * and per event), and the share/copy preconditions. A profiles backend composes one of these and supplies
 * only what its medium decides — where a partition's documents and files are, and how an item is shared
 * into another. The filesystem backend (this package) and the SQLite one
 * (`@matatbread/matbot-storage-sqlite-profiles`) are those two halves.
 *
 * Routing reads only the in-memory profile map (loaded at {@link load}, updated on create/delete), never a
 * store — so there is no re-entrancy through the routing layer while resolving a route.
 */
export class ProfileRouter {
  private readonly registry:   Store<Profile>;
  private readonly profiles                    = new Map<string, Profile>();
  // Every namespace seen through createStore this session, plus each profile's isolated set seeded at load
  // and the `files` axis. The candidate ISOLATABLE axes, not an inventory of what exists — see
  // ProfileDirectory.availableNamespaces, which explains why an inventory is the wrong source. A lower bound
  // (a lazily-created namespace appears only once touched), so it is not a validation oracle:
  // cleanIsolated() accepts an unobserved namespace rather than rejecting it. ALWAYS_BASE members are
  // filtered out at read time.
  private readonly observed                    = new Set<string>();
  // Per (partition, namespace) set of item ids shared IN from another partition. visible()'s OR-clause
  // reads it so an owner's edit to a shared-in item reaches the sharee's firehose connection without a read
  // of the medium per event. The backend seeds it at open and maintains it on every share/unshare.
  private readonly sharedIn                    = new Map<string, Set<string>>();
  // The file area pinned by enterFilePartition(), overriding the ambient route for `files` only. Async
  // context rather than a field: reads served under a pin interleave with ordinary turns.
  private readonly pinnedFiles                 = new AsyncLocalStorage<string>();
  // Set by the plugin's setup() — a backend opens during the boot pre-scan, before any machine exists, so
  // the bus arrives later. Absent (pre-setup, or a host with no notifier) ⇒ share/copy stay silent.
  private notifier: Notifier | undefined;

  private constructor(registry: Store<Profile>) {
    this.registry = registry;
  }

  /** The router over the profiles `registry` holds. The registry is a base-layout store of the medium. */
  static async load(registry: Store<Profile>): Promise<ProfileRouter> {
    const router = new ProfileRouter(registry);
    const { items } = await registry.query({});
    for (const p of items) {
      router.profiles.set(p.id, p);
      for (const ns of p.isolated) router.observed.add(ns);
    }
    for (const ns of DEFAULT_ISOLATED) router.observed.add(ns);
    router.observed.add(FILES_NS);                           // offer files as a toggle even before any file op
    return router;
  }

  // ── Registry ─────────────────────────────────────────────────────────────────────

  listProfiles(): Profile[] {
    return [...this.profiles.values()];
  }

  profile(id: string): Profile | undefined {
    return this.profiles.get(id);
  }

  async createProfile(name: string, isolated?: string[]): Promise<Profile> {
    const id = name.trim();
    if (!/^[\w-]+$/.test(id)) {
      throw new Error(`Invalid profile name "${name}": use only letters, digits, underscore or hyphen.`);
    }
    if (this.profiles.has(id)) throw new Error(`Profile "${id}" already exists.`);
    const now: string = new Date().toISOString();
    const profile: Profile = {
      id, version: crypto.randomUUID(), name: id,
      isolated: this.cleanIsolated(isolated ?? [...DEFAULT_ISOLATED]),
      createdAt: now, updatedAt: now,
    };
    await this.registry.set(id, profile);
    this.profiles.set(id, profile);
    return profile;
  }

  // Replace a profile's isolated set wholesale. Non-destructive on re-route: data already written under
  // the old routing stays where it is (a dropped namespace's partition is orphaned, not migrated), matching
  // deleteProfile's leave-in-place semantics.
  async setIsolated(id: string, isolated: string[]): Promise<Profile> {
    const cur = this.profiles.get(id);
    if (cur === undefined) throw new Error(`Profile not found: "${id}"`);
    const next: Profile = {
      ...cur, isolated: this.cleanIsolated(isolated), version: crypto.randomUUID(), updatedAt: new Date().toISOString(),
    };
    await this.registry.cas(id, cur.version, next);
    this.profiles.set(id, next);
    return next;
  }

  // Removes the registry entry; the partition's data is left in place (non-destructive — recreating the
  // same name reattaches its data). Returns false if absent.
  async deleteProfile(id: string): Promise<boolean> {
    if (!this.profiles.has(id)) return false;
    await this.registry.delete(id);
    this.profiles.delete(id);
    return true;
  }

  /** Note that something opened `namespace`, so it is offered as an isolatable axis. */
  observe(namespace: string): void {
    this.observed.add(namespace);
  }

  // The namespaces a profile may isolate: everything observed so far minus those pinned to base. A lower
  // bound — a namespace only shows once its plugin has touched storage this session.
  availableNamespaces(): string[] {
    return [...this.observed].filter(ns => !ALWAYS_BASE.has(ns)).sort();
  }

  // Dedupe and reject namespaces that can never be isolated (they're forced to base), so accepting them
  // silently wouldn't mislead. Namespaces not yet observed are allowed — the observed set is a lower bound.
  private cleanIsolated(namespaces: string[]): string[] {
    const out = new Set<string>();
    for (const ns of namespaces) {
      if (ALWAYS_BASE.has(ns)) throw new Error(`Namespace "${ns}" is always shared and cannot be isolated.`);
      out.add(ns);
    }
    return [...out];
  }

  // ── Routing ──────────────────────────────────────────────────────────────────────

  /** The partition id (BASE = base) that serves (currentPrincipal, namespace). */
  route(namespace: string): string {
    if (namespace === FILES_NS) {
      const pinned = this.pinnedFiles.getStore();
      if (pinned !== undefined) return pinned;
    }
    return this.routeFor(tryCurrentPrincipal()?.id, namespace);
  }

  /** As {@link route}, for an explicit principal id — resolves a share *target*'s partition without
   *  entering its principal scope. */
  routeFor(principalId: string | undefined, namespace: string): string {
    if (ALWAYS_BASE.has(namespace)) return BASE;
    if (principalId === undefined) return BASE;
    const profile = this.profiles.get(principalId);
    if (profile === undefined) return BASE;                 // default/boot/unknown identity → base layout
    const alias = profile.sharedFrom?.[namespace];
    if (alias !== undefined) return alias !== BASE && this.profiles.has(alias) ? alias : BASE;
    return profile.isolated.includes(namespace) ? profile.id : BASE;
  }

  /** Every partition other than base that `principalId` may read some namespace from: its own, and any it
   *  aliases into. The candidates a backend's `namespaces()` gathers from before routing each one. */
  reachablePartitions(principalId: string | undefined): string[] {
    const profile = principalId !== undefined ? this.profiles.get(principalId) : undefined;
    if (profile === undefined) return [];
    return [...new Set([profile.id, ...Object.values(profile.sharedFrom ?? {})])].filter(p => p !== BASE);
  }

  // The area the current principal's files resolve to, as an address something outside a principal scope
  // can replay (a URL). Base reads back as `undefined`: a bare path already reaches it, and stamping the
  // base with a token would make an ordinary file look partitioned.
  filePartition(): string | undefined {
    const part = this.route(FILES_NS);
    return part === BASE ? undefined : part;
  }

  // The inverse, pinned rather than re-routed: entering the token's principal would run the token back
  // through routeFor, and one alias hop later (`sharedFrom`) that can land in a DIFFERENT area than the
  // one the token named. An address must resolve to what it addressed, so the pin short-circuits routing
  // — for `files` alone, leaving every document store in the scope routed as usual.
  enterFilePartition<T>(token: string, fn: () => Promise<T>): Promise<T> {
    return this.pinnedFiles.run(token, fn);
  }

  // ── Shared-in index ──────────────────────────────────────────────────────────────

  private sharedInKey(partId: string, namespace: string): string {
    return `${partId}::${namespace}`;
  }

  noteSharedIn(partId: string, namespace: string, id: string): void {
    const key = this.sharedInKey(partId, namespace);
    let set = this.sharedIn.get(key);
    if (set === undefined) { set = new Set(); this.sharedIn.set(key, set); }
    set.add(id);
  }

  dropSharedIn(partId: string, namespace: string, id: string): void {
    this.sharedIn.get(this.sharedInKey(partId, namespace))?.delete(id);
  }

  isSharedIn(partId: string, namespace: string, id: string): boolean {
    return this.sharedIn.get(this.sharedInKey(partId, namespace))?.has(id) ?? false;
  }

  sharedInIds(partId: string, namespace: string): string[] {
    return [...(this.sharedIn.get(this.sharedInKey(partId, namespace)) ?? [])];
  }

  /** Every shared-in item of every partition: the receiving side of each share there is. */
  sharedInEntries(): { partId: string; namespace: string; id: string }[] {
    return [...this.sharedIn].flatMap(([key, ids]) => {
      const at = key.indexOf('::');     // a partition id is a filesystem-safe token, so the first `::` ends it
      const partId = key.slice(0, at), namespace = key.slice(at + 2);
      return [...ids].map(id => ({ partId, namespace, id }));
    });
  }

  // Would `viewer` see the change to (`namespace`, `id`) from `origin`? Two ways yes:
  //   1. They route that namespace to the same partition as `origin`: route(viewer,ns) === route(origin,ns).
  //      Routing BOTH sides (not comparing origin.id to a partition) makes it correct whether `origin` is a
  //      partition principal or the acting principal, and yields "global events for namespaces the viewer
  //      hasn't isolated, own-partition for those it has".
  //   2. The item is shared INTO the viewer's partition — the owner edits a shared-in item, so origin=owner
  //      routes elsewhere, yet the viewer reads it live and must see the update.
  //
  // Partition routing is the ONLY policy here, and it is meaningful only for an item-addressed change with
  // an owner. Every other kind — a RegistryChange, a plugin kind carrying progress or an addressed message
  // — has no namespace to route and no owner to route it against, so it is not this router's call: fail open.
  visible(q: VisibilityQuery): boolean {
    const { viewer, namespace, id, origin } = q;
    if (namespace === undefined || id === undefined || origin === undefined) return true;
    const viewerPart = this.routeFor(viewer.id, namespace);
    if (viewerPart === this.routeFor(origin.id, namespace)) return true;
    return this.isSharedIn(viewerPart, namespace, id);
  }

  // ── Notifications ────────────────────────────────────────────────────────────────

  attachNotifier(notifier: Notifier): void {
    this.notifier = notifier;
  }

  // Announce a share/unshare/copy to the bus. These change a partition's *visible set* without a Store
  // write the partition would announce, so this is the only notice a sharee's list gets that an item
  // arrived or left. `principal` is the partition whose view changed (the target), not the actor, because
  // that is what decides who re-lists.
  announce(operation: 'saved' | 'deleted', source: string, namespace: string, id: string, partition: string): void {
    if (partition === BASE) return;
    this.notifier?.notify({
      kind: ItemChangeKind, source, operation, namespace, id,
      principal: { id: partition, type: 'user' },
    });
  }

  // ── Share / copy preconditions ───────────────────────────────────────────────────

  /**
   * The two partitions a share or copy of `namespace` into `target`'s partition runs between: the current
   * principal's (the owner) and the target's. Throws, worded for whoever asked, when the act has nothing
   * to do — a global namespace, an unknown target, a target that does not isolate the namespace, or one
   * reading the same partition already.
   */
  shareEnds(action: 'share' | 'copy', namespace: string, id: string, target: string): { source: string; target: string } {
    if (ALWAYS_BASE.has(namespace)) {
      throw new Error(action === 'share'
        ? `Namespace "${namespace}" is shared globally; individual items can't be shared.`
        : `Namespace "${namespace}" is shared globally; there is nothing to copy into a profile.`);
    }
    if (this.profiles.get(target) === undefined) throw new Error(`Unknown target profile "${target}".`);
    const sourcePart = this.route(namespace);
    const targetPart = this.routeFor(target, namespace);
    if (targetPart === BASE)       throw new Error(this.cannotShareInto(action, namespace, target));
    if (targetPart === sourcePart) throw new Error(`"${id}" already lives in "${target}"'s partition.`);
    return { source: sourcePart, target: targetPart };
  }

  // A precise reason a share/copy can't land in `target` for `namespace`. An isolated namespace is private
  // to its owner unless shared INTO a profile that also isolates it, so report the intersection of the two
  // profiles' isolated sets (the only shareable axes), and — when the namespace isn't an isolatable axis at
  // all — steer a mis-typed file share (the common `workspace` ≠ `files` slip) to the `files` axis.
  private cannotShareInto(action: 'share' | 'copy', namespace: string, target: string): string {
    const targetIso  = this.profiles.get(target)?.isolated ?? [];
    const myId       = tryCurrentPrincipal()?.id;
    const myIso      = (myId !== undefined ? this.profiles.get(myId)?.isolated : undefined) ?? [];
    const both       = myIso.filter(n => targetIso.includes(n) && !ALWAYS_BASE.has(n));
    const isolatable = new Set([...this.availableNamespaces(), ...targetIso, ...myIso]);
    const hint = isolatable.has(namespace) ? ''
      : ` Note: "${namespace}" is not an isolatable namespace — to ${action} a stored FILE (including a workspace file) use namespace "files" with id set to the file's path, not the file's content namespace.`;
    const common = both.length
      ? `The only namespaces you can ${action} with "${target}" are the ones you BOTH isolate: ${both.join(', ')}.`
      : `You and "${target}" isolate no namespace in common ("${target}" isolates: ${targetIso.join(', ') || 'nothing'}), so there is nothing to ${action} between you.`;
    return `"${target}" doesn't isolate "${namespace}", so it has no private "${namespace}" partition to ${action} into and cannot see your isolated "${namespace}" items. ${common}${hint}`;
  }
}
