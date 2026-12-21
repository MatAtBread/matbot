import type { Runtime } from '@matatbread/matbot-plugin-api';

// Loading a plugin the page does not already have: fetch its TypeScript, strip it with sucrase, and turn
// each module into a `blob:` URL whose relative imports point at the blobs of their targets. A bare import
// is left as it is, so the page's import map answers it — `@matatbread/matbot-plugin-api` is then the
// page's one copy, which `instanceof` and every registry depend on.
//
// The browser mirror of host-node's fetch hooks. It reads the source with sucrase's own tokenizer rather
// than a regex, because a regex reads an import out of a string or a comment, misses `export * from`, and
// cannot see `import.meta.url`, which here has to become the URL the module came from.

type Transform = (src: string, opts: Record<string, unknown>) => { code: string };
interface Token { type: unknown; start: number; end: number }
interface Parser { parse(code: string, jsx: boolean, ts: boolean, flow: boolean): { tokens: Token[] }; tt: Record<string, unknown> }

export interface RemoteLoaderOptions {
  /** Where sucrase is imported from. */
  sucrase: string;
}

export interface RemotePlugin {
  /** What to import: the entry module's blob URL. */
  importSpec: string;
  name:       string;
  runtimes?:  readonly Runtime[];
  /** The TypeScript source of each module fetched, before stripping, for a ToolTypeIndex to read. */
  sources:    string[];
}

type Span =
  | { kind: 'static'; start: number; end: number; spec: string }
  | { kind: 'dynamic'; start: number; end: number }
  | { kind: 'meta'; start: number; end: number };

const isRelative = (spec: string): boolean => spec.startsWith('./') || spec.startsWith('../');
const IMPORT_HELPER = '__matbot_import__';

function resolveExportsEntry(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return undefined;
  const map = value as Record<string, unknown>;
  if ('.' in map) return resolveExportsEntry(map['.']);
  // In a page, so a `browser` condition wins, as a bundler takes it.
  for (const k of ['browser', 'import', 'default', ...Object.keys(map)]) if (k in map) return resolveExportsEntry(map[k]);
  return undefined;
}

const runtimesOf = (pkg: Record<string, unknown>): Runtime[] | undefined => Array.isArray(pkg['matbotRuntime'])
  ? (pkg['matbotRuntime'] as unknown[]).filter((r): r is Runtime => typeof r === 'string')
  : undefined;

