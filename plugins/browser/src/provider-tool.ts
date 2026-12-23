import type { Tool, ToolExecutor, ToolResultOf, ToolContext, ToolEvent, ModelParameters,
              ProviderSummary, AvailableProvider,
              ProviderPatch, ProviderConfig, MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { applyProviderPatch, checkProviderModel, confirmUnlistedModel, movedCredentialNote } from '@matatbread/matbot-plugin-api';

export type { AvailableProvider, ProviderSummary };

/** Everything the user supplies for one provider — the browser equivalent of the CLI setup wizard. */
export interface ProviderDraft {
  name:     string;
  module:   string;
  endpoint: string;
  model:    string;
  apiKey:   string;
  /** Generation parameters (maxTokens, temperature, thinking, …) — the wizard never sets this; the
   *  `provider` tool's `add` action does, mirroring the node tool's `parameters` input. */
  parameters?: ModelParameters;
}


/**
 * The provider-admin surface a host (the web bootstrap) or a storage-backend plugin (google-drive)
 * owns. Mirrors what the node `provider` tool gets from matbot.yaml + the loaded-plugin registry — but
 * backed by a portable store/vault path instead of filesystem YAML editing, which is the only reason
 * the node tool wasn't reusable here. Swap the backing (localStorage vs a Drive manifest) and the same
 * `provider` tool syncs across machines.
 */
export interface ProviderAdmin {
  available: AvailableProvider[];
  /** Rows as `providerRows` builds them: profiles and aliases in one shape. */
  list(): ProviderSummary[];
  add(draft: ProviderDraft): Promise<string>;   // persist + load adapter + register
  /** Apply a patch to an existing profile with `applyProviderPatch`, and say which vault keys its credential
   *  is now read from where the endpoint moved origin and the credential did not follow (empty otherwise).
   *  `undefined` ⇒ no such profile. The adapter is unchanged by construction, so nothing needs loading. */
  update(name: string, patch: ProviderPatch): Promise<readonly string[] | undefined>;
  /** Throws, with a message for the caller, when the provider registry refuses it — a profile an alias
   *  points at, which would leave the alias failing at every call. */
  remove(name: string): Promise<boolean>;
  /** Create or repoint the alias `name` so it runs on the profile `target`, and persist it. Throws, with a
   *  message for the caller, when the registry refuses the alias (see `aliasProblem`). Absent, this
   *  runtime stores no aliases, and the tool's `alias` action says so. */
  alias?(name: string, target: string): Promise<void>;
  /** The stored profile, credential placeholders and all — what `update` checks its model against before
   *  applying. Absent, an update's model is not checked. */
  get?(name: string): ProviderConfig | undefined;
}

type ProviderInput =
  | { action: 'list' }
  | { action: 'add'; name: string; module: string; endpoint?: string; model?: string; parameters?: ModelParameters }
  | ({ action: 'update'; name: string } & ProviderPatch)
  | { action: 'remove'; name: string }
  | { action: 'alias'; name: string; alias: string };

/**
 * Browser `provider` tool. The portable analogue of the node provider tool: it manages the same
 * named-LLM-profile concept, but reads/writes a live providers map + a backing store + the vault rather
 * than a YAML file. The API key is collected out-of-band via `ctx.prompt` (never in the transcript),
 * exactly like `plugin store-key`. Persistence is entirely the injected {@link ProviderAdmin}'s concern.
 */
// The adapter's own factory, read from its module as the setup wizard reads it. Importing registers
// nothing, and a module already loaded is the same instance.
async function adapterOf(module: string, cfg: ProviderConfig): Promise<ReturnType<NonNullable<MatbotPluginSpec['provider']>> | undefined> {
  try {
    const mod  = await import(/* @vite-ignore */ module) as Record<string, unknown>;
    const spec = (mod['plugin'] ?? (mod['default'] as Record<string, unknown> | undefined)?.['plugin']) as MatbotPluginSpec | undefined;
    return spec?.provider?.(cfg);
  } catch {
    return undefined;
  }
}

// As the node tool's: a model the endpoint does not list goes to a gate, since an endpoint accepts names
// it does not list. Returns the refusal to report, or undefined to go ahead.
async function* confirmModel(
  cfg:  ProviderConfig,
  ctx:  ToolContext,
  gate: 'provider.add-unlisted' | 'provider.update-unlisted',
  verb: 'Add' | 'Update',
): AsyncGenerator<ToolEvent<ToolResultOf<'provider'>>, string | undefined> {
  const adapter = await adapterOf(cfg.module, cfg);
  if (adapter?.models === undefined) return undefined;
  const check = await checkProviderModel(adapter, cfg, ctx.vault);
  switch (check.kind) {
    case 'listed':
      return undefined;
    case 'unchecked':
      yield { type: 'stdout', chunk: `Could not list the endpoint's models (${check.reason}); "${cfg.model}" is not checked.\n` };
      return undefined;
    case 'unlisted':
      return confirmUnlistedModel(check, cfg, ctx, gate, verb);
  }
}

export function createBrowserProviderTool(admin: ProviderAdmin): Tool<ToolResultOf<'provider'>> {
  const adapterList = () => admin.available.map((a, i) => `  ${i}. ${a.label}  (${a.module})`).join('\n');

  const executor: ToolExecutor<ToolResultOf<'provider'>> = {
    async *execute(input: unknown, ctx: ToolContext) {
      const act = input as ProviderInput;

      if (act.action === 'list') {
        yield { type: 'result', value: {
          providers: admin.list(),
          adapters:  admin.available,
        } };
        return;
      }

      if (act.action === 'add') {
        const { name, module: mod, endpoint, model, parameters } = act;
        if (!name || !mod) {
          yield { type: 'error', message: 'add requires: name, module.' };
          return;
        }
        // Before the key is asked for: adding over an alias would turn a role name into a profile.
        const aliasOf = admin.list().find(r => r.name === name)?.alias;
        if (aliasOf !== undefined) {
          yield { type: 'error', message: `"${name}" is an alias of "${aliasOf}", which takes no settings of its own. Use action "alias" to point it at another profile, or add this profile under another name.` };
          return;
        }
        // Resolve the adapter by module spec, exact/substring label, or numeric index.
        const idx = /^\d+$/.test(mod) ? Number(mod) : -1;
        const found =
          admin.available[idx] ??
          admin.available.find(a => a.module === mod || a.label === mod) ??
          admin.available.find(a => a.label.toLowerCase().includes(mod.toLowerCase()));
        if (found === undefined) {
          yield { type: 'error', message: `Unknown adapter "${mod}". Available:\n${adapterList()}` };
          return;
        }

        // A self-contained adapter (e.g. a local demo LLM) needs no endpoint, model, or key — mirrors
        // the setup wizard, which hides those fields entirely for one. Asking for any of them, or
        // refusing to add without a key, would be wrong for this class of adapter.
        const resolvedModel = found.selfContained ? (model || found.modelHint || found.label) : model;
        if (!found.selfContained) {
          if (!endpoint)      { yield { type: 'error', message: 'add requires "endpoint" for this adapter.' }; return; }
          if (!resolvedModel) { yield { type: 'error', message: 'add requires "model" for this adapter.' };    return; }
        }

        // Key out-of-band — never through the conversation. A blank answer just means no credentials
        // (e.g. an unauthenticated local server); it does not abort the add — mirrors the node provider
        // tool, which treats an empty credential prompt the same way.
        let apiKey = '';
        if (!found.selfContained) {
          apiKey = await ctx.prompt({
            name: 'apiKey', type: 'password',
            label: `API key for provider "${name}" (leave blank if none required; not added to the conversation):`,
          });
        }

        const draft: ProviderDraft = {
          name, module: found.module, model: resolvedModel ?? '',
          endpoint: endpoint ?? '', apiKey: apiKey.trim(),
          ...(parameters !== undefined ? { parameters } : {}),
        };
        // Before the add: there is no confirmation here, and the key the user just typed for this profile
        // goes to this endpoint on its first turn in any case. A self-contained adapter checks its own.
        if (!found.selfContained) {
          const refusal = yield* confirmModel({
            name, module: found.module, model: draft.model,
            ...(draft.endpoint ? { endpoint: draft.endpoint } : {}),
            ...(draft.apiKey   ? { credentials: { apiKey: draft.apiKey } } : {}),
          }, ctx, 'provider.add-unlisted', 'Add');
          if (refusal !== undefined) {
            yield { type: 'result', value: { message: refusal } };
            return;
          }
        }
        try {
          const added = await admin.add(draft);
          yield { type: 'result', value: { message: `Provider "${added}" added and ready (adapter: ${found.label}).` } };
        } catch (e) {
          yield { type: 'error', message: `Failed to add provider: ${String(e)}` };
        }
        return;
      }

      if (act.action === 'update') {
        const { action: _a, name, ...patch } = act;
        if (!name) { yield { type: 'error', message: 'update requires a "name".' }; return; }
        const aliased = admin.list().find(r => r.name === name);
        if (aliased?.alias !== undefined) {
          yield { type: 'error', message: `"${name}" is an alias of "${aliased.alias}", and has no fields of its own to update. Use action "alias" to point it at another profile, or update "${aliased.alias}" itself.` };
          return;
        }

        const supplied = (['model', 'endpoint', 'parameters', 'maxRounds'] as const).filter(f => patch[f] !== undefined);
        if (supplied.length === 0) {
          yield {
            type:  'result',
            value: { message: 'Nothing to update. Supply at least one of model, endpoint, parameters, maxRounds — null to clear a field. The API key and the adapter module are not updatable.' },
          };
          return;
        }

        // No confirmation prompt and no endpoint probe, unlike the node tool: there is no YAML block to
        // rewrite (and so no comment to lose), and a browser cannot HEAD a third-party endpoint without
        // tripping CORS — a failed probe here would mean nothing about reachability.
        // `next` sends its credential only where the stored profile already did: one that would have
        // followed the endpoint to another origin is detached by the patch.
        const cur = admin.get?.(name);
        if (cur !== undefined && (patch.model !== undefined || patch.endpoint !== undefined)) {
          const refusal = yield* confirmModel(applyProviderPatch(cur, patch, ctx.vault), ctx, 'provider.update-unlisted', 'Update');
          if (refusal !== undefined) {
            yield { type: 'result', value: { message: refusal } };
            return;
          }
        }

        const moved = await admin.update(name, patch);
        yield {
          type:  'result',
          value: moved !== undefined
            ? { message: `Provider "${name}" updated: ${supplied.join(', ')}. Takes effect on the next turn.${movedCredentialNote(moved)}` }
            : { message: `No provider named "${name}".` },
        };
        return;
      }

      if (act.action === 'remove') {
        if (!act.name) { yield { type: 'error', message: 'remove requires a "name".' }; return; }

        // Same guards as the node provider tool: never remove the profile powering this very turn,
        // and never remove the last remaining profile (there would be nothing left to run with).
        if (ctx.provider === act.name) {
          yield { type: 'result', value: { message: `Cannot remove "${act.name}" — it is the provider currently running this turn. Switch providers first.` } };
          return;
        }

        const rows  = admin.list();
        const entry = rows.find(r => r.name === act.name);
        if (entry === undefined) {
          yield { type: 'result', value: { message: `No provider named "${act.name}".` } };
          return;
        }
        // Counted in profiles: aliases run nothing of their own, so they are no replacement for the last.
        if (!('alias' in entry) && rows.filter(r => !('alias' in r)).length <= 1) {
          yield { type: 'result', value: { message: `Cannot remove "${act.name}" — it is the only configured provider. Add a replacement profile first.` } };
          return;
        }

        let ok: boolean;
        try { ok = await admin.remove(act.name); }
        catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e) }; return; }
        yield { type: 'result', value: { message: ok ? `${'alias' in entry ? 'Alias' : 'Provider'} "${act.name}" removed.` : `No provider named "${act.name}".` } };
        return;
      }

      if (act.action === 'alias') {
        const { name, alias: target } = act;
        if (!name || !target) { yield { type: 'error', message: 'alias requires "name" (the alias) and "alias" (the profile it runs on).' }; return; }
        if (admin.alias === undefined) { yield { type: 'error', message: 'This runtime does not store provider aliases.' }; return; }
        const cur = admin.list().find(r => r.name === name);
        if (cur !== undefined && cur.alias === undefined) {
          yield { type: 'error', message: `"${name}" is a provider profile, not an alias. Choose another name, or remove the profile first.` };
          return;
        }
        if (cur !== undefined && cur.alias === target) {
          yield { type: 'result', value: { message: `"${name}" is already an alias of "${target}".` } };
          return;
        }
        try { await admin.alias(name, target); }
        catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e) }; return; }
        yield { type: 'result', value: { message: `"${name}" now runs on "${target}", from the next call that uses it.` } };
        return;
      }

      yield { type: 'error', message: `Unknown action "${String((act as { action: string }).action)}".` };
    },
  };

  return {
    name: 'provider',
    description:
      'Manage LLM provider profiles — the named model configurations matbot can talk to (each is an ' +
      'adapter + endpoint + model + key + optional generation parameters). List them, add one, or ' +
      'update one, or remove one. This is the browser build: profiles persist in browser storage and the key in the ' +
      'vault (no matbot.yaml; there is no separate `credentialEnvVar` concept since there are no ' +
      'process env vars to reference).\n\n' +
      'The API key is never passed here — `add` requests it out-of-band so it stays out of the ' +
      'conversation, and a blank answer just means "no credentials needed" (it does not abort the ' +
      'add). `module` names one of the available adapter types (by label, module, or index; call `list` ' +
      'to see them — each carries `endpointHint`/`modelHint` and whether it is `selfContained`). A ' +
      '`selfContained` adapter (e.g. a local demo LLM) needs no endpoint, model, or key at all — omit ' +
      'them and the tool will not prompt for a key either. `remove` refuses to delete the only ' +
      'configured profile, the one powering the current turn, or one an alias points at — add a ' +
      'replacement first or switch providers.\n\n' +
      'ALIAS creates or repoints an alias: `name` is a stable name for a ROLE (e.g. "text_classifier") and ' +
      '`alias` the profile it runs on. Name the alias wherever a provider name is fixed (a pinned setting, ' +
      'a function run outside any turn) and point it elsewhere later without touching those. Its target ' +
      'must be a profile, never another alias; `list` reports an alias as the row of the profile it names, under its own name and with `alias` set.\n\n' +
      'UPDATE changes `model`, `endpoint`, `parameters` or `maxRounds` on an existing profile: supply ' +
      'the name plus only the fields to change, an explicit `null` to clear one (not `model` — a ' +
      'profile must keep one). `parameters` is replaced WHOLESALE, not merged, so `list` first and send ' +
      'back everything you want to keep. It cannot change the API key (use `plugin store-key`) or the ' +
      'adapter `module` (remove and add again). Effective from the next turn.\n\n' +
      'PARAMETERS  (pass as the `parameters` object on add). NB: This is an example - the parameters are passed to the LLM endpoint with no modification and are model/provider specific\n' +
      '  maxTokens   — integer, maximum output tokens\n' +
      '  temperature — float 0.0–1.0\n' +
      '  topP        — float, nucleus sampling probability\n' +
      '  thinking    — { type: "enabled", budgetTokens: <int> }  (Anthropic extended thinking;\n' +
      '                claude-3-7-sonnet and newer; set maxTokens > budgetTokens)',
    inputSchema: {
      type:     'object',
      required: ['action'],
      properties: {
        action:   { type: 'string', enum: ['list', 'add', 'update', 'remove', 'alias'] },
        name:     { type: 'string', description: 'Profile or alias name (add/update/remove/alias).' },
        alias:    { type: 'string', description: 'The profile the alias named by `name` runs on (alias only).' },
        module:   { type: 'string', description: 'Adapter type — label, module, or index from `list` (add only; update cannot change it).' },
        // `['string','null']` here and below: null is update's clear signal, and inputSchema is an
        // enforcement point (json-validation) as well as documentation.
        endpoint: { type: ['string', 'null'], description: 'Endpoint URL (add; omit for a selfContained adapter. update: null clears it).' },
        model:    { type: 'string', description: 'Model name (add; omit for a selfContained adapter — its modelHint/label is used. update: the renamed model).' },
        parameters: {
          type:                 ['object', 'null'],
          additionalProperties: true,
          description:          'Generation parameters: maxTokens, temperature, topP, thinking, etc. (add/update). On update this REPLACES the whole object — list first and send back everything you want to keep; null clears it.',
        },
        maxRounds: {
          type:        ['integer', 'null'],
          minimum:     1,
          description: 'Per-turn ceiling on agentic rounds (one model call plus its tool batch). Not a generation parameter — never sent to the endpoint (update; null clears it).',
        },
      },
    },
    executor,
  };
}
