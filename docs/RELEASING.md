# Releasing matbot

For maintainers publishing matbot's packages.

```
pnpm changeset          # describe the change (one file per change, committed with it)
pnpm version-packages   # consume changesets, then align versions and rebuild the web bundle
pnpm version-align      # just the align + rebuild (after a hand edit, or on a PR)
pnpm publish-check      # dry audit: what would publish, and what would stop it
pnpm publish-all        # preflight → publish → reconcile → verify
```

`publish-check` and `publish-all` run `pnpm typecheck` and `pnpm test`, then
`pnpm check:placement` (a stale plugin table or plugin README header; `pnpm plugin-table` rewrites them)
and `pnpm check:reference` (a stale TOOLS-REFERENCE or API-REFERENCE; `pnpm reference` rewrites them),
and then `apps/cli/test/standalone-install.test.ts` against the registry as the release would leave it
(`npm i @matatbread/matbot-cli` in an empty directory, and the CLI adding a plugin).
Any failure blocks the release. A test that cannot run on the machine (it needs a browser, symlinks, or a script
standing in for `docker`, which Windows cannot run) skips with its reason instead. Skips do not block: they are
listed by reason, and whether to release from that machine is your judgement.

**One release version.** The harness — `core`, `plugin-api` and the apps, the `fixed` group in
`.changeset/config.json` — always carries it, and so does every package *being released*: anything whose
current contents npm does not already have. An unchanged package keeps the version of the release that
last changed it, so a release is not 45 identical bumps to say four things, and a package's number says
which release it last moved in.

The release version is what the registry makes necessary: the lowest version every releasing package can
take — a patch above anything npm has had for a changed package, and at least what npm has for each
harness member. A patch bump written above that is pulled back down, so consuming a changeset over an
already-aligned tree cannot skip a release that never shipped; a major or minor jump is kept, being a
decision rather than an increment. The whole harness moves with it. `changeset version` cannot express
this (it bumps each package from its own number), so `version-packages` runs it and then `--align`, which
rewrites the versions — renaming each package CHANGELOG's fresh heading to match — and rebuilds the web
bundle.

Peer ranges are `workspace:^`, rewritten at pack time from the dependency's own version, so a bump drags
no dependent along. A *major* on `plugin-api` still moves every peer-dependent — `^1.0.0` does not admit
`2.0.0` — so ordinary releases use `patch` or `minor`.

`pnpm publish-all` (`scripts/publish.mjs`) treats **the registry, not a command's exit code, as the
source of truth**: preflight → canary → settle → reconcile → verify. It reads what npm actually
has, publishes only the difference, waits for those writes to become readable, retries anything the
batch left behind, and ends with a **Result block that states plainly how many packages are on npm
and names any that are not**. That sentence is the point of the script — a release should never
leave you reading scrollback to work out what shipped.

Two things it deliberately does *not* trust:

- **A subprocess's exit code.** `You cannot publish over the previously published versions` is a
  failure to *re*-publish something that already succeeded. Every publish result is confirmed by
  asking the registry for that exact version — which is also why it stays correct when the child
  inherits the terminal and prints nothing we can capture. The one wording it does read is a 409 /
  `EPUBLISHCONFLICT` ("previously staged"), because npm can only say that once the version is written:
  it is reported as *landed, npm not yet readable* and left to Verify, and nothing is marked ✗ until
  Verify has finished.
- **A version merely existing on npm.** Preflight packs every already-published package with `pnpm pack`
  and compares it file by file against the tarball npm serves. 0.4.14 reported five packages as published
  while npm served their pre-edit code, because each had been changed without a bump.
- **A read taken the instant a write returns.** npm's read path is a CDN that lags its write path;
  a brand-new package's first version has been measured taking over two minutes to appear. Acting
  on that read is what turns a *successful* release into a screen of E403s.

The practical consequence: **a failed release is fixed by running it again.** It resumes from live
registry state rather than replaying a transcript, so re-running skips what landed and finishes
what didn't. There is no manual clean-up path and no need to work out which of ~45 packages made it.

