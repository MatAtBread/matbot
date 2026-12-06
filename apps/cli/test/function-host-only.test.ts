import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeToolBox } from '../../../plugin-api/src/index.ts';
import type { MatbotMachine, Tool, InvokeToolOptions } from '../../../plugin-api/src/index.ts';
import { createModuleWrapperRegistry, createVmFunctionRunner } from '@matatbread/matbot-function-runner-node';

// The runner's one hole: shadowing `process` and `globalThis` by NAME left every function's `.constructor`
// — a property, not a name — compiling strings in the global scope, where the real ones are. So the
// constructors (and `process.getBuiltinModule`) now refuse a body however it reaches them, while host code
// — including a granted package's — keeps them exactly as they were. All of it holds in the body's worker;
// the main thread runs no body code, so its constructors are never in question.

const wrappers = createModuleWrapperRegistry(s => s);
const runner = createVmFunctionRunner(2000, { wrappers: wrappers.list });
const caller = { fn: 'probe', who: 'probe', gate: () => Promise.reject(new Error('unused')), snapshot: () => Promise.reject(new Error('unused')) };
const noLoader = { importModule: (): Promise<never> => Promise.reject(new Error('no loader in this test')) };
const loader = { importModule: (spec: string) => runner.import!(spec, caller) };
const REFUSED = /is not available to a function body/;
const body = (src: string) => runner.compile(`(async function (a, b) { ${src} })`);

test('every route to a function constructor is refused to a body', async () => {
  for (const src of [
    `return console.log.constructor('return 1')();`,
    `return Function('return 1')();`,
    `return new Function('return 1')();`,
    `return (async () => {}).constructor('return 1')();`,
    `return Reflect.construct(Object.getPrototypeOf(function* () {}).constructor, ['yield 1']);`,
    `return Object.getPrototypeOf(async function* () {}).constructor('yield 1');`,
    `return ['return 1'].map(Function)[0]();`,
    `await null; await new Promise(r => setTimeout(r, 1)); return console.log.constructor('return 1')();`,
    `return new Promise((res, rej) => setTimeout(() => { try { res(console.log.constructor('return 1')()); } catch (e) { rej(e); } }, 1));`,
    `return Promise.resolve('return 1').then(Function).then(g => g());`,
    // Named as anything at all, a function the body declares is body code.
    `function hostCall() { return console.log.constructor('return 1')(); } return hostCall();`,
    // Tampering with the stack it is judged by makes it unreadable, which is refused.
    `Error.stackTraceLimit = 0; return console.log.constructor('return 1')();`,
    `Error.prepareStackTrace = () => []; return console.log.constructor('return 1')();`,
  ]) {
    await assert.rejects(body(src)(noLoader), REFUSED, src);
  }
});

test("a body's function is still the body's when host code calls it later", async () => {
  // Read by the host as it copies the result out — after the body returned, by the runner's own code.
  await assert.rejects(body(`return { get x() { return console.log.constructor('return 1')(); } };`)(noLoader), REFUSED);
  // A listener on something the body was handed, fired by the host when the call's signal aborts. The timer
  // is what keeps the body's worker alive after it returns: with nothing left to run, a worker exits.
  const ac = new AbortController();
  const seen: unknown[] = [];
  let heard: () => void = () => {};
  const reported = new Promise<void>(r => { heard = r; });
  await body(`setTimeout(() => {}, 2000); a.addEventListener('abort', () => { try { console.log.constructor('return 1')(); } catch (e) { b(String(e)); } });`)(
    noLoader, ac.signal, (e: unknown) => { seen.push(e); heard(); });
  ac.abort();
  await reported;
  assert.match(String(seen[0]), REFUSED);
});

test('process.getBuiltinModule is refused to a body that is handed process anyway', async () => {
  // Granted `node:process`, a body holds the worker's real process, which a name could never reach.
  await assert.rejects(body(`return (await import('node:process')).default.getBuiltinModule('node:fs');`)(loader), REFUSED);
  assert.equal(await body(`return typeof (await import('node:process')).default.pid;`)(loader), 'number', 'the rest of it is the grant');
});

