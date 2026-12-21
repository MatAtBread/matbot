import type { Tool, ToolExecutor, ToolEvent, ToolResultOf, ToolContext, DiscoveredPlugin,
              LoadedPluginSummary, PluginListResult } from '@matatbread/matbot-plugin-api';
import { getRegisteredPlugins, getSpecifierForPlugin, clearFailedPlugin } from './registry.js';
import { describePlugins, storeSecret } from './plugin-report.js';
import { isIncompatibleRuntimeError, isNotAPluginError, refusalMessage } from '@matatbread/matbot-plugin-api';

/**
 * Where a host keeps the plugins added at run time, so they load again at its next start, and how it puts
 * one in place: the CLI's list is matbot.yaml's `plugins:` and it installs with npm; the web bundle's is a
 * list in its own storage and it installs nothing. `list()` is what was added; the host loads its own
 * baseline besides. The tool is the one writer of this list while the machine runs.
 *
 * Everything past `list`/`add`/`remove` is optional, for a host that has it to do.
 */
export interface ExtraPlugins {
  list(): Promise<string[]>;
  add(specifier: string): Promise<void>;
  remove(specifier: string): Promise<void>;
  /** What could be added: the host's own answer, since where plugins are (a directory, a bundle, a registry)
   *  is the host's. Absent, the tool says it has none to offer. */
  discover?(): Promise<readonly DiscoveredPlugin[]>;
  /** What adding `specifier` takes here, worked out before the user is asked: anything refused is refused
   *  before then. Absent, the specifier is recorded and loaded as it is. */
  install?(specifier: string): Promise<PluginInstall>;
  /** After a remove: take back what installing put in place, asking through `ctx.gate` before anything the
   *  user may want kept. Yields progress. */
  uninstall?(specifier: string, ctx: ToolContext): AsyncIterable<string>;
  /** For `refresh`: what fetching the plugin again takes, or undefined when nothing it has is cached (a path,
   *  an installed package), and refresh is a reload. Absent, refresh loads through the host's own refresh. */
  refetch?(specifier: string): Promise<PluginRefetch | undefined>;
  /** Whether the code a reload would load is not the code that was approved: undefined when the plugin was
   *  not loaded in this process. Absent, a reload of a loaded plugin is not asked about. */
  codeChanged?(specifier: string): Promise<boolean | undefined>;
  /** What to say about a load that failed, when the host knows more than the loader's error. */
  explain?(specifier: string, error: unknown): string | undefined;
  /** More for `list` to report about the plugins this host has. */
  listDetails?(loaded: readonly LoadedPluginSummary[]): Promise<Partial<PluginListResult>>;
  /** The host's part of the tool's description: what a specifier may be here, and what add and remove do. */
  readonly description?: string;
}

/** What adding a plugin takes, as `ExtraPlugins.install` works it out. */
export type PluginInstall =
  | { readonly refused: string }
  | { readonly configured: string }
  | PluginInstallPlan;

export interface PluginInstallPlan {
  /** What is recorded and loaded: a host may record a package's name where it was asked for by its path. */
  readonly specifier:    string;
  /** The package's name, when it is known before loading: one already loaded is refused. */
  readonly name?:        string;
  readonly description?: string;
  /** What else installing it installs, listed in the approval. */
  readonly packages?:    readonly string[];
  /** Where those go, said after the count: " into its cache directory". */
  readonly where?:       string;
  /** Said before the question. */
  readonly notes?:       readonly string[];
  /** Approved: put everything in place. Throws, with what to tell the user, having left nothing behind. */
  apply?(): AsyncIterable<string>;
  /** Not approved: drop what working it out left. */
  discard?(): Promise<void>;
  /** The plugin can never load here: take back everything `apply` did. Yields progress. */
  undo?(): AsyncIterable<string>;
}

