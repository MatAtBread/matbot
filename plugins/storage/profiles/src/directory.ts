import type { Principal, Notifier, VisibilityQuery } from '@matatbread/matbot-plugin-api';

/**
 * A stored partition of storage keyed by principal id. `id` doubles as the principal id and the
 * on-disk partition directory name, so it is constrained to a filesystem-safe token. `isolated` is the
 * set of namespaces this profile keeps in its own partition (everything else falls through to base);
 * `sharedFrom` maps a namespace to another profile's id (or '' for base) so two profiles can share one
 * namespace's data — the hook for symlink-free sharing.
 */
export interface Profile {
  id:          string;
  version:     string;
  name:        string;
  isolated:    string[];
  sharedFrom?: Record<string, string>;
  createdAt:   string;
  updatedAt:   string;
}

/**
 * The profile-registry facet the `profile` tool drives. Consumers reach it via {@link asProfileDirectory}
 * — a duck-typed check, never `instanceof`: a hot reload gives the module a fresh `ProfilesStorageBackend`
 * class, so an identity check would miss a still-active earlier instance. Method presence is identity-
 * independent and works through the capture-safe StorageBackend proxy.
 */
export interface ProfileDirectory {
  listProfiles(): Profile[];
  createProfile(name: string, isolated?: string[]): Promise<Profile>;
  deleteProfile(id: string): Promise<boolean>;
  setIsolated(id: string, isolated: string[]): Promise<Profile>;
  // Which axes CAN be isolated — not an inventory of which namespaces exist. Drives the UI's picker.
  //
  // The distinction is the whole meaning of the method, and getting it backwards makes two correct
  // behaviours look like bugs: `files` belongs in the list even though no document store uses it (it is
  // an isolatable axis, which is the question being asked), and a namespace holding nothing belongs too
  // (isolatability is a property of the axis, not of whether anyone has written to it — on a fresh
  // install everything is empty, which is exactly when the picker is needed).
  //
  // So do NOT back this with `StorageBackend.namespaces()`, which was added for traversal and answers
  // "what holds documents". It is a different question, and substituting it would drop `files` and every
  // not-yet-written namespace — including one a profile is ACTIVELY isolating — while adding orphaned
  // data from uninstalled plugins as though it were isolatable. `observed` grows as plugins call
  // createStore, which is a lower bound on the axes but the right KIND of answer; a complete one would
  // need plugins to declare their namespaces, which no API does today.
  availableNamespaces(): string[];
  // Item-grain sharing. `share` exposes one item the current principal owns in `target`'s partition
  // (this backend links it — a live single source, never a copy); `unshare` reverses that. `ownerOf`
  // reports who owns the item the current principal would read for (namespace, id) — undefined when it is
  // owned here (a real file, absent, or not shared in). The effecting mechanism is backend-private.
  share(namespace: string, id: string, target: string): Promise<void>;
  unshare(namespace: string, id: string, target: string): Promise<void>;
  ownerOf(namespace: string, id: string): Promise<Principal | undefined>;
  // Every item in `namespace` that is shared INTO the current principal's partition, mapped to its owner
  // profile id — the bulk form of `ownerOf` (the `owner` action with `id:'*'`). Read from the in-memory
  // shared-in set, so a UI can gate a whole file/session list's share affordance in one round-trip.
  sharedInOwners(namespace: string): Promise<Record<string, string>>;
  // The other side of the index: every item the current principal owns that is shared into another
  // partition, with that partition's id. Optional, and so not part of the duck-typed check: a backend without
  // it is still a profiles backend, whose owner simply cannot list what they have shared.
  sharedOut?(): Promise<{ namespace: string; id: string; target: string }[]>;
  // Duplicate an item (or `'*'` = the whole namespace) into `target`'s partition as a real, independent
  // copy the target fully owns — unlike `share`'s live read-only link. Item ids are preserved (a fresh
  // isolated partition keeps intra-set references valid); a shared-in source is dereferenced to its live
  // content. Skills route through the SkillManager (not this backend) so the copy is indexed + evented.
  copy(namespace: string, id: string, target: string): Promise<void>;
  // The `WatchVisibility` service surface, exposed here so the plugin can register it: the generic
  // per-connection predicate for any partitioned kind (files, skills, …), keyed on the event's namespace.
  visible(q: VisibilityQuery): boolean;
  // The `FilePartition` service surface, likewise. The router is the only thing that can answer which
  // area a write landed in, so anything minting an out-of-band address for a file (a URL) asks here
  // instead of inferring it from the principal — which is not the same question (see FilePartition).
  filePartition(): string | undefined;
  enterFilePartition<T>(token: string, fn: () => Promise<T>): Promise<T>;
  // Hand the backend the notification bus. Share/unshare/copy change what a partition can see without
  // touching a Store, so they announce themselves — but the backend is opened by the
  // boot pre-scan, before a machine exists, so the bus is attached from setup() rather than injected.
  attachNotifier(notifier: Notifier): void;
}

/** Narrow any active StorageBackend to its {@link ProfileDirectory} facet by method presence, or undefined. */
export function asProfileDirectory(backend: unknown): ProfileDirectory | undefined {
  const b = backend as Partial<ProfileDirectory> | null | undefined;
  return b
    && typeof b.listProfiles        === 'function'
    && typeof b.createProfile       === 'function'
    && typeof b.deleteProfile       === 'function'
    && typeof b.setIsolated         === 'function'
    && typeof b.availableNamespaces === 'function'
    && typeof b.share               === 'function'
    && typeof b.unshare             === 'function'
    && typeof b.ownerOf             === 'function'
    && typeof b.sharedInOwners      === 'function'
    && typeof b.copy                === 'function'
    && typeof b.visible             === 'function'
    && typeof b.filePartition       === 'function'
    && typeof b.enterFilePartition  === 'function'
    ? (b as ProfileDirectory)
    : undefined;
}
