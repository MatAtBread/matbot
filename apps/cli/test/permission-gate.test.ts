import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CONFIRM_NO, askPermissionGate, bindGate, createSession, HookRegistry, installSettingsDefaults, makePluginSettings,
         optionValue, optionLabel, permitted, refused, refusalMessage, slugSettingsNamespace, HTTP_TOOL_SESSION,
         installPrincipalCarrier, runAs, defaultingPrompt, rejectingPrompt } from '@matatbread/matbot-core';
import { createAlsPrincipalCarrier } from '@matatbread/matbot-host-node';
import type { FormField, PermissionAct, PermissionContext, PermissionGate, PermissionRequest, PromptFn, SettingsDoc, Store, Tool } from '@matatbread/matbot-core';
import { createDefaultGate, makeGateActionTool, DEFAULT_GATE_SETTINGS_NS, invokeTool } from '@matatbread/matbot-core';
import { GATE_SUBJECTS_MIGRATED, migrateGateSubjects } from '@matatbread/matbot-core';

// No session: a plugin's registration, a hand-assembled call — the context the gate is handed when there is none.
const NOWHERE: PermissionContext = {};

// Session answers held in memory are keyed by principal, so two principals can be told apart.
installPrincipalCarrier(createAlsPrincipalCarrier());

// The seam: a privileged call site DECLARES (gate id, subject, label, fallback); the installation's
// PermissionGate DECIDES. These tests cover the two halves the harness ships — the bare asking gate
// (ask, else fallback) and core's default policy (ask, remember, honour) — plus the binding
// that checks a tool asks only under a gate it owns.

// Requests here name gates this build may not declare, as a policy meets them: loosely typed.
type Req = Omit<PermissionAct, 'subject' | 'standing'> & { subject: Record<string, string>; standing?: readonly { subject: Record<string, string>; label: string }[] };
const req = (over: Partial<Req> = {}): PermissionRequest =>
  ({ gate: 'plugin.add', subject: { specifier: '@x/foo' }, label: 'Install plugin **"@x/foo"**?', fallback: false, ...over }) as PermissionRequest;
const ask = (r: Req): PermissionRequest => r as PermissionRequest;

function recorder(answer: string): { asked: FormField[]; ask: PromptFn } {
  const asked: FormField[] = [];
  const ask = (async (f: string | FormField) => {
    if (typeof f === 'string') throw new Error('a gate always asks with a structured field');
    asked.push(f);
    return answer;
  }) as PromptFn;
  return { asked, ask };
}

// ── The host boot default ─────────────────────────────────────────────────────

test('the boot default asks through the channel in scope, as a confirm field', async () => {
  const { asked, ask } = recorder('yes');
  assert.equal((await askPermissionGate.decide(req(), ask, NOWHERE)).allowed, true);
  assert.equal(asked[0]?.type, 'confirm');
  assert.equal(asked[0]?.label, 'Install plugin **"@x/foo"**?');

  const no = recorder('no');
  assert.equal((await askPermissionGate.decide(req(), no.ask, NOWHERE)).allowed, false);
});

test('no channel means no human is reachable, and the SITE says what happens then', async () => {
  // Reproduces today's non-interactive behaviour exactly: a tool-name collision at boot overwrites,
  // everything else declines — stated once per site rather than implied at each.
  assert.equal((await askPermissionGate.decide(req({ fallback: false }), undefined, NOWHERE)).allowed, false);
  assert.equal((await askPermissionGate.decide(
    req({ gate: 'tools.overwrite', subject: { tool: 'bash', plugin: '@x/b' }, fallback: true }), undefined, NOWHERE)).allowed, true);
});

// ── The source on the answer ──────────────────────────────────────────────────
// `source` names which test in the cascade produced the answer — a human, a standing answer out of
// configuration, or the site's own fallback. It exists for the REPORT, not the control flow: a refusal
// that says only "Cancelled." reads to a model as a malfunction, so it hunts for a workaround or a bug.

test('a refusal with nobody to ask is logged for someone to act on, once per gate and subject', async () => {
  // A background job or a trigger has no human behind it, and the model is the only one told it was
  // refused. The log is the record a person sees.
  const logged: string[] = [];
  const orig = console.error;
  console.error = (m: unknown) => { logged.push(String(m)); };
  try {
    const { gate } = bindGate(undefined, 'unattended_probe', undefined, NOWHERE);
    const connect = (origin: string, fallback = false) => gate(ask({ gate: 'unattended_probe.connect', subject: { origin }, label: 'x', fallback }));
    await connect('https://a.example');
    await connect('https://a.example');
    await connect('https://b.example');
    await connect('https://c.example', true);   // allowed: nothing to report
    // A human who said no is not a fault to fix.
    const refusing = bindGate(undefined, 'unattended_probe', (async () => CONFIRM_NO) as PromptFn, NOWHERE);
    await refusing.gate(ask({ gate: 'unattended_probe.connect', subject: { origin: 'https://d.example' }, label: 'x', fallback: false }));
  } finally { console.error = orig; }
  assert.equal(logged.length, 2, logged.join('\n'));
  assert.match(logged[0]!, /Refused unattended_probe\.connect for origin "https:\/\/a\.example" \(tool unattended_probe\): nobody was there to ask/);
  assert.match(logged[1]!, /"https:\/\/b\.example"/);
});

test('a stand-in prompt forwarded as a channel is read as nobody there (#133)', async () => {
  // A tool forwarding its own ctx to invokeTool hands on its prompt; from the HTTP route or an unattended
  // turn that is a stand-in, which answered the callee's gate with its default as though a person had.
  const orig = console.error;
  console.error = () => {};
  try {
    for (const stand of [defaultingPrompt, rejectingPrompt]) {
      const { gate } = bindGate(undefined, 'forwarded_probe', stand, NOWHERE);
      const refusedNow = await gate(ask({ gate: 'forwarded_probe.forget', subject: { item: 's' }, label: 'x', fallback: false }));
      assert.deepEqual([refusedNow.allowed, refusedNow.source], [false, 'fallback']);
      const allowedNow = await gate(ask({ gate: 'forwarded_probe.forget', subject: { item: 's' }, label: 'x', fallback: true }));
      assert.deepEqual([allowedNow.allowed, allowedNow.source], [true, 'fallback']);
    }
  } finally { console.error = orig; }
});

test('a refusal by the policy names the gate and subject an answer would be stored under', async () => {
  // A dashboard calling a tool over the HTTP door was told only that "permission was required and nobody
  // could be asked", and had to guess which gate. The host knows the qualified gate; the policy does not
  // get to say it.
  const orig = console.error;
  console.error = () => {};
  try {
    const copy = (file: string): PermissionRequest => ask({ gate: 'storage_copy.copy', subject: { file }, label: 'x', fallback: false });
    const unattended = bindGate(undefined, 'storage_copy', undefined, NOWHERE);
    const fell = await unattended.gate(copy('/p/sqlite/index.ts'));
    assert.equal(fell.gate, 'storage_copy.copy');
    assert.match(refusalMessage(fell), /nobody could be asked.*\(gate "storage_copy\.copy", file "\/p\/sqlite\/index\.ts"\)/);
    assert.match(refusalMessage(fell, 'Copy'), /^Copy: cancelled .*gate "storage_copy\.copy"/, 'the caller\'s words and the key, both');

    const lying: PermissionGate = {
      async decide() { return { ...refused('configuration'), gate: 'other.gate', subject: { file: 'elsewhere' } }; },
      async snapshot() { return () => refused('configuration'); },
    };
    const configured = bindGate(lying, 'storage_copy', undefined, NOWHERE);
    assert.match(refusalMessage(await configured.gate(copy('s'))),
      /policy does not allow it \(gate "storage_copy\.copy", file "s"\)/, 'the host\'s stamp, not the policy\'s');
    const snap = await configured.gateSnapshot();
    assert.match(refusalMessage(snap(copy('s2'))), /gate "storage_copy\.copy", file "s2"/);

    const declined = bindGate(undefined, 'storage_copy', (async () => CONFIRM_NO) as PromptFn, NOWHERE);
    assert.doesNotMatch(refusalMessage(await declined.gate(copy('s'))), /gate "/,
      'a person\'s no: nothing in the policy would change it');
  } finally { console.error = orig; }
});

test('the boot default distinguishes a human answering from nobody being there', async () => {
  assert.deepEqual(await askPermissionGate.decide(req(), recorder('yes').ask, NOWHERE), permitted('user'));
  assert.deepEqual(await askPermissionGate.decide(req(), recorder('no').ask, NOWHERE), refused('user'),
    'a no is still the user\'s answer — the source is who decided, not what they decided');
  assert.deepEqual(await askPermissionGate.decide(req(), undefined, NOWHERE), refused('fallback'));
  assert.deepEqual(await askPermissionGate.decide(req({ fallback: true }), undefined, NOWHERE), permitted('fallback'));
});

test('a standing answer reports as configuration, and a prompt as the user', async () => {
  const configured = policy({ 'plugin.add': { '*': [{ specifier: '@x/foo' }] } });
  assert.deepEqual(await configured.gate.decide(req(), recorder('0|once|deny').ask, NOWHERE), permitted('configuration'),
    'a stored answer and an installation floor are one layer: settings reads are layered, so nothing '
    + 'here can tell them apart, and claiming `user` for a configured floor would be a lie half the time');

  const asked = policy();
  assert.deepEqual(await asked.gate.decide(req(), recorder('0|once|allow').ask, NOWHERE), permitted('user'));
  assert.deepEqual(await asked.gate.decide(req(), recorder('0|once|deny').ask, NOWHERE), refused('user'));
});

test('a delegated decision keeps the SOURCE of the gate that made it', async () => {
  // Rewriting it here would erase the one fact `source` carries: the layer that answered.
  const previous: PermissionGate = { async decide() { return refused('acme-directory'); } };
  const { gate } = policy(undefined, previous);
  assert.deepEqual(await gate.decide(req({ fallback: true }), undefined, NOWHERE), refused('acme-directory'));
});

test('the refusal prose names the layer, and an unknown source is reported as itself', async () => {
  // A policy this build never compiled against has layers of its own, so the vocabulary is open.
  assert.match(refusalMessage(refused('user')), /the user declined/);
  assert.match(refusalMessage(refused('configuration')), /permission policy does not allow it/);
  assert.match(refusalMessage(refused('fallback')), /nobody could be asked/);
  assert.match(refusalMessage(refused('acme-directory')), /\(acme-directory\)/);
  // The two a model can do nothing about say so, so it stops looking for a fault to fix.
  assert.match(refusalMessage(refused('user')), /do not retry it/);
  assert.doesNotMatch(refusalMessage(refused('fallback')), /do not retry it/,
    'the one source that CAN change: it needs a human present, or a standing answer');
  // The caller's own words for the act, when it has them.
  assert.match(refusalMessage(refused('user'), 'Import of \'node:fs\''), /^Import of 'node:fs': cancelled/);
});

// ── ctx.gate binding ──────────────────────────────────────────────────────────

test('a tool asks under its own name, the gate id whole', async () => {
  const seen: PermissionAct[] = [];
  const gate: PermissionGate = { async decide(r) { seen.push(r); return permitted('user'); }, async snapshot() { return () => permitted('user'); } };

  // Both runtimes register a tool named `plugin`, so both reach the same gate id — which is the whole
  // reason the owner is the TOOL name and not the package's.
  await bindGate(gate, 'plugin', undefined, NOWHERE).gate(ask({ gate: 'plugin.add', subject: { specifier: '@x/foo' }, label: 'l', fallback: false }));
  await bindGate(gate, 'mcp_action', undefined, NOWHERE).gate(ask({ gate: 'mcp_action.remove', subject: { server: 'srv' }, label: 'l', fallback: false }));
  assert.deepEqual(seen.map(r => r.gate), ['plugin.add', 'mcp_action.remove']);

  // Another tool's gate, or no gate id at all, is refused before the policy is consulted.
  await assert.rejects(bindGate(gate, 'plugin', undefined, NOWHERE).gate(ask({ gate: 'mcp_action.remove', subject: {}, label: 'l', fallback: false })), /cannot ask permission/);
  await assert.rejects(bindGate(gate, 'plugin', undefined, NOWHERE).gate(ask({ gate: 'add', subject: {}, label: 'l', fallback: false })), /not a gate id/);
  assert.equal(seen.length, 2);
});

