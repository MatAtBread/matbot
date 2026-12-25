import { runtimesOf, withoutSearchText, UNDECLARED_PLUGIN, type ExtraPlugins, type PluginInstall, type PluginRefetch, type ToolContext } from '@matatbread/matbot-plugin-api';
import { readFile, writeFile, rm, access } from 'node:fs/promises';
import { fileURLToPath }    from 'node:url';
import path                 from 'node:path';
import { classifySpecifier, fetchRemoteManifest, canonicalLocalSpecifier, materializeRemote, releaseRemote,
         restoreRemote, discardRestore, mirrorPath, type RemoteManifest } from '@matatbread/matbot-host-node/fetch';
import { planProvision, applyProvision, discardProvision, removeProvisioned, localProvision, registryManifest, npmRegistry,
         planRemoteProvision, applyRemoteProvision, discardRemoteProvision, runCommand, detectPackageManager, addFlags,
         type ProvisionPlan } from '@matatbread/matbot-host-node/fetch';
import { writeInstallRecord, readInstallRecord, dropInstallRecord, declaredDependencies, isPackageName,
         type InstallRecord } from './install-record.js';
import { readPluginsList, addPluginEntry, removePluginEntry, otherRemotes } from './config-entries.js';
import { fingerprintDir, loadedFingerprint, pluginFingerprint, forgetLoaded } from '@matatbread/matbot-host-node/fetch';
import { APP_DIR } from '../banner.js';
import { findDuplicateSingletons, readPluginMeta } from '@matatbread/matbot-host-node';
import { discoverPlugins } from './discover.js';

/**
 * The CLI's plugins for core's `plugin` tool: the list is matbot.yaml's `plugins:`, and a plugin is put in place
 * by the three routes below. What `add` changes in the project is recorded (install-record.ts), so `remove`
 * offers back exactly that and nothing the project already had.
 */
export function cliPlugins(configPath: string): ExtraPlugins {
  const projectDir = path.dirname(configPath);
  const dotPlugins = path.join(projectDir, '.plugins');
  const config     = path.basename(configPath);

  return {
    list: () => readPluginsList(configPath),
    async add(specifier) { await addPluginEntry(configPath, specifier); },
    async remove(specifier) {
      if (!await removePluginEntry(configPath, specifier)) throw new Error(`Failed to remove "${specifier}" from ${config}.`);
      forgetLoaded(specifier);
    },
    // The CLI's own layout: a project with a `plugins/` directory, as this monorepo is, and the `.plugins/`
    // cache. An embedder with another layout supplies its own, or none.
    discover: () => discoverPlugins(configPath),
    registry: () => npmRegistry(projectDir),
    install: specifier => prepareInstall(specifier, configPath),
    uninstall: (specifier, ctx) => uninstall(specifier, configPath, ctx),
    refetch: specifier => prepareRefetch(specifier, projectDir, dotPlugins),
    async codeChanged(specifier) {
      const before = loadedFingerprint(specifier);
      if (before === undefined) return undefined;
      const [was, is] = await Promise.all([before, pluginFingerprint(specifier, projectDir)]);
      // Code no digest could be taken of counts as changed.
      return was === undefined || was !== is;
    },
    explain(specifier, e) {
      const missing = /^(https?:|github:)/.test(specifier) ? missingPackageOf(e) : undefined;
      if (missing === undefined) return undefined;
      // Everything its package.json declares as a registry dependency was installed before the load, so an
      // import that resolves nowhere is one it never declared. Said plainly, rather than as the raw
      // module-not-found, which sends the model hunting for name variations.
      const fromNpm = missing.startsWith('@matatbread/')
        ? `Installing it from npm is simplest — \`${missing}\` — because npm resolves ITS dependencies too.`
        : `Install \`${missing}\` (e.g. from npm) alongside matbot so it is present, or ask the plugin's author to declare it.`;
      return `"${specifier}" was fetched, but it imports "${missing}", which nothing here provides: its package.json does ` +
             `not declare it as a registry dependency, so it was not installed with it. ${fromNpm} Then "${specifier}" ` +
             `activates (it has been left in ${config}). Do not retry name variations — the dependency is genuinely missing, not misnamed.`;
    },
    async listDetails(loaded) {
      // A second copy of a singleton is survivable by design, which is exactly why nothing else would mention it.
      const duplicateSingletons = findDuplicateSingletons({ configDir: projectDir, appDir: APP_DIR, plugins: loaded });
      return duplicateSingletons.length > 0 ? { duplicateSingletons } : {};
    },
    description: DESCRIPTION,
  };
}

