import type { Problem } from '@matatbread/matbot-control-ui-types';

// The grammar's types are control-ui-types', so a plugin can describe its own panels without loading this one.
export type * from '@matatbread/matbot-control-ui-types';

export class PanelError extends Error {
  readonly problems: Problem[];
  constructor(name: string, problems: Problem[]) {
    super(`Panel ${JSON.stringify(name)} is not valid:\n` + problems.map(p => `  ${p.at || '(panel)'}: ${p.message}`).join('\n'));
    this.name = 'PanelError';
    this.problems = problems;
  }
}
