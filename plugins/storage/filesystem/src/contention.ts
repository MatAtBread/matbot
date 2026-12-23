import { promises as fs } from 'node:fs';
import { resolve } from 'node:path';

// Windows refuses to rename over a file that is open (EPERM, EACCES or EBUSY), even for reading, where POSIX
// replaces it. So there, and only there, a rename waits for this process's reads of the file and holds off new
// ones, and outwaits what this process cannot make wait: another process, an indexer, a virus scanner.
//
// Both are needed. A retry alone is starved by this process's own reads: they wake on the same timers, so
// each attempt met the next read, and one reader pausing 5ms between reads could hold a write off for 2s.
//
// A read never waits for a write, only for the rename at the end of one: opening a conversation is a read, and
// writing a long one out takes long enough to notice.
const RENAME_NEEDS_CLOSED = process.platform === 'win32';

interface Gate { readers: number; drained?: () => void; renaming?: Promise<void> }

// By path and on `globalThis`, so every store over a directory shares them, whichever copy of this package
// made it.
const STATE = Symbol.for('@matatbread/matbot-storage-filesystem#contention');
interface State { writes: Map<string, Promise<void>>; gates: Map<string, Gate> }
const { writes, gates } = ((globalThis as { [STATE]?: State })[STATE] ??= { writes: new Map(), gates: new Map() });

/** Run `fn` once every earlier write of the same file has settled. Not re-entrant. Within this process only. */
export function withWriteLock<R>(file: string, fn: () => Promise<R>): Promise<R> {
  const key  = resolve(file);
  const run  = (writes.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => undefined, () => undefined);
  writes.set(key, tail);
  void tail.then(() => { if (writes.get(key) === tail) writes.delete(key); });
  return run;
}

function gateOf(key: string): Gate {
  let gate = gates.get(key);
  if (gate === undefined) gates.set(key, gate = { readers: 0 });
  return gate;
}

/** Run `fn`, which has `file` open, beside other reads but never across a rename over it. */
export async function reading<R>(file: string, fn: () => Promise<R>): Promise<R> {
  if (!RENAME_NEEDS_CLOSED) return fn();
  const key = resolve(file);
  let gate = gateOf(key);
  while (gate.renaming !== undefined) { await gate.renaming; gate = gateOf(key); }
  gate.readers++;
  try { return await fn(); }
  finally {
    if (--gate.readers === 0) {
      if (gate.drained !== undefined) gate.drained();
      else gates.delete(key);
    }
  }
}

async function renameUnread(from: string, to: string): Promise<void> {
  const key = resolve(to);
  let gate = gateOf(key);
  while (gate.renaming !== undefined) { await gate.renaming; gate = gateOf(key); }
  let open!: () => void;
  gate.renaming = new Promise(r => { open = r; });
  try {
    if (gate.readers > 0) await new Promise<void>(r => { gate.drained = r; });
    await fs.rename(from, to);
  } finally { gates.delete(key); open(); }
}

const HELD_OPEN = new Set(['EPERM', 'EACCES', 'EBUSY']);
const GIVE_UP_MS = 2000;

/** Rename `from` over `to`, atomically. On failure `from` is removed and the error thrown. */
export async function replaceFile(from: string, to: string): Promise<void> {
  const deadline = Date.now() + GIVE_UP_MS;
  for (let wait = 1; ; wait = Math.min(wait * 2, 50)) {
    try { return await (RENAME_NEEDS_CLOSED ? renameUnread(from, to) : fs.rename(from, to)); }
    catch (e) {
      const held = RENAME_NEEDS_CLOSED && HELD_OPEN.has((e as NodeJS.ErrnoException).code ?? '');
      if (!held || Date.now() >= deadline) {
        await fs.unlink(from).catch(() => undefined);
        throw e;
      }
      await new Promise(r => setTimeout(r, wait * (0.5 + Math.random())));
    }
  }
}
