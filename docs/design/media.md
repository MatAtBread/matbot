# Media

Why images, PDFs and audio travel by two separate paths, and why a session only ever holds references to them. [CLAUDE.md](../../CLAUDE.md) states these rules in short; this page explains them.

## Media

This page is the reasoning. What core does with an image, PDF or audio clip, and what a frontend, storage
backend or adapter must provide, is in [MEDIA.md](../MEDIA.md), which this page does not repeat.

Two paths, no overlap, told apart by **who owns the bytes**: tool media (the model pulled it) and session
media (a person attached it). A model referring to a *workspace* file transfers no ownership and needs no
new mechanism. It calls a tool, which pulls: `workspace_action show`.

### Tool media — the pull path

**The model pulls media; nothing pushes it.** Tool media is the mirror of a marker: a marker is persisted
and invisible to the model; media is visible to the model and never persisted.

**Never persisted.** The transcript records what a tool *returned*, not the bytes it *showed*. So a session
cannot accumulate base64, and no exit path has to remember to strip it. A later turn needing the bytes calls
the tool again, the same pull the model already made.

**A result cannot substitute for the event.** A result is a value in the transcript, so base64 there is 4/3
of the file persisted **and** re-sent every later round, for something the model cannot see at all. That
was the trap `workspace_action read` + `encoding: 'base64'` set, before `show` existed. The two are not
interchangeable, and no description makes them so.

**Rest-of-turn, not next-call-only.** Withdrawing content the model has already seen breaks the prompt cache
from that point. It also leaves the model referring to something no longer there. The cost is that a large
document is re-sent every later round, which is why a tool hands over the smallest thing that will do.

**No `FileStore` dependency, by construction.** `files` is optional on both `RunSessionOpts` and
`ToolContext`, so routing media through it would make multimodal impossible without one. Core never asks
where a tool got the bytes: a `FileStore`, an HTTP fetch, a chart rendered in memory. Storage reads are the
tool's concern; the loop's concern is the wire.

**Not a `PipelineEvent`.** Nothing durable backs it, so a frontend drawing it live would show something that
vanishes on reload.

### Session media — the push path

**What persists is always a reference**, the one absolute rule, with no exception to police. The
alternative is measurable: `store.set` runs at turn start *and* at every turn end, two whole-document
writes plus a read. A 5MB image inlined is ~6.7MB of base64 riding every one of them, for the rest of the
session.

**By value at the door.** By-value is a *boundary form*, not a wire format. It exists because Telegram has no
upload-in-advance leg and cannot have one: bytes arrive *with* the message. Rewriting in `open()` means one
place that every frontend inherits. The web composer posts inline for the same reason, which also dodges the
pre-session draft-key problem (the client creates its session lazily on first send).

**`UserContent` is a narrow subset of `MessageContent`, deliberately.** A submission crosses a wire boundary.
Widening it to the full union would let a client post a forged `tool-result`, `thinking` block or `marker`
straight into persisted history. A whitelist of arms, not a blacklist, rejects an arm a later plugin-api
adds rather than admitting it by omission.

**An attachment is a file in the `FileStore`, not a service.** `FileMetaData` already carries what session
media needs, so every backend holds attachments unchanged. The namespace is a convention, like a store's
name, so a reader outside core writes `'session-media'` rather than importing a constant.

There was a `MediaStore` key until 0.6.1: an alias of `FileStore`, a swap-member whose boot default was the
host's file area, so that media could sit on another medium than sessions. Nothing ever registered one, and
it split what was one store. Half the readers went through `MediaStore` (core, `GET /media/`, media-query)
and half through `FileStore` (`GET /files/`, `url_for_resource`, the control-ui `file` verb). They agreed
only while the two were the same object. A separate one also walked round a partitioning backend's
`FilePartition`: `GET /media/` resolved the `~<partition>` token through the backend, then read the media
store. Media on another medium is now the storage backend's business, as partitioning is.

**Refuse at the boundary, naming the file.** The alternative is a provider 400 part-way through a turn the
user already believes was sent, with no way back. The per-file cap **is** the residency budget, not a second
number. A larger file can never be resident. Admitting one would store it and charge it to the session
total, then degrade it to a note every turn: accepted, permanently invisible, and with no boundary having
said a word. The session total is **derived** by summing what the store holds, never a counter, which is
wrong after a restart, a swap, or anything deleting a file behind it.

Three refusals are about *what* rather than how big, and each guards the same failure. Once a `file-ref`
is in history it resolves into every later outgoing copy, so a type the endpoint rejects fails the session
for good, not one turn.

