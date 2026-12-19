import type { FormField, Marker, PromptFn, PromptRecord, ToolContext } from './types.js';
import { CONFIRM_NO, CONFIRM_YES, FORM_AXIS_SEPARATOR, isPromptCancelledError, isStandInPrompt, optionLabel, optionValue } from '@matatbread/matbot-plugin-api';

export const PROMPT_CREATOR = 'matbot-prompt';

// A channel this or an enclosing turn already records. A sub-turn handed its parent's channel asks through it,
// and the question is recorded once, by the outermost turn — the conversation the person is looking at.
const RECORDING = Symbol('matbot.prompt-recording');
const recording = (p: PromptFn): boolean => (p as { [RECORDING]?: true })[RECORDING] === true;

// The label of what was picked, or undefined where the answer was typed (or matches nothing offered, which a
// select's "Other…" answers with): typed text may be a secret, and is never recorded.
function pickedLabel(p: string | FormField, answer: string): string | undefined {
  if (typeof p === 'string') return undefined;
  switch (p.type) {
    case 'confirm': {
      const a = answer.trim().toLowerCase();
      return a === CONFIRM_YES ? 'Yes' : a === CONFIRM_NO ? 'No' : undefined;
    }
    case 'select': {
      const option = p.options?.find(o => optionValue(o) === answer);
      if (option !== undefined) return optionLabel(option);
      const axes = p.axes;
      if (axes === undefined) return undefined;
      const parts = answer.split(FORM_AXIS_SEPARATOR);
      if (parts.length !== axes.length) return undefined;
      const labels = axes.map((axis, i) => {
        const o = axis.options.find(o => optionValue(o) === parts[i]);
        return o === undefined ? undefined : { label: optionLabel(o), submit: axis.submit === true };
      });
      if (labels.some(l => l === undefined)) return undefined;
      const picked = labels as { label: string; submit: boolean }[];
      // The axis that answers is the verb; the rest say what it applies to.
      const verb = picked.find(l => l.submit);
      const rest = picked.filter(l => !l.submit).map(l => l.label);
      return verb === undefined ? rest.join(', ') : `${verb.label} (${rest.join(', ')})`;
    }
    default: return undefined;
  }
}

/**
 * The questions one turn asks, kept as `matbot-prompt` markers. `prompt` and `gate` wrap the turn's channels;
 * each question settled through them is held until `take` drains it into the session, and `ready` resolves
 * as soon as there is one to take, so a turn parked in a tool can still carry it live.
 */
export interface PromptRecorder {
  prompt(p: PromptFn): PromptFn;
  gate(g: ToolContext['gate']): ToolContext['gate'];
  take(): Marker<typeof PROMPT_CREATOR>[];
  ready(): Promise<void>;
}

export function promptRecorder(): PromptRecorder {
  let held: Marker<typeof PROMPT_CREATOR>[] = [];
  let wake: (() => void) | undefined;
  const record = (data: PromptRecord): void => {
    held.push({ type: 'marker', creator: PROMPT_CREATOR, data });
    const w = wake; wake = undefined; w?.();
  };
  return {
    prompt(p) {
      // A stand-in keeps its identity: it is how a gate, or a sub-turn, knows nobody is there.
      if (isStandInPrompt(p) || recording(p)) return p;
      const ask = p as (q: string | FormField, defaultValue?: string) => Promise<string>;
      const wrapped = (async (q: string | FormField, defaultValue?: string): Promise<string> => {
        const question = typeof q === 'string' ? q : q.label;
        try {
          const answer = await ask(q, defaultValue);
          const label = pickedLabel(q, answer);
          record({ question, outcome: 'answered', ...(label !== undefined ? { answer: label } : {}) });
          return answer;
        } catch (e) {
          if (isPromptCancelledError(e)) record({ question, outcome: 'cancelled' });
          throw e;
        }
      }) as PromptFn;
      return Object.assign(wrapped, { [RECORDING]: true as const });
    },
    gate(g) {
      return async req => {
        const decision = await g(req);
        if (decision.source === 'fallback') {
          record({ question: req.label, outcome: 'unattended', allowed: decision.allowed,
                   ...(decision.gate !== undefined ? { gate: decision.gate } : {}) });
        }
        return decision;
      };
    },
    take() { const out = held; held = []; return out; },
    ready() { return held.length > 0 ? Promise.resolve() : new Promise<void>(resolve => { wake = resolve; }); },
  };
}