Preflight blocks on the things that kill a whole run — an expired npm token (checked against the
registry, because an expired token looks identical to a good one on disk), a dirty tree, an entry point
missing from disk or excluded by `files`, a `workspace:` range naming something unpublishable, a
**STALE** package (its contents differ from the same version on npm; the report names each file, the commit
that last touched it, and the next free patch number), and a package **BEHIND** npm (its local version is
lower than npm's highest). A published package whose only change is newer dependency ranges produces a
single advisory line, not a block: the code is the same. Each unconsumed changeset is listed as *pending*
or *redundant* (every package it names is already on npm unchanged), with a loud warning when a redundant
changeset asks for a `minor`. It also blocks on **VERSIONS** — a harness member or a releasing package
not at the release version, listed with the move each needs — and on a **WEB BUNDLE** whose committed
`dist/` differs from a fresh assemble: the bundle bakes every bundled package's source and version, and
nothing else notices a forgotten rebuild, since `pnpm pack` just copies the stale file. Both are fixed
by `pnpm version-align`. A spread of versions across unchanged packages is expected and not reported.
Anything that merely *ships
imperfectly* — a missing `files` field, changesets accumulated since this version was cut — warns
and gets out of the way.

**`publish-all` is the only way to publish.** Every package carries a `prepublishOnly` guard that
refuses unless `MATBOT_PUBLISH_ALL` is set, which only this script sets — so a bare `pnpm publish` or
`changeset publish` fails instead of skipping every check above. `prepublishOnly` never runs for a
consumer installing the tarball, and the content comparison ignores that exact script, so adding it did
not make every package STALE. A package without it is blocked (**GUARD**); `pnpm version-align` adds it.

`--check` audits without publishing and needs no npm login. `--dry-run` runs everything except the
publish calls. `--no-git` skips tag pushing, and the clean-tree gate only under `--check` or `--dry-run`:
a real publish always needs a clean tree, since every other check reads the working tree.
`--skip-typecheck` leaves out `pnpm typecheck`, the slowest check, for a re-run of a preflight whose typecheck
already passed on the same code; the summary says it was not run. Once Verify passes, the per-package
tags are pushed to origin, and `--release vX.Y.Z` also moves the umbrella tag to HEAD, pushes it and
retargets the GitHub release. Every PR runs `node scripts/publish.mjs --check --no-git --allow-unpublished`
(`.github/workflows/publish-check.yml`), so an edited package that was not bumped fails on that PR
rather than on release night. `--allow-unpublished` stops a bumped-but-unpublished package from
counting as a failure there. The script's decision logic lives in `scripts/publish-lib.mjs`, tested
in `apps/cli/test/publish-lib.test.ts`.

## Rehearsing against another registry

`--registry <url>` sends a whole run (every read, the publish itself and the standalone install test) to
another registry, such as a local [Verdaccio](https://verdaccio.org). Without it the target is npmjs.

```
npm login --auth-type=legacy --registry http://localhost:4873
pnpm publish-check --registry http://localhost:4873
pnpm publish-all   --registry http://localhost:4873
```

A rehearsal runs the same checks as a release, a clean tree included, but creates and pushes no tags. It
refuses `--release` and `--align`, because tags and version numbers must come from npmjs.

**Use the option, not an environment variable.** npm and changesets read `npm_config_registry`; pnpm ignores
it and reads `pnpm_config_registry`. Setting only the first checks one registry and publishes to the other.
The script sets both, for npmjs too. It also refuses to run if an `.npmrc` sets `@matatbread:registry` to
anything but the target, since that line would win.

To rehearse the same version again after changing the code, unpublish it from the rehearsal registry (the
**STALE** report gives the command). Do not bump the version.

To install what was rehearsed, put this in the `.npmrc` of the project you are testing in:

```
@matatbread:registry=http://localhost:4873/
```

Browser pages are not covered: they load `host-web` and plugins from jsDelivr, which serves only what is on
npmjs.

## The credential must be a granular access token

`npm login` writes a **browser-session** token. npm accepts it for reads — `npm whoami` is happy —
but demands a 2FA one-time code when you actually publish, whatever the account's 2FA mode says.
A batch publish has nowhere to prompt, so every package fails with `ERR_PNPM_OTP_NON_INTERACTIVE`.

Use a **Granular Access Token** instead (npmjs.com → Access Tokens → Generate New Token → Granular),
with Read/Write on the `@matatbread` scope, in `~/.npmrc`:

```
//registry.npmjs.org/:_authToken=npm_xxxxxxxx
```

Granular tokens publish without an OTP — that is what they are for. For a one-off release on a
session token, `pnpm publish-all --otp <code>` passes one code to the whole batch.

Note there is deliberately **no preflight check for this**. Reads and even a dist-tag write both
succeed on a credential that publishing will reject, so any such check would hand you a confident ✓
and then fail anyway. Instead the script publishes **one canary package first** and stops if it
fails — same cost, but you find out after one package rather than forty-five.
