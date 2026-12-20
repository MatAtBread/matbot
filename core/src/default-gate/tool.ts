import { HTTP_TOOL_SESSION, describeSubject, refusalMessage, type GateId, type GateParts, type PermissionGates, type PluginSettings, type Tool, type ToolContext, type ToolContract, type ToolResultOf } from '@matatbread/matbot-plugin-api';
import { DEFAULT_GATE_SETTINGS_NS, EVERYWHERE, SESSION_STORE_KEY, answersFor, denyKey, isParts, isPolicyOption, migratedFor, persistSessionMemory, rememberStanding, serialised, sessionMemory, subjectKey, toScopedAnswers, type ScopedAnswers, type StandingAnswer } from './gate.js';

/** The standing answers in force for one gate in one scope: the subjects they cover, each the parts it names —
 *  `{}` is every subject. There is no row for "no answer" — a gate with none simply is not reported, because
 *  an absent key says nothing about the behaviour. It is not "this will ask": what happens then is the call
 *  site's `fallback` when nobody is reachable, and whatever policy is registered when someone is. Reporting a
 *  row there would be inventing a fact.
 *
 *  `session` absent means everywhere; present, the answer holds only in that session (or at that door, for a
 *  `#` sentinel such as `#http`). `inMemory` marks a session answer kept in this process, which a restart
 *  forgets.
 *
 *  What is *in effect*, never what is pinned — a stored answer and an installation's
 *  `default_settings:` floor read identically, because the question a caller has is "will this prompt
 *  appear?" and the two are the same answer to it. */
export interface GateAnswer {
  gate:      string;
  subjects:  readonly GateParts[];
  session?:  string;
  inMemory?: true;
}

/** One standing answer, addressable on its own: what `list` reports and `clear` takes back by `id`.
 *  `subject` is the parts it names (`{}`: every subject of the gate), `label` the same as one line of prose;
 *  `session` and `inMemory` as for {@link GateAnswer}.
 *
 *  The id is a digest of what the entry IS (allow or deny, gate, scope, subject, where it is kept), not a
 *  position or a handle this tool keeps: so it needs no state between the two calls, the same entry has the
 *  same id on every listing, and an id that no longer matches anything is an entry that has since gone —
 *  never a different one that took its place. */
export interface GateEntry {
  id:        string;
  gate:      string;
  effect:    'allow' | 'deny';
  subject:   GateParts;
  label:     string;
  session?:  string;
  inMemory?: true;
}

/** A declared gate's parts, and the `caller` every gate has (CALLER_PART) — any of them left out for "any". */
type SubjectOf<G extends GateId> = Partial<PermissionGates[G] & { caller: string }>;

/** An arm per declared gate, so the subject a call names is that gate's parts. */
type PerGate<A extends string, Required extends boolean, Extra> = {
  [G in GateId]: { action: A; gate: G } & (Required extends true ? { subject: SubjectOf<G> } : { subject?: SubjectOf<G> }) & Extra
}[GateId];

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    gate_action:
      // `denials` is the same shape for what is refused unasked: present only when there is one.
      | ToolContract<{ answers: GateAnswer[]; denials?: GateAnswer[] }, { action: 'get'; gate?: string }>
      | ToolContract<{ entries: GateEntry[] }, { action: 'list'; gate?: string; match?: string }>
      | ToolContract<{ cleared: string[]; message: string }, { action: 'clear'; ids: string[] }>
      // Every gate, or one gate whole.
      | ToolContract<{ cleared: string[]; message: string }, { action: 'clear'; gate?: string }>
      | ToolContract<{ cleared: string[]; message: string }, PerGate<'clear', true, {}>>
      // A standing denial, everywhere, once the user confirms it. `subject` absent denies every subject of the
      // gate. `denied` is the entry as "list" reports it, absent when nothing was stored.
      | ToolContract<{ denied?: GateEntry; message: string }, PerGate<'deny', false, {}>>
      // A standing allow at a DOOR nobody stands behind (`#http`, the default), once the user confirms it.
      // `allowed` is the entry as "list" reports it, absent when nothing was stored.
      | ToolContract<{ allowed?: GateEntry; message: string }, PerGate<'allow', true, { door?: string }>>
      // Where a "for this session" answer is kept. `store` absent reports it; `null` reverts to the
      // installation's configured default (memory, unless configured otherwise).
      | ToolContract<SessionStoreReport, { action: 'session-store'; store?: SessionStore | null }>;
  }

  interface PermissionGates {
    /** Forget a standing denial: `gate` the gate it refuses, `answer` what it refuses, as prose. Asked every time. */
    'gate_action.forget-denial': { gate: string; answer: string };
    /** Store a standing denial. Asked every time. */
    'gate_action.deny':          { gate: string; answer: string };
    /** Store a standing allow at a door. Asked every time. */
    'gate_action.allow':         { gate: string; door: string; answer: string };
  }
}

