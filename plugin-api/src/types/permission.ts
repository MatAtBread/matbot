import type { PromptFn } from './tools.js';
import type { CallFrame } from './messages.js';
import type { PluginSettings } from '../plugin.js';

/**
 * Every gate there is, by qualified id (`<tool>.<gate>`), with the PARTS that name one of its acts — what is
 * acted on, by what: `'tool_function.connect': { function: string; origin: string }`. The owner of the tool a
 * gate is qualified by declares it, by `declare module` augmentation beside the tool's own contract; a gate
 * whose tool has two implementations (node's `plugin` and the browser's) is declared where both can see it.
 *
 * It is what types {@link ToolContext.gate} and `gate_action`'s arms, so a call site cannot ask about a gate
 * nobody declared or misname a part, and a model calling `gate_action` is shown each gate's parts by name.
 * Declare each as an object type LITERAL of string parts (not an interface), so it is a {@link GateParts}.
 *
 * Open at runtime, like every registry here: a plugin this build never compiled against asks about gates of
 * its own, so a policy treats an id it does not recognise as "ask", never as "allow".
 *
 * One part name is RESERVED in every gate, {@link CALLER_PART} (`caller`): what is asking, as the policy reads
 * it from {@link PermissionContext.callers}, never as a call site states it. A gate does not declare it.
 */
export interface PermissionGates {
  /** A tool registered under a name another plugin's tool already holds. Raised by core's registry. */
  'tools.overwrite':    { tool: string; plugin: string };
  /** A conversation continued once more by a robo-submit, past the run nobody attended. Raised by core's runner. */
  'tools.robo-submit':  { session: string };
}

/** A declared gate's qualified id. */
export type GateId = keyof PermissionGates & string;

/**
 * The part every gate has without declaring it: the tool whose code made the act — the NEAREST of the calls
 * the asking tool is made inside ({@link PermissionContext.callers}), as {@link callerName} names it. A
 * standing answer naming it covers the act only when that is the nearest caller: `{ origin, caller:
 * 'heating_status' }` lets `heating_status` reach the origin through `http`, and nothing else, whoever calls
 * `heating_status`. Nearest, never anywhere in the stack: a grant to an outer function covering whatever it
 * calls would outlive a redefinition of the inner one, which nobody reviewed.
 *
 * The policy supplies it from the context; a call site's own `caller` part is ignored, so no tool can claim to
 * be another. An answer that leaves it out covers the act whoever asks, as before.
 */
export const CALLER_PART = 'caller';

/** The identity of a call as a {@link CALLER_PART}: the tool's name, qualified by its session (`name#session`)
 *  when it was offered to that session alone — two sessions may each have a function of one name, and
 *  neither may inherit what the other was granted. `#` starts no tool name. */
export const callerName = (frame: Pick<CallFrame, 'tool' | 'session'>): string =>
  frame.session !== undefined ? `${frame.tool}#${frame.session}` : frame.tool;

/** The parts of an act, or of a standing answer, as a policy holds them: strings by name. A part absent from
 *  a standing answer means ANY value of it, so `{}` is every act of the gate. */
export type GateParts = Readonly<Record<string, string>>;

/**
 * A privileged operation asking to proceed. Boolean by construction: every gate in the system is
 * allow-or-not, because the *value*-returning prompts (a secret, an API key, `ask_user`) never reach
 * a gate at all — they stay on `ctx.prompt`. Authorization and elicitation are different channels,
 * which is what keeps this shape from growing a routing layer.
 *
 * Typed by {@link PermissionGates}: the `subject` is the gate's own parts. {@link PermissionRequest} is the
 * union over every declared gate, which is what a call site writes; a policy receives the loose
 * {@link PermissionAct}, since it decides about gates it was never compiled against.
 */
