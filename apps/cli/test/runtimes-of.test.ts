import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runtimesOf, searchText, withoutSearchText } from '@matatbread/matbot-plugin-api';

test('a package is a plugin by its keywords, which name where it runs', () => {
  const cases: [unknown, readonly string[] | undefined][] = [
    [{ keywords: ['matbot', 'matbot-plugin-browser', 'matbot-plugin-node'] }, ['node', 'browser']],
    [{ keywords: ['matbot-plugin-node'] },           ['node']],
    [{ keywords: ['matbot-plugin'] },                undefined],
    [{ keywords: ['matbot-plugin-nod'] },            undefined],
    [{ matbotRuntime: ['node'] },                    undefined],
    [{ keywords: 'matbot-plugin-node' },             undefined],
    [undefined,                                      undefined],
  ];
  for (const [pkg, runtimes] of cases) assert.deepEqual(runtimesOf(pkg), runtimes, JSON.stringify(pkg));
});

test('the text a description ends with for a registry\'s search is not shown', () => {
  for (const runtimes of [['node'], ['browser'], ['node', 'browser']] as const) {
    assert.equal(withoutSearchText(`Does a thing.${searchText(runtimes)}`), 'Does a thing.');
    assert.equal(withoutSearchText(searchText(runtimes).trim()), '');
  }
  for (const s of ['', 'Plain.', 'Set keywords:matbot-plugin-node in it.']) assert.equal(withoutSearchText(s), s);
});
