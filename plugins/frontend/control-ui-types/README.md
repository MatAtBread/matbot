# @matatbread/matbot-control-ui-types

This is part of [matbot](https://github.com/MatAtBread/matbot). It is not a plugin.

It holds the types of [control-ui](../control-ui): the panel description grammar, the views `control_ui`
returns, the `FrontendControlUI` service (as a `MatbotServices` augmentation) and the `control_ui` tool's
contract. A plugin that describes its own panel depends on this package, not on control-ui, and imports it
with `import type`:

```ts
import type { Panel, Registration, TypedCall } from '@matatbread/matbot-control-ui-types';
```

That import compiles to nothing, so this package is never loaded, and the plugin runs where control-ui is
not installed, without its panel. It has no `matbot-plugin-*` keyword, so the loader and plugin discovery pass over
it.

Types alone: a class or function belongs in control-ui. A test holds every file here to compiling to
nothing.

The grammar, and how to register a panel, are in [control-ui's README](../control-ui/README.md).