export interface PermissionRequestFor<G extends GateId> {
  /** The qualified gate id, `<tool>.<gate>`. The host checks that `<tool>` is the asking tool, or a tool
   *  registered by the same plugin (a `function-tools` function asks under `tool_function`, its name being
   *  the model's), so a plugin cannot address a gate it does not own; tool-name collision on `register`
   *  closes the impersonation route. `tools.*` is core's. */
  gate:     G;
  /** What the operation acts on, part by part: a tool, a plugin specifier, a provider profile, a function and
   *  the origin it connects to. The key a policy files its memory under — never folded into `gate`, which
   *  would make the vocabulary unbounded and "unknown gate ⇒ ask" unwritable. Each part is the identifier the
   *  call site *has*, not a canonical identity: at `plugin.add` the plugin is not loaded, so its specifier is
   *  the one **as typed**, and a remembered allow for `@x/foo` will not match `https://…/foo.ts` (different
   *  trust root, different decision). */
  subject:  PermissionGates[G];
  /** Host- or tool-authored prose naming the specific act. The gate renders it; it never rewrites it. */
  label:    string;
  /** What this site does when nothing can be asked and nothing decides — today's non-interactive
   *  behaviour, stated once per site instead of implied at each. */
  fallback: boolean;
  /**
   * The standing answers this act may be remembered as, NARROWEST FIRST, beside the exact act — each a
   * subject with some parts LEFT OUT (any function, any key at this origin), or the {@link hierarchy} part cut
   * at a level (anything in this directory), and the prose a human reads. A policy may store whichever was
   * chosen, or `{}` for every act of the gate; absent, the only standing answer is the exact subject. The order
   * is how a prompt offers them; which answer WINS where several cover an act is the policy's to rank by the
   * parts themselves (the nearer level, then the more parts named), so it needs no order from here.
   *
   * The call site supplies them because only it knows how its own acts generalise: which parts may be left
   * out, and where a hierarchy has levels. A policy does **set membership** over parts it never interprets, so
   * no gate id is hardcoded in it and a gate this build never compiled against generalises the same way.
   *
   * It supplies the LABELS for the same reason it supplies {@link label}: a subject is a key, and keys make
   * terrible prose. A label names WHAT is allowed and never for how long: a phrase completing "Allow …"
   * (`function "probe" to import node:fs`), because the lifetime is the policy's to offer and to word —
   * "Always allow …", "Allow … for this session".
   *
   * A policy must never store a subject that was not offered here: that is what keeps this from widening
   * the memory semantics of every other gate.
   */
  standing?: readonly { readonly subject: Partial<PermissionGates[G]>; readonly label: string }[];
  /**
   * The one part whose values form a HIERARCHY, and the separators that mark a level: a standing answer whose
   * value for it ENDS in one of them also covers every value that starts with it. A grant for `/home/me/`
   * then covers `/home/me/a/b.txt`, and one for `node:` covers `node:fs/promises`, without the call site
   * listing every level above the act. Absent ⇒ every part matches exactly.
   *
   * Only a value ending at a boundary matches by prefix, never a bare string prefix, or a grant for the file
   * `/x/notes.txt` would also cover `/x/notes.txt.bak` and one for `lodash` would cover `lodash-es`. A policy
   * still parses nothing: it compares strings at boundaries the call site names. A denial matches the same way.
   *
   * Name it only where the values really nest. An origin or a secret's name is not a hierarchy, and a
   * prefix there would let `https://api.x` cover `https://api.x.evil`.
   */
  hierarchy?: { readonly part: keyof PermissionGates[G] & string; readonly separators: readonly string[] };
  /**
   * The lifetimes this act may be REMEMBERED for, if a policy offers more than one; absent ⇒ whichever it
   * offers. "Just this once" is not a lifetime anything stores, so it is always offered and never listed.
   * For an act whose memory only makes sense within one piece of work (keeping a function's grants across
   * its edits), `['session']`. Empty: asked EVERY time — nothing is remembered, and no standing answer,
   * stored or configured, decides it — for an act whose whole point is that a human agrees to this one
   * (taking back a denial they chose).
   */
  lifetimes?: readonly PermissionLifetime[];
  /**
   * The words for the two answers, where "Allow" and "Deny" would misread: `yes` lets the act proceed, `no`
   * refuses it. For a request whose act is itself about permission — confirming a standing DENIAL, where
   * "Allow" would mean "deny it" (`{ yes: 'Deny', no: 'Cancel' }`), or taking one back (`{ yes: 'Forget',
   * no: 'Keep' }`). Prose only, like {@link label}: the decision is still `allowed` or not. Absent ⇒ the
   * policy's own words.
   */
  answers?: { readonly yes: string; readonly no: string };
}

/** A request for any declared gate — what {@link ToolContext.gate} takes, narrowed by `gate` to that gate's parts. */
export type PermissionRequest = { [G in GateId]: PermissionRequestFor<G> }[GateId];

/** A request as a {@link PermissionGate} receives it: any gate, declared to this build or not, with its subject
 *  as plain {@link GateParts}. Every {@link PermissionRequest} is one. */
export interface PermissionAct {
  readonly gate:       string;
  readonly subject:    GateParts;
  readonly label:      string;
  readonly fallback:   boolean;
  readonly standing?:  readonly { readonly subject: GateParts; readonly label: string }[];
  readonly hierarchy?: { readonly part: string; readonly separators: readonly string[] };
  readonly lifetimes?: readonly PermissionLifetime[];
  readonly answers?:   { readonly yes: string; readonly no: string };
}

