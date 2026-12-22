import { CURRENT_RUNTIME, type RemotePlugin, type RemotePlugins, type Runtime } from '@matatbread/matbot-plugin-api';

// Two queries, because neither is enough: `keywords:` is npmjs's own syntax, which verdaccio answers with
// nothing, and a free-text match on the name misses a plugin called something else.
const QUERIES   = ['keywords:matbot-plugin', 'matbot'];
const PAGE_SIZE = 250;   // the most npmjs answers with

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The plugins an npm registry has. Its search only names candidates: a proxying registry's index carries the
 * upstream's versions, and no index carries `matbotRuntime`. What a candidate is comes from its manifest.
 */
export async function findRemotePlugins(registry: string, signal?: AbortSignal): Promise<RemotePlugins> {
  const url = new URL(registry);
  // `fetch` refuses a URL with credentials in it, quoting it, and the result names the registry to the model.
  url.username = url.password = '';
  const base = url.href.replace(/\/+$/, '');

  const get = (path: string): Promise<Response> => fetch(`${base}/${path}`, signal !== undefined ? { signal } : {});

  const names = new Set<string>();
  for (const found of await Promise.all(QUERIES.map(async text => {
    const res = await get(`-/v1/search?text=${encodeURIComponent(text)}&size=${PAGE_SIZE}`);
    if (!res.ok) throw new Error(`the npm registry ${base} answered its search with HTTP ${res.status}`);
    const body: unknown = await res.json();
    return isRec(body) && Array.isArray(body.objects) ? body.objects as unknown[] : [];
  }))) {
    for (const o of found) if (isRec(o) && isRec(o.package) && typeof o.package.name === 'string') names.add(o.package.name);
  }

  const plugins: RemotePlugin[] = [];
  const unread:  string[] = [];
  await Promise.all([...names].map(async name => {
    try {
      const res = await get(`${name.replace('/', '%2f')}/latest`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const plugin = describe(name, await res.json());
      if (plugin !== undefined) plugins.push(plugin);
    } catch (e) {
      if (signal?.aborted === true) throw e;
      unread.push(name);
    }
  }));
  plugins.sort((a, b) => a.name < b.name ? -1 : 1);

  return {
    registry: base,
    // npmjs is browsed at another address; what else serves a registry for people serves it at its own.
    page: url.hostname === 'registry.npmjs.org' ? 'https://www.npmjs.com/search?q=keywords%3Amatbot-plugin' : `${base}/`,
    plugins,
    ...(unread.length > 0 ? { unread: unread.sort() } : {}),
  };
}

// `matbotRuntime` is what makes a package a plugin; the keyword is only how it is found.
function describe(name: string, manifest: unknown): RemotePlugin | undefined {
  if (!isRec(manifest) || !Array.isArray(manifest.matbotRuntime) || manifest.deprecated) return undefined;
  const runtimes = manifest.matbotRuntime.filter((r): r is Runtime => r === 'node' || r === 'browser');
  const peers    = isRec(manifest.peerDependencies) ? manifest.peerDependencies['@matatbread/matbot-plugin-api'] : undefined;
  const by       = isRec(manifest._npmUser) ? manifest._npmUser.name : undefined;
  return {
    name,
    version:       String(manifest.version),
    description:   typeof manifest.description === 'string' ? manifest.description : '',
    matbotRuntime: runtimes,
    runsHere:      runtimes.includes(CURRENT_RUNTIME),
    ...(typeof peers === 'string' ? { pluginApi: peers } : {}),
    ...(typeof by === 'string' ? { publisher: by } : {}),
  };
}
