import { promises as fs, type Dirent } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { Store, ImplementationOf, StorageBackend, Principal, Notifier, VisibilityQuery } from '@matatbread/matbot-plugin-api';
import { readOnlyError } from '@matatbread/matbot-plugin-api';
import { tryCurrentPrincipal } from '@matatbread/matbot-core';
import { FilesystemStorageBackend } from '@matatbread/matbot-storage-filesystem';
import { ProfilesFileStore } from './file-store.js';
import type { Profile, ProfileDirectory } from './directory.js';
import { ProfileRouter, BASE, FILES_NS, PROFILE_REGISTRY_NS } from './router.js';

export { asProfileDirectory, type Profile, type ProfileDirectory } from './directory.js';

// The slice of a file's sidecar meta that locates its data file on disk (mirrors the filesystem file
// store's own layout resolution). `dataFile` = anonymous entry; absent = named entry (data path === the id).
interface FileMeta { dataFile?: string }

/**
 * A StorageBackend that partitions selected namespaces per web principal. Profiles, routing and the
 * shared-in index are the {@link ProfileRouter}'s; what is here is the filesystem's half — where a
 * partition lives, and sharing as a symlink. It does not wrap the active
 * backend service — it composes the filesystem *primitive* directly (one {@link FilesystemStorageBackend}
 * rooted at the base layout, plus one per profile rooted under `profiles/<id>/`), and routes each store
 * operation on the ambient `currentPrincipal()`:
 *
 *   - the default/unknown principal, `settings`, and any namespace not in the profile's `private` set
 *     resolve to the base layout — byte-identical to the plain filesystem backend, so existing data is
 *     untouched and visible;
 *   - a named profile whose `private` set includes the namespace resolves to that profile's partition.
 */
export class ProfilesStorageBackend implements StorageBackend, ProfileDirectory {
  readonly fileStore: ImplementationOf<'FileStore'>;

  private readonly dotData:    string;
  private readonly base:       StorageBackend;
  private readonly router:     ProfileRouter;
  private readonly partitions                  = new Map<string, StorageBackend>();
  // Cached per (partition, namespace) so a namespace's FilesystemStore — and its per-key CAS lock map —
  // is reused across operations rather than rebuilt each call (a fresh store per op would lose the lock).
  private readonly subStores                   = new Map<string, Store<{ id: string; version: string }>>();

  private constructor(dotData: string, base: StorageBackend, router: ProfileRouter) {
    this.dotData   = dotData;
    this.base      = base;
    this.router    = router;
    // Files route per-principal on the single `files` axis: the current principal's file area, base
    // (byte-identical to the plain backend) unless the profile isolates files. subStores/partitions are
    // shared with the document side, so a profile's files land under the same profiles/<id>/ root.
    this.fileStore = new ProfilesFileStore(() => {
      const part = this.route(FILES_NS);
      if (part === BASE) return this.base.fileStore;        // base area: byte-identical, never guarded
      return this.guardedFileStore(part, this.partitionFor(part).fileStore);
    });
  }

  static async open(dotData: string): Promise<ProfilesStorageBackend> {
    const base    = await FilesystemStorageBackend.open(dotData);
    const router  = await ProfileRouter.load(base.createStore<Profile>(PROFILE_REGISTRY_NS));
    const backend = new ProfilesStorageBackend(dotData, base, router);
    for (const p of router.listProfiles()) {
      await backend.scanSharedIn(p.id);
      await backend.scanSharedInFiles(p.id);
    }
    return backend;
  }

  attachNotifier(notifier: Notifier): void {
    this.router.attachNotifier(notifier);
  }

  // ── StorageBackend ─────────────────────────────────────────────────────────────