const DESCRIPTION =
  'On this host the configured plugins are matbot.yaml\'s `plugins:`. `discover_local` lists what the project\'s ' +
  '`plugins/` directory and the `.plugins/` cache hold (each with its source, and `configuredVia` where a config ' +
  'section already names it): use it to find an exact specifier. ' +
  'A `specifier` for add takes exactly one of THREE routes — local, npm, or http — each a set of spellings for ' +
  'the same mechanism. Pass a concrete string, not a fuzzy name. If the user gives you a specifier, pass it ' +
  'through VERBATIM — never reformat it (especially a github: one):\n' +
  '```ts\n' +
  'type Specifier =\n' +
  '  // LOCAL — anything the disk already answers, PREFERRED over the registry. A path (resolved\n' +
  '  //   against the project dir; a package.json MUST exist at/above it — the leading "./" is\n' +
  '  //   optional), or a bare package NAME that a local package declares.\n' +
  '  | "./<dir>" | "../<dir>" | "/<abs-dir>" | "file:///<abs-dir>" | "<dir>/<subdir>"\n' +
  '  | "<name>" | "@<scope>/<name>"            // when a local package declares that name\n' +
  '  // NPM — a package NAME nothing local claims (the registry, via your .npmrc). Its manifest is\n' +
  '  //   read first and must have the keyword "matbot-plugin-node". NAME ONLY: a "@<version>", a\n' +
  '  //   .tgz or a git URL is refused — the user installs it with their package manager, then you\n' +
  '  //   add it by name. "npm:<name>" asks for the same; refused if something local also answers.\n' +
  '  | "<name>" | "@<scope>/<name>" | "npm:<name>" | "npm:@<scope>/<name>"\n' +
  '  // HTTP — raw source, fetched & cached into .plugins/. MUST resolve a package.json: the URL is\n' +
  '  //   one, OR points at a directory containing one, OR is a code entry with one as its DIRECT\n' +
  '  //   SIBLING. "github:" is shorthand for this route; its "#<ref>" comes LAST, after "/<subdir>".\n' +
  '  | "https://<host>/<path>/" | "https://<host>/<path>/package.json" | "https://<host>/<path>/<entry>.ts"\n' +
  '  | "github:<owner>/<repo>" | "github:<owner>/<repo>/<subdir>" | "github:<owner>/<repo>/<subdir>#<ref>";\n' +
  '```\n' +
  'DEPENDENCIES are installed with the plugin, and listed in the approval:\n' +
  '  • An npm name installs through the package manager, which resolves the full tree.\n' +
  '  • A local plugin whose directory has no node_modules and no lockfile installs the `dependencies` its ' +
  'package.json declares. One the author installed into is used as it is when complete, and otherwise refused, ' +
  'naming what is missing — tell the user, do not install into it yourself. workspace:/catalog:/link:/file: ' +
  'ranges are left alone.\n' +
  '  • An http plugin installs the `dependencies` it declares into its cache directory; a refresh that brings a ' +
  'new one asks before loading it. A BARE import it does not declare means the host\'s own copy. An import that ' +
  'resolves nowhere is a genuine unmet dependency — do not retry name variations. ESM only on this route.\n\n' +
  'What `add` RECORDS is the package **name** whenever that name resolves to the same place, so adding ' +
  '"./plugins/foo" configures "@scope/foo". `remove` deletes an http plugin\'s cached copy, and offers back what ' +
  '`add` changed in the PROJECT — an npm package it installed, the node_modules and lockfile it created — and ' +
  'only that.';

// ── add ──────────────────────────────────────────────────────────────────────────────────────────────

