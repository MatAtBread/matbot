# @matatbread/matbot-panel-example

An example [matbot](https://github.com/MatAtBread/matbot) plugin: a control-ui panel over a tool another
plugin owns. A plugin describes panels over its own tools (triggers, workspace, function-tools and
tool-store do); this is the pattern for when it does not, or when a panel should be replaced.

It registers a **Conversations** panel over `sessions`' `session_action`: each conversation with its
title, preview and when it was updated, and verbs to open, rename and hide it. The panel is registered
with `FrontendControlUI` whenever that service is mounted and withdrawn when it is not, so the plugin runs
without control-ui. `sessions` is a devDependency imported with `import type` alone: the panel's calls are
held to `session_action`'s contract, and nothing of `sessions` loads. Without it, the panel's group is not
shown.

A registration under a name already registered replaces that panel until it is withdrawn: name this panel
`providers` and it overrides control-ui's own. The grammar is control-ui's README.
