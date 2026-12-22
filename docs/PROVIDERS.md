# Writing a provider plugin

For plugin authors writing an LLM adapter. The plugin contract is in [DEVELOPING.md](DEVELOPING.md); the design is [design/providers.md](design/providers.md).


A plugin contributes a **single** provider adapter via the `provider` factory
(`(config: ProviderConfig) => ProviderAdapter`):

```ts
import type { MatbotPluginSpec, ProviderAdapter, CompletionEvent } from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';

const myAdapter: ProviderAdapter = {
  name: 'my-provider',
  async *complete(messages, config, tools, signal): AsyncIterable<CompletionEvent> {
    yield { type: 'text-delta', delta: 'Hello' };
    yield { type: 'usage', inputTokens: 10, outputTokens: 1 };
    yield { type: 'done' };
  },
  async health() { return { status: 'ok', latencyMs: 42 }; },
};

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  provider:   (_config) => myAdapter,
};
```

A provider is selected by name in `matbot.yaml` (each named block sets `module`, `endpoint`,
`model`, and `credentials`); the `module` resolves to the package exporting this spec. A block holding
only `alias: <profile>` is a stable name for a role that runs on that profile: your adapter is handed the
profile's config, while the messages it produces record the alias. So an adapter that trusts round-trip
state only from "the same provider" records the model in its own `ProviderMeta` slice and compares that
(the Google adapter's thought signatures do), since an alias keeps its name when its profile changes.

**Classify your failures.** Throw `await responseError('MyProvider', res)`
(`@matatbread/matbot-plugin-api/providers-base`) for a non-ok response: it keeps the status and body in the
message and sets the `FailureClass` the status implies, so a caller can tell "overloaded, try later" from
"bad key". An error the endpoint sends in the stream after its 200 has no status to go by: classify it
from the endpoint's own word for it with `withFailure`, as the Anthropic adapter does from its error
`type`. Leave a network failure unclassified.

## `CompletionEvent` variants

| Event | Key fields |
|---|---|
| `text-delta` | `delta: string` |
| `tool-call` | `id, name, input`, `meta?: ProviderMeta`, `truncated?: { bytes, stopReason? }` |
| `tool-result` | `id, result` |
| `thinking` | `delta: string` |
| `thinking-block` | `thinking, signature`, `meta?: ProviderMeta` |
| `redacted-thinking` | `data: string` |
| `reasoning-block` | `reasoning: string` |
| `refusal` | `text: string` |
| `unknown-block` | `blockType: string, raw: unknown` |
| `truncated` | `reason: 'max-tokens' \| 'stream-end'`, `raw?: string` |
| `progress` | `pct: number`, `message?: string` — work before the provider can answer (an on-device model loading); live-only |
| `usage` | `inputTokens, outputTokens, cacheReadTokens?, cacheCreationTokens?, reported?` |
| `done` | — |

**`truncated` — the response was cut short, and the model did not choose to stop.** `max-tokens` is
the provider saying so outright (`stop_reason: "max_tokens"` / `finish_reason: "length"` /
`finishReason: "MAX_TOKENS"`); `stream-end` is the stream ending with no finish reason at all, e.g.
a dropped connection. Emit it whether or not a tool call was caught in the cut — the commoner case
is prose stopping mid-sentence. The runner records it as a durable `matbot-truncation` marker
(LLM-invisible, so the reader and the audit see it without the model narrating its own cut-off);
acting on it is a `followup` hook's business, not the harness's.

The `truncated` field on a **`tool-call`** is the narrower case: the call's arguments were severed
mid-stream and never parsed, so `input` is `{}` and the runner does *not* execute the call — it
pairs it with an error result and the model self-corrects next round. Only adapters that accumulate
arguments as a streamed JSON string can detect this (Anthropic's `input_json_delta`, OpenAI's
`function.arguments` fragments); Gemini delivers each `functionCall` complete, so there is nothing
to sever.

## Provider round-trip metadata (`ProviderMeta`)

Some providers hand back an opaque token that must be echoed **verbatim** when a tool call is
replayed in history — Gemini 3 "thought signatures" are mandatory on every historical
`functionCall` or the request 400s. That rides on a tool call's `meta?: ProviderMeta`, on both
`CompletionEvent` and `MessageContent`, so core stores and replays it without understanding it.

`ProviderMeta` is one of the six open-registry augmentation points: declare your own namespaced
slice from your own module and `plugin-api` never changes when you add round-trip state.

```ts
declare module '@matatbread/matbot-plugin-api' {
  interface ProviderMeta { myprovider?: { thoughtSignature?: string } }
}
```

Replay a token **only when the message that produced it came from your provider** — one session
interleaves tool calls from several. A foreign token is elided or degraded, never posted into a
slot it doesn't belong in.
