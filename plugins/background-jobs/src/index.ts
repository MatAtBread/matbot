import type { MatbotPluginSpec } from '@matatbread/matbot-plugin-api';
import { createBackgroundJobsPlugin } from './jobs.js';
import { inProcessRunner } from './in-process.js';

export * from './jobs.js';
export { inProcessRunner } from './in-process.js';

const { tools: jobTools = [], ...jobs } = createBackgroundJobsPlugin({
  description: 'Background jobs — now, at a time, or on an interval — that report into a conversation by appending to it. '
    + 'Jobs run in this process; @matatbread/matbot-background-jobs-node runs each in its own.',
  runner:      inProcessRunner,
});

const OWN_PROCESS = '@matatbread/matbot-background-jobs-node';

// Whether this setup() got as far as starting: the state teardown() clears may be shared with
// `matbot-background-jobs-node`, which imports ./jobs.js, so clearing it after refusing would stop that one's jobs.
let started = false;

/** Jobs run in this process, on an ephemeral run — the cross-runtime choice, and the browser's only one. */
export const plugin: MatbotPluginSpec = {
  ...jobs,

  // Refused, where a later plugin usually replaces an earlier: replacing the tools would leave the other's
  // scheduler running, and unloading this one would not give it its tools back. `-node` refuses likewise.
  async setup(services) {
    if (services.plugins().some(p => p.name === OWN_PROCESS)) {
      throw new Error(
        `${OWN_PROCESS} is already loaded, and does the same job: this plugin offers the same tools over the same stored jobs, ` +
        `and runs them in matbot's own process instead. Load one or the other. To use this one, remove ${OWN_PROCESS} first.`,
      );
    }
    started = true;
    // Registered here and not as `tools`, which would replace the other plugin's before setup() could refuse.
    for (const tool of jobTools) services.tools.register(tool);
    await jobs.setup?.(services);
  },

  async teardown() {
    if (!started) return;
    started = false;
    await jobs.teardown?.();
  },
};
