import {
  type Hook, type HookPoint, type HookRegistrar, type Message, type MessageContent, type Session, type DeferredScreen,
  type TurnToolSource, type ScreenContext, type ContributeContext, type ToolCallContext, type ToolCallResult,
  type ToolResultContext, type FollowupContext, type ValidateContext, type ToolInputError, foldOntoUserTurn,
  createMessage,
} from '@matatbread/matbot-plugin-api';
import { withUsageSite } from './machine/usage-context.js';

const HOOK_ERROR_CREATOR = 'matbot-hooks';

// A turn tool is never registered, so `register` never stamps its plugin — and that stamp is what a
// `ctx.gate` namespace is checked against. The hook that offered it IS stamped, so its tools take that,
// and a `pluginName` the source wrote itself is dropped: the claim would otherwise be the plugin's own word.
const ownedBy = (source: TurnToolSource, owner: string | undefined): TurnToolSource => async session =>
  (await source(session)).map(({ pluginName: _, ...tool }) => owner !== undefined ? { ...tool, pluginName: owner } : tool);

export class HookRegistry implements HookRegistrar {
  private readonly hooks = new Map<HookPoint, Hook[]>();

  // A hook handler that *throws* is a failure, not an intentional stop (which is a return value:
  // `abort` / `rejectTool`). A throw must never propagate out of a run* method — that is what bricked
  // the turn loop: one misconfigured screen hook (e.g. a provider with an unresolved secret) threw at
  // the top of every turn, so the model never ran and the user couldn't even invoke a tool to fix it.
  // So every handler call goes through `invoke`, which catches, logs, and treats the throw as "the
  // hook returned nothing" (skipped). The failure is recorded once per hook (`markedFailures`) and
  // drained into a marker by the next `runScreen`, so it degrades *visibly* rather than silently.
  private readonly markedFailures = new Set<Hook>();
  private pendingFailureMarkers: { channel: HookPoint; pluginName?: string; message: string }[] = [];