// Everything that can refuse is decided here, before anyone is asked and before anything is written: which
// package this is, under which name, and what installing it would bring.
async function prepareInstall(specifier: string, configPath: string): Promise<PluginInstall> {
  const projectDir = path.dirname(configPath);
  const dotPlugins = path.join(projectDir, '.plugins');
  const config     = path.basename(configPath);

  // Grounded in what is on disk (a stat), not the string's shape: a bare `plugins/foo` is local iff it exists.
  const classified = await classifySpecifier(specifier, projectDir);
  if (classified.kind === 'missing-path') {
    return { refused: `"${specifier}" looks like a local path but no package.json was found at "${classified.resolved}" ` +
                      `or any parent directory. Check the path, or pass an npm name, URL, or github: specifier.` };
  }

  let description: string | undefined;
  let name: string | undefined;
  let entry = specifier;
  let remoteManifest: RemoteManifest | undefined;

  // A remote plugin's package.json is read before any of its code is downloaded or run, so a stray URL is
  // refused unfetched.
  if (classified.kind === 'http') {
    try {
      remoteManifest = await fetchRemoteManifest(specifier, dotPlugins, /* live */ true);
    } catch (e) {
      return { refused: `Could not install "${specifier}": ${e instanceof Error ? e.message : String(e)}.` };
    }
    const refusal = runtimeRefusal(specifier, remoteManifest.runtimes);
    if (refusal !== undefined) return { refused: refusal };
    const d = remoteManifest.pkg['description'];
    if (typeof d === 'string') description = d;
    if (typeof remoteManifest.pkg['name'] === 'string') name = remoteManifest.pkg['name'];
  }

  // The npm route installs a PLUGIN by its package name, reading its manifest first — the copy installed if
  // there is one, else the registry's. A version, a tarball or a git URL is refused: which copy the project
  // carries is its own decision, made with its own package manager.
  let packageManager: string | undefined;
  let needsManifest = false;
  let checkedVersion: string | undefined;
  if (classified.kind === 'npm') {
    const pkg = classified.spec;
    if (!isPackageName(pkg)) return { refused: notAPackageName(specifier, pkg) };
    // The entry recorded is the bare name, so with `npm:` forcing past something local that answers to it,
    // the next start would load that instead.
    if (specifier !== pkg && (await classifySpecifier(pkg, projectDir)).kind !== 'npm') {
      return { refused:
        `Not installing "${pkg}": something in this project also answers to that name (a directory, or a local ` +
        `package declaring it), and the entry recorded in ${config} is the name — so the next start would load ` +
        `that instead of the installed package. Rename or move the local one, or add it by its path if it is the ` +
        `one you mean. Nothing was changed.` };
    }
    let manifest: Record<string, unknown>;
    const installedAt = await installedPackageDir(pkg, projectDir);
    if (installedAt !== undefined) {
      try {
        manifest = JSON.parse(await readFile(path.join(installedAt, 'package.json'), 'utf8')) as Record<string, unknown>;
      } catch (e) {
        return { refused: `Could not read the installed "${pkg}" at ${installedAt}: ${e instanceof Error ? e.message : String(e)}.` };
      }
    } else {
      // Installing writes the project's package.json, so there has to be one here: without it the package
      // manager writes whichever an enclosing directory has. `apply` makes it, once approved.
      const before = await declaredDependencies(projectDir);
      needsManifest = before === undefined;
      if (needsManifest && await exists(path.join(projectDir, 'package.json'))) {
        return { refused:
          `Not installing "${pkg}": the package.json in ${projectDir} could not be read as JSON. Correct it, then ` +
          `add it again. Nothing was changed.` };
      }
      if (before?.has(pkg) === true) {
        return { refused:
          `Not installing "${pkg}": the project's package.json already declares it, but it is not installed. ` +
          `Run \`${await detectPackageManager(projectDir)} install\` in ${projectDir}, then add it again. Nothing was changed.` };
      }
      try {
        manifest = await registryManifest(pkg, projectDir);
        if (typeof manifest['version'] === 'string') checkedVersion = manifest['version'];
      } catch (e) {
        return { refused: `Could not install "${pkg}": ${e instanceof Error ? e.message : String(e)}. Nothing was changed.` };
      }
      packageManager = await detectPackageManager(projectDir);
    }
    const refusal = runtimeRefusal(pkg, runtimesOf(manifest));
    if (refusal !== undefined) return { refused: refusal };
    const d = manifest['description'];
    if (typeof d === 'string') description = d;
    name  = pkg;
    entry = pkg;
  }

  // A path is right only for this working copy, while the name resolves here AND in an installed deployment,
  // and is the handle remove and reload address it by: so the name is recorded whenever it resolves back to
  // the directory approved.
  if (classified.kind === 'local') {
    description = await pkgDescriptionFromSpecifier(classified.dir, projectDir);
    name = (await readPluginMeta(classified.dir, projectDir)).name;
    const named = await canonicalLocalSpecifier(classified.dir, projectDir);
    if (named !== undefined) entry = named;
  }

  const notes: string[] = [];
  if (needsManifest) notes.push(`There is no package.json in ${projectDir}: a minimal one will be created to record the install.`);

  // A local plugin brings its own dependencies. Where its directory is empty ground they are resolved BEFORE
  // asking (npm's `--package-lock-only` answers "what would this install" without installing), so they are in
  // the one approval. Where the author has installed into it, that install is theirs.
  let plan: ProvisionPlan | undefined;
  if (classified.kind === 'local') {
    const state = await localProvision(classified.dir);
    if ('refuse' in state) return { refused: `Not installing "${specifier}": ${state.refuse}. Nothing was changed.` };
    if (state.provision) {
      try {
        plan = await planProvision(classified.dir);
      } catch (e) {
        return { refused: `Could not resolve the dependencies of "${specifier}": ${e instanceof Error ? e.message : String(e)}. Nothing was changed in ${config}.` };
      }
      if (plan.unsupported.length > 0) {
        // workspace/link/file protocols say "something already resolves me": every in-repo plugin looks like this.
        notes.push(`Leaving dependencies to their own resolution (${plan.unsupported.map(u => `${u.name}@${u.range}`).join(', ')}) — not registry ranges, so npm is not asked.`);
      }
    }
  }

  // A fetched plugin brings its own files only, so what its package.json declares is installed into its cache
  // directory: planned from the manifest alone, so the packages are in the same approval.
  let remotePlan: ProvisionPlan | undefined;
  if (remoteManifest !== undefined) {
    try {
      remotePlan = await planRemoteProvision(remoteManifest.pkg, path.dirname(mirrorPath(remoteManifest.pkgUrl, dotPlugins)));
    } catch (e) {
      return { refused: `Could not resolve the dependencies of "${specifier}": ${e instanceof Error ? e.message : String(e)}. Nothing was changed.` };
    }
    if (remotePlan !== undefined && remotePlan.unsupported.length > 0) {
      notes.push(`Not installing its dependencies (${remotePlan.unsupported.map(u => `${u.name}@${u.range}`).join(', ')}): not registry ranges, so npm is not asked. Install them alongside matbot, or add the plugin from npm.`);
    }
  }

  // What this install changes outside matbot's own cache, as it changes it: recorded, and taken back if the
  // plugin can never load.
  const created: Omit<InstallRecord, 'entry'> = {};
  const isHttp = classified.kind === 'http';
  let madeProject: MadeProject | undefined;
  let before: ProjectFiles | undefined;

  const discard = async (): Promise<void> => {
    if (plan !== undefined) await discardProvision(plan);
    if (remotePlan !== undefined) await discardRemoteProvision(remotePlan);
  };

  // Unasked: it aborts an install approved moments ago, rather than acting on something the user may still
  // want. Only what the install was seen to create — never a dependency the project already declared.
  async function* undo(): AsyncGenerator<string> {
    if (created.dependency !== undefined) {
      try {
        const out = await runCommand(await detectPackageManager(projectDir), ['remove', created.dependency], projectDir);
        yield out || `Removed the "${created.dependency}" package again.`;
        if (before !== undefined) await restoreLockfile(before);
      } catch (e) {
        yield `Could not remove the "${created.dependency}" package again (${String(e)}) — it is still in package.json, so remove it by hand.`;
      }
    }
    if (madeProject !== undefined && await unmakeProject(madeProject)) yield 'Removed the package.json its install created.';
    if (created.provisioned !== undefined) {
      const removed = await removeProvisioned(created.provisioned);
      if (removed.length > 0) yield `Removed the ${removed.join(' and ')} its install created.`;
    }
    await dropInstallRecord(dotPlugins, entry);
    if (isHttp) await releaseRemote(entry, dotPlugins, await otherRemotes(configPath, projectDir, entry));
  }

  return {
    specifier: entry,
    ...(name        !== undefined ? { name }        : {}),
    ...(description !== undefined ? { description } : {}),
    packages: (plan ?? remotePlan)?.packages ?? [],
    ...(remotePlan !== undefined ? { where: ' into its cache directory' } : {}),
    notes,
    discard,

    async *apply() {
      if (plan !== undefined && plan.packages.length === 0) await discardProvision(plan);
      if (plan !== undefined && plan.packages.length > 0) {
        yield `Installing ${plan.packages.length} dependency package(s) with npm...`;
        // Provisioning only ever runs on empty ground (`localProvision`), so all of this is the install's own.
        const provisioned = { dir: plan.dir, lockfile: plan.createdLockfile, nodeModules: !plan.hadNodeModules };
        try {
          const { linked, output } = await applyProvision(plan);
          created.provisioned = provisioned;
          if (output) yield output;
          if (linked.length > 0) yield `Linked the host's ${linked.join(', ')}.`;
        } catch (e) {
          await removeProvisioned(provisioned);
          throw new Error(`Could not install the dependencies of "${specifier}": ${e instanceof Error ? e.message : String(e)}. ` +
                          `What the attempt wrote in ${plan.dir} was removed, and nothing was changed in ${config}.`);
        }
      }

      if (remotePlan !== undefined && remotePlan.packages.length === 0) await discardRemoteProvision(remotePlan);
      if (remotePlan !== undefined && remotePlan.packages.length > 0) {
        yield `Fetching "${specifier}" and installing ${remotePlan.packages.length} dependency package(s) with npm...`;
        try {
          const m = await materializeRemote(specifier, dotPlugins, projectDir);
          const { linked, output } = await applyRemoteProvision(remotePlan, m.pkgRoot);
          if (output) yield output;
          if (linked.length > 0) yield `Linked the host's ${linked.join(', ')}.`;
        } catch (e) {
          await discardRemoteProvision(remotePlan);
          const released = await releaseRemote(specifier, dotPlugins, await otherRemotes(configPath, projectDir, specifier));
          throw new Error(`Could not install the dependencies of "${specifier}": ${e instanceof Error ? e.message : String(e)}. ` +
                          `${released ? 'What was fetched was removed from the cache, and n' : 'N'}othing was changed in ${config}.`);
        }
      }

      if (packageManager !== undefined) {
        if (needsManifest) madeProject = await makeProject(projectDir);
        yield `Installing "${entry}" with ${packageManager}...`;
        before = await projectFiles(projectDir);
        try {
          const out = await runCommand(packageManager, ['add', ...await addFlags(packageManager, projectDir), entry], projectDir);
          if (out) yield out;
        } catch (e) {
          if (madeProject !== undefined) await unmakeProject(madeProject);
          throw new Error(await describeInstallFailure(entry, packageManager, projectDir, e));
        }
        // Not declared before (checked above), so declared now means this install put it there.
        if ((await declaredDependencies(projectDir))?.has(entry) === true) created.dependency = entry;
        // The package manager chose the version, and need not have chosen the one checked: one published too
        // recently for its minimum release age is passed over for an older, without failing.
        const got = await installedManifest(entry, projectDir);
        const installedVersion = got?.['version'];
        if (got !== undefined && checkedVersion !== undefined && typeof installedVersion === 'string' && installedVersion !== checkedVersion) {
          const what = `${packageManager} installed "${entry}" ${installedVersion}, not the ${checkedVersion} that was checked, probably ` +
                       `because ${checkedVersion} is newer than its minimum release age allows.`;
          const advice = `Try again later${packageManager === 'pnpm' ? ', or add the package to `minimumReleaseAgeExclude` in pnpm-workspace.yaml' : ''}.`;
          if (runtimesOf(got)?.includes('node') !== true) {
            yield* undo();
            throw new Error(`${what} ${installedVersion} does not declare itself a plugin this host can run, so nothing was kept. ${advice}`);
          }
          yield `${what} Continuing with ${installedVersion}. For ${checkedVersion}: ${advice}`;
        }
      }
      await writeInstallRecord(dotPlugins, { entry, ...created });
    },

    undo,
  };
}

