import type { PromptFn } from './tools.js';

/**
 * A privileged operation asking to proceed. Boolean by construction: every gate in the system is
 * allow-or-not, because the *value*-returning prompts (a secret, an API key, `ask_user`) never reach
 * a gate at all — they stay on `ctx.prompt`. Authorization and elicitation are different channels,
 * which is what keeps this shape from growing a routing layer.
 */
export interface PermissionRequest {
  /** Qualified gate id — a small, documented vocabulary (`plugin.add`, `tools.overwrite`). A tool
   *  supplies the SUFFIX only (`'add'`); {@link ToolContext.gate} qualifies it with the tool's
   *  registered name, so a plugin cannot address a gate it does not own, and tool-name collision on
   *  `register` closes the impersonation route. The host reserves `tools.*` for core's own gates.
   *  Open at runtime: a plugin this build never compiled against contributes ids, so a policy must
   *  treat an id it does not recognise as "ask", never as "allow". */
  gate:     string;
  /** What the operation acts on: a tool name, a plugin specifier, a provider profile, an MCP server.
   *  The identifier a policy keys its memory or its delegation on — never folded into `gate`, which
   *  would make the vocabulary unbounded and "unknown gate ⇒ ask" unwritable. It is the identifier
   *  the call site *has*, not a canonical identity: at `plugin.add` the plugin is not loaded, so the
   *  subject is the specifier **as typed**, and a remembered allow for `@x/foo` will not match
   *  `https://…/foo.ts` (different trust root, different decision). */
  subject:  string;
  /** Host- or tool-authored prose naming the specific act. The gate renders it; it never rewrites it. */
  label:    string;
  /** What this site does when nothing can be asked and nothing decides — today's non-interactive
   *  behaviour, stated once per site instead of implied at each. */
  fallback: boolean;
  /**
   * The standing answers this act may be remembered as, NARROWEST FIRST — what a policy offers beside
   * "just this once", each as the subject it would store and the prose a human reads. A policy consults
   * {@link subject} and then each of these in order, and may store whichever was chosen; absent, the
   * only standing answer is the exact subject, labelled by the policy. The order is also the policy's
   * measure of SPECIFICITY: where stored answers disagree, the one covering the earliest of these wins —
   * after depth, where {@link separators} make them a hierarchy: an answer nearer the act (a file inside a
   * granted directory) beats a farther one, whichever of these each reaches.
   *
   * The call site supplies the SUBJECTS because only it knows how its own generalise: a module specifier
   * widens by protocol or by directory, a plugin specifier by registry scope, and neither rule is one a
   * policy could derive without knowing the gate. Which is the point — a policy does **set membership**
   * over strings it never parses, so no gate id is hardcoded in it and a gate this build never compiled
   * against generalises the same way.
   *
   * It supplies the LABELS for the same reason it supplies {@link label}: a subject is a key, chosen to
   * be stable and unambiguous, and keys make terrible prose. `#execute node:fs/` is a correct key and an
   * unusable question. A policy rendering `Always allow "<subject>"` can only ever show the key, because
   * saying it in English needs exactly the knowledge the subject was built to avoid requiring.
   *
   * A label names WHAT is allowed and never for how long: a phrase completing "Allow …"
   * (`function "probe" to import node:fs`), because the lifetime is the policy's to offer and to word —
   * "Always allow …", "Allow … for this session".
   *
   * A policy must never store a subject that was not offered here: that is what keeps this from widening
   * the memory semantics of every other gate.
   */
  standing?: readonly { readonly subject: string; readonly label: string }[];
  /**
   * Where this gate's subjects form a HIERARCHY, the separators that mark a level: a standing answer
   * ENDING in one of them also covers every subject (or standing subject) that starts with it. A grant for
   * `/home/me/` then covers `/home/me/a/b.txt`, and one for `node:` covers `node:fs/promises`, without
   * the call site listing every level above the subject. Absent or empty ⇒ exact match only.
   *
   * Only a stored subject ending at a boundary matches by prefix, never a bare string prefix, or a grant
   * for the file `/x/notes.txt` would also cover `/x/notes.txt.bak` and one for `lodash` would cover
   * `lodash-es`. A policy still parses nothing: it compares strings at boundaries the call site names.
   * A denial matches the same way.
   *
   * Set it only where the subjects really nest. An origin or a secret's name is not a hierarchy, and a
   * prefix there would let `https://api.x` cover `https://api.x.evil`.
   */
  separators?: readonly string[];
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
  subject?: string;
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
    : ` (gate "${decision.gate}"${decision.subject === undefined ? '' : `, subject "${decision.subject}"`})`;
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
  decide(req: PermissionRequest, ask: PromptFn | undefined, context: PermissionContext): Promise<PermissionDecision>;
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
}

/** A {@link PermissionGate}'s answer with nobody to ask, read in advance: see {@link PermissionGate.snapshot}.
 *  A `fallback` source means nothing in force decided the act — the caller could not ask, not that
 *  anyone said no. */
export type PermissionSnapshot = (req: PermissionRequest) => PermissionDecision;
