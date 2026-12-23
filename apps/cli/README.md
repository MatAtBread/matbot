# @matatbread/matbot-cli

The command-line interface for [matbot](https://github.com/MatAtBread/matbot) — a thin,
composable TypeScript AI harness. Provides the `matbot` command: an interactive REPL and a
single-turn runner, with plugins that hot-load at runtime.

Requires **Node 24.12+** (matbot ships raw TypeScript and relies on Node's native type
stripping; no build step).

## Install

```sh
npx @matatbread/matbot-cli          # run it without installing
# or
npm i -g @matatbread/matbot-cli     # install the `matbot` command
matbot
```

matbot keeps its configuration and data in the directory you run it in. The `plugin` tool installs an
npm plugin into that directory, creating a minimal `package.json` there if it has none. Such a plugin has
its own copy of `plugin-api`; matbot uses the CLI's instead, and reports the other at each start if it is newer
or of another major version. To keep one version, install the CLI into
the project (`npm i @matatbread/matbot-cli`) and run `npx matbot`.

No config file is needed — on first run matbot walks you through setting up a provider. After
that, add capabilities with the built-in `plugin` tool (each is its own npm package):

```
you: add a tool for running shell commands
⚙ plugin { "action": "add", "specifier": "@matatbread/matbot-tool-bash" }
```

## Usage

```sh
matbot                   # interactive REPL (ephemeral session)
matbot "What is 2 + 2?"  # single turn, then exit
matbot --session create  # new persistent session
matbot start             # headless server mode (waits for a frontend plugin)
matbot --help            # full option list
```

Without a global install, write `npx @matatbread/matbot-cli` for `matbot`, or `npx matbot` with a
project install.

See the [main repository](https://github.com/MatAtBread/matbot) and
[Getting Started](https://github.com/MatAtBread/matbot/blob/main/docs/GETTING-STARTED.md) for
the complete guide.

## License

Apache-2.0
