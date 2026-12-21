import type { ProviderAdapter, ProviderConfig, Message, Tool, CompletionEvent, HealthStatus } from '@matatbread/matbot-plugin-api';
import { failureForStatus, withFailure } from '@matatbread/matbot-plugin-api';
import { parseSSE, responseError } from '@matatbread/matbot-plugin-api/providers-base';
import { toOAIMessages, toOAITools } from './convert.js';

const DEFAULT_ENDPOINT   = 'https://api.openai.com/v1/chat/completions';
const DEFAULT_MAX_TOKENS = 4096;

// OpenAI renamed `max_tokens` → `max_completion_tokens` for its newer models. The two are mutually
// exclusive — OpenAI returns 400 if both are present — and the o-series / gpt-5 / 4o models reject
// the legacy name outright. The rest of the compat ecosystem (DeepSeek, vLLM, llama.cpp, ollama,
// legacy gpt-4/3.5) still wants `max_tokens`; DeepSeek in particular *silently ignores*
// `max_completion_tokens`, leaving the cap unenforced. So the field is chosen per model, with an
// explicit `tokenLimitParam` override for names this heuristic can't anticipate.
function tokenLimitParam(config: ProviderConfig): 'max_tokens' | 'max_completion_tokens' {
  const override = config.parameters?.['tokenLimitParam'];
  if (override === 'max_tokens' || override === 'max_completion_tokens') return override;
  const m = config.model.toLowerCase();
  return /^o\d/.test(m) || m.startsWith('gpt-5') || m.includes('4o')
    ? 'max_completion_tokens'
    : 'max_tokens';
}

interface OAIDelta {
  role?:               string;
  content?:            string | null;
  reasoning_content?:  string | null;
  tool_calls?:  Array<{
    index:    number;
    id?:      string;
    function?: { name?: string; arguments?: string };
    // Gemini 3's OpenAI-compat surface hangs a "thought signature" here that must be echoed back on
    // replay or the next request 400s. Absent on every other OpenAI-compatible provider.
    extra_content?: { google?: { thought_signature?: string } };
  }>;
}

interface OAIChunk {
  choices?: Array<{ delta?: OAIDelta; finish_reason?: string | null }>;
  // Only the fields this adapter normalises are named. The index signature is not decoration: an
  // endpoint sends more than this (reasoning splits, `prompt_cache_hit_tokens`/`_miss_tokens`,
  // `service_tier`, `total_tokens`), it varies by model and host, and all of it is passed through
  // verbatim as `reported` rather than being narrowed away here.
  usage?:   { prompt_tokens?: number; completion_tokens?: number;
              prompt_tokens_details?: { cached_tokens?: number };
              [key: string]: unknown };
  // An endpoint that fails after its 200 (OpenRouter does, mid-stream) says so in a chunk of its own.
  error?:   { message?: string; code?: number | string; type?: string };
}

export class OpenAICompatAdapter implements ProviderAdapter {
  readonly name: string;
  private readonly gemini: boolean;

  // `gemini` opts into Google's OpenAI-compat quirks (see convert.ts): round-tripping Gemini 3 thought
  // signatures and eliding signature-less tool calls from foreign history. Off by default so the
  // adapter stays a clean generic OpenAI/DeepSeek/ollama client. The @matatbread/matbot-provider-google
  // variant constructs it with `gemini: true`.
  constructor(name = 'openai-compat', opts: { gemini?: boolean } = {}) {
    this.name   = name;
    this.gemini = opts.gemini ?? false;
  }

  complete(
    messages: Message[],
    config:   ProviderConfig,
    tools:    readonly Tool[],
    signal:   AbortSignal,
  ): AsyncIterable<CompletionEvent> {
    return this.stream(messages, config, tools, signal);
  }