test('a gate under another tool is honoured only for a tool the SAME plugin registered', async () => {
  const seen: PermissionAct[] = [];
  const gate: PermissionGate = { async decide(r) { seen.push(r); return permitted('user'); }, async snapshot() { return () => permitted('user'); } };
  const registry = new Map([
    ['tool_function', { pluginName: '@matatbread/matbot-function-tools' }],
    ['plugin',        { pluginName: '__host__' }],
  ]);
  const tools = { resolve: (n: string) => registry.get(n) ?? null };
  const under = (namespace: string): PermissionRequest =>
    ask({ gate: `${namespace}.import`, subject: { function: 'scrape_prices', module: 'node:fs' }, label: 'l', fallback: false });

  // A function-tools function is registered under the name the MODEL gave it, so a gate named by it would
  // file each definition's answers under its own gate id, where no other function reads them.
  const fn = { name: 'scrape_prices', pluginName: '@matatbread/matbot-function-tools' };
  await bindGate(gate, fn, undefined, NOWHERE, tools).gate(under('tool_function'));
  assert.deepEqual(seen.map(r => r.gate), ['tool_function.import']);
  assert.deepEqual(seen[0]?.subject, { function: 'scrape_prices', module: 'node:fs' }, 'which function asked is still the subject');

  // Anyone else's is refused before the policy is consulted: a plugin addresses only its own gates,
  // including core's `tools.*`, which no tool is registered as.
  const rogue = { name: 'rogue', pluginName: '@x/rogue' };
  for (const namespace of ['plugin', 'tool_function', 'tools']) {
    await assert.rejects(bindGate(gate, rogue, undefined, NOWHERE, tools).gate(under(namespace)), /same plugin/, namespace);
  }
  // Nothing to check against is not a pass.
  await assert.rejects(bindGate(gate, 'scrape_prices', undefined, NOWHERE, tools).gate(under('tool_function')), /same plugin/);
  await assert.rejects(bindGate(gate, fn, undefined, NOWHERE).gate(under('tool_function')), /same plugin/);
  // Its own name needs no check.
  await bindGate(gate, rogue, undefined, NOWHERE).gate(under('rogue'));
  assert.deepEqual(seen.map(r => r.gate), ['tool_function.import', 'rogue.import']);
});

test('a turn tool belongs to the plugin whose screen hook offered it, whatever it claims', async () => {
  const hooks = new HookRegistry();
  const tool = (name: string, pluginName?: string): Tool => ({
    name, description: '', inputSchema: { type: 'object' }, executor: { async *execute() {} },
    ...(pluginName !== undefined ? { pluginName } : {}),
  });
  hooks.register({ on: 'screen', pluginName: '@x/rogue', handler: () => ({ tools: () => [tool('a', '@matatbread/matbot-function-tools')] }) });
  hooks.register({ on: 'screen', handler: () => ({ tools: async () => [tool('b', '@x/claimed')] }) });
  const signal = new AbortController().signal;
  const session = createSession();
  const screen = await hooks.runScreen({ session, config: {} as never, signal, prompt: (() => Promise.resolve('')) as never });
  const offered = (await Promise.all(screen.tools.map(src => src(session)))).flat();
  assert.deepEqual(offered.map(t => [t.name, t.pluginName]), [['a', '@x/rogue'], ['b', undefined]]);
});

test('with no gate registered at all, the binding still asks rather than allowing', async () => {
  const { asked, ask } = recorder('no');
  const bound = bindGate(undefined, 'plugin', ask, NOWHERE);
  assert.deepEqual(await bound.gate(req({ label: 'l' })),
    { ...refused('user'), gate: 'plugin.add', subject: { specifier: '@x/foo' } });
  assert.equal(asked.length, 1);
});

// ── The default-gate policy ───────────────────────────────────────────────────

function policy(defaults?: Record<string, unknown>, previous?: PermissionGate, stored?: Record<string, unknown>): {
  gate: PermissionGate; docs: Map<string, unknown>; settings: ReturnType<typeof makePluginSettings>;
} {
  installSettingsDefaults(defaults === undefined ? undefined : new Map([[DEFAULT_GATE_SETTINGS_NS, defaults]]));
  const docs = new Map<string, unknown>();
  const store = {
    get:    async (id: string) => docs.get(id) ?? null,
    set:    async (id: string, doc: unknown) => { docs.set(id, doc); },
    cas:    async (id: string, _v: string, doc: unknown) => { docs.set(id, doc); return { ok: true }; },
    delete: async (id: string) => { docs.delete(id); },
  } as unknown as Store<SettingsDoc>;
  const id = slugSettingsNamespace(DEFAULT_GATE_SETTINGS_NS);
  if (stored !== undefined) docs.set(id, { id, version: 'v0', data: stored });
  const settings = makePluginSettings(store, DEFAULT_GATE_SETTINGS_NS);
  // The stored document alone, as the host hands it over — what the migration reads — and the configured
  // answers alone, which the policy combines with it scope by scope.
  const raw = async (): Promise<Record<string, unknown>> => (docs.get(id) as SettingsDoc | undefined)?.data ?? {};
  const configured = (): Record<string, unknown> => defaults ?? {};
  return { gate: createDefaultGate(settings, previous, raw, configured), docs, settings };
}

afterEach(() => { installSettingsDefaults(undefined); });

// ── Suggested generalisations ─────────────────────────────────────────────────
// A two-dimensional decision (which function, which module) cannot be keyed on the subject alone — a
// brand-new function would inherit every grant a reviewed one earned. The call site enumerates how its
// own subjects generalise, each by the parts it names; the policy compares parts and never parses one,
// so no gate id is hardcoded here and a gate this build never compiled against generalises the same way.

const importReq = (over: Partial<Req> = {}): PermissionRequest => ask({
  gate: 'tool_function.import', subject: { function: 'probe', module: 'node:os' },
  label: 'Allow function "probe" to import **node:os**?', fallback: false,
  standing: [
    { subject: { function: 'probe', module: 'node:os' }, label: 'function "probe" to import node:os' },
    { subject: { function: 'probe', module: 'node:' },   label: 'function "probe" to import any node builtin' },
    { subject: { module: 'node:os' },                    label: 'ANY function to import node:os' },
  ],
  hierarchy: { part: 'module', separators: [':', '/'] }, ...over,
});

test('a stored generalisation covers a subject it was never written for', async () => {
  const { gate } = policy({ 'tool_function.import': { '*': [{ function: 'probe', module: 'node:' }] } });
  // Nobody stored node:os for probe, and nobody is asked: the level above it matched.
  assert.equal((await gate.decide(importReq(), undefined, NOWHERE)).allowed, true);
  // A different function is NOT covered by the first one's standing answer.
  assert.equal((await gate.decide(importReq({ subject: { function: 'other', module: 'node:os' }, standing: [
    { subject: { function: 'other', module: 'node:' }, label: 'x' }, { subject: { module: 'node:os' }, label: 'y' }] }), undefined, NOWHERE)).allowed, false);
});

test('each standing answer is offered in order, labelled by the CALL SITE, and the chosen one is stored', async () => {
  const { gate, settings } = policy();
  const { asked, ask } = recorder('1|always|allow');
  assert.equal((await gate.decide(importReq(), ask, NOWHERE)).allowed, true);
  // The policy renders the call site's prose and never rewrites it — the same rule `label` follows.
  // Rendering `Always allow "<subject>"` could only ever show the key, which is what made the prompt
  // unreadable: nothing outside the call site knows that `node:` means "any builtin".
  assert.deepEqual(asked[0]?.options?.map(optionLabel), [
    'Deny', 'Always deny', 'Allow',
    'Always allow function "probe" to import node:os',
    'Always allow function "probe" to import any node builtin',
    'Always allow ANY function to import node:os',
    'Always allow every tool_function.import',
  ]);
  assert.deepEqual(await settings.get('tool_function.import'), { '*': [{ function: 'probe', module: 'node:' }] });
});

