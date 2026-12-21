import type { ProviderAdapter, ProviderConfig, Message, Tool, CompletionEvent, HealthStatus } from '@matatbread/matbot-plugin-api';
import { failureForStatus, withFailure, type FailureClass } from '@matatbread/matbot-plugin-api';
import { parseSSE, responseError } from '@matatbread/matbot-plugin-api/providers-base';
import { toGeminiContents, toGeminiSystem, toGeminiTools, type GeminiPart } from './convert.js';

const DEFAULT_ENDPOINT   = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_MAX_TOKENS = 4096;

// Compose the streaming request URL from the config's own fields. Native Gemini puts the model in the
// URL path (unlike the anthropic/openai wire, which carry it in the body), so the model IS interpolated
// here — from `config.model`, never a placeholder in the endpoint string. The API key is sent in the
// `x-goog-api-key` header (from `credentials.apiKey`), never the query string, so it stays out of logs.
// Accepts either a base (…/v1beta) or a full/templated native URL (…/models/{model}:generateContent?…).
function buildUrl(endpoint: string, model: string): string {
  const u = new URL(endpoint);
  u.search = '';                                               // key & any query dropped; key → header
  let path = u.pathname.replace(/\{model(_id)?\}/g, model);    // honour a templated model placeholder
  if (path.includes(':')) {
    path = path.replace(/:(stream)?generateContent\b/i, ':streamGenerateContent');  // force streaming
  } else {
    path = `${path.replace(/\/+$/, '')}/models/${model}:streamGenerateContent`;      // base → full path
  }
  u.pathname = path;
  u.searchParams.set('alt', 'sse');
  return u.toString();
}

interface GeminiChunk {
  candidates?: Array<{ content?: { role?: string; parts?: GeminiPart[] }; finishReason?: string }>;
  // Named fields are the ones normalised below; the rest (`totalTokenCount`, the per-modality
  // `promptTokensDetails` breakdown, `toolUsePromptTokenCount`) arrive too and are passed through
  // verbatim as `reported` rather than narrowed away.
  usageMetadata?: {
    promptTokenCount?:        number;
    candidatesTokenCount?:    number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?:      number;
    [key: string]:            unknown;
  };
  error?: { message?: string; status?: string; code?: number };
}