  private async *stream(
    messages: Message[],
    config:   ProviderConfig,
    tools:    readonly Tool[],
    signal:   AbortSignal,
  ): AsyncIterable<CompletionEvent> {
    const endpoint = config.endpoint ?? DEFAULT_ENDPOINT;
    const apiKey   = config.credentials?.['apiKey'] ?? '';
    // Opt-in prompt caching (Anthropic-style breakpoints, e.g. via OpenRouter). Off by default so a
    // plain OpenAI / ollama endpoint never receives `cache_control` it can't parse.
    const cache    = config.parameters?.['promptCache'] === true;
    // Gemini mode (from the provider variant, or an explicit per-config override) turns on Google's
    // OpenAI-compat tool quirks in convert.ts. Capturing signatures is always safe (no other provider
    // emits them); this gate only governs what we send back on replay, so a mid-session switch to a
    // non-Gemini provider renders clean OpenAI wire.
    const geminiMode = this.gemini || config.parameters?.['gemini'] === true;

    const body: Record<string, unknown> = {
      model:    config.model,
      [tokenLimitParam(config)]: config.parameters?.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages:       toOAIMessages(messages, cache, geminiMode, config.model),
      stream:         true,
      stream_options: { include_usage: true },
    };

    const toolDefs = toOAITools(tools, cache);
    if (toolDefs.length > 0) body['tools'] = toolDefs;

    if (config.parameters?.temperature !== undefined) {
      body['temperature'] = config.parameters.temperature;
    }

    // Forward thinking mode & reasoning effort (used by DeepSeek's OpenAI-compat endpoint; harmless
    // for standard OpenAI endpoints which ignore unknown top-level keys).
    if (config.parameters?.thinking) {
      body.thinking = config.parameters.thinking;
    }
    if (config.parameters?.reasoning_effort) {
      body.reasoning_effort = config.parameters.reasoning_effort;
    }

    const res = await fetch(endpoint, {
      method:  'POST',
      headers: {
        'content-type':  'application/json',
        'authorization': `Bearer ${apiKey}`,
        ...(config.credentials?.['organization']
          ? { 'openai-organization': config.credentials?.['organization'] }
          : {}),
      },
      body:   JSON.stringify(body),
      signal,
    });

    if (!res.ok || !res.body) throw await responseError('OpenAI-compat', res);

    // Accumulate streaming tool call arguments and reasoning per index
    const toolAccum    = new Map<number, { id: string; name: string; args: string; sig?: string }>();
    let reasoningAcc = '';
    // Diagnostic state: did the model emit anything, and how did it finish? Used to surface a
    // genuinely empty completion (e.g. an Azure content filter, or a provider returning a bare stop)
    // rather than letting it vanish into a no-reply turn.
    let sawAny     = false;
    let lastFinish: string | null | undefined;
    // Whether the stream reached a finish_reason and was closed off there. The trailing `done` below
    // exists for the case it never does (a dropped connection); without this it fired on EVERY stream,
    // so a healthy completion terminated twice.
    let finished   = false;

    for await (const line of parseSSE(res.body)) {
      let chunk: OAIChunk;
      try { chunk = JSON.parse(line) as OAIChunk; } catch { continue; }

      // Ignored, it ended the turn as an "empty completion" with the endpoint's reason thrown away. A numeric
      // `code` is the HTTP status the failure would have had; a string one is the host's own word, unclassified.
      if (chunk.error) {
        const { message, code } = chunk.error;
        throw withFailure(new Error(`OpenAI-compat stream error: ${message ?? JSON.stringify(chunk.error)}`),
          typeof code === 'number' ? failureForStatus(code) : undefined);
      }

      // Usage (some providers send at end of stream). `prompt_tokens` is the full input including any
      // cache hit; `prompt_tokens_details.cached_tokens` is the cached portion (OpenAI auto-cache,
      // DeepSeek, and Anthropic-via-OpenRouter all report it). Split them so inputTokens is the fresh
      // (full-price) part and cacheReadTokens the discounted part — matching the anthropic adapter.
      if (chunk.usage) {
        const reportedCache = chunk.usage.prompt_tokens_details?.cached_tokens;
        const cached = reportedCache ?? 0;
        const prompt = chunk.usage.prompt_tokens ?? 0;
        yield {
          type:         'usage',
          inputTokens:  Math.max(0, prompt - cached),
          outputTokens: chunk.usage.completion_tokens ?? 0,
          // Presence, not truthiness — a reported 0 says "no cache hit", an absent key says nothing.
          ...(reportedCache !== undefined ? { cacheReadTokens: reportedCache } : {}),
          // The endpoint's own figures, verbatim and unsubtracted. `inputTokens` above is net of the
          // cache hit so it means what anthropic's `input_tokens` means and a mixed-provider turn can
          // be totalled; keeping `prompt_tokens` here is what stops that being destructive — the
          // subtraction can be checked, reversed, or reconciled against the vendor's own dashboard.
          // Reasoning splits, cache hit/miss and service tier ride along the same way.
          reported: { ...chunk.usage },
        };
      }

      const choice = chunk.choices?.[0];
      if (!choice) continue;

      const delta = choice.delta ?? {};

      if (choice.finish_reason) lastFinish = choice.finish_reason;

      if (delta.reasoning_content) {
        sawAny = true;
        reasoningAcc += delta.reasoning_content;
        yield { type: 'thinking', delta: delta.reasoning_content };
      }
      if (delta.content) {
        sawAny = true;
        yield { type: 'text-delta', delta: delta.content };
      }
      if ((delta.tool_calls?.length ?? 0) > 0) sawAny = true;

      for (const tc of delta.tool_calls ?? []) {
        const sig = tc.extra_content?.google?.thought_signature;
        const acc = toolAccum.get(tc.index);
        if (!acc) {
          toolAccum.set(tc.index, {
            id:   tc.id   ?? '',
            name: tc.function?.name ?? '',
            args: tc.function?.arguments ?? '',
            ...(sig ? { sig } : {}),
          });
        } else {
          if (tc.id)                       acc.id   = tc.id;
          if (tc.function?.name)           acc.name = tc.function.name;
          if (tc.function?.arguments)      acc.args += tc.function.arguments;
          if (sig)                         acc.sig  = sig;
        }
      }

      // 'length' is OpenAI's truncation reason (the analogue of Anthropic's max_tokens) — treat
      // it as terminal too, so a tool call cut off mid-arguments is flushed and surfaced here
      // rather than silently dropped to the fallback below.
      if (!finished && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop' || choice.finish_reason === 'length')) {
        if (reasoningAcc) {
          yield { type: 'reasoning-block', reasoning: reasoningAcc };
          reasoningAcc = '';
        }
        // A call whose arguments never parsed was cut off mid-stream (finish_reason 'length' as a
        // rule). Yielded as a tool-call carrying `truncated` rather than thrown: the runner pairs it
        // with an error result instead of executing it, so the model self-corrects on the next round.
        for (const [, call] of toolAccum) {
          try {
            yield { type: 'tool-call', id: call.id, name: call.name, input: JSON.parse(call.args || '{}'),
            ...(call.sig ? { meta: { google: { thoughtSignature: call.sig, model: config.model } } } : {}) };
          } catch {
            yield { type: 'tool-call', id: call.id, name: call.name, input: {},
              truncated: { bytes: call.args.length, stopReason: choice.finish_reason } };
          }
        }
        toolAccum.clear();
        // Separate from the calls above: the RESPONSE was cut short, which is far more often true with
        // no tool call involved at all — prose stopping mid-sentence, previously surfaced nowhere.
        if (choice.finish_reason === 'length') {
          yield { type: 'truncated', reason: 'max-tokens', raw: choice.finish_reason };
        }
        yield { type: 'done' };
        finished = true;
      }
    }

    // Fallback if the stream ended without a finish_reason (e.g. a dropped connection).
    if (reasoningAcc) yield { type: 'reasoning-block', reasoning: reasoningAcc };
    if (toolAccum.size > 0) {
      let cutOff = false;
      for (const [, call] of toolAccum) {
        try {
          yield { type: 'tool-call', id: call.id, name: call.name, input: JSON.parse(call.args || '{}'),
            ...(call.sig ? { meta: { google: { thoughtSignature: call.sig, model: config.model } } } : {}) };
        } catch {
          cutOff = true;
          yield { type: 'tool-call', id: call.id, name: call.name, input: {},
            truncated: { bytes: call.args.length } };
        }
      }
      if (cutOff) yield { type: 'truncated', reason: 'stream-end' };
    }

    if (!sawAny) {
      console.warn(
        `[openai-compat] empty completion: finish_reason=${lastFinish ?? '(none)'}; sent ${messages.length} messages ` +
        `(roles: ${messages.map(m => m.role).join(',')}). A 'content_filter' finish_reason means the endpoint blocked it.`,
      );
    }
    if (!finished) yield { type: 'done' };
  }

