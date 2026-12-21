// Assemble a single self-contained matbot.html.
//
// This is *not* a bundler: it transforms no code. It walks the static import graph from the
// bootstrap and the configured plugins, slurps each .ts file verbatim, and inlines them (plus the
// TypeScript compiler and the in-page loader) into one HTML file. All actual TS→JS stripping and
// module wiring happens in the browser at load time (see src/loader.js). The output runs from a
// file:// URL or any static host with no server, no build cache, and no network.

import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const localRequire = createRequire(import.meta.url);

// Build-time type stripper: sucrase (pure JS — no native binary, no postinstall, invisible to anyone
// installing matbot). Used per-module so each stays a separate module the import map wires up.
// disableESTransforms + keepUnusedImports ⇒ strip types ONLY: no down-levelling of `??`/`?.` (which
// sucrase otherwise rewrites to `_nullishCoalesce`/`_optionalChain` helpers) and no import elision, so
// the output is byte-for-byte the source minus type syntax — matching node's native stripper and the
// evergreen target the bundle already assumes.
const stripTypes = (src, filePath) =>
  localRequire('sucrase').transform(src, { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true, filePath, preserveDynamicImport: true }).code;

const here     = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const idOf   = (abs) => '/' + path.relative(repoRoot, abs).split(path.sep).join('/');
const absOf  = (id)  => path.join(repoRoot, id);

// exports["."] may be a string or a condition/subpath map — prefer import > default > first.
function resolveExportsEntry(value) {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return undefined;
  if ('.' in value) return resolveExportsEntry(value['.']);
  // This builder only ever produces browser bundles, so a `browser` condition always wins — that is
  // how a dual-runtime package (e.g. frontend/web) routes us to its browser entry while Node keeps
  // resolving `import`/`node` to its server entry.
  for (const key of ['browser', 'import', 'default', ...Object.keys(value)]) {
    if (key in value) return resolveExportsEntry(value[key]);
  }
  return undefined;
}

// Scan workspace package roots (mirrors pnpm-workspace.yaml globs) → { specifier: entryModuleId }.
// Only `plugins` is discovered dynamically; `core` and `plugin-api` are built-in singletons added
// directly, and `apps` is the bundle itself (the root is passed in as an explicit id, not by name).
// Each package contributes its bare name (exports ".") AND every subpath export (e.g. core's
// "./storage-base" → "@matatbread/matbot-core/storage-base"), so the resolver follows a subpath
// import the same way it follows a top-level one.
async function buildNameMap() {
  const dirsAt = async (rel) => {
    try { return (await readdir(path.join(repoRoot, rel), { withFileTypes: true }))
      .filter(d => d.isDirectory()).map(d => path.join(rel, d.name)); }
    catch { return []; }
  };
  const plugins1 = await dirsAt('plugins');
  const plugins2 = (await Promise.all(plugins1.map(d => dirsAt(d)))).flat();
  const roots = ['core', 'plugin-api', ...plugins1, ...plugins2];

  const map = {};
  for (const rel of roots) {
    try {
      const pkg = JSON.parse(await readFile(path.join(repoRoot, rel, 'package.json'), 'utf8'));
      if (!pkg.name) continue;
      const exp = pkg.exports;
      const entries = (typeof exp === 'object' && exp !== null && !Array.isArray(exp)
                       && Object.keys(exp).some(k => k.startsWith('.')))
        ? Object.entries(exp)
        : [['.', exp]];
      for (const [sub, val] of entries) {
        const entry = resolveExportsEntry(val);
        if (typeof entry !== 'string') continue;
        const spec = sub === '.' ? pkg.name : pkg.name + sub.slice(1);
        map[spec] = idOf(path.join(repoRoot, rel, entry));
      }
    } catch { /* no/invalid package.json */ }
  }
  return map;
}

