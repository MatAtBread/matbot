import type { ProviderAdapter, ProviderConfig, Message, Tool, CompletionEvent, HealthStatus } from '@matatbread/matbot-plugin-api';
import { withFailure, type FailureClass } from '@matatbread/matbot-plugin-api';
import { parseSSE, responseError } from '@matatbread/matbot-plugin-api/providers-base';
import { toAnthropicMessages, toAnthropicSystem, toAnthropicTools, type CacheControl } from './convert.js';

const DEFAULT_ENDPOINT   = 'https://api.anthropic.com';
const ANTHROPIC_VERSION  = '2023-06-01';
const DEFAULT_MAX_TOKENS = 4096;

// Minimal shapes for Anthropic SSE events — enough to drive CompletionEvent
interface AEvent { type: string; [k: string]: unknown }

export class AnthropicAdapter implements ProviderAdapter {
  readonly name = 'anthropic';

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

    // Default to the 1-hour cache TTL: matbot sessions are interactive, and on-disk usage showed the
    // 5-minute default expiring across normal think-time gaps (>5min → ~100% cold miss), which both
    // tanked the cache hit rate and inflated input-token throughput against the (Azure) rate limit.
    // A provider can opt back to the 5-minute default with `parameters.cacheTtl: '5m'`.
    const oneHour = config.parameters?.cacheTtl !== '5m';
    const cache: CacheControl = oneHour ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };

    const body: Record<string, unknown> = {
      model:      config.model,
      max_tokens: config.parameters?.maxTokens ?? DEFAULT_MAX_TOKENS,
      messages:   toAnthropicMessages(messages, cache),
      stream:     true,
    };

    const system = toAnthropicSystem(messages, cache);
    if (system) body['system'] = system;

    const toolDefs = toAnthropicTools(tools, cache);
    if (toolDefs.length > 0) body['tools'] = toolDefs;

    if (config.parameters?.temperature !== undefined) {
      body['temperature'] = config.parameters.temperature;
    }

    // Forward thinking mode & output config into the body (used by DeepSeek's Anthropic-compat
    // endpoint; harmless for Claude, which already accepts `thinking` per the Messages API spec).
    if (config.parameters?.thinking) {
      body.thinking = config.parameters.thinking;
    }
    if (config.parameters?.output_config) {
      body.output_config = config.parameters.output_config;
    }

    const headers: Record<string, string> = {
      'content-type':     'application/json',
      'x-api-key':        apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
    };

    // Enable extended thinking + prompt caching betas if requested
    const betas: string[] = ['prompt-caching-2024-07-31'];
    if (oneHour) betas.push('extended-cache-ttl-2025-04-11');   // required for the 1h cache TTL
    if (config.parameters?.thinking) betas.push('interleaved-thinking-2025-05-14');
    headers['anthropic-beta'] = betas.join(',');

    const res = await fetch(`${endpoint}/v1/messages`, {
      method: 'POST',
      headers,
      body:   JSON.stringify(body),
      signal,
    });

    if (!res.ok || !res.body) throw await responseError('Anthropic', res);

    // Accumulate content block state per index
    const toolInputs      = new Map<number, { id: string; name: string; json: string }>();
    const thinkingBlocks  = new Map<number, { thinking: string; signature: string }>();
    const redactedBlocks  = new Map<number, { data: string }>();
    const unknownBlocks   = new Map<number, { blockType: string; raw: unknown }>();
    let inputTokens = 0;
    let stopReason: string | undefined;
    // tool_use blocks whose argument JSON never parsed — almost always the response being cut off
    // mid-call (max_tokens). Held rather than yielded on sight because `stop_reason` arrives later, on
    // message_delta, and it is what separates "hit the token limit" from "the provider sent malformed
    // JSON". Flushed at message_stop as tool-calls carrying `truncated`, which the runner pairs with an
    // error result instead of executing — a recoverable round, not a dead turn.
    const truncatedTools: Array<{ id: string; name: string; bytes: number }> = [];
    let sawStop = false;

    for await (const line of parseSSE(res.body)) {
      let ev: AEvent;
      try { ev = JSON.parse(line) as AEvent; } catch { continue; }

      switch (ev['type']) {
        case 'message_start': {
          // Guards are on PRESENCE, not truthiness: an endpoint reporting `cache_read_input_tokens: 0`
          // is telling us there was no cache activity, which is not the same fact as not telling us at
          // all (a host that strips the capability looks identical once collapsed). `reported` carries
          // the object verbatim, so nothing here has to decide which it was.
          const usage = (ev['message'] as { usage?: Record<string, unknown> } | undefined)?.usage;
          const num = (k: string): number | undefined =>
            typeof usage?.[k] === 'number' ? usage[k] as number : undefined;
          if (usage !== undefined && num('input_tokens') !== undefined) {
            inputTokens = num('input_tokens')!;
            yield {
              type: 'usage', inputTokens, outputTokens: 0,
              ...(num('cache_read_input_tokens')     !== undefined ? { cacheReadTokens:     num('cache_read_input_tokens')!     } : {}),
              ...(num('cache_creation_input_tokens') !== undefined ? { cacheCreationTokens: num('cache_creation_input_tokens')! } : {}),
              reported: { ...usage },
            };
          }
          break;
        }

        case 'content_block_start': {
          const idx   = ev['index'] as number;
          const block = ev['content_block'] as { type: string; id?: string; name?: string; data?: string; thinking?: string; signature?: string };
          if (block.type === 'tool_use') {
            toolInputs.set(idx, { id: block.id ?? '', name: block.name ?? '', json: '' });
          } else if (block.type === 'thinking') {
            // Providers may deliver the thinking payload inline on the opener rather than as deltas
            // (e.g. some Anthropic-compat gateways). Seed from the opener so we don't discard it.
            thinkingBlocks.set(idx, { thinking: block.thinking ?? '', signature: block.signature ?? '' });
          } else if (block.type === 'redacted_thinking') {
            redactedBlocks.set(idx, { data: block.data ?? '' });
          } else if (block.type !== 'text') {
            unknownBlocks.set(idx, { blockType: block.type, raw: ev['content_block'] });
          }
          break;
        }

        case 'content_block_delta': {
          const idx   = ev['index'] as number;
          const delta = ev['delta'] as { type: string; text?: string; partial_json?: string; thinking?: string; signature?: string };
          if (delta.type === 'text_delta' && delta.text) {
            yield { type: 'text-delta', delta: delta.text };
          } else if (delta.type === 'input_json_delta' && delta.partial_json) {
            const call = toolInputs.get(idx);
            if (call) call.json += delta.partial_json;
          } else if (delta.type === 'thinking_delta' && delta.thinking) {
            yield { type: 'thinking', delta: delta.thinking };
            const tb = thinkingBlocks.get(idx);
            if (tb) tb.thinking += delta.thinking;
          } else if (delta.type === 'signature_delta' && delta.signature) {
            const tb = thinkingBlocks.get(idx);
            if (tb) tb.signature = delta.signature;
          }
          break;
        }

        case 'content_block_stop': {
          const idx  = ev['index'] as number;
          const call = toolInputs.get(idx);
          if (call) {
            try {
              yield { type: 'tool-call', id: call.id, name: call.name, input: JSON.parse(call.json || '{}') };
            } catch {
              truncatedTools.push({ id: call.id, name: call.name, bytes: call.json.length });
            }
            toolInputs.delete(idx);
          }
          const tb = thinkingBlocks.get(idx);
          if (tb) {
            yield { type: 'thinking-block', thinking: tb.thinking, signature: tb.signature };
            thinkingBlocks.delete(idx);
          }
          const rb = redactedBlocks.get(idx);
          if (rb) {
            yield { type: 'redacted-thinking', data: rb.data };
            redactedBlocks.delete(idx);
          }
          const ub = unknownBlocks.get(idx);
          if (ub) {
            yield { type: 'unknown-block', blockType: ub.blockType, raw: ub.raw };
            unknownBlocks.delete(idx);
          }
          break;
        }

        case 'message_delta': {
          const stop = (ev['delta'] as { stop_reason?: string } | undefined)?.stop_reason;
          if (stop) stopReason = stop;
          const usage = ev['usage'] as Record<string, unknown> | undefined;
          if (usage !== undefined && typeof usage['output_tokens'] === 'number') {
            yield { type: 'usage', inputTokens: 0, outputTokens: usage['output_tokens'], reported: { ...usage } };
          }
          break;
        }

        case 'message_stop': {
          // Flush any tool block the stream left open (truncation can end the response before
          // content_block_stop). A complete-but-unclosed block still parses; an incomplete one
          // is recorded as truncated.
          for (const [, call] of toolInputs) {
            try {
              yield { type: 'tool-call', id: call.id, name: call.name, input: JSON.parse(call.json || '{}') };
            } catch {
              truncatedTools.push({ id: call.id, name: call.name, bytes: call.json.length });
            }
          }
          toolInputs.clear();
          sawStop = true;
          for (const t of truncatedTools) {
            yield { type: 'tool-call', id: t.id, name: t.name, input: {},
              truncated: { bytes: t.bytes, ...(stopReason !== undefined ? { stopReason } : {}) } };
          }
          truncatedTools.length = 0;
          // Separate from the calls above: this says the RESPONSE was cut short, which is true far more
          // often with no tool call in it at all (prose stopping mid-sentence). A malformed-JSON call
          // with an ordinary stop_reason is not a truncated response and must not claim to be.
          if (stopReason === 'max_tokens') yield { type: 'truncated', reason: 'max-tokens', raw: stopReason };
          yield { type: 'done' };
          break;
        }

        case 'error': {
          // An error after the 200 — `overloaded_error` is the common one — arrives in the stream, so the
          // status that would have classified it never comes. Its `type` says the same thing.
          const err = ev['error'] as { type?: string; message?: string } | undefined;
          throw withFailure(new Error(`Anthropic stream error: ${err?.message ?? JSON.stringify(ev)}`), streamFailure(err?.type));
        }
      }
    }

    // The stream ended without message_stop — a dropped connection. Anything still open was cut off:
    // flush it the same way rather than losing the blocks silently and returning a turn that merely
    // looks short.
    if (!sawStop) {
      for (const [, call] of toolInputs) {
        try {
          yield { type: 'tool-call', id: call.id, name: call.name, input: JSON.parse(call.json || '{}') };
        } catch {
          truncatedTools.push({ id: call.id, name: call.name, bytes: call.json.length });
        }
      }
      toolInputs.clear();
      for (const t of truncatedTools) {
        yield { type: 'tool-call', id: t.id, name: t.name, input: {}, truncated: { bytes: t.bytes } };
      }
      yield { type: 'truncated', reason: 'stream-end' };
      yield { type: 'done' };
    }
  }

  async health(): Promise<HealthStatus> {
    // Lightweight check — just verify credentials key is present
    return { status: 'ok', latencyMs: 0 };
  }

  async models(config: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const endpoint = config.endpoint ?? DEFAULT_ENDPOINT;
    const ids: string[] = [];
    let after: string | undefined;
    // Bounded: a page cursor an endpoint keeps returning would otherwise loop for ever.
    for (let page = 0; page < 10; page++) {
      const url = new URL(`${endpoint}/v1/models`);
      url.searchParams.set('limit', '1000');
      if (after !== undefined) url.searchParams.set('after_id', after);
      const res = await fetch(url, {
        headers: { 'x-api-key': config.credentials?.['apiKey'] ?? '', 'anthropic-version': ANTHROPIC_VERSION },
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!res.ok) throw await responseError('Anthropic', res);
      const body = await res.json() as { data?: Array<{ id?: unknown }>; has_more?: boolean; last_id?: string };
      for (const m of body.data ?? []) if (typeof m.id === 'string') ids.push(m.id);
      if (body.has_more !== true || body.last_id === undefined) break;
      after = body.last_id;
    }
    return ids;
  }
}

// Anthropic's error `type`s (https://docs.anthropic.com/en/api/errors), by what each means to a caller.
function streamFailure(type: string | undefined): FailureClass | undefined {
  switch (type) {
    case 'overloaded_error': case 'api_error': case 'rate_limit_error': case 'timeout_error':
      return 'unavailable';
    case 'authentication_error': case 'permission_error': case 'billing_error':
      return 'denied';
    case 'invalid_request_error': case 'request_too_large': case 'not_found_error':
      return 'invalid';
    default:
      return undefined;
  }
}