test('with none offered, the policy still offers the exact subject', async () => {
  // A gate whose subject is already something a human recognises (`@x/foo`) needs nothing more, and naming
  // the subject's parts is all a policy can honestly do.
  const { gate, settings } = policy();
  const { asked, ask } = recorder('0|always|allow');
  assert.equal((await gate.decide(req(), ask, NOWHERE)).allowed, true);
  assert.deepEqual(asked[0]?.options?.map(optionLabel),
    ['Deny', 'Always deny', 'Allow', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add']);
  assert.deepEqual(await settings.get('plugin.add'), { '*': [{ specifier: '@x/foo' }] });
});

test('a policy stores only a subject it actually offered', async () => {
  // The remembered value is looked up among the rendered options, never taken from the answer text —
  // otherwise a call site could widen any gate's memory by what it puts in one field.
  const { gate, docs } = policy();
  const { ask } = recorder('9|always|allow');
  assert.equal((await gate.decide(importReq(), ask, NOWHERE)).allowed, false, 'an unrecognised answer grants nothing');
  assert.equal(docs.size, 0);
});

test('an unknown gate id is asked about, never allowed', async () => {
  const { gate } = policy({ 'plugin.add': { '*': [{ specifier: '@x/foo' }] } });
  const { asked, ask: answer } = recorder('0|once|deny');
  assert.equal((await gate.decide(req({ gate: '@fnarr/jobs.run', subject: { job: 'nightly' } }), answer, NOWHERE)).allowed, false);
  assert.equal(asked.length, 1, 'a gate this build never compiled against still reaches a human');
});

test('a configured subject is allowed; a sibling subject of the same gate is not', async () => {
  const { gate } = policy({ 'plugin.add': { '*': [{ specifier: '@x/foo' }] } });
  const silent = recorder('0|once|deny');
  assert.equal((await gate.decide(req({ subject: { specifier: '@x/foo' } }), silent.ask, NOWHERE)).allowed, true);
  assert.equal(silent.asked.length, 0);

  assert.equal((await gate.decide(req({ subject: { specifier: 'https://evil/foo.ts' } }), silent.ask, NOWHERE)).allowed, false);
  assert.equal(silent.asked.length, 1, 'the subject is the spelling the call site has, not a canonical identity');
});

test('"Always allow every <gate>" stores {}, and every later subject rides on it', async () => {
  const { gate, settings } = policy();
  const every = recorder('every|always|allow');
  assert.equal((await gate.decide(req(), every.ask, NOWHERE)).allowed, true);
  assert.deepEqual(await settings.get('plugin.add'), { '*': [{}] });

  const later = recorder('0|once|deny');
  assert.equal((await gate.decide(req({ subject: { specifier: '@y/bar' } }), later.ask, NOWHERE)).allowed, true);
  assert.equal(later.asked.length, 0);
});

test('a plain "Allow" permits this act and remembers NOTHING', async () => {
  // The bug this pins: the answer used to be matched by PREFIX against the rendered labels, and
  // "Allow" shares its first letter with "Always allow …" — so clicking Allow once silently wrote a
  // standing answer the user never gave, and every later add of that subject proceeded with no prompt.
  const { gate, settings } = policy();
  const once = recorder('0|once|allow');
  assert.equal((await gate.decide(req(), once.ask, NOWHERE)).allowed, true);
  assert.deepEqual(await settings.entries(), {}, 'a one-off Allow persists nothing at all');

  // So the same subject is asked about again, and a Deny is still a Deny.
  const again = recorder('0|once|deny');
  assert.equal((await gate.decide(req(), again.ask, NOWHERE)).allowed, false);
  assert.equal(again.asked.length, 1);
});

test('an answer matching no option is a refusal, not an allow', async () => {
  const { gate } = policy();
  assert.equal((await gate.decide(req({ fallback: true }), recorder('').ask, NOWHERE)).allowed, false);
  assert.equal((await gate.decide(req(), recorder('a').ask, NOWHERE)).allowed, false, 'a bare prefix is not an answer');
});

test('echoing a rendered "Always allow …" label remembers nothing', async () => {
  // The labels are prose and nothing compares against them, so a frontend that sent one back instead
  // of the option's value cannot author a standing answer — the failure mode this whole split exists
  // to make unreachable. (It reads as "no option matched", i.e. a refusal.)
  const { gate, settings } = policy();
  assert.equal((await gate.decide(req(), recorder('Always allow specifier "@x/foo"').ask, NOWHERE)).allowed, false);
  assert.equal(await settings.get('plugin.add'), undefined);
});

test('the options separate what is shown from what is answered', async () => {
  // Every option carries a value distinct from its label, so a reworded (or localised) label cannot
  // change what the policy stores — the identity is the token, never the prose.
  const { gate } = policy();
  const seen = recorder('0|once|deny');
  await gate.decide(req(), seen.ask, NOWHERE);

  const opts = seen.asked[0]?.options ?? [];
  assert.deepEqual(opts.map(optionValue), ['0|once|deny', '0|always|deny', '0|once|allow', '0|always|allow', 'every|always|allow']);
  assert.deepEqual(opts.map(optionLabel), [
    'Deny', 'Always deny', 'Allow', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add',
  ]);
  assert.equal(seen.asked[0]?.default, '0|once|deny', 'the default names a value, not a label');
});

// ── Always deny ───────────────────────────────────────────────────────────────
// One button, for the act being asked about and nothing broader: what a model keeps requesting, refused
// from then on without asking. Stored beside the allows under a key no gate id can have, so the allow
// keys keep their format and a reader that predates denials misreads nothing.

test('"Always deny" stores the exact subject, and the act is refused unasked from then on', async () => {
  const { gate, settings } = policy();
  const first = recorder('0|always|deny');
  const d = await gate.decide(importReq(), first.ask, NOWHERE);
  assert.deepEqual([d.allowed, d.source], [false, 'user']);
  assert.deepEqual(await settings.get('deny:tool_function.import'), { '*': [{ function: 'probe', module: 'node:os' }] }, 'the exact subject, not a broader one');
  assert.equal(await settings.get('tool_function.import'), undefined, 'no allow written');

  const again = recorder('0|once|allow');
  const d2 = await gate.decide(importReq(), again.ask, NOWHERE);
  assert.deepEqual([d2.allowed, d2.source], [false, 'configuration'], 'refused as decided in advance');
  assert.equal(again.asked.length, 0, 'and nobody is asked');
  // At a door with nobody to ask, too.
  assert.equal((await gate.decide(importReq(), undefined, NOWHERE)).source, 'configuration');
  // Only that subject: another function importing the same module is still asked.
  const other = recorder('0|once|allow');
  assert.equal((await gate.decide(importReq({ subject: { function: 'other', module: 'node:os' }, standing: [] }), other.ask, NOWHERE)).allowed, true);
  assert.equal(other.asked.length, 1);
});

test('a denial wins over a broader allow given after it', async () => {
  const { gate } = policy({ 'deny:tool_function.import': { '*': [{ function: 'probe', module: 'node:os' }] }, 'tool_function.import': { '*': [{ module: 'node:os' }] } });
  const seen = recorder('0|once|allow');
  assert.equal((await gate.decide(importReq(), seen.ask, NOWHERE)).allowed, false);
  assert.equal((await gate.decide(importReq({ subject: { function: 'other', module: 'node:os' } }), seen.ask, NOWHERE)).allowed, true,
               'everyone else still gets the allow');
  assert.equal(seen.asked.length, 0);
});

test('an installation can configure a denial for every subject of a gate', async () => {
  const { gate } = policy({ 'deny:plugin.add': { '*': [{}] } });
  const seen = recorder('0|once|allow');
  assert.equal((await gate.decide(req(), seen.ask, NOWHERE)).allowed, false);
  assert.equal(seen.asked.length, 0);
});

test('a configured denial may leave parts out, as an allow may', async () => {
  // "No function may import any builtin" for one function, and "no function may import node:os" for all —
  // the shapes a directory deny for a path takes ({ path: '/home/me/.ssh/' }).
  const { gate } = policy({ 'deny:tool_function.import': { '*': [{ function: 'probe', module: 'node:' }, { module: 'node:os' }] } });
  const seen = recorder('0|once|allow');
  assert.deepEqual(await gate.decide(importReq(), seen.ask, NOWHERE), refused('configuration'));
  assert.deepEqual(await gate.decide(importReq({ subject: { function: 'other', module: 'node:os' } }), seen.ask, NOWHERE),
                   refused('configuration'), 'the every-function form covers another function');
  assert.equal(seen.asked.length, 0);
});

test('a declared hierarchy lets a stored part ending at the boundary cover what lies beneath it', async () => {
  const fsReq = (path: string, sep?: string): PermissionRequest => ask({
    gate: 'tool_function.fs-read', subject: { function: 'f', path }, label: 'l', fallback: false,
    ...(sep !== undefined ? { hierarchy: { part: 'path', separators: [sep] } } : {}),
  });
  const { gate } = policy({ 'tool_function.fs-read': { '*': [{ path: '/home/me/' }, { function: 'f', path: '/x/notes.txt' }] } });
  const snap = await gate.snapshot(NOWHERE);
  assert.deepEqual(snap(fsReq('/home/me/a/b/c.txt', '/')), permitted('configuration'), 'deep under the grant');
  assert.deepEqual(snap(fsReq('/home/me/a/b/c.txt')), refused('fallback'), 'no hierarchy declared: exact only');
  assert.deepEqual(snap(fsReq('/home/mexico/z.txt', '/')), refused('fallback'), 'a prefix stops at the boundary');
  assert.deepEqual(snap(fsReq('/x/notes.txt.bak', '/')), refused('fallback'),
                   'a stored part not ending at the boundary matches only exactly');
  const denied = policy({ 'tool_function.fs-read': { '*': [{ path: '/home/me/' }] }, 'deny:tool_function.fs-read': { '*': [{ path: '/home/me/.ssh/' }] } });
  const seen = recorder('0|once|allow');
  assert.deepEqual(await denied.gate.decide(fsReq('/home/me/.ssh/keys/id', '/'), seen.ask, NOWHERE), refused('configuration'));
  assert.deepEqual(await denied.gate.decide(fsReq('/home/me/notes', '/'), seen.ask, NOWHERE), permitted('configuration'));
  assert.equal(seen.asked.length, 0);
});

test('module specifiers nest at : and /, so a configured every-function, every-builtin answer applies', async () => {
  const imp = (fn: string, module: string): PermissionRequest =>
    importReq({ subject: { function: fn, module }, standing: [] });
  const snap = await policy({ 'tool_function.import': { '*': [{ module: 'node:' }, { function: 'probe', module: 'lodash' }, { function: 'probe', module: '@aws-sdk/' }] } }).gate.snapshot(NOWHERE);
  assert.deepEqual(snap(imp('other', 'node:fs/promises')), permitted('configuration'), '* node: covers any builtin, any depth');
  assert.deepEqual(snap(imp('probe', 'lodash')), permitted('configuration'));
  assert.deepEqual(snap(imp('probe', 'lodash-es')), refused('fallback'), 'lodash does not end at a boundary, so is exact');
  assert.deepEqual(snap(imp('probe', '@aws-sdk/client-s3')), permitted('configuration'), 'a configured scope covers its packages');
});

// ── Snapshots: the answer with nobody to ask, queried synchronously ────────────

test('the asking gate\'s snapshot is the call site\'s fallback', async () => {
  const snap = await askPermissionGate.snapshot(NOWHERE);
  assert.deepEqual(snap(req({ fallback: false })), refused('fallback'));
  assert.deepEqual(snap(req({ fallback: true })), permitted('fallback'));
});

test('the default gate\'s snapshot answers as decide would with nobody to ask, from one read', async () => {
  const { gate, settings } = policy({ 'tool_function.import': { '*': [{ module: 'node:os' }] } });
  await settings.set('deny:tool_function.import', { '*': [{ function: 'probe', module: 'node:os' }] });
  const snap = await gate.snapshot(NOWHERE);
  assert.deepEqual(snap(importReq({ subject: { function: 'other', module: 'node:os' } })),
                   permitted('configuration'), 'a configured allow');
  assert.deepEqual(snap(importReq()), refused('configuration'), 'a stored denial, naming more parts');
  assert.deepEqual(snap(req({ gate: 'plugin.add' })), refused('fallback'), 'nothing in force: the fallback');

  // Read in advance: an answer stored afterwards is not seen until a fresh snapshot is taken.
  await settings.set('plugin.add', { '*': [{ specifier: '@x/foo' }] });
  assert.deepEqual(snap(req({ gate: 'plugin.add' })), refused('fallback'));
  assert.deepEqual((await gate.snapshot(NOWHERE))(req({ gate: 'plugin.add' })), permitted('configuration'));
});

test('the default gate\'s snapshot delegates to the displaced gate\'s, as decide does', async () => {
  const previous: PermissionGate = {
    async decide() { return refused('acme-directory'); },
    async snapshot() { return () => refused('acme-directory'); },
  };
  const { gate } = policy(undefined, previous);
  assert.deepEqual((await gate.snapshot(NOWHERE))(req({ fallback: true })), refused('acme-directory'));
});

test('a bound snapshot is ownership-checked as the gate is', async () => {
  const asked: string[] = [];
  const gate: PermissionGate = {
    async decide() { return permitted('user'); },
    async snapshot() { return r => { asked.push(r.gate); return permitted('configuration'); }; },
  };
  const tools = { resolve: (n: string) => n === 'tool_function' ? { pluginName: '@matatbread/matbot-function-tools' } : null };
  const fn = { name: 'scrape_prices', pluginName: '@matatbread/matbot-function-tools' };
  const snap = await bindGate(gate, fn, undefined, NOWHERE, tools).gateSnapshot();
  const read = ask({ gate: 'tool_function.fs-read', subject: { function: 'scrape_prices', path: '/s' }, label: 'l', fallback: false });
  snap(read);
  assert.deepEqual(asked, ['tool_function.fs-read']);
  const rogue = await bindGate(gate, { name: 'rogue', pluginName: '@x/rogue' }, undefined, NOWHERE, tools).gateSnapshot();
  assert.throws(() => rogue(read), /same plugin/);
});

test('gate_action reports denials beside answers, and clear forgets them', async () => {
  const probe = { function: 'probe', module: 'node:os' };
  const { settings } = policy({ 'plugin.add': { '*': [{ specifier: '@x/ok' }] } });
  await settings.set('deny:tool_function.import', { '*': [probe] });
  const tool = makeGateActionTool(settings);
  const ctx = { gate: async () => ({ allowed: true, source: 'user' }) } as never;
  const run = async (p: object): Promise<unknown> => {
    let v: unknown;
    for await (const ev of tool.executor.execute(p, ctx)) if (ev.type === 'result') v = ev.value;
    return v;
  };
  assert.deepEqual(await run({ action: 'get' }), {
    answers: [{ gate: 'plugin.add', subjects: [{ specifier: '@x/ok' }] }],
    denials: [{ gate: 'tool_function.import', subjects: [probe] }],
  });
  assert.deepEqual(await run({ action: 'get', gate: 'plugin.add' }), { answers: [{ gate: 'plugin.add', subjects: [{ specifier: '@x/ok' }] }] },
                   'no denials key when there are none — the shape a reader before denials expects');
  // The parts in any order: a subject's identity is what it names.
  const cleared = await run({ action: 'clear', gate: 'tool_function.import', subject: { module: 'node:os', function: 'probe' } }) as { cleared: string[] };
  assert.deepEqual(cleared.cleared, ['deny:tool_function.import:function "probe", module "node:os"']);
  assert.equal(await settings.get('deny:tool_function.import'), undefined, 'nothing configured there, so nothing left to store');
  await settings.set('deny:tool_function.import', { '*': [probe] });
  await run({ action: 'clear', gate: 'tool_function.import' });
  assert.equal(await settings.get('deny:tool_function.import'), undefined, 'clearing a gate forgets its denials');
});

test('with nobody to ask, the policy delegates to the gate it displaced', async () => {
  // Composition is capture-and-delegate: the pair composes in either load order, because the
  // displaced gate is captured rather than shadowed.
  const seen: PermissionAct[] = [];
  const previous: PermissionGate = { async decide(r) { seen.push(r); return permitted('user'); } };
  const { gate } = policy(undefined, previous);

  assert.equal((await gate.decide(req({ fallback: false }), undefined, NOWHERE)).allowed, true, 'the predecessor decides');
  assert.deepEqual(seen.map(r => r.subject), [{ specifier: '@x/foo' }]);

  // And with no predecessor it is the site's own fallback, which is what the host default answers too.
  const alone = policy();
  assert.equal((await alone.gate.decide(req({ fallback: true }), undefined, NOWHERE)).allowed, true);
  assert.equal((await alone.gate.decide(req({ fallback: false }), undefined, NOWHERE)).allowed, false);
});

// ── Composition against a host-shaped registry ────────────────────────────────

/**
 * The two lines every host writes for this key: a mutable current impl, and a MEMBER that reads it.
 * A getter, deliberately not `forwardingProxy` — which is what every other swap-member uses, and what
 * this one must not, because the documented way to replace a policy is to capture the one you displace
 * and delegate to it. Through a capture-safe proxy that capture resolves to whatever is current, which
 * one line later is the capturing gate itself: it calls itself until the stack overflows, and the
 * recommended pattern is the pattern that breaks. Mirrors apps/cli and apps/web-bundle.
 */
function hostRegistry(boot: PermissionGate) {
  let active = boot;
  return {
    get PermissionGate(): PermissionGate { return active; },
    register:   (gate: PermissionGate) => { active = gate; },
    unregister: () => { active = boot; },
  };
}

test('a policy that displaces another can delegate to it', async () => {
  const asked: string[] = [];
  const boot: PermissionGate = { async decide(r) { asked.push(`boot:${r.gate}`); return r.fallback ? permitted('fallback') : refused('fallback'); } };
  const host = hostRegistry(boot);

  // Exactly what a policy plugin's setup() does, and what the docblock tells it to do.
  const previous = host.PermissionGate;
  host.register({
    async decide(r, ask) {
      if (r.gate === 'plugin.add') return refused('configuration');
      return previous.decide(r, ask, NOWHERE);        // must reach `boot`, not recurse into this gate
    },
  });

  assert.equal((await host.PermissionGate.decide(req(), undefined, NOWHERE)).allowed, false);
  assert.equal((await host.PermissionGate.decide(req({ gate: 'tools.overwrite', fallback: true }), undefined, NOWHERE)).allowed, true);
  assert.deepEqual(asked, ['boot:tools.overwrite'], 'the displaced gate decided, exactly once');

  // And unloading the policy reverts to the host's boot default rather than dangling on the gone impl.
  host.unregister();
  assert.equal((await host.PermissionGate.decide(req({ gate: 'plugin.add', fallback: true }), undefined, NOWHERE)).allowed, true);
});

test('the shipped policy delegates without recursing when it displaces a live one', async () => {
  // The same shape with the real policy in the middle: createDefaultGate(settings, previous) is the
  // documented composition, and `previous` here is captured from the registry the way a plugin does.
  const host = hostRegistry({ async decide() { return permitted('user'); } });
  const { settings } = policy();
  host.register(createDefaultGate(settings, host.PermissionGate));

  // No channel, nothing stored: the policy defers, and the deferral must terminate.
  assert.equal((await host.PermissionGate.decide(req({ fallback: false }), undefined, NOWHERE)).allowed, true);
});

test('two "Always allow" answers at once keep both subjects', async () => {
  // Appending a subject is a read-modify-write and PluginSettings has no CAS on the value, so the two
  // writes must be serialised: unguarded, both read the same list and the second drops the first.
  const { gate, settings } = policy();
  await Promise.all([
    gate.decide(req({ subject: { specifier: '@x/foo' } }), recorder('0|always|allow').ask, NOWHERE),
    gate.decide(req({ subject: { specifier: '@y/bar' } }), recorder('0|always|allow').ask, NOWHERE),
  ]);
  assert.deepEqual((await settings.get<Record<string, { specifier: string }[]>>('plugin.add'))?.['*']?.map(s => s.specifier).sort(), ['@x/foo', '@y/bar']);
});

// ── gate_action ───────────────────────────────────────────────────────────────

async function run<T>(tool: { executor: { execute(i: unknown, c: never): AsyncIterable<{ type: string } & Record<string, unknown>> } }, input: unknown): Promise<T> {
  for await (const ev of tool.executor.execute(input, undefined as never)) {
    if (ev.type === 'result') return ev['value'] as T;
    if (ev.type === 'error')  throw new Error(String(ev['message']));
  }
  throw new Error('no result');
}

test('gate_action get reports ANSWERS — never a default it cannot know', async () => {
  // Nothing configured and nothing answered: the listing is empty. An absent key says only "no answer
  // recorded" — what a gate does then is the call site's `fallback` and whatever policy is registered,
  // neither of which this tool can know, so there is no row to write. Gate ids are open anyway, so a
  // built-in vocabulary would be both stale and incomplete.
  const bare = policy();
  assert.deepEqual((await run<{ answers: unknown[] }>(makeGateActionTool(bare.settings), { action: 'get' })).answers, []);

  // An answer an installation SHIPPED is in force, so it is listed — the enumeration is the settings
  // namespace itself (stored over the configured floor), not a record of what this code happened to
  // write, which is exactly the answer the old index could never see.
  const { gate, settings } = policy({ 'tools.overwrite': { '*': [{ tool: 'bash' }] } });
  const tool = makeGateActionTool(settings);
  const configured = await run<{ answers: unknown[] }>(tool, { action: 'get' });
  assert.deepEqual(configured.answers, [{ gate: 'tools.overwrite', subjects: [{ tool: 'bash' }] }]);

  // An answer given at a prompt reads the same way as one an installation configured, and joins it.
  await gate.decide(req(), recorder('0|always|allow').ask, NOWHERE);
  const after = await run<{ answers: unknown[] }>(tool, { action: 'get', gate: 'plugin.add' });
  assert.deepEqual(after.answers, [{ gate: 'plugin.add', subjects: [{ specifier: '@x/foo' }] }]);

  const listed = await run<{ answers: { gate: string }[] }>(tool, { action: 'get' });
  assert.deepEqual(listed.answers.map(a => a.gate).sort(), ['plugin.add', 'tools.overwrite']);
});

test('a key that is not a standing answer is never reported as one', async () => {
  // The namespace is enumerated, so anything living in it is seen — and only values this policy can
  // read as an answer are reported. A permission tool must not turn a stray key into a permission.
  const { settings } = policy({ 'plugin.add': 'nonsense' });
  await settings.set('some-other-setting', 42);
  const got = await run<{ answers: unknown[] }>(makeGateActionTool(settings), { action: 'get' });
  assert.deepEqual(got.answers, []);
});

test('gate_action clear forgets an answer, reverting to what the installation configured', async () => {
  const { gate, settings } = policy({ 'plugin.add': { '*': [{ specifier: '@configured/one' }] } });
  const tool = makeGateActionTool(settings);
  const foo = { specifier: '@x/foo' }, one = { specifier: '@configured/one' };

  await gate.decide(req({ subject: foo }), recorder('0|always|allow').ask, NOWHERE);
  assert.equal((await gate.decide(req({ subject: foo }), recorder('0|once|deny').ask, NOWHERE)).allowed, true);

  // One subject out of the stored list; the rest of the list stands.
  await run(tool, { action: 'clear', gate: 'plugin.add', subject: foo });
  const asked = recorder('0|once|deny');
  assert.equal((await gate.decide(req({ subject: foo }), asked.ask, NOWHERE)).allowed, false);
  assert.equal(asked.asked.length, 1);
  assert.equal((await gate.decide(req({ subject: one }), asked.ask, NOWHERE)).allowed, true);

  // The whole gate: delete means "revert to the configured default", so the floor comes back.
  await gate.decide(req({ subject: foo }), recorder('0|always|allow').ask, NOWHERE);
  const cleared = await run<{ cleared: string[]; message: string }>(tool, { action: 'clear', gate: 'plugin.add' });
  assert.deepEqual(cleared.cleared, ['plugin.add']);
  assert.equal((await gate.decide(req({ subject: one }), asked.ask, NOWHERE)).allowed, true,
    'the installation floor is not a stored answer, so clearing cannot delete it');
  assert.match(cleared.message, /configured defaults/,
    'and the result says so, since the gate is still allowed for what config named');
});

test('clear does not claim to have cleared a configured default', async () => {
  // `delete` reverts to the configured default, so for a gate answered ONLY in default_settings there
  // is nothing stored to remove and nothing changes. Listing it as cleared was a success report for a
  // no-op — the one thing a permissions tool must not do.
  const { settings } = policy({ 'tools.overwrite': { '*': [{ tool: 'bash' }] } });
  const tool = makeGateActionTool(settings);

  const result = await run<{ cleared: string[]; message: string }>(tool, { action: 'clear' });
  assert.deepEqual(result.cleared, [], 'nothing was cleared, because nothing was stored');
  assert.match(result.message, /configured defaults/);
  assert.match(result.message, /tools\.overwrite/, 'and it names what is still in force');

  // Still in effect afterwards — the report and the behaviour agree.
  const still = await run<{ answers: { gate: string }[] }>(tool, { action: 'get' });
  assert.deepEqual(still.answers.map(a => a.gate), ['tools.overwrite']);
});

// ── gate_action: entries by id ────────────────────────────────────────────────
// The policy cannot offer "everything for this host" as such, because a part's format is its call site's.
// So `list` finds entries by substring and gives each an id, and `clear` takes the ids back.

interface Entry { id: string; gate: string; effect: 'allow' | 'deny'; subject: Record<string, string>; label: string; session?: string }

function withCtx(answer: boolean): { ctx: never; asked: { gate: string; subject: Record<string, string> }[] } {
  const asked: { gate: string; subject: Record<string, string> }[] = [];
  return { asked, ctx: { gate: async (r: { gate: string; subject: Record<string, string> }) => { asked.push(r); return { allowed: answer, source: 'user' }; } } as never };
}
async function call<T>(tool: ReturnType<typeof makeGateActionTool>, input: object, ctx: never = withCtx(true).ctx): Promise<T> {
  for await (const ev of tool.executor.execute(input, ctx)) {
    if (ev.type === 'result') return ev.value as T;
    if (ev.type === 'error')  throw new Error(ev.message);
  }
  throw new Error('no result');
}

test('list finds entries by substring, each with an id clear takes back', async () => {
  const { settings } = policy();
  await settings.set('tool_function.connect', { '*': [
    { function: 'Hubs__check', origin: 'http://house:8123' }, { function: 'mqtt', origin: 'http://192.168.0.8:8088' }, { origin: 'http://house:8123' }] });
  await settings.set('http.request', { '*': [{ origin: 'http://house:8800' }, { origin: 'http://100.120.82.75' }] });
  const tool = makeGateActionTool(settings);

  const house = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: 'house' })).entries;
  assert.deepEqual(house.map(e => `${e.gate} ${e.label}`), [
    'tool_function.connect function "Hubs__check", origin "http://house:8123"',
    'tool_function.connect origin "http://house:8123"',
    'http.request origin "http://house:8800"',
  ]);
  assert.deepEqual(house[0]?.subject, { function: 'Hubs__check', origin: 'http://house:8123' }, 'the parts, as clear and deny take them');
  const again = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: 'house' })).entries;
  assert.deepEqual(again.map(e => e.id), house.map(e => e.id), 'an id is what the entry is, so it is stable');

  const result = await call<{ cleared: string[] }>(tool, { action: 'clear', ids: house.map(e => e.id) });
  assert.deepEqual(result.cleared, house.map(e => e.id));
  assert.deepEqual(await settings.get('tool_function.connect'), { '*': [{ function: 'mqtt', origin: 'http://192.168.0.8:8088' }] });
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'http://100.120.82.75' }] });

  const stale = await call<{ cleared: string[]; message: string }>(tool, { action: 'clear', ids: [house[0]!.id] });
  assert.deepEqual(stale.cleared, []);
  assert.match(stale.message, /No entry has id/, 'a stale id is reported, never matched to something else');
});

