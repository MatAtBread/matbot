# web-embed

matbot embedded in a page that has an app of its own — here a pretend analytics dashboard — as a small
help popup that takes the user to the part of the app they are asking about. Nothing of matbot's own UI
is used: the page draws its popup, and matbot is three packages loaded by one `<script>`.

```sh
cd examples/web-embed
pnpm start               # host-web from jsDelivr, once 0.7 is published
node serve.mjs --local   # host-web from this checkout, after `pnpm web-build` at the root
```

Open the address it prints, press **?**, and give it an OpenAI-compatible chat endpoint the browser may
call (it must send CORS headers: DeepSeek and Azure do, a local server can), a model and a key.

## What is in it

- **[index.html](index.html)** loads `@matatbread/matbot-host-web`'s `dist/matbot-host-web.js` with a
  classic `<script>` before any module. It installs an import map naming `@matatbread/matbot-core`,
  `-plugin-api` and `-host-web`, so the page's module imports them by name.
- **[matbot-popup.js](matbot-popup.js)** is the page's own code, plain JavaScript:
  - `installCarriers` and `assembleMachine`, with `createHost()` from host-web, storage that lasts as long
    as the page, and an in-memory vault the key is written to.
  - One tool of the page's, `navigate`, which shows a section of the app, and a system context listing the
    sections. That is the whole of what the assistant can do here.
  - The provider is registered when the form is filled in. Its adapter,
    `@matatbread/matbot-provider-openai-compat`, is named by package and fetched from jsDelivr the first
    time a turn uses it, its TypeScript stripped in the page.
  - A turn is `services.run.open(…)`; its events stream into the popup.

A page of a real app would take its key and configuration from its own backend, not a form: where they
come from is the page's choice, and host-web assumes nothing about it. The chatjimmy provider, which needs
no key, cannot be used here: its endpoint sends no CORS headers, so a browser refuses its replies.
