export { createAcquirer } from './acquire.js';
export type { Acquirer, AcquirerOptions } from './acquire.js';
export {
  classifySpecifier, canonicalLocalSpecifier, fetchRemoteManifest, materializeRemote, mirroredRemoteEntry, restoreRemote,
  discardRestore, releaseRemote, remoteDependencyNotes, githubToHttps, hostOwnPackageDir, hostPackageDirFrom,
} from './remote-cache.js';
export type { Classified, MaterializedRemote, RemoteManifest } from './remote-cache.js';
export {
  planProvision, applyProvision, discardProvision, planRemoteProvision, applyRemoteProvision, discardRemoteProvision,
  removeProvisioned, localProvision, registryManifest, npmRegistry, isRegistryRange, runCommand,
} from './provision.js';
export type { ProvisionPlan } from './provision.js';
export { mirrorPath } from './cache-layout.js';
export { exportsEntry } from './package-exports.js';
export { detectPackageManager, addFlags } from './package-manager.js';
export { pluginRoot, fingerprintDir, pluginFingerprint, recordLoaded, loadedFingerprint, forgetLoaded } from './fingerprint.js';
