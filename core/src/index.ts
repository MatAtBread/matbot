// What a host stands a machine up with. The rest of core is the machine's own: its tests reach it by a deep
// path, and a plugin reaches the machine through what `setup()` is handed.
export { assembleMachine, preScanStorage } from './assemble.js';
export type { AssembleOptions, AssembledMachine, HostGate, HostMembers, PreScannedStorage } from './assemble.js';
export { loadPlugins } from './loader.js';
export type { LoadRequest } from './loader.js';
export {
  getFailedPlugins, getPluginNameForSpecifier, getRegisteredPlugins, getSpecifierForPlugin, recordFailedPlugin, teardownPlugins,
  unloadPluginBySpecifier,
} from './registry.js';
export { createPluginTool } from './plugin-tool.js';
export { createProviderTool } from './provider-tool.js';
export { ProviderRegistryImpl } from './provider-registry.js';
export { VaultImpl } from './security/vault.js';
export { systemPrincipal } from './security/grants.js';
export { createSerialUsageCarrier, installUsageCarrier } from './machine/usage-context.js';
export type { UsageCarrier, UsageScope } from './machine/usage-context.js';
export { usageByProvider } from './usage.js';
export { makePluginSettings } from './settings.js';
export type { SettingsDoc } from './settings.js';
export { wireDescription } from './session-runner.js';
