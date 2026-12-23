import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';

// Windows refuses to rename over a file that is open (EPERM, EACCES or EBUSY), even for reading, where POSIX
// replaces it. So a document's reads and writes take turns, and a rename outwaits what this process cannot
// make wait: another process, an indexer, a virus scanner.
//
// Both are needed. A retry alone is starved by this process's own reads: they wake on the same timers, so
// each attempt met the next read, and one reader pausing 5ms between reads could hold a write off for 2s.

// By path and on `globalThis`, so every store over a directory shares them, whichever copy of this package
// made it.
const LOCKS = Symbol.for('@matatbread/matbot-storage-filesystem#locks');
const locks: Map<string, Promise<void>> = ((globalThis as { [LOCKS]?: Map<string, Promise<void>> })[LOCKS] ??= new Map());

/** Run `fn` once every earlier call for the same file has settled. Not re-entrant. Within this process only. */
export function withFileLock<R>(file: string, fn: () => Promise<R>): Promise<R> {
  const key  = resolve(file);
  const run  = (locks.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

const HELD_OPEN = new Set(['EPERM', 'EACCES', 'EBUSY']);
const GIVE_UP_MS = 2000;

/** Rename `from` over `to`, atomically. On failure `from` is removed and the error thrown. */
export async function replaceFile(from: string, to: string): Promise<void> {
  const deadline = Date.now() + GIVE_UP_MS;
  for (let wait = 1; ; wait = Math.min(wait * 2, 50)) {
    try { return await fs.rename(from, to); }
    catch (e) {
      const held = process.platform === 'win32' && HELD_OPEN.has((e as NodeJS.ErrnoException).code ?? '');
      if (!held || Date.now() >= deadline) {
        await fs.unlink(from).catch(() => undefined);
        throw e;
      }
      await new Promise(r => setTimeout(r, wait * (0.5 + Math.random())));
    }
  }
}