/** A subject as one line of prose, its parts in the order given: `function "probe", origin "https://x"`.
 *  `{}` is every subject. For a log line or a refusal, never for matching. */
export const describeSubject = (subject: GateParts): string => {
  const parts = Object.entries(subject);
  return parts.length === 0 ? 'every subject' : parts.map(([k, v]) => `${k} ${JSON.stringify(v)}`).join(', ');
};

/**
 * How long a standing answer holds. matbot's own three are named here, and the type stays **open**, like a
 * gate id: a policy may hold answers for scopes of its own, and one it does not implement is simply never
 * offered — nor, read back out of storage, ever honoured as an allow.
 */
export type PermissionLifetime =
  /** This act, now. Nothing is remembered. */
  | 'once'
  /** Every act it covers in the {@link PermissionContext.turn} it was given in — what the reply being worked on
   *  needs, such as a walk of the directory asked about — and no other. Held in memory only. */
  | 'turn'
  /** Every act it covers in the {@link PermissionContext.session} it was given in, and no other. */
  | 'session'
  /** Every act it covers, wherever it is asked — every session, and every door. */
  | 'always'
  | (string & {});

/**
 * Where a request is being made, as the HOST states it — never the request, which a tool writes: a tool that
 * could name its session could borrow another's answers. Passed beside the request rather than on it for the
 * same reason. Open: a later field (the door a call came in by) extends what a policy can scope an answer to
 * without a new parameter.
 */
export interface PermissionContext {
  /**
   * The session the act is made in, which a `session` answer is held against. Absent where there is none —
   * a plugin's registration, a hand-assembled call — so a `session` lifetime cannot be offered. A value
   * starting `#` is a sentinel for a door with no session of its own ({@link HTTP_TOOL_SESSION}): answers
   * may be configured against it, but it is not a session anybody works in, so a policy offers no
   * `session` lifetime there.
   */
  readonly session?: string;
  /**
   * The turn the act is made in (its `traceId`), which a `turn` answer is held against. Absent where no turn
   * makes the act — a direct HTTP call, a registration, a tool invoked from outside one — so a `turn`
   * lifetime cannot be offered there. A detached turn keeps its traceId, and so its answers.
   */
  readonly turn?: string;
  /**
   * The session was made for the run that holds it, under an id nothing else holds, and is gone when the run
   * ends (`MatbotRuntime.ephemeral` with `transient`). Its id never comes back, so a policy offers no `session`
   * lifetime here: that answer would be a one-time answer dressed as a session grant, and it would leave an
   * entry nobody can reach. Not every ephemeral run's: a sub-turn's is a private copy under its caller's id,
   * and a session answer given there holds for the caller.
   */
  readonly transient?: true;
  /**
   * The calls the asking tool's call is made inside, OUTERMOST FIRST — its {@link ToolContext.callStack} less
   * its own frame — the host's to state, like the rest of this. Absent or empty where the model (or a door)
   * called the tool directly. The last is the act's {@link CALLER_PART}; the rest are for a prompt to word and
   * a policy of its own to weigh.
   */
  readonly callers?: readonly CallFrame[];
}

/** The {@link PermissionContext.session} of a tool called directly over HTTP (`POST /tools/:name`): one fixed
 *  key, because each request is otherwise a session of its own, and an installation configuring what that
 *  door may do unattended needs something to configure it against. */
export const HTTP_TOOL_SESSION = '#http';

/**
 * Which test in the cascade produced an answer — not *who* answered, but which of the layers a policy
 * consults got there first: a human at the prompt, a standing answer out of configuration, or the call
 * site's own `fallback` because nothing else could decide. matbot's own three are named here; the type
 * stays **open**, because a replacement policy has layers of its own (`'user-stored-preference'`, an
 * org directory, a rule table) and a closed union would mean a policy could not report truthfully
 * without a plugin-api change. Treat an unrecognised source exactly as the prose helper does: report it.
 */
export type PermissionSource =
  /** A human was asked and answered. */
  | 'user'
  /** A standing answer in force — an installation's configured floor or a remembered one; the settings
   *  layering that holds them makes the two indistinguishable by construction, so they share a source. */
  | 'configuration'
  /** A standing answer held for this session only ({@link PermissionLifetime}): a decision someone made for
   *  the work in hand, which a new session asks about again. */
  | 'session'
  /** A standing answer held for this turn only: given at a prompt earlier in the same reply. */
  | 'turn'
  /** Nothing decided and nobody was reachable: {@link PermissionRequest.fallback} stands. */
  | 'fallback'
  | (string & {});

