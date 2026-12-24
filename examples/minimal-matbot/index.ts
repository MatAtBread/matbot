import { assembleMachine, ProviderRegistryImpl, VaultImpl } from '@matatbread/matbot-core';
import { createSession, type Principal } from '@matatbread/matbot-plugin-api';
import { MemoryStorageBackend } from '@matatbread/matbot-plugin-api/storage-base';
import { createHost, installCarriers } from '@matatbread/matbot-host-node';

const me: Principal = { id: 'me', type: 'user' };
installCarriers(me);

const { services, loaded } = assembleMachine({
  bootBackend: new MemoryStorageBackend(),   // nothing persists past this process
  vault:       new VaultImpl({}),            // chatjimmy needs no credentials
  providers:   new ProviderRegistryImpl([['jimmy', {
    name:   'jimmy',
    module: '@matatbread/matbot-provider-chatjimmy',
    model:  'llama3.1-8B',
    parameters: { tools: false },
  }]]),
  version: '0.0.0',
  // Plugins resolve from here, where this package's dependencies are installed.
  host:    createHost({ projectDir: import.meta.dirname }),
});
loaded();

let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (prompt.trim() === '') {
  console.error('Nothing on stdin. Try: echo "Why is the sky blue?" | pnpm start');
  process.exit(1);
}

const session = createSession();
await services.sessions.set(session.id, session);
const turn = await services.run.open({
  sessionId: session.id,
  provider:  'jimmy',
  principal: me,
  content:   [{ type: 'text', text: prompt }],
  signal:    AbortSignal.timeout(60_000),
});

for await (const event of turn.events) {
  switch (event.type) {
    case 'text-delta': process.stdout.write(event.delta); break;
    case 'error':      throw new Error(event.error);
    case 'done':
    case 'aborted':    process.stdout.write('\n'); break;
    case 'idle':       process.exit(0);
    default:           break;
  }
}