/** Fetching a plugin again, as `ExtraPlugins.refetch` sets it up: the cached copy is set aside first. */
export interface PluginRefetch {
  /** Fetch it. `changed` is whether its code is not what was approved (undefined: not loaded in this process);
   *  `packages`, what its new copy declares that is not yet installed. */
  fetch(): Promise<{ changed?: boolean; packages?: readonly string[] }>;
  /** Install `packages`. Throws with the reason. */
  apply(): AsyncIterable<string>;
  /** The new copy loaded: drop the one set aside. */
  keep(): Promise<void>;
  /** Put the copy set aside back, dropping anything planned. False when there was none. */
  restore(): Promise<boolean>;
}

type PluginInput =
  | { action: 'list' }
  | { action: 'discover_local' }
  | { action: 'add';       specifier: string }
  | { action: 'remove';    specifier: string }
  | { action: 'reload';    specifier: string }
  | { action: 'refresh';   specifier: string }
  | { action: 'store-key'; key: string };

type Events = AsyncGenerator<ToolEvent<ToolResultOf<'plugin'>>, void>;

const stdout = (chunk: string): ToolEvent<ToolResultOf<'plugin'>> => ({ type: 'stdout', chunk: chunk.endsWith('\n') ? chunk : `${chunk}\n` });

/**
 * The `plugin` tool, over a host's {@link ExtraPlugins}. It loads and unloads through the host
 * (`ctx.loadPlugin`), asks the user before anything is installed, loaded or removed, and leaves where the
 * list is kept and how a plugin is put in place to the host.
 */
