import type { Tool, ToolExecutor, ToolResultOf, ToolContext, Runtime,
              DiscoveredPlugin } from '@matatbread/matbot-plugin-api';
import { getRegisteredPlugins, getSpecifierForPlugin, clearFailedPlugin } from './registry.js';
import { describePlugins, storeSecret } from './plugin-report.js';
import { refusalMessage } from '@matatbread/matbot-plugin-api';

/**
 * Where a host keeps the plugins added at run time, so they load again at its next start: the web bundle's
 * is a list in IndexedDB. `list()` is what was added; the host loads its own baseline besides.
 *
 * `discover` is the host's own answer to "what could be added": the web bundle offers what it was built
 * with. A host with nothing to offer leaves it out, and the tool says so. Finding plugins is the host's,
 * because where they are — a directory, a bundle, a registry — is.
 */
export interface ExtraPlugins {
  list(): Promise<string[]>;
  add(specifier: string): Promise<void>;
  remove(specifier: string): Promise<void>;
  discover?(): Promise<readonly DiscoveredPlugin[]>;
}

type PluginInput =
  | { action: 'list' }
  | { action: 'discover_local' }
  | { action: 'add';       specifier: string }
  | { action: 'remove';    specifier: string }
  | { action: 'reload';    specifier: string }
  | { action: 'store-key'; key: string };

/**
 * The `plugin` tool over a host's own store of added plugins. It edits no configuration file and runs no
 * package manager: `add`/`remove`/`reload` load and unload through the host (`ctx.loadPlugin`), and the
 * added set is kept in `extras` so it loads again at the next start. The matbot CLI has its own, which
 * edits matbot.yaml and installs with npm.
 */
