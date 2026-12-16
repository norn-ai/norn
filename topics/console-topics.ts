import { agentNameOf } from './agent-name.ts';
import type { Topic } from '../store/state.ts';
import type { ConsoleTopic, ConsoleTopicState } from '../server/console-state.ts';
import type { Topics } from './topics.ts';

// The state of a topic as the console shows it: ready for an open topic, as the console named it before the session layer, and the rest as
// they are.
export const consoleState = (state: Topic['state']): ConsoleTopicState => (state === 'open' ? 'ready' : state);

// The topics as the console lists them (see ConsoleTopic): what the console shows of each record, with the status of its session while it
// is open and the name of its agent. Topics of removed bindings, which wait for their cleanup, are left out.
export async function consoleTopics(topics: Topics): Promise<ConsoleTopic[]> {
  const listed: ConsoleTopic[] = [];
  for (const t of topics.store.data.topics) {
    if (t.going) continue;
    const status = await topics.statusOf(t);
    listed.push({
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
      ...(t.resident && { resident: true as const }),
      ...(t.openKey && { openKey: t.openKey }),
    });
  }
  return listed;
}