/**
 * The answer: whether the act may proceed, and which layer said so.
 *
 * `source` exists for the REPORT rather than the control flow — a refused tool call that says only
 * "Cancelled." reads to a model as a malfunction, so it hunts for a workaround or a bug to fix. A
 * denial that names its origin is a decision it can relay instead (see {@link refusalMessage}).
 *
 * Nothing branches on `source`, and a gate must not be given one to branch on: the outcome is
 * `allowed`, and a call site that treated `'fallback'` differently from a human's "no" would be
 * reintroducing the policy the gate exists to hold.
 */
export interface PermissionDecision {
  allowed: boolean;
  source:  PermissionSource;
  /** The qualified gate and the subject the decision was about, stamped by the host on what `ctx.gate`
   *  and `ctx.gateSnapshot()` return, never by a policy: a standing answer is keyed by exactly these, so
   *  the refusal can say which one would change it. A policy's own value is overwritten. */
  gate?:    string;
  subject?: GateParts;
  /** What would change the outcome, as the POLICY words it: a refusal names it after its own reason
   *  ({@link refusalMessage}). The policy's, because what changes a decision is the policy's to know — the
   *  default one names `gate_action allow` for a door nobody stands behind, which a replacement policy may
   *  not have. The host passes it through untouched. */
  resolution?: string;
}

/** The allow/deny pair, spelled once. */
export const permitted = (source: PermissionSource): PermissionDecision => ({ allowed: true,  source });
export const refused   = (source: PermissionSource): PermissionDecision => ({ allowed: false, source });

/**
 * What a refused call site tells the caller — including the model, which is the reader this exists for.
 * A bare "Cancelled." is indistinguishable from a fault, and a model that reads a decision as a fault
 * goes looking for the fault: it retries under another spelling, probes for a bug, or reaches for a
 * route around the gate. So the prose names the layer that refused and says, for the two sources where
 * it is true, that there is nothing here to work around.
 *
 * `act` names the operation in the caller's own words when it has them ("Install plugin \"@x/foo\"");
 * the sentence stands without it. An unrecognised source is reported as itself rather than guessed at —
 * a policy's own layer name is prose a human chose, and saying it is more use than "refused".
 *
 * Where the refusal came from the policy rather than from a person — a standing answer, a policy's own
 * layer, or nobody to ask — it names the gate and subject the host stamped on the decision, because that
 * pair is what an answer that would change it is stored under. A person's "no" names neither: nothing in
 * the policy would change it. It ends with the policy's {@link PermissionDecision.resolution} where it gave one.
 */
export function refusalMessage(decision: PermissionDecision, act?: string): string {
  const what = act !== undefined ? `${act}: cancelled` : 'Cancelled';
  const stop = 'This is a decision, not a fault — do not retry it or look for a way around it.';
  const key = decision.gate === undefined ? ''
    : ` (gate "${decision.gate}"${decision.subject === undefined ? '' : `, ${describeSubject(decision.subject)}`})`;
  const reason = refusalReason(decision, what, stop, key);
  return decision.resolution !== undefined ? `${reason} ${decision.resolution}` : reason;
}

function refusalReason(decision: PermissionDecision, what: string, stop: string, key: string): string {
  switch (decision.source) {
    case 'user':          return `${what} — the user declined. ${stop}`;
    case 'configuration': return `${what} — the installation's permission policy does not allow it${key}. ${stop}`;
    case 'session':       return `${what} — the user declined it for this session. ${stop}`;
    case 'turn':          return `${what} — the user declined it for this turn. ${stop}`;
    case 'fallback':      return `${what} — permission was required and nobody could be asked, so the non-interactive default applied${key}. Nothing is broken; it needs a user present, or a standing answer in the installation's policy.`;
    default:              return `${what} — refused by the permission policy (${decision.source})${key}. ${stop}`;
  }
}

/**
 * Decides whether a privileged operation may proceed. A swap-member of `MatbotServices`: the host
 * installs a boot default (ask if a channel exists, else `req.fallback`), a plugin may replace it,
 * and `unregister` reverts to the host's — so unloading a policy plugin means "back to asking" with
 * no revert rule of its own.
 *
 * `ask` is the channel in scope for THIS call — the turn's `PromptFn`, or core's registration-path
 * one — passed per call rather than held, because it is per-turn and frontend-owned. `undefined`
 * means **no human is reachable**; a policy that wants to behave differently then simply checks it.
 *
 * `context` is where the act is made, as the host states it ({@link PermissionContext}); a policy that
 * scopes nothing ignores it. A delegating gate passes it on unchanged.
 *
 * A gate that wants "my rules, else the previous behaviour" captures the gate it displaces and
 * delegates to it, so a pair composes in either load order.
 */