export function createPluginTool(extras: ExtraPlugins): Tool<ToolResultOf<'plugin'>> {
  async function* add(specifier: string, ctx: ToolContext): Events {
    if ((await extras.list()).includes(specifier)) {
      yield { type: 'result', value: { message: `"${specifier}" is already configured.` } };
      return;
    }
    // The shared singletons every plugin peer-depends on, always present. The model sometimes tries to
    // "install" them, often with a version suffix.
    if (/^@matatbread\/matbot-(plugin-api|core)(@|$)/.test(specifier)) {
      yield { type: 'error', message: `"${specifier}" is a host runtime package (a shared matbot singleton), not a plugin — it is already present and cannot be installed. Nothing was changed.` };
      return;
    }

    const install: PluginInstall = await extras.install?.(specifier) ?? { specifier };
    if ('refused' in install) { yield { type: 'error', message: install.refused }; return; }
    if ('configured' in install) { yield { type: 'result', value: { message: install.configured } }; return; }
    const plan = install;
    const entry = plan.specifier;
    if (entry !== specifier && (await extras.list()).includes(entry)) {
      yield { type: 'result', value: { message: `"${specifier}" is already configured, as "${entry}".` } };
      return;
    }

    // A package's name is its identity, and the handle remove and reload use: the registry forbids two
    // loaded plugins sharing one. Almost always the same package by a second specifier.
    const name  = plan.name ?? specifier;
    const clash = getRegisteredPlugins().find(p => p.name === name);
    if (clash !== undefined) {
      await plan.discard?.();
      yield { type: 'error', message:
        `A plugin named "${name}" is already installed (from "${clash.specifier}"). Remove it first, or keep the one ` +
        `you have. To run another version of it, install that version and \`plugin reload ${name}\`. Nothing was changed.` };
      return;
    }

    for (const note of plan.notes ?? []) yield stdout(note);

    // Out of band, not a `confirmed` input: a privileged action must break the model's chain of execution, so
    // a prompt injection or a plugin cannot install more plugins by asserting the user agreed. The subject is
    // the specifier as typed: `@x/foo` and `https://…/foo.ts` are deliberately different decisions.
    const packages = plan.packages ?? [];
    const deps = packages.length > 0
      ? `\n\nIt will also install ${packages.length} package(s) from npm${plan.where ?? ''}:\n${packages.map(p => `- ${p}`).join('\n')}`
      : '';
    const permit = await ctx.gate({ gate: 'plugin.add', subject: { specifier }, fallback: false,
      label: `Install plugin **"${specifier}"**?${plan.description !== undefined ? `\n_${plan.description}_` : ''}${deps}` });
    if (!permit.allowed) {
      await plan.discard?.();
      yield { type: 'result', value: { message: refusalMessage(permit) } };
      return;
    }

    if (plan.apply !== undefined) {
      try {
        for await (const line of plan.apply()) yield stdout(line);
      } catch (e) {
        yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
        return;
      }
    }
    await extras.add(entry);

    yield stdout(`Activating "${entry}"...`);
    try {
      const loaded  = await ctx.loadPlugin(entry);
      const welcome = await loaded.installationMessage?.();
      yield { type: 'result', value: {
        message: `"${entry}" installed and is now active.`,
        ...(welcome !== undefined ? { installationMessage: welcome } : {}),
      } };
    } catch (e) {
      // A plugin for another runtime, or a module that is not a plugin at all, can never load here: it is
      // taken back out, so the list never carries an entry that cannot activate. Any other failure (a missing
      // secret, say) leaves it in place to fix and reload.
      if (isIncompatibleRuntimeError(e) || isNotAPluginError(e)) {
        await extras.remove(entry);
        clearFailedPlugin(entry);
        if (plan.undo !== undefined) for await (const line of plan.undo()) yield stdout(line);
        yield { type: 'error', message: isNotAPluginError(e)
          // The conclusion, not the loader's reason, which reads as an instruction to edit the library.
          ? `"${entry}" is not a matbot plugin — it exports no \`plugin\`, so it cannot be installed (it is most likely a library). Nothing was kept.`
          : e.message };
        return;
      }
      yield { type: 'result', value: { message:
        extras.explain?.(entry, e) ?? `"${entry}" was added, but activating it failed: ${String(e)}.` } };
    }
  }

  async function* remove(specifier: string, ctx: ToolContext): Events {
    const entry = getSpecifierForPlugin(specifier) ?? specifier;
    if (!(await extras.list()).includes(entry)) {
      yield { type: 'result', value: { message: `"${specifier}" is not an installed plugin — pass its package name or its configured specifier (see \`plugin list\`).` } };
      return;
    }
    const permit = await ctx.gate({ gate: 'plugin.remove', subject: { plugin: entry }, fallback: false,
                                    label: `Remove plugin **"${entry}"**?` });
    if (!permit.allowed) {
      yield { type: 'result', value: { message: refusalMessage(permit) } };
      return;
    }
    yield stdout(`Deactivating "${entry}"...`);
    try {
      await ctx.unloadPlugin(entry);
    } catch (e) {
      yield { type: 'stderr', chunk: `Deactivation failed: ${String(e)}\n` };
    }
    await extras.remove(entry);
    // A configured plugin that never loaded has a recorded failure and no registration: left, it lingers in
    // `plugin list` as a ghost with no entry.
    clearFailedPlugin(entry);
    if (extras.uninstall !== undefined) for await (const line of extras.uninstall(entry, ctx)) yield stdout(line);
    yield { type: 'result', value: { message: `"${entry}" removed and deactivated.` } };
  }

  // Unloads `entry`, asking first to load it if it was not loaded: a "reload" of a plugin that is not running
  // is a first load of code nobody approved in this process. Returns whether it was loaded, or a refusal.
  async function* unloadForReload(entry: string, ctx: ToolContext): AsyncGenerator<ToolEvent<ToolResultOf<'plugin'>>, boolean | 'refused'> {
    let wasLoaded: boolean;
    try {
      wasLoaded = await ctx.unloadPlugin(entry);
    } catch (e) {
      // teardown() failed: the plugin was resident, so its code was approved; say so and go on.
      yield { type: 'stderr', chunk: `${String(e)}\n` };
      wasLoaded = true;
    }
    if (!wasLoaded) {
      const permit = await ctx.gate({ gate: 'plugin.load', subject: { plugin: entry }, fallback: false,
                                      label: `Plugin **"${entry}"** is not currently loaded — load it now?` });
      if (!permit.allowed) {
        yield { type: 'result', value: { message: refusalMessage(permit) } };
        return 'refused';
      }
    }
    return wasLoaded;
  }

  // Code a reload would load that is not the code approved: anything on disk may have been rewritten since
  // (by skills_compiler, or a script), and a refetch brings whatever upstream serves now.
  const approveChanged = (entry: string, ctx: ToolContext, what: string) => ctx.gate({
    gate: 'plugin.reload', subject: { plugin: entry }, fallback: false,
    label: `The code of plugin **"${entry}"** has changed since it was loaded. ${what} It runs with matbot's full access.`,
    standing: [{ subject: { plugin: entry }, label: `reloading "${entry}" when its code has changed` }],
  });

  async function* reload(specifier: string, ctx: ToolContext, refresh: boolean): Events {
    const entry = getSpecifierForPlugin(specifier) ?? specifier;
    const refetch = refresh ? await extras.refetch?.(entry) : undefined;
    if (refetch !== undefined) { yield* refetchAndLoad(entry, refetch, ctx); return; }

    yield stdout(`Reloading "${entry}"...`);
    // Before anything is unloaded, so a refusal leaves the plugin running as it was.
    if (await extras.codeChanged?.(entry) === true) {
      const permit = await approveChanged(entry, ctx, 'Load the new code?');
      if (!permit.allowed) {
        yield { type: 'result', value: { message: refusalMessage(permit, `Reloading "${entry}" with its changed code`) } };
        return;
      }
    }
    const wasLoaded = yield* unloadForReload(entry, ctx);
    if (wasLoaded === 'refused') return;
    try {
      // Only a host with no refetch of its own is asked to refresh here: one that has refetches above.
      const reloaded = await ctx.loadPlugin(entry, refresh && extras.refetch === undefined);
      const welcome  = await reloaded.installationMessage?.();
      yield { type: 'result', value: { message: welcome ?? `"${entry}" ${refresh ? 'refreshed' : 'reloaded'} successfully.` } };
    } catch (e) {
      yield { type: 'error', message: wasLoaded
        ? `"${entry}" did not reload, and is no longer loaded: ${String(e)}.`
        : `"${entry}" did not load: ${String(e)}.` };
    }
  }

  // The new copy is fetched before anything loads, so a dependency it declares and the cached copy never had
  // is offered first, not met by a load that was always going to fail. Whatever goes wrong, the copy set
  // aside is put back: otherwise a failed refresh is an outage, the plugin unloaded and its tools gone.
  async function* refetchAndLoad(entry: string, refetch: PluginRefetch, ctx: ToolContext): Events {
    yield stdout(`Refreshing "${entry}"...`);
    const wasLoaded = yield* unloadForReload(entry, ctx);
    if (wasLoaded === 'refused') return;
    let failure: unknown;
    let installed = 0;
    try {
      const { changed, packages = [] } = await refetch.fetch();
      if (changed === true) {
        const permit = await approveChanged(entry, ctx, 'Load its new upstream code?');
        if (!permit.allowed) throw new Error(refusalMessage(permit, 'Loading its new upstream code'));
      }
      if (packages.length > 0) {
        const offer = await ctx.gate({ gate: 'plugin.provision-deps', subject: { specifier: entry }, fallback: false,
          label: `**"${entry}"** now declares dependencies its cached copy does not have. Install ${packages.length} ` +
                 `package(s) into its cache directory?\n${packages.map(p => `- ${p}`).join('\n')}` });
        if (!offer.allowed) throw new Error('the dependencies its new copy declares were not installed');
        for await (const line of refetch.apply()) yield stdout(line);
        installed = packages.length;
      }
      const loaded  = await ctx.loadPlugin(entry, false);
      await refetch.keep();
      const welcome = await loaded.installationMessage?.();
      const extra   = installed > 0 ? ` (${installed} dependency package(s) installed)` : '';
      yield { type: 'result', value: { message: welcome ?? `"${entry}" refreshed successfully${extra}.` } };
      return;
    } catch (e) {
      failure = e;
    }
    const reason = failure instanceof Error ? failure.message : String(failure);
    if (await refetch.restore()) {
      try {
        await ctx.loadPlugin(entry, false);
        yield { type: 'result', value: { message:
          `"${entry}" did not refresh: ${reason}. The previously cached copy has been restored and is active again, ` +
          `so nothing was lost — fix the cause upstream and refresh again.` } };
      } catch (err) {
        yield { type: 'error', message:
          `"${entry}" did not refresh: ${reason}. The previously cached copy was restored but did not load either ` +
          `(${String(err)}), so the plugin is not running.` };
      }
      return;
    }
    yield { type: 'error', message: wasLoaded
      ? `"${entry}" did not refresh, and is no longer loaded: ${reason}.`
      : `"${entry}" did not load: ${reason}.` };
  }

  const executor: ToolExecutor<ToolResultOf<'plugin'>> = {
    async *execute(input: unknown, ctx: ToolContext) {
      const req = input as PluginInput;
      switch (req.action) {
        case 'list': {
          const listed = describePlugins();
          yield { type: 'result', value: {
            ...listed,
            configured: await extras.list(),
            ...await extras.listDetails?.(listed.loaded),
          } };
          return;
        }
        case 'discover_local': {
          if (extras.discover === undefined) {
            yield { type: 'error', message: 'This host offers no plugins to discover. Add one by its package name or URL.' };
            return;
          }
          // Already loaded is already configured, so what is offered is what could still be added.
          const loadedNames = new Set(getRegisteredPlugins().map(p => p.name));
          yield { type: 'result', value: (await extras.discover()).filter(p => !loadedNames.has(p.name)) };
          return;
        }
        case 'store-key': {
          const stored = await storeSecret(ctx, req.key);
          yield 'error' in stored ? { type: 'error', message: stored.error } : { type: 'result', value: stored };
          return;
        }
        case 'add': case 'remove': case 'reload': case 'refresh': {
          if (!req.specifier?.trim()) {
            yield { type: 'error', message: `${req.action} requires a "specifier".` };
            return;
          }
          if (req.action === 'add')    { yield* add(req.specifier, ctx); return; }
          if (req.action === 'remove') { yield* remove(req.specifier, ctx); return; }
          yield* reload(req.specifier, ctx, req.action === 'refresh');
          return;
        }
        default:
          yield { type: 'error', message: `Unknown action "${String((req as { action: unknown }).action)}".` };
      }
    },
  };

  return {
    name:        'plugin',
    description:
      'Manage matbot plugins — the units that contribute tools, providers, storage, hooks, and frontends to the ' +
      'running process. List them, discover what could be added, install or remove one, reload or refresh one, ' +
      'or supply a secret a plugin or provider reported missing.\n\n' +
      'RELOAD runs a plugin again from the copy already here, to pick up changes on disk or to reset its state. ' +
      'REFRESH first fetches it again, ignoring any cached copy, for a plugin fetched from a URL; for one that is ' +
      'not, it is a reload. Either asks the user first when the code has changed since it was loaded.\n\n' +
      'For remove, reload and refresh, prefer the plugin\'s package.json **name** (the `name` from `list`); the ' +
      'configured specifier also works. A name is unique, so `add` refuses a second plugin with a name already ' +
      'installed. Every refusal of `add` comes before anything is asked or changed, and says what to do instead — ' +
      'follow it; do not retry other spellings of the same specifier.' +
      (extras.description !== undefined ? `\n\n${extras.description}` : ''),
    inputSchema: {
      type:     'object',
      required: ['action'],
      properties: {
        action:    { type: 'string', enum: ['list', 'discover_local', 'add', 'remove', 'reload', 'refresh', 'store-key'],
                     description: 'list: what is configured and loaded. discover_local: what this host offers to add. add: install and load a plugin. remove: unload it and take back what add installed. reload: run it again from the copy here. refresh: fetch it again, then run it. store-key: supply a secret a plugin or provider reported missing.' },
        specifier: { type: 'string', description: 'For remove/reload/refresh: the plugin\'s package.json name (preferred — the `name` from `list`) or its configured specifier. For add: see the description for what this host accepts.' },
        key:       { type: 'string', description: 'Name of the secret to store (required for store-key). The vault decides which names it can hold, and rejects one it cannot with its rule. The value is prompted for separately and never enters the conversation; entering a blank value removes the key.' },
      },
    },
    executor,
  };
}
