import { PLUGIN_API_VERSION } from '@matatbread/matbot-plugin-api';
import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { describeFunctions } from './panel.js';
import { describeStores } from './stores.js';

export { describeFunctions, functionsPanel } from './panel.js';
export { describeStores, storePanel } from './stores.js';

let withdrawPanels: (() => void) | undefined;

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  manifest: { description: "More control-ui panels: a Functions panel for function-tools' defined functions, packages and session functions, and one panel per store that tool-store manages." },
  async setup(services) {
    const stopFunctions = describeFunctions(services);
    const stopStores = describeStores(services);
    withdrawPanels = () => { stopFunctions(); stopStores(); };
  },
  async teardown() {
    withdrawPanels?.();
    withdrawPanels = undefined;
  },
};
