# minimal-matbot

The smallest useful matbot: a machine built from `@matatbread/matbot-core` and
`@matatbread/matbot-host-node`, which reads a prompt from stdin, runs one turn against the
[chatjimmy](../../plugins/providers/chatjimmy) provider (a hosted llama endpoint that needs no API key)
and streams the reply to stdout.

```sh
pnpm install            # once, from the repository root
cd examples/minimal-matbot
echo "Why is the sky blue?" | pnpm start
```

## What is in it

[index.ts](index.ts) builds the machine with `assembleMachine`. A host supplies:

- **Carriers**, which say whose behalf the work is done on: host-node's `installCarriers(me)`. A server
  calls `runAs` for each request as well.
- **Storage.** `MemoryStorageBackend` keeps nothing after the process exits.
- **A vault**, for `${NAME}` secrets. Here it is empty, since chatjimmy needs no key.
- **The providers.** One here, with tool calling switched off, so this is a plain question and answer.
- **The host members**, from host-node's `createHost`. A provider's `module` is a plugin, loaded from
  `projectDir`, where this package's dependencies are installed.

It runs under `node --import @matatbread/matbot-host-node/register`, because matbot's packages are
published as TypeScript source. Each turn's events are an `AsyncIterable`; this prints the `text-delta`
events and exits at `idle`.

## Going further

- **Files kept between runs:** boot on `FilesystemStorageBackend` from
  `@matatbread/matbot-storage-filesystem`. See *Embedding matbot in a Node application* in
  [docs/DEVELOPING.md](../../docs/DEVELOPING.md), and
  [apps/cli/test/embedder.test.ts](../../apps/cli/test/embedder.test.ts).
- **Plugins fetched at run time:** `createAcquirer` from `@matatbread/matbot-host-node/fetch`, as
  `createHost`'s `acquire`.
- **Tools:** call `services.loadPlugin('@matatbread/matbot-tool-whoami')` after adding the package as a
  dependency. chatjimmy's endpoint has a window of about 6k tokens, so for anything real choose a
  provider with a larger one.
- **The floor is core alone**: [apps/cli/test/core-alone.test.ts](../../apps/cli/test/core-alone.test.ts)
  builds a machine with nothing else.