// A config plugin/provider path ("plugins/http") → its entry module id.
async function entryForPath(rel) {
  const dir = path.join(repoRoot, rel);
  const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
  const entry = resolveExportsEntry(pkg.exports);
  if (typeof entry !== 'string') throw new Error(`No exports["."] for ${rel}`);
  const runtimes = Array.isArray(pkg.matbotRuntime)
    ? pkg.matbotRuntime.filter(r => r === 'node' || r === 'browser')
    : undefined;
  return { id: idOf(path.join(dir, entry)), name: pkg.name ?? rel, runtimes, description: pkg.description, version: pkg.version };
}

const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\1/g;
const isRelative = (s) => s.startsWith('./') || s.startsWith('../');

function resolveRel(importerId, spec, sources) {
  const dir   = importerId.slice(0, importerId.lastIndexOf('/'));
  const parts = (dir + '/' + spec).split('/');
  const out   = [];
  for (const p of parts) { if (p === '' || p === '.') continue; if (p === '..') out.pop(); else out.push(p); }
  let id = '/' + out.join('/');
  if (sources[id] === undefined && id.endsWith('.js')) {
    const tsId = id.slice(0, -3) + '.ts';
    return tsId;
  }
  return id;
}

async function collect(rootIds, nameMap) {
  const sources = {};
  const usedNames = {};
  const queue = [...rootIds];
  const seen = new Set();

  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);

    let src;
    try { src = await readFile(absOf(id), 'utf8'); }
    catch { console.warn(`[assemble] missing source: ${id}`); continue; }
    sources[id] = src;

    for (const m of src.matchAll(SPEC_RE)) {
      const spec = m[2];
      if (isRelative(spec)) {
        queue.push(resolveRel(id, spec, sources));
      } else if (nameMap[spec] !== undefined) {
        usedNames[spec] = nameMap[spec];
        queue.push(nameMap[spec]);
      } else if (!spec.startsWith('node:') && !spec.includes(' ') && /^[@a-z]/.test(spec)) {
        // A bare specifier that isn't a workspace package — shouldn't happen in the browser graph.
        console.warn(`[assemble] unknown bare import "${spec}" (from ${id}) — not inlined.`);
      }
    }
  }
  return { sources, usedNames };
}

// Escape `</script` so an inlined <script> body cannot be terminated early. For the JSON payload this
// is loss-free (\/ is a valid JSON escape that parses back to /); for JS bodies it is the standard hack.
const guard = (s) => s.replace(/<\/(script)/gi, '<\\/$1');

