import type { Filter, ToolContract, ToolContracts } from '@matatbread/matbot-plugin-api';

// The grammar of control-ui's README, and its service and tool. Types alone: a plugin describing its own panels
// imports them with `import type`, which compiles to nothing, so this package is never loaded and depends on
// nothing at run time. A class or function belongs in control-ui, not here.

/** Dot-separated keys into a value; `""` is the value itself. */
export type Path = string;
/** A store query's filter, tested in memory against a row. A `value` may be `$runtime`, `$session` or `$profile`. */
export type Cond = Filter;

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
 *  that tool's `ToolContracts` augmentation is in scope. `Untyped` names the tools a panel calls whose
 *  contracts are not in scope (another plugin's that this one must not depend on): those calls are checked
 *  only by `control_ui check`, and every other is still held to its contract. */
export type TypedCall<Untyped extends string = never> = {
  [K in keyof ToolContracts]: { tool: K; params?: LooseArgs<ArmArgs<ToolContracts[K]>> };
}[keyof ToolContracts] | { [K in Untyped]: { tool: K; params?: Record<string, unknown> } }[Untyped];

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
  when?:  Cond;                   // a row is in the group only when this holds of it
  by?:    (Path | GroupBy<C> | GroupByKeys<C>)[];  // what the rows can be grouped by, a section per value (a
                                  // date, size or number: ordered by, largest first); the first is the default
  item:   Item<C>;
}

/** A grouping with verbs for each of its sections. A date, size or number makes no sections, so has none. */
export interface GroupBy<C extends Call = Call> {
  path:   Path;
  verbs?: SectionVerb<C>[];
}

/** A grouping by each key of the object at `keys` that any row listed has, labelled with the key: for rows
 *  whose objects differ in shape, as a permission's subject, whose parts are the gate's own. A row without
 *  the key is in the section without one. */
export interface GroupByKeys<C extends Call = Call> {
  keys:   Path;
  verbs?: SectionVerb<C>[];
}

export interface Item<C extends Call = Call> {
  id:        Path;
  fields:    Field[];
  children?: { rows: Path; item: Item<C> };
  verbs?:    Verb<C>[];  // in order of preference: a frontend may make the first the row's default
  links?:    Link[];
  store?:    Stored;
}

/** The stored item a row is: the namespace it is in, and the path of its id there (the item's `id` when absent).
 *  A row that says so is offered the {@link StoreVerbs} plugins add, after its own. */
export interface Stored {
  namespace: string;
  id?:       Path;
}

/** Verbs for every row that is a stored item, added by the plugin that can act on any such item (sharing it, say)
 *  rather than by each panel listing one. In them `$store.namespace` and `$store.id` are the row's {@link Stored}. */
export interface StoreVerbs<C extends Call = Call> {
  /** A key: one segment, no dots. A later set of a name replaces an earlier one until it is withdrawn. */
  name:  string;
  verbs: Verb<C>[];
}

// `session` is a session id, which a frontend shows as its conversation; a verb opens one with `do: { session }`.
export type FieldKind = 'label' | 'id' | 'text' | 'badge' | 'date' | 'size' | 'number' | 'code' | 'session';
// A colour is a hint, in CSS's own words (`color: green`, `color: #2a7`): a frontend may draw it its own way, or not.
export type FieldStyle = 'error' | 'strike' | `color: ${string}`;

export interface Field {
  path:   Path;
  // One kind, alone or in a list with styles: ['label', 'strike'].
  as:     FieldKind | (FieldKind | FieldStyle)[];
  when?:  Cond;
  title?: string;
}

/** Open a conversation, by its id: a frontend's own act, which no tool does. */
export interface OpenSession { session: string }
/** Open a stored file, by the key the file store finds it by: a frontend's own act, done its own way (a route,
 *  the bytes in the page, the file sent as a document). */
export interface OpenFile { file: { namespace: string; name: string } }
/** A section's verb that runs the item's verb of this name on each of the section's rows. */
export interface Each { each: string }

export interface Verb<C extends Call = Call> {
  name:    string;
  icon?:   string;
  when?:   Cond;
  input?:  Record<string, Input>;
  do:      C | string | OpenSession | OpenFile;
  result?: Path;
  url?:    Path;
  /** A prompt's: submit it as a turn of its own, on a session made for it and gone when it ends, rather than to
   *  the open conversation. For an act that belongs to no conversation but needs a person to answer a gate. */
  ephemeral?: true;
}

// `when` is tested against the section as { key, count }.
export interface SectionVerb<C extends Call = Call> extends Omit<Verb<C>, 'do'> {
  do: C | string | OpenSession | OpenFile | Each;
}

// An input whose choices are none cannot be answered, so its verb is not offered.
export interface Input {
  prompt:   string;
  choices?: string[] | { panel: string } | CallChoices;
  default?: string;
}

/** Choices a tool lists: the list at `rows` in its result, and in each entry the paths of the value and of the text
 *  shown for it (the value's when absent). Its params may use the verb's placeholders but `$input`. A call that
 *  fails lists none. */
export interface CallChoices {
  call:  Call;
  rows:  Path;
  value: Path;
  text?: Path;
}

export interface Link {
  panel:  string;
  text?:  string;
  id?:    string;
  /** Show the target's rows this holds of: paths in the target's rows, placeholders against this one. */
  where?: Cond;
}

// ── A view: a panel as `control_ui view` resolves it, for a frontend to draw without reading the description ──

/** What only the frontend knows, for `$session` and `$profile`. `$runtime` is this process's. */
export interface ViewContext { session?: string; profile?: string }

