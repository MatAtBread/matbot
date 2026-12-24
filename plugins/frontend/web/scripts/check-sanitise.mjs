#!/usr/bin/env node
// Holds the page's two sanitisers to each other, in a real browser: a text draws the same through the browser's
// own as through DOMPurify, and hostile HTML forced through either leaves nothing that runs. Needs the network
// (index.html's CDN scripts), so it is not part of `pnpm test`: run it when app.js's sanitising, or the pinned
// marked or DOMPurify, changes.
//
//   node scripts/check-sanitise.mjs <browser executable>...     each headless; Chrome, Edge, Firefox
//   node scripts/check-sanitise.mjs                             prints a URL, to open in any other
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const at      = name => readFileSync(join(import.meta.dirname, '..', 'static', name), 'utf8');
const app     = at('app.js');
const section = (from, to) => {
  const a = app.indexOf(from), b = app.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`not found in app.js: ${from}`);
  return app.slice(a, b);
};
const code    = section('function escHtml(', '// Nearly all the time it takes to draw a conversation');
const scripts = at('index.html').match(/<script src="https:[^>]*(?:marked|purify)[^>]*><\/script>/g);
if (scripts?.length !== 2) throw new Error('index.html no longer loads marked and DOMPurify as this expects.');

// Runs in the page.
function check(code) {
  marked.use({ breaks: true, gfm: true });
  // As app.js, told or not told which texts hold raw HTML, and with or without the browser's sanitiser.
  const make = (native, blind) => {
    const kept = Element.prototype.setHTML;
    if (!native) delete Element.prototype.setHTML;
    try {
      const m = blind ? { lexer: t => marked.lexer(t), parser: t => marked.parser(t), walkTokens() {} } : marked;
      return new Function('marked', `${code}\nreturn { drawMd, native: MARKDOWN !== null };`)(m);
    } finally { if (kept) Element.prototype.setHTML = kept; }
  };
  const page = make(true, false), purify = make(false, false), forced = make(true, true);
  const draw = (how, text) => { const el = document.createElement('div'); document.body.append(el); how.drawMd(el, text); return el; };

  const markdown = [
    '# One\n\n## Two\n\n###### Six', 'a *b* **c** ~~d~~ `e<f>` \\<b> &lt;i&gt; a < b\nnext line', '> quoted\n> > twice',
    '1. a\n2. b\n   - c\n     - d', '7. from seven\n8. eight', '- [x] done\n- [ ] not', '```ts\nconst a = "<b>" & 1;\n```', '    indented <p>',
    '```\nno language\n```', '| a | b | c |\n|:-|:-:|-:|\n| 1 | *2* | `3` |', '---', '[text](https://example.com/?a=1&b=2 "title")',
    'https://bare.example <https://angle.example> me@example.com', '[ref][r]\n\n[r]: /files/x.html "t"', '![alt](https://example.com/a.png "title")',
    '![i](data:image/gif;base64,R0lGODlhAQABAAAAACw=)', '[relative](../a/b.html) [hash](#s1) [empty]() [mail](mailto:a@b.c)', 'emoji 🎉 ünïcødé \u200b \u00a0',
    '[blob](blob:https://example.com/1)', '[no](javascript:hit()) [no](JaVaScRiPt:hit()) [no](java&#10;script:hit()) [no](&#1;javascript:hit())',
    '[no](vbscript:x) [no](file:///c:/x) [no](data:text/html,x) [no](x-odd:y)', '![no](file:///c:/x.png) ![no](javascript:hit())',
  ];
  const raw = [
    '<img src=x onerror=hit()>', '<script>hit()</script>', '<svg onload=hit()><script>hit()</script><a xlink:href="javascript:hit()"><text>t</text></a></svg>',
    '<iframe src="javascript:parent.hit()"></iframe>', '<iframe srcdoc="<script>parent.hit()</script>"></iframe>', '<iframe src="/files/a.html" sandbox="allow-same-origin allow-scripts"></iframe>',
    '<details open ontoggle=hit()><summary>s</summary>d</details>', '<style>*{display:none}</style><form action=/x><button formaction="javascript:hit()">b</button></form>',
    '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=hit()&gt;">', '<object data="javascript:hit()"></object><embed src="javascript:hit()">',
    '<a href="&#x6A;avascript:hit()">x</a>', '<meta http-equiv="refresh" content="0;url=javascript:hit()"><base href="//evil.example/"><link rel=stylesheet href="//evil.example">',
    '<noscript><p title="</noscript><img src=x onerror=hit()>">', '<video><source onerror=hit()></video><audio src=x onerror=hit()></audio>', '<input autofocus onfocus=hit()>',
    '<svg><use href="data:image/svg+xml,<svg id=x xmlns=http://www.w3.org/2000/svg><image href=1 onerror=hit() /></svg>#x"></use></svg>', '<template><script>hit()</script></template>',
  ];
  const problems = [];
  const bad = el => [...el.querySelectorAll('*')].flatMap(e => [
    ...(/^(script|style|form|object|embed|meta|base|link)$/i.test(e.localName) ? [`<${e.localName}>`] : []),
    ...(e.localName === 'iframe' && (!e.hasAttribute('sandbox') || e.getAttribute('sandbox').includes('same-origin')) ? ['an unsandboxed <iframe>'] : []),
    ...[...e.attributes].filter(a => /^on/i.test(a.name) || /^[\s\0-\x1f]*javascript:/i.test(a.value)).map(a => `${a.name}="${a.value}"`),
  ]);
  for (const text of markdown) {
    const a = draw(page, text), b = draw(purify, text);
    if (!a.isEqualNode(b)) problems.push(`drawn differently: ${text}\n    page:      ${a.innerHTML}\n    dompurify: ${b.innerHTML}`);
    if (page.native && !draw(forced, text).isEqualNode(a)) problems.push(`markdown taken for raw HTML: ${text}`);
  }
  for (const text of raw) if (!draw(page, text).isEqualNode(draw(purify, text))) problems.push(`raw HTML not drawn by DOMPurify: ${text}`);
  for (const text of [...markdown, ...raw]) for (const [name, how] of Object.entries({ page, purify, forced })) {
    for (const what of bad(draw(how, text))) problems.push(`${name} let through ${what}: ${text}`);
  }
  return new Promise(resolve => setTimeout(() => {
    if (window.hits) problems.push(`${window.hits} script(s) ran`);
    resolve({ agent: navigator.userAgent, native: page.native, texts: markdown.length + raw.length, problems });
  }, 1500));
}

// Its own file: the samples hold `</script>`, which would end an inline one.
const js = `window.hits = 0; window.hit = () => { window.hits++; };
const done = r => fetch('/result' + location.pathname, { method: 'POST', body: JSON.stringify(r) }).then(() => { document.body.textContent = JSON.stringify(r, null, 2); });
const failed = e => done({ problems: [String(e?.stack ?? e)] });
addEventListener('load', () => { try { (${check})(${JSON.stringify(code)}).then(done, failed); } catch (e) { failed(e); } });`;
const html = `<!DOCTYPE html><meta charset="utf-8"><title>sanitisers</title>${scripts.join('')}<script src="/check.js"></script><body>`;

const waiting = new Map();   // path → who is told its result
const server = createServer(async (req, res) => {
  if (req.url.startsWith('/result/')) { let body = ''; for await (const c of req) body += c; res.end(); waiting.get(req.url.slice(7))?.(JSON.parse(body)); return; }
  const page = waiting.has(req.url);
  if (!page && req.url !== '/check.js') { res.statusCode = 404; res.end(); return; }
  res.setHeader('content-type', page ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8');
  res.end(page ? html : js);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const show = (name, r) => {
  console.log(`[sanitise] ${name}: ${r.problems.length ? `${r.problems.length} problem(s)` : `${r.texts} texts, same and safe`}; ` +
    (r.native === undefined ? 'did not finish' : r.native ? 'has its own sanitiser' : 'no sanitiser of its own, so DOMPurify throughout'));
  for (const p of r.problems) console.log('  ' + p);
  if (r.problems.length) process.exitCode = 1;
};

const browsers = process.argv.slice(2);
if (!browsers.length) { console.log(`Open ${url} (Ctrl+C to stop)`); waiting.set('/', r => show(r.agent ?? 'browser', r)); }
else {
  await Promise.all(browsers.map(async (exe, i) => {
    const profile = mkdtempSync(join(tmpdir(), 'matbot-sanitise-'));
    const result  = new Promise(resolve => { waiting.set(`/${i}`, resolve); });
    const child   = spawn(exe, /firefox/i.test(basename(exe))
      ? ['--headless', '--no-remote', '--wait-for-browser', '-profile', profile, `${url}${i}`]
      : ['--headless=new', '--no-first-run', `--user-data-dir=${profile}`, `${url}${i}`], { stdio: 'ignore' });
    const gone = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
    show(basename(exe), await Promise.race([
      result,
      new Promise(resolve => { child.on('error', e => resolve({ problems: [String(e)] })); }),
      new Promise(resolve => setTimeout(resolve, 20_000, { problems: ['no answer in 20 seconds'] }).unref()),
    ]));
    // On Windows the process started is Firefox's launcher, and the browser a child of it (--wait-for-browser keeps it).
    if (process.platform === 'win32' && child.pid) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)]); else child.kill();
    await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    return profile;
  })).then(async profiles => {
    server.close(); server.closeAllConnections();
    // Twice: Firefox clears its cache from another process as it closes, which puts the directory back.
    for (let i = 0; i < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      for (const p of profiles) try { rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* held by the browser still; it is in the temporary directory */ }
    }
  });
}
