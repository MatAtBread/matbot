# Writing a frontend plugin

A frontend is how people talk to matbot: the terminal, the web UI, a Telegram bot. matbot's core has no
user interface of its own. A frontend is a plugin that does its own input and output (an HTTP server, a
bot connection, a terminal prompt) and drives the machine through the same services every plugin gets.

Several frontends can run at once, and they can all show the same conversation. That is how you can
start in the terminal, add the web frontend, and carry on the same session in your browser.

This page is for plugin authors writing a frontend. To build a UI of your own on top of the web
frontend's HTTP+SSE API instead, see [SSE-CLIENTS.md](SSE-CLIENTS.md). The two first-party frontends,
`frontend/web` and `frontend/telegram`, are the best worked examples.

---

## Step 1: Declare yourself and start your I/O

In `setup()`, call `services.registerFrontend({ name: '…' })`, then start whatever your frontend listens
on:

```ts
export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,
  async setup(services: MatbotMachine) {   // the machine, not just MatbotServices
    services.registerFrontend({ name: 'frontend-example' });
    // start your own I/O loop: HTTP server, bot client, readline, …
  },
};
```

A frontend is unregistered automatically when its plugin unloads.

## Step 2: Run turns through the runner

A frontend reads and writes sessions through `services.sessions`, and runs turns through the session
runner, `services.run`. Always go through the runner rather than calling the turn loop directly: it
queues messages for each session, so two submissions (from two frontends, say) don't trample each other.

Each request should run as the person making it. Wrap your handling in `runAs(principal, …)` once you
know who they are, so that every store, secret and permission decision in the turn applies to them.

A submission (`open()` with `content`) returns a `SubmittedView`: its `traceId`, how many turns are
queued ahead of it, and `events`, the stream of what happens. It doesn't include the session, which it
doesn't read.

**Telling the user what happened.** The rules are simple, and they let you be truthful:

- **If `open()` throws, nothing was queued**, so it is safe to tell the user their message wasn't sent.
- **If it returns, every outcome arrives on `events`**, including a session that doesn't exist (an
  `error` with `failure: 'invalid'`).
- **An `error` event's `failure` says whether sending again could help.** Offer a retry for
  `unavailable`, not for `denied` or `invalid`.

## Step 3: Attachments, if you accept them

A frontend that lets a person **attach** an image, PDF or audio clip submits `UserContent[]` with the
bytes included directly. Turning those bytes into a stored file reference happens inside `open()`, so
you get that for free.

What you are responsible for:

- **Checking what you accept.** Use a list of what is allowed, never a list of what isn't: this is a
  trust boundary.
- **Passing on a `MediaRejectedError`** as something the user can act on.
- **Serving the bytes back**, if your UI displays them.

See [MEDIA.md](MEDIA.md). `frontend/web` and `frontend/telegram` are the two templates, and they differ
in the way that matters: one could upload in advance and chooses not to, while the other can't.

## Step 4: If you call tools directly, gate them yourself

> **Security note:** the `toolcall` hook only sees the *runner's* path (turns driven by the model). A
> frontend that runs tools directly, such as a `POST /tools` endpoint, bypasses it, and **must enforce
> any per-user restrictions itself**. (`currentPrincipal()` is available on that path.) See
> [PER-USER-PLUGINS.md](PER-USER-PLUGINS.md) for the full multi-user model.
