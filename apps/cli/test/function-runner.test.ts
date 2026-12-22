import { test } from 'node:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import { buildAsyncFn, runFunction, parsePackage, buildPackageFn, exportFn, type CompileHost } from '@matatbread/matbot-function-tools';
import {
  invokeTool, FUNCTION_MEMORY, type FunctionRunner, type MatbotMachine, type Tool, type ToolContext, type ToolEvent,
} from '@matatbread/matbot-plugin-api';
import { createVmFunctionRunner } from '@matatbread/matbot-function-runner-node';

// 18da1564 (2026-09-15) froze every session for 260s on a model-authored `while` whose step never advanced,
// and #123 did it again with the loop after an await, which the in-process runner could not bound. The
// node runner now runs each call in a worker of its own. These pin that such work is stopped wherever it
// loops, that the daemon's own loop never waits on it, and the abort wiring.

const stripper = { strip: (s: string) => stripTypeScriptTypes(s) };
const runner = createVmFunctionRunner(2000);
// Only for a body that must be stopped: under load a worker can miss 200ms of heartbeats while doing nothing wrong.
const strict = createVmFunctionRunner(200);
const LIMIT = /did not get back to its event loop/;

function machineWith(tools: Tool[] = []): MatbotMachine {
  const reg = new Map(tools.map(t => [t.name, t]));
  return {
    tools: {
      list: () => [...reg.values()],
      resolve: (n: string) => reg.get(n) ?? null,
      register: (t: Tool) => { reg.set(t.name, t); },
      remove: (n: string) => reg.delete(n),
    },
  } as unknown as MatbotMachine;
}

const ctxFor = (signal: AbortSignal = new AbortController().signal): ToolContext => ({
  callId: 'c1', session: { id: 's1' }, signal,
  prompt: () => Promise.reject(new Error('non-interactive')),
}) as unknown as ToolContext;

async function last(events: AsyncIterable<ToolEvent>): Promise<ToolEvent | undefined> {
  let final: ToolEvent | undefined;
  for await (const ev of events) final = ev;
  return final;
}

const bounded = { TypeScriptStripper: stripper, FunctionRunner: runner };
const lambda = (src: string, host: CompileHost = bounded) => buildAsyncFn(host, src, ['args']);
const strictly = { TypeScriptStripper: stripper, FunctionRunner: strict };

function pingTool(): Tool & { calls: () => number } {
  let calls = 0;
  return {
    name: 'ping', description: '', inputSchema: { type: 'object' },
    executor: { async *execute() { calls++; yield { type: 'result', value: calls }; } },
    calls: () => calls,
  };
}
const message = (ev: ToolEvent | undefined): string => (ev?.type === 'error' ? ev.message : `not an error: ${JSON.stringify(ev)}`);

// How often this thread's own loop turned while `work` ran: the daemon is what must not wait on a body.
async function ticksDuring(work: Promise<unknown>): Promise<number> {
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  try { await work; } finally { clearInterval(timer); }
  return ticks;
}

for (const [where, src] of [
  ['before its first await', '(args: {}): Promise<number> { let d = 1; while (d > 0) { d = d; } return d; }'],
  // #123: the in-process runner bounded only the stretch up to the first await, and this froze everything.
  ['after an await', '(args: {}): Promise<number> { await tool.ping({}); let d = 1; while (d > 0) { d = d; } return d; }'],
] as const) {
  test(`a loop that never yields ${where} is stopped at the limit, and the daemon never waits on it`, async () => {
    const fn = await lambda(src, strictly);
    const started = Date.now();
    let ev: ToolEvent | undefined;
    const ticks = await ticksDuring((async () => { ev = await last(runFunction(machineWith([pingTool()]), ctxFor(), fn, [{}])); })());
    assert.match(message(ev), LIMIT);
    // Generous: a worker may still be starting under a loaded test run. Unbounded, it would never end.
    assert.ok(Date.now() - started < 5000, `stopped near the limit, not left to run (${Date.now() - started}ms)`);
    assert.ok(ticks >= 10, `this thread's loop kept turning while the body looped (${ticks} ticks)`);
  });
}

test('a body keeps the globals it had, and its input is its own data', async () => {
  const fn = await lambda("(args: { xs: number[] }): Promise<string> { const u = new URL('https://x.test/a?b=1'); await new Promise<void>(r => queueMicrotask(r)); return [typeof fetch, u.searchParams.get('b'), new TextEncoder().encode('hi').length, args.xs instanceof Array, await tool.ping({})].join(','); }");
  assert.deepEqual(await last(runFunction(machineWith([pingTool()]), ctxFor(), fn, [{ xs: [1] }])), { type: 'result', value: 'function,1,2,true,1' });
});

