import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error a repository script, with no declarations
import { checkSources } from '../../../scripts/check-plugin-state.mjs';

const found = (source: string): string[] =>
  (checkSources({ 'a.ts': source }) as Record<string, { name: string }[]>)['a.ts']!.map(f => f.name);
const plugin = (teardown: string): string => `export const plugin = { async setup() {}, async teardown() { ${teardown} } };\n`;

test('a module variable that changes is found, and one that does not is not', () => {
  assert.deepEqual(found(`let a: number | undefined;\nlet never = 1;\nconst m = new Map<string, number>();\nconst fixed = new Set(['x']);\n` +
    `const list: string[] = [];\nconst rec: Record<string, number> = {};\n` +
    `export function f() { a = 1; m.set('x', never); list.push('y'); rec['k'] = 2; return fixed.has('x'); }\n${plugin('')}`),
    ['a', 'm', 'list', 'rec']);
});

test('one that teardown() resets, itself or through a function it calls, is accounted for', () => {
  assert.deepEqual(found(`let a = 0;\nlet b = 0;\nconst m = new Map();\nconst list: number[] = [];\nlet partial = 0;\n` +
    `function reset() { b = 0; m.clear(); }\nexport const use = () => { a++; b++; partial++; m.set(1, 1); list.push(1); };\n` +
    plugin('a = 0; reset(); list.length = 0;')), ['partial']);
});

test('removing one entry is no reset, and a reason above the declaration is', () => {
  assert.deepEqual(found(`const m = new Map();\n// plugin-state: a cache.\nconst c = new Map();\n// plugin-state:\nlet empty = 0;\n` +
    `export const use = () => { m.set(1, 1); c.set(1, 1); empty++; };\n${plugin('m.delete(1);')}`), ['m', 'empty']);
});
