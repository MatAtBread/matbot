import type {
  MatbotPluginSpec, MatbotMachine, Principal, Session, FileHandle, Message, Marker, SessionRunner, SessionWrite,
  ToolExecutor, ToolContract, ToolContext, NoParams, ToolResultOf, UserContent, MimeType,
} from '@matatbread/matbot-plugin-api';
import { PLUGIN_API_VERSION, isMediaRejectedError, encodeBase64, SessionAppendKind, lastActivityAt, refusalMessage, migrateGateSubjects, describeProviders, isProviderAlias } from '@matatbread/matbot-plugin-api';

declare module '@matatbread/matbot-plugin-api' {
  interface ToolContracts {
    // telegram_provider discriminates on `action`; get and set both return the active provider name.
    telegram_provider:
      | ToolContract<{ provider: string | null }, { action: 'get' }>
      | ToolContract<{ provider: string | null }, { action: 'set'; provider: string }>;
    telegram_open_door: ToolContract<{ open_until: string }, NoParams>;  // ISO time the join window stays open until
    // `sent` counts the chats the notification reached; `attached` the file uploads that succeeded
    // across them (files × chats), so a partial delivery is visible rather than reported as success.
    telegram_send:      ToolContract<{ sent: number; attached: number }, { text: string; chatId?: number; files?: string[] }>;
    // `sessionId` is null where this process cannot see the chat's conversation, or it has none yet.
    telegram_session:   ToolContract<{ chats: TelegramChatSession[] }, { user?: string }>;
  }
  interface PermissionGates {
    /** Open the door to new chats: `door` is `join`, the one there is. Who comes through is not a part: the
     *  door admits whichever chat speaks first. */
    'telegram_open_door.open': { door: string };
  }
}
import {
  createSession, runAs,
} from '@matatbread/matbot-core';
import { downloadFile, getUpdates, sendChatAction, sendFile, sendMessage, TELEGRAM_UPLOAD_LIMIT } from './bot.js';
import type { TelegramMessage } from './bot.js';
import { createPrompter } from './prompt.js';
import type { Prompter } from './prompt.js';

const PLUGIN_NAME = 'frontend-telegram';

export interface TelegramChatSession {
  chatId:    number;
  name?:     string;
  username?: string;
  sessionId: string | null;
  title?:    string;
}

interface ChatUser { name?: string; username?: string }

/**
 * Turn a Telegram message into the submission content. This is the case that proves the by-value
 * boundary: the bytes arrive WITH the message, there is no upload-in-advance leg and there cannot be
 * one, so the frontend hands the runner inline arms and the runner's own rewrite puts them in the
 * file store before anything is enqueued. No media code lives here beyond fetching and typing.
 *
 * A photo is sent in several renditions; the last is the largest, and the largest is what a model
 * should see — a thumbnail-sized image is the one that makes vision look bad.
 */
export async function messageContent(
  botToken: string,
  msg:      TelegramMessage,
  signal:   AbortSignal,
): Promise<{ content: UserContent[]; failed: string[] }> {
  const content: UserContent[] = [];
  const failed:  string[] = [];

  // Prose rides in `caption` when an attachment came with it, and in `text` otherwise — never both.
  const prose = msg.text ?? msg.caption;
  if (prose) content.push({ type: 'text', text: prose });

  const wanted: Array<{ fileId: string; name: string; mimeType: string }> = [];
  const largest = msg.photo?.[msg.photo.length - 1];
  if (largest) wanted.push({ fileId: largest.file_id, name: 'photo.jpg', mimeType: 'image/jpeg' });
  for (const [f, fallbackName, fallbackMime] of [
    [msg.document, 'document',   'application/octet-stream'],
    [msg.audio,    'audio.mp3',  'audio/mpeg'],
    [msg.voice,    'voice.ogg',  'audio/ogg'],
    [msg.video,    'video.mp4',  'video/mp4'],
  ] as const) {
    if (f) wanted.push({ fileId: f.file_id, name: f.file_name ?? fallbackName, mimeType: f.mime_type ?? fallbackMime });
  }

  for (const w of wanted) {
    const got = await downloadFile(botToken, w.fileId, signal);
    // Named, not silently dropped: a model answering about a photo it never received produces a
    // confidently wrong answer, which is worse than being told the download failed.
    if (got === null) { failed.push(w.name); continue; }
    content.push({
      type:     w.mimeType.startsWith('image/') ? 'image' : w.mimeType.startsWith('audio/') ? 'audio' : 'document',
      data:     encodeBase64(got.bytes),
      mimeType: w.mimeType as MimeType,
      name:     w.name,
    });
  }
  return { content, failed };
}

