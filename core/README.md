# @matatbread/matbot-core

The core runtime for [matbot](https://github.com/MatAtBread/matbot) — a thin, composable
TypeScript AI harness.

It contains the agentic loop, hook dispatch, the plugin loader, security (`VaultImpl`,
principal origin), the default permission policy, and the default in-memory knowledge index. An
**app** stands a machine up from it with `assembleMachine` — the CLI and the web bundle do, and so can
your own program, with `@matatbread/matbot-plugin-api` beside it: `MemoryStorageBackend` (from its
`./storage-base`) for storage, and any plugins it chooses. Its root exports what a host stands a machine
up with, and nothing else. No plugin imports it: a plugin reaches the machine through what `setup()` is
handed.

To embed it, see *Embedding matbot in a Node application* in
[DEVELOPING.md](https://github.com/MatAtBread/matbot/blob/main/docs/DEVELOPING.md), and the smallest
working program, [`examples/minimal-matbot`](https://github.com/MatAtBread/matbot/tree/main/examples/minimal-matbot).

The helpers for writing a provider or a storage backend are `@matatbread/matbot-plugin-api`'s subpaths,
`./providers-base` and `./storage-base`.

Depends only on [`@matatbread/matbot-plugin-api`](https://www.npmjs.com/package/@matatbread/matbot-plugin-api).
Ships as raw TypeScript, importing its own files as `./x.js`, and requires **Node 24+** or a bundler.
Node's native type stripping alone is not enough once the package is under `node_modules`: start your
program with `node --import @matatbread/matbot-host-node/register`, which registers the two module hooks
it needs (or copy the dozen lines of them, as `examples/minimal-matbot` does).

See the [main repository](https://github.com/MatAtBread/matbot) for the full design guide.

## License

Apache-2.0