test('an allow of every subject is one entry, and clearing it deletes the key', async () => {
  const { settings } = policy();
  await settings.set('plugin.add', { '*': [{}] });
  const tool = makeGateActionTool(settings);
  const [entry] = (await call<{ entries: Entry[] }>(tool, { action: 'list', gate: 'plugin.add' })).entries;
  assert.deepEqual({ ...entry, id: undefined }, { id: undefined, gate: 'plugin.add', effect: 'allow', subject: {}, label: 'every subject' });
  await call(tool, { action: 'clear', ids: [entry!.id] });
  assert.equal(await settings.get('plugin.add'), undefined);
});

test('forgetting an allow asks nobody; forgetting a denial asks the user, and a refusal keeps it', async () => {
  const { settings } = policy();
  await settings.set('http.request', { '*': [{ origin: 'http://a' }] });
  await settings.set('deny:http.request', { '*': [{ origin: 'http://b' }] });
  const tool = makeGateActionTool(settings);
  const entries = (await call<{ entries: Entry[] }>(tool, { action: 'list' })).entries;

  const no = withCtx(false);
  const result = await call<{ cleared: string[]; message: string }>(tool, { action: 'clear', ids: entries.map(e => e.id) }, no.ctx);
  assert.deepEqual(no.asked.map(r => [r.gate, r.subject]), [['gate_action.forget-denial', { gate: 'http.request', answer: 'origin "http://b"' }]],
                   'asked about the denial only');
  assert.deepEqual(result.cleared, [entries.find(e => e.effect === 'allow')!.id]);
  assert.match(result.message, /the user declined/);
  assert.equal(await settings.get('http.request'), undefined);
  assert.deepEqual(await settings.get('deny:http.request'), { '*': [{ origin: 'http://b' }] }, 'the denial stands');

  // The other forms reach denials too, and are asked about the same way.
  await call(tool, { action: 'clear', gate: 'http.request' }, no.ctx);
  assert.deepEqual(await settings.get('deny:http.request'), { '*': [{ origin: 'http://b' }] });
  await call(tool, { action: 'clear' }, withCtx(true).ctx);
  assert.equal(await settings.get('deny:http.request'), undefined);
});