/**
 * Render a file a turn produced as a Telegram attachment.
 *
 * The `file` pipeline event was swallowed here, which made every file-producing tool look like it had
 * done nothing: the model says "here is the chart" and the chat shows only that sentence. A file event
 * is a durable handle, not bytes on the wire, so this is a pull — read it, upload it, and let the
 * caption say what it is.
 *
 * Failure is reported in the chat and never propagated — a file that would not upload must not lose the
 * answer it came with — and reported back as `false` for a caller that counts deliveries. `size` is
 * checked before the read, so an oversized file costs nothing.
 */
async function sendAttachment(
  botToken: string, chatId: number, handle: FileHandle, signal: AbortSignal,
): Promise<boolean> {
  try {
    if (handle.size > TELEGRAM_UPLOAD_LIMIT) {
      await sendMessage(botToken, chatId,
        `📎 ${handle.name} (${Math.round(handle.size / 1_048_576)} MB) is too large for Telegram to accept; it is saved in the workspace.`);
      return false;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of handle.stream(signal)) { chunks.push(chunk); total += chunk.byteLength; }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }

    await sendFile(botToken, chatId, { name: handle.name, mimeType: handle.mimeType, bytes }, handle.name);
    return true;
  } catch (e) {
    if (signal.aborted) return false;
    console.warn(`[frontend-telegram] Could not send "${handle.name}" to chat ${chatId}: ${e}\n`);
    try { await sendMessage(botToken, chatId, `📎 I couldn't attach ${handle.name}.`); } catch { /* ignore */ }
    return false;
  }
}

/** The `telegram_send` tool has no turn to be aborted with; its uploads run to completion or fail. */
const NEVER_ABORTED = new AbortController().signal;

const SETTINGS_KEY_PROVIDER = 'provider';
const SETTINGS_KEY_KNOWN = 'knownChats';

// Module-level state: readable/writable by the tools regardless of where setup() is in scope.
// We hold only the active provider *name* — the adapter is resolved (and loaded on demand) at the
// bottom of the stack by the runner/complete(), so a frontend never instantiates one itself.
let teardownAc:    AbortController | undefined;
let activeProviderName: string;
let servicesRef:   MatbotMachine | undefined;
let botTokenRef:   string | undefined;
const knownChats = new Set<number>(); // populated as chats interact with the bot
// Session id → the chat it is mirrored to: the reverse of each chat's `chat:<id>` setting, so a message
// appended to a chat's session from elsewhere can be delivered to that chat.
const sessionChats = new Map<string, number>();
// Who last spoke in each chat, persisted under `user:<chatId>`, so a chat can be found by the person in it.
const chatUsers = new Map<number, ChatUser>();
// Messages appended to an archived chat session, by session id: kept in the live session when it is next
// revived (see `revive`), because they arrived for the chat after it was archived.
const keepOnRevive = new Map<string, Set<string>>();
let openDoor = 0;
let prompterRef:   Prompter | undefined;

// The web UI draws edit-session's split markers as links between the two threads. An archived chat is
// moved out exactly as `session_edit split` would move it, so it is written in that plugin's shape and
// under its creator — duplicated rather than imported because edit-session need not be loaded.
const SPLIT_MARKER_CREATOR = '@matatbread/matbot-edit-session';

function linkMarker(relation: 'split-from' | 'continued-in', peerSessionId: string, targetMsg: number): Message {
  const marker: Marker = { type: 'marker', creator: SPLIT_MARKER_CREATOR, data: { relation, peerSessionId, targetMsg } };
  return { id: crypto.randomUUID(), role: 'marker', content: [marker], createdAt: new Date().toISOString(), traceId: crypto.randomUUID() };
}

