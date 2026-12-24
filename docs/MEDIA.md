# Media: submission, storage and delivery

Models can read images, PDFs and audio, and they reach a model in two ways. A **person attaches** one
to a message (a screenshot dropped into the web UI, a photo sent to the Telegram bot). Or a **tool
shows** one to the model (the workspace tool displaying a chart it found). This page explains how each
travels: how it is submitted, where it is stored, how it is sent to the model, and how a UI gets the
bytes back to display.

The design follows from one rule: a conversation records *references* to media, never the media itself.
That keeps sessions small, lets the same file be used many times, and means an attachment is just a file
in the file store, which every storage backend already knows how to hold.

In detail, this page covers what **matbot core** implements when an image, PDF or audio clip has to reach a model, and what it
deliberately leaves to you. The first-party plugins are the worked examples, named throughout. None of them
is privileged, and every one is a template for rolling your own. Why it is built this way is in
[design/media.md](design/media.md).

The one invariant: **no base64 ever reaches a session document.** What persists is always a reference.

---

## Two paths, distinguished by who owns the bytes

|  | Carried as | Resolved by | Lifetime |
|---|---|---|---|
| **Tool media** — the model pulled it | nothing; wire-only | the runner, from the tool's `model-content` event | dies with the turn |
| **Session media** — a person attached it | a `file-ref` in the message | the runner, from the `FileStore` | dies with the session |

They do not overlap, and the runner never guesses which one an id belongs to: it only ever resolves session
media. A model referring to a *workspace* file calls a tool, and the tool pulls (`workspace_action show`).

---

## What core implements

Everything in `core/src/media.ts` plus two hooks into the runner. In full:

