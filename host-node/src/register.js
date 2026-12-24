// `node --import @matatbread/matbot-host-node/register app.ts` — what an application needs before it can
// import matbot's packages, which are published as TypeScript source (typescript-hooks.js), import a plugin
// fetched over http (fetch/fetch-hooks.js, idle until something is fetched), give every plugin the one
// plugin-api (singleton-hooks.js), and reload a plugin whole rather than only its entry module
// (freshness-hooks.js).
//
// In-thread, through `registerHooks()`: `register()` runs hooks on a thread of their own, which since Node
// 24.12 costs a round trip for every resolve and load, and is deprecated (DEP0205). The hooks registered
// last run first, so freshness sits on top and stamps what the layers beneath it resolved.
import { registerHooks } from 'node:module';
import { typescriptHooks } from './typescript-hooks.js';
import { fetchHooks } from './fetch/fetch-hooks.js';
import { singletonHooks } from './singleton-hooks.js';
import { freshnessHooks } from './freshness-hooks.js';

// stripTypeScriptTypes is still flagged experimental, so it warns the first time it runs — on every launch,
// and about nothing the application can act on. Only that warning is dropped.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const message = typeof warning === 'string' ? warning : warning?.message ?? '';
  if (/stripTypeScriptTypes/.test(message)) return;
  return emitWarning(warning, ...args);
};

registerHooks(typescriptHooks());
registerHooks(fetchHooks());
registerHooks(singletonHooks());
registerHooks(freshnessHooks());
