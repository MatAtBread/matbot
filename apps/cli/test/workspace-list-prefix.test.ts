import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plugin as workspacePlugin } from '../../../plugins/workspace/src/index.ts';
import type { Tool, ToolContext, ToolEvent } from '../../../plugin-api/src/index.ts';

// `prefix` is plain text a name begins with. It used to be a whole-segment match (`prefix + '/'`), carried
// over from when the workspace was a directory on disk, so "Pin Coupler" found neither
// "Pin Coupler (4).step" nor "Pin Coupler (4) grip.step" and said so with an empty array —
// indistinguishable from "no such file".

const ENTRIES = [
  { name: 'dream_runs/90m_log.txt', size: 10 },
  { name: 'llm-is-an-alu-v2.md',    size: 20 },
  { name: 'self test.md',           size: 30 },
  { name: 'charts/data.csv',        size: 40 },
  { name: 'charges.md',             size: 50 },
  { name: 'Pin Coupler (4).step',   size: 60 },
  { name: 'Pin Coupler (4) grip.step', size: 70 },
];

const ctx = {
  files: {
    list: async function* () { for (const e of ENTRIES) yield e; },
    getByName: async (n: string) => ENTRIES.find(e => e.name === n) ?? null,
  },
  signal: new AbortController().signal,
} as unknown as ToolContext;

const workspaceTool = (workspacePlugin.tools ?? [])[0] as Tool;

async function list(prefix?: string): Promise<string[]> {
  const events: ToolEvent<unknown>[] = [];
  const input = prefix === undefined ? { action: 'list' } : { action: 'list', prefix };
  for await (const ev of workspaceTool.executor.execute(input, ctx)) events.push(ev);
  const result = events.find(e => e.type === 'result');
  assert.ok(result && result.type === 'result', `expected a result, got ${JSON.stringify(events)}`);
  return (result.value as Array<{ name: string }>).map(f => f.name);
}

test('a prefix equal to a complete file name selects that one file', async () => {
  assert.deepEqual(await list('self test.md'),           ['self test.md']);
  assert.deepEqual(await list('dream_runs/90m_log.txt'), ['dream_runs/90m_log.txt']);
  assert.deepEqual(await list('llm-is-an-alu-v2.md'),    ['llm-is-an-alu-v2.md']);
});

test('a prefix matches the start of a name, wherever a "/" falls', async () => {
  assert.deepEqual(await list('Pin Coupler'), ['Pin Coupler (4).step', 'Pin Coupler (4) grip.step']);
  assert.deepEqual(await list('Pin'),         ['Pin Coupler (4).step', 'Pin Coupler (4) grip.step']);
  assert.deepEqual(await list('char'),        ['charts/data.csv', 'charges.md']);
  assert.deepEqual(await list('charts'),      ['charts/data.csv']);
  assert.deepEqual(await list('charts/'),     ['charts/data.csv']);
  assert.deepEqual(await list('dream_runs/9'), ['dream_runs/90m_log.txt']);
  assert.deepEqual(await list('pin'),         []);
});

test('a leading "./" or "/" is dropped, since no stored name begins with one', async () => {
  assert.deepEqual(await list('./charts'), ['charts/data.csv']);
  assert.deepEqual(await list('/charts'),  ['charts/data.csv']);
  assert.deepEqual((await list('.')).sort(),  ENTRIES.map(e => e.name).sort());
  assert.deepEqual((await list('./')).sort(), ENTRIES.map(e => e.name).sort());
});

test('an omitted prefix lists the whole workspace', async () => {
  assert.deepEqual((await list()).sort(), ENTRIES.map(e => e.name).sort());
});