  createStore<T extends { id: string; version: string }>(namespace: string): Store<T> {
    this.router.observe(namespace);
    const pick = (): Store<T> => this.subStore<T>(this.route(namespace), namespace);
    return {
      get:    (id)                  => pick().get(id),
      query:  (q)                   => pick().query(q),
      // Deleting an item shared IN is un-sharing it: it drops this partition's link and never reaches the
      // owner's document. Effected here rather than at the caller — the API surface is unchanged (a delete
      // is a delete; profiles need not even be loaded), and only this layer can tell the two apart.
      delete: (id, expectedVersion) => this.deleteOrUnshare(namespace, id, expectedVersion),
      set:    async (id, value)          => { await this.guardWrite(namespace, id); return pick().set(id, value); },
      cas:    async (id, expected, next) => { await this.guardWrite(namespace, id); return pick().cas(id, expected, next); },
    };
  }

  /**
   * The namespaces the CURRENT principal would actually read — this backend routes per namespace, so
   * there is no single directory to list. Candidates are gathered from every partition this principal
   * can reach (base, its own, and any it aliases into), then each is kept only if its own `route`
   * sends it to a partition that really holds it. Listing the union unfiltered would report another
   * profile's isolated namespace as present here, which is the thing partitioning exists to prevent.
   *
   * Degrades with the layer below: if the base backend cannot enumerate, neither can this, and a
   * partition that cannot is treated as unfiltered rather than empty.
   */
  async namespaces(): Promise<string[]> {
    const principalId = tryCurrentPrincipal()?.id;

    const candidates = new Set<string>(await this.base.namespaces?.() ?? []);
    for (const part of this.router.reachablePartitions(principalId)) {
      for (const ns of await this.partitionFor(part).namespaces?.() ?? []) candidates.add(ns);
    }

    const out: string[] = [];
    for (const ns of candidates) {
      const part    = this.router.routeFor(principalId, ns);
      const backend = part === BASE ? this.base : this.partitionFor(part);
      const held    = await backend.namespaces?.();
      if (held === undefined || held.includes(ns)) out.push(ns);
    }
    return out.sort();
  }

  // Read-only sharing (v1): a set/cas onto an item shared IN from another partition would clobber the
  // symlink with a real file in this partition (writeAtomic's rename), silently forking the owner's data.
  // Refuse it. Only profile partitions ever hold shared-in links (share() rejects a base target), so a
  // base-routed write skips the stat entirely.
  // Unlinking the symlink would already leave the owner's document intact, but only by luck: the shared-in
  // cache would keep claiming the item is visible here, and nothing would announce the change. Route it
  // through the same path an explicit unshare takes instead. Reports `true` — from the caller's side the
  // item is gone, which is what it asked for.
  private async deleteOrUnshare(namespace: string, id: string, expectedVersion?: string): Promise<boolean> {
    const part = this.route(namespace);
    if (part !== BASE && this.router.isSharedIn(part, namespace, this.safeId(id))) {
      await this.unshareOne(namespace, id, part);
      return true;
    }
    return this.subStore(part, namespace).delete(id, expectedVersion);
  }

  private async guardWrite(namespace: string, id: string): Promise<void> {
    const part = this.route(namespace);
    if (part === BASE) return;
    const owner = await this.sharedOwner(part, namespace, id);
    // Branded (not `new Error`): the turn pump distinguishes it via isReadOnlyError() and surfaces it as a
    // per-turn error instead of crashing on the mandatory persist-at-turn-start write.
    if (owner !== undefined) throw readOnlyError(namespace, id, owner.id);
  }

  async close(): Promise<void> {
    await this.base.close?.();
    for (const p of this.partitions.values()) await p.close?.();
  }

  // ── Profile registry (consumed by the `profile` tool) ────────────────────────────

