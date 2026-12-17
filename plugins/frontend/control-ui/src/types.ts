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
  by?:    Path[];    // what the rows can be grouped by, a section per value (a date, size or number: ordered by,
                     // largest first); the first is the default
  item:   Item<C>;
}

export interface Item<C extends Call = Call> {
  id:        Path;
  fields:    Field[];
  children?: { rows: Path; item: Item<C> };
  verbs?:    Verb<C>[];  // in order of preference: a frontend may make the first the row's default
  links?:    Link[];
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

// ── A view: a panel as `control_ui view` resolves it, for a frontend to draw without reading the description ──

/** What only the frontend knows, for `$session` and `$profile`. `$runtime` is this process's. */
export interface ViewContext { session?: string; profile?: string }

/** A shown field. `value` is text, but a date, size or number keeps a number to format; code is pretty-printed. */
export interface FieldView { kind: FieldKind; styles: FieldStyle[]; value: string | number; title?: string }

export interface InputView { prompt: string; choices?: { value: string; text: string }[]; default?: string }

/** A verb whose tool is registered. `ref` is its place in the description: give it back to `run`. `opens`: it
 *  has a `url`, so running it opens something and changes nothing a description shows. */
export interface VerbView { ref: string; name: string; icon?: string; opens?: true; input?: Record<string, InputView> }

/** A filtered link, with how many rows it leads to; or one leading to a row by id. */
export interface LinkView { panel: string; text: string; where?: Record<string, string>; count?: number; id?: string }

export interface RowView {
  id:       string;
  fields:   FieldView[];
  verbs:    VerbView[];
  links:    LinkView[];
  children: RowView[];
}

/** A shown group. Its rows, or when grouped its sections (`rows` then empty); `error` when its listing failed.
 *  A section's `kind` is that of the field it groups by, when there is one, for drawing its heading. */
export interface GroupView {
  label?:    string;
  error?:    string;
  rows:      RowView[];
  sections?: { key: string | null; kind?: FieldKind; rows: RowView[] }[];
}

export interface PanelView {
  name:    string;
  title:   string;
  icon?:   string;
  verbs:   VerbView[];
  /** Only the shown groups; none, and `absent` is set, when no group's tool is registered. */
  groups:  GroupView[];
  absent?: string;
  where?:  Record<string, string>;
  /** What the rows can be grouped by, each named by its field's `title` or its path and carrying that field's
   *  kind, and the grouping in force (`null`: none). A `date`, `size` or `number` one sorts the rows, newest
   *  or largest first, into no sections. Absent when no shown group offers any. */
  grouping?: { options: { path: string; label: string; kind?: FieldKind }[]; current: string | null };
}

/** What running a verb came to: a prompt for the frontend to submit, a URL to open, or done. */
export type RunOutcome =
  | { kind: 'prompt'; text: string }
  | { kind: 'open'; url: string }
  | { kind: 'done'; message?: string };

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
      // `shown`: the names of panels with a group whose tool is registered, or an `absent` prompt.
      | ToolContract<{ panels: Panel[]; registered: string[]; shown: string[] }, { action: 'list' }>
      | ToolContract<CheckReport, { action: 'check'; panel: unknown }>
      | ToolContract<PanelView,   { action: 'view'; panel: string; where?: Record<string, string>; group?: string; context?: ViewContext }>
      | ToolContract<RunOutcome,  { action: 'run'; panel: string; verb: string; selected?: string; input?: Record<string, string>;
                                    visible?: string[]; context?: ViewContext }>;
  }
}