// ── remove ───────────────────────────────────────────────────────────────────────────────────────────

async function* uninstall(entry: string, configPath: string, ctx: ToolContext): AsyncIterable<string> {
  const projectDir = path.dirname(configPath);
  const dotPlugins = path.join(projectDir, '.plugins');
  const record     = await readInstallRecord(dotPlugins, entry);

  // A fetched plugin's cache is matbot's own, and the plugin is gone: its source, the dependencies installed
  // into it, a set-aside copy and its name link go with it, unasked. Left, the name link kept a removed plugin
  // importable by name.
  if ((await classifySpecifier(entry, projectDir)).kind === 'http'
      && await releaseRemote(entry, dotPlugins, await otherRemotes(configPath, projectDir, entry))) {
    yield 'Removed its cached copy and installed dependencies from .plugins/.';
  }

  // What `add` changed in the PROJECT is offered back, and only what the install record says it created.
  // Whether the project declares the package now is no evidence of who put it there.
  if (record?.dependency !== undefined) {
    const offer = await ctx.gate({ gate: 'plugin.npm-uninstall', subject: { package: record.dependency }, fallback: false,
                                   label: `Also uninstall the npm package **"${record.dependency}"** that adding the plugin installed?` });
    if (offer.allowed) {
      try {
        const out = await runCommand(await detectPackageManager(projectDir), ['remove', record.dependency], projectDir);
        if (out) yield out;
      } catch (e) {
        yield `Uninstall failed: ${String(e)}`;
      }
    }
  } else {
    const pkgName = (await readPluginMeta(entry, projectDir)).name;
    if (pkgName !== undefined && (await declaredDependencies(projectDir))?.has(pkgName) === true) {
      yield `"${pkgName}" stays in package.json: no record says \`plugin add\` installed it, so it is the project's to ` +
            `remove (\`${await detectPackageManager(projectDir)} remove ${pkgName}\`).`;
    }
  }
  if (record?.provisioned !== undefined) {
    const what = [record.provisioned.nodeModules ? 'node_modules' : '', record.provisioned.lockfile ? 'package-lock.json' : '']
      .filter(Boolean).join(' and ');
    if (what !== '') {
      const offer = await ctx.gate({ gate: 'plugin.remove-provisioned', subject: { directory: record.provisioned.dir }, fallback: false,
                                     label: `Also delete the ${what} that adding the plugin created in **${record.provisioned.dir}**?` });
      if (offer.allowed) {
        const removed = await removeProvisioned(record.provisioned);
        yield `Removed ${removed.join(' and ')} from ${record.provisioned.dir}.`;
      }
    }
  }
  await dropInstallRecord(dotPlugins, entry);
}

