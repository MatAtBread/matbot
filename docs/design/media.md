# Media

Moved unchanged from `CLAUDE.md`, which keeps the short form of these rules.

## Media

Two paths, no overlap, distinguished by **who owns the bytes**:

| | Carried as | Resolved by | Lifetime |
|---|---|---|---|
| **Tool media** — the model pulled it | nothing; wire-only | the runner, from the tool's `model-content` event | dies with the turn |
| **Session media** — a person attached it | a `file-ref` in the message | the runner, from the `FileStore` | dies with the session |

The runner therefore never guesses which store an id belongs to: it only ever resolves session media.
A model referring to a *workspace* file transfers no ownership and needs no new mechanism — it calls a
tool, which pulls (below): `workspace_action show`.

### Tool media — the pull path

The model **pulls** media; nothing pushes it. A tool yields `{ type: 'model-content', content: ModelContent[] }` —
the inline arms of `MessageContent` (`image` / `document` / `audio`), bytes plus a mime type. The runner
pins them directly after the tool message they answer and splices them into the **outgoing copy** for
the rest of the turn. The mirror of a marker: a marker is persisted and invisible to the model; media is
visible to the model and never persisted.

**Never persisted** — the transcript records what a tool *returned*, not the bytes it *showed*, so a
session cannot accumulate base64 and no exit path has to remember to strip it. A later turn needing the
bytes calls the tool again.

This is also why a tool that has bytes cannot serve them through its *result* instead. A result is a
value in the transcript, so base64 there is 4/3 of the file persisted **and** re-sent every later round,
for something the model cannot see at all — the exact trap `workspace_action read` + `encoding: 'base64'`
was, before `show` existed. A tool holding something the model should look at yields `model-content` and
returns metadata; the two are not interchangeable, and a description cannot substitute for the event.

**Rest-of-turn, not next-call-only** — withdrawing content the model has already seen breaks the prompt
cache from that point and leaves it referring to something no longer there. The cost corollary is real:
a large document is re-sent every subsequent round, so a tool hands over the smallest thing that answers
the question, and `maxRounds` bounds how often it is paid for.

**No `FileStore` dependency, by construction.** `files` is optional on both `RunSessionOpts` and
`ToolContext`, so routing media through it would make multimodal impossible without one. Core never asks
where a tool got the bytes — a `FileStore`, an HTTP fetch, a chart rendered in memory. Storage reads are
the tool's concern; the loop's concern is the wire.

Not a `PipelineEvent`: nothing durable backs it, so a frontend drawing it live would show something that
vanishes on reload. A tool that also wants the *user* to see something has `file` and `marker`.

### Session media — the push path

What a *person* attached. Bytes arrive **by value at the submission boundary** and are gone from the
message before it is enqueued: `open()` writes each inline arm to the `FileStore` and replaces it with
a `file-ref`. **What persists is always a reference** — the one absolute rule, with no exception to
police, because the alternative is measurable: `store.set` runs at turn start *and* at every turn end,
two whole-document writes plus a read, so a 5MB image is ~6.7MB of base64 riding every one of them for
the rest of the session.

By-value is a *boundary form*, not a wire format. It exists because Telegram has no upload-in-advance
leg and cannot have one — bytes arrive WITH the message. Doing it in `open()` means one place, and every
frontend inherits it; the web composer posts inline base64 in the submit body for the same reason, which
also dodges the pre-session draft-key problem (the client creates its session lazily on first send).

**An attachment is a file in the `FileStore`, under the namespace `session-media`.** There is no media
service: `FileMetaData` already carries `sessionId`/`messageId`/`namespace`/`allowed` and `FileFilter`
already filters on `sessionId`, so session-scoped lifetime, per-message attribution and a servable flag are
in the shape already, and every backend (filesystem, SQLite, OPFS, Drive) holds attachments unchanged.
The namespace is a name by convention, like a store's: a reader outside core writes `'session-media'`
rather than importing a constant for it.

There was a `MediaStore` key until 0.6.1: an alias of `FileStore`, a swap-member whose boot default was the
host's file area, so that media could sit on another medium than sessions by registering one. Nothing ever
did, and it split what was one store. Half the readers went through `MediaStore` (core, `GET /media/`,
media-query) and half through `FileStore` (`GET /files/`, `url_for_resource`, the control-ui `file` verb),
which agreed only while the two were the same object. A separate one would also have walked round a
partitioning backend's `FilePartition`: `GET /media/` resolved the `~<partition>` token through the backend
and then read the media store. Media on another medium is now the storage backend's business, as
partitioning is: a backend may put a namespace wherever it likes.

The display name of an upload is on its `file-ref`, and the store keeps a copy as `originalName`, so the
store can be asked what it holds without reading every session (`media-query`). It cannot go in `name`,
which is the upsert key and on some stores the id: two pastes are both "image.png". It is optional, a store
that predates it drops it, and nothing finds a file by it.

**A model names an attachment by the id it is shown beside it** (`<message id>#<index>`,
`withAttachmentsShown`), on the outgoing copy only. A model never sees a `file-ref`: it gets bytes, which carry
no id or name, or a note. The id is an address within the session, so it can only find that session's
attachments, and it is how `single_turn`'s `attach` takes one, with tools or without, and how
`workspace_action` opens one (`read`, `show`, `copy`). It adds a stable line to the wire of a session with
media, which costs a few tokens and no cache. A tool resolves it with `findAttachment(ctx.session.messages,
id)` and reads the file by its id from `ctx.files`. Until a tool did, an attachment no adapter could send was out of reach
altogether: given seven STEP files as `[Document: x]`, a model took 27 calls to find its way to one, through
the UI's public URL.