/**
 * The chat's conversation, under the id it has always had.
 *
 * A chat maps to ONE session id for good, because things outside the chat hold that id — a background
 * job reporting to it, a schedule — and archiving in the web UI (to drop the context) used to strand
 * them: the next message started a fresh session under a new id, and every later append went into the
 * archived one, which the chat never shows. So an archived chat session is emptied in place instead,
 * its history moved to a new archived session linked both ways, as a split at the end would.
 *
 * The move is the session runner's to make (`reviveThrough`), after any turn holding the session, whose
 * write-back would restore what was moved out, and before the turn this message starts. Never from a
 * background job, which must not write its parent's sessions; there the id is only read. Nor for a
 * `lookup`, which only says which session it is: moving a chat's history is the chat's business, done
 * when it next speaks.
 */
async function chatSession(chatId: number, mode: 'speak' | 'lookup'): Promise<Session | null> {
  const services = servicesRef;
  const sessions = services?.sessions;
  if (!services || !sessions) return null;
  const settings = services.settings();
  const key      = `chat:${chatId}`;

  const storedId = await settings.get<string>(key).catch(() => undefined);
  let session    = storedId !== undefined ? await sessions.get(storedId) : null;
  if (session) sessionChats.set(session.id, chatId);
  if (services.isSubAgent() || mode === 'lookup') return session;

  if (session?.status === 'archived' && services.run !== undefined) {
    const write = reviveThrough(services.run, session.id);
    // Made now, so the session returned is the revived one. Deferred, it is made before this message's
    // turn all the same, which queues behind the turn it waits for.
    if (!write.deferred) {
      await write.done;
      session = await sessions.get(session.id) ?? session;
    }
  }
  if (!session) {
    session = createSession({ title: `${chatUsers.get(chatId)?.name ?? 'Telegram'} on Telegram` });
    await sessions.set(session.id, session);
    await settings.set(key, session.id);
  }
  if (session) sessionChats.set(session.id, chatId);
  return session;
}

// Revive a chat session through its runner, the one writer of a session (`SessionRunner.write`): after any
// turn holding it, and re-read then, since by that time it may have been revived or unarchived already.
function reviveThrough(run: SessionRunner, sessionId: string): SessionWrite {
  return run.write(sessionId, async () => {
    const current = await servicesRef?.sessions?.get(sessionId);
    if (current?.status !== 'archived') return true;
    return (await revive(current)) !== null;
  }, `[frontend-telegram] reviving chat session "${sessionId}" lost to repeated concurrent writes.`);
}

/**
 * Reactivate an archived chat session under its own id, moving its history out to a new archived session.
 *
 * Messages appended since it was archived (`keepOnRevive`) stay. They were sent to the chat after the
 * context was dropped: a job's report the user has just read on the phone, and is about to reply to.
 * Moved out with the rest, the reply would run with no sight of what it answers.
 */
async function revive(session: Session): Promise<Session | null> {
  const sessions = servicesRef!.sessions!;
  const keep     = keepOnRevive.get(session.id) ?? new Set<string>();
  const moved    = session.messages.filter(m => !keep.has(m.id));
  const kept     = session.messages.filter(m => keep.has(m.id));
  let next: Session;
  if (moved.length === 0) {
    next = { ...session, status: 'active', version: crypto.randomUUID() };
    const res = await sessions.cas(session.id, session.version, next);
    if (!res.ok) return null;
  } else {
    const archiveId = crypto.randomUUID();
    const forward   = linkMarker('continued-in', session.id, 0);
    const archive: Session = {
      ...session,
      id:        archiveId,
      version:   crypto.randomUUID(),
      title:     `${session.title ?? 'Telegram'} (archived ${session.updatedAt.slice(0, 10)})`,
      messages:  [...moved, forward],
      createdAt: new Date().toISOString(),
      updatedAt: forward.createdAt,
    };
    await sessions.set(archiveId, archive);
    const emptied: Session = { ...session, status: 'active', messages: [linkMarker('split-from', archiveId, moved.length - 1), ...kept] };
    next = { ...emptied, updatedAt: lastActivityAt(emptied), version: crypto.randomUUID() };
    const res = await sessions.cas(session.id, session.version, next);
    if (!res.ok) { await sessions.delete(archiveId); return null; }
  }
  keepOnRevive.delete(session.id);
  return next;
}