test('host code is untouched, identity included', () => {
  assert.equal(new Function('return 7')(), 7);
  assert.equal(Function('return 8')(), 8);
  const f = function () { /* */ };
  assert.equal(f.constructor, Function);
  assert.ok(f instanceof Function);
  assert.equal((async () => { /* */ }).constructor.name, 'AsyncFunction');
  assert.equal(typeof process.getBuiltinModule('node:os').arch, 'function');
});

// A tool the body calls runs on the main thread, as host code, with the constructors as they are — the
// tool-types validators compile with `new Function` at the executor, so refusing it there would refuse
// every call a body makes.
function machineWith(tools: Tool[]): MatbotMachine {
  const reg = new Map(tools.map(t => [t.name, t]));
  return { tools: { list: () => [...reg.values()], resolve: (n: string) => reg.get(n) ?? null } } as unknown as MatbotMachine;
}
const compiles: Tool = {
  name: 'compiles', description: '', inputSchema: { type: 'object' },
  executor: { execute: async function* (p: unknown) {
    const now = new Function('return "sync"')() as string;
    await null;
    yield { type: 'result', value: `${now}+${new Function('return "async"')() as string}:${JSON.stringify(p)}` };
  } } as Tool['executor'],
};
const call = { session: { id: 's', messages: [] }, signal: new AbortController().signal } as unknown as InvokeToolOptions;

test("a tool the body calls keeps the constructors, and the body's params cannot carry code across", async () => {
  const { tool } = makeToolBox(machineWith([compiles]), call);
  assert.equal(await body(`return a.compiles({ x: 1 });`)(noLoader, tool), 'sync+async:{"x":1}');
  // Copied before the boundary, in the body's worker: the getter runs as the body's, and is refused there.
  await assert.rejects(body(`return a.compiles({ get x() { return console.log.constructor('return 1')(); } });`)(noLoader, tool), REFUSED);
  // A function cannot be copied at all, so none reaches the tool to be called as host code.
  await assert.rejects(body(`return a.compiles({ toString() { return 'x'; } });`)(noLoader, tool), /a function cannot be passed here/);
});

// A package the user granted is trusted as ITSELF: its own code may compile strings when the body calls it
// (a schema compiler, a template engine), but a callback of the body's that it runs is still the body's.
// A real file, because that is what a granted package is and what the check looks for.
test("a granted package's own code may compile strings; the body's code through it may not", async () => {
  const handle = wrappers.service.wrapModule('node:os', { module: new URL('./fixtures/granted-package.ts', import.meta.url).href, export: 'asPackage' });
  try {
    const pkg = "const p = await import('node:os');";
    assert.equal(await body(`${pkg} return p.compile('return 41 + 1')();`)(loader), 42);
    await assert.rejects(body(`${pkg} return p.callBack(() => console.log.constructor('return 1')());`)(loader), REFUSED);
    await assert.rejects(body(`${pkg} return p.later(() => console.log.constructor('return 1')());`)(loader), REFUSED);
    // Handing the package the constructor itself is the body's call, made by the package's code: allowed,
    // as anything the trusted package does with what it is given is.
    assert.equal(typeof await body(`${pkg} return p.callBack(() => 1);`)(loader), 'number');
  } finally { handle.remove(); }
});

test('a granted import loads in the worker, as host code', async () => {
  assert.equal(await body(`return typeof (await import('node:os')).arch();`)(loader), 'string');
});

// A body that makes the stack unreadable for good leaves nothing able to tell its code from the host's, so its
// worker's constructors refuse everyone from then on. That is the worker's, which no other call is given: the
// main thread, and the next call, are untouched.
test('a body that makes the stack unreadable is refused, and so is everyone after it in its worker, and nobody else', async () => {
  const src = `Object.defineProperty(Error, 'prepareStackTrace', { value: () => [], configurable: false }); return console.log.constructor('return 1')();`;
  await assert.rejects(body(src)(noLoader), REFUSED);
  assert.equal(new Function('return 1')(), 1, 'the main thread is not the body\'s to break');
  assert.equal(await body(`return 1 + 1;`)(noLoader), 2, 'the next call has a worker of its own');
  runner.close();
});
