# @matatbread/matbot-tool-types-browser

The browser's `ToolTypeIndex`. Node's (`@matatbread/matbot-tool-types`) compiles each tool's `ToolContracts`
augmentation; a page has no compiler and no source, so this one declares each loaded tool from, in order:

- its `toolContract` string, for a tool built at run time (a function-tools function, a tool-store store);
- the contracts the host stamped on its plugin (`MatbotPlugin.toolContracts`): baked by a bundle's build,
  or read by `@matatbread/matbot-host-web` from a fetched plugin's source as it strips it;
- otherwise its `inputSchema`, as params with an `unknown` result, and it is left out of `wireContracts()`.

`check()` checks nothing and says so (`checked: false`).
