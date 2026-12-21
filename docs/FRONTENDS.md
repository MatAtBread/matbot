# Writing a frontend plugin

For plugin authors writing a frontend. A UI of your own against the web frontend's HTTP+SSE API is [SSE-CLIENTS.md](SSE-CLIENTS.md).


A frontend owns its own I/O — HTTP server, bot connection, REPL — and declares itself
by calling `services.registerFrontend({ name: '…' })` in `setup()`. It drives the
runtime itself: reading and writing sessions through `services.sessions` and running
turns through the runner.

```ts
export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services: MatbotMachine) {   // the machine, not just MatbotServices
    services.registerFrontend({ name: 'frontend-example' });
    // start your own I/O loop: HTTP server, bot client, readline, …
  },
};
```

Multiple frontends may run simultaneously. A frontend is auto-unregistered when its
plugin unloads.

A frontend that lets a person **attach** an image, PDF or audio clip submits `UserContent[]` with the
bytes inline; the rewrite to a stored `file-ref` happens inside `open()`, so you inherit it rather than
implement it. What you do own is validating what you accept (a whitelist of arms, never a blacklist —
the boundary is a trust boundary), relaying a `MediaRejectedError` as something the user can act on, and
serving the bytes back if you draw them. See [MEDIA.md](MEDIA.md); `frontend/web` and
`frontend/telegram` are the two templates, and they differ in the way that matters — one could upload in
advance and chooses not to, the other cannot.

A submission (`open()` with `content`) returns a `SubmittedView`: its `traceId`, how many turns are ahead
of it, and `events`, but not the session, which it does not read. If `open()` throws, nothing was queued,
so it is safe to tell the user it was not sent. If it returns, every outcome arrives on `events`,
including a session that does not exist (an `error` with `failure: 'invalid'`). An `error` event's
`failure` says whether sending again could help: offer a retry for `unavailable`, not for the others.

> **Security note:** the `toolcall` hook gates only the *runner* path (model-driven turns).
> A frontend that executes tools directly — e.g. a `POST /tools` endpoint — bypasses it and
> **must re-enforce any per-user gating itself** (`currentPrincipal()` is available on that
> path). See [PER-USER-PLUGINS.md](PER-USER-PLUGINS.md) for the full multi-user model.