- **The magic-byte check** covers only the types an endpoint decodes itself and 400s on (PNG, JPEG, GIF,
  WebP, PDF). It is not a validity check: only the provider can know a file is structurally broken. For
  `text/*`, audio or an octet-stream nothing is known, and guessing would refuse valid files.
- **`image/*` is the one prefix that cannot be admitted by prefix alone.** A provider *tries* to decode
  whatever the image arm carries and 400s on what it cannot; any other arm degrades to a text note.
  `workspace`'s `showArm` deliberately admits every `image/*` but SVG. Its media is wire-only, so a rejected
  type costs one turn there, where here it costs the session. Do not unify the two.
- **A caller-supplied `file-ref` is checked against the session that owns it.** A `fileId` on the wire is the
  client's word about which bytes to send, and the resolver inlines what it is handed. `allowed` cannot
  separate one session's media from another's, every put setting it true. `sessionId` + namespace can, and
  is strictly the stronger check.

All of these live at the submission boundary because it is the only point that knows the session *and* has
a channel to say no. The runner could only drop a block silently, mid-turn, for something the user watched
itself attach.

**A model names an attachment by the id it is shown beside it.** A model never sees a `file-ref`: it gets
bytes, which carry no id or name, or a note. The id is an address within the session, so it can only find
that session's attachments, which makes the lookup its own access check. It adds a stable line to the wire,
costing a few tokens and no cache. Until a tool could resolve it, an attachment no adapter could send was out
of reach: given seven STEP files as `[Document: x]`, a model took 27 calls to reach one, through the UI's
public URL.

**Whether a file is text is read from its bytes, not its type.** A type is whatever the sender's OS had for
the extension, and a list of extensions is never finished. No real binary format passes the test, and PDF
is excluded by name, being one an endpoint reads itself. It was refused before as "deciding that binary is
text because it happens to decode", which weighed a mistake that does not happen against one that did.

**Long text is excerpted.** Text is the arm charged by length, and an attachment is re-sent every round.
Those seven STEP files were 973KB, some 400,000 tokens a round, where a photograph that size is a couple of
thousand. That is well inside a budget sized for photographs.
The cap is in `resolveSessionMedia`, not the adapters' `textDocument`. A `single_turn` without tools sends
what it is given in full, having no way to open a file. It is how a machine with no file tool still gets a
long document in front of a model. `show` refuses text for the same reason the cap exists.

**A note about missing contents says they are missing.** A bare name reads to a model as a file that was
handed over and got lost.

**Residency is a byte budget, computed once per turn.** The cost is denominated in bytes: three turns is a
fine window for a thumbnail and a ruinous one for a 40MB PDF, and a count cannot tell them apart.
Recomputing per *round* would let a message fall out of the window between two provider calls. That busts
the prompt cache and leaves the model referring to something no longer there.

**Resolution is keyed per ref and spliced per block.** The message's content array is not final when
resolution runs. A raced `screen` verdict folds durable `robo-user` blocks onto the user message *inside*
the round loop. An array computed at turn start would drop them from every later round: persisted and on
screen, but never sent.

**What an endpoint refuses is learnt by sending it** (`withdrawMedia`). Which types an endpoint decodes is
not knowable in advance and changes without notice: an Anthropic-compatible shim refuses a PDF source the
protocol defines. So there is no per-provider or per-model list of types; it would be stale the day a model
shipped. Withdrawing is the one re-issue in the runner, and not the retry *Reporting failures* rejects.
Nothing ran, the request differs, and the failure goes to the party that can act on it this turn.

**Referential integrity is the storage backend's job.** Whether bytes live inline in the session document
or in a blob store is the `FileStore`'s business and must not leak above the door. That is why a text-only
`StorageBackend` implements *nothing*, and why `cut`/`fork`/`split`/`compact` keep working. The first three
move whole messages. `compact` keeps every `file-ref`, because a stripped ref would leave the bytes stored
but unreachable, the attachment id being an address within the messages.

**Serving media applies no gate the route invents.** Whether bytes may leave the box is `allowed`, a flag
the store persists. Which file area an id resolves in is the backend's, via `FilePartition`. Access control
belongs to the layer implementing storage, not the layer exposing it: a UI can lie about a principal.

Known-benign: a semantic back-reference ("that image I uploaded") cannot survive a `split` that leaves the
media on the far side. "I can't see any uploaded image" is the *correct* answer there, and is visible to the
user. Structural integrity, bytes travelling with their message, is a separate thing and is preserved.

Still open: sweep-on-session-delete has no contract, because `session_action` has no `delete` action to
hang one on. Nothing leaks today, since media is `sessionId`-scoped and therefore enumerable. Define it
when a delete exists.
