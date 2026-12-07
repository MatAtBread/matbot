// The entry point of a body's worker. Its one job before loading the runner's worker half: let this thread
// load matbot's packages, which are published as TypeScript source importing `./x.js` where the file on disk
// is `./x.ts`. The host's module hooks do that on the main thread, but they are registered in-thread
// (`registerHooks`) and a worker does not inherit them, and no plugin may import the host's.
//
// So the hooks here resolve as host-node's do, and LOAD by asking the main thread for the stripped source.
// Stripping here would start node's stripper in every worker, ~45ms before the first module; the main
// thread's is already running, and keeps what it stripped.
//
// Plain JavaScript, for the same reason as host-node's typescript-hooks.js: it is what makes TypeScript load.
import { registerHooks } from 'node:module';
import { syncRequest } from './sync-channel.js';

const isRequire = context => context.conditions?.includes('require') ?? false;
const TS_FILE   = /^file:[^?#]*\.[cm]?ts(?:[?#].*)?$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (isRequire(context) || !specifier.endsWith('.js')) return nextResolve(specifier, context);
    const ts = specifier.slice(0, -3) + '.ts';
    if (TS_FILE.test(context.parentURL ?? '')) {
      try { return nextResolve(ts, context); }
      catch { return nextResolve(specifier, context); }
    }
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
      try { return nextResolve(ts, context); }
      catch { throw e; }
    }
  },
  load(url, context, nextLoad) {
    if (isRequire(context) || !TS_FILE.test(url)) return nextLoad(url, context);
    return { format: 'module', source: syncRequest({ t: 'source', url }), shortCircuit: true };
  },
});

await import('./worker.ts');