// ── refresh ──────────────────────────────────────────────────────────────────────────────────────────

// Only a fetched plugin has anything cached to fetch again: a local plugin's source is what is on disk, and an
// npm one's is in node_modules, which a reload already reads.
async function prepareRefetch(entry: string, projectDir: string, dotPlugins: string): Promise<PluginRefetch | undefined> {
  if ((await classifySpecifier(entry, projectDir)).kind !== 'http') return undefined;
  let plan: ProvisionPlan | undefined;
  let pkgRoot: string | undefined;
  return {
    async fetch() {
      const m = await materializeRemote(entry, dotPlugins, projectDir, /* forceRefresh */ true);
      pkgRoot = m.pkgRoot;
      const before  = loadedFingerprint(entry);
      let changed: boolean | undefined;
      if (before !== undefined) {
        const [was, is] = await Promise.all([before, fingerprintDir(m.pkgRoot)]);
        changed = was === undefined || was !== is;
      }
      const pkg = JSON.parse(await readFile(path.join(m.pkgRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
      plan = await planRemoteProvision(pkg, m.pkgRoot);
      if (plan !== undefined && plan.packages.length === 0) { await discardRemoteProvision(plan); plan = undefined; }
      return { ...(changed !== undefined ? { changed } : {}), packages: plan?.packages ?? [] };
    },
    async *apply() {
      if (plan === undefined || pkgRoot === undefined) return;
      yield `Installing ${plan.packages.length} package(s) with npm...`;
      const { linked, output } = await applyRemoteProvision(plan, pkgRoot);
      plan = undefined;
      if (output) yield output;
      if (linked.length > 0) yield `Linked the host's ${linked.join(', ')}.`;
    },
    keep: () => discardRestore(entry, dotPlugins),
    async restore() {
      if (plan !== undefined) { await discardRemoteProvision(plan); plan = undefined; }
      return restoreRemote(entry, dotPlugins);
    },
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────

// A package.json's description, read without importing the module: the approval comes before the user has
// consented to running any of its code. A bare npm name is not on disk yet, so it has none to read.
async function pkgDescriptionFromSpecifier(specifier: string, projectDir: string): Promise<string | undefined> {
  let dir: string;
  if (specifier.startsWith('file://')) {
    dir = path.dirname(fileURLToPath((specifier.split('?')[0]) ?? specifier));
  } else if (specifier.startsWith('./') || specifier.startsWith('../') || path.isAbsolute(specifier)) {
    dir = path.resolve(projectDir, specifier);
  } else {
    return undefined;
  }
  while (true) {
    try {
      const pkg = JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as { description?: string };
      if (pkg.description) return withoutSearchText(pkg.description);
    } catch { /* no package.json here, keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// Why a manifest's keywords mean this host must not install it: they are what make a package a
// matbot plugin before any of its code has run, on every route.
function runtimeRefusal(specifier: string, runtimes: readonly string[] | undefined): string | undefined {
  if (runtimes === undefined) {
    return `Refusing to install "${specifier}": ${UNDECLARED_PLUGIN} The plugin tool installs plugins; a plugin's own npm dependencies come ` +
           `with it. Nothing was changed.`;
  }
  if (!runtimes.includes('node')) {
    return `Refusing to install "${specifier}": it runs on [${runtimes.join(', ')}], which excludes ` +
           `the "node" host. Nothing was changed.`;
  }
  return undefined;
}

function notAPackageName(specifier: string, spec: string): string {
  const versioned = spec.match(/^((?:@[^/@\s]+\/)?[^/@\s]+)@\S+$/);
  if (versioned?.[1] !== undefined && isPackageName(versioned[1])) {
    const name = versioned[1];
    return `"${specifier}" names a version. The plugin tool installs an npm plugin by its package name and leaves ` +
           `which version to the project: install it with your package manager (\`npm install ${spec}\`), then ` +
           `\`plugin add ${name}\` — or, if "${name}" is already a plugin here, \`plugin reload ${name}\` to run the ` +
           `version now installed. Nothing was changed.`;
  }
  return `"${specifier}" is not a package name. The plugin tool installs an npm plugin by its name; install a ` +
         `tarball or a git package with your package manager, then \`plugin add <its name>\`. A plugin's source can ` +
         `also be added directly from a github: or https URL. Nothing was changed.`;
}

const exists = async (p: string): Promise<boolean> => {
  try { await access(p); return true; } catch { return false; }
};

interface MadeProject { dir: string; lockfile: boolean; nodeModules: boolean }

// `wx`: a package.json that appeared since the plan was made is the user's, and is what the install should use.
async function makeProject(dir: string): Promise<MadeProject | undefined> {
  const [lockfile, nodeModules] = await Promise.all(['package-lock.json', 'node_modules'].map(f => exists(path.join(dir, f))));
  try {
    await writeFile(path.join(dir, 'package.json'), '{\n  "private": true\n}\n', { encoding: 'utf8', flag: 'wx' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
    throw e;
  }
  return { dir, lockfile: !lockfile, nodeModules: !nodeModules };
}

// Only while it still says no more than it was made with: anything else in it is someone's.
async function unmakeProject(made: MadeProject): Promise<boolean> {
  const manifest = path.join(made.dir, 'package.json');
  try {
    const { private: _, ...rest } = JSON.parse(await readFile(manifest, 'utf8')) as Record<string, unknown>;
    if (Object.values(rest).some(v => typeof v !== 'object' || v === null || Object.keys(v).length > 0)) return false;
  } catch {
    return false;
  }
  await rm(manifest);
  await removeProvisioned(made);
  return true;
}

// Where `name` is installed for the project, by the directory walk a bare import makes — not a resolve, which
// would apply a require condition an ESM-only package's `exports` need not have.
async function installedPackageDir(name: string, projectDir: string): Promise<string | undefined> {
  for (let dir = path.resolve(projectDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (await exists(path.join(candidate, 'package.json'))) return candidate;
    if (path.dirname(dir) === dir) return undefined;
  }
}

// A project's manifest and lockfile as an install found them.
interface ProjectFiles { manifestPath: string; manifest: string; lockfilePath: string; lockfile: Buffer }

async function projectFiles(dir: string): Promise<ProjectFiles | undefined> {
  const manifestPath = path.join(dir, 'package.json');
  for (const name of ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'package-lock.json']) {
    const lockfilePath = path.join(dir, name);
    try { return { manifestPath, manifest: await readFile(manifestPath, 'utf8'), lockfilePath, lockfile: await readFile(lockfilePath) }; }
    catch { /* not this one */ }
  }
  return undefined;
}

// Removing a package need not give back the lockfile there was before it was added: pnpm 11.20's `remove` drops
// the `catalogs:` block. Put back only over a manifest declaring what it did then, which it is the lockfile of.
async function restoreLockfile(before: ProjectFiles): Promise<void> {
  const deps = (json: string): string => {
    const { dependencies = {}, devDependencies = {}, optionalDependencies = {}, peerDependencies = {} } =
      JSON.parse(json) as Record<string, Record<string, string> | undefined>;
    return JSON.stringify([dependencies, devDependencies, optionalDependencies, peerDependencies].map(d => Object.entries(d).sort()));
  };
  try {
    if (deps(await readFile(before.manifestPath, 'utf8')) === deps(before.manifest)) await writeFile(before.lockfilePath, before.lockfile);
  } catch { /* unreadable now: leave what the package manager wrote */ }
}

async function installedManifest(name: string, projectDir: string): Promise<Record<string, unknown> | undefined> {
  const dir = await installedPackageDir(name, projectDir);
  if (dir === undefined) return undefined;
  try { return JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8')) as Record<string, unknown>; }
  catch { return undefined; }
}

// `name@version` a package manager reports as unresolvable, when it names a package OTHER than the one being
// installed — so a dependency or peer whose range resolved to a version no registry carries.
function unresolvedDependencyOf(raw: string, specifier: string): string | undefined {
  const m = raw.match(/No matching version found for ((?:@[^/\s]+\/)?[^@\s]+)@(\S+?)(?:[\s,]|$)/);
  if (m === null) return undefined;
  const [, name, version] = m;
  if (name === undefined || version === undefined) return undefined;
  const asked = specifier.replace(/^(@[^/]+\/)?([^@]+).*$/, '$1$2');
  return name === asked ? undefined : `${name}@${version}`;
}

// A package-manager failure as something to act on: the three signatures users actually hit (workspace-only
// source packages; a dependency resolved to a version only this workspace has; registry 404s).
async function describeInstallFailure(specifier: string, pm: string, projectDir: string, e: unknown): Promise<string> {
  const raw = e instanceof Error ? e.message : String(e);
  let hint = '';
  const unresolved = unresolvedDependencyOf(raw, specifier);
  if (/workspace:|catalog:/i.test(raw)) {
    hint = ' This looks like a workspace-internal source package (it uses the workspace:/catalog: protocol) ' +
           'and cannot be installed standalone — install the published package, or point at its raw source via a URL / github: specifier.';
  } else if (unresolved !== undefined && await exists(path.join(projectDir, 'pnpm-workspace.yaml'))) {
    // A DEPENDENCY (usually the plugin-api peer) resolved to a version only this workspace has, because the
    // package manager is not linking workspace packages and went to the registry for it.
    hint = ` "${unresolved}" is a dependency of it, not the package asked for, and that version looks like ` +
           `one only this workspace provides — so ${pm} went to the registry for a version only local source has. ` +
           `Check that workspace linking is on (pnpm >= 10 reads \`linkWorkspacePackages\` from pnpm-workspace.yaml, ` +
           `NOT from .npmrc, where it is silently ignored).`;
  } else if (/\b404\b|not found|No matching version/i.test(raw)) {
    hint = ' The package or version was not found in the configured registry (check the name, or the registry in your .npmrc).';
  }
  return `Could not install "${specifier}" with ${pm}:${hint}\n${raw}`;
}

// Exported to be tested against the error a real unresolved import throws: it reads a MESSAGE, and the one it
// must read is thrown in host-node's fetch hooks, which no compiler ties to this regex.
/** If `e` is a module-resolution failure, the bare package specifier it couldn't find — else undefined.
 *  BOTH wordings must match, and the second is the one that matters: a bare import from inside `.plugins/`
 *  never reaches Node's own `Cannot find package 'x'`, because the fetch hooks retry against the host's graph
 *  and throw their own `Cannot resolve "x" imported by …`, with the same ERR_MODULE_NOT_FOUND code. */
export function missingPackageOf(e: unknown): string | undefined {
  // Through the cause chain: what reaches here is the loader's wrapper, not the import's rejection.
  let cur: unknown = e;
  let found = false;
  for (let depth = 0; cur instanceof Error && depth < 8; depth++) {
    if ((cur as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') { found = true; break; }
    cur = (cur as { cause?: unknown }).cause;
  }
  if (!found || !(e instanceof Error)) return undefined;
  const m = /Cannot (?:find (?:package|module)|resolve) ['"]([^'"]+)['"]/.exec(e.message);
  const pkg = m?.[1];
  return pkg !== undefined && !pkg.startsWith('.') && !pkg.startsWith('/') ? pkg : undefined;
}
