import type { MatbotMachine } from '@matatbread/matbot-plugin-api';
import type { Field, Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';
// `tool_function`'s contract, so the panel's calls are typed. A devDependency: nothing of function-tools is
// loaded, and without it the panel's group is simply not shown.
import type {} from '@matatbread/matbot-function-tools';

// A panel for function-tools: the functions, packages and session functions its `list` action reports.
// A row is named by its tool name, carries its source as a `code` field (which a frontend draws when the
// row is opened — the row's open action, and nothing else) and its description as a `text` field, which no
// frontend draws in the row but which becomes the row's tooltip.

const description: Field = { path: 'description', as: 'text', title: 'description' };
const source:      Field = { path: 'definition',  as: 'code', title: 'source' };

const unchecked:  Field = { path: 'definedUnchecked', as: ['badge', 'strike'], when: { op: 'exists', field: 'definedUnchecked', value: true }, title: 'never type-checked' };
const elsewhere:  Field = { path: 'checkedElsewhere', as: ['badge', 'error'],  when: { op: 'exists', field: 'checkedElsewhere', value: true }, title: 'checked elsewhere' };
const shadowedBy: Field = { path: 'shadowedBy',      as: ['badge', 'error'],  when: { op: 'exists', field: 'shadowedBy', value: true },      title: 'shadowed by' };

const list = { tool: 'tool_function', params: { action: 'list' } } as const;

export const functionsPanel: Panel<TypedCall> = {
  name: 'functions', title: 'Functions', icon: 'ƒ',
  refresh: ['functions', 'function-packages', 'tools'],
  groups: [
    // Each stored under its name. A session function is in its conversation, not a store.
    { label: 'Functions', list, rows: 'functions',
      item: { id: 'name', store: { namespace: 'functions' },
        fields: [
          { path: 'name', as: 'label' },
          unchecked, elsewhere, shadowedBy,
          description, source,
        ] } },
    { label: 'Packages', list, rows: 'packages',
      item: { id: 'name', store: { namespace: 'function-packages' },
        fields: [
          { path: 'name', as: 'label' },
          { path: 'tools', as: 'badge', title: 'exported tools' },
          unchecked, elsewhere,
          { path: 'shadowed', as: ['code', 'error'], when: { op: 'exists', field: 'shadowed', value: true }, title: 'shadowed tools' },
          source,
        ] } },
    { label: 'Session functions', list, rows: 'sessionFunctions',
      item: { id: 'name',
        fields: [
          { path: 'name', as: 'label' },
          unchecked, elsewhere,
          description, source,
        ] } },
  ],
};

/** Describe the panel to control-ui whenever it is mounted; the returned function withdraws it. */
export function describeFunctions(services: MatbotMachine): () => void {
  let reg: Registration | undefined;
  services.mounted.observe({ key: 'FrontendControlUI', replay: true, onUnmount: () => { reg = undefined; } }, m => {
    reg?.withdraw();
    reg = m.FrontendControlUI?.register(functionsPanel);
  });
  return () => { reg?.withdraw(); reg = undefined; };
}
