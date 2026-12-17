import type { ToolContract, ToolContracts } from '@matatbread/matbot-plugin-api';

// The grammar of this plugin's README. Plain JSON: a model writes most of these, and every frontend parses them.

/** Dot-separated keys into a value; `""` is the value itself. */
export type Path = string;
/** `"path"` (truthy), `"!path"` (falsy), or `"path=value"` (string-equal). */
export type Cond = string;

/** A tool call as a description carries it: any tool, checked when the description is. */
export interface Call {
  tool:    string;
  params?: Record<string, unknown>;
}

// A placeholder may stand in for any value, so a typed call allows one wherever a value goes. Only `tool` and
// the arm's discriminant are really held to the contract: an arm's Args is a pattern, not the whole input.
type Placeheld<V> = V | `$${string}` | (V extends readonly (infer E)[] ? (E | `$${string}`)[] : never);
type LooseArgs<A> = A extends object ? { [P in keyof A]?: Placeheld<A[P]> } & Record<string, unknown> : Record<string, unknown>;
type ArmArgs<E> = E extends ToolContract<unknown, infer A> ? A : never;

/** A {@link Call} the compiler holds to the tool's contract, for a description written in TypeScript where
 *  that tool's `ToolContracts` augmentation is in scope. */
export type TypedCall = {
  [K in keyof ToolContracts]: { tool: K; params?: LooseArgs<ArmArgs<ToolContracts[K]>> };
}[keyof ToolContracts];

export interface Panel<C extends Call = Call> {
  name:     string;
  title?:   string;
  icon?:    string;
  groups:   Group<C>[];
  verbs?:   Verb<C>[];
  absent?:  string;
  refresh?: string[];
}

export interface Group<C extends Call = Call> {
  label?: string;
  list:   C;
  rows:   Path;
  by?:    Path;      // the rows in sections, one per value here
  item:   Item<C>;
}

export interface Item<C extends Call = Call> {
  id:        Path;
  fields:    Field[];
  children?: { rows: Path; item: Item<C> };
  verbs?:    Verb<C>[];
  links?:    Link[];
  open?:     Verb<C>;
}

// `session` is a session id, which a frontend shows as a way into that conversation: no tool opens one.
export type FieldKind = 'label' | 'id' | 'text' | 'badge' | 'date' | 'size' | 'number' | 'code' | 'session';
export type FieldStyle = 'error' | 'strike';

export interface Field {
  path:   Path;
  // One kind, alone or in a list with styles: ['label', 'strike'].
  as:     FieldKind | (FieldKind | FieldStyle)[];
  when?:  Cond;
  title?: string;
}

export interface Verb<C extends Call = Call> {
  name:    string;
  icon?:   string;
  when?:   Cond;
  input?:  Record<string, Input>;
  do:      C | string;
  result?: Path;
  url?:    Path;
}

export interface Input {
  prompt:   string;
  choices?: string[] | { panel: string };
  default?: string;
}

export interface Link {
  panel:  string;
  text?:  string;
  id?:    string;
  where?: Record<Path, string>;
}

/** One thing wrong with a description: where (`groups.0.item.verbs.1.do`), and what. */
export interface Problem {
  at:      string;
  message: string;
}

export interface CheckReport {
  ok:       boolean;
  /** Whether the calls were type-checked as well as the structure: false with no `ToolTypeIndex`. */
  typed:    boolean;
  problems: Problem[];
}

export interface Registration {
  /** Take this description back; one it replaced under the same name is current again. */
  withdraw(): void;
}

/**
 * Producers register descriptions, consumers (frontends) list them. A later description of a name replaces
 * an earlier one until it is withdrawn, so a supplementary plugin can restyle another's panel, as a theme.
 * Changes are published as a `RegistryChange` with `registry: 'panels'`.
 */
export interface FrontendControlUI {
  /** Refuses a description whose structure is wrong, naming every problem. */
  register(panel: Panel): Registration;
  list(): Panel[];
  get(name: string): Panel | undefined;
  /** What an author runs: the structure, and each call against the live tool types when they are loaded. */
  check(panel: unknown): Promise<CheckReport>;
}

export class PanelError extends Error {
  readonly problems: Problem[];
  constructor(name: string, problems: Problem[]) {
    super(`Panel ${JSON.stringify(name)} is not valid:\n` + problems.map(p => `  ${p.at || '(panel)'}: ${p.message}`).join('\n'));
    this.name = 'PanelError';
    this.problems = problems;
  }
}

declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    FrontendControlUI?: FrontendControlUI;
  }
  interface ToolContracts {
    control_ui:
      // `registered`: which of the tools the panels call are registered now, so a frontend outside this process
      // can hide a group, verb or panel whose tool is absent without probing for it.
      | ToolContract<{ panels: Panel[]; registered: string[] }, { action: 'list' }>
      | ToolContract<CheckReport,         { action: 'check'; panel: unknown }>;
  }
}
