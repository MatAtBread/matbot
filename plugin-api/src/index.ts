/*
 * `@matatbread/matbot-plugin-api` — the machine as a plugin sees it, and the stateless helpers plugins
 * call. Building a machine (swap proxies, the mount table's producer half, the hook registry, the quiescent
 * edge, usage carriers) is core's.
 *
 * Star-exported where a file is wholly plugin-facing; enumerated where a file is deliberately split. The
 * two enumerated cases use `export type *` for the shapes plus a named list of runtime values, so a new
 * *type* flows out automatically and a new *value* is a decision someone has to make here.
 */

export type * from './types.js';
export { CONFIRM_YES, CONFIRM_NO, optionValue, optionLabel, isTruncatedToolResult, renderToolCheck, renderToolCheckOmitted, FUNCTION_TIMEOUT, FUNCTION_MEMORY, importableByName, permitted, refused, refusalMessage, describeSubject, CALLER_PART, callerName, migrateGateSubjects, GATE_SUBJECTS_MIGRATED, HTTP_TOOL_SESSION, FORM_AXIS_SEPARATOR, fileIdProblem, checkedFileId } from './types.js';

export * from './base64.js';
export * from './bytes.js';
export * from './text.js';
export * from './store-query.js';
export * from './scoped-query.js';
export * from './errors.js';
export * from './vault.js';
export * from './provider-patch.js';
export * from './provider-models.js';
export * from './provider-alias.js';
export * from './session.js';
export * from './ephemeral-turn.js';
export * from './attachment.js';
export * from './invoke-tool.js';
export * from './fetch-origin.js';
export * from './contract-arms.js';
export * from './storage-location.js';
export * from './runtimes.js';

// The plugin half of the machine: MatbotPlugin/MatbotServices/MatbotRuntime, the mount-table *consumer*
// contract, and the API version a plugin declares.
export type * from './plugin.js';
export { PLUGIN_API_VERSION, CURRENT_RUNTIME } from './plugin.js';

// Ambient principal: read it, or establish one for an inbound request/message. A host installs the
// carrier once at boot (node: AsyncLocalStorage; a browser or single principal: a constant carrier). The
// installers add no capability: the carrier's key is already reachable, and `runAs` acts as any principal.
export { currentPrincipal, tryCurrentPrincipal, runAs, installPrincipalCarrier, enterPrincipal, createConstantPrincipalCarrier } from './principal-context.js';
export type { PrincipalCarrier } from './principal-context.js';

// Notifications: publish, consume, the kinds plugin-api itself defines, and the stateless factories a host
// mints the process notifier with.
export type * from './notify.js';
export { ItemChangeKind, RegistryChangeKind, SessionAppendKind, SessionBusyKind, notifyingStore, createNotifier, scopedNotifier } from './notify.js';
export * from './broadcast.js';

// Re-entering an ambient scope on every pull of an async iterator: what `runAs` does for a tool's deferred body.
export * from './scoped-iterator.js';

// The frames a nested call's marker carries up (CallFrame), and the boot `PermissionGate` a host installs:
// ask through whatever channel is in scope, else answer the request's own `fallback`.
export { callFrame, callFramesOf, withCallFrames } from './call-frames.js';
export { askPermissionGate } from './permission-gate.js';
