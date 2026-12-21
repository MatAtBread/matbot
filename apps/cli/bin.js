#!/usr/bin/env node
// Installed entrypoint (`matbot`). The repl/start npm scripts pass `--import ./register.js` on the
// node command line, but a published bin can't inject node flags into its own invocation — so we do
// the equivalent in-process: importing register.js (a static import, fully evaluated first) installs
// host-node's module hooks, then we load the CLI.
import './register.js';
await import('./src/index.js');