export function createPluginTool(extras: ExtraPlugins): Tool<ToolResultOf<'plugin'>> {
  const executor: ToolExecutor<ToolResultOf<'plugin'>> = {
    async *execute(input: unknown, ctx: ToolContext) {
      const { action } = input as PluginInput;

      if (action === 'list') {
        yield { type: 'result', value: { ...describePlugins(), configured: await extras.list() } };
        return;
      }

      if (action === 'discover_local') {
        if (extras.discover === undefined) {
          yield { type: 'error', message: 'This host offers no plugins to discover. Add one by its package name or URL.' };
          return;
        }
        // Already loaded is already configured, so what is offered is what could still be added.
        const loadedNames = new Set(getRegisteredPlugins().map(p => p.name));
        yield { type: 'result', value: (await extras.discover()).filter(p => !loadedNames.has(p.name)) };
        return;
      }

      if (action === 'store-key') {
        const stored = await storeSecret(ctx, (input as { action: 'store-key'; key: string }).key);
        yield 'error' in stored ? { type: 'error', message: stored.error } : { type: 'result', value: stored };
        return;
      }

      const { specifier } = input as { action: string; specifier: string };
      if (!specifier || !specifier.trim()) {
        yield { type: 'error', message: `${action} requires a "specifier".` };
        return;
      }

      if (action === 'add') {
        if ((await extras.list()).includes(specifier)) {
          yield { type: 'result', value: { message: `"${specifier}" is already configured.` } };
          return;
        }
        // Duplicate-name guard: a package.json name is a plugin's identity (and the handle remove/reload
        // use), and the registry forbids two loaded plugins sharing one. Catch the common "add by a name
        // already active" up front with a clear message (a same-package-via-different-URL collision still
        // surfaces, less prettily, as the load error below — persistence only happens after a clean load).
        if (getRegisteredPlugins().some(p => p.name === specifier)) {
          yield { type: 'result', value: { message: `A plugin named "${specifier}" is already active.` } };
          return;
        }
        // Out-of-band acceptance — same security rationale as the node tool: a privileged action must
        // break the LLM's execution chain so a malicious prompt cannot self-install plugins. The gate id
        // is qualified by the TOOL name, which is `plugin` here as it is on node, so one policy covers
        // both runtimes' implementations.
        const permit = await ctx.gate({ gate: 'plugin.add', subject: { specifier }, fallback: false,
                                        label: `Install plugin **"${specifier}"**?` });
        if (!permit.allowed) {
          yield { type: 'result', value: { message: refusalMessage(permit) } };
          return;
        }
        yield { type: 'stdout', chunk: `Activating "${specifier}"...\n` };
        try {
          const loaded  = await ctx.loadPlugin(specifier);
          // Persist a refresh-stable specifier. A plugin baked into the bundle re-resolves by package
          // name through the import map on *every* boot — and the name is the one specifier common to
          // node and the browser. The raw add specifier may instead be an ephemeral synthetic id
          // (mbmod:, backed by a per-load blob) or an http-only local path, neither of which survives
          // a reload cleanly. So when the loaded plugin's canonical name is itself baked, persist that;
          // otherwise keep the original specifier (a genuinely remote plugin's name isn't baked, so
          // only its URL resolves). Reads the web-bundle payload defensively — absent ⇒ no rewrite.
          const baked = (globalThis as unknown as { __MB__?: { packageEntries?: Record<string, unknown> } })
            .__MB__?.packageEntries ?? {};
          const persistSpec = (loaded.name && baked[loaded.name] !== undefined) ? loaded.name : specifier;
          await extras.add(persistSpec);
          const welcome = await loaded.installationMessage?.();
          yield {
            type:  'result',
            value: {
              message: `"${specifier}" installed and is now active.`,
              ...(welcome !== undefined ? { installationMessage: welcome } : {}),
            },
          };
        } catch (e) {
          yield { type: 'error', message: `Activation of "${specifier}" failed: ${String(e)}` };
        }
        return;
      }

      // A loaded plugin records its configured/extras specifier, so the canonical package name maps to
      // it via getSpecifierForPlugin — accept the name (preferred) or the literal configured specifier.
      const entry = getSpecifierForPlugin(specifier) ?? specifier;

      if (action === 'remove') {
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
        yield { type: 'stdout', chunk: `Deactivating "${entry}"...\n` };
        try {
          await ctx.unloadPlugin(entry);
        } catch (e) {
          yield { type: 'stderr', chunk: `Deactivation failed: ${String(e)}\n` };
        }
        await extras.remove(entry);
        // Drop any recorded load failure for this specifier — a removed plugin must not linger as a
        // failed ghost in `plugin list` / the web UI once its config entry is gone.
        clearFailedPlugin(entry);
        yield { type: 'result', value: { message: `"${entry}" removed and deactivated.` } };
        return;
      }

      if (action === 'reload') {
        yield { type: 'stdout', chunk: `Reloading "${entry}"...\n` };
        let wasLoaded: boolean;
        try {
          wasLoaded = await ctx.unloadPlugin(entry);
        } catch (e) {
          yield { type: 'stderr', chunk: `${String(e)}\n` };
          wasLoaded = true;
        }
        if (!wasLoaded) {
          const permit = await ctx.gate({ gate: 'plugin.load', subject: { plugin: entry }, fallback: false,
                                          label: `Plugin **"${entry}"** is not currently loaded — load it now?` });
          if (!permit.allowed) {
            yield { type: 'result', value: { message: refusalMessage(permit) } };
            return;
          }
        }
        const reloaded = await ctx.loadPlugin(entry);
        const welcome  = await reloaded.installationMessage?.();
        yield { type: 'result', value: { message: welcome ?? `"${entry}" reloaded successfully.` } };
        return;
      }

      yield { type: 'error', message: `Unknown action "${String(action)}".` };
    },
  };

  return {
    name:        'plugin',
    description:
      'Manage matbot plugins — the units that contribute tools, providers, storage, hooks, and ' +
      'frontends to the running browser process. List them, install or remove one by specifier, ' +
      'reload one to pick up code changes, or supply a secret a plugin or provider reported missing.\n\n' +
      'This is the browser build: there is no config file and no package manager, so a specifier is ' +
      'a URL path or an inlined synthetic id the host loader can import (not an npm name to install). ' +
      'Added plugins persist across reloads.\n\n' +
      'For add, a URL specifier is fetched as raw source and MUST resolve a package.json: the URL is one, ' +
      'OR points at a directory containing one, OR is a code entry (…/index.ts) with a package.json as its ' +
      'direct sibling. The package.json must declare a "name"; absence is a hard error.\n\n' +
      'For remove/reload, prefer the plugin\'s canonical package.json **name** (the `name` from `list`) — ' +
      'the configured specifier also works. A name is unique, so it is unambiguous; `add` refuses a second ' +
      'plugin with a name already active.',
    inputSchema: {
      type:     'object',
      required: ['action'],
      properties: {
        action:    { type: 'string', enum: ['list', 'discover_local', 'add', 'remove', 'reload', 'store-key'] },
        specifier: { type: 'string', description: 'For remove/reload: the plugin\'s package.json name (preferred — the `name` from `list`) or its configured specifier. For add: a bundled package name, an inlined synthetic id, or a URL to raw source (a package.json, a directory containing one, or a code entry with a sibling package.json that declares a "name").' },
        key:       { type: 'string', description: 'Name of the secret to store (required for store-key); value prompted separately. Entering a blank value removes the key.' },
      },
    },
    executor,
  };
}