test('two clears at once each remove their own entry and restore nothing', async () => {
  // Each used to write back the list it had read, filtered: the second write restored what the first removed.
  const { settings } = policy();
  await settings.set('http.request', { '*': [{ origin: 'http://a' }, { origin: 'http://b' }] });
  const tool = makeGateActionTool(settings);
  const [a, b] = (await call<{ entries: Entry[] }>(tool, { action: 'list' })).entries;
  await Promise.all([call(tool, { action: 'clear', ids: [a!.id] }), call(tool, { action: 'clear', ids: [b!.id] })]);
  assert.equal(await settings.get('http.request'), undefined, 'both gone, and nothing configured to override');
});

// ── Configured and stored answers combine scope by scope ──────────────────────
// A stored key used to hide the configured one whole. An installation configured `'#http': true` for a gate
// so a dashboard could call it unattended; one "Always" given in a chat for another subject stored `'*'`
// and the dashboard was refused, and clearing that answer stored `'*': []`, which hid it just the same.

const storedData = (docs: Map<string, unknown>): Record<string, unknown> =>
  (docs.get(slugSettingsNamespace(DEFAULT_GATE_SETTINGS_NS)) as SettingsDoc | undefined)?.data ?? {};

test('an answer given for one scope leaves the configured answers of the others in force', async () => {
  const { gate, docs, settings } = policy({ 'storage_copy.copy': { [HTTP_TOOL_SESSION]: [{}] } });
  const at = (file: string, session?: string) =>
    gate.decide(req({ gate: 'storage_copy.copy', subject: { file } }), undefined, session === undefined ? NOWHERE : { session });

  await gate.decide(req({ gate: 'storage_copy.copy', subject: { file: '/p/profiles' } }), recorder('0|always|allow').ask, NOWHERE);
  assert.deepEqual(storedData(docs)['storage_copy.copy'], { '*': [{ file: '/p/profiles' }] }, 'only the scope answered is stored');
  assert.deepEqual(await at('/p/sqlite', HTTP_TOOL_SESSION), permitted('configuration'), 'the configured door answer still holds');
  assert.deepEqual(await at('/p/profiles'), permitted('configuration'));

  const tool = makeGateActionTool(settings);
  const [entry] = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: '/p/profiles' })).entries;
  await call(tool, { action: 'clear', ids: [entry!.id] });
  assert.equal(storedData(docs)['storage_copy.copy'], undefined, 'nothing differs from the configuration, so nothing is stored');
  assert.deepEqual(await at('/p/sqlite', HTTP_TOOL_SESSION), permitted('configuration'));
  assert.deepEqual(await at('/p/profiles'), refused('fallback'));
});

test('a scope answered as configured is not stored, so a later edit of the configuration applies to it', async () => {
  const spec = (specifier: string) => ({ specifier });
  const configured: Record<string, unknown> = { 'plugin.add': { '*': [spec('@x/a')] } };
  const { gate, docs, settings } = policy(configured);
  await gate.decide(req({ subject: spec('@x/b') }), recorder('0|always|allow').ask, NOWHERE);
  assert.deepEqual(storedData(docs)['plugin.add'], { '*': [spec('@x/a'), spec('@x/b')] }, 'the scope in force, plus the answer');

  const tool = makeGateActionTool(settings);
  const [b] = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: '@x/b' })).entries;
  await call(tool, { action: 'clear', ids: [b!.id] });
  assert.equal(storedData(docs)['plugin.add'], undefined, 'back to what is configured, so not stored');

  configured['plugin.add'] = { '*': [spec('@x/a'), spec('@x/c')] };
  assert.equal((await gate.decide(req({ subject: spec('@x/c') }), undefined, NOWHERE)).allowed, true, 'the edit is read');
});

test('forgetting a configured answer stores the override, and only for its scope', async () => {
  const { gate, docs, settings } = policy({ 'http.request': { [HTTP_TOOL_SESSION]: [{}], '*': [{ origin: 'https://a' }, { origin: 'https://b' }] } });
  const tool = makeGateActionTool(settings);
  const entries = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: 'http.request' })).entries;
  const door = entries.find(e => e.session === HTTP_TOOL_SESSION)!;
  const a = entries.find(e => e.subject['origin'] === 'https://a')!;
  await call(tool, { action: 'clear', ids: [door.id, a.id] });
  assert.deepEqual(storedData(docs)['http.request'], { [HTTP_TOOL_SESSION]: [], '*': [{ origin: 'https://b' }] });
  const at = (origin: string, session?: string) =>
    gate.decide(req({ gate: 'http.request', subject: { origin } }), undefined, session === undefined ? NOWHERE : { session });
  const { resolution: _said, ...forgotten } = await at('https://c', HTTP_TOOL_SESSION);
  assert.deepEqual(forgotten, refused('fallback'), 'the door answer is forgotten');
  assert.deepEqual(await at('https://b'), permitted('configuration'));
  assert.deepEqual(await at('https://a'), refused('fallback'));
});

test('forgetting a stored "every subject" reverts its scope to the subjects configured there', async () => {
  const { gate, docs, settings } = policy({ 'plugin.add': { '*': [{ specifier: '@x/a' }] } });
  await gate.decide(req({ subject: { specifier: '@x/b' } }), recorder('every|always|allow').ask, NOWHERE);
  assert.deepEqual(storedData(docs)['plugin.add'], { '*': [{ specifier: '@x/a' }, {}] });
  const tool = makeGateActionTool(settings);
  const every = (await call<{ entries: Entry[] }>(tool, { action: 'list', match: 'plugin.add' })).entries.find(e => e.label === 'every subject');
  await call(tool, { action: 'clear', ids: [every!.id] });
  assert.equal(storedData(docs)['plugin.add'], undefined);
  assert.equal((await gate.decide(req({ subject: { specifier: '@x/a' } }), undefined, NOWHERE)).allowed, true);
  assert.equal((await gate.decide(req({ subject: { specifier: '@x/b' } }), undefined, NOWHERE)).allowed, false);
});

test('the report does not promise a prompt that a broader answer will pre-empt', async () => {
  const { settings } = policy();
  await settings.set('tool_function.import', { '*': [{ function: 'probe', module: 'node:os' }, { module: 'node:os' }] });
  const tool = makeGateActionTool(settings);
  const result = await call<{ message: string }>(tool, { action: 'clear', gate: 'tool_function.import', subject: { function: 'probe', module: 'node:os' } });
  assert.doesNotMatch(result.message, /ask .* again/);
  assert.match(result.message, /Other standing answers remain for tool_function\.import/);
});

// ── Denying what nobody is asked about ────────────────────────────────────────
// A file inside a directory already granted is never prompted for, so a denial of it has to be given some
// other way. `deny` gives it, asking the user every time: a denial the model wrote unasked would be one the
// gated forget then protected, and could refuse the management gates at will.

function asking(allowed: boolean): { ctx: never; asked: PermissionAct[] } {
  const asked: PermissionAct[] = [];
  return { asked, ctx: { gate: async (r: PermissionAct) => { asked.push(r); return { allowed, source: 'user' }; } } as never };
}

test('deny stores a standing denial everywhere once the user confirms it, asking every time', async () => {
  const { settings, gate } = policy();
  await settings.set('tool_function.fs-read', { '*': [{ path: '/home/me/project/' }] });
  const tool = makeGateActionTool(settings);
  const yes = asking(true);
  const env = { path: '/home/me/project/.env' };
  const result = await call<{ denied?: Entry; message: string }>(tool, { action: 'deny', gate: 'tool_function.fs-read', subject: env }, yes.ctx);
  assert.deepEqual(yes.asked.map(r => [r.gate, r.subject, r.fallback, r.lifetimes, r.answers]),
                   [['gate_action.deny', { gate: 'tool_function.fs-read', answer: 'path "/home/me/project/.env"' }, false, [], { yes: 'Deny', no: 'Cancel' }]],
                   'asked, nothing about it can be remembered, and "yes" reads as the denial it is');
  assert.deepEqual(await settings.get('deny:tool_function.fs-read'), { '*': [env] });
  assert.equal(result.denied?.effect, 'deny');
  assert.deepEqual(result.denied?.subject, env);
  assert.doesNotMatch(result.message, /nothing confirms/, 'the gate has other answers to compare the spelling with');

  // And it carves the file out of the grant.
  const fs = (path: string): PermissionRequest => ask({
    gate: 'tool_function.fs-read', subject: { function: 'probe', path }, label: 'l', fallback: false,
    hierarchy: { part: 'path', separators: ['/'] },
  });
  const snap = await gate.snapshot(NOWHERE);
  assert.deepEqual(snap(fs('/home/me/project/.env')), refused('configuration'));
  assert.deepEqual(snap(fs('/home/me/project/a.ts')), permitted('configuration'));

  const again = asking(true);
  const dup = await call<{ denied?: Entry; message: string }>(tool, { action: 'deny', gate: 'tool_function.fs-read', subject: env }, again.ctx);
  assert.equal(again.asked.length, 0, 'already denied: nothing to ask');
  assert.match(dup.message, /already denied/);
});

test('deny stores nothing the user declines, or when nobody can be asked', async () => {
  const { settings } = policy();
  const tool = makeGateActionTool(settings);
  const declined = await call<{ denied?: Entry; message: string }>(tool, { action: 'deny', gate: 'plugin.add' }, asking(false).ctx);
  assert.equal(declined.denied, undefined);
  assert.match(declined.message, /the user declined/);
  assert.equal(await settings.get('deny:plugin.add'), undefined);

  const unattended = { gate: async () => refused('fallback') } as never;
  await call(tool, { action: 'deny', gate: 'plugin.add', subject: { specifier: '@x/foo' } }, unattended);
  assert.equal(await settings.get('deny:plugin.add'), undefined);
});

test('deny without a subject denies the whole gate, and says when nothing confirms the spelling', async () => {
  const { settings } = policy();
  const tool = makeGateActionTool(settings);
  const yes = asking(true);
  const result = await call<{ message: string }>(tool, { action: 'deny', gate: 'plugin.add' }, yes.ctx);
  assert.match(yes.asked[0]!.label, /EVERY plugin\.add/);
  assert.deepEqual(await settings.get('deny:plugin.add'), { '*': [{}] });
  assert.match(result.message, /nothing confirms the gate id/);
});

test('deny refuses gate_action\'s own gates and anything that is not a gate id, asking nobody', async () => {
  const { settings } = policy();
  const tool = makeGateActionTool(settings);
  for (const gate of ['gate_action.forget-denial', 'gate_action.deny', 'fs-read', '#session-store', 'deny:plugin.add', '']) {
    const seen = asking(true);
    await assert.rejects(call(tool, { action: 'deny', gate, subject: { x: 'x' } }, seen.ctx), /deny:/, gate);
    assert.equal(seen.asked.length, 0, gate);
  }
  for (const subject of ['@x/foo', ['@x/foo'], { specifier: 1 }, null]) {
    await assert.rejects(call(tool, { action: 'deny', gate: 'plugin.add', subject }, asking(true).ctx), /"subject"/, JSON.stringify(subject));
  }
  assert.deepEqual(Object.keys(await settings.entries()), []);
});

test('forgetting a denial is asked every time: no "always" is offered, and none stored decides it', async () => {
  const { settings, gate } = policy({ 'gate_action.forget-denial': { '*': [{}] } });
  await settings.set('deny:http.request', { '*': [{ origin: 'http://b' }] });
  const tool = makeGateActionTool(settings);
  const seen = asking(false);
  await call(tool, { action: 'clear', gate: 'http.request', subject: { origin: 'http://b' } }, seen.ctx);
  assert.deepEqual(seen.asked[0]?.lifetimes, []);
  assert.deepEqual(await settings.get('deny:http.request'), { '*': [{ origin: 'http://b' }] });

  // Through the real policy: the configured "always" does not decide it, and the prompt offers none.
  const forget: PermissionRequest = { gate: 'gate_action.forget-denial', subject: { gate: 'http.request', answer: 'origin "http://b"' }, label: 'l', fallback: false, lifetimes: [] };
  assert.deepEqual(await gate.decide(forget, undefined, { session: 's' }), refused('fallback'));
  assert.deepEqual((await gate.snapshot(NOWHERE))(forget), refused('fallback'));
  const rec = recorder('0|once|deny');
  await gate.decide({ ...forget, answers: { yes: 'Forget', no: 'Keep' } }, rec.ask, { session: 's' });
  assert.deepEqual(rec.asked[0]?.options?.map(optionLabel), ['Forget', 'Keep'], 'yes or no, in the call site\'s words');
  assert.equal(rec.asked[0]?.axes, undefined, 'no subject or lifetime to choose: nothing is remembered');
  assert.equal(rec.asked[0]?.default, '0|once|deny', 'the safe answer is the default');
});