test('awaiting is not work: a call slower than the limit completes', async () => {
  const second = { TypeScriptStripper: stripper, FunctionRunner: createVmFunctionRunner(1000) };
  const ev = await last(runFunction(machineWith(), ctxFor(), await lambda("(args: {}): Promise<string> { await new Promise(r => setTimeout(r, 1500)); return 'slow but fine'; }", second), [{}]));
  assert.deepEqual(ev, { type: 'result', value: 'slow but fine' });
});

test('a package export is bounded too, being run in the worker', async () => {
  const spin = 'export function spin(args: {}): number { for (;;) {} }';
  const spinning = await buildPackageFn(strictly, spin, parsePackage('P', spin));
  assert.match(message(await last(runFunction(machineWith(), ctxFor(), exportFn(spinning, 'spin'), [{}]))), LIMIT);

  const ok = 'function double(n: number): number { return n * 2; }\nexport function twice(args: { n: number }): number { return double(args.n); }';
  const working = await buildPackageFn(bounded, ok, parsePackage('P', ok));
  assert.deepEqual(await last(runFunction(machineWith(), ctxFor(), exportFn(working, 'twice'), [{ n: 21 }])), { type: 'result', value: 42 });
});

test('a run started inside another runs in its worker, and a loop there stops both', async () => {
  const none = { importModule: (): Promise<never> => Promise.reject(new Error('no loader')) };
  const inner = () => runner.compile('(async function () { return 7; })')(none);
  assert.equal(await runner.compile('(async function (inner) { return inner(); })')(none, inner), 7);
  const spinning = () => runner.compile('(async function () { for (;;) {} })')(none);
  await assert.rejects(runner.compile('(async function (inner) { return inner(); })')(none, spinning), LIMIT);
  assert.equal(await runner.compile('(async function (a, b) { return a + b; })')(none, 2, 3), 5,
               'the runner is usable after a stopped run');
});

test('with no runner the body runs directly, as it did before', async () => {
  const fn = await buildAsyncFn({ TypeScriptStripper: stripper }, "(args: {}): Promise<string> { return 'direct'; }", ['args']);
  assert.deepEqual(await last(runFunction(machineWith(), ctxFor(), fn, [{}])), { type: 'result', value: 'direct' });
});

test('a body compiles under the runner current at each call, and only again when it changes', async () => {
  const compiled: string[] = [];
  const tagging = (tag: string): FunctionRunner => ({
    compile(source) {
      compiled.push(tag);
      // A runner is handed a TypeScript EXPRESSION and erasure is part of running it — so even a spy
      // does both, and needs no wrapper of its own to do either.
      const fn = (new Function(`return ${stripTypeScriptTypes(source)};`) as () => (...a: unknown[]) => Promise<unknown>)();
      return async (_importModule, ...a) => `${tag}:${String(await fn(...a))}`;
    },
  });
  const host: CompileHost = { TypeScriptStripper: stripper, FunctionRunner: tagging('A') };
  const fn = await buildAsyncFn(host, "(args: {}): Promise<string> { return 'ok'; }", ['args']);
  const call = async (): Promise<unknown> => {
    const ev = await last(runFunction(machineWith(), ctxFor(), fn, [{}]));
    return ev?.type === 'result' ? ev.value : ev;
  };
  assert.deepEqual(compiled, ['A'], 'compiled at build, so a syntax error is reported then');
  assert.equal(await call(), 'A:ok');
  assert.deepEqual(compiled, ['A'], 'not recompiled while the runner is unchanged');
  Object.assign(host, { FunctionRunner: tagging('B') });
  assert.equal(await call(), 'B:ok');
  Object.assign(host, { FunctionRunner: undefined });
  assert.equal(await call(), 'ok', 'a runner withdrawn is not kept on by a function compiled under it');
  assert.deepEqual(compiled, ['A', 'B']);
});

test('aborting ends the call, and stops the body with it', async () => {
  const ping = pingTool();
  const ac = new AbortController();
  const fn = await lambda('(args: {}): Promise<void> { for (;;) { await tool.ping({}); await new Promise(r => setTimeout(r, 5)); } }');
  setTimeout(() => ac.abort(), 50);
  const started = Date.now();
  assert.match(message(await last(runFunction(machineWith([ping]), ctxFor(ac.signal), fn, [{}]))), /Cancelled/);
  // Unaborted it never returns, so the bound need only be finite.
  assert.ok(Date.now() - started < 5000, 'returned promptly after the abort');
  const atAbort = ping.calls();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(ping.calls(), atAbort, 'no tool was started after the abort');
});

