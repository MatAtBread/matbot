// A static server for the example. A page has to be served over http(s) for the browser to fetch plugins.
//
//   node serve.mjs           the page as written: host-web's script from jsDelivr
//   node serve.mjs --local   host-web's script from this checkout (run `pnpm web-build` first), for trying
//                            a change before it is published
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here  = path.dirname(fileURLToPath(import.meta.url));
const local = process.argv.includes('--local');
const port  = Number(process.env.PORT ?? 8787);
const CDN   = /https:\/\/cdn\.jsdelivr\.net\/npm\/@matatbread\/matbot-host-web@[^/]+\/dist\/matbot-host-web\.js/;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x').pathname;
  try {
    if (local && url === '/matbot-host-web.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end(await readFile(path.join(here, '..', '..', 'host-web', 'dist', 'matbot-host-web.js')));
    }
    const file = path.join(here, url === '/' ? 'index.html' : path.normalize(url).replace(/^([/\\])+/, ''));
    if (!file.startsWith(here + path.sep)) throw new Error('outside');
    let body = await readFile(file, 'utf8');
    if (local && file.endsWith('index.html')) body = body.replace(CDN, '/matbot-host-web.js');
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'text/plain' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/${local ? '  (host-web from this checkout)' : ''}`));
