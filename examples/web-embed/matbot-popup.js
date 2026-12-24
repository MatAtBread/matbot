// matbot in a popup on a page that has its own app. Everything here is the page's own choice: where the
// provider's key comes from (a form, here; a page's own backend, more usually), what the assistant may do
// (one tool, which moves the app between its sections), and how it looks. matbot itself is three packages,
// named by the import map that host-web's script installed.
import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createSession } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-web';

// ── The page's app ───────────────────────────────────────────────────────────────────────────────
const sections = [...document.querySelectorAll('main section')];
const show = id => {
  for (const s of sections) s.classList.toggle('shown', s.id === id);
  if (location.hash !== '#' + id) history.replaceState(null, '', '#' + id);
};
addEventListener('hashchange', () => show(location.hash.slice(1)));
show(location.hash.slice(1) || 'overview');

// ── matbot ───────────────────────────────────────────────────────────────────────────────────────
const me = { id: 'page-user', type: 'user' };
installCarriers(me);

// What the assistant can do in this page: move it to a section.
const navigate = {
  name:        'navigate',
  description: 'Show one section of the Acme Analytics app to the user.',
  inputSchema: { type: 'object', properties: { section: { type: 'string', enum: sections.map(s => s.id) } }, required: ['section'] },
  toolContract: `ToolContract<{ shown: string }, { section: ${sections.map(s => `'${s.id}'`).join(' | ')} }>`,
  executor: {
    async *execute({ section }) {
      if (!sections.some(s => s.id === section)) { yield { type: 'error', message: `No section "${section}".` }; return; }
      show(section);
      log('moved', `→ ${section}`);
      yield { type: 'result', value: { shown: section } };
    },
  },
};

const vault     = new VaultImpl({});
const providers = new ProviderRegistryImpl([]);
const { services, loaded } = assembleMachine({
  bootBackend:  new MemoryStorageBackend(),   // the conversation lasts as long as the page
  vault,
  providers,
  version:      'web-embed',
  builtinTools: [navigate],
  // Plugins named by package are fetched from jsDelivr as they are first used: the provider's adapter here.
  host:         createHost(),
});
services.systemContext.register(() =>
  'You are the help assistant inside Acme Analytics, a web analytics app. Answer briefly. When the user ' +
  'wants to do something, take them to the section where it is done with the `navigate` tool, then say ' +
  'what to do there. The sections:\n' +
  sections.map(s => `- ${s.id}: ${s.dataset.summary}`).join('\n'), 'web-embed');
loaded();

const session = createSession();
await services.sessions.set(session.id, session);

// ── The popup ────────────────────────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const log = (kind, text) => {
  const div = Object.assign(document.createElement('div'), { className: kind, textContent: text });
  $('mb-log').append(div);
  div.scrollIntoView({ block: 'end' });
  return div;
};
$('mb-open').onclick = () => { $('mb').hidden = !$('mb').hidden; };

$('mb-setup').onchange = e => {
  if (e.target.name !== 'provider') return;
  const endpoint = $('mb-endpoint');
  endpoint.disabled = endpoint.hidden = e.target.value !== 'openai-compat';
};

$('mb-setup').onsubmit = async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  if (f.get('provider') === 'chatjimmy') {
    providers.register({ name: 'page', module: '@matatbread/matbot-provider-chatjimmy' });
  } else {
    await vault.writeSecret('PAGE_API_KEY', String(f.get('key')));
    providers.register({
      name:        'page',
      module:      '@matatbread/matbot-provider-openai-compat',
      endpoint:    String(f.get('endpoint')),
      model:       String(f.get('model')),
      credentials: { apiKey: '${PAGE_API_KEY}' },
    });
  }
  e.target.hidden = true;
  $('mb-ask').hidden = false;
  $('mb-ask').q.focus();
};

$('mb-ask').onsubmit = async e => {
  e.preventDefault();
  const q = e.target.q.value.trim();
  if (q === '') return;
  e.target.q.value = '';
  log('user', q);
  let reply = log('bot', '…');
  let text = '';
  try {
    const turn = await services.run.open({
      sessionId: session.id, provider: 'page', principal: me,
      content: [{ type: 'text', text: q }], signal: AbortSignal.timeout(120_000),
    });
    for await (const event of turn.events) {
      switch (event.type) {
        case 'text-delta': text += event.delta; reply.textContent = text; break;
        // A tool call ends one round of text; the next round's goes in a reply of its own.
        case 'tool:start': if (text !== '') { reply = log('bot', '…'); text = ''; } break;
        case 'tool:end':   $('mb-log').append(reply); break;   // the reply to come goes below what the tool did
        case 'error':      reply.textContent = `Error: ${event.error}`; break;
        default:           break;
      }
      if (event.type === 'idle') break;
    }
    if (text === '' && reply.textContent === '…') reply.remove();
  } catch (err) {
    reply.textContent = `Error: ${err?.message ?? err}`;
  }
};