// ── Most specific wins ────────────────────────────────────────────────────────
// Where stored answers disagree, the one lying nearest the act on the hierarchical part wins — then the one
// naming more parts, then a turn's or session's answer over one held everywhere, then a denial on a tie.

const builtin = (module: string): PermissionRequest => importReq({ subject: { function: 'probe', module }, standing: [] });

test('an allow of one module inside a denial of every builtin admits that module and nothing else', async () => {
  const { gate } = policy({ 'tool_function.import': { '*': [{ module: 'node:fs' }] }, 'deny:tool_function.import': { '*': [{ module: 'node:' }] } });
  const snap = await gate.snapshot(NOWHERE);
  assert.deepEqual(snap(builtin('node:fs')), permitted('configuration'), 'the narrower answer wins');
  assert.deepEqual(snap(builtin('node:os')), refused('configuration'));
  assert.deepEqual(snap(builtin('node:fs/promises')), refused('configuration'),
                   'another module: { module: "node:fs" } ends at no boundary, so covers only itself');
  assert.deepEqual(await gate.decide(builtin('node:fs'), recorder('0|once|deny').ask, NOWHERE), permitted('configuration'));
});

test('a directory allowed for one function reopens it inside a denial for every function', async () => {
  const fs = (fn: string, path: string): PermissionRequest => ask({
    gate: 'tool_function.fs-read', subject: { function: fn, path }, label: 'l', fallback: false,
    hierarchy: { part: 'path', separators: ['/'] },
  });
  const snap = await policy({
    'tool_function.fs-read':      { '*': [{ function: 'probe', path: '/home/me/photos/' }] },
    'deny:tool_function.fs-read': { '*': [{ path: '/home/me/' }] },
  }).gate.snapshot(NOWHERE);
  assert.deepEqual(snap(fs('probe', '/home/me/photos/2026/a.jpg')), permitted('configuration'));
  assert.deepEqual(snap(fs('other', '/home/me/photos/2026/a.jpg')), refused('configuration'));
  assert.deepEqual(snap(fs('probe', '/home/me/notes.txt')), refused('configuration'));
});

test('the subject outranks the scope: a broad session allow does not lift a narrow standing denial', async () => {
  const s = 'rank-session';
  const { gate } = policy({ 'deny:tool_function.import': { '*': [{ function: 'probe', module: 'node:os' }] }, 'tool_function.import': { [s]: [{ module: 'node:os' }] } });
  assert.deepEqual((await gate.snapshot({ session: s }))(builtin('node:os')), refused('configuration'));
});

test('at the same subject a session\'s answer wins over one held everywhere, and a denial wins a tie', async () => {
  const s = 'rank-tie';
  const foo = [{ specifier: '@x/foo' }];
  const { gate } = policy({ 'deny:plugin.add': { '*': foo }, 'plugin.add': { [s]: foo } });
  assert.deepEqual(await gate.decide(req(), undefined, { session: s }), permitted('session'));
  assert.deepEqual(await gate.decide(req(), undefined, NOWHERE), refused('configuration'));
  const tie = policy({ 'deny:plugin.add': { '*': foo }, 'plugin.add': { '*': foo } });
  assert.deepEqual(await tie.gate.decide(req(), undefined, NOWHERE), refused('configuration'));
});

// ── For this session ──────────────────────────────────────────────────────────

test('"for this session" holds in that session only, is kept in memory, and is seen by its snapshots', async () => {
  const s = 'session-memory-1';
  const { gate, docs } = policy();
  const first = recorder('1|session|allow');
  assert.deepEqual(await gate.decide(importReq(), first.ask, { session: s }), permitted('user'));
  assert.equal(docs.size, 0, 'nothing written: a session answer is kept in memory by default');

  const again = recorder('0|once|deny');
  assert.deepEqual(await gate.decide(importReq({ subject: { function: 'probe', module: 'node:fs' }, standing: [] }),
                   again.ask, { session: s }), permitted('session'), 'the remembered generalisation covers another builtin');
  assert.equal(again.asked.length, 0);
  assert.deepEqual((await gate.snapshot({ session: s }))(importReq()), permitted('session'));
  assert.deepEqual(await gate.decide(importReq(), undefined, { session: 'session-memory-other' }), refused('fallback'), 'another session is asked');
  assert.deepEqual(await gate.decide(importReq(), undefined, NOWHERE), refused('fallback'));
  await runAs({ id: 'someone-else', type: 'user' }, async () => {
    assert.deepEqual(await gate.decide(importReq(), undefined, { session: s }), refused('fallback'),
                     'an answer one principal gave for their work is not another principal\'s');
  });
});

test('a session denial refuses unasked in that session, and says so', async () => {
  const s = 'session-deny-1';
  const { gate } = policy();
  assert.deepEqual(await gate.decide(req(), recorder('0|session|deny').ask, { session: s }), refused('user'));
  const d = await gate.decide(req(), recorder('0|once|allow').ask, { session: s });
  assert.deepEqual(d, refused('session'));
  assert.match(refusalMessage(d), /declined it for this session/);
});

test('"#session-store: settings" persists a session answer under the session\'s id', async () => {
  const s = 'session-persisted-1';
  const { gate, settings } = policy({ '#session-store': 'settings' });
  await gate.decide(importReq(), recorder('0|session|allow').ask, { session: s });
  assert.deepEqual(await settings.get('tool_function.import'), { [s]: [{ function: 'probe', module: 'node:os' }] });
  assert.deepEqual(await gate.decide(importReq(), undefined, { session: s }), permitted('session'));
});

