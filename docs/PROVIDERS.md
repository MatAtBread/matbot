# Writing a provider plugin

A provider plugin teaches matbot to talk to one LLM API. matbot comes with adapters for the Anthropic,
OpenAI-compatible and Google Gemini APIs, which between them cover most services. You'd write a new one
for an API that speaks a different format.

An adapter has one job: turn matbot's neutral conversation format into the API's request, and turn the
API's streamed reply back into a stream of matbot events. It does this with `fetch` and server-sent
events alone, never with the vendor's SDK, so it runs the same in Node and in a browser. (See
[The ideas behind matbot](IDEAS.md#4-the-same-code-runs-in-node-and-in-the-browser).)
`@matatbread/matbot-plugin-api/providers-base` has the shared pieces: an SSE parser (`parseSSE`) and HTTP
helpers.

This page is for plugin authors. The plugin contract is in [DEVELOPING.md](DEVELOPING.md); the design is
in [design/providers.md](design/providers.md).

---

## Step 1: The adapter

A plugin contributes a **single** adapter, through its `provider` factory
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

`complete` is called once per model call. It receives the conversation, the profile's configuration
(endpoint, model, credentials already resolved by the vault, and `parameters`), the tools on offer, and
an abort signal. It yields events as the reply streams in, and finishes with `done`.
[`CompletionEvent` variants](#completionevent-variants) below lists them all.

## Step 2: How users select it

Users pick a provider by name in `matbot.yaml`. Each named block sets `module`, `endpoint`, `model` and
`credentials`, and `module` is the name of the package exporting your spec:

```yaml
providers:
  mine:
    module: '@you/matbot-provider-mine'
    endpoint: https://api.example.com
    model: example-large
    credentials:
      apiKey: ${EXAMPLE_API_KEY}
```

A block holding only `alias: <profile>` is a stable name for a role, run on that profile. Your adapter is
given the profile's config, but the messages it produces record the alias. That has one consequence for
adapters: an alias keeps its name even when the profile behind it changes. So an adapter that should
trust round-trip state only from "the same provider" records the model in its own `ProviderMeta` slice,
and compares that (as the Google adapter does for its thought signatures).

## Step 3: Report failures usefully

**Classify your failures**, so a caller can tell "overloaded, try later" from "bad key". (matbot never
retries on its own; it reports, and the caller decides.) Throw `await responseError('MyProvider', res)`
(`@matatbread/matbot-plugin-api/providers-base`) for a non-ok response: it keeps the status and body in the
message and sets the `FailureClass` the status implies. An error the endpoint sends in the stream after
its 200 has no status to go by: classify it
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

### When a reply is cut off

**`truncated` means the response was cut short, and the model didn't choose to stop.** `max-tokens` is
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

Some providers hand back an opaque token that must be sent back **exactly as it was** when a tool call is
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