**Whether a file is text is read from its bytes, not its type** (`textOf`, plugin-api). A type is whatever
the sender's OS had for the extension, so CAD, config and source files arrive as `application/octet-stream`
(or `video/mp2t`, for `.ts`), and a list of extensions is never finished. Every byte must decode as UTF-8 and
none be a control character, which no real binary format passes; PDF is excluded by name, being one an
endpoint reads itself. It was refused before as "deciding that binary is text because it happens to decode",
which weighed a mistake that does not happen against one that did.

**Text is inlined whole up to `TEXT_INLINE_BYTES` (32KB), and excerpted above it.** Text is the arm charged
by length, and an attachment is re-sent every round: those seven files were 973KB, some 400,000 tokens a
round, well inside a residency budget sized for photographs. The excerpt says the file is cut and that its id
reads the rest. The cap is in `resolveSessionMedia`, not the adapters' `textDocument`: a `single_turn` without
tools sends what it is given in full, having no way to open a file, and is how a machine with no file tool
still gets a long document in front of a model. `show` refuses text for the same reason the cap exists.

**A note about missing contents says they are missing** (`undeliveredDocument`, and `withAttachmentsShown`
for an unresolved ref). A bare name reads as a file that was handed over and got lost.

**Residency is a byte budget** (`MEDIA_RESIDENCY_BYTES`, 8MB), walked newest-first, computed **once per
turn**. Beyond it a `file-ref` is left alone and the converters degrade it to `[Attached file: x]` —
honest, already written, and the file is still fetchable. A byte budget rather than a turn count because
the cost is denominated in bytes: three turns is a fine window for a thumbnail and a ruinous one for a
40MB PDF, and a count cannot tell them apart. Recomputing per *round* would let a message fall out of the
window between two provider calls, busting the prompt cache and leaving the model referring to something
no longer there.

**Refuse at the boundary, naming the file** (`MediaRejectedError`, with `reason`). The alternative is a
provider 400 part-way through a turn the user already believes was sent, with no way back. Nothing is
enqueued on a refusal, so there is nothing to unwind. Caps: 50MB/session, and per-file **is** the
residency budget rather than a second number — a file larger than the outgoing-copy window can never be
resident, so admitting one only buys an attachment that is accepted and permanently invisible. The
session total is **derived** by summing what the store holds, never a counter, which is wrong after a
restart, a swap, or anything deleting a file behind it.

Two refusals are about *what* rather than how big. A type no endpoint decodes (HEIC off a camera roll,
SVG) is refused because `image/*` is the one arm a provider *tries* to decode — everything else degrades
to a text note, but a bad image 400s the request, and by then the `file-ref` is in history where it fails
every later turn too. And a caller-supplied `file-ref` is checked against the session that owns it
(`sessionId` + namespace; `allowed` cannot substitute, every put setting it true), because a `fileId` on
the wire is the client's word about which bytes to send and the resolver inlines what it is handed. Both
live at the submission boundary for the same reason as the size caps: it is the only point that knows the
session *and* has a channel to say no — the runner could only drop a block silently, mid-turn, for
something the user watched itself attach.

**What an endpoint refuses is learnt by sending it** (`withdrawMedia`). Which types an endpoint decodes is
not knowable in advance and changes without notice (an Anthropic-compatible shim refuses a PDF source the
protocol defines), so there is no per-provider list of types. A provider call refused as `invalid` before
anything streamed, carrying media, is made again with each item replaced in place by a note quoting the
refusal, so the model sees it and can tell the person or reach the file another way. It is the one
re-issue in the runner and is not the retry *Reporting failures* rejects: nothing ran, the request differs,
and the failure goes to the party that can act on it this turn. At most once per item; nothing remembers
the refusal, so the next turn sends it again.

**`UserContent` is a narrow subset of `MessageContent`, deliberately.** A submission crosses a wire
boundary; widening it to the full union would let a client post a forged `tool-result`, `thinking` block
or `marker` straight into persisted history. The web server validates against a **whitelist** of the
arms, so an arm a later plugin-api adds is rejected rather than admitted by omission.

**Referential integrity is the storage backend's job.** Whether bytes physically live inline in the
session document or in a blob store is the `FileStore` implementation's business and must not leak above
the door — which is why a text-only `StorageBackend` implements *nothing*, and `cut`/`fork`/`split`/
`compact` keep working: the first three move whole messages, and `compact` keeps every `file-ref` (a
ref it stripped would leave the bytes stored but unreachable, the attachment id being an address within
the messages). Likewise, serving media over HTTP applies **no gate the
route invents**: `allowed` is a flag the store persists and the producer opts into per put, and area
routing is the backend's via `FilePartition`. Access control belongs to the layer implementing storage,
not the layer exposing it — a UI can lie about a principal.

Known-benign: a semantic back-reference ("that image I uploaded") cannot survive a `split` that leaves
the media on the far side. "I can't see any uploaded image" is the *correct* answer
there and is visible to the user. Structural integrity — bytes travelling with their message — is a
separate thing and is preserved.

Still open: sweep-on-session-delete has no contract, because `session_action` has no `delete` action to
hang one on. No leak today (media is `sessionId`-scoped and therefore enumerable); define it when a
delete exists.

