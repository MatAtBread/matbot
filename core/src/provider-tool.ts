import type { Tool, ToolExecutor, ToolResultOf, ToolContext, ToolEvent, ModelParameters,
              ProviderSummary, AvailableProvider, ProviderEntry,
              ProviderPatch, ProviderConfig, MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { applyProviderPatch, checkProviderModel, confirmUnlistedModel, credentialKeyName, movedCredentialKeys,
         movedCredentialNote, patchedFields, refusalMessage, aliasProblem, describeProvider, describeProviders,
         isProviderAlias, providerRows, removalProblem } from '@matatbread/matbot-plugin-api';

export type { AvailableProvider, ProviderSummary };

export type ProviderFactory = NonNullable<MatbotPluginSpec['provider']>;

/** An adapter as a host found it: what to store as the profile's `module`, and its factory where core could
 *  not import one by that name (a path relative to the host's project, say). */
export interface ResolvedAdapter extends AvailableProvider {
  readonly provider?: ProviderFactory;
}

/**
 * Where a host keeps its provider profiles, for core's `provider` tool, which decides everything else: what
 * is asked, what is checked, and what a change means. Each method persists one change and registers it
 * live; none of them asks anyone.
 */
export interface ProviderAdmin {
  /** The live set: what is listed, and what every change is checked against before it is asked about. */
  readonly providers: ReadonlyMap<string, ProviderEntry>;
  /** The adapters a profile can be added on. Read each time the tool is described or called. */
  readonly available: readonly AvailableProvider[];
  /** Persist a new profile — its credentials are `${NAME}` references the vault holds — and register it. */
  add(cfg: ProviderConfig): Promise<void>;
  /** Persist and register a changed profile. Throws, with a message for the caller, when it cannot. */
  update(next: ProviderConfig): Promise<void>;
  /** `false` ⇒ no such entry. Throws, with a message for the caller, when it cannot be removed. */
  remove(name: string): Promise<boolean>;
  /** Create or repoint the alias `name` so it runs on the profile `target`, and persist it. Absent, this
   *  host stores no aliases, and the tool's `alias` action says so. */
  alias?(name: string, target: string): Promise<void>;
  /** The adapter `module` names, by any spelling this host knows, loading it if need be. Absent or
   *  undefined, it is looked for in `available` by module, label or index. */
  adapter?(module: string, ctx: ToolContext): Promise<ResolvedAdapter | undefined>;
  /** Why `endpoint` cannot be reached, or undefined when it can. Absent where a probe means nothing (a page,
   *  which CORS keeps from reaching most endpoints). */
  probe?(endpoint: string): Promise<string | undefined>;
  /** Why `cfg` cannot be stored as it is, or undefined when it can. */
  unstorable?(cfg: ProviderEntry): string | undefined;
  /** What an update costs here beyond the change itself, shown with its approval so it is seen before it
   *  happens (a regenerated block losing its comments, say). */
  readonly updateNote?: string;
  /** This host's part of the tool's description: where profiles are kept, and what that means. */
  readonly description?: string;
}

type ProviderInput =
  | { action: 'list' }
  | { action: 'add'; name: string; module: string; endpoint?: string; model?: string; credentialKey?: string;
      credentialEnvVar?: string; parameters?: ModelParameters; maxRounds?: number }
  | ({ action: 'update'; name: string } & ProviderPatch)
  | { action: 'remove'; name: string }
  | { action: 'alias'; name: string; alias: string };

type Events = AsyncGenerator<ToolEvent<ToolResultOf<'provider'>>, void>;

// The adapter's own factory, read from its module as the setup wizard reads it. Importing registers
// nothing, and a module already loaded is the same instance.
async function importedFactory(module: string): Promise<ProviderFactory | undefined> {
  try {
    const mod  = await import(/* @vite-ignore */ module) as Record<string, unknown>;
    const spec = (mod['plugin'] ?? (mod['default'] as Record<string, unknown> | undefined)?.['plugin']) as MatbotPluginSpec | undefined;
    return spec?.provider;
  } catch {
    return undefined;
  }
}

// A model the endpoint does not list is put to a gate rather than refused: an endpoint accepts names it
// does not list (an Azure deployment, an alias the matching does not know), and those must stay usable.
// `retry`: a keyed attempt follows if this one cannot list, so it does not report giving up.
type ModelVerdict = 'checked' | 'unchecked' | { refusal: string };

async function* confirmModel(
  factory: ProviderFactory | undefined,
  cfg:     ProviderConfig,
  ctx:     ToolContext,
  gate:    'provider.add-unlisted' | 'provider.update-unlisted',
  verb:    'Add' | 'Update',
  retry = false,
): AsyncGenerator<ToolEvent<ToolResultOf<'provider'>>, ModelVerdict> {
  const adapter = factory?.(cfg);
  if (adapter?.models === undefined) return 'unchecked';
  const check = await checkProviderModel(adapter, cfg, ctx.vault);
  switch (check.kind) {
    case 'listed':
      yield { type: 'stdout', chunk: `"${cfg.model}" is among the endpoint's models.\n` };
      return 'checked';
    case 'unchecked':
      if (!retry) yield { type: 'stdout', chunk: `Could not list the endpoint's models (${check.reason}); "${cfg.model}" is not checked.\n` };
      return 'unchecked';
    case 'unlisted': {
      const refusal = await confirmUnlistedModel(check, cfg, ctx, gate, verb);
      return refusal === undefined ? 'checked' : { refusal };
    }
  }
}

// The profile running this turn: the runner's word for it, else the one that answered last.
function runningProvider(ctx: ToolContext): string | undefined {
  if (ctx.provider !== undefined) return ctx.provider;
  for (let i = ctx.session.messages.length - 1; i >= 0; i--) {
    const msg = ctx.session.messages[i];
    if (msg?.role === 'assistant' && msg.providerName) return msg.providerName;
  }
  return undefined;
}

const result = (message: string): ToolEvent<ToolResultOf<'provider'>> => ({ type: 'result', value: { message } });

export function createProviderTool(admin: ProviderAdmin): Tool<ToolResultOf<'provider'>> {
  const adapterList = () => admin.available.length > 0
    ? admin.available.map((a, i) => `  ${i}. ${a.label}  (${a.module})`).join('\n')
    : '  (no provider adapter is loaded — add one with the `plugin` tool)';

  async function resolveAdapter(mod: string, ctx: ToolContext): Promise<ResolvedAdapter | undefined> {
    const byHost = await admin.adapter?.(mod, ctx);
    if (byHost !== undefined) return byHost;
    const idx = /^\d+$/.test(mod) ? Number(mod) : -1;
    return admin.available[idx]
      ?? admin.available.find(a => a.module === mod || a.label === mod)
      ?? admin.available.find(a => a.label.toLowerCase().includes(mod.toLowerCase()));
  }
  const factoryOf = async (a: ResolvedAdapter): Promise<ProviderFactory | undefined> => a.provider ?? importedFactory(a.module);

  // A reachability courtesy: a typo'd endpoint is otherwise found by the next turn failing.
  async function* probed(endpoint: string | undefined, name: string, gate: 'provider.add-unverified' | 'provider.update-unverified', verb: 'Add' | 'Update', ctx: ToolContext): AsyncGenerator<ToolEvent<ToolResultOf<'provider'>>, string | undefined> {
    if (endpoint === undefined || admin.probe === undefined) return undefined;
    yield { type: 'stdout', chunk: `Testing ${endpoint} …\n` };
    const err = await admin.probe(endpoint);
    if (err === undefined) {
      yield { type: 'stdout', chunk: 'Endpoint reachable.\n' };
      return undefined;
    }
    const permit = await ctx.gate({ gate, subject: { profile: name }, fallback: false,
                                    label: `Endpoint check failed: ${err}\n\n${verb} **"${name}"** anyway?` });
    return permit.allowed ? undefined : refusalMessage(permit);
  }

  async function* add(act: Extract<ProviderInput, { action: 'add' }>, ctx: ToolContext): Events {
    const { name, module: mod, endpoint, model, credentialKey, credentialEnvVar, parameters, maxRounds } = act;
    if (!name || !mod) { yield { type: 'error', message: 'add requires: name, module.' }; return; }
    const existing = admin.providers.get(name);
    if (existing !== undefined && isProviderAlias(existing)) {
      yield { type: 'error', message: `"${name}" is an alias of "${existing.alias}", which takes no settings of its own. Use action "alias" to point it at another profile, or add this profile under another name.` };
      return;
    }
    if (existing !== undefined) {
      yield result(`Profile "${name}" already exists. Use a different name, update it, or remove it first.`);
      return;
    }

    const found = await resolveAdapter(mod, ctx);
    if (found === undefined) {
      yield { type: 'error', message: `Unknown adapter "${mod}". Available:\n${adapterList()}` };
      return;
    }
    const factory = await factoryOf(found);

    // A self-contained adapter (a local demo LLM) needs no endpoint, model or key: asking for any of them, or
    // refusing to add without one, would be wrong for it. One that hints at an endpoint needs one.
    const resolvedModel = found.selfContained ? (model || found.modelHint || found.label) : model;
    if (!found.selfContained) {
      if (!endpoint && found.endpointHint !== undefined) { yield { type: 'error', message: 'add requires "endpoint" for this adapter.' }; return; }
      if (!resolvedModel) { yield { type: 'error', message: 'add requires "model" for this adapter.' }; return; }
    }

    // The key out-of-band — never through the conversation, and held here until the profile is approved.
    // A blank answer means no credentials (an unauthenticated local server); it does not abort the add.
    const credField = credentialKey ?? 'apiKey';
    let typed = '';
    if (!found.selfContained && !credentialEnvVar) {
      typed = (await ctx.prompt({
        name: credField, type: 'password',
        label: `${credField} for provider "${name}" (leave blank if none required; not added to the conversation):`,
      })).trim();
    }

    const unverified = yield* probed(endpoint || undefined, name, 'provider.add-unverified', 'Add', ctx);
    if (unverified !== undefined) { yield result(unverified); return; }

    // Without the credential first, and so before the approval: that sends nothing secret. One that lists
    // without a key (OpenRouter, a local server) is then checked at the cost of no extra question.
    const bare: ProviderConfig = {
      name, module: found.module, model: resolvedModel ?? '',
      ...(endpoint ? { endpoint } : {}),
      ...(parameters !== undefined ? { parameters } : {}),
      ...(maxRounds  !== undefined ? { maxRounds }  : {}),
    };
    const unstorable = admin.unstorable?.(bare);
    if (unstorable !== undefined) { yield { type: 'error', message: `Cannot add "${name}": ${unstorable}.` }; return; }
    const keyed = credentialEnvVar !== undefined || typed !== '';
    const keyless = found.selfContained ? 'unchecked' : yield* confirmModel(factory, bare, ctx, 'provider.add-unlisted', 'Add', keyed);
    if (typeof keyless === 'object') { yield result(keyless.refusal); return; }

    const permit = await ctx.gate({ gate: 'provider.add', subject: { profile: name }, fallback: false,
                                    label: `Add provider profile **"${name}"** (${bare.model} via ${found.module})?` });
    if (!permit.allowed) { yield result(refusalMessage(permit)); return; }

    // With the credential only after the approval: until then nothing has agreed it may go there.
    if (keyless === 'unchecked' && keyed && !found.selfContained) {
      const withKey = { ...bare, credentials: { [credField]: credentialEnvVar !== undefined ? `\${${credentialEnvVar}}` : typed } };
      const verdict = yield* confirmModel(factory, withKey, ctx, 'provider.add-unlisted', 'Add');
      if (typeof verdict === 'object') { yield result(verdict.refusal); return; }
    }

    let reference = credentialEnvVar;
    if (reference === undefined && typed !== '') {
      // createSecret may return another name (an existing key the value already lives under, or a key name
      // the user typed instead of the secret): the profile references what it returns.
      reference = await ctx.vault.createSecret(credentialKeyName(name), typed);
      yield { type: 'stdout', chunk: `The key is stored in the vault as ${reference}.\n` };
    }
    const cfg: ProviderConfig = { ...bare, ...(reference !== undefined ? { credentials: { [credField]: `\${${reference}}` } } : {}) };
    try {
      await admin.add(cfg);
    } catch (e) {
      yield { type: 'error', message: `Failed to add provider: ${e instanceof Error ? e.message : String(e)}` };
      return;
    }
    yield result(`Profile "${name}" added and active (adapter: ${found.label}).`);
  }

  async function* update(act: Extract<ProviderInput, { action: 'update' }>, ctx: ToolContext): Events {
    const { action: _a, name, ...patch } = act;
    if (!name) { yield { type: 'error', message: 'update requires a "name".' }; return; }
    const entry = admin.providers.get(name);
    if (entry === undefined) {
      // An error, not a result: a trigger, `invokeTool` or `POST /tools/provider` cannot tell a prose
      // "no profile named…" apart from a successful update.
      yield { type: 'error', message: `No profile named "${name}" found. Configured profiles: ${[...admin.providers.values()].map(e => `"${describeProvider(e)}"`).join(', ')}.` };
      return;
    }
    if (isProviderAlias(entry)) {
      yield { type: 'error', message: `"${name}" is an alias of "${entry.alias}", and has no fields of its own to update. Use action "alias" to point it at another profile, or update "${entry.alias}" itself.` };
      return;
    }
    const cur = entry;
    const supplied = patchedFields(patch);
    if (supplied.length === 0) {
      yield result('Nothing to update. Supply at least one of model, endpoint, parameters, maxRounds — null to clear a field. To change the API key use "plugin store-key"; to change the adapter module, remove the profile and add it again.');
      return;
    }

    // A credential that would have followed the endpoint to another origin is detached here, so `next`
    // sends its credential only where `cur` already did.
    const next  = applyProviderPatch(cur, patch, ctx.vault);
    const moved = movedCredentialKeys(cur, next);
    const unstorable = admin.unstorable?.(next);
    if (unstorable !== undefined) { yield { type: 'error', message: `Cannot update "${name}": ${unstorable}.` }; return; }

    const unverified = yield* probed(patch.endpoint ?? undefined, name, 'provider.update-unverified', 'Update', ctx);
    if (unverified !== undefined) { yield result(unverified); return; }

    if (patch.model !== undefined || patch.endpoint !== undefined) {
      const adapter = await admin.adapter?.(cur.module, ctx);
      const factory = adapter?.provider ?? await importedFactory(cur.module);
      const verdict = yield* confirmModel(factory, next, ctx, 'provider.update-unlisted', 'Update');
      if (typeof verdict === 'object') { yield result(verdict.refusal); return; }
    }

    const show = (v: unknown): string => v === undefined ? '(unset)' : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v);
    // A credential is shown by the key it names, never by value: a literal secret in the store would
    // otherwise be printed into a prompt every attached client receives.
    const refs = (c: Record<string, string> | undefined): string =>
      Object.values(c ?? {}).map(v => /^\$\{[^}]+\}$/.test(v) ? v : '(a literal value)').join(', ');
    const diff = [
      ...supplied.map(f => `  ${f}: ${show(cur[f])} → ${show(next[f])}`),
      ...(moved.length > 0 ? [`  credentials: ${refs(cur.credentials)} → ${refs(next.credentials)}`] : []),
    ].join('\n');
    const detached = moved.length > 0
      ? `\n\n**Its credential does not go with it**: the new endpoint is another origin, so the profile will read ${moved.join(', ')} instead, which is not set until supplied with \`plugin store-key\`.`
      : '';
    const permit = await ctx.gate({ gate: 'provider.update', subject: { profile: name }, fallback: false,
                                    label: `Update provider profile **"${name}"**?\n${diff}${detached}` +
                                           (admin.updateNote !== undefined ? `\n\n_(${admin.updateNote})_` : '') });
    if (!permit.allowed) { yield result(refusalMessage(permit)); return; }

    try {
      await admin.update(next);
    } catch (e) {
      yield { type: 'error', message: e instanceof Error ? e.message : String(e) };
      return;
    }
    // Not refused when it is the profile running this turn: the adapter running it was resolved already, so
    // nothing about this turn changes. Say when it takes effect rather than saying no.
    const running   = runningProvider(ctx);
    const runningAs = running === undefined ? undefined : admin.providers.get(running);
    const isCurrent = running === name || (runningAs !== undefined && isProviderAlias(runningAs) && runningAs.alias === name);
    yield result(`Profile "${name}" updated: ${supplied.join(', ')}.`
      + (isCurrent ? ' It is the profile running this turn, so the change takes effect on the next one.' : '')
      + movedCredentialNote(moved));
  }

  async function* remove(name: string, ctx: ToolContext): Events {
    if (!name) { yield { type: 'error', message: 'remove requires a "name".' }; return; }
    if (runningProvider(ctx) === name) {
      yield result(`Cannot remove "${name}" — it is the provider currently running this turn. Switch providers first.`);
      return;
    }
    const entry = admin.providers.get(name);
    if (entry === undefined) { yield result(`No profile named "${name}" found.`); return; }
    const blocked = removalProblem(admin.providers, name);
    if (blocked !== undefined) { yield { type: 'error', message: blocked }; return; }
    // Counted in profiles: aliases run nothing of their own, so they are no replacement for the last.
    if (!isProviderAlias(entry) && [...admin.providers.values()].filter(e => !isProviderAlias(e)).length <= 1) {
      yield result(`Cannot remove "${name}" — it is the only configured provider. Add a replacement profile first.`);
      return;
    }
    const permit = await ctx.gate({ gate: 'provider.remove', subject: { profile: name }, fallback: false,
                                    label: isProviderAlias(entry)
                                      ? `Remove provider alias **"${name}"** (of "${entry.alias}")?`
                                      : `Remove provider profile **"${name}"**?` });
    if (!permit.allowed) { yield result(refusalMessage(permit)); return; }
    let ok: boolean;
    try { ok = await admin.remove(name); }
    catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e) }; return; }
    yield result(ok ? `${isProviderAlias(entry) ? 'Alias' : 'Profile'} "${name}" removed.` : `No profile named "${name}" found.`);
  }

  async function* alias(name: string, target: string, ctx: ToolContext): Events {
    if (!name || !target) { yield { type: 'error', message: 'alias requires "name" (the alias) and "alias" (the profile it runs on).' }; return; }
    if (admin.alias === undefined) { yield { type: 'error', message: 'This host does not store provider aliases.' }; return; }
    const cur = admin.providers.get(name);
    if (cur !== undefined && !isProviderAlias(cur)) {
      yield { type: 'error', message: `"${name}" is a provider profile, not an alias. Choose another name, or remove the profile first.` };
      return;
    }
    if (cur?.alias === target) { yield result(`"${name}" is already an alias of "${target}".`); return; }
    const problem = aliasProblem(admin.providers, { name, alias: target });
    if (problem !== undefined) { yield { type: 'error', message: `${problem} Configured: ${describeProviders(admin.providers)}.` }; return; }

    // Gated though nothing new is configured: retargeting a role name sends everything that uses it — every
    // message a pinned classifier judges, say — to another model and endpoint.
    const runsOn = admin.providers.get(target);
    const via    = runsOn !== undefined && !isProviderAlias(runsOn) ? ` (${runsOn.model} via ${runsOn.module})` : '';
    const permit = await ctx.gate({ gate: 'provider.alias', subject: { profile: name }, fallback: false,
                                    label: cur !== undefined
                                      ? `Point provider alias **"${name}"** at **"${target}"**${via}, instead of "${cur.alias}"?`
                                      : `Add provider alias **"${name}"** for **"${target}"**${via}?` });
    if (!permit.allowed) { yield result(refusalMessage(permit)); return; }
    try { await admin.alias(name, target); }
    catch (e) { yield { type: 'error', message: e instanceof Error ? e.message : String(e) }; return; }
    yield result(`"${name}" now runs on "${target}"${via}, from the next call that uses it.`);
  }

  const executor: ToolExecutor<ToolResultOf<'provider'>> = {
    async *execute(input: unknown, ctx: ToolContext) {
      const act = input as ProviderInput;
      switch (act.action) {
        case 'list':
          yield { type: 'result', value: {
            providers: providerRows(admin.providers, cfg => ({
              name: cfg.name, module: cfg.module, model: cfg.model,
              hasCredentials: cfg.credentials !== undefined && Object.keys(cfg.credentials).length > 0,
              ...(cfg.endpoint   !== undefined ? { endpoint:   cfg.endpoint   } : {}),
              ...(cfg.parameters !== undefined ? { parameters: cfg.parameters } : {}),
              ...(cfg.maxRounds  !== undefined ? { maxRounds:  cfg.maxRounds  } : {}),
            })),
            adapters: [...admin.available],
          } };
          return;
        case 'add':    yield* add(act, ctx); return;
        case 'update': yield* update(act, ctx); return;
        case 'remove': yield* remove(act.name, ctx); return;
        case 'alias':  yield* alias(act.name, act.alias, ctx); return;
        default:
          yield { type: 'error', message: `Unknown action "${String((act as { action: string }).action)}".` };
      }
    },
  };

  return {
    name: 'provider',
    // Built when READ: the tool is registered before any plugin loads (so a plugin can shadow it), when no
    // adapter is loaded yet, and it names the adapters and profiles there are now. The host's copies of a
    // tool keep a getter a getter (`copyTool`).
    get description() {
      const profiles = admin.providers.size > 0
        ? [...admin.providers.values()].map(e => `"${describeProvider(e)}"`).join(', ')
        : '(none — use add to create the first one)';
      return 'Manage LLM provider profiles — the named model configurations matbot can talk to, each an adapter + ' +
        'endpoint + model + credential + optional generation parameters and per-turn round ceiling. Profiles are ' +
        'what a conversation runs on.' + (admin.description !== undefined ? ` ${admin.description}` : '') + '\n\n' +
        'ACTIONS\n' +
        '  list   — every profile and alias, and the adapters a profile can be added on.\n' +
        '  add    — create a named profile. The key is asked for out-of-band, never through the conversation; a ' +
        'blank answer means none is needed. Or name a secret the vault already holds as `credentialEnvVar`. ' +
        '`credentialKey` is the credential field (default apiKey).\n' +
        '  update — change model, endpoint, parameters or maxRounds on a profile. See UPDATE.\n' +
        '  remove — delete a profile or an alias. Refused for the only profile, the one running this turn, or one ' +
        'an alias points at.\n' +
        '  alias  — create an alias, or point one at another profile: `name` is the alias, `alias` the profile it ' +
        'runs on. See ALIASES.\n\n' +
        'UPDATE  (a renamed model, a moved endpoint, a parameter change)\n' +
        '  Supply the name plus only the fields to change; an explicit null CLEARS one (endpoint, parameters, ' +
        'maxRounds — a profile must keep a model). `parameters` is replaced WHOLESALE, not merged: `list` first and ' +
        'send back everything to keep. It cannot change the credential (`plugin store-key` writes a new value under ' +
        'the name the profile already references) or the adapter module (remove and add again). Takes effect on the ' +
        'next turn.\n\n' +
        'ALIASES  (a stable name for a ROLE, e.g. "text_classifier")\n' +
        '  An alias stands for one profile and carries nothing else. Name it wherever a provider name is fixed (a ' +
        'pinned setting, a function run outside any turn) and point it elsewhere later without touching those. Its ' +
        'target must be a profile, never another alias. `list` reports an alias as its profile\'s row under the ' +
        'alias\'s name, with `alias` set.\n\n' +
        'ADAPTERS  (the `module` for add: its module, its label, or its index)\n' +
        `${adapterList()}\n` +
        'A `selfContained` adapter (a local demo LLM) needs no endpoint, model or key — omit them.\n\n' +
        `CONFIGURED PROFILES\n  ${profiles}\n\n` +
        'MAX ROUNDS  (maxRounds, a sibling of model/endpoint — NOT a parameter)\n' +
        '  Ceiling on the agentic rounds (one model call plus its tool batch) one turn may take on this profile. ' +
        'Omit for none. Per profile because that is how spend varies.\n\n' +
        'PARAMETERS  (the `parameters` object). NB: an example — they are passed to the endpoint unmodified, and are ' +
        'model/provider specific\n' +
        '  maxTokens   — integer, maximum output tokens\n' +
        '  temperature — float 0.0–1.0\n' +
        '  topP        — float, nucleus sampling probability\n' +
        '  thinking    — { type: "enabled", budgetTokens: <int> }  (Anthropic extended thinking; set maxTokens > budgetTokens)\n' +
        '  promptCache — boolean, opt-in Anthropic-style cache_control breakpoints (openai-compat adapter only)\n\n' +
        'GUIDANCE  When a user asks to add an LLM, ask for: the adapter (above); the model name; the endpoint URL ' +
        '(required where the adapter hints at one); where the key comes from (a secret already stored, or typed now); ' +
        'and a descriptive profile name.';
    },
    inputSchema: {
      type:     'object',
      required: ['action'],
      properties: {
        action:   { type: 'string', enum: ['list', 'add', 'update', 'remove', 'alias'],
                    description: 'list: show all profiles. add: create a new profile. update: change fields on an existing profile. remove: delete a profile or alias. alias: create or repoint an alias.' },
        name:     { type: 'string', description: 'Profile or alias name (add/update/remove/alias).' },
        alias:    { type: 'string', description: 'The profile the alias named by `name` runs on (alias only).' },
        module:   { type: 'string', description: 'Adapter — its module, label, or index from `list` (add only; update cannot change it).' },
        // `['string','null']` here and below: null is update's clear signal, and inputSchema is an
        // enforcement point (json-validation) as well as documentation.
        endpoint: { type: ['string', 'null'], description: 'Base URL of the provider API (add; omit for a selfContained adapter, or to use the adapter\'s default. update: null clears it).' },
        model:    { type: 'string', description: 'Model identifier, e.g. "claude-sonnet-4-6" (add/update; omit for a selfContained adapter). Checked against the models the endpoint lists, where it lists them; one it does not list needs the user to confirm it, and the refusal names the closest listed ids.' },
        credentialKey:    { type: 'string', description: 'Credential field name, default "apiKey" (add only — update never touches credentials; use "plugin store-key").' },
        credentialEnvVar: { type: 'string', description: 'The name of a secret the vault already holds, to use as the credential. If omitted the user is asked for the key (add only).' },
        parameters: {
          type:                 ['object', 'null'],
          additionalProperties: true,
          description:          'Generation parameters: maxTokens, temperature, topP, thinking, etc. (add/update). On update this REPLACES the whole object — list first and send back everything you want to keep; null clears it.',
        },
        maxRounds: {
          type:        ['integer', 'null'],
          minimum:     1,
          description: 'Per-turn ceiling on agentic rounds (one model call plus its tool batch). Not a generation parameter — never sent to the endpoint (add/update; null on update clears it).',
        },
      },
    },
    executor,
  };
}