/** A shown field. `value` is text, but a date, size or number keeps a number to format; code is pretty-printed. */
export interface FieldView { kind: FieldKind; styles: FieldStyle[]; value: string | number; title?: string }

export interface InputView { prompt: string; choices?: { value: string; text: string }[]; default?: string }

/** A verb whose tool is registered. `ref` is its place in the description, or for a {@link StoreVerbs} verb the
 *  item's place then `store.<name>.<index>`: give it back to `run`. `opens`: what
 *  running it opens, changing nothing a description shows; a frontend that cannot open that leaves it out. */
export interface VerbView { ref: string; name: string; icon?: string; opens?: 'url' | 'session' | 'file'; input?: Record<string, InputView> }

/** A filtered link, with how many rows it leads to; or one leading to a row by id. */
export interface LinkView { panel: string; text: string; where?: Cond; count?: number; id?: string }

export interface RowView {
  id:       string;
  fields:   FieldView[];
  verbs:    VerbView[];
  links:    LinkView[];
  children: RowView[];
}

/** A shown group. Its rows, or when grouped its sections (`rows` then empty); `error` when its listing failed. */
export interface GroupView {
  label?:    string;
  error?:    string;
  rows:      RowView[];
  sections?: SectionView[];
}

/** Rows with one value of the field grouped by; `key` null for those without one, which come last. `kind` is
 *  that field's, when there is one, for drawing the heading. Run a verb with `key`, and the view's `where`. */
export interface SectionView { key: string | null; kind?: FieldKind; rows: RowView[]; verbs: VerbView[] }

export interface PanelView {
  name:    string;
  title:   string;
  icon?:   string;
  verbs:   VerbView[];
  /** Only the shown groups; none, and `absent` is set, when no group's tool is registered. */
  groups:  GroupView[];
  absent?: string;
  where?:  Cond;
  /** What the rows can be grouped by, each named by its field's `title` or its path and carrying that field's
   *  kind, and the grouping in force (`null`: none). A `date`, `size` or `number` one sorts the rows, newest
   *  or largest first, into no sections. Absent when no shown group offers any. */
  grouping?: { options: { path: string; label: string; kind?: FieldKind }[]; current: string | null };
}

/** What running a verb came to: a prompt for the frontend to submit, a URL, a conversation or a file to open, or done. */
export type RunOutcome =
  | { kind: 'prompt'; text: string; ephemeral?: true }
  | { kind: 'open'; url: string }
  | { kind: 'session'; id: string }
  | { kind: 'file'; namespace: string; name: string }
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

/** A panel as `control_ui list` reports it: its description, and whether it is hidden. `hidden` is absent from
 *  the one panel that cannot be hidden, the one that hides and shows the others. */
export type ListedPanel = Panel & { hidden?: boolean };

export interface Registration {
  /** Take this description back; one it replaced under the same name is current again. */
  withdraw(): void;
}

/**
 * Producers register descriptions, consumers (frontends) list them. A later description of a name replaces
 * an earlier one until it is withdrawn, so a supplementary plugin can restyle another's panel, as a theme.
 * Changes are published as a `RegistryChange` with `registry: 'panels'`, hiding and showing one included.
 *
 * `list` and `get` are the registry's whole content. A hidden panel is one the `control_ui` tool treats as not
 * there: it is not offered, viewed or run, nor linked to or offered as an input's choices, and its tools are
 * not called; only `control_ui list` names it, as hidden.
 */
export interface FrontendControlUI {
  /** Refuses a description whose structure is wrong, naming every problem. */
  register(panel: Panel): Registration;
  list(): Panel[];
  get(name: string): Panel | undefined;
  /** Add verbs to every row that is a stored item. Refuses a set whose structure is wrong, naming every problem. */
  addStoreVerbs(set: StoreVerbs): Registration;
  storeVerbs(): StoreVerbs[];
  /** What an author runs: the structure, and each call against the live tool types when they are loaded. */
  check(panel: unknown): Promise<CheckReport>;
  /** The names of the hidden panels, registered now or not. Read from this plugin's settings each time, so
   *  they are per profile where settings are. */
  hidden(): Promise<Set<string>>;
  /** Hide a registered panel. Refused for the panel that hides and shows the others. */
  hide(name: string): Promise<void>;
  /** Show a hidden panel again. */
  show(name: string): Promise<void>;
}

declare module '@matatbread/matbot-plugin-api' {
  interface MatbotServices {
    FrontendControlUI?: FrontendControlUI;
  }
  interface ToolContracts {
    control_ui:
      // `registered`: which of the tools the panels call are registered now, so a frontend outside this process
      // can hide a group, verb or panel whose tool is absent without probing for it.
      // `shown`: the names of panels not hidden with a group whose tool is registered, or an `absent` prompt.
      // `panels`: every registered panel, hidden or not, each saying which. `registered` and `shown` leave the
      // hidden ones out, as the other actions do.
      | ToolContract<{ panels: ListedPanel[]; registered: string[]; shown: string[] }, { action: 'list' }>
      | ToolContract<{ panel: string; hidden: boolean }, { action: 'show'; panel: string }>
      | ToolContract<{ panel: string; hidden: boolean }, { action: 'hide'; panel: string }>
      | ToolContract<CheckReport, { action: 'check'; panel: unknown }>
      | ToolContract<PanelView,   { action: 'view'; panel: string; where?: Cond; group?: string; context?: ViewContext }>
      // `key`, and the view's `where`: the section a section's verb is run on.
      | ToolContract<RunOutcome,  { action: 'run'; panel: string; verb: string; selected?: string; input?: Record<string, string>;
                                    visible?: string[]; key?: string | null; where?: Cond; context?: ViewContext }>;
  }
}
