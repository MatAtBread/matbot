import type { ToolContract } from '@matatbread/matbot-plugin-api';

// Apart from plugin.ts, which is the server's, so the page's types (static/matbot-ui.ts) can take this
// tool's contract without taking Node.
declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    url_for_resource: ToolContract<{ url: string | null }, { name: string }>;  // the node server's: a server-relative URL PATH; in-process: a `blob:` URL, live while the page is; null if not viewable
  }
}