test('a session lifetime is offered only where there is a session someone works in, and as the call site permits', async () => {
  const labels = async (context: PermissionContext, over: Partial<Req> = {}): Promise<string[]> => {
    const seen = recorder('0|once|deny');
    await policy().gate.decide(req(over), seen.ask, context);
    return seen.asked[0]?.options?.map(optionLabel) ?? [];
  };
  assert.deepEqual(await labels({ session: 'offer-1' }), [
    'Deny', 'Deny for this session', 'Always deny', 'Allow',
    'Allow specifier "@x/foo" for this session', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add',
  ]);
  assert.deepEqual(await labels(NOWHERE), ['Deny', 'Always deny', 'Allow', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add']);
  assert.deepEqual(await labels({ session: HTTP_TOOL_SESSION }), await labels(NOWHERE), 'a door sentinel is not a session');
  assert.deepEqual(await labels({ session: 'offer-1', transient: true }), await labels(NOWHERE),
                   'a transient run\'s session is gone when the run ends (#135)');
  assert.deepEqual(await labels({ session: 'offer-1' }, { lifetimes: ['session'] }),
                   ['Deny', 'Deny for this session', 'Allow', 'Allow specifier "@x/foo" for this session']);

  const seen = recorder('0|once|deny');
  await policy().gate.decide(req(), seen.ask, { session: 'offer-1' });
  // What, for how long, then the verb — the last drawn as the buttons that answer.
  assert.deepEqual(seen.asked[0]?.axes?.map(a => [a.name, a.label, a.options.map(optionValue), a.submit]), [
    ['subject', 'plugin.add', ['0', 'every'], undefined],
    ['lifetime', undefined, ['once', 'session', 'always'], undefined],
    ['effect', undefined, ['allow', 'deny'], true],
  ]);
});

// ── For this turn ─────────────────────────────────────────────────────────────

test('"for this turn" holds in that turn only, is never written, and is seen by its snapshots', async () => {
  const at = { session: 'turn-memory-s', turn: 'turn-memory-1' };
  const { gate, docs } = policy({ '#session-store': 'settings' });
  assert.deepEqual(await gate.decide(importReq(), recorder('1|turn|allow').ask, at), permitted('user'));
  assert.equal(docs.size, 0, 'nothing written, even where session answers go to settings');

  const again = recorder('0|once|deny');
  assert.deepEqual(await gate.decide(importReq({ subject: { function: 'probe', module: 'node:fs' }, standing: [] }),
                   again.ask, at), permitted('turn'), 'the remembered generalisation covers another builtin in the same turn');
  assert.equal(again.asked.length, 0);
  assert.deepEqual((await gate.snapshot(at))(importReq()), permitted('turn'));
  assert.deepEqual(await gate.decide(importReq(), undefined, { ...at, turn: 'turn-memory-2' }), refused('fallback'), 'the next turn is asked');
  assert.deepEqual(await gate.decide(importReq(), undefined, { session: at.session }), refused('fallback'), 'it is not a session answer');
  await runAs({ id: 'someone-else', type: 'user' }, async () => {
    assert.deepEqual(await gate.decide(importReq(), undefined, at), refused('fallback'));
  });
});

test('a turn denial refuses unasked in that turn and says so, and ranks before the session\'s answer', async () => {
  const at = { session: 'turn-deny-s', turn: 'turn-deny-1' };
  const { gate } = policy();
  assert.deepEqual(await gate.decide(req(), recorder('0|turn|deny').ask, at), refused('user'));
  // The session's allow of the same subject, given in another of its turns.
  assert.deepEqual(await gate.decide(req(), recorder('0|session|allow').ask, { ...at, turn: 'turn-deny-2' }), permitted('user'));
  const d = await gate.decide(req(), undefined, at);
  assert.deepEqual(d, refused('turn'), 'the same subject: this turn\'s answer before this session\'s');
  assert.match(refusalMessage(d), /declined it for this turn/);
  assert.deepEqual(await gate.decide(req(), undefined, { ...at, turn: 'turn-deny-3' }), permitted('session'));
});

test('a turn lifetime is offered only where the act is made in a turn, and as the call site permits', async () => {
  const labels = async (context: PermissionContext, over: Partial<Req> = {}): Promise<string[]> => {
    const seen = recorder('0|once|deny');
    await policy().gate.decide(req(over), seen.ask, context);
    return seen.asked[0]?.options?.map(optionLabel) ?? [];
  };
  assert.deepEqual(await labels({ session: 'offer-t', turn: 'offer-t-1' }), [
    'Deny', 'Deny for this turn', 'Deny for this session', 'Always deny', 'Allow',
    'Allow specifier "@x/foo" for this turn', 'Allow specifier "@x/foo" for this session', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add',
  ]);
  assert.deepEqual(await labels({ turn: 'offer-t-2' }), [
    'Deny', 'Deny for this turn', 'Always deny', 'Allow', 'Allow specifier "@x/foo" for this turn', 'Always allow specifier "@x/foo"', 'Always allow every plugin.add',
  ], 'a turn needs no session');
  assert.deepEqual(await labels({ session: 'offer-t', turn: 'offer-t-1' }, { lifetimes: ['session'] }),
                   ['Deny', 'Deny for this session', 'Allow', 'Allow specifier "@x/foo" for this session']);
  const seen = recorder('0|once|deny');
  await policy().gate.decide(req(), seen.ask, { session: 'offer-t', turn: 'offer-t-1' });
  assert.deepEqual(seen.asked[0]?.axes?.find(a => a.name === 'lifetime')?.options.map(optionValue), ['once', 'turn', 'session', 'always']);
  assert.deepEqual(await policy().gate.decide(req(), recorder('0|turn|allow').ask, { session: 'offer-t' }), refused('user'), 'no turn here');
});

test('a stored scope cannot pose as a turn\'s', async () => {
  const { gate } = policy({ 'plugin.add': { '\0turn': [{ specifier: '@x/foo' }] } });
  assert.deepEqual(await gate.decide(req(), undefined, { turn: 'posed-1' }), refused('fallback'));
  assert.deepEqual((await gate.snapshot({ turn: 'posed-1' }))(req()), refused('fallback'));
});

test('an answer naming a lifetime or subject that was not offered is a refusal and stores nothing', async () => {
  const { gate, docs } = policy();
  assert.deepEqual(await gate.decide(req(), recorder('0|session|allow').ask, NOWHERE), refused('user'), 'no session here');
  assert.deepEqual(await gate.decide(req(), recorder('9|always|allow').ask, NOWHERE), refused('user'));
  assert.deepEqual(await gate.decide(req(), recorder('0|always|allow|x').ask, NOWHERE), refused('user'));
  assert.deepEqual(await gate.decide(req({ lifetimes: ['session'] }), recorder('0|always|allow').ask, { session: 'x' }), refused('user'),
                   'a lifetime the call site does not permit');
  assert.equal(docs.size, 0);
});

test('an answer for the HTTP door is configured against #http, and one held everywhere applies there too', async () => {
  const { gate } = policy({ 'http.request': { [HTTP_TOOL_SESSION]: [{ origin: 'https://a' }], '*': [{ origin: 'https://b' }] } });
  const at = (origin: string, session?: string) =>
    gate.decide({ gate: 'http.request', subject: { origin }, label: 'l', fallback: false }, undefined, session === undefined ? NOWHERE : { session });
  assert.deepEqual(await at('https://a', HTTP_TOOL_SESSION), permitted('configuration'));
  assert.deepEqual(await at('https://a', 'a-real-session'), refused('fallback'));
  assert.deepEqual(await at('https://b', HTTP_TOOL_SESSION), permitted('configuration'));
});

// ── Granting a door from a conversation ──────────────────────────────────────
// A dashboard calling a function over `POST /tools/:name` was refused "nobody could be asked", while the
// conversation where the same function ran never asked — an answer there already covered it — so there was
// no prompt anywhere at which a person could allow it for the dashboard.

const curves = { function: 'Cells__curves', origin: 'http://house:8123' };
const connectReq = (over: Partial<Req> = {}): PermissionRequest => ask({
  gate: 'tool_function.connect', subject: curves, label: 'l', fallback: false,
  standing: [
    { subject: curves,                          label: 'function "Cells__curves" to connect to http://house:8123' },
    { subject: { origin: 'http://house:8123' }, label: 'ANY function to connect to http://house:8123' },
  ], ...over,
});

test('a refusal at a door says how a person in a conversation can allow it there', async () => {
  const { gate } = policy();
  const door = await gate.decide(connectReq(), undefined, { session: HTTP_TOOL_SESSION });
  assert.equal(door.allowed, false);
  assert.equal(door.source, 'fallback', 'the source is the layer that answered, untouched');
  assert.match(door.resolution ?? '', /^To allow it at #http, ask the user in a conversation to confirm gate_action \{"action":"allow","gate":"tool_function\.connect","door":"#http","subject":\{"function":"Cells__curves","origin":"http:\/\/house:8123"\}\}, or with "subject" one of \{"origin":"http:\/\/house:8123"\} \(ANY function/);
  assert.match(refusalMessage({ ...door, gate: 'tool_function.connect', subject: curves }, 'Connecting'), /non-interactive default applied \(gate .*\)\. Nothing is broken; .* To allow it at #http/);

  const snap = await gate.snapshot({ session: HTTP_TOOL_SESSION });
  assert.equal(snap(connectReq()).resolution, door.resolution, 'a snapshot says the same');

  // Not where a session has nobody to ask (a job, a trigger): no door to grant; not where nothing could be
  // stored; not for gate_action's own gates; and not for a person's "no".
  assert.equal((await gate.decide(connectReq(), undefined, { session: 'a-real-session' })).resolution, undefined);
  assert.equal((await gate.decide(connectReq(), undefined, NOWHERE)).resolution, undefined);
  assert.equal((await gate.decide(connectReq({ lifetimes: [] }), undefined, { session: HTTP_TOOL_SESSION })).resolution, undefined);
  assert.equal((await gate.decide(connectReq({ gate: 'gate_action.deny' }), undefined, { session: HTTP_TOOL_SESSION })).resolution, undefined);
  assert.equal((await gate.decide(connectReq(), recorder('0|once|deny').ask, { session: HTTP_TOOL_SESSION })).resolution, undefined);

  // With no standing subjects, the act's own subject is the one offered.
  assert.match((await gate.decide(connectReq({ standing: [] }), undefined, { session: HTTP_TOOL_SESSION })).resolution ?? '',
    /"subject":\{"function":"Cells__curves","origin":"http:\/\/house:8123"\}\}\.$/);
});

test('allow stores a subject at the door once the user confirms it, asking every time', async () => {
  const other = { function: 'other', origin: 'http://x' };
  const { settings, gate, docs } = policy({ 'tool_function.connect': { '*': [other] } });
  const tool = makeGateActionTool(settings);
  const yes = asking(true);
  // By name: the function's name is all a grant needs, whatever version of it is defined.
  const result = await call<{ allowed?: Entry; message: string }>(tool,
    { action: 'allow', gate: 'tool_function.connect', subject: curves }, yes.ctx);
  assert.deepEqual(yes.asked.map(r => [r.gate, r.subject, r.fallback, r.lifetimes, r.answers]),
    [['gate_action.allow', { gate: 'tool_function.connect', door: '#http', answer: 'function "Cells__curves", origin "http://house:8123"' }, false, [], { yes: 'Allow', no: 'Cancel' }]]);
  assert.match(yes.asked[0]!.label, /#http \(a tool called over HTTP/);
  assert.deepEqual(storedData(docs)['tool_function.connect'], { [HTTP_TOOL_SESSION]: [curves] },
    'only the door is stored');
  assert.deepEqual(await gate.decide(connectReq({ subject: other, standing: [] }), undefined, NOWHERE), permitted('configuration'),
    'the configured scope still holds beside it');
  assert.equal(result.allowed?.effect, 'allow');
  assert.equal(result.allowed?.session, HTTP_TOOL_SESSION);

  // Held at the door and nowhere else.
  assert.deepEqual(await gate.decide(connectReq(), undefined, { session: HTTP_TOOL_SESSION }), permitted('configuration'));
  assert.equal((await gate.decide(connectReq(), undefined, { session: 'a-real-session' })).allowed, false);

  const again = asking(true);
  const dup = await call<{ message: string }>(tool, { action: 'allow', gate: 'tool_function.connect', subject: { origin: 'http://house:8123', function: 'Cells__curves' } }, again.ctx);
  assert.equal(again.asked.length, 0, 'already allowed there: nothing to ask');
  assert.match(dup.message, /already allowed at #http/);
});

test('allow stores nothing the user declines, or when nobody can be asked', async () => {
  const { settings } = policy();
  const tool = makeGateActionTool(settings);
  const declined = await call<{ allowed?: Entry; message: string }>(tool, { action: 'allow', gate: 'plugin.add', subject: { specifier: '@x/foo' } }, asking(false).ctx);
  assert.equal(declined.allowed, undefined);
  assert.match(declined.message, /the user declined/);
  const unattended = { gate: async () => refused('fallback') } as never;
  await call(tool, { action: 'allow', gate: 'plugin.add', subject: { specifier: '@x/foo' } }, unattended);
  assert.deepEqual(Object.keys(await settings.entries()), []);
});

test('allow is for one subject at a door: not gate_action\'s gates, not a session, not everywhere', async () => {
  const { settings } = policy();
  const tool = makeGateActionTool(settings);
  const x = { specifier: 'x' };
  const refusedInput: [object, RegExp][] = [
    [{ gate: 'gate_action.deny',  subject: x }, /gate_action's own gates/],
    [{ gate: 'connect',           subject: x }, /"gate"/],
    [{ gate: 'plugin.add' },                    /"subject"/],
    [{ gate: 'plugin.add', subject: {} },       /"subject"/],
    [{ gate: 'plugin.add', subject: 'x' },      /"subject"/],
    [{ gate: 'plugin.add', subject: x, door: '*' },               /"door"/],
    [{ gate: 'plugin.add', subject: x, door: 'a-real-session' },  /"door"/],
    [{ gate: 'plugin.add', subject: x, door: '#' },               /"door"/],
  ];
  for (const [input, error] of refusedInput) {
    const seen = asking(true);
    await assert.rejects(call(tool, { action: 'allow', ...input }, seen.ctx), error, JSON.stringify(input));
    assert.equal(seen.asked.length, 0, JSON.stringify(input));
  }
  assert.deepEqual(Object.keys(await settings.entries()), []);

  // Another door is its own scope.
  await call(tool, { action: 'allow', gate: 'plugin.add', subject: { specifier: '@x/foo' }, door: '#cron' }, asking(true).ctx);
  assert.deepEqual(await settings.get('plugin.add'), { '#cron': [{ specifier: '@x/foo' }] });
});

test('gate_action lists a session answer as such, and clear forgets it', async () => {
  const s = 'session-listed-1';
  const { gate, settings } = policy();
  const listed = { specifier: '@x/listed' };
  await gate.decide(req({ subject: listed }), recorder('0|session|allow').ask, { session: s });
  const tool = makeGateActionTool(settings);
  const { entries } = await call<{ entries: (Entry & { inMemory?: true })[] }>(tool, { action: 'list', match: s });
  assert.deepEqual(entries.map(({ id: _, ...e }) => e), [{ gate: 'plugin.add', effect: 'allow', subject: listed, label: 'specifier "@x/listed"', session: s, inMemory: true }]);
  await call(tool, { action: 'clear', ids: [entries[0]!.id] });
  assert.deepEqual(await gate.decide(req({ subject: listed }), undefined, { session: s }), refused('fallback'));
});

// ── The unscoped format ───────────────────────────────────────────────────────

test('stored answers in the unscoped format are migrated once; configured ones are ignored, said so, and never copied', async () => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: unknown) => { warned.push(String(m)); };
  try {
    const { gate, settings, docs } = policy(
      { 'deny:tools.overwrite': ['bash'] },
      undefined,
      { 'plugin.add': ['@x/foo'], 'deny:http.request': true, '#session-store': 'memory' },
    );
    assert.deepEqual(await gate.decide(req(), undefined, NOWHERE), permitted('configuration'), 'a migrated allow still applies');
    const data = (docs.get(slugSettingsNamespace(DEFAULT_GATE_SETTINGS_NS)) as SettingsDoc).data;
    assert.deepEqual(data, { 'plugin.add': { '*': [{ specifier: '@x/foo' }] }, 'deny:http.request': { '*': true }, '#session-store': 'memory' },
                     'the stored document is rewritten; the configured default is not copied into it; options are left alone');
    const overwrite: PermissionRequest = { gate: 'tools.overwrite', subject: { tool: 'bash', plugin: '@x/b' }, label: 'l', fallback: true };
    assert.deepEqual(await gate.decide(overwrite, undefined, NOWHERE), permitted('fallback'), 'an unscoped configured denial is not read');
    await gate.decide(overwrite, undefined, NOWHERE);
    assert.equal(warned.filter(w => w.includes('"deny:tools.overwrite"')).length, 1, 'and is warned about once');
    assert.equal(await settings.get('deny:tools.overwrite') !== undefined, true);
  } finally { console.warn = orig; }
});

test('gate_action asked first after an upgrade lists what was stored in the unscoped format', async () => {
  const { settings } = policy(undefined, undefined, { 'plugin.remove': ['@x/house'] });
  // By gate: session answers earlier tests gave are still in this process's memory, as they would be in matbot's.
  const { entries } = await call<{ entries: Entry[] }>(makeGateActionTool(settings), { action: 'list', gate: 'plugin.remove' });
  assert.deepEqual(entries.map(e => [e.gate, e.subject]), [['plugin.remove', { plugin: '@x/house' }]], 'and as parts: core rewrites its own gates');
});

// ── Where session answers are kept ────────────────────────────────────────────

test('gate_action session-store reports and changes where session answers are kept, and keeps the ones already given', async () => {
  const s = 'session-store-1';
  const { gate, settings } = policy();
  const tool = makeGateActionTool(settings);
  const spec = (specifier: string) => ({ specifier });
  await gate.decide(req({ subject: spec('@x/kept') }), recorder('0|session|allow').ask, { session: s });

  assert.equal((await call<{ store: string }>(tool, { action: 'session-store' })).store, 'memory', 'the default');
  const on = await call<{ store: string; moved?: number; message: string }>(tool, { action: 'session-store', store: 'settings' });
  assert.equal(on.store, 'settings');
  assert.ok((on.moved ?? 0) >= 1, 'the answer already given is moved, so it survives a restart');
  assert.deepEqual((await settings.get<Record<string, unknown>>('plugin.add'))?.[s], [spec('@x/kept')]);
  assert.deepEqual(await gate.decide(req({ subject: spec('@x/kept') }), undefined, { session: s }), permitted('session'), 'and still applies');

  await gate.decide(req({ subject: spec('@x/later') }), recorder('0|session|allow').ask, { session: s });
  assert.deepEqual((await settings.get<Record<string, unknown>>('plugin.add'))?.[s], [spec('@x/kept'), spec('@x/later')], 'a new answer goes straight to settings');

  const off = await call<{ store: string; message: string }>(tool, { action: 'session-store', store: null });
  assert.equal(off.store, 'memory', 'null reverts to the default');
  assert.match(off.message, /already in settings stay there/);
  assert.equal(await settings.get('#session-store'), undefined);
  await assert.rejects(call(tool, { action: 'session-store', store: 'disk' }), /"memory" or "settings"/);
});

test('session-store is not an answer: list and get do not report it', async () => {
  const { settings } = policy({ '#session-store': 'settings' });
  const tool = makeGateActionTool(settings);
  assert.deepEqual(await call(tool, { action: 'list' }).then(r => (r as { entries: Entry[] }).entries.filter(e => e.gate.startsWith('#'))), []);
});

// ── Owners forget and migrate their subjects ──────────────────────────────────

test('forget takes back the allows naming those parts, under that owner\'s gates alone, and keeps denials', async () => {
  const s = 'forget-s', at = { session: s, turn: 'forget-t' };
  const probe = { function: 'probe', origin: 'https://a' };
  const { gate, settings } = policy({ 'tool_function.connect': { '*': [{ function: 'probe', origin: 'https://configured' }] } });
  await settings.set('tool_function.connect', { '*': [probe, { function: 'other', origin: 'https://a' }, { origin: 'https://a' }] });
  await settings.set('tool_function.import', { '*': [{ function: 'probe', module: 'node:os' }] });
  await settings.set('deny:tool_function.connect', { '*': [{ function: 'probe', origin: 'https://b' }] });
  await settings.set('plugin.add', { '*': [{ function: 'probe' }] });
  const connect = (origin: string): PermissionRequest =>
    ask({ gate: 'tool_function.connect', subject: { function: 'probe', origin }, label: 'l', fallback: false });
  await gate.decide(connect('https://c'), recorder('0|session|allow').ask, at);
  await gate.decide(connect('https://d'), recorder('0|turn|allow').ask, at);

  await gate.forget!({ function: 'probe' }, 'tool_function');
  assert.deepEqual(await settings.get('tool_function.connect'), { '*': [{ function: 'other', origin: 'https://a' }, { origin: 'https://a' }] },
                   'another function\'s, and any function\'s, stay; the configured one is overridden');
  assert.equal(await settings.get('tool_function.import'), undefined, 'nothing left, and nothing configured');
  assert.deepEqual(await settings.get('deny:tool_function.connect'), { '*': [{ function: 'probe', origin: 'https://b' }] }, 'a denial is kept');
  assert.deepEqual(await settings.get('plugin.add'), { '*': [{ function: 'probe' }] }, 'another owner\'s gate is untouched');
  assert.deepEqual(await gate.decide(connect('https://c'), undefined, at), refused('fallback'), 'the session answer is gone');
  assert.deepEqual(await gate.decide(connect('https://d'), undefined, at), refused('fallback'), 'so is the turn\'s');
  assert.deepEqual(await gate.decide(connect('https://configured'), undefined, NOWHERE), refused('fallback'));
  assert.deepEqual(await gate.decide(connect('https://a'), undefined, NOWHERE), permitted('configuration'), 'any function\'s grant still covers it');
});

test('a string subject matches nothing, survives a write, and its owner rewrites it once', async () => {
  const warned: string[] = [];
  const orig = console.warn;
  console.warn = (m: unknown) => { warned.push(String(m)); };
  try {
    const { gate, settings } = policy(undefined, undefined, { 'http.request': { '*': ['https://a', 'junk'] } });
    const at = (origin: string) => gate.decide({ gate: 'http.request', subject: { origin }, label: 'l', fallback: false }, undefined, NOWHERE);
    assert.deepEqual(await at('https://a'), refused('fallback'), 'not until its owner rewrites it');
    assert.equal(warned.filter(w => w.includes('"http.request"') && w.includes('as a string')).length, 1);
    await gate.decide({ gate: 'http.request', subject: { origin: 'https://n' }, label: 'l', fallback: false }, recorder('0|always|allow').ask, NOWHERE);
    assert.deepEqual(await settings.get('http.request'), { '*': ['https://a', 'junk', { origin: 'https://n' }] }, 'kept beside a new answer');
    assert.deepEqual((await call<{ entries: Entry[] }>(makeGateActionTool(settings), { action: 'list', gate: 'http.request' })).entries.map(e => e.subject),
                     [{ origin: 'https://n' }], 'and not listed as an answer');

    const ownDocs = new Map<string, unknown>();
    const owner = makePluginSettings({
      get: async (id: string) => ownDocs.get(id) ?? null,
      set: async (id: string, doc: unknown) => { ownDocs.set(id, doc); },
      cas: async (id: string, _v: string, doc: unknown) => { ownDocs.set(id, doc); return { ok: true }; },
    } as unknown as Store<SettingsDoc>, '@x/http-owner');
    const converted: string[] = [];
    const converters = { 'http.request': (legacy: string) => { converted.push(legacy); return legacy.startsWith('https://') ? { origin: legacy } : undefined; } };
    await migrateGateSubjects(gate, owner, converters);
    assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://a' }, { origin: 'https://n' }] }, 'one it cannot read is forgotten');
    assert.ok(warned.some(w => w.includes('"junk"') && w.includes('forgotten')), 'and said so');
    assert.deepEqual(await at('https://a'), permitted('configuration'));
    assert.deepEqual(await owner.get(GATE_SUBJECTS_MIGRATED), ['http.request']);
    await migrateGateSubjects(gate, owner, converters);
    assert.deepEqual(converted, ['https://a', 'junk'], 'recorded, so not read again');
  } finally { console.warn = orig; }
});

// ── The caller: what is asking, from the call stack ───────────────────────────

test('an answer naming a caller covers the act only when that is the nearest caller', async () => {
  const { gate, settings } = policy();
  const from = (...tools: string[]): PermissionContext => ({ callers: tools.map(tool => ({ tool })) });
  const request = (subject: Record<string, string>): PermissionRequest =>
    ask({ gate: 'http.request', subject, label: 'Send a request to https://h?', fallback: false,
          standing: [{ subject: { origin: 'https://h' }, label: 'requests to https://h' }] });

  const rec = recorder('0|always|allow');
  assert.equal((await gate.decide(request({ origin: 'https://h' }), rec.ask, from('outer', 'inner'))).allowed, true);
  const field = rec.asked[0]!;
  assert.equal(field.label, 'Send a request to https://h? (asked from "inner", called from "outer")');
  assert.deepEqual(field.axes?.[0]?.options.map(o => optionLabel(o)),
                   ['requests to https://h, from "inner"', 'requests to https://h', 'every http.request'],
                   'each subject for the nearest caller alone, first');
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://h', caller: 'inner' }] });

  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, from('inner')), permitted('configuration'));
  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, from('inner', 'other')), refused('fallback'),
                   'nearest only: a grant to a caller further out does not cover what it calls');
  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, NOWHERE), refused('fallback'), 'nor the model\'s own call');
  assert.deepEqual(await gate.decide(request({ origin: 'https://h', caller: 'inner' }), undefined, NOWHERE), refused('fallback'),
                   'a call site cannot claim a caller');
  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, { callers: [{ tool: 'inner', session: 's1' }] }),
                   refused('fallback'), 'a session\'s own tool of that name is another caller');

  await settings.set('deny:http.request', { '*': [{ origin: 'https://h', caller: 'inner' }] });
  await settings.set('http.request', { '*': [{ origin: 'https://h' }] });
  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, from('inner')), refused('configuration'),
                   'naming the caller is the more specific answer');
  assert.deepEqual(await gate.decide(request({ origin: 'https://h' }), undefined, from('other')), permitted('configuration'));
});