  listProfiles(): Profile[]                                         { return this.router.listProfiles(); }
  createProfile(name: string, isolated?: string[]): Promise<Profile> { return this.router.createProfile(name, isolated); }
  setIsolated(id: string, isolated: string[]): Promise<Profile>      { return this.router.setIsolated(id, isolated); }
  deleteProfile(id: string): Promise<boolean>                        { return this.router.deleteProfile(id); }
  availableNamespaces(): string[]                                    { return this.router.availableNamespaces(); }
  visible(q: VisibilityQuery): boolean                               { return this.router.visible(q); }
  filePartition(): string | undefined                                { return this.router.filePartition(); }
  enterFilePartition<T>(token: string, fn: () => Promise<T>): Promise<T> { return this.router.enterFilePartition(token, fn); }

  // ── Sharing (item-grain; filesystem mechanism = symlink) ──────────────────────────

  // Expose one item the current principal owns in `target`'s partition as a symlink to the owner's real
  // file — get()/query() read straight through it, so the sharee sees the live single source. Idempotent.
  // `id` may be a single item or `'*'` — the whole source namespace, each item linked in turn (idempotent;
  // source-side symlinks, i.e. items themselves shared in, are skipped rather than errored).
  async share(namespace: string, id: string, target: string): Promise<void> {
    const { source: sourcePart, target: targetPart } = this.router.shareEnds('share', namespace, id, target);
    if (namespace === FILES_NS) {
      const glob = id === '*';
      const ids  = glob ? await this.listFileIds(this.nsDir(sourcePart, FILES_NS)) : [id];
      for (const fid of ids) await this.shareFile(fid, sourcePart, targetPart, glob);
      return;
    }
    const glob = id === '*';
    const ids  = glob ? await this.docIds(sourcePart, namespace) : [id];
    for (const one of ids) await this.shareDoc(one, namespace, sourcePart, targetPart, glob);
  }

