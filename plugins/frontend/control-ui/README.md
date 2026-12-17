# @matatbread/matbot-control-ui

This is a [matbot](https://github.com/MatAtBread/matbot) plugin.

It offers `FrontendControlUI`, a registry of JSON panel descriptions: how to list some tool's results, how
each row's fields are shown, and what can be done to a row (a tool call, or a prompt submitted to the
session, so a gate can ask). A frontend renders them however suits it; a plugin, or a supplementary one,
registers them. It registers five of its own: plugins, permissions, triggers, files and attachments.

```ts
services.mounted.observe({ key: 'FrontendControlUI', replay: true }, m => {
  const reg = m.FrontendControlUI.register(myPanel);   // refused, naming each problem, if malformed
  // reg.withdraw() on teardown
});
```

The `control_ui` tool lists the registered panels (`list`) and checks a description (`check`): its structure
always, and each tool call against the live tool types when tool-types is loaded.

The grammar, and the reasoning behind it, are in
[docs/PLUGIN-UI.md](https://github.com/MatAtBread/matbot/blob/main/docs/PLUGIN-UI.md).