/** Where the default policy keeps an answer given "for this session". */
export type SessionStore = 'memory' | 'settings';

export interface SessionStoreReport {
  store:   SessionStore;
  /** Answers moved from memory into settings by switching to `settings` — present only when some were. */
  moved?:  number;
  message: string;
}

const STORES: readonly SessionStore[] = ['memory', 'settings'];

/** A gate id as a call site names it: `<tool>.<gate>`, so neither a policy option (`#…`) nor a deny key
 *  (`deny:…`), and not a bare suffix. */
const GATE_ID = /^[^\s.#:]+\.\S+$/;

/** A door's sentinel, as its host states it in a `PermissionContext.session`: `#` and a name. */
const DOOR = /^#[^\s#]+$/;

/** What a door is, for the prompt that grants something there. */
const doorNamed = (door: string): string =>
  door === HTTP_TOOL_SESSION ? `${door} (a tool called over HTTP — a dashboard, a script)` : door;

type GateInput =
  | { action: 'get';   gate?: string }
  | { action: 'list';  gate?: string; match?: string }
  | { action: 'clear'; gate?: string; subject?: unknown; ids?: string[] }
  | { action: 'deny';  gate: string; subject?: unknown }
  | { action: 'allow'; gate: string; subject: unknown; door?: string }
  | { action: 'session-store'; store?: SessionStore | null };

const DENY = denyKey('');
const gateOf = (key: string): string => key.startsWith(DENY) ? key.slice(DENY.length) : key;

/** One scope of one key, from settings or from this process's session memory. */
interface Row { key: string; scope: string; answer: StandingAnswer; inMemory: boolean }

/** An entry with where it lives. */
interface Held extends GateEntry { key: string; scope: string; memory: boolean }

const scoped = (scope: string, memory: boolean): Pick<GateEntry, 'session' | 'inMemory'> => ({
  ...(scope !== EVERYWHERE ? { session: scope } : {}),
  ...(memory ? { inMemory: true as const } : {}),
});

// A subject still a string predates subjects having parts: it matches nothing, its owner rewrites it when it
// loads, and it is not reported as an answer meanwhile.
const partsOf = (answer: StandingAnswer): GateParts[] => answer.filter(isParts);

// An empty stored list is still an ANSWER — "ask about every subject of this gate" — and is reported
// as such, because it is a thing someone did (cleared the last subject) and a thing `clear` can undo
// back to the installation's configured default.
const describe = (row: Row): GateAnswer => ({
  gate: gateOf(row.key), subjects: partsOf(row.answer), ...scoped(row.scope, row.inMemory),
});

async function entryId(row: Row, subject: GateParts): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([row.key, row.scope, subjectKey(subject), row.inMemory])));
  return [...new Uint8Array(digest, 0, 6)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function entriesOf(rows: readonly Row[]): Promise<Held[]> {
  const out: Held[] = [];
  for (const row of rows) {
    const effect = row.key.startsWith(DENY) ? 'deny' as const : 'allow' as const;
    for (const subject of partsOf(row.answer)) {
      out.push({
        id: await entryId(row, subject), gate: gateOf(row.key), effect, subject, label: describeSubject(subject),
        ...scoped(row.scope, row.inMemory),
        key: row.key, scope: row.scope, memory: row.inMemory,
      });
    }
  }
  return out;
}

const shown = ({ key: _k, scope: _s, memory: _m, ...entry }: Held): GateEntry => entry;
const named = (e: GateEntry): string =>
  `${e.effect} ${e.gate} ${e.label}` + (e.session !== undefined ? ` in ${e.session}` : '');

/** A subject as a caller wrote it, checked: parts, each a string. */
const subjectError = (action: string, gate: string): string =>
  `${action}: "subject" is ${gate}'s parts by name, each a string — as "list" reports a subject, e.g. { "origin": "https://example.com" }.`;

export function makeGateActionTool(settings: PluginSettings): Tool<ToolResultOf<'gate_action'>> {
  // Every standing answer in force in settings, in ONE document read: the policy's own store, which combines
  // the stored answers with the installation's configured ones scope by scope exactly as the policy reads
  // them, so an answer an install SHIPPED is listed beside one someone gave at a prompt. Resolved per call,
  // being registered by the policy, which need not be built first. A value that is not a scoped answer is
  // simply not one, so a stray key (or one of the policy's own `#` options) is never reported as a permission.
  const stored = async (): Promise<Map<string, ScopedAnswers>> => {
    const found = new Map<string, ScopedAnswers>();
    for (const [key, value] of Object.entries(await answersFor(settings).entries())) {
      if (isPolicyOption(key)) continue;
      const answers = toScopedAnswers(value);
      if (answers !== undefined) found.set(key, answers);
    }
    return found;
  };

  // Settings first, then this principal's session answers held in memory.
  const rowsOf = (held: Map<string, ScopedAnswers>): Row[] => [
    ...[...held].flatMap(([key, answers]) => [...answers].map(([scope, answer]) => ({ key, scope, answer, inMemory: false }))),
    ...[...sessionMemory()].flatMap(([scope, keys]) => [...keys].map(([key, answer]) => ({ key, scope, answer, inMemory: true }))),
  ];

  // Re-read inside the write queue the gate's own writes use: the answers may have changed since they were
  // read for the listing (an answer given meanwhile, another clear), and writing back a filtered STALE map
  // would restore a subject someone else removed — on an allow, a grant nobody gave. `whole` deletes the key,
  // reverting to the configured default; otherwise only the named subjects go, scope by scope, and a scope
  // allowing every subject goes only when that is what was named. What is left is written through the
  // policy's store, which keeps only what differs from the configuration.
  // Each scope's removal is the subjects named, by their identity (`subjectKey`).
  const removeStored = (key: string, whole: boolean, scopes: ReadonlyMap<string, Set<string>>): Promise<void> =>
    serialised(async () => {
      if (whole) { await settings.delete(key); return; }
      const answers = answersFor(settings);
      const current = toScopedAnswers(await answers.get(key));
      if (current === undefined) return;
      const next = new Map(current);
      for (const [scope, subjects] of scopes) {
        const answer = next.get(scope);
        if (answer !== undefined) next.set(scope, answer.filter(s => !subjects.has(subjectKey(s))));
      }
      // Forgetting a subject the installation configured is an override that keeps the rest of the scope
      // and drops it, which is what was asked for: the store keeps it as the scope's stored answer. A subject
      // someone gave is simply gone, and a scope left as configured is not stored at all. Without the
      // policy's readers, an emptied list is stored (it says "ask", which is not "revert to the configured
      // default") and a key left with no scope is deleted, reverting it whole.
      if (JSON.stringify([...next]) !== JSON.stringify([...current])) await answers.set(key, Object.fromEntries(next));
    });

  const removeHeld = (key: string, whole: boolean, scopes: ReadonlyMap<string, Set<string>>): void => {
    for (const [scope, keys] of sessionMemory()) {
      const answer = keys.get(key);
      if (answer === undefined) continue;
      const named = scopes.get(scope);
      // Nothing to revert to in memory, so an emptied answer goes rather than staying as "ask".
      const next = whole ? [] : named !== undefined ? answer.filter(s => !named.has(subjectKey(s))) : answer;
      if (next.length === 0) keys.delete(key); else keys.set(key, next);
      if (keys.size === 0) sessionMemory().delete(scope);
    }
  };

  // Anything but `settings` is memory: that is the policy's default, and how it reads an unrecognised value.
  const storeInEffect = async (): Promise<SessionStore> =>
    await settings.get<unknown>(SESSION_STORE_KEY) === 'settings' ? 'settings' : 'memory';

  return {
    name: 'gate_action',
    description:
      'Inspect and forget the standing answers this installation\'s permission policy remembers.\n\n' +
      'A privileged operation — installing a plugin, adding a provider profile, overwriting a tool ' +
      'another plugin owns, a function reading a directory — asks the user to accept it. Answering ' +
      '"Always allow …" stores a standing answer, after which the same operation proceeds silently ' +
      'everywhere; answering "Allow … for this session" stores one that holds only in that conversation. ' +
      'Denials are stored the same way, after which the act is refused without asking.\n\n' +
      'A gate is "<tool>.<gate>" ("tool_function.connect"), and what it is asked about — its SUBJECT — is the ' +
      'gate\'s own named parts: { "function": "probe", "origin": "https://api.example.com" }. A standing answer ' +
      'may leave a part out, meaning ANY value of it ({ "origin": … } is any function connecting there), and ' +
      '{} is every subject of the gate. Each gate\'s parts are in this tool\'s typed contract.\n\n' +
      '"list" reports every standing answer as a separate entry with an "id": effect (allow or deny), ' +
      'gate, subject, "label" (the subject as prose) and, for one held in a single session, "session" ' +
      '(and "inMemory" when matbot keeps it only until it restarts). "match" keeps only entries whose gate, ' +
      'subject or session contains that text — a host, a URL, a function or plugin name — and "gate" only ' +
      'that gate. Then "clear" with "ids" forgets exactly the entries named.\n\n' +
      '"get" reports the same answers grouped by gate and scope, as "answers" and "denials".\n\n' +
      'Both report what is IN EFFECT, whether from a prompt or the installation\'s configured defaults. ' +
      'Gate ids are open — a plugin contributes its own — so there is no vocabulary to list.\n\n' +
      '"clear" without "ids": no arguments forgets every gate, "gate" that gate alone, "gate" + "subject" ' +
      'just that subject (exactly those parts), in every session. Forgetting a whole gate reverts it to the configured default, ' +
      'so a gate an installation configured keeps that setting.\n\n' +
      'Forgetting a DENIAL asks the user first, every time, since it undoes a refusal they chose; ' +
      'forgetting an allow does not. A standing allow is otherwise authored only by answering a prompt that ' +
      'names the specific act.\n\n' +
      '"allow" with "gate", "subject" and "door" is the exception, for a DOOR nobody stands behind: "#http" ' +
      '(the default), where a dashboard or script calls a tool over HTTP and a refusal says "nobody could be ' +
      'asked". A conversation where the same act succeeds never asks, because an answer there already covers ' +
      'it, so nothing there could grant it to the door. "allow" asks the user to confirm, every time, and ' +
      'stores the subject for that door alone. Use the gate and subject the refusal names — it says how; a ' +
      'function is named by its name. ' +
      'gate_action\'s own gates cannot be allowed.\n\n' +
      '"deny" with "gate" and "subject" adds a standing DENIAL, everywhere, once the user confirms it — for ' +
      'what nobody is ever asked about because a broader answer already allows it, such as one file inside ' +
      'a directory a function may read ("gate": "tool_function.fs-read", "subject": { "path": "/home/me/project/.env" } ' +
      'for any function). The most specific answer wins, so it carves that out of the broader allow. Each ' +
      'part must be spelled exactly as the gate asks about it (a real, absolute path; an origin as ' +
      'scheme://host:port). Without "subject" it denies every subject of the gate. gate_action\'s own gates cannot be denied.\n\n' +
      '"session-store" reports where "for this session" answers are kept, and with "store" changes it: ' +
      '"memory" (the default — forgotten when matbot restarts) or "settings" (kept until forgotten here, ' +
      'so a session\'s answers survive a restart). Switching to "settings" also keeps the answers already ' +
      'given. "store": null reverts to the installation\'s configured default.',
    inputSchema: {
      type:     'object',
      required: ['action'],
      properties: {
        action:  { type: 'string', enum: ['get', 'list', 'clear', 'deny', 'allow', 'session-store'], description: 'The operation to perform.' },
        gate:    { type: 'string', description: 'A gate id, e.g. "plugin.add" or "tools.overwrite". Absent means every gate (required for "deny" and "allow"). Not with "ids".' },
        match:   { type: 'string', description: 'list only: keep entries whose gate, subject or session contains this text.' },
        ids:     { type: 'array', items: { type: 'string' }, description: 'clear only: the ids of entries "list" reported, to forget exactly those.' },
        subject: { type: 'object', additionalProperties: { type: 'string' }, description: 'The gate\'s parts by name, a part left out meaning any value of it. Every gate also has "caller": the tool (usually a function) whose code made the act, so { "origin": "https://x", "caller": "my_function" } covers only my_function reaching https://x through the tool that asked. clear: forget just this subject rather than the whole gate; requires "gate", and prefer "ids". deny: the subject to refuse; absent denies every subject of the gate. allow: the subject to allow at the door, as the refusal names it (required).' },
        door:    { type: 'string', description: 'allow only: the door the answer is held at, a "#" sentinel. Default "#http".' },
        store:   { type: ['string', 'null'], enum: ['memory', 'settings', null], description: 'session-store only: where "for this session" answers are kept from now on; null reverts to the configured default. Absent reports it.' },
      },
    },
    executor: {
      async *execute(input, ctx: ToolContext) {
        const act = input as GateInput;
        await migratedFor(settings);

        if (act.action === 'get') {
          const rows = rowsOf(await stored()).filter(r => act.gate === undefined || gateOf(r.key) === act.gate);
          const answers = rows.filter(r => !r.key.startsWith(DENY)).map(describe);
          const denials = rows.filter(r => r.key.startsWith(DENY)).map(describe);
          yield { type: 'result', value: { answers, ...(denials.length > 0 ? { denials } : {}) } };
          return;
        }

        if (act.action === 'list') {
          // Substring and nothing cleverer: a part's format is its call site's (a URL, a path, a specifier),
          // and this policy never interprets one — so it cannot offer "every entry for this host" as such,
          // only "every entry that mentions it", which is why it lists rather than clears.
          const has = (s: string | undefined): boolean => act.match !== undefined && (s?.includes(act.match) ?? false);
          const entries = (await entriesOf(rowsOf(await stored()))).filter(e =>
            (act.gate === undefined || e.gate === act.gate) &&
            (act.match === undefined || has(e.gate) || Object.values(e.subject).some(has) || has(e.session)));
          yield { type: 'result', value: { entries: entries.map(shown) } };
          return;
        }

        if (act.action === 'clear') {
          if (act.ids !== undefined && (act.gate !== undefined || act.subject !== undefined)) {
            yield { type: 'error', message: 'clear: "ids" names the entries to forget on its own — pass it without "gate" or "subject".' };
            return;
          }
          if (act.subject !== undefined && act.gate === undefined) {
            yield { type: 'error', message: 'clear: "subject" identifies a subject WITHIN a gate — pass "gate" as well, or omit "subject" to clear the whole gate.' };
            return;
          }
          if (act.subject !== undefined && !isParts(act.subject)) {
            yield { type: 'error', message: subjectError('clear', act.gate!) };
            return;
          }
          const subject = act.subject;
          const before = await stored();
          const all    = await entriesOf(rowsOf(before));
          const held   = new Set(rowsOf(before).filter(r => r.inMemory).map(r => r.key));

          let targets: Held[];
          let whole: string[] = [];
          let unknown: string[] = [];
          if (act.ids !== undefined) {
            const ids = new Set(act.ids);
            targets = all.filter(e => ids.has(e.id));
            unknown = [...ids].filter(id => !all.some(e => e.id === id));
          } else if (subject !== undefined) {
            // The subject may be allowed, denied, or both, in any scope, and forgetting it means
            // forgetting it wherever it is.
            const keys = [act.gate!, denyKey(act.gate!)];
            targets = all.filter(e => keys.includes(e.key) && subjectKey(e.subject) === subjectKey(subject));
          } else {
            const keys = new Set([...before.keys(), ...held]);
            whole   = act.gate !== undefined ? [act.gate, denyKey(act.gate)].filter(k => keys.has(k)) : [...keys];
            targets = all.filter(e => whole.includes(e.key));
          }

          // A denial is a refusal the user chose, so taking one back is theirs to agree to — a model
          // that keeps asking for a refused act would otherwise clear the denial and ask again, and at
          // an unattended door (the HTTP route, a job) the act falls to its site's fallback, which for
          // `tools.overwrite` is to proceed. Forgetting an allow only ever makes a gate ask again, so it
          // is not asked about.
          const kept = new Set<Held>();
          const refusals: string[] = [];
          for (const e of targets) {
            if (e.effect !== 'deny') continue;
            const what = (Object.keys(e.subject).length > 0 ? `${e.label} at ${e.gate}` : `every ${e.gate}`) +
                         (e.session !== undefined ? ` in ${e.session}` : '');
            // Asked every time (no lifetime): an "always allow" here would let anything clear any denial
            // unasked from then on, which is the one thing this gate exists to prevent.
            const decision = await ctx.gate({
              gate: 'gate_action.forget-denial', subject: { gate: e.gate, answer: e.label }, fallback: false,
              lifetimes: [], answers: { yes: 'Forget', no: 'Keep' },
              label: `Forget the standing denial of ${what}? It will no longer be refused without asking.`,
            });
            if (!decision.allowed) { kept.add(e); refusals.push(refusalMessage(decision, `Forget the denial of ${what}`)); }
          }

          for (const key of new Set([...whole, ...targets.map(t => t.key)])) {
            const ofKey = targets.filter(t => t.key === key);
            const keepsAny = ofKey.some(t => kept.has(t));
            const removal = (memory: boolean): Map<string, Set<string>> => {
              const scopes = new Map<string, Set<string>>();
              for (const t of ofKey) {
                if (kept.has(t) || t.memory !== memory) continue;
                const r = scopes.get(t.scope) ?? new Set<string>();
                r.add(subjectKey(t.subject));
                scopes.set(t.scope, r);
              }
              return scopes;
            };
            const all = whole.includes(key) && !keepsAny;
            await removeStored(key, all && before.has(key), removal(false));
            removeHeld(key, all, removal(true));
          }

          // Read back rather than assumed: forgetting what an installation configured reverts to that
          // configuration, which is no change at all, and a list that reported it cleared would look
          // like a success and not be one.
          const after   = await stored();
          const now     = await entriesOf(rowsOf(after));
          const present = new Set(now.map(e => e.id));
          const gone    = targets.filter(t => !kept.has(t) && !present.has(t.id));
          const stayed  = targets.filter(t => !kept.has(t) && present.has(t.id));
          const same    = (a: ScopedAnswers | undefined, b: ScopedAnswers | undefined): boolean =>
            JSON.stringify(a !== undefined ? [...a] : null) === JSON.stringify(b !== undefined ? [...b] : null);

          const cleared = act.ids !== undefined ? gone.map(t => t.id)
            : subject !== undefined         ? gone.map(t => `${t.key}:${t.label}`)
            :                                 whole.filter(k => held.has(k) || !same(before.get(k), after.get(k)));

          const parts: string[] = [];
          if (gone.length > 0 || cleared.length > 0) {
            parts.push(gone.length > 0
              ? `Forgot ${gone.length} standing answer(s): ${gone.map(named).join('; ')}.`
              : `Forgot ${cleared.join(', ')}.`);
            // Not "will ask again": another entry may still cover the act (a broader subject, an allow
            // of every subject), and only the call site knows how its subjects generalise.
            const left = new Set(gone.map(t => t.gate).filter(g => now.some(e => e.gate === g)));
            if (left.size > 0) parts.push(`Other standing answers remain for ${[...left].join(', ')} and still apply; "list" shows them.`);
          }
          if (refusals.length > 0) parts.push(...refusals);
          if (stayed.length > 0) {
            parts.push(`Still in force from the installation's configured defaults, which forgetting a whole gate returns to: ${stayed.map(named).join('; ')}. Clear one by its id ("list" gives it) to override it here, or change them in the installation's default settings for '${DEFAULT_GATE_SETTINGS_NS}' (the CLI's \`default_settings:\`).`);
          }
          if (unknown.length > 0) parts.push(`No entry has id ${unknown.join(', ')} — it may have been cleared already; "list" again for current ids.`);
          if (parts.length === 0) {
            // `{}` covers every subject, so the one named may still be covered — saying so beats leaving the
            // caller to wonder why the act still proceeds.
            const ofGate = act.gate !== undefined ? all.filter(e => e.gate === act.gate) : [];
            const blanket = subject === undefined ? undefined
              : ofGate.some(e => e.effect === 'allow' && Object.keys(e.subject).length === 0) ? 'allowed'
              : ofGate.some(e => e.effect === 'deny'  && Object.keys(e.subject).length === 0) ? 'denied' : undefined;
            parts.push(
              blanket !== undefined ? `"${act.gate}" is ${blanket} for every subject — clear that entry to undo it.`
              : subject !== undefined && ofGate.length > 0
                ? `${describeSubject(subject)} is not a remembered subject of "${act.gate}" — "list" shows the subjects it has.`
              : act.gate !== undefined ? `"${act.gate}" has no standing answer, so nothing was cleared.`
              : 'No standing answers were stored, so nothing was cleared.');
          }
          yield { type: 'result', value: { cleared, message: parts.join(' ') } };
          return;
        }

        if (act.action === 'deny') {
          // The one standing answer this tool can author, because a denial only ever narrows what is allowed —
          // under "most specific wins", adding one can turn an allow or an ask into a refusal and nothing into
          // an allow. It exists for the denial nobody is ever prompted for: a file inside a directory already
          // granted. Still asked, every time: a denial is a refusal the user chose, which is why forgetting
          // one asks them, and one the model wrote unasked would make that question protect the model's
          // choices — and could refuse the management gates (plugin.add, tools.overwrite) at will.
          const { gate, subject } = act;
          if (typeof gate !== 'string' || !GATE_ID.test(gate)) {
            yield { type: 'error', message: 'deny: "gate" is a qualified gate id such as "tool_function.fs-read" or "plugin.add" — "<tool>.<gate>", as "list" reports it.' };
            return;
          }
          if (gate.startsWith('gate_action.')) {
            yield { type: 'error', message: 'deny: gate_action\'s own gates cannot be denied — a denial of forgetting a denial could never be taken back here.' };
            return;
          }
          if (subject !== undefined && !isParts(subject)) {
            yield { type: 'error', message: `${subjectError('deny', gate)} Omit it to deny every subject of the gate.` };
            return;
          }
          const refused = subject ?? {};
          const every = Object.keys(refused).length === 0;
          const key = denyKey(gate);
          const what = every ? `EVERY ${gate}` : `${describeSubject(refused)} at ${gate}`;
          const held = (toScopedAnswers(await answersFor(settings).get(key))?.get(EVERYWHERE) ?? []).map(subjectKey);
          const blanket = held.includes(subjectKey({}));
          if (blanket || held.includes(subjectKey(refused))) {
            yield { type: 'result', value: { message: `${what} is already denied everywhere${blanket && !every ? ` (every subject of ${gate} is)` : ''}; nothing was changed.` } };
            return;
          }
          const decision = await ctx.gate({
            gate: 'gate_action.deny', subject: { gate, answer: describeSubject(refused) }, fallback: false, lifetimes: [],
            answers: { yes: 'Deny', no: 'Cancel' },
            label: `Always deny ${what}? It will be refused without asking, in every session, until the denial is forgotten — which asks you again.`,
          });
          if (!decision.allowed) {
            yield { type: 'result', value: { message: refusalMessage(decision, `Deny ${what}`) } };
            return;
          }
          await rememberStanding(settings, key, EVERYWHERE, refused);
          const now = await entriesOf(rowsOf(await stored()));
          const denied = now.find(e => e.key === key && e.scope === EVERYWHERE && !e.memory && subjectKey(e.subject) === subjectKey(refused));
          // The policy never interprets a part, so nothing here can tell a denial that matches no request
          // from one that does — and one that matches nothing refuses nothing, silently. Where nothing else of
          // the gate is stored there is not even a spelling to compare against, so say so.
          const alone = !now.some(e => e.gate === gate && e !== denied);
          const message = `Denied ${what} everywhere: it is refused without asking until the denial is forgotten.` +
            (alone ? ` Nothing else is stored for "${gate}", so nothing confirms the gate id or the parts' spelling — a denial that matches no request refuses nothing. A part matches exactly, or as a prefix where it ends at the gate's separator (a "/" for a directory).` : '');
          yield { type: 'result', value: { ...(denied !== undefined ? { denied: shown(denied) } : {}), message } };
          return;
        }

        if (act.action === 'allow') {
          // An allow, which this tool otherwise never authors: the write path for one is a prompt naming the
          // act. This IS that prompt, asked of a person in a conversation, for an act whose own prompt can
          // never appear — at a door nobody stands behind it falls to the fallback, and in the conversation an
          // answer already covers it. So it is held at the DOOR, never everywhere or for a session (each has its
          // own prompt), asked every time (an "always" here would let the model grant anything at any door),
          // and for one subject: "every subject" at a door is the call site's "every …" answered unattended.
          const { gate, subject } = act;
          const door = act.door ?? HTTP_TOOL_SESSION;
          if (typeof gate !== 'string' || !GATE_ID.test(gate)) {
            yield { type: 'error', message: 'allow: "gate" is a qualified gate id such as "tool_function.connect" — "<tool>.<gate>", as the refusal names it.' };
            return;
          }
          if (gate.startsWith('gate_action.')) {
            yield { type: 'error', message: 'allow: gate_action\'s own gates cannot be allowed — they are asked every time.' };
            return;
          }
          if (!isParts(subject) || Object.keys(subject).length === 0) {
            yield { type: 'error', message: `${subjectError('allow', gate)} At least one part: every subject of a gate is not allowed at a door this way.` };
            return;
          }
          if (typeof door !== 'string' || !DOOR.test(door)) {
            yield { type: 'error', message: `allow: "door" is a door's "#" sentinel, such as "${HTTP_TOOL_SESSION}" — not a session (a session's answers are given at its own prompt) and not everywhere.` };
            return;
          }
          const what = `${describeSubject(subject)} at ${gate}`;
          const held = (toScopedAnswers(await answersFor(settings).get(gate))?.get(door) ?? []).map(subjectKey);
          if (held.includes(subjectKey({})) || held.includes(subjectKey(subject))) {
            yield { type: 'result', value: { message: `${what} is already allowed at ${door}; nothing was changed.` } };
            return;
          }
          const decision = await ctx.gate({
            gate: 'gate_action.allow', subject: { gate, door, answer: describeSubject(subject) }, fallback: false, lifetimes: [],
            answers: { yes: 'Allow', no: 'Cancel' },
            label: `Allow ${what} at ${doorNamed(door)}, with nobody asked? Anything that can reach that door can then do it ` +
                   'unattended — including this assistant, through a tool that can make that call — until the answer is forgotten.',
          });
          if (!decision.allowed) {
            yield { type: 'result', value: { message: refusalMessage(decision, `Allow ${what} at ${door}`) } };
            return;
          }
          await rememberStanding(settings, gate, door, subject);
          const now = await entriesOf(rowsOf(await stored()));
          const allowed = now.find(e => e.key === gate && e.scope === door && !e.memory && subjectKey(e.subject) === subjectKey(subject));
          yield { type: 'result', value: { ...(allowed !== undefined ? { allowed: shown(allowed) } : {}),
            message: `Allowed ${what} at ${door}: it proceeds there without asking until forgotten with "clear".` } };
          return;
        }

        if (act.action === 'session-store') {
          // Not gated: it changes where an answer someone already gave is kept, and how long — never what
          // is allowed. Every answer it keeps was given at a prompt that named the act.
          const before = await storeInEffect();
          if (act.store === null) await settings.delete(SESSION_STORE_KEY);
          else if (act.store !== undefined) {
            if (!STORES.includes(act.store)) {
              yield { type: 'error', message: `session-store: "store" is "memory" or "settings" (or null to revert to the configured default), not ${JSON.stringify(act.store)}.` };
              return;
            }
            await settings.set(SESSION_STORE_KEY, act.store);
          }
          const store = await storeInEffect();
          const moved = store === 'settings' && before !== 'settings' ? await persistSessionMemory(settings) : 0;
          const message = store === 'settings'
            ? 'Answers given "for this session" are kept in settings, under each session\'s id: they survive a restart and stay until forgotten with "clear".'
              + (moved > 0 ? ` ${moved} answer(s) held in memory were moved there.` : '')
            : 'Answers given "for this session" are kept in memory: they end when matbot restarts.'
              + (before === 'settings' ? ' Those already in settings stay there, and still apply in their sessions.' : '');
          yield { type: 'result', value: { store, ...(moved > 0 ? { moved } : {}), message } };
          return;
        }

        yield { type: 'error', message: `Unknown action "${String((act as { action: unknown }).action)}" — expected "get", "list", "clear", "deny", "allow" or "session-store".` };
      },
    },
  };
}
