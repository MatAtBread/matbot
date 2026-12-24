// The CLI needs nothing of Node's module loading that another application would not: host-node's hooks
// load matbot's TypeScript source, plugins fetched over http, and a reloaded plugin whole.
import '@matatbread/matbot-host-node/register';