  async health(): Promise<HealthStatus> {
    return { status: 'ok' };
  }

  // Every model the key can reach, chat or not: OpenAI's own list includes embeddings, TTS and image
  // models, and nothing in a row says which is which. That is no obstacle to telling whether a name
  // exists, which is what it is mostly asked.
  async models(config: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const apiKey = config.credentials?.['apiKey'];
    // No key, no header: a local server or OpenRouter lists without one, and some refuse an empty bearer.
    const res = await fetch(modelsUrl(config.endpoint ?? DEFAULT_ENDPOINT), {
      headers: {
        ...(apiKey ? { 'authorization': `Bearer ${apiKey}` } : {}),
        ...(config.credentials?.['organization']
          ? { 'openai-organization': config.credentials['organization'] }
          : {}),
      },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) throw await responseError('OpenAI-compat', res);
    const body = await res.json() as { data?: Array<{ id?: unknown }> };
    // Gemini's compat layer says `models/<id>`; the request names the bare id.
    return (body.data ?? []).flatMap(m => typeof m.id === 'string' ? [m.id.replace(/^models\//, '')] : []);
  }
}

// The endpoint is the chat-completions URL itself, so the list is its sibling. One that does not end in
// `/chat/completions` is taken as the API base.
function modelsUrl(endpoint: string): string {
  const u = new URL(endpoint);
  u.pathname = /\/chat\/completions\/?$/.test(u.pathname)
    ? u.pathname.replace(/\/chat\/completions\/?$/, '/models')
    : `${u.pathname.replace(/\/+$/, '')}/models`;
  return u.toString();
}