async function main() {
  const args = process.argv.slice(2);
  const outAt = args.indexOf('--out-dir');
  const outDirArg = outAt >= 0 ? args.splice(outAt, 2)[1] : undefined;
  const configFile = args[0] ?? 'matbot.web.json';
  const config = JSON.parse(await readFile(path.join(here, configFile), 'utf8'));
  const outputName = config.output ?? 'matbot.html';
  const nameMap = await buildNameMap();

  const bootstrapId = idOf(path.join(here, 'src/bootstrap.ts'));

  // Resolve config plugin + provider paths to entry ids; build synthetic specifiers and name map.
  const SYN = (id) => 'mbmod:' + id;
  const specNames = {};
  // spec → declared matbotRuntime; the browser resolver reads this so the loader can skip a
  // node-only plugin before importing it (the build-time analogue of walking package.json on node).
  const specRuntimes = {};
  // spec → package.json version; the browser resolver reads this to stamp plugin.version (the
  // build-time analogue of walking package.json on node).
  const specVersions = {};
  const rootIds = [bootstrapId];

  const pluginSpecs = [];
  for (const rel of config.plugins) {
    const { id, name, runtimes, version } = await entryForPath(rel);
    if (runtimes !== undefined && !runtimes.includes('browser')) {
      console.warn(`[matbot] assemble: plugin "${rel}" declares matbotRuntime [${runtimes.join(', ')}] — it cannot run in the browser; baking it anyway, but it will be skipped at boot.`);
    }
    rootIds.push(id);
    const spec = SYN(id);
    pluginSpecs.push(spec);
    specNames[spec] = name;
    if (runtimes !== undefined) specRuntimes[spec] = runtimes;
    if (version  !== undefined) specVersions[spec] = version;
  }

  const providers = {};
  for (const [pname, cfg] of Object.entries(config.providers ?? {})) {
    // An alias names another entry and loads nothing; the registry checks its target at boot.
    if (cfg.alias !== undefined) { providers[pname] = { alias: cfg.alias }; continue; }
    const { id, name, runtimes, version } = await entryForPath(cfg.module);
    rootIds.push(id);
    const spec = SYN(id);
    specNames[spec] = name;
    if (runtimes !== undefined) specRuntimes[spec] = runtimes;
    if (version  !== undefined) specVersions[spec] = version;
    providers[pname] = { ...cfg, module: spec };
  }

  // Baked-but-idle plugins: inlined as graph roots (so their modules + import-map entries exist) but
  // NOT added to pluginSpecs, so they don't auto-load at boot. They're offered via the browser
  // `plugin` tool's discover and loaded on demand BY PACKAGE NAME — which, being baked, resolves
  // through the import map with no network and persists across reloads (no ephemeral blob/path).
  const bundledSpecs = [];
  const availablePlugins = [];
  for (const rel of config.bundledPlugins ?? []) {
    const { id, name, runtimes, description, version } = await entryForPath(rel);
    if (runtimes !== undefined && !runtimes.includes('browser')) {
      console.warn(`[matbot] assemble: bundled plugin "${rel}" declares matbotRuntime [${runtimes.join(', ')}] — it cannot run in the browser; baking it anyway, but it will fail to load.`);
    }
    rootIds.push(id);
    const spec = SYN(id);
    bundledSpecs.push(spec);
    specNames[spec] = name;
    // Bundled plugins load by package name (availablePlugins[].specifier = name), so key the runtimes and
    // version by name too — that's the specifier the resolver will be asked about, and a plugin whose
    // runtimes the resolver cannot find is refused as undeclared.
    if (runtimes !== undefined) { specRuntimes[spec] = runtimes; specRuntimes[name] = runtimes; }
    if (version  !== undefined) { specVersions[spec] = version;  specVersions[name] = version;  }
    availablePlugins.push({
      name,
      specifier: name,                 // load by package name → import map → baked blob → persists
      ...(runtimes    !== undefined ? { matbotRuntime: runtimes } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  }

  // Adapter types the startup wizard offers. Inlined as graph roots so a wizard-configured provider's
  // module is present even though no baked provider references it.
  const availableProviders = [];
  const availableProviderSpecs = [];
  for (const pm of config.providerModules ?? []) {
    const { id, name, runtimes, version } = await entryForPath(pm.module);
    rootIds.push(id);
    const spec = SYN(id);
    availableProviderSpecs.push(spec);
    specNames[spec] = name;
    if (runtimes !== undefined) { specRuntimes[spec] = runtimes; specRuntimes[name] = runtimes; }
    if (version  !== undefined) { specVersions[spec] = version;  specVersions[name] = version;  }
    availableProviders.push({
      label: pm.label ?? name,
      // Offer (and therefore persist) the PACKAGE NAME, not the synthetic mbmod id — exactly as
      // availablePlugins[].specifier does. The wizard writes this straight into localStorage /
      // Drive, so it must survive a rebuild: a package name resolves through the import map on every
      // build, whereas a synthetic `mbmod:/…` id is build-specific and goes dead across rebuilds
      // (a stale one imported verbatim is the `mbmod:` CORS/ERR_FAILED boot failure). The module is
      // still baked as a graph root above; only what we hand the wizard changes.
      module: name,
      ...(pm.endpointHint  !== undefined ? { endpointHint:  pm.endpointHint  } : {}),
      ...(pm.modelHint     !== undefined ? { modelHint:     pm.modelHint     } : {}),
      ...(pm.selfContained !== undefined ? { selfContained: pm.selfContained } : {}),
    });
  }

  const { sources: rawSources, usedNames } = await collect(rootIds, nameMap);

  // Strip types at BUILD time so the browser loads ready-to-run JS and boots instantly (no in-page
  // stripping of 55 modules). Runtime remote-plugin loading lazy-loads sucrase from a CDN instead.
  const sources = {};
  for (const [id, src] of Object.entries(rawSources)) sources[id] = stripTypes(src, id);

  // packageEntries: every workspace package whose entry was pulled into the graph (so the import map
  // can map its bare name → blob), plus the ones referenced by config even if only dynamically. Provider
  // adapters (availableProviderSpecs) are pulled in as graph ROOTS, not by a bare-name import, so they
  // never land in usedNames — they must be added here by name, or a provider persisted/loaded BY PACKAGE
  // NAME (the durable form the wizard now writes) fails to resolve at import time. Same rationale as the
  // bundled plugins beside them.
  const packageEntries = { ...usedNames };
  for (const spec of [...pluginSpecs, ...bundledSpecs, ...availableProviderSpecs, ...Object.values(providers).flatMap(p => p.module !== undefined ? [p.module] : [])]) {
    const id = spec.slice('mbmod:'.length);
    const name = specNames[spec];
    if (name) packageEntries[name] = id;
  }

  // A baked module is importable by BOTH its synthetic id (specNames above) and its package name
  // (via the import map). identify() must resolve either to the canonical name — otherwise loading a
  // bundled plugin BY PACKAGE NAME (availablePlugins[].specifier) misses specNames and the resolver
  // falls back to path-munging, which strips the @scope and yields a naked, node-divergent name.
  for (const name of Object.keys(packageEntries)) specNames[name] ??= name;

  // Raw UI assets (e.g. the web frontend's index.html scaffold + app.js) baked verbatim for an
  // in-process frontend to inject. NOT type-stripped — they're already HTML/JS; the whole payload is
  // guarded against `</script>` below, which covers any inside these strings.
  const assets = {};
  for (const [key, rel] of Object.entries(config.assets ?? {})) {
    assets[key] = await readFile(path.join(repoRoot, rel), 'utf8');
  }

  // The web-bundle's own package version → reported by about_matbot as the harness version.
  const harnessVersion = JSON.parse(await readFile(path.join(here, 'package.json'), 'utf8')).version;

  // Per-tool wire contracts ({ params, result }) baked in, because a ToolContracts augmentation is
  // type-only and vanishes once stripped — the browser ToolTypeIndex folds these into built-in tools'
  // wire descriptions exactly as node does.
  //
  // WHICH tools comes from the RAW source of the baked graph (the compiler-free scanner the browser also
  // runs over http-fetched plugins at runtime), so the set matches what actually loads in this bundle.
  // The TEXT comes from the node compiler, which is available here at build time and is what node itself
  // uses — the regex scanner cannot expand a named shape (`ProviderListResult`) to its fields, and a
  // browser that showed the model a bare name where node shows the structure would be the very
  // node/browser divergence this bake exists to remove. Regex text is the fallback for anything the
  // compiler pass didn't produce.
  let toolContracts = {};
  try {
    // The CLI's resolve hook, registered before anything in this pass is imported and not at the top of
    // this file: it remaps `*.js` specifiers onto the `*.ts` files matbot actually ships, which node's
    // native stripper does not do. Each module here once had only type-only imports, therefore erased,
    // so the missing hook stayed invisible until one grew a real import — build-dts.ts first, then
    // tool-types.ts (`contractArms`). Reusing register.js rather than registering host-node's hooks directly
    // keeps its `exclude` plumbing in one place.
    await import('../../apps/cli/register.js');
    const { extractToolContracts, collectContractAliases } = await import('../../plugins/browser/src/tool-types.ts');
    // Two passes: a tool whose contract is shared between the node and browser implementations names an
    // arm-union declared in plugin-api (see plugin-api/src/types/builtin-tools.ts), so the alias must be
    // in hand before the file that uses it is scanned — and import order does not guarantee that.
    const aliases = {};
    for (const src of Object.values(rawSources)) Object.assign(aliases, collectContractAliases(src));
    for (const src of Object.values(rawSources)) Object.assign(toolContracts, extractToolContracts(src, aliases));

    const { buildMatbotToolsDts } = await import('../../plugins/tool-types/src/build-dts.ts');
    // Described for the browser: the bundle's own plugins (webllm, google-drive's `managedBy`) are in, and
    // a node-only declaration of a shared shape is out.
    const compiled = (await buildMatbotToolsDts(repoRoot, undefined, undefined, undefined, 'browser'))?.contracts ?? {};
    let upgraded = 0;
    for (const name of Object.keys(toolContracts)) {
      if (compiled[name] === undefined) continue;
      toolContracts[name] = compiled[name];
      upgraded++;
    }
    console.log(`[assemble] baked ${Object.keys(toolContracts).length} tool contracts (${upgraded} from the compiler)`);
  } catch (e) {
    // A missing TypeScript compiler is an environment this bake tolerates — the regex scanner above has
    // already produced call shapes, and an install without the compiler can still assemble. ANY OTHER
    // failure is a bug in this pass, and warning about it shipped a bundle whose contracts had quietly
    // fallen back to `toolContract`-string tools only: nothing was red, and the loss was visible only
    // to whoever diffed the output. So the tolerated case stays a warning and the rest fails the build.
    const missingCompiler = e?.code === 'ERR_MODULE_NOT_FOUND' && /(package|module) 'typescript'/.test(e?.message ?? '');
    if (!missingCompiler) {
      throw new Error(`[assemble] tool-contract extraction failed — the browser bundle would ship with source-derived contracts missing: ${e?.message ?? e}`, { cause: e });
    }
    console.warn(`[assemble] no TypeScript compiler available (${e.message}) — browser TS contracts limited to toolContract-string tools.`);
  }

  const payload = {
    sources,
    packageEntries,
    entry: bootstrapId,
    specNames,
    specRuntimes,
    specVersions,
    ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    toolContracts,
    assets,
    config: {
      plugins:   pluginSpecs,
      providers,
      availableProviders,
      availablePlugins,
      ...(config.defaultProvider ? { defaultProvider: config.defaultProvider } : {}),
      // Install defaults for plugins' own settings, keyed by plugin package name — `default_settings:`
      // in matbot.yaml, baked. Passed through verbatim: matbot does not interpret a setting's value.
      ...(config.defaultSettings ? { defaultSettings: config.defaultSettings } : {}),
    },
  };

  const loader   = await readFile(path.join(here, 'src/loader.js'), 'utf8');
  const template = await readFile(path.join(here, 'index.template.html'), 'utf8');

  const moduleCount = Object.keys(sources).length;
  const html = template
    .replace('%%PAYLOAD%%',  () => guard(JSON.stringify(payload, null, 2)))
    .replace('%%LOADER%%',   () => guard(loader))
    .replace(/%%MODULE_COUNT%%/g, String(moduleCount));

  // `--out-dir` lets publish.mjs assemble somewhere else and compare with the committed dist/.
  const outDir = outDirArg ? path.resolve(outDirArg) : path.join(here, 'dist');
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, outputName);
  await writeFile(outFile, html, 'utf8');

  const bytes = Buffer.byteLength(html, 'utf8');
  console.log(`[assemble] ${moduleCount} modules, ${Object.keys(packageEntries).length} packages → ${outFile} (${(bytes / 1e6).toFixed(1)} MB)`);
}

main().catch(e => { console.error(e); process.exit(1); });
