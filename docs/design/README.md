# Design notes

These pages explain *why* matbot is built the way it is. Each one takes a subsystem, states the
decisions made about it, and gives the reasoning: usually a problem that was hit, the alternatives that
were tried, and why they were rejected.

They are written for people changing matbot itself, or for anyone who wants to understand a rule before
relying on it. They are detailed and fairly dense. If you're new, read
[The ideas behind matbot](../IDEAS.md) first: it covers the same ground in plain terms, and links back
here for the detail. [CLAUDE.md](../../CLAUDE.md) states the rules themselves in short form.

## The pages

**[architecture](architecture.md)**: where each piece of code belongs (`core`, `plugin-api`, a host
package, an app or a plugin), how a plugin is acquired versus managed, how a machine is assembled at
startup, and how hot-reload keeps a reloaded plugin fresh.

**[services](services.md)**: how plugins find each other's services without depending on each other,
how a service such as the storage backend can be swapped while turns are running, and how to write to a
session safely from outside its turns.

**[principal](principal.md)**: why the identity a piece of work runs as is *ambient* (carried
automatically) rather than passed from function to function, and the details that keep that correct for
streams and deferred work.

**[permission gates](permission-gates.md)**: why a privileged action only *declares* that it needs
acceptance and a replaceable policy *decides*, why an unknown gate asks rather than allows, and how
stored answers are kept and migrated.

**[function bodies](function-bodies.md)**: what code written by the model may import and reach, why
imports are by name only, and how secrets a function obtains are handled.

**[tools](tools.md)**: why related operations share one tool with an `action` field, and how a tool
call's input is validated on every route into matbot.

**[hooks and triggers](hooks-and-triggers.md)**: why hooks are organised by job, and why triggers exist:
the problems an earlier system with a long always-on prompt ran into, and the "gradient" from advice the
model may ignore to facts compiled into code.

**[turns and sessions](turns.md)**: sub-turns, running many in parallel, machine-written turns
(robo-submit), detaching a long turn from the conversation, keeping intermediate results in a session,
and markers.

**[storage](storage.md)**: how stores and file stores are designed, compare-and-swap writes, and
partitioning data per user.

**[providers](providers.md)**: provider profiles and aliases, and why Anthropic's signed thinking blocks
are stored exactly as they arrived.

**[media](media.md)**: why images, PDFs and audio travel by two separate paths, and why a session only
ever holds a reference to them.

**[notifications](notifications.md)**: why every "something changed" fact goes through one channel, and
why a notification says *what* changed but never the new value.

**[accounting and failures](accounting-and-failures.md)**: how the cost of each model call is recorded
and attributed, and why matbot reports failures (with a class saying whether retrying could help) but
never retries them itself.

**[configuration](configuration.md)**: why default plugin settings sit underneath stored settings
instead of being copied into them, and how the data directory is laid out.
