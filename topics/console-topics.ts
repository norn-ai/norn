import { visibleTopics } from './storage.ts';
import { agentNameOf } from './agent-name.ts';
import type { Topic } from './contracts.ts';
import type { SessionStatus } from '../sessions/session-types.ts';
import type { Topics } from './topics.ts';

// The state of a topic as the console shows it: ready for a topic with an open session, as the console named it before the session layer.
export type ConsoleTopicState = Exclude<Topic['state'], 'open'> | 'ready';
// A topic as the console lists it (see consoleTopics): what its record says, with the status of its session while it is open and the name
// of its agent. resident marks the topic of the resident agent of a direct chat.
// A topic without what only Bridge reads: the messages, reactions, cards, COT and proposal, the message that opened it, the sources and
// drafts of messages sent as the owner, which name the owner's chats and hold what the owner would send, and the digests that wait for its
// agent, which hold what others wrote in them, and the replies of the topics that it asked, which wait for it the same way.
export type ConsoleTopic = Pick<
  Topic,
  | 'id'
  | 'bindingId'
  | 'appId'
  | 'chatId'
  | 'rootId'
  | 'title'
  | 'error'
  | 'createdAt'
  | 'endedAt'
  | 'machineId'
  | 'session'
  | 'conversation'
  | 'adopted'
  | 'opener'
  | 'projectId'
  | 'agentConfigId'
  | 'branch'
  | 'cwd'
  | 'routed'
  | 'openKey'
> & { state: ConsoleTopicState; status?: SessionStatus; agentName: string; resident?: true };

// The state of a topic as the console shows it: ready for an open topic, as the console named it before the session layer, and the rest as
// they are.
export const consoleState = (state: Topic['state']): ConsoleTopicState => (state === 'open' ? 'ready' : state);

// The topics as the console lists them (see ConsoleTopic): what the console shows of each record, with the status of its session while it
// is open and the name of its agent. Topics of removed bindings, which wait for their cleanup, are left out.
export async function consoleTopics(topics: Topics): Promise<ConsoleTopic[]> {
  const shown = visibleTopics(topics.store.data);
  const statuses = await topics.statusesOf(shown);
  return shown.map((t) => {
    const status = statuses.get(t.id);
    return {
      id: t.id,
      bindingId: t.bindingId,
      appId: t.appId,
      chatId: t.chatId,
      rootId: t.rootId,
      title: t.title,
      state: consoleState(t.state),
      ...(status && { status }),
      error: t.error,
      createdAt: t.createdAt,
      ...(t.endedAt !== undefined && { endedAt: t.endedAt }),
      agentName: agentNameOf(t),
      ...(t.machineId && { machineId: t.machineId }),
      ...(t.session && { session: t.session }),
      ...(t.conversation && { conversation: t.conversation }),
      ...(t.adopted && { adopted: t.adopted }),
      ...(t.opener && { opener: t.opener }),
      ...(t.projectId && { projectId: t.projectId }),
      ...(t.agentConfigId && { agentConfigId: t.agentConfigId }),
      ...(t.branch && { branch: t.branch }),
      ...(t.cwd && { cwd: t.cwd }),
      ...(t.routed && { routed: t.routed }),
      ...(topics.store.residents.has(t.id) && { resident: true as const }),
      ...(t.openKey && { openKey: t.openKey }),
    };
  });
}
