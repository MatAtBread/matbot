// Assemble a single self-contained matbot.html.
//
// This is *not* a bundler: it walks the static import graph from the bootstrap and the configured
// plugins, strips each module's types, and inlines them with host-web's page loader into one HTML file,
// where the loader wires them up as modules (host-web/src/page-loader.js) and src/loader.js boots. The
// output runs from a file:// URL or any static host with no server, no build cache, and no network.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runtimesOf } from '../../plugin-api/src/runtimes.ts';
// The module collection and type stripping are host-web's, which builds the plain page script from them.
import { buildNameMap, collect, entryForPath, idOf, pageLoader, repoRoot, stripTypes } from '@matatbread/matbot-host-web/build';

const here = path.dirname(fileURLToPath(import.meta.url));

const guard = (s) => s.replace(/<\/(script)/gi, '<\\/$1');

const TOOL_TYPE_INDEX = '@matatbread/matbot-tool-types-browser';

// Module id → the name of the plugin whose package holds it, or the ToolTypeIndex plugin's for a package
// that is not a plugin.
async function packageOwners(ids) {
  const byDir = new Map();
  const ownerAt = async (dir) => {
    if (byDir.has(dir)) return byDir.get(dir);
    let owner;
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
      owner = runtimesOf(pkg) !== undefined ? pkg.name : TOOL_TYPE_INDEX;
    } catch {
      const up = path.dirname(dir);
      owner = up === dir ? TOOL_TYPE_INDEX : await ownerAt(up);
    }
    byDir.set(dir, owner);
    return owner;
  };
  const owners = new Map();
  for (const id of ids) owners.set(id, await ownerAt(path.dirname(path.join(repoRoot, id))));
  return id => owners.get(id);
}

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
  // spec → declared runtimes; the browser resolver reads this so the loader can skip a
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
      console.warn(`[matbot] assemble: plugin "${rel}" runs on [${runtimes.join(', ')}] — it cannot run in the browser; baking it anyway, but it will be skipped at boot.`);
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
      console.warn(`[matbot] assemble: bundled plugin "${rel}" runs on [${runtimes.join(', ')}] — it cannot run in the browser; baking it anyway, but it will fail to load.`);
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
  for (const [id, src] of Object.entries(rawSources)) sources[id] = id.endsWith('.ts') ? stripTypes(src, id) : src;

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

  // Each plugin's tool contracts ({ params, result } by tool name), baked in because a ToolContracts
  // augmentation is type-only and vanishes once stripped. host-web stamps them on the plugin as it loads
  // it (`MatbotPlugin.toolContracts`), where the browser ToolTypeIndex plugin reads them.
  //
  // WHICH tools comes from the RAW source of the baked graph (the compiler-free scanner host-web also
  // runs over a fetched plugin), each module's contracts going to the plugin whose package holds it. A
  // module of a package that is not a plugin (plugin-api's declarations of core's own tools, a `-types`
  // package) goes to the ToolTypeIndex plugin, the one plugin that reads contracts it does not own.
  // The TEXT comes from the node compiler, which is available here at build time and is what node itself
  // uses — the regex scanner cannot expand a named shape (`ProviderListResult`) to its fields, and a
  // browser that showed the model a bare name where node shows the structure would be the very
  // node/browser divergence this bake exists to remove. Regex text is the fallback for anything the
  // compiler pass didn't produce.
  const pluginContracts = {};
  try {
    // The CLI's resolve hook, registered before anything in this pass is imported and not at the top of
    // this file: it remaps `*.js` specifiers onto the `*.ts` files matbot actually ships, which node's
    // native stripper does not do. Each module here once had only type-only imports, therefore erased,
    // so the missing hook stayed invisible until one grew a real import — build-dts.ts first, then
    // tool-types.ts (`contractArms`). Reusing register.js rather than registering host-node's hooks directly
    // keeps its `exclude` plumbing in one place.
    await import('../../apps/cli/register.js');
    const { extractToolContracts, collectContractAliases } = await import('../../host-web/src/contracts.ts');
    // Two passes: a tool whose contract is shared between the node and browser implementations names an
    // arm-union declared in plugin-api (see plugin-api/src/types/builtin-tools.ts), so the alias must be
    // in hand before the file that uses it is scanned — and import order does not guarantee that.
    const aliases = {};
    for (const src of Object.values(rawSources)) Object.assign(aliases, collectContractAliases(src));
    const ownerOf = await packageOwners(Object.keys(rawSources));
    for (const [id, src] of Object.entries(rawSources)) {
      const found = extractToolContracts(src, aliases);
      if (Object.keys(found).length > 0) Object.assign(pluginContracts[ownerOf(id)] ??= {}, found);
    }

    const { buildMatbotToolsDts } = await import('../../plugins/tool-types/src/build-dts.ts');
    // Described for the browser: the bundle's own plugins (webllm, google-drive's `managedBy`) are in, and
    // a node-only declaration of a shared shape is out.
    const compiled = (await buildMatbotToolsDts(repoRoot, undefined, undefined, undefined, 'browser'))?.contracts ?? {};
    let baked = 0, upgraded = 0;
    for (const contracts of Object.values(pluginContracts)) {
      for (const name of Object.keys(contracts)) {
        baked++;
        if (compiled[name] === undefined) continue;
        contracts[name] = compiled[name];
        upgraded++;
      }
    }
    console.log(`[assemble] baked ${baked} tool contracts across ${Object.keys(pluginContracts).length} plugins (${upgraded} from the compiler)`);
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
    pluginContracts,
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

  const loader   = await pageLoader() + '\n' + await readFile(path.join(here, 'src/loader.js'), 'utf8');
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