| | Where | What it is |
|---|---|---|
| `UserContent` | `plugin-api/src/types/session-runner.ts` | the narrow arm-set a submission may carry |
| `ingestMedia()` | `core/src/media.ts` | the submission boundary: inline arms → `file-ref` |
| `resolveSessionMedia()` | `core/src/media.ts` | turn-side: `file-ref` → inline bytes, inside a budget |
| `withAttachmentsShown()` | `core/src/media.ts` | puts each attachment's id beside it on the outgoing copy |
| `withdrawMedia()` | `core/src/media.ts` | replaces media an endpoint refused with a note quoting the refusal |
| `armFor()` | `core/src/media.ts` | which inline arm a type may be sent as, or `null` for none |
| `MediaRejectedError` | `plugin-api/src/errors.ts` | a refusal that names the file and the reason |
| the caps | `core/src/media.ts` | four constants, listed under [Limits](#limits) |

What core does **not** implement: accepting bytes over a wire, storing them, or serving them back. Those are
a frontend's, a storage backend's and a frontend's respectively, and all three have first-party examples.

---

## Tool media (the pull path)

A tool shows the model bytes by yielding `model-content`: the inline arms of `MessageContent` (`image` /
`document` / `audio`), bytes plus a mime type. It returns metadata as its result.

```ts
executor: {
  async *execute(input, ctx) {
    const png = await renderChart(input);
    yield { type: 'model-content', content: [{ type: 'image', mimeType: 'image/png', data: png }] };
    yield { type: 'result', value: { rendered: true, points: 240 } };
  },
}
```

The runner pins the media directly after the tool message it answers. It splices it into the **outgoing
copy** for the rest of the turn, and never persists it. A later turn that needs the bytes calls the tool
again.

- **Hand over the smallest thing that answers the question** (a page range, a thumbnail). Shown media is
  re-sent on every later round of the turn, and the provider's `maxRounds` bounds how often it is paid for.
- **The bytes can come from anywhere**: a `FileStore`, an HTTP fetch, a chart rendered in memory. A tool
  needs no file store to show media ([why](design/media.md#tool-media--the-pull-path)).
- **Bytes go in the event, never the result** ([why](design/media.md#tool-media--the-pull-path)). A
  description cannot substitute for the event either.
- **For the *user* to see something**, use `file` or `marker`. `model-content` is not a `PipelineEvent`, so
  no frontend draws it.

`workspace_action show` (`plugins/workspace/src/index.ts`) is the reference producer. It shows the two
decisions such a tool has to make. One is which mime types it will hand over at all: it refuses SVG and text
toward `read`, which gives the source. The other is a size ceiling checked against the handle's declared
size *before* the read, since shown media is paid for once per round rather than once.

---

## Submission

### `UserContent`

A submission crosses a trust boundary, so `SubmitOpenOpts.content` is `UserContent[]`, a deliberately
narrow subset of `MessageContent`:

```ts
type UserContent = (
  | { type: 'text';          text: string }
  | { type: 'image';         data: string; mimeType: MimeType; name?: string }
  | { type: 'document';      data: string; mimeType: MimeType; name?: string }
  | { type: 'audio';         data: string; mimeType: MimeType; name?: string }
  | { type: 'file-ref';      fileId: string; name: string; mimeType: MimeType }
  | { type: 'form-response'; values: Record<string, string> }
) & { origin?: 'robo' };
```

If you accept submissions over a network, **validate against a whitelist of arms**, never a blacklist
([why](design/media.md#session-media--the-push-path)). `validateUserContent()` in
`plugins/frontend/web/src/server.ts` is the reference.

### Bytes arrive by value; `open()` makes them a reference

Media rides *inside* the submission, base64 in `data`. There is no upload-in-advance leg, and a frontend
that could upload first (the web composer) posts inline anyway. `open()` rewrites it before anything is
enqueued:

```ts
const content = await ingestMedia(opts.content, opts.sessionId, deps.files);
```

Each inline arm is written to the `FileStore` and replaced by a `file-ref`. It is one place, so every
frontend inherits it and none can forget. Files are written under namespace `session-media` with
`sessionId` set and `allowed: true`.

The put is **anonymous** (`store.put(undefined, …)`), so two uploads of `photo.jpg` in one session are two
files, not an upsert. The display name rides on the `file-ref` block, which every `FileStore` preserves
without having to. The store also keeps a copy as `originalName` (below).

A text-only submission never touches the store, so a runner given no file store is unaffected. It hears
about one only when somebody attaches something, and is then told why rather than silently dropping it.

### Refusals

`ingestMedia` throws `MediaRejectedError` (branded; test with `isMediaRejectedError`, never `instanceof`),
carrying `reason` and the offending `file`:

| `reason` | Meaning | Suggested HTTP |
|---|---|---|
| `no-store` | the runner has no file store — a deployment fact, not a bad request | 501 |
| `unreadable` | not valid base64, or content that does not match its declared type | 400 |
| `unsupported-type` | a type no endpoint decodes — an `image/*` outside PNG/JPEG/GIF/WebP | 415 |
| `too-large` | over the per-file cap | 413 |
| `session-quota` | would take the session over its total | 413 |
| `unknown-ref` | a submitted `file-ref` does not name media attached to this session | 404 |

Nothing is enqueued on a refusal, so there is nothing to unwind. A frontend should put the attachment back
in the composer rather than lose it.

- **`unreadable`** includes a **magic-byte check** for PNG, JPEG, GIF, WebP and PDF, and nothing else. A
  well-formed header on a structurally broken file still passes. Whether a file is *text* is decided on
  delivery, below, where a wrong guess refuses nothing.
- **`unsupported-type`** is why `armFor` returns `null` rather than always naming an arm. HEIC (what an
  iPhone camera roll hands back, and what a file input with no `accept` offers), SVG (`read` gives the
  source), BMP and TIFF are refused. A frontend should also set `accept` to the decodable types, which makes
  iOS transcode a camera-roll photo to JPEG. Drag and paste bypass `accept`, so the boundary check is the
  gate and `accept` only saves the round trip.
- **`unknown-ref`** covers the arm a caller may send *itself*: a frontend that has already uploaded can
  submit a `file-ref` and skip the rewrite. Each one must exist, carry this `sessionId`, and sit in
  namespace `session-media`. It says *unknown* rather than forbidden, as `GET /media/` does: a refusal must
  not confirm that an id exists.

Why each refusal lives here, at the boundary, is in
[design/media.md](design/media.md#session-media--the-push-path).

---

## Storage

### An attachment is a file in the `FileStore`

There is no media service and no interface to implement. Attachments are files in the `FileStore`, the file
area of the `StorageBackend` in force, under namespace `session-media`. That namespace tells them apart from
workspace files and anything else in the store.

`FileMetaData` already carries `sessionId` / `messageId` / `namespace` / `allowed`, and `query` already
filters on `sessionId`. So session-scoped lifetime, per-message attribution and a servable flag are in the
shape already. **Every `FileStore` holds attachments, unchanged**, with no configuration.

The namespace is a convention, like a store's name. A reader outside core writes `'session-media'`; core
exports `MEDIA_NAMESPACE` for its own use and its tests. A backend may route a namespace to another medium,
as it may partition.

`originalName` is the store's copy of the display name, so the store can say what it holds without reading
every session (`media-query` does this). It cannot be `name`, which is the upsert key and on some stores the
id: two pastes are both "image.png". It is optional, a store that predates it drops it, and nothing finds a
file by it.

### Templates

| Medium | Package | File |
|---|---|---|
| filesystem | `@matatbread/matbot-storage-filesystem` | `plugins/storage/filesystem/src/file-store.ts` (`FilesystemFileStore`) |
| SQLite | `@matatbread/matbot-storage-sqlite` | `plugins/storage/sqlite/src/file-store.ts` |
| OPFS (browser) | `@matatbread/matbot-browser` | `plugins/browser/src/opfs-file-store.ts` |
| Google Drive | `@matatbread/matbot-storage-google-drive` | `plugins/storage/google-drive/src/drive-file-store.ts` |
| per-principal partitions | `@matatbread/matbot-storage-profiles` | `plugins/storage/profiles/src/file-store.ts` |

None of these was changed to support media. If yours implements `FileStore` honestly, it already holds
attachments. In particular it must persist the `opts` it is handed and report them, so `query` finds a
session's files.

One thing easy to miss: `put(name, …)` with a **name** and with **`undefined`** are different operations. A
named put is addressable and upserts; an anonymous one mints a fresh id. Media always takes the anonymous
path.

A text-only `StorageBackend` implements nothing here, and session edits keep working
([referential integrity](design/media.md#session-media--the-push-path)).

---

## Delivery to the model

`resolveSessionMedia()` runs **once per turn**, before the round loop. It returns a message-id → (file-id →
inline arm) map, which the runner splices block by block into the **outgoing copy only**. Session media is
swapped **in place**, so the model reads the image where the person put it. Tool media is pinned *after*
the tool message it answers.

Resolution walks **newest-first** inside a byte budget (`MEDIA_RESIDENCY_BYTES`, 8MB). Beyond it the
`file-ref` is left as it is, and the provider adapters degrade it to `[Attached file: x]`. That is honest,
already written, and the file is still fetchable.

**Each attachment is shown with an id**: `[Attachment "part.step", id <message id>#<index>]`, added by
`withAttachmentsShown` on the outgoing copy only. An attachment left unresolved also gets a note saying its
contents are not in this request and that a tool taking the id can read it.

**Text is recognised by content** (`textOf()`, `plugin-api/src/text.ts`), whatever type the file arrived
with. A STEP file comes as `application/octet-stream` and a `.ts` source as `video/mp2t`. A file is text if
it decodes as UTF-8 and either declares a text type or holds no control character. PDF is excluded by name.

**Text over `TEXT_INLINE_BYTES` (32KB) goes as an excerpt**: up to 2000 characters, cut at a line break.
A line says the file is cut, that its id reads the rest, and that `single_turn` without tools sends it in
full. An excerpt spends only what it sends from the budget above.

What each arm becomes on the wire is the adapter's business, and they differ. A `document` your storage
holds perfectly well may still reach one model as a note saying it exists:

| | `image` | `document` | `audio` |
|---|---|---|---|
| `anthropic` | inline | PDF and text inline; anything else a note | `[Audio: …]` |
| `google` | inline | inline | inline |
| `openai-compat` | inline (data URL) | text inline; anything else a note | `[Audio: …]` |

An adapter that cannot carry something **says so in the transcript** rather than dropping it. Writing an
adapter, do the same, with `undeliveredDocument` and `textDocument` from `providers-base`. A model told
"there was a PDF here" can ask for another form; a model shown nothing answers confidently about a file it
never saw.

**An endpoint's refusal reaches the model.** A provider call refused as `invalid` before anything streamed,
while carrying media, is made once more. Each media item, session or tool, is replaced in place by a note
quoting the refusal (`withdrawMedia`), so the model can tell the person or reach the file another way. It
happens at most once per item, and nothing remembers it: the next turn sends the media again.

### Reading an attachment from a tool

A tool that takes an attachment id resolves it against the conversation it was called from. That is also
the access check, since the id can only find that session's attachments:

```ts
const ref    = findAttachment(ctx.session.messages, id);          // plugin-api; undefined ⇒ not an attachment here
const handle = ref && await ctx.files?.get(ref.fileId);
```

`workspace_action` is the reference: `read` and `show` take the id in place of a name, and `copy` keeps the
attachment in the workspace without its bytes passing through the model. `single_turn`'s `attach` takes an
id too, with tools or without.

---

## Serving bytes back to a UI

A frontend that draws a thumbnail in the message thread has to fetch the file back. matbot's own answer is
`GET /media/[~<partition>/]<fileId>`.

**The route applies no gate of its own** ([why](design/media.md#session-media--the-push-path)). Whether the
bytes may leave the box is `allowed`, a flag the store persists and the producer sets per put. Which file
area an id resolves in is the backend's, via the opaque `~<partition>` token (`FilePartition.enter`). Do not
compare `handle.sessionId` against the request principal.

A missing file and a non-servable one both return **404**, not 403: do not reveal that an id exists.

Its only real difference from `GET /files/<namespace>/<name>` is being **id-addressed**. A store id from an
anonymous put is not guessable, and `workspace/notes.md` is. A *named* put in several backends uses the name
as the id, so this holds for media specifically, not for every file.

An in-process frontend has no HTTP route at all. The reference client puts this behind one transport member,
`mediaUrl(fileId)`: a path on the server build, a `blob:` minted from the store in the browser build.
Memoise it, since a blob costs a full store read. See `plugins/frontend/web/static/` (`http-transport.js`
and `browser.js`) and [SSE-CLIENTS.md](SSE-CLIENTS.md).

---

## Frontend templates

| If your frontend… | Copy | Why it is the interesting case |
|---|---|---|
| accepts uploads from a browser | `plugins/frontend/web/src/server.ts` + `static/app.js` | whitelist validation, a raised body cap on the submit route, refusal → 413/501/400 with the filename, attachments restored to the composer on refusal |
| receives bytes with the message | `plugins/frontend/telegram/src/plugin.ts` (`messageContent`) | the case that *proves* by-value: two-step download, largest photo rendition, `caption` read as the prose, a failed download reported rather than dropped |
| runs in-process, no server | `plugins/frontend/web/static/browser.js` | `blob:` minting, and the reminder that a browser-only build has no `/media/` route |

Two mistakes both of those had during development, worth knowing before you repeat them:

- **The submit-body normaliser is a second site.** The HTTP handler and the in-process transport are
  mirrors; changing one means changing both. Getting it wrong turned an array into `[[…]]`. The turn ran
  fine, and the user bubble silently never drew.
- **No Web Crypto in a served client.** `crypto.randomUUID` and `crypto.subtle` need a *secure context*, so
  they are undefined over plain HTTP to anything but localhost. That is how a LAN or test deployment is
  normally reached. For a composer attachment's identity, use object identity, an index, or a server-minted id.

---

## Limits

All in `core/src/media.ts`, except the last, which is the workspace plugin's tool-side ceiling. Every one is
a first guess: one knob each, and measure before adding a second.

| Constant | Value | Bounds |
|---|---|---|
| `MEDIA_RESIDENCY_BYTES` | 8MB | how much resolved media may ride one turn's outgoing copy |
| `MAX_MEDIA_BYTES_PER_FILE` | = residency | one attachment, at the submission boundary |
| `MAX_MEDIA_BYTES_PER_SESSION` | 50MB | everything the store holds for a session, summed when media is submitted |
| `TEXT_INLINE_BYTES` | 32KB | one text attachment sent whole; a longer one is excerpted |
| `MEDIA_NAMESPACE` | `session-media` | where ingested media is written |
| `SHOW_MAX_BYTES` (workspace) | 8MB | one file handed over by `workspace_action show` |

The per-file cap is derived, not independent: raise the window and the cap follows
([why](design/media.md#session-media--the-push-path)).

A frontend should mirror the first two client-side, so the common mistake is caught before the round trip.
The server's are the ones that count. The web frontend raises its body cap to 64MB on the submit route (and,
as a stopgap for Files-panel uploads, on the tool routes); every other route keeps the 1MB default.

---

## What core deliberately does not do

- **No per-model capability table.** A model that cannot take an image says so in its own words; matbot's
  abstraction is the protocol, not the model.
- **No transcoding, resizing or thumbnailing.** Hand over the smallest thing that answers the question.
- **No delivery guarantees on the notification bus.** An `ItemChange` says an id is stale; re-read it.
- **No sweep on session delete** ([still open](design/media.md#session-media--the-push-path)).
