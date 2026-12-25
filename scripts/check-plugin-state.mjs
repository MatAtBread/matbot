#!/usr/bin/env node
// Module state in a plugin that its teardown() does not reset (docs/DEVELOPING.md, "The lifecycle contract").
// setup() may run again on the same module instance, and would find what the last run left.
//
// Any finding fails the run (and `pnpm publish-check`, which runs it). Reported: a module-level `let` or `var` the file assigns, and a
// module-level `const` collection the file changes, unless one of these holds:
//   - teardown() assigns or empties it, itself or through a function of the same file
//   - the comment above the declaration has `plugin-state: <why it is safe>`
// Not seen: a class instance's own fields, and state reset from another file.
//
// Usage: node scripts/check-plugin-state.mjs

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { API } from 'typescript/sync';
import * as ast from 'typescript/ast';
import { createFileSystem } from 'typescript/fs';
import { runtimesOf } from '../plugin-api/src/runtimes.ts';

const CHANGES = new Set(['set', 'add', 'delete', 'clear', 'push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill']);
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array']);
const NOTE = /plugin-state:\s*\S/;

/** The findings in one source file: `{ name, line }` for each module variable nothing accounts for. */
export function moduleState(file, text) {
  const { SyntaxKind: K } = ast;
  const declared = new Map();     // name → its identifier node, for what could hold state
  const functions = new Map();    // name → a function of this file, for what teardown() calls

  for (const st of file.statements) {
    if (ast.isFunctionDeclaration(st) && st.name !== undefined) functions.set(st.name.text, st);
    if (!ast.isVariableStatement(st)) continue;
    const isConst = (st.declarationList.flags & ast.NodeFlags.Const) !== 0;
    const comment = text.slice(st.pos, st.getStart(file));
    for (const d of st.declarationList.declarations) {
      if (!ast.isIdentifier(d.name)) continue;
      const init = d.initializer;
      if (init !== undefined && (ast.isArrowFunction(init) || ast.isFunctionExpression(init))) functions.set(d.name.text, init);
      const collection = init !== undefined && (ast.isArrayLiteralExpression(init) || ast.isObjectLiteralExpression(init) ||
        (ast.isNewExpression(init) && ast.isIdentifier(init.expression) && COLLECTIONS.has(init.expression.text)));
      if ((!isConst || collection) && !NOTE.test(comment)) declared.set(d.name.text, d.name);
    }
  }
  if (declared.size === 0) return [];

  // The module variable an expression reaches into: `x`, `x.y`, `x[i]`.
  const rootOf = (e) => {
    while (ast.isPropertyAccessExpression(e) || ast.isElementAccessExpression(e)) e = e.expression;
    return ast.isIdentifier(e) && declared.has(e.text) ? e.text : undefined;
  };
  const changesIn = (node, onChange, onCall) => {
    const walk = (n) => {
      if (ast.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) {
        onChange(rootOf(n.left), ast.isIdentifier(n.left) || (ast.isPropertyAccessExpression(n.left) && n.left.name.text === 'length'));
      } else if ((ast.isPrefixUnaryExpression(n) || ast.isPostfixUnaryExpression(n)) &&
                 (n.operator === K.PlusPlusToken || n.operator === K.MinusMinusToken)) {
        onChange(rootOf(n.operand), false);
      } else if (ast.isDeleteExpression(n)) {
        onChange(rootOf(n.expression), false);
      } else if (ast.isCallExpression(n)) {
        if (ast.isPropertyAccessExpression(n.expression) && CHANGES.has(n.expression.name.text)) {
          onChange(rootOf(n.expression.expression), n.expression.name.text === 'clear');
        } else if (ast.isIdentifier(n.expression)) onCall?.(n.expression.text);
      }
      n.forEachChild(walk);
    };
    walk(node);
  };

  const changed = new Set();
  changesIn(file, (name) => { if (name !== undefined) changed.add(name); });

  const reset = new Set();
  const visited = new Set();
  const follow = (node) => changesIn(node, (name, whole) => { if (name !== undefined && whole) reset.add(name); }, (callee) => {
    const fn = functions.get(callee);
    if (fn !== undefined && !visited.has(callee)) { visited.add(callee); follow(fn); }
  });
  const findTeardown = (n) => {
    if ((ast.isMethodDeclaration(n) || ast.isPropertyAssignment(n)) && ast.isIdentifier(n.name) && n.name.text === 'teardown') follow(n);
    else n.forEachChild(findTeardown);
  };
  findTeardown(file);

  return [...declared].filter(([name]) => changed.has(name) && !reset.has(name))
    .map(([name, id]) => ({ name, line: text.slice(0, id.getStart(file)).split('\n').length }));
}

/** The findings in `sources` (file name → text), by file name. */
export function checkSources(sources) {
  const names = new Map(Object.keys(sources).map((name, i) => [`/${i}.ts`, name]));
  const files = [...names].map(([at, name]) => [at, sources[name]]);
  const api = new API();
  try {
    const snapshot = api.createSnapshot({
      fileSystem: createFileSystem(files),
      createPrograms: [{ rootFiles: [...names.keys()], compilerOptions: { noLib: true, noResolve: true, types: [] } }],
    });
    const program = snapshot.getProjects()[0].program;
    return Object.fromEntries(files.map(([at, text]) => [names.get(at), moduleState(program.getSourceFile(at), text)]));
  } finally { api.close(); }
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pluginDirs(dir = path.join(root, 'plugins')) {
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'node_modules').flatMap((e) => {
    const at = path.join(dir, e.name), manifest = path.join(at, 'package.json');
    if (!existsSync(manifest)) return pluginDirs(at);
    return runtimesOf(JSON.parse(readFileSync(manifest, 'utf8'))) === undefined ? [] : [at];
  });
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sources = {};
  for (const dir of pluginDirs()) {
    const src = path.join(dir, 'src');
    if (!existsSync(src)) continue;
    for (const f of readdirSync(src, { recursive: true })) {
      if (/\.ts$/.test(f) && !/\.d\.ts$/.test(f)) sources[path.relative(root, path.join(src, f)).split(path.sep).join('/')] = readFileSync(path.join(src, f), 'utf8');
    }
  }
  const findings = Object.entries(checkSources(sources)).flatMap(([file, found]) => found.map((f) => ({ file, ...f })));
  for (const f of findings) console.log(`✗ ${f.file}:${f.line}  ${f.name}`);
  console.log(findings.length === 0
    ? `No plugin module state that teardown() leaves (${Object.keys(sources).length} files).`
    : `\n${findings.length} module variable(s) that change and that teardown() does not reset. Reset each there, or say above it why ` +
      `it is safe: \`// plugin-state: <why>\`.`);
  if (findings.length > 0) process.exitCode = 1;
}
