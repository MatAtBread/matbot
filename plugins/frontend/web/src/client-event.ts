import type { Message, PipelineEvent } from '@matatbread/matbot-plugin-api';

/**
 * What a `done` or `aborted` tells a client of its turn: the messages stored under the turn's own traceId.
 * Chosen by traceId, not as a slice, because a turn's messages are not one: a parallel reply is placed ahead
 * of a turn that is running, or already answered, and a retract-and-rerun answers a turn whose user message is
 * another's. None is given a position, for the same reason: it would be wrong as soon as something is placed
 * ahead of it. A message is named by its `id`.
 */
export interface ClientTurn { title?: string; messages: Message[] }

type Terminal = Extract<PipelineEvent, { type: 'done' | 'aborted' }>;
type Slim<E> = E extends Terminal ? Omit<E, 'session'> & { turn: ClientTurn } : E;
export type ClientEvent = Slim<PipelineEvent>;

// The runner's terminals carry the whole session, which costs nothing in its process and megabytes on a wire.
// A client has it already: it drew the history when it opened the session, and the turn as it streamed.
export function clientEvent(ev: PipelineEvent): ClientEvent {
  if (ev.type !== 'done' && ev.type !== 'aborted') return ev;
  const { session, ...rest } = ev;
  return {
    ...rest,
    turn: {
      ...(session.title !== undefined ? { title: session.title } : {}),
      messages: session.messages.filter(m => m.traceId === ev.traceId),
    },
  };
}
