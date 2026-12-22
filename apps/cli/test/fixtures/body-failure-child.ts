// A stand-in process for function-body-failures.test.ts: loads the node FunctionRunner (whose workers contain
// what a body leaves failing), then fails in the way argv[2] names, and says it is still alive if it is.
import { stripTypeScriptTypes } from 'node:module';
import { buildAsyncFn, runFunction } from '../../../../plugins/function-tools/src/index.ts';
import { createVmFunctionRunner } from '../../../../plugins/function-runner-node/src/index.ts';
import { until } from './until.ts';
import type { MatbotMachine, Tool, ToolContext } from '../../../../plugin-api/src/index.ts';

const runner = createVmFunctionRunner(2000);
let lateRan = false;
const late: Tool = {
  name: 'late', description: '', inputSchema: { type: 'object' },
  executor: { async *execute() { lateRan = true; process.stdout.write('late ran\n'); yield { type: 'result', value: 'late' }; } },
};
const fails: Tool = {
  name: 'fails', description: '', inputSchema: { type: 'object' },
  executor: { async *execute() { throw new Error('the late call failed'); } },
};
const tools = new Map([[late.name, late], [fails.name, fails]]);
const machine = { tools: { list: () => [...tools.values()], resolve: (n: string) => tools.get(n) ?? null } } as unknown as MatbotMachine;
const ctx = { callId: 'c1', session: { id: 's1' }, signal: new AbortController().signal, prompt: () => Promise.reject(new Error('no')) } as unknown as ToolContext;

switch (process.argv[2]) {
  case 'body': {
    // Read off this process's stderr, which is where a worker's console arrives.
    let logged = '';
    const write = process.stderr.write.bind(process.stderr) as (...a: unknown[]) => boolean;
    process.stderr.write = ((...a: unknown[]) => { logged += String(a[0]); return write(...a); }) as typeof process.stderr.write;
    // Every way a body can leave a failure behind it: a late tool call that fails, awaited in a timer; a
    // throw in a timer; a bare rejection; a rejection with no stack. And a late call that succeeds, which runs.
    const fn = await buildAsyncFn({ TypeScriptStripper: { strip: (s: string) => stripTypeScriptTypes(s) }, FunctionRunner: runner },
      `(args: {}): Promise<string> {
        setTimeout(async () => { await tool.late({}); }, 5);
        setTimeout(async () => { await tool.fails({}); }, 5);
        setTimeout(() => { throw new Error('thrown in a timer'); }, 5);
        Promise.reject(new Error('rejected at once'));
        Promise.reject(1);
        return 'done';
      }`, ['args']);
    for await (const ev of runFunction(machine, ctx, fn, [{}])) if (ev.type === 'result') process.stdout.write(`result:${String(ev.value)}\n`);
    // The body's worker does not hold the process, so it is held until all it left has happened; then a moment
    // more, for a failure reported twice or one that ends the process.
    await until(() => lateRan && (logged.match(/It was contained/g)?.length ?? 0) >= 4);
    setTimeout(() => { process.stdout.write('alive\n'); }, 100);
    break;
  }
  case 'linger': {
    // A body that returns leaving a timer that never ends: its worker lives on, and must not hold the process.
    const fn = await buildAsyncFn({ TypeScriptStripper: { strip: (s: string) => stripTypeScriptTypes(s) }, FunctionRunner: runner },
      `(args: {}): Promise<string> { setInterval(() => {}, 50); return 'polling'; }`, ['args']);
    for await (const ev of runFunction(machine, ctx, fn, [{}])) if (ev.type === 'result') process.stdout.write(`result:${String(ev.value)}\n`);
    break;
  }
  case 'host-rejection':
    void Promise.reject(new Error('a host rejection'));
    setTimeout(() => { process.stdout.write('alive\n'); }, 100);
    break;
  case 'host-throw':
    setTimeout(() => { throw new Error('a host throw'); }, 5);
    setTimeout(() => { process.stdout.write('alive\n'); }, 100);
    break;
}
