import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installUsageCarrier } from '@matatbread/matbot-core';
import { createSessionRunner } from '../../../core/src/session-runner.js';
import {
  createSession, installPrincipalCarrier, promptCancelledError, type Session, type Store, type Tool, type ToolRegistry,
  type ProviderAdapter, type ProviderConfig, type CompletionEvent, type PipelineEvent, type Principal, type PromptFn,
  type FormField, type PromptRecord, type Message,
} from '@matatbread/matbot-plugin-api';
import { createAlsPrincipalCarrier } from '../../../host-node/src/principal-als.js';
import { createAlsUsageCarrier } from '../../../host-node/src/usage-als.js';

installPrincipalCarrier(createAlsPrincipalCarrier());
installUsageCarrier(createAlsUsageCarrier());

// Every question a turn asks leaves a `matbot-prompt` marker (#135): what was asked and what came of it,
// carried live as it settles and kept in the session, so a reload still shows it. Only a pick is recorded,
// by its label; what was typed may be a secret.

const principal: Principal = { id: 'tester', type: 'user' };

function memStore(seed: Session): Store<Session> {
  const m = new Map<string, Session>([[seed.id, seed]]);
  return {
    get: async id => m.get(id) ?? null,
    set: async (id, v) => { m.set(id, v); },
    cas: async () => { throw new Error('cas unused'); },
    delete: async () => { throw new Error('delete unused'); },
    query: async () => { throw new Error('query unused'); },
  };
}

function registry(tool: Tool): ToolRegistry {
  return {
    resolve: (name: string) => (name === tool.name ? tool : null),
    list: () => [tool],
    has: (name: string) => name === tool.name,
  } as unknown as ToolRegistry;
}

function callsOnce(name: string): ProviderAdapter {
  let n = 0;
  return {
    name: 'fake',
    async health() { return { ok: true } as never; },
    complete(): AsyncIterable<CompletionEvent> {
      const first = n++ === 0;
      return (async function* () {
        if (first) yield { type: 'tool-call', id: 'c1', name, input: {} };
        else yield { type: 'text-delta', delta: 'done' };
        yield { type: 'done' };
      })();
    },
  };
}

async function run(tool: Tool, prompt: PromptFn | undefined): Promise<{ events: PipelineEvent[]; saved: Session }> {
  const session = createSession();
  const store   = memStore(session);
  const config: ProviderConfig = { name: 'fake', module: 'fake', model: 'fake' };
  const runner = createSessionRunner({
    store,
    resolveProvider: async () => ({ adapter: callsOnce(tool.name), config }),
    tools: registry(tool),
    loadPlugin: async () => { throw new Error('loadPlugin unused'); },
    unloadPlugin: async () => false,
  });
  const view = await runner.open({
    sessionId: session.id, signal: new AbortController().signal,
    content: [{ type: 'text', text: 'go' }], provider: 'fake', principal,
    ...(prompt !== undefined ? { prompt } : {}),
  });
  const events: PipelineEvent[] = [];
  for await (const ev of view.events) { events.push(ev); if (ev.type === 'idle') break; }
  return { events, saved: (await store.get(session.id))! };
}

const records = (messages: Message[]): PromptRecord[] => messages
  .filter(m => m.role === 'marker')
  .flatMap(m => m.content.flatMap(c => c.type === 'marker' && c.creator === 'matbot-prompt' ? [c.data as PromptRecord] : []));

const asker = (fields: (string | FormField)[]): Tool => ({
  name: 'asker',
  description: 'asks',
  inputSchema: { type: 'object', properties: {} },
  executor: { async *execute(_input, ctx) {
    for (const f of fields) {
      try { await (typeof f === 'string' ? ctx.prompt(f) : ctx.prompt(f)); } catch { /* recorded either way */ }
    }
    yield { type: 'result', value: 'asked' };
  } },
});