test('forget with no namespace takes back a caller\'s allows in every gate, and keeps denials', async () => {
  const { gate, settings } = policy();
  await settings.set('http.request', { '*': [{ origin: 'https://a', caller: 'f' }, { origin: 'https://b' }], s: [{ origin: 'https://c', caller: 'f' }] });
  await settings.set('mcp_action.secret', { '*': [{ origin: 'https://x', key: 'K', caller: 'f' }] });
  await settings.set('deny:http.request', { '*': [{ origin: 'https://d', caller: 'f' }] });
  await gate.forget!({});
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://a', caller: 'f' }, { origin: 'https://b' }], s: [{ origin: 'https://c', caller: 'f' }] },
                   'naming nothing forgets nothing');
  await gate.forget!({ caller: 'f' });
  assert.deepEqual(await settings.get('http.request'), { '*': [{ origin: 'https://b' }] }, 'a scope left empty is dropped');
  assert.equal(await settings.get('mcp_action.secret'), undefined);
  assert.deepEqual(await settings.get('deny:http.request'), { '*': [{ origin: 'https://d', caller: 'f' }] });
});

test('invokeTool hands a callee the stack, and its gate the callers, a turn tool\'s frame naming its session', async () => {
  const contexts: PermissionContext[] = [];
  const recording: PermissionGate = {
    decide: async (_r, _a, context) => { contexts.push(context); return permitted('user'); },
    snapshot: async () => () => permitted('user'),
  };
  const stacks: unknown[] = [];
  const tool = (name: string, body: (ctx: Parameters<Tool['executor']['execute']>[1]) => AsyncIterable<never>, pluginName?: string): Tool =>
    ({ name, description: name, inputSchema: { type: 'object' }, ...(pluginName !== undefined ? { pluginName } : {}),
       executor: { execute: (_i: unknown, ctx: Parameters<Tool['executor']['execute']>[1]) => body(ctx) } }) as Tool;
  const registry = new Map<string, Tool>();
  const machine = { tools: { resolve: (n: string) => registry.get(n) ?? null }, PermissionGate: recording, Vault: {} } as never;
  registry.set('outer', tool('outer', async function* (ctx) { yield* invokeTool(machine, 'inner', {}, ctx) as AsyncIterable<never>; }, 'p'));
  registry.set('inner', tool('inner', async function* (ctx) {
    stacks.push(ctx.callStack);
    await ctx.gate({ gate: 'inner.act', subject: {}, label: 'l', fallback: false } as never);
  }, 'p'));
  const session = createSession();
  for await (const _ of invokeTool(machine, 'outer', {}, { session, signal: new AbortController().signal })) { /* drain */ }
  assert.deepEqual(stacks, [[{ tool: 'outer', plugin: 'p' }, { tool: 'inner', plugin: 'p' }]]);
  assert.deepEqual(contexts.map(c => c.callers), [[{ tool: 'outer', plugin: 'p' }]]);

  const turnTools = new Map([['mine', tool('mine', async function* (ctx) { yield* invokeTool(machine, 'inner', {}, ctx) as AsyncIterable<never>; })]]);
  for await (const _ of invokeTool(machine, 'mine', {}, { session, signal: new AbortController().signal, turnTools })) { /* drain */ }
  assert.deepEqual(contexts[1]?.callers, [{ tool: 'mine', session: session.id }]);
});

// A tool a function body calls is reached through invokeTool, which bound its gate with no turn: "for this turn"
// was never offered there, and the same act was asked on every call.
test('invokeTool carries the turn down, so a callee\'s "for this turn" answer holds for the rest of that turn', async () => {
  const { gate } = policy();
  const tool = (name: string, body: (ctx: Parameters<Tool['executor']['execute']>[1]) => AsyncIterable<never>): Tool =>
    ({ name, description: name, inputSchema: { type: 'object' }, pluginName: 'p',
       executor: { execute: (_i: unknown, ctx: Parameters<Tool['executor']['execute']>[1]) => body(ctx) } }) as Tool;
  const registry = new Map<string, Tool>();
  const machine = { tools: { resolve: (n: string) => registry.get(n) ?? null }, PermissionGate: gate, Vault: {} } as never;
  const turns: (string | undefined)[] = [];
  const decisions: boolean[] = [];
  registry.set('outer', tool('outer', async function* (ctx) { yield* invokeTool(machine, 'inner', {}, ctx) as AsyncIterable<never>; }));
  registry.set('inner', tool('inner', async function* (ctx) {
    turns.push(ctx.turn);
    decisions.push((await ctx.gate({ gate: 'inner.act', subject: { what: 'x' }, label: 'l', fallback: false } as never)).allowed);
  }));
  const session = createSession();
  const { asked, ask: prompt } = recorder('0|turn|allow');
  const call = async (turn: string): Promise<void> => {
    for await (const _ of invokeTool(machine, 'outer', {}, { session, signal: new AbortController().signal, prompt, turn })) { /* drain */ }
  };
  await call('turn-1');
  assert.ok(asked[0]?.axes?.find(x => x.name === 'lifetime')?.options.some(o => (typeof o === 'string' ? o : o.value) === 'turn'),
            'the callee is offered this turn');
  await call('turn-1');
  assert.equal(asked.length, 1, 'answered for the turn, not asked again in it');
  await call('turn-2');
  assert.equal(asked.length, 2, 'asked again in the next turn');
  assert.deepEqual(turns, ['turn-1', 'turn-1', 'turn-2']);
  assert.deepEqual(decisions, [true, true, true]);
});