export class GoogleAdapter implements ProviderAdapter {
  readonly name = 'google-gemini';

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

    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: config.parameters?.maxTokens ?? DEFAULT_MAX_TOKENS,
    };
    if (config.parameters?.temperature !== undefined) generationConfig['temperature'] = config.parameters.temperature;
    // Gemini 3 returns thought signatures on function calls regardless; `thinking` only opts into
    // streaming the thought *text* back (stored as a signed thinking block for same-provider replay).
    if (config.parameters?.['thinking']) generationConfig['thinkingConfig'] = { includeThoughts: true };

    const body: Record<string, unknown> = {
      contents:         toGeminiContents(messages, { name: config.name, model: config.model }),
      generationConfig,
    };
    const system = toGeminiSystem(messages);
    if (system) body['systemInstruction'] = system;
    const toolDefs = toGeminiTools(tools);
    if (toolDefs.length > 0) body['tools'] = toolDefs;

    const res = await fetch(buildUrl(endpoint, config.model), {
      method:  'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body:    JSON.stringify(body),
      signal,
    });

    if (!res.ok || !res.body) throw await responseError('Google', res);

    // Gemini streams `text` deltas across chunks but delivers each `functionCall` complete in one part,
    // so tool calls are yielded on sight. Thought text is accumulated into a single signed block flushed
    // at the end. usageMetadata is cumulative and repeats per chunk, so only the final tally is emitted
    // (the runner sums usage events — emitting each would over-count).
    let thinkingAcc = '';
    let thinkingSig = '';
    let lastUsage: GeminiChunk['usageMetadata'];
    let sawAny     = false;
    let lastFinish: string | undefined;

    for await (const line of parseSSE(res.body)) {
      let chunk: GeminiChunk;
      try { chunk = JSON.parse(line) as GeminiChunk; } catch { continue; }

      if (chunk.error) {
        throw withFailure(new Error(`Google stream error: ${chunk.error.message ?? chunk.error.status ?? 'unknown'}`),
          streamFailure(chunk.error.status) ?? (chunk.error.code !== undefined ? failureForStatus(chunk.error.code) : undefined));
      }
      if (chunk.usageMetadata) lastUsage = chunk.usageMetadata;

      const cand = chunk.candidates?.[0];
      if (cand?.finishReason) lastFinish = cand.finishReason;

      for (const part of cand?.content?.parts ?? []) {
        if (part.functionCall) {
          sawAny = true;
          const sig = part.thoughtSignature;
          yield {
            type:  'tool-call',
            id:    part.functionCall.id ?? `call_${crypto.randomUUID()}`,
            name:  part.functionCall.name,
            input: part.functionCall.args ?? {},
            ...(sig !== undefined ? { meta: { google: { thoughtSignature: sig, model: config.model } } } : {}),
          };
        } else if (part.thought === true && part.text) {
          sawAny = true;
          thinkingAcc += part.text;
          if (part.thoughtSignature) thinkingSig = part.thoughtSignature;
          yield { type: 'thinking', delta: part.text };
        } else if (part.text) {
          sawAny = true;
          yield { type: 'text-delta', delta: part.text };
        }
      }
    }

    if (thinkingAcc) yield { type: 'thinking-block', thinking: thinkingAcc, signature: thinkingSig, meta: { google: { model: config.model } } };

    if (lastUsage) {
      const prompt = lastUsage.promptTokenCount ?? 0;
      const cached = lastUsage.cachedContentTokenCount ?? 0;
      yield {
        type:         'usage',
        inputTokens:  Math.max(0, prompt - cached),
        // Thinking tokens are billed as output, so they belong in the comparable figure — but folding
        // them in is destructive on its own, since they are a distinct billing category at a distinct
        // rate. `reported` keeps `thoughtsTokenCount` separate, so the split survives the fold.
        outputTokens: (lastUsage.candidatesTokenCount ?? 0) + (lastUsage.thoughtsTokenCount ?? 0),
        // Presence, not truthiness — a reported 0 says "no cached content", an absent key says nothing.
        ...(lastUsage.cachedContentTokenCount !== undefined ? { cacheReadTokens: lastUsage.cachedContentTokenCount } : {}),
        reported: { ...lastUsage },
      };
    }

    if (!sawAny) {
      console.warn(
        `[google] empty completion: finishReason=${lastFinish ?? '(none)'}; sent ${messages.length} messages ` +
        `(roles: ${messages.map(m => m.role).join(',')}). A 'SAFETY'/'RECITATION' finishReason means the endpoint blocked it.`,
      );
    }

    // The response was cut short rather than finished. No tool-call counterpart here: Gemini delivers
    // each functionCall complete in one part with `args` already an object, so an argument list cannot
    // be severed mid-stream the way the Anthropic/OpenAI string-accumulated shapes can — a truncated
    // Gemini response simply lacks the part.
    if (lastFinish === 'MAX_TOKENS') yield { type: 'truncated', reason: 'max-tokens', raw: lastFinish };

    yield { type: 'done' };
  }

  async health(): Promise<HealthStatus> {
    return { status: 'ok' };
  }

  async models(config: ProviderConfig, signal?: AbortSignal): Promise<string[]> {
    const ids: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 10; page++) {
      const url = modelsUrl(config.endpoint ?? DEFAULT_ENDPOINT);
      url.searchParams.set('pageSize', '1000');
      if (token !== undefined) url.searchParams.set('pageToken', token);
      const res = await fetch(url, {
        headers: { 'x-goog-api-key': config.credentials?.['apiKey'] ?? '' },
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!res.ok) throw await responseError('Google', res);
      const body = await res.json() as { models?: Array<{ name?: unknown; supportedGenerationMethods?: unknown }>; nextPageToken?: string };
      for (const m of body.models ?? []) {
        if (typeof m.name !== 'string') continue;
        // Embedding and token-counting models are listed beside the generative ones.
        const methods = m.supportedGenerationMethods;
        if (Array.isArray(methods) && !methods.includes('generateContent')) continue;
        ids.push(m.name.replace(/^models\//, ''));
      }
      if (!body.nextPageToken) break;
      token = body.nextPageToken;
    }
    return ids;
  }
}

// The API base, from either form `buildUrl` accepts: a base, or a full native URL naming a model.
function modelsUrl(endpoint: string): URL {
  const u = new URL(endpoint);
  u.search = '';
  u.pathname = `${u.pathname.replace(/\/models\/.*$/, '').replace(/\/+$/, '')}/models`;
  return u;
}

// The canonical status a Gemini error carries in the stream, after the 200 that would have classified it.
function streamFailure(status: string | undefined): FailureClass | undefined {
  switch (status) {
    case 'UNAVAILABLE': case 'RESOURCE_EXHAUSTED': case 'DEADLINE_EXCEEDED': case 'INTERNAL': case 'ABORTED':
      return 'unavailable';
    case 'PERMISSION_DENIED': case 'UNAUTHENTICATED':
      return 'denied';
    case 'INVALID_ARGUMENT': case 'FAILED_PRECONDITION': case 'NOT_FOUND': case 'OUT_OF_RANGE': case 'UNIMPLEMENTED':
      return 'invalid';
    default:
      return undefined;
  }
}