test('a pick is recorded by its label, typed answers without their value', { timeout: 15000 }, async () => {
  const answers: Record<string, string> = { colour: 'r', ok: 'yes', key: 'hunter2', free: 'a secret' };
  const prompt = ((p: string | FormField) => Promise.resolve(answers[typeof p === 'string' ? 'free' : p.name] ?? '')) as PromptFn;
  const { events, saved } = await run(asker([
    { name: 'colour', label: 'Pick a colour', type: 'select', options: [{ value: 'r', label: 'Red' }, { value: 'g', label: 'Green' }] },
    { name: 'ok',     label: 'Go on?',        type: 'confirm' },
    { name: 'key',    label: 'API key',       type: 'password' },
    'What is your secret?',
  ]), prompt);

  assert.deepEqual(records(saved.messages), [
    { question: 'Pick a colour', outcome: 'answered', answer: 'Red' },
    { question: 'Go on?', outcome: 'answered', answer: 'Yes' },
    { question: 'API key', outcome: 'answered' },
    { question: 'What is your secret?', outcome: 'answered' },
  ]);
  assert.doesNotMatch(JSON.stringify(saved), /hunter2|a secret/, 'nothing typed reaches the store');

  // Carried live, as each settles — ahead of the tool's end, not held to the round's.
  const firstMarker = events.findIndex(e => e.type === 'marker');
  const toolEnd     = events.findIndex(e => e.type === 'tool:end');
  assert.ok(firstMarker >= 0 && firstMarker < toolEnd, 'the marker is carried before the call ends');
  const live = events.flatMap(e => e.type === 'marker' ? e.content : []);
  assert.equal(live.length, 4, 'each carried once');
});

test('an axes answer is recorded as its labels, the answering axis first', { timeout: 15000 }, async () => {
  const prompt = (() => Promise.resolve('0|session|allow')) as unknown as PromptFn;
  const { saved } = await run(asker([{
    name: 'gate', label: 'Remove it?', type: 'select', options: [],
    axes: [
      { name: 'subject',  options: [{ value: '0', label: '"abc"' }] },
      { name: 'lifetime', options: [{ value: 'once', label: 'this time' }, { value: 'session', label: 'for this session' }] },
      { name: 'effect', submit: true, options: [{ value: 'allow', label: 'Allow' }, { value: 'deny', label: 'Deny' }] },
    ],
  }]), prompt);
  assert.deepEqual(records(saved.messages), [{ question: 'Remove it?', outcome: 'answered', answer: 'Allow ("abc", for this session)' }]);
});

test('a cancelled question is recorded as cancelled', { timeout: 15000 }, async () => {
  const prompt = (() => Promise.reject(promptCancelledError())) as unknown as PromptFn;
  const { saved } = await run(asker([{ name: 'ok', label: 'Go on?', type: 'confirm' }]), prompt);
  assert.deepEqual(records(saved.messages), [{ question: 'Go on?', outcome: 'cancelled' }]);
});

test('a gate nobody could answer is recorded with what its fallback decided', { timeout: 15000 }, async () => {
  const gated: Tool = {
    name: 'gated',
    description: 'gated',
    inputSchema: { type: 'object', properties: {} },
    executor: { async *execute(_input, ctx) {
      const d = await ctx.gate({ gate: 'gated.thing', subject: { thing: 'x' }, label: 'Do the thing?', fallback: false } as never);
      yield { type: 'result', value: d.allowed ? 'did' : 'did not' };
    } },
  };
  const { saved } = await run(gated, undefined);
  assert.deepEqual(records(saved.messages), [{ question: 'Do the thing?', outcome: 'unattended', allowed: false, gate: 'gated.thing' }]);
});

test('a gate a person answers is recorded once, by the answer they picked', { timeout: 15000 }, async () => {
  const gated: Tool = {
    name: 'gated',
    description: 'gated',
    inputSchema: { type: 'object', properties: {} },
    executor: { async *execute(_input, ctx) {
      const d = await ctx.gate({ gate: 'gated.thing', subject: { thing: 'x' }, label: 'Do the thing?', fallback: false, lifetimes: [] } as never);
      yield { type: 'result', value: d.allowed ? 'did' : 'did not' };
    } },
  };
  // No policy registered, so the plain confirm of `askPermissionGate` asks it.
  const prompt = (() => Promise.resolve('yes')) as unknown as PromptFn;
  const { saved } = await run(gated, prompt);
  assert.deepEqual(records(saved.messages), [{ question: 'Do the thing?', outcome: 'answered', answer: 'Yes' }]);
});