  // Link one document into the target as a symlink to the owner's real `<id>.json`. `glob` (the `*` path)
  // skips an already-shared-in source rather than erroring on it.
  private async shareDoc(id: string, namespace: string, sourcePart: string, targetPart: string, glob: boolean): Promise<void> {
    const sid = this.safeId(id);
    const src = join(this.nsDir(sourcePart, namespace), `${sid}.json`);
    const dst = join(this.nsDir(targetPart, namespace), `${sid}.json`);
    const st  = await fs.lstat(src).catch(() => undefined);
    if (st === undefined)    { if (glob) return; throw new Error(`No "${id}" in "${namespace}" to share.`); }
    if (st.isSymbolicLink()) { if (glob) return; throw new Error(`"${id}" is itself shared in — share it from its owner.`); }
    await fs.mkdir(dirname(dst), { recursive: true });
    try { await fs.symlink(src, dst); }
    catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; } // already shared ⇒ idempotent
    this.router.noteSharedIn(targetPart, namespace, sid);
    this.router.announce('saved', 'share', namespace, sid, targetPart);
  }

  // Remove a share by unlinking the target-side symlink. Only ever unlinks a symlink — never the owner's
  // real file — so it is safe even if `target` happens to own a same-id item of its own. `id === '*'`
  // unlinks every shared-in symlink the namespace holds in the target partition.
  async unshare(namespace: string, id: string, target: string): Promise<void> {
    const targetPart = this.router.routeFor(target, namespace);
    if (targetPart === BASE) return;
    const ids = id === '*' ? this.router.sharedInIds(targetPart, namespace) : [id];
    for (const one of ids) await this.unshareOne(namespace, one, targetPart);
  }

  private async unshareOne(namespace: string, id: string, targetPart: string): Promise<void> {
    if (namespace === FILES_NS) return this.unshareFile(id, targetPart);
    const sid = this.safeId(id);
    const dst = join(this.nsDir(targetPart, namespace), `${sid}.json`);
    const st  = await fs.lstat(dst).catch(() => undefined);
    if (st?.isSymbolicLink()) await fs.unlink(dst);
    this.router.dropSharedIn(targetPart, namespace, sid);
    this.router.announce('deleted', 'unshare', namespace, sid, targetPart);
  }

  // Who owns the item the current principal would read for (namespace, id): undefined when owned here
  // (real file / absent / not shared in), otherwise the source partition's principal (id only — routing
  // keys on principal.id and never reads .type).
  async ownerOf(namespace: string, id: string): Promise<Principal | undefined> {
    const part = this.route(namespace);
    return namespace === FILES_NS
      ? this.sharedFileOwner(part, id)
      : this.sharedOwner(part, namespace, id);
  }

  // Owners of every shared-in item in the current partition's namespace, in one pass. The shared-in id set
  // is already in memory (built at open(), maintained on share/unshare); resolving each owner reads the one
  // symlink per shared-in item — bounded by the (typically small) shared-in set, never the whole namespace.
  async sharedInOwners(namespace: string): Promise<Record<string, string>> {
    const part = this.route(namespace);
    const out: Record<string, string> = {};
    for (const id of this.router.sharedInIds(part, namespace)) {
      const owner = namespace === FILES_NS
        ? await this.sharedFileOwner(part, id)
        : await this.sharedOwner(part, namespace, id);
      if (owner !== undefined) out[id] = owner.id;
    }
    return out;
  }

  // Every item the current principal owns that is linked into another partition. The shared-in index already
  // holds every partition's links, so this reads the one symlink per share there is — no partition is scanned.
  async sharedOut(): Promise<{ namespace: string; id: string; target: string }[]> {
    const out: { namespace: string; id: string; target: string }[] = [];
    for (const { partId, namespace, id } of this.router.sharedInEntries()) {
      const mine = this.route(namespace);
      if (partId === mine) continue;
      const owner = namespace === FILES_NS
        ? await this.sharedFileOwner(partId, id)
        : await this.sharedOwner(partId, namespace, id);
      if (owner?.id === mine) out.push({ namespace, id, target: partId });
    }
    return out;
  }

  // A file is a PAIR on disk — a data file plus its `<id>.meta.json` sidecar — so sharing one links both
  // (documents are a single `<id>.json`). The data path is derived from the sidecar exactly as the
  // filesystem file store does: `dataFile` for anonymous entries, else the id itself for named files
  // (whose id mirrors the on-disk name and may be nested → `/`).
  private async shareFile(id: string, sourcePart: string, targetPart: string, glob = false): Promise<void> {
    const fid     = this.safeFileId(id);
    const srcArea = this.nsDir(sourcePart, FILES_NS);
    const dstArea = this.nsDir(targetPart, FILES_NS);
    const metaSrc = join(srcArea, `${fid}.meta.json`);
    const st      = await fs.lstat(metaSrc).catch(() => undefined);
    if (st === undefined)    { if (glob) return; throw new Error(`No file "${id}" to share.`); }
    if (st.isSymbolicLink()) { if (glob) return; throw new Error(`"${id}" is itself shared in — share it from its owner.`); }
    const dataRel = this.dataRelOf(fid, JSON.parse(await fs.readFile(metaSrc, 'utf8')) as FileMeta);
    await this.linkInto(join(srcArea, dataRel), join(dstArea, dataRel));
    await this.linkInto(metaSrc,                join(dstArea, `${fid}.meta.json`));
    this.router.noteSharedIn(targetPart, FILES_NS, fid);
    this.router.announce('saved', 'share', FILES_NS, fid, targetPart);
  }

  // Drop a shared-in file by unlinking its target-side symlinks (both meta and data). Only ever unlinks
  // symlinks — a real file the target happens to own under the same name is left untouched, matching
  // unshare(). The data path is read back through the (still-linked) meta before the meta link is removed.
  private async unshareFile(id: string, targetPart: string): Promise<void> {
    const fid     = this.safeFileId(id);
    const dstArea = this.nsDir(targetPart, FILES_NS);
    const metaDst = join(dstArea, `${fid}.meta.json`);
    const st      = await fs.lstat(metaDst).catch(() => undefined);
    if (st?.isSymbolicLink()) {
      const dataRel = await fs.readFile(metaDst, 'utf8')
        .then(t => this.dataRelOf(fid, JSON.parse(t) as FileMeta)).catch(() => fid);
      const dataDst = join(dstArea, dataRel);
      if ((await fs.lstat(dataDst).catch(() => undefined))?.isSymbolicLink()) await fs.unlink(dataDst);
      await fs.unlink(metaDst);
    }
    this.router.dropSharedIn(targetPart, FILES_NS, fid);
    this.router.announce('deleted', 'unshare', FILES_NS, fid, targetPart);
  }

  // The data file's path relative to a file area, from its sidecar meta (see shareFile).
  private dataRelOf(fid: string, meta: FileMeta): string {
    return meta.dataFile ?? fid;
  }

  // ── Copy (independent duplicate-with-ownership; the `copy` action) ────────────────

  // Copy an item — or `'*'`, the whole namespace — into `target`'s partition as a real, target-owned
  // duplicate (not a symlink). SKILLS are NOT handled here: they must go through the SkillManager (in the
  // caller, under runAs(target)) to be indexed + evented, so the share tool intercepts them before this.
  async copy(namespace: string, id: string, target: string): Promise<void> {
    const { source: sourcePart, target: targetPart } = this.router.shareEnds('copy', namespace, id, target);
    return namespace === FILES_NS
      ? this.copyFiles(id, sourcePart, targetPart)
      : this.copyDocs(id, namespace, sourcePart, targetPart);
  }

  // Document copy: read the source partition's raw store (a shared-in symlink derefs to live content),
  // write THROUGH the target partition's raw store so ids/version are preserved verbatim (bypassing the
  // read-only guard is correct — the target owns this new copy). Writing straight to the sub-store means
  // no partitioned firehose for plain doc kinds (they surface on reload), matching their pre-copy behaviour.
  private async copyDocs(id: string, namespace: string, sourcePart: string, targetPart: string): Promise<void> {
    const src   = this.subStore<{ id: string; version: string }>(sourcePart, namespace);
    const dst   = this.subStore<{ id: string; version: string }>(targetPart, namespace);
    const items = id === '*'
      ? (await src.query({})).items
      : await (async () => {
          const one = await src.get(id);
          if (one === null) throw new Error(`No "${id}" in "${namespace}" to copy.`);
          return [one];
        })();
    for (const item of items) {
      await dst.set(item.id, item);
      this.router.announce('saved', 'copy', namespace, item.id, targetPart);
    }
  }

  // File copy: duplicate the data + `<id>.meta.json` PAIR with copyFile (which dereferences a symlinked
  // source → an independent copy). The new files land in the target file area, whose watch pump fires the
  // firehose, so a copied file goes live for the target without a reload.
  private async copyFiles(id: string, sourcePart: string, targetPart: string): Promise<void> {
    const srcArea = this.nsDir(sourcePart, FILES_NS);
    const dstArea = this.nsDir(targetPart, FILES_NS);
    const ids = id === '*' ? await this.listFileIds(srcArea) : [this.safeFileId(id)];
    for (const fid of ids) {
      const metaSrc = join(srcArea, `${fid}.meta.json`);
      const raw     = await fs.readFile(metaSrc, 'utf8').catch(() => undefined);
      if (raw === undefined) { if (id === '*') continue; throw new Error(`No file "${id}" to copy.`); }
      const dataRel = this.dataRelOf(fid, JSON.parse(raw) as FileMeta);
      await this.copyInto(join(srcArea, dataRel), join(dstArea, dataRel));
      await this.copyInto(metaSrc,                join(dstArea, `${fid}.meta.json`));
      // The target area's watch pump also sees this write, so a copy may announce twice. Harmless:
      // a notification is an invalidation hint and consumers re-query — never a delta to apply.
      this.router.announce('saved', 'copy', FILES_NS, fid, targetPart);
    }
  }

  private async copyInto(src: string, dst: string): Promise<void> {
    await fs.mkdir(dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);                             // follows a symlinked source → real content copy
  }

  // Ids of every document a partition holds in a namespace (real + shared-in), for the `*` fan-out.
  private async docIds(partId: string, namespace: string): Promise<string[]> {
    const { items } = await this.subStore<{ id: string; version: string }>(partId, namespace).query({});
    return items.map(i => i.id);
  }

  // Ids of every file in a partition's file area (recursing named subdirs), for the `*` fan-out. The id is
  // the sidecar's path within the area minus `.meta.json` (nested for named files, flat for anonymous).
  private async listFileIds(area: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) { await walk(full); continue; }
        if (e.name.endsWith('.meta.json')) out.push(full.slice(area.length + 1, -'.meta.json'.length));
      }
    };
    await walk(area);
    return out;
  }

  private async linkInto(src: string, dst: string): Promise<void> {
    await fs.mkdir(dirname(dst), { recursive: true });
    try { await fs.symlink(src, dst); }
    catch (e) { if ((e as { code?: string }).code !== 'EEXIST') throw e; } // already shared ⇒ idempotent
  }

  // A read-only guard over a profile partition's file store, symmetric with guardWrite() on the document
  // side: a `put(name)`/`putTemp(name)` onto a file shared IN from another partition would fork the owner's
  // data (writeData's rename replaces the data symlink) and write through the meta symlink to the owner, so
  // it is refused — and so is a put naming such a file by `meta.id`, which the inner store writes as its key.
  // Anonymous puts (no name or id → fresh UUID) never collide with a shared-in id, so they pass;
  // get/list delegate straight through; delete of a shared-in file is routed to unshareFile for the
  // same reason the document side routes to unshareOne — the raw unlink would strand the shared-in cache.
  // The shared-in check is the synchronous cache (name === id for named files); the owner is resolved from
  // disk only on the throw path.
  private guardedFileStore(partId: string, inner: ImplementationOf<'FileStore'>): ImplementationOf<'FileStore'> {
    const guard = async (name: string | undefined): Promise<void> => {
      if (name === undefined || !this.router.isSharedIn(partId, FILES_NS, name)) return;
      const owner = await this.sharedFileOwner(partId, name);
      throw readOnlyError(FILES_NS, name, owner?.id ?? '');
    };
    return {
      put:       async (name, mime, data, meta) => { await guard(meta?.id ?? name); return inner.put(name, mime, data, meta); },
      putTemp:   async (name, mime, data)       => { await guard(name); return inner.putTemp(name, mime, data); },
      get:       id       => inner.get(id),
      getByName: (n, ns)  => inner.getByName(n, ns),
      delete:    async id => {
        if (this.router.isSharedIn(partId, FILES_NS, this.safeFileId(id))) {
          return this.unshareFile(id, partId);
        }
        return inner.delete(id);
      },
      list:      f        => inner.list(f),
    };
  }

  // Seed the shared-in cache for a profile by scanning its partition for document symlinks (each a
  // shared-in item). `<ns>/<id>.json` symlinks only; the `files` area is a coarse pair-based axis handled
  // by its own mechanism (Task E), so it is skipped here. Best-effort — a missing partition dir is empty.
  private async scanSharedIn(partId: string): Promise<void> {
    const root = join(this.dotData, 'profiles', partId);
    let nsDirs: Dirent[];
    try { nsDirs = await fs.readdir(root, { withFileTypes: true }); } catch { return; }
    for (const nsDir of nsDirs) {
      if (!nsDir.isDirectory() || nsDir.name === FILES_NS) continue;
      let entries: Dirent[];
      try { entries = await fs.readdir(join(root, nsDir.name), { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isSymbolicLink() && e.name.endsWith('.json')) {
          this.router.noteSharedIn(partId, nsDir.name, e.name.slice(0, -'.json'.length));
        }
      }
    }
  }

  // Seed the shared-in cache for a profile's FILE area: any `<...>.meta.json` sidecar that is a symlink is
  // a shared-in file (its id is the sidecar's path within the area, minus the suffix — nested for named
  // files). The document scan (scanSharedIn) skips the files dir precisely because its shape differs.
  private async scanSharedInFiles(partId: string): Promise<void> {
    const root = this.nsDir(partId, FILES_NS);
    const walk = async (dir: string): Promise<void> => {
      let entries: Dirent[];
      try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) { await walk(full); continue; }
        if (e.isSymbolicLink() && e.name.endsWith('.meta.json')) {
          const rel = full.slice(root.length + 1, -'.meta.json'.length);
          this.router.noteSharedIn(partId, FILES_NS, rel);
        }
      }
    };
    await walk(root);
  }

  // Owner of a shared-in file: undefined unless its sidecar symlink resolves into another partition.
  private async sharedFileOwner(partId: string, id: string): Promise<Principal | undefined> {
    const path = join(this.nsDir(partId, FILES_NS), `${this.safeFileId(id)}.meta.json`);
    let link: string;
    try {
      const st = await fs.lstat(path);
      if (!st.isSymbolicLink()) return undefined;
      link = await fs.readlink(path);
    } catch { return undefined; }
    return { id: this.partitionOfPath(link), type: 'user' };
  }

  // A file id may be a nested name (`reports/2024.txt`) — unlike a document id (safeId) it can contain
  // `/` and `.`. Reject only what would escape the file area: absolute paths and any `..`/empty segment.
  private safeFileId(id: string): string {
    if (id.length === 0 || id.startsWith('/') || id.split('/').some(s => s === '' || s === '..')) {
      throw new Error(`Invalid file id: "${id}"`);
    }
    return id;
  }

  private async sharedOwner(partId: string, namespace: string, id: string): Promise<Principal | undefined> {
    const path = join(this.nsDir(partId, namespace), `${this.safeId(id)}.json`);
    let link: string;
    try {
      const st = await fs.lstat(path);
      if (!st.isSymbolicLink()) return undefined;
      link = await fs.readlink(path);
    } catch { return undefined; }
    return { id: this.partitionOfPath(link), type: 'user' };
  }

  private safeId(id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Invalid store id: "${id}"`);
    return id;
  }

  // On-disk directory of a namespace's per-id JSON files for a partition ('' = base). Mirrors the
  // FilesystemStorageBackend layout: base at <dotData>/<ns>, a profile at <dotData>/profiles/<id>/<ns>.
  private nsDir(partId: string, namespace: string): string {
    return partId === BASE ? join(this.dotData, namespace) : join(this.dotData, 'profiles', partId, namespace);
  }

  // The partition id a real on-disk path belongs to: the `<id>` in `.../profiles/<id>/...`, else base.
  private partitionOfPath(p: string): string {
    const marker = `${sep}profiles${sep}`;
    const i = p.indexOf(marker);
    if (i < 0) return BASE;
    return p.slice(i + marker.length).split(sep)[0] ?? BASE;
  }

  // ── Routing ──────────────────────────────────────────────────────────────────────

  private route(namespace: string): string {
    return this.router.route(namespace);
  }

  private subStore<T extends { id: string; version: string }>(partId: string, namespace: string): Store<T> {
    const key    = `${partId}::${namespace}`;
    const cached = this.subStores.get(key);
    if (cached !== undefined) return cached as Store<T>;
    const backend = partId === BASE ? this.base : this.partitionFor(partId);
    const store   = backend.createStore<T>(namespace);
    this.subStores.set(key, store);
    return store;
  }

  private partitionFor(id: string): StorageBackend {
    let p = this.partitions.get(id);
    if (p === undefined) {
      p = new FilesystemStorageBackend(join(this.dotData, 'profiles', id));
      this.partitions.set(id, p);
    }
    return p;
  }
}