export interface PermissionGate {
  decide(req: PermissionAct, ask: PromptFn | undefined, context: PermissionContext): Promise<PermissionDecision>;
  /**
   * What this policy would answer with nobody to ask — `decide(req, undefined)` — as a SYNCHRONOUS
   * function, for a caller that cannot await: a synchronous API it interposes on (`readFileSync`) blocks
   * the thread the answer would need, so no prompt and no read can happen inside it.
   *
   * Taken once per INVOCATION and held for it, never cached by the policy across invocations: whose
   * standing answers they are depends on how settings are partitioned (by principal, or not at all), and
   * an invocation has one principal throughout — the reasoning `FunctionRunner.settings` gives.
   * So the read happens here, asynchronously, and the function it returns only consults what was read.
   * A caller that later obtains an answer through {@link decide} (a human chose "Always…") takes a fresh
   * snapshot to see it.
   *
   * A policy that delegates to the gate it displaced takes that gate's snapshot alongside its own, so the
   * pair compose here as they do in `decide`. `context` is the invocation's, as for `decide`.
   */
  snapshot(context: PermissionContext): Promise<PermissionSnapshot>;
  /**
   * Forget the standing ALLOWS, in every scope, whose answer names each part of `parts` with that value — of
   * every gate in `namespace` (`<namespace>.*`), or of every gate when it is absent (`{ caller }`, which any
   * gate's answer may name). For an owner whose subject has CHANGED underneath an answer: a function redefined
   * without permission to keep what it was granted, or removed, so that what is defined under its name next
   * starts with nothing. An answer that leaves one of those parts out (any function) does not name it, and
   * stays. Denials stay too: a refusal the user chose is theirs to take back, and forgetting one always asks
   * them. Optional: a policy that remembers nothing has nothing to forget.
   */
  forget?(parts: GateParts, namespace?: string): Promise<void>;
  /**
   * Rewrite `gate`'s stored answers held in the format before subjects had parts — a string — as parts, each
   * by `convert`; one it returns `undefined` for is dropped, never kept as an answer nothing can match. The
   * owner of the gate calls it, being the one that knows how its strings were built, once (recording in its
   * own settings that it has). Returns how many were rewritten. Optional: a policy that stores nothing, or
   * never stored strings, has nothing to migrate.
   */
  migrate?(gate: string, convert: (legacy: string) => GateParts | undefined): Promise<number>;
}

/** A {@link PermissionGate}'s answer with nobody to ask, read in advance: see {@link PermissionGate.snapshot}.
 *  A `fallback` source means nothing in force decided the act — the caller could not ask, not that
 *  anyone said no. */
export type PermissionSnapshot = (req: PermissionAct) => PermissionDecision;

/** Where an owner records the gates whose stored answers it has rewritten as parts ({@link migrateGateSubjects}). */
export const GATE_SUBJECTS_MIGRATED = 'gateSubjectsMigrated';

/**
 * For the owner of some gates, from its `setup`: rewrite each gate's stored answers from the strings they were
 * before subjects had parts, by the owner's own `converters` (the owner being the one that knows how it built
 * them), once — recorded under {@link GATE_SUBJECTS_MIGRATED} in its own `settings`, by gate, so a gate it
 * declares later is still migrated, and nothing is read again at every boot. A policy with no
 * {@link PermissionGate.migrate} has nothing to rewrite. A failure is reported and retried at the next boot,
 * never thrown: an answer left a string is asked about again, which is the safe way to be wrong.
 */
export async function migrateGateSubjects(
  gate:       PermissionGate | undefined,
  settings:   PluginSettings,
  converters: Readonly<Record<string, (legacy: string) => GateParts | undefined>>,
): Promise<void> {
  if (gate?.migrate === undefined) return;
  try {
    const held = await settings.get<unknown>(GATE_SUBJECTS_MIGRATED);
    const done = new Set(Array.isArray(held) ? held.filter((g): g is string => typeof g === 'string') : []);
    const pending = Object.entries(converters).filter(([id]) => !done.has(id));
    if (pending.length === 0) return;
    for (const [id, convert] of pending) { await gate.migrate(id, convert); done.add(id); }
    await settings.set(GATE_SUBJECTS_MIGRATED, [...done]);
  } catch (e) {
    console.warn(`[matbot] Could not rewrite stored permission answers for ${Object.keys(converters).join(', ')}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

