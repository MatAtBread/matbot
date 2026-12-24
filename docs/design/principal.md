# Security principal

Why the identity a piece of work runs as is carried ambiently rather than passed as an argument, and the details that make that safe. For the idea in brief, see [The ideas behind matbot](../IDEAS.md#7-identity-travels-with-the-work). [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Security principal

A `Principal` (`{ id, type }`) is the operation origin, carried **ambiently** (not threaded through signatures):

- `currentPrincipal()` — identity in force; throws outside any scope
- `tryCurrentPrincipal()` — `undefined` instead of throwing
- `runAs(principal, fn)` — establish for async extent
- `enterPrincipal(principal)` — imperative entry (throws on re-entry)

**Why ambient.** The principal must survive tool-use boundaries into `Store`/`FileStore`/`Vault`/`KnowledgeIndex`/`singleTurn()`. Threading makes security opt-in; ambient propagation is un-forgettable.

**`runAs` covers deferred work, because the natural thing to write returns it.** A generator's body does not
begin until the first pull, so an iterator returned out of the scope carried its whole extent outside it —
and the tool ABI (`executor.execute()`) returns exactly that shape, which made a host wiring its own tool
invocation reach for the broken form first. Worse than a throw: a host that entered a boot principal read a
*plausible* one, so nothing looked wrong. So `runAs` re-establishes the identity around each pull of a
returned async iterator, and unwraps a native promise to find one behind an `async () => execute(…)`. The
value stays what it was — the wrapper is a Proxy over the four pull points, so a class-based iterator keeps
its own members, its prototype and `instanceof`; an exotic thenable is left entirely alone, since
`PromiseLike.then` need not return a promise and adopting one would hand back a different object. Two
things are deliberately *not* rescoped: the caller's own continuations (a `catch`/`finally` chained onto the
result runs in the caller's flow — the alternative extends a privilege rather than dropping one), and an
iterator nested inside a returned object (`{ events }`), which no structural check can reach.

**Nesting is not a new rule, and a returned *function* is not bound.** `runAs(A, () => runAs(B, () => gen()))`
stacks two wrappers and every pull resolves to B — the same answer plain nesting gives with no iterator in
sight, at one extra carrier entry per layer per pull. A returned function is deliberately left alone, because
the asymmetry that put the iterator wrap *inside* `runAs` does not hold for it: an iterator has exactly one
thing that can be done to it, and pulling it IS the deferred half of the operation the scope was opened for,
which the caller cannot spell from outside. A function is a *new* operation the caller starts later, N times,
and the spelling is theirs and obvious — scope the call, not the construction (`() => runAs(p, () => fn(x))`).
Binding one would pin an identity onto every future invocation, including the ones meant to run as someone
else: privilege extension, the same thing rejected for a patched thenable's continuations. And nothing
distinguishes a deferred body from a factory result — `typeof value === 'function'` is equally true of a
class (a naive wrap breaks `new`), an unsubscribe function, and a comparator, where the iterator test names a
specific ABI shape. If a host seam ever genuinely wants it, that is an explicit `bindPrincipal(p, fn)` the
author opts into, because there the identity is a *decision* rather than a repair.

**It does not generalise to the machine hold or the usage scope.** `machineBusy` and `withUsageScope` have
the identical `() => T` shape and the identical footgun, and must keep the documented warning instead: an
identity is a re-entrant label, whereas a hold and a roll-up settle when `fn` does. Re-acquiring the hold per
pull is not holding across the stream (and would re-enter the admit barrier every yield), and a usage scope
rolls up on settle, so a later pull's entries would land after the roll-up. `contextSwitch(p, () => gen())`
therefore gets the right identity and still releases the hold early.

**Platform split:** node uses `AsyncLocalStorage`-backed carrier (in `host-node`); browser/single-principal uses constant carrier (in plugin-api).

**Establishment points:** entry-only — CLI `enterPrincipal`s boot principal; web server `runAs` per request; telegram `runAs` per message; `SessionRunner.pump` wraps each turn in `runAs(submitter)`.

**Boot principal resolution** (platform-specific entry concern):
- Node: `--principal` flag → `MATBOT_PRINCIPAL` env → `matbot.yaml` `principal:` → `systemPrincipal()`
- Browser: `BrowserConfig.principal` or anonymous `web-user`
- Web: `WebPrincipalResolver` from registry, resolved at request receipt
- Cross-process: serialized via env, re-established at child entry

