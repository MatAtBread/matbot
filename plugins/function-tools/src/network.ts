import { refusalMessage } from '@matatbread/matbot-plugin-api';
import type { ToolContext } from '@matatbread/matbot-plugin-api';

/** Who is asking, as {@link gatedNetwork} words and files it: the gate's namespace, the function's part of
 *  the subject, and the function as prose. */
export interface Asker { namespace: string; fn: string; who: string }

const NETWORK = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * The network gate a body's `fetch` and `WebSocket` are built over (`FunctionCall.admit`): each origin it
 * reaches is one {@link PermissionGate} decision per function, as each module it imports is. A body that can
 * fetch can send anything it has read to anywhere, so where is the question — and the ORIGIN, scheme, host
 * and port exactly, because `http:` and another port are other servers, and a prefix would let `api.x`
 * admit `api.x.evil`. The runner builds the two globals over this ({@link originGatedFetch},
 * {@link originGatedWebSocket}) where the body runs; a redirect is a new request, asked about in its own
 * right.
 *
 * A `data:` or `blob:` URL reaches no network and is not asked about.
 *
 * One decision per origin per invocation, as for an import: a body polling in a loop would otherwise ask on
 * every pass, and a refused one re-prompt on every pass.
 */
export function gatedNetwork(ctx: ToolContext, asker: Asker): { admit: (url: string) => Promise<void> } {
  const decided = new Map<string, Promise<void>>();
  return {
    async admit(href: string): Promise<void> {
      const url = new URL(href);
      if (!NETWORK.has(url.protocol)) return;
      let decision = decided.get(url.origin);
      if (decision === undefined) {
        decision = decide(ctx, asker, url.origin);
        decided.set(url.origin, decision);
      }
      await decision;
    },
  };
}

async function decide(ctx: ToolContext, { namespace, fn, who }: Asker, origin: string): Promise<void> {
  const permit = await ctx.gate({
    namespace, gate: 'connect', subject: `${fn} ${origin}`, fallback: false,
    label: `Allow ${who} to connect to **${origin}**? It can send there anything it can read.`,
    standing: [
      { subject: `${fn} ${origin}`, label: `${who} to connect to ${origin}` },
      { subject: `* ${origin}`,     label: `ANY function to connect to ${origin}` },
    ],
  });
  if (!permit.allowed) throw new Error(refusalMessage(permit, `Connecting to ${origin}`));
}
