import { CURRENT_RUNTIME, pluginKeyword, runtimesOf, withoutSearchText, type RemotePlugin, type RemotePlugins } from '@matatbread/matbot-plugin-api';

// Both are asked and what they find is put together, since nothing a registry answers says which kind it is.
// npmjs takes the first as the keyword and ignores `local`. verdaccio looks for each as words in the name and
// description (so a plugin's description ends with the first: `searchText`), and where npmjs has a package too
// it answers with npmjs's version of it, though it serves its own: `local` gets that one, and so it comes last.
const QUERIES    = [`text=keywords:${pluginKeyword(CURRENT_RUNTIME)}`, 'text=matbot&local=1'];
const PAGE_SIZE  = 250;      // the most npmjs answers with
const TIMEOUT_MS = 10_000;   // for the whole search

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A registry's URL as it can be fetched from and shown: `fetch` refuses one with credentials in it, quoting
 *  it, and a search's result names the registry to the model. */
export function registryBase(registry: string): string {
  const url = new URL(registry);
  url.username = url.password = '';
  return url.href.replace(/\/+$/, '');
}

/**
 * The plugins an npm registry has for this runtime, by their keywords, as its index describes them. No manifest
 * is read, which would be a request each: `add` reads the one it installs, and refuses what is not for here.
 * `base`: as {@link registryBase} gives it.
 */
export async function findRemotePlugins(base: string): Promise<RemotePlugins> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const answers = await Promise.allSettled(QUERIES.map(async query => {
    const res = await fetch(`${base}/-/v1/search?${query}&size=${PAGE_SIZE}`, { signal });
    if (!res.ok) throw new Error(`the npm registry ${base} answered its search with HTTP ${res.status}`);
    const body: unknown = await res.json();
    return isRec(body) && Array.isArray(body.objects) ? body.objects as unknown[] : [];
  }));
  // One refused is a query this registry does not take; both refused is no answer.
  const refused = answers.find(a => a.status === 'rejected');
  if (refused !== undefined && answers.every(a => a.status === 'rejected')) throw refused.reason;

  const plugins = new Map<string, RemotePlugin>();
  for (const o of answers.flatMap(a => a.status === 'fulfilled' ? a.value : [])) {
    const plugin = isRec(o) ? describe(o.package) : undefined;
    if (plugin !== undefined) plugins.set(plugin.name, plugin);
  }
  return { registry: base, plugins: [...plugins.values()].sort((a, b) => a.name < b.name ? -1 : 1) };
}

function describe(p: unknown): RemotePlugin | undefined {
  if (!isRec(p) || typeof p.name !== 'string') return undefined;
  const runtimes = runtimesOf(p);
  if (runtimes === undefined || !runtimes.includes(CURRENT_RUNTIME)) return undefined;
  // verdaccio gives a package of its own by its tags, with no version.
  const version  = p.version ?? (isRec(p['dist-tags']) ? p['dist-tags'].latest : undefined);
  const by       = isRec(p.publisher) ? p.publisher.username : undefined;
  return {
    name:        p.name,
    description: typeof p.description === 'string' ? withoutSearchText(p.description) : '',
    ...(typeof version === 'string' ? { version } : {}),
    matbotRuntime: runtimes,
    ...(typeof by === 'string' ? { publisher: by } : {}),
  };
}