/**
 * The chat a session mirrors. Learned at boot, and whenever a chat speaks or is looked up; read again
 * from settings on a miss, so a mapping the boot read did not get (a failed read, another process
 * sharing this storage) is still found. One settings document read, and only for an unmapped session.
 */
async function chatOf(sessionId: string): Promise<number | undefined> {
  const known = sessionChats.get(sessionId);
  if (known !== undefined || !servicesRef) return known;
  const entries = await servicesRef.settings().entries().catch(() => ({} as Record<string, unknown>));
  for (const [key, value] of Object.entries(entries)) {
    if (value !== sessionId || !key.startsWith('chat:')) continue;
    const chatId = Number(key.slice('chat:'.length));
    if (!knownChats.has(chatId)) continue;
    sessionChats.set(sessionId, chatId);
    return chatId;
  }
  return undefined;
}

function matchesUser(user: ChatUser | undefined, wanted: string): boolean {
  const w = wanted.replace(/^@/, '').toLowerCase();
  return user?.name?.toLowerCase() === w || user?.username?.toLowerCase() === w;
}

export const plugin: MatbotPluginSpec = {
  apiVersion: PLUGIN_API_VERSION,

  tools: [
    {
      name:        'telegram_provider',
      description: `Get or set the LLM provider the Telegram bot uses. A 'set' is persisted and restored on restart.`,
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type:        'string',
            enum:        ['get', 'set'],
            description: 'get: return the current provider. set: switch to a different provider.',
          },
          provider: {
            type:        'string',
            description: 'Provider profile name, as configured (set only).',
          },
        },
      },
      executor: {
        async *execute(input: unknown) {
          const act = input as { action: 'get' | 'set'; provider?: string };

          if (act.action === 'get') {
            yield { type: 'result' as const, value: { provider: activeProviderName ?? null } };
            return;
          }

          if (act.action === 'set') {
            const svc = servicesRef;
            if (!svc) { yield { type: 'error' as const, message: 'Plugin not active' }; return; }
            if (!act.provider) { yield { type: 'error' as const, message: "'set' requires a provider name." }; return; }

            if (!svc.providers.has(act.provider)) {
              const available = describeProviders(svc.providers) || '(none configured)';
              yield { type: 'error' as const, message: `Unknown provider "${act.provider}". Configured: ${available}.` };
              return;
            }
            activeProviderName = act.provider;
            await svc.settings().set(SETTINGS_KEY_PROVIDER, act.provider);
            yield { type: 'result' as const, value: { provider: act.provider } };
            return;
          }

          yield { type: 'error' as const, message: `Unknown telegram_provider action "${(act as { action: string }).action}". Expected 'get' or 'set'.` };
        },
      } satisfies ToolExecutor<ToolResultOf<'telegram_provider'>>,
    },
    {
      name:        'telegram_open_door',
      description: 'Open the door for new chats to join the bot channel. The door remains open for 30 seconds or until the first message from a new user is received, whichever comes first. The user is asked first, and a call with nobody to ask is refused.',
      inputSchema: { type: 'object', properties: {} },
      executor: {
        async *execute(_input: unknown, ctx: ToolContext) {
          // Whoever joins gets what the owner's chat has — this matbot, through the model — so admitting
          // someone is the user's act, never the model's. Nothing is remembered about who it would be: the
          // door admits whichever chat speaks first, which is why a standing answer covers the act itself.
          const permit = await ctx.gate({
            gate: 'telegram_open_door.open', subject: { door: 'join' }, fallback: false,
            label: 'Open the Telegram door for 30 seconds? The first new chat to message the bot in that time joins it, with the same access to this matbot as yours.',
            standing: [{ subject: { door: 'join' }, label: 'opening the door to new Telegram chats' }],
          });
          if (!permit.allowed) { yield { type: 'error' as const, message: refusalMessage(permit, 'Opening the door') }; return; }
          openDoor = Date.now();
          yield { type: 'result' as const, value: { open_until: new Date(openDoor + 30_000).toISOString() } };
        },
      } satisfies ToolExecutor<ToolResultOf<'telegram_open_door'>>,
    },
    {
      name:        'telegram_send',
      description: 'Send a bare message straight to Telegram — the low-level route. Nothing is recorded in any conversation, so a follow-up question in the chat has no context of it. Prefer `session_action action:append` (`telegram_session` finds the session ID) to tell the user something they may want to follow up on. The message is prepended with 🔔. Sends to all chats that have previously contacted the bot, or to a specific chat if chatId is given. Files named in `files` are uploaded after the text — an image inline, audio as a clip, anything else as a document.',
      inputSchema: {
        type: 'object',
        properties: {
          text:   { type: 'string',  description: 'Notification text' },
          chatId: { type: 'integer', description: 'Target telegram chat ID. Omit to broadcast to all known chats.' },
          files:  {
            type:        'array',
            items:       { type: 'string' },
            description: 'Files to attach, each named by its file id or its name (a file another tool produced or stored). A file Telegram will not accept is reported and the text is still sent.',
          },
        },
        required: ['text'],
      },
      executor: {
        async *execute(input: unknown) {
          const token = botTokenRef;
          if (!token) { yield { type: 'error' as const, message: 'Telegram plugin not active' }; return; }

          const { text, chatId, files } = input as { text: string; chatId?: number; files?: string[] };
          const message = `🔔 ${text}`;
          const targets = chatId !== undefined ? [chatId] : [...knownChats];

          // Resolved BEFORE anything is sent, and by id or name because the model holds whichever the
          // tool that produced the file handed back. A name that resolves to nothing is an error, not a
          // silent text-only send: the attachment is usually the point of the notification.
          const store   = servicesRef?.files;
          const handles: FileHandle[] = [];
          for (const ref of files ?? []) {
            const handle = store === undefined ? null : (await store.get(ref) ?? await store.getByName(ref));
            if (!handle) {
              yield { type: 'error' as const, message: store === undefined
                ? 'No file store is registered, so files cannot be attached.'
                : `No file named "${ref}".` };
              return;
            }
            handles.push(handle);
          }

          if (targets.length === 0) {
            yield { type: 'result' as const, value: { sent: 0, attached: 0 } };
            return;
          }

          let sent = 0, attached = 0;
          for (const id of targets) {
            try {
              await sendMessage(token, id, message);
              sent++;
            } catch (e) {
              yield { type: 'stderr' as const, chunk: `Failed to send to chat ${id}: ${e}\n` };
              continue;
            }
            for (const handle of handles) {
              if (await sendAttachment(token, id, handle, NEVER_ABORTED)) attached++;
              else yield { type: 'stderr' as const, chunk: `Failed to attach "${handle.name}" to chat ${id}\n` };
            }
          }
          yield { type: 'result' as const, value: { sent, attached } };
        },
      } satisfies ToolExecutor<ToolResultOf<'telegram_send'>>,
    },
    {
      name:        'telegram_session',
      description: 'Returns a stable session ID for a Telegram user: the session (conversation) their telegram chat mirrors, found by their first name or @username (omit `user` to list every chat). A message appended to that session with session_action is also delivered to the chat, so this is how to report to someone on Telegram from anywhere else. The ID does not change when the session is archived: its history moves out and the ID stays.',
      inputSchema: {
        type: 'object',
        properties: {
          user: { type: 'string', description: "The person's Telegram first name or @username." },
        },
      },
      executor: {
        async *execute(input: unknown) {
          if (!servicesRef) { yield { type: 'error' as const, message: 'Telegram plugin not active' }; return; }
          const { user } = input as { user?: string };
          const ids = [...knownChats].filter(id => user === undefined || matchesUser(chatUsers.get(id), user));
          if (ids.length === 0) {
            const names = [...knownChats].map(id => chatUsers.get(id)?.name ?? chatUsers.get(id)?.username ?? String(id));
            yield { type: 'error' as const, message: user === undefined
              ? 'No Telegram chats are known yet.'
              : `No Telegram chat with a user named "${user}". Known: ${names.join(', ') || '(none)'}.` };
            return;
          }
          const chats: TelegramChatSession[] = [];
          for (const chatId of ids) {
            const who     = chatUsers.get(chatId);
            // Only looked up: a chat's session is created by its first message, which names the sender, and
            // its history is moved out of an archived one only when the chat next speaks.
            const session = await chatSession(chatId, 'lookup');
            chats.push({
              chatId,
              ...(who?.name     !== undefined ? { name: who.name }         : {}),
              ...(who?.username !== undefined ? { username: who.username } : {}),
              sessionId: session?.id ?? null,
              ...(session?.title !== undefined ? { title: session.title } : {}),
            });
          }
          yield { type: 'result' as const, value: { chats } };
        },
      } satisfies ToolExecutor<ToolResultOf<'telegram_session'>>,
    },
  ],

  async setup(services: MatbotMachine) {
    await migrateGateSubjects(services.PermissionGate, services.settings(), { 'telegram_open_door.open': legacy => ({ door: legacy }) });
    let botToken: string;
    try {
      botToken = await services.Vault.resolve('${TELEGRAM_API_KEY}');
    } catch {
      console.warn('[frontend-telegram] TELEGRAM_API_KEY not set; skipping');
      return;
    }

    const sessions = services.sessions;
    if (!sessions) throw new Error('frontend-telegram requires services.sessions');
    const run = services.run ?? (() => { throw new Error('frontend-telegram requires services.run'); })();

    services.registerFrontend({ name: PLUGIN_NAME });

    servicesRef = services;
    botTokenRef = botToken;

    const settings = services.settings();
    for (const id of await settings.get<number[]>(SETTINGS_KEY_KNOWN) ?? []) {
      knownChats.add(id);
      // Best-effort: a mapping this read misses is looked up again when a message is appended (`chatOf`).
      const sessionId = await settings.get<string>(`chat:${id}`).catch(() => undefined);
      if (sessionId !== undefined) sessionChats.set(sessionId, id);
      const user = await settings.get<ChatUser>(`user:${id}`).catch(() => undefined);
      if (user !== undefined) chatUsers.set(id, user);
    }

    // Restore a previously persisted provider, or fall back to the first configured profile (not an
    // alias: a role name is something code chooses, and nobody chose one here).
    const savedName    = await settings.get<string>(SETTINGS_KEY_PROVIDER);
    const fallbackName: string = (
      [...services.providers].find(([, e]) => !isProviderAlias(e))?.[0] ??
      (() => { throw new Error('frontend-telegram: no providers configured'); })()
    );
    const initialName = savedName !== undefined && services.providers.has(savedName)
      ? savedName
      : fallbackName;

    activeProviderName = initialName;


    const ac   = new AbortController();
    teardownAc = ac;
    const prompter = createPrompter(botToken, run);
    prompterRef = prompter;

    async function handleMessage(msg: TelegramMessage, senderName?: string): Promise<void> {
      const chatId = msg.chat.id;
      if (!knownChats.has(chatId)) {
        // A new user. Admit them only as the first-ever chat, or while the door is open.
        if (knownChats.size === 0 || (openDoor && (Date.now() - openDoor) < 30_000)) {
          knownChats.add(chatId);
          openDoor = 0; // a new user has joined — close the door immediately
          settings.set(SETTINGS_KEY_KNOWN, [...knownChats]).catch(() => {});
        } else {
          return; // Door closed and chat unknown — ignore.
        }
      }

      // Snapshot the active provider name so a mid-run switch doesn't affect this call. The runner
      // resolves the adapter from the name, so we no longer build it here.
      const providerName = activeProviderName;
      const principal: Principal = { id: `telegram-${senderName ?? chatId}`, type: 'user'};
      try {
        sendChatAction(botToken, chatId, 'typing').catch(() => {});

        const user: ChatUser = {
          ...(senderName        !== undefined ? { name: senderName }            : {}),
          ...(msg.from?.username !== undefined ? { username: msg.from.username } : {}),
        };
        const known = chatUsers.get(chatId);
        if (known?.name !== user.name || known?.username !== user.username) {
          chatUsers.set(chatId, user);
          settings.set(`user:${chatId}`, user).catch(() => {});
        }

        // The runner appends + persists the user message when the turn starts, so only ensure the
        // session exists here.
        const session = (await chatSession(chatId, 'speak'))!;

        // Keep the typing indicator alive; Telegram expires it after ~5 s. Not while a question waits
        // on the user — "typing…" over an unanswered question reads as "don't reply yet".
        const typingInterval = setInterval(
          () => { if (!prompter.pending(chatId)) void sendChatAction(botToken, chatId, 'typing'); },
          4_000,
        );

        let responseText = '';
        try {
          // Concurrent messages for this chat hit the same session, so the runner queues them — no
          // per-chat lock needed. We render only our own turn and its descendants (rootTraceId), so
          // concurrent submissions don't cross-render.
          // Attachments are fetched here and handed over BY VALUE; the runner writes them to the
          // file store and swaps in `file-ref`s before the turn is enqueued.
          const { content, failed } = await messageContent(botToken, msg, ac.signal);
          if (failed.length > 0) {
            await sendMessage(botToken, chatId, `I couldn't download: ${failed.join(', ')}. Try sending it again.`);
          }
          if (content.length === 0) return;

          const view = await run.open({
            sessionId: session.id,
            signal:    ac.signal,
            content,
            provider:  providerName,
            principal,
            // A question is sent to the chat and the turn waits for the answer; see prompt.ts.
            prompt:    prompter.promptFor(chatId, session.id, msg.from),
          });
          // Drain to session idle, not just our own turn's `done`: a `followup` resubmission spawned
          // by our turn runs as a *later* turn with its own traceId. We adopt the turns descended from
          // ours (rootTraceId lineage) and ignore any concurrent submission's turns. Each turn's
          // assistant text is sent when it completes. A turn's machine-authored (robo) content — a
          // trigger's fenced context, a followup's prompt — is not sent: it is matbot talking to the
          // model, and on a phone it is noise around the answer it produces.
          const owned = new Set<string>([view.traceId]);
          for await (const event of view.events) {
            if (event.type === 'idle') break;
            if (event.type === 'queued') {
              if (owned.has(event.rootTraceId)) owned.add(event.traceId);
              continue;
            }
            if (!owned.has(event.traceId)) continue;
            if (event.type === 'text-delta') responseText += event.delta;
            // Sent as it arrives, ahead of the turn's prose: a file event lands while a tool is still
            // running, and the assistant's own text is only flushed once the turn completes.
            else if (event.type === 'file') await sendAttachment(botToken, chatId, event.handle, ac.signal);
            else if (event.type === 'done' || event.type === 'aborted'
                     || event.type === 'error' || event.type === 'cancelled') {
              if (responseText.trim()) await sendMessage(botToken, chatId, responseText);
              responseText = '';
            }
            // Swallow: thinking, usage, tool:start/stdout/stderr/end
          }
        } finally {
          clearInterval(typingInterval);
        }
      } catch (e) {
        if (!ac.signal.aborted) {
          // A refused attachment already says exactly what is wrong and which file — relay it rather
          // than flattening it to "an error occurred", which leaves the sender with nothing to act on.
          const reply = isMediaRejectedError(e) ? e.message : 'An error occurred. Please try again.';
          if (!isMediaRejectedError(e)) console.warn(`[frontend-telegram] Error for chat ${chatId}: ${e}\n`);
          try {
            await sendMessage(botToken, chatId, reply);
          } catch { /* ignore send failures */ }
        }
      }
    }

    // A message is first offered to any question parked in its chat: it may be the answer, and it
    // must not start a turn of its own if so. `/cancel` gives up on the question and its turn.
    async function routeMessage(msg: TelegramMessage, senderName?: string): Promise<void> {
      const chatId = msg.chat.id;
      if (knownChats.has(chatId) && /^\/cancel(@\w+)?$/.test(msg.text?.trim() ?? '')) {
        if (prompter.cancelChat(chatId, '✖ Cancelled.') > 0) return;
        const sessionId = await settings.get<string>(`chat:${chatId}`);
        const running   = sessionId !== undefined && run.status(sessionId).running;
        if (running) run.cancelTurn(sessionId);
        await sendMessage(botToken, chatId, running ? 'Stopped.' : 'Nothing to cancel.').catch(() => {});
        return;
      }
      if (prompter.onMessage(msg) === 'answered') return;
      await handleMessage(msg, senderName);
    }

    // Background sub-agent runs share the bot token with the foreground process; two concurrent
    // getUpdates long-polls on the same token make Telegram return 409 Conflict. So a sub-agent
    // skips polling (the foreground owner keeps it) but still has a live setup() — it can send.
    if (services.isSubAgent()) {
      console.warn(`[frontend-telegram] Bot started in send-only mode (sub-agent; polling skipped)\n`);
      return;
    }

    // A message appended to a chat's session outside any turn — a background job's report — is delivered
    // to that chat, which mirrors its session. Without this the chat never shows it, and a follow-up asked
    // there draws on context the user was never shown. Read back as whoever appended it: that principal
    // just wrote the session, so it can read it.
    //
    // An append to an ARCHIVED chat session reactivates it, keeping what was appended (see `revive`). The
    // user reads the message on the phone and replies, and the reply must run with it in context. Left
    // archived, the reply's revive would move the message out with the rest of the history.
    services.Notifier.consume(n => {
      if (n.kind !== SessionAppendKind) return;
      const deliver = async (): Promise<void> => {
        const chatId = await chatOf(n.sessionId);
        if (chatId === undefined) return;
        const session = await sessions.get(n.sessionId);
        for (const m of session?.messages ?? []) {
          if (m.role !== 'assistant' || !n.messageIds.includes(m.id)) continue;
          const text = m.content.filter((c): c is Extract<typeof c, { type: 'text' }> => c.type === 'text').map(c => c.text).join('\n').trim();
          if (text) await sendMessage(botToken, chatId, `🤖 ${text}`);
        }
        if (session?.status !== 'archived') return;
        const keep = keepOnRevive.get(session.id) ?? new Set<string>();
        for (const id of n.messageIds) keep.add(id);
        keepOnRevive.set(session.id, keep);
        // After any turn holding it, which would write back over the move.
        reviveThrough(run, session.id);
      };
      void (n.principal !== undefined ? runAs(n.principal, deliver) : deliver())
        .catch((e: unknown) => console.warn(`[frontend-telegram] Could not deliver a message appended to session ${n.sessionId}: ${e}\n`));
    }, ac.signal, n => n.kind === SessionAppendKind);

    // Long-poll loop — runs until teardown.
    void (async () => {
      let offset = 0;
      while (!ac.signal.aborted) {
        try {
          const updates = await getUpdates(botToken, offset, 30, ac.signal);
          for (const update of updates) {
            offset = update.update_id + 1;
            const msg = update.message;
            // A photo with no caption is a real message, so the gate is "did this carry anything?"
            // rather than "does it have text" — the latter dropped every attachment on the floor.
            if (msg && (msg.text || msg.caption || msg.photo || msg.document || msg.audio || msg.voice || msg.video)) {
              // Establish this message's principal at the dispatch entry so the session/settings
              // store access inside handleMessage runs under it (the turn itself is scoped by pump).
              const senderName = msg.from?.first_name || msg.from?.username;
              const principal: Principal = { id: `telegram-${senderName ?? msg.chat.id}`, type: 'user'};
              void runAs(principal, () => routeMessage(msg, senderName));
            }
            if (update.callback_query) void prompter.onButton(update.callback_query).catch(() => {});
          }
        } catch (e) {
          if (ac.signal.aborted) break;
          console.warn(`[frontend-telegram] Poll error: ${e}\n`);
          // Brief back-off; abort exits the wait immediately.
          await new Promise<void>(resolve => {
            const t = setTimeout(resolve, 2_000);
            ac.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
          });
        }
      }
    })();

    console.warn(`[frontend-telegram] Bot started (provider: ${initialName})\n`);
  },

  async teardown() {
    // Aborting the shared signal cancels any in-flight turn via the runner.
    prompterRef?.closeAll();
    prompterRef    = undefined;
    teardownAc?.abort();
    teardownAc     = undefined;
    servicesRef    = undefined;
    botTokenRef    = undefined;
    knownChats.clear();
    sessionChats.clear();
    chatUsers.clear();
    keepOnRevive.clear();
  },
};