export function createRemoteLoader(opts: RemoteLoaderOptions): { load(url: string): Promise<RemotePlugin> } {
  let transform: Promise<Transform> | undefined;
  let parser: Promise<Parser> | undefined;
  const getTransform = () => transform ??= import(/* @vite-ignore */ opts.sucrase).then(m => (m as { transform: Transform }).transform);
  const getParser = () => parser ??= Promise.all([
    import(/* @vite-ignore */ `${opts.sucrase}/dist/esm/parser/index.js`),
    import(/* @vite-ignore */ `${opts.sucrase}/dist/esm/parser/tokenizer/types.js`),
  ]).then(([p, t]) => ({ parse: (p as Parser).parse, tt: (t as { TokenType: Record<string, unknown> }).TokenType }));

  const findImports = (code: string, url: string, { parse, tt }: Parser): Span[] => {
    let tokens: Token[];
    try { ({ tokens } = parse(code, false, false, false)); }
    catch (err) { throw new Error(`matbot: cannot parse remote module "${url}": ${(err as Error)?.message ?? err}`); }
    const text = (t: Token | undefined) => t === undefined ? undefined : code.slice(t.start, t.end);
    const isName = (t: Token | undefined, s: string) => t?.type === tt['name'] && text(t) === s;
    const isSpec = (t: Token | undefined) => t?.type === tt['string'];
    const spans: Span[] = [];
    const specAt = (t: Token) => spans.push({ kind: 'static', start: t.start, end: t.end, spec: code.slice(t.start + 1, t.end - 1) });
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!, next = tokens[i + 1];
      if (t.type === tt['_import']) {
        if (next?.type === tt['parenL']) spans.push({ kind: 'dynamic', start: t.start, end: next!.end });
        else if (isSpec(next)) specAt(next!);
        else {
          let j = i + 1;
          while (j < tokens.length && !(isName(tokens[j], 'from') && isSpec(tokens[j + 1]))) j++;
          if (j < tokens.length) specAt(tokens[j + 1]!);
        }
      } else if (t.type === tt['_export']) {
        let j = i + 1;
        if (tokens[j]?.type === tt['star']) { j++; if (tokens[j]?.type === tt['_as']) j += 2; }
        else if (tokens[j]?.type === tt['braceL']) { while (j < tokens.length && tokens[j]!.type !== tt['braceR']) j++; j++; }
        else continue;
        if (isName(tokens[j], 'from') && isSpec(tokens[j + 1])) specAt(tokens[j + 1]!);
      } else if (isName(t, 'import') && next?.type === tt['dot']
                 // sucrase's parser names the `import` of `import.meta` a plain name; `x.import.meta` is not it
                 && tokens[i - 1]?.type !== tt['dot'] && tokens[i - 1]?.type !== tt['questionDot']
                 && isName(tokens[i + 2], 'meta') && tokens[i + 3]?.type === tt['dot'] && isName(tokens[i + 4], 'url')) {
        spans.push({ kind: 'meta', start: t.start, end: tokens[i + 4]!.end });
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  };

  const target = (spec: string, base: string): string | null => {
    if (spec.startsWith('node:')) throw new Error(`remote plugin "${base}" imports the Node-only module "${spec}" and cannot run in the browser`);
    if (isRelative(spec) || (spec.startsWith('/') && !spec.startsWith('//'))) return new URL(spec, base).href;
    return null;
  };

  // By the URL asked for, and by the URL that answered: a redirect is the module that answered it.
  const byRequest = new Map<string, Promise<string>>();
  const byUrl     = new Map<string, Promise<string>>();
  const cached = (map: Map<string, Promise<string>>, key: string, make: () => Promise<string>): Promise<string> => {
    let p = map.get(key);
    if (p === undefined) { p = make(); map.set(key, p); p.catch(() => map.delete(key)); }
    return p;
  };
  const cycle = (url: string) => new Error(`matbot: import cycle in remote plugin at ${url}`);

  const loadModule = (absUrl: string, stack: readonly string[], sink: string[] | undefined): Promise<string> => {
    if (stack.includes(absUrl)) return Promise.reject(cycle(absUrl));
    return cached(byRequest, absUrl, async () => {
      let fetched = absUrl;
      let res = await fetch(fetched);
      // matbot source imports `./x.js` where the file served is `./x.ts`.
      if (!res.ok && absUrl.endsWith('.js')) { fetched = absUrl.slice(0, -3) + '.ts'; res = await fetch(fetched); }
      if (!res.ok) throw new Error(`matbot: failed to fetch "${absUrl}" (${res.status})`);
      const url = res.url || fetched;
      if (stack.includes(url)) throw cycle(url);
      const body = await res.text();
      return cached(byUrl, url, () => buildModule(url, body, [...stack, absUrl, url], sink));
    });
  };

  const buildModule = async (url: string, raw: string, stack: readonly string[], sink: string[] | undefined): Promise<string> => {
    const isTs = new URL(url).pathname.endsWith('.ts');
    if (isTs) sink?.push(raw);
    const code = isTs
      ? (await getTransform())(raw, { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true, filePath: url, preserveDynamicImport: true }).code
      : raw;
    let out = '', last = 0;
    for (const span of findImports(code, url, await getParser())) {
      let replacement: string | undefined;
      switch (span.kind) {
        case 'static': {
          const t = target(span.spec, url);
          if (t !== null) replacement = JSON.stringify(await loadModule(t, stack, sink));
          break;
        }
        // A computed import is resolved when it runs, against this module's URL.
        case 'dynamic': replacement = `globalThis.${IMPORT_HELPER}(${JSON.stringify(url)}, `; break;
        case 'meta':    replacement = JSON.stringify(url); break;
      }
      if (replacement === undefined) continue;
      out += code.slice(last, span.start) + replacement;
      last = span.end;
    }
    out += code.slice(last);
    return URL.createObjectURL(new Blob([out], { type: 'text/javascript' }));
  };

  let importWith: ((s: string, o: unknown) => Promise<unknown>) | undefined;
  (globalThis as Record<string, unknown>)[IMPORT_HELPER] = async (base: string, specifier: unknown, ...options: unknown[]) => {
    const spec = String(specifier);
    const t = target(spec, base);
    const real = t === null ? spec : await loadModule(t, [], undefined);
    if (options.length === 0) return import(/* @vite-ignore */ real);
    // `import(s, options)` is a syntax this file must not contain for the strippers that read it.
    importWith ??= new Function('s', 'o', 'return import(s, o)') as (s: string, o: unknown) => Promise<unknown>;
    return importWith(real, options[0]);
  };

  return {
    async load(specifier: string): Promise<RemotePlugin> {
      let absUrl = new URL(specifier, globalThis.location?.href ?? 'http://localhost/').href;
      let pkg: Record<string, unknown>;
      let pkgUrl: string;
      // A package directory or its manifest: its entry is what the manifest exports. Otherwise a module, and
      // the package it belongs to is the manifest beside it.
      if (absUrl.endsWith('/')) absUrl += 'package.json';
      if (absUrl.endsWith('/package.json')) {
        pkgUrl = absUrl;
        pkg = await fetchManifest(pkgUrl);
        const entry = resolveExportsEntry(pkg['exports']) ?? (pkg['module'] as string | undefined) ?? (pkg['main'] as string | undefined);
        if (entry === undefined) throw new Error(`matbot: "${pkgUrl}" has no exports["."], module, or main entry`);
        absUrl = new URL(entry, pkgUrl).href;
      } else {
        pkgUrl = new URL('./package.json', absUrl).href;
        pkg = await fetchManifest(pkgUrl);
      }
      const name = pkg['name'];
      if (typeof name !== 'string' || name === '') {
        throw new Error(`matbot: the package.json at "${pkgUrl}" has no "name": a plugin is a named package`);
      }
      const sources: string[] = [];
      const importSpec = await loadModule(absUrl, [], sources);
      const runtimes = runtimesOf(pkg);
      return { importSpec, name, sources, ...(runtimes !== undefined ? { runtimes } : {}) };
    },
  };
}

async function fetchManifest(url: string): Promise<Record<string, unknown>> {
  let res: Response | undefined;
  try { res = await fetch(url); } catch { res = undefined; }
  if (res?.ok !== true) {
    throw new Error(`matbot: no package.json at ${url}${res !== undefined ? ` (${res.status})` : ''}: a plugin is fetched as a package — point at its directory or its package.json`);
  }
  return JSON.parse(await res.text()) as Record<string, unknown>;
}
