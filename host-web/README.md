# @matatbread/matbot-host-web

What a web page needs to embed [matbot](https://github.com/MatAtBread/matbot) that
`@matatbread/matbot-core` cannot hold, because it uses browser APIs and core must also run in Node. Not a
plugin: a page building a machine with `assembleMachine` imports these and passes them in. The same names
as `@matatbread/matbot-host-node`, so assembly reads the same on either platform. Where secrets,
configuration and the list of plugins come from is the page's own choice.

## Loading it

matbot's packages are TypeScript source, so a page does not import them from npm directly. This package's
**`dist/matbot-host-web.js`** holds core, plugin-api and host-web with their types stripped. Load it with a
classic `<script>`, **before any module script**: it installs an import map naming the three packages, so
the page's own modules, and every plugin the page loads later, import them by name and share one copy.

```html
<script src="https://cdn.jsdelivr.net/npm/@matatbread/matbot-host-web@0.7/dist/matbot-host-web.js"></script>
<script type="module">
  import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
  import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
  import { createHost, installCarriers } from '@matatbread/matbot-host-web';

  installCarriers();
  const { services, loaded } = assembleMachine({
    bootBackend: new MemoryStorageBackend(),
    vault:       new VaultImpl({ /* keys from wherever the page gets them */ }),
    providers:   new ProviderRegistryImpl([['jimmy', { name: 'jimmy', module: '@matatbread/matbot-provider-chatjimmy', model: 'llama3.1-8B' }]]),
    version:     '1.0.0',
    host:        createHost(),
  });
  await services.loadPlugin('@matatbread/matbot-provider-chatjimmy');
  loaded();
</script>
```

[examples/web-embed](../examples/web-embed) is a page built this way.

## `@matatbread/matbot-host-web`

- `installCarriers(principal?)` — one principal for the whole page (an anonymous web user unless given),
  and token accounting for one turn at a time.
- `createHost({ known?, cdn?, sucrase?, isSubAgent? })` — what `assembleMachine` takes as
  `host`. A plugin is one the page already has (in its import map, or `known`), a URL or path to a
  package, or an npm package name, fetched from `cdn` (jsDelivr by default) as `<cdn><name>/package.json`.
  A fetched plugin's TypeScript is stripped in the page by sucrase, imported from esm.sh unless `sucrase`
  says otherwise, and its bare imports resolve through the page's import map. The tool contracts a fetched
  plugin's source declares are read as it is stripped, and a `known` plugin's from its entry, and stamped
  on the plugin as `toolContracts`, where `@matatbread/matbot-tool-types-browser` (the browser's
  `ToolTypeIndex`) reads them.
- `contractsOf(sources)` — the tool contracts a plugin's modules declare, read without a compiler: what a
  build puts in a `known` entry's `toolContracts`.

## `@matatbread/matbot-host-web/build`

For a build in this repository: `buildHostWeb(outFile?)` writes the page script, and the module collection
and type stripping it is made with, which `apps/web-bundle` builds `matbot.html` from.

Storage is a plugin's: `@matatbread/matbot-browser` exports `BrowserStorageBackend` (IndexedDB + OPFS), and
`@matatbread/matbot-plugin-api/storage-base`'s `MemoryStorageBackend` persists nothing.