test('a tool call on a cancelled call is refused before the tool starts', async () => {
  let started = false;
  const probe: Tool = {
    name: 'probe', description: '', inputSchema: { type: 'object' },
    executor: { async *execute() { started = true; yield { type: 'result', value: 1 }; } },
  };
  const ac = new AbortController();
  ac.abort();
  assert.throws(() => invokeTool(machineWith([probe]), 'probe', {}, { session: { id: 's1' } as never, signal: ac.signal }), /was not started: the call was cancelled/);
  assert.equal(started, false);
});

test('a stopped run is logged, naming the tool, session, call and definition; an ordinary failure is not', async (t) => {
  // The error reaches only the caller. Without this line the process log shows nothing, and a runaway
  // that froze every session is found only by reading one session's activity spans.
  const warn = t.mock.method(console, 'warn', () => { /* captured */ });
  const src = '(args: {}): Promise<number> { let d = 1; while (d > 0) { d = d; } return d; }';
  assert.match(message(await last(runFunction(machineWith(), ctxFor(), await lambda(src, strictly), [{}], { tool: 'tool_function lambda', source: src }))), LIMIT);
  assert.equal(warn.mock.callCount(), 1);
  const line = String(warn.mock.calls[0]?.arguments[0]);
  for (const part of ['[function-tools] stopped tool_function lambda', 'session s1', 'call c1', 'Stopped after', '(args: {}): Promise<number>']) {
    assert.ok(line.includes(part), `the log line should name ${part}: ${line}`);
  }

  const failing = await lambda("(args: {}): Promise<number> { throw new Error('ordinary'); }");
  assert.match(message(await last(runFunction(machineWith(), ctxFor(), failing, [{}], { tool: 'x', source: 'y' }))), /ordinary/);
  assert.equal(warn.mock.callCount(), 1, 'an ordinary failure is left to the caller');
});

test('a body that outgrows its memory bound is stopped with FUNCTION_MEMORY, and the process is untouched', async () => {
  const small = createVmFunctionRunner(5000, { memoryMb: 64 });
  try {
    const grow = small.compile('(async function () { const xs = []; for (let i = 0; ; i++) { xs.push(new Array(10000).fill(i)); if (i % 100 === 0) await null; } })');
    await assert.rejects(grow({ importModule: () => Promise.reject(new Error('no loader')) }),
      (e: Error & { code?: string }) => e.code === FUNCTION_MEMORY && /more than 64MB/.test(e.message));
  } finally { small.close(); }
});

test("each request a body makes is served in its own call's async context, however calls interleave", async () => {
  // What carries the principal and the turn's accounting: a tool call must run as the call that made it,
  // never as whatever context the message happened to arrive in.
  const who = new AsyncLocalStorage<string>();
  const seen: string[] = [];
  const whoami: Tool = {
    name: 'whoami', description: '', inputSchema: { type: 'object' },
    executor: { async *execute() { await new Promise(r => setTimeout(r, 5)); seen.push(who.getStore() ?? 'nobody'); yield { type: 'result', value: who.getStore() ?? 'nobody' }; } },
  };
  const fn = await lambda("(args: {}): Promise<string[]> { const out: string[] = []; for (let i = 0; i < 3; i++) out.push(await tool.whoami({})); return out; }");
  const call = (p: string) => who.run(p, () => last(runFunction(machineWith([whoami]), ctxFor(), fn, [{}])));
  const [a, b] = await Promise.all([call('alice'), call('bob')]);
  assert.deepEqual(a, { type: 'result', value: ['alice', 'alice', 'alice'] });
  assert.deepEqual(b, { type: 'result', value: ['bob', 'bob', 'bob'] });
  assert.equal(seen.length, 6);
});

test('a body started by a body shares its worker; the next call gets a fresh one', async () => {
  const none = { importModule: (): Promise<never> => Promise.reject(new Error('no loader')) };
  // A change to a built-in is visible exactly where the worker is shared.
  const mark = runner.compile("(async function (inner) { Object.defineProperty(Array.prototype, 'probe$', { value: 1, configurable: true }); return inner(); })");
  const look = () => runner.compile("(async function () { return typeof [].probe$; })")(none);
  assert.equal(await mark(none, look), 'number', 'the nested body ran beside its caller');
  assert.equal(await look(), 'undefined', 'nothing a call leaves behind reaches the next');
  assert.equal(typeof ([] as unknown as { probe$?: unknown }).probe$, 'undefined', 'nor this thread');
});