  // A fresh array, never an in-place push + sort, for the reason given at `removeOne`: a run loop
  // iterating the old list across its awaits would otherwise visit a hook registered mid-run, or visit
  // one twice after the sort moved it behind the cursor.
  register(hook: Hook): void {
    const list = [...(this.hooks.get(hook.on) ?? []), hook];
    this.hooks.set(hook.on, list.sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50)));
  }

  // The hooks registered on one channel, narrowed to that channel's arm. The map is keyed BY `on`, so
  // its members are already the right arm; each run* method used to re-test `if (hook.on !== 'screen')
  // continue` purely to tell TypeScript so — five guards that could never fire. Narrowing at the lookup
  // says it once, where it is true by construction.
  private on<P extends HookPoint>(point: P): Extract<Hook, { on: P }>[] {
    return (this.hooks.get(point) ?? []) as Extract<Hook, { on: P }>[];
  }

  removeByPlugin(pluginName: string): void {
    for (const [point, list] of this.hooks) {
      this.hooks.set(point, list.filter(h => h.pluginName !== pluginName));
    }
  }

  // Backing for the per-call `ctx.removeHook()`: drop one hook by identity. Filtering into a fresh
  // array (rather than splicing) leaves any in-flight run loop — which iterates the array reference
  // it captured before the mutation — to finish over the old list; the next run sees the new one.
  // Idempotent: removing an already-absent hook is a no-op, so calling removeHook() twice is safe.
  private removeOne(point: HookPoint, hook: Hook): void {
    const list = this.hooks.get(point);
    if (list) this.hooks.set(point, list.filter(h => h !== hook));
  }

  // Run one handler, isolating a throw: log it, record it for a one-time marker, and return undefined
  // — which every run* method already treats as "no contribution from this hook".
  //
  // Also the accounting push site for the `hook` call site: a handler that runs a completion (a trigger
  // classifier, a router) records against the channel and plugin that owns it. Established here rather
  // than per-channel because it is the one place every handler invocation passes through — and because
  // the site must be in force when the handler *starts*, so work it kicks off detached stays attributed
  // to it however late it settles.
  private async invoke<R>(hook: Hook, signal: AbortSignal, run: () => R | Promise<R>): Promise<R | undefined> {
    try {
      return await withUsageSite(
        { kind: 'hook', channel: hook.on, ...(hook.pluginName !== undefined ? { plugin: hook.pluginName } : {}) },
        run,
      );
    } catch (err) {
      const owner = hook.pluginName !== undefined ? ` from "${hook.pluginName}"` : '';
      // An aborted turn (a steer, a cancel) rejects whatever was awaiting its signal with the abort REASON —
      // often a bare token like 'steer', not an Error — which logged as a failure whose whole message was
      // "steer". The hook was cut off, not broken, so it is said as such and leaves no failure marker.
      //
      // Which is asked of the THROWN value, not of the signal alone. `aborted` stays true for the rest of
      // the turn, so testing it alone reported every later throw as a cut-off — masking a genuine hook bug,
      // marker and stack included, from the first steer onwards. Interrupt is the default disposition for a
      // mid-turn message, so that window is the common case, not a corner of one. A cut-off throw is either
      // the reason itself (what a signal rejects with) or the standard AbortError.
      if (signal.aborted && (err === signal.reason || (err as { name?: unknown } | null)?.name === 'AbortError')) {
        console.warn(`[matbot] ${hook.on} hook${owner} was cut off: its turn was aborted (reason: ${describeThrown(signal.reason)}).`);
        return undefined;
      }
      const message = err instanceof Error ? err.message : `threw a non-Error value: ${describeThrown(err)}`;
      // The Error itself, not its message, so the log carries the stack — the message alone rarely says where.
      console.error(`[matbot] ${hook.on} hook${owner} threw; skipping it for this turn:`, err instanceof Error ? err : message);
      if (!this.markedFailures.has(hook)) {
        this.markedFailures.add(hook);
        this.pendingFailureMarkers.push({
          channel: hook.on,
          ...(hook.pluginName !== undefined ? { pluginName: hook.pluginName } : {}),
          message,
        });
      }
      return undefined;
    }
  }

  // Append a `marker` message for each not-yet-marked hook failure (from any channel) to the session,
  // then clear the queue. Called from runScreen — the once-per-turn, session-owning channel whose
  // returned session the runner persists — so failures surface durably and exactly once. Returns the
  // appended marker content blocks too, so the runner can carry them live (a session reload is the
  // fallback path, not the only one).
  private drainFailureMarkers(session: Session): { session: Session; markers: MessageContent[] } {
    if (this.pendingFailureMarkers.length === 0) return { session, markers: [] };
    const messages: Message[] = this.pendingFailureMarkers.map(f => createMessage({
      role:    'marker',
      traceId: '',
      content: [{
        type:    'marker',
        creator: HOOK_ERROR_CREATOR,
        data:    { channel: f.channel, ...(f.pluginName !== undefined ? { pluginName: f.pluginName } : {}), message: f.message },
      }],
    }));
    this.pendingFailureMarkers = [];
    return {
      session: { ...session, messages: [...session.messages, ...messages] },
      markers: messages.flatMap(m => m.content),
    };
  }

  // screen folds across hooks: each sees the session as shaped so far, accumulates ephemeral, and
  // the first `abort` short-circuits (the partial session is returned so the caller can persist it).
  async runScreen(ctx: Omit<ScreenContext, 'removeHook'>): Promise<{ session: Session; ephemeral: MessageContent[]; durable: MessageContent[]; markers: MessageContent[]; deferred: DeferredScreen[]; tools: TurnToolSource[]; abort?: string }> {
    let session = ctx.session;
    const ephemeral: MessageContent[] = [];
    // Raced verdicts handed back by hooks: the runner polls each without gating the turn (see
    // DeferredScreen). Usually zero or one; an array so several racing hooks compose.
    const deferred: DeferredScreen[] = [];
    const tools: TurnToolSource[] = [];
    // Handler-returned markers: appended to the session here (so they persist) and accumulated so the
    // runner can also emit them live — keeping a live draw and a reload identical.
    const handlerMarkers: MessageContent[] = [];
    const appendMarkers = (blocks: MessageContent[]): void => {
      handlerMarkers.push(...blocks);
      session = { ...session, messages: [...session.messages,
        createMessage({ role: 'marker', traceId: '', content: blocks })] };
    };
    // Handler-returned durable context: folded onto the running turn's user message (the last one
    // with role 'user'), so it persists into history AND rides every subsequent provider call — the
    // persisted twin of `ephemeral`. Accumulated too, so the runner emits it live as a `robo-user`
    // event (keeping live draw and reload identical). No user message ⇒ nothing to fold onto, so the
    // blocks are dropped rather than orphaned (a screen hook only runs when a turn is being submitted,
    // so a user message is present in practice; this is defensive).
    const durable: MessageContent[] = [];
    const foldDurable = (blocks: MessageContent[]): void => {
      const folded = foldOntoUserTurn(session, blocks);
      if (folded === session) return;      // no user message to attach to — dropped, not orphaned
      durable.push(...blocks);
      session = folded;
    };
    for (const hook of this.on('screen')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, session, removeHook: () => this.removeOne('screen', hook) }));
      if (!r) continue;
      if (r.session)                     session = r.session;
      if (r.ephemeral)                   ephemeral.push(...r.ephemeral);
      if (r.durable && r.durable.length) foldDurable(r.durable);
      if (r.markers && r.markers.length) appendMarkers(r.markers);
      if (r.deferred)                    deferred.push(r.deferred);
      if (r.tools)                       tools.push(ownedBy(r.tools, hook.pluginName));
      if (r.abort) {
        const drained = this.drainFailureMarkers(session);
        return { session: drained.session, ephemeral, durable, markers: [...handlerMarkers, ...drained.markers], deferred, tools, abort: r.abort };
      }
    }
    const drained = this.drainFailureMarkers(session);
    return { session: drained.session, ephemeral, durable, markers: [...handlerMarkers, ...drained.markers], deferred, tools };
  }

  // contribute folds the outgoing array through each hook — a pure transform pipeline; the stored
  // session is never touched.
  async runContribute(ctx: Omit<ContributeContext, 'removeHook'>): Promise<Message[]> {
    let outgoing = ctx.outgoing as Message[];
    for (const hook of this.on('contribute')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, outgoing, removeHook: () => this.removeOne('contribute', hook) }));
      if (r) outgoing = r;
    }
    return outgoing;
  }

  // toolcall stops at the first hook that rejects or aborts; the rest don't run.
  async runToolCall(ctx: Omit<ToolCallContext, 'removeHook'>): Promise<ToolCallResult> {
    for (const hook of this.on('toolcall')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, removeHook: () => this.removeOne('toolcall', hook) }));
      if (r && (r.rejectTool || r.abort)) return r;
    }
    return {};
  }

  // validate asks EVERY hook — no short-circuit — so neither the verdict nor the message depends on which
  // validator happened to load first: refused if any refuses, with every refusal's errors (a field two
  // validators both reject is said once). `[]` from any is "valid"; `undefined` from all is no opinion.
  async runValidate(ctx: Omit<ValidateContext, 'removeHook'>): Promise<ToolInputError[] | undefined> {
    let opinion: ToolInputError[] | undefined;
    const seen = new Set<string>();
    for (const hook of this.on('validate')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, removeHook: () => this.removeOne('validate', hook) }));
      if (!r) continue;
      opinion ??= [];
      for (const e of r) {
        const key = `${e.path}\0${e.message}`;
        if (!seen.has(key)) { seen.add(key); opinion.push(e); }
      }
    }
    return opinion;
  }

  // toolresult folds the tool result through each hook — a transform pipeline (redaction, truncation);
  // a hook that returns nothing just observes (auditing). Returns the final result.
  async runToolResult(ctx: Omit<ToolResultContext, 'removeHook'>): Promise<unknown> {
    let result = ctx.result;
    for (const hook of this.on('toolresult')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, result, removeHook: () => this.removeOne('toolresult', hook) }));
      if (r) result = r.result;
    }
    return result;
  }

  // followup runs every hook and collects their resubmissions (each becomes its own head-enqueued
  // turn), any durable markers (appended to the committed session by the pump), and any
  // retract-and-rerun requests. A turn can be popped only once, so multiple hooks' retraction
  // contexts merge into a single redo (in practice only one fires); `retract` is omitted when none did.
  async runFollowup(ctx: Omit<FollowupContext, 'removeHook'>): Promise<{ resubmits: MessageContent[][]; markers: MessageContent[]; retract?: { context: MessageContent[]; durable: MessageContent[] } }> {
    const resubmits:    MessageContent[][] = [];
    const markers:      MessageContent[]   = [];
    const retractCtx:   MessageContent[]   = [];
    const retractDur:   MessageContent[]   = [];
    // Whether a hook ASKED to retract, not how much it sent with the request. Deriving it from the
    // payload size dropped a `retractAndRerun: {}` — type-legal, both fields being optional — so a hook
    // asking to pop and re-run with nothing added was answered by doing nothing at all, silently.
    let retracting = false;
    for (const hook of this.on('followup')) {
      const r = await this.invoke(hook, ctx.signal, () => hook.handler({ ...ctx, removeHook: () => this.removeOne('followup', hook) }));
      if (r?.resubmit)        resubmits.push(r.resubmit.content);
      if (r?.retractAndRerun) {
        retracting = true;
        if (r.retractAndRerun.context) retractCtx.push(...r.retractAndRerun.context);
        if (r.retractAndRerun.durable) retractDur.push(...r.retractAndRerun.durable);
      }
      if (r?.markers)         markers.push(...r.markers);
    }
    return { resubmits, markers, ...(retracting ? { retract: { context: retractCtx, durable: retractDur } } : {}) };
  }
}

function describeThrown(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'string') return JSON.stringify(value);
  try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
}
