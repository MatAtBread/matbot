import type * as Sync from 'typescript/sync';
import type * as Ast from 'typescript/ast';
import type * as Fs from 'typescript/fs';

// TypeScript 7's compiler is a native process; its JS API is split by concern — the client and checker
// (`sync`), the syntax tree's guards and kinds (`ast`), and request filesystems (`fs`). One object of all
// three is what the code here passes around as `ts`, so a guard and an enum are reached the one way.
export type TS = typeof Ast & typeof Fs & typeof Sync;
export type { Sync, Ast };

export async function loadTypeScript(): Promise<TS> {
  const [ast, fs, sync] = await Promise.all([import('typescript/ast'), import('typescript/fs'), import('typescript/sync')]);
  return { ...ast, ...fs, ...sync };
}
