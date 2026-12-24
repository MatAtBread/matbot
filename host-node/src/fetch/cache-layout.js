// Where a fetched plugin's files live under the plugin cache (the CLI's is `.plugins/`), for the two things
// that put them there: the module hook (remote-loader.js), which fetches a plugin's imports as Node resolves them, and
// remote-cache.ts, which writes its manifest, entry and declared files first. A rule that differs between
// the two is a file written at one path and looked for at another — a refetch on every boot with nothing
// failing — so it is stated once, here.
//
// Plain JavaScript with declarations beside it, because of who the first reader is: the hook IS the type
// stripper and its fetch worker runs with no hooks at all, so neither can load a `.ts`.
//
// This is the MIRROR, and it holds plugin packages only. A package was a file tree before it was ever
// served, so a URL inside one maps onto a path and back with nothing lost, and a Node-only plugin can read
// its own files through `import.meta.url`. A module a plugin imports by absolute URL is not placed here: a
// CDN's URL space is not a file tree — one path is a module and the parent of others, a response redirects,
// the query is part of the name — so it keeps its URL as its identity (remote-loader.js), as it does in the
// browser.

import { mkdir, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const MODULE_EXT = /\.(?:ts|mts|cts|js|mjs|cjs|json|wasm)$/;

// Every cache directory this process has put a path into. The hook knows a fetched plugin's file by the root
// it is under, so a cache can be any directory the host names: nothing has to be called `.plugins`. A plugin
// is always resolved through the cache before anything imports it, so its root is known first.
const cacheRoots = new Set();

// Each root as given, and as Node names the files under it: a module's URL is its real path, which differs
// wherever a directory above the cache is a link (macOS's /var is /private/var). Not settled until the
// directory exists, and remembered before it does, so it is asked again until it does.
const realRoots = new Map();

export function rememberCacheRoot(dotPlugins) {
  const root = path.resolve(dotPlugins);
  cacheRoots.add(root.endsWith(path.sep) ? root.slice(0, -1) : root);
}

function realRoot(root) {
  let real = realRoots.get(root);
  if (real === undefined) {
    try { real = realpathSync.native(root); realRoots.set(root, real); }
    catch { return root; }
  }
  return real;
}

// The cache directory holding `filePath`, the deepest if several nest, spelled as `filePath` spells it.
export function cacheRootOf(filePath) {
  let found;
  for (const given of cacheRoots) {
    for (const root of new Set([given, realRoot(given)])) {
      if (filePath.startsWith(root + path.sep) && (found === undefined || root.length > found.length)) found = root;
    }
  }
  return found;
}

// Two spellings survive URL parsing that would put a path outside `.plugins/<host>/`: a host that is a dot
// segment (`http://../x` parses, with host `..`), and an encoded separator, which decodes into a segment the
// URL never had. Dot segments in the path, encoded or not, are already gone by the time this sees it. A host
// starting with a dot would also land in matbot's own bookkeeping (`.restore`), so both are refused.
export function mirrorPath(url, dotPlugins) {
  rememberCacheRoot(dotPlugins);
  const u = new URL(url);
  if (u.host.startsWith('.') || /%2f|%5c/i.test(u.pathname)) {
    throw new Error(`Cannot cache ${url}: its host or path would name a file outside the plugin cache.`);
  }
  return path.join(dotPlugins, hostDirName(u.host), decodeURIComponent(u.pathname));
}

// A URL's host keeps its port after a `:`, which no Windows file name may hold: there a plugin served from any
// port but the default could not be cached at all. So on Windows the directory spells `:` as `^`, which no
// host may contain, and reads back as exactly one host. Elsewhere it is the host as written, as it always was.
const PORT_MARK = process.platform === 'win32' ? '^' : ':';

// The directory under `.plugins/` that holds a host's files.
export function hostDirName(host) {
  return host.replaceAll(':', PORT_MARK);
}

// The host a directory under `.plugins/` holds: hostDirName's inverse.
export function hostOfDirName(name) {
  return name.replaceAll(PORT_MARK, ':');
}

// The directory under `.plugins/` that a URL's host keeps its files in.
export function hostDirOf(url, dotPlugins) {
  rememberCacheRoot(dotPlugins);
  return path.join(dotPlugins, hostDirName(new URL(url).host));
}

// A file, specifically: a directory of that name holds the files beneath it, and handing Node its path fails
// as a directory import with nothing to say why.
export function mirroredFile(url, dotPlugins) {
  const p = mirrorPath(url, dotPlugins);
  return statSync(p, { throwIfNoEntry: false })?.isFile() ? p : undefined;
}

// matbot source imports siblings with an explicit `.js` extension (verbatimModuleSyntax) while the file
// served is `.ts`, so one specifier has several plausible targets. A path with any OTHER module extension
// names exactly itself: `data.json` is not a directory to look for an `index.ts` in.
export function candidatesFor(url) {
  const candidates = [url];
  const bare = (url.split('?')[0]) ?? url;
  if (bare.endsWith('.js'))         candidates.push(url.slice(0, -3) + '.ts');
  else if (bare.endsWith('.mjs'))   candidates.push(url.slice(0, -4) + '.mts');
  else if (!MODULE_EXT.test(bare))  candidates.push(url + '.ts', url.replace(/\/?$/, '/') + 'index.ts');
  return candidates;
}

// The scheme is not recoverable from `.plugins/<host>/…` — the tree keys on host so that one origin is one
// directory — and the hook needs it to turn a relative import back into a URL. So each host records its
// own. Absent means https, which is what every cache written before the record existed came from.
const ORIGIN_FILE = '.origin';

const schemeByHostDir = new Map();

export function schemeFor(hostDir) {
  const cached = schemeByHostDir.get(hostDir);
  if (cached !== undefined) return cached;
  let scheme = 'https:';
  try { scheme = readFileSync(path.join(hostDir, ORIGIN_FILE), 'utf8').trim() || 'https:'; }
  catch { /* pre-existing cache, or a host we have not recorded — https */ }
  schemeByHostDir.set(hostDir, scheme);
  return scheme;
}

export async function recordOrigin(dotPlugins, url) {
  const u = new URL(url);
  const hostDir = hostDirOf(url, dotPlugins);
  await mkdir(hostDir, { recursive: true });
  await writeFile(path.join(hostDir, ORIGIN_FILE), u.protocol, 'utf8');
  schemeByHostDir.set(hostDir, u.protocol);
}
