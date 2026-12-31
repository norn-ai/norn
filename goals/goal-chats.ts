import { directBindings } from '../feishu/owner-chat.ts';
import type { Binding } from '../feishu/contracts.ts';
import { hasResident } from '../topics/resident.ts';
import type { Topics } from '../topics/topics.ts';
import type { Topic } from '../topics/contracts.ts';
import { residentId, type WakeTarget } from './wakes.ts';

type OpenGoal = { id: string; led: boolean; topicIds: string[] };

// The enabled direct chat where the owner of topic is reached: that of the topic, or for a topic of a group the direct chat of the same app,
// when it has only one.
function directChatOf(topic: Topic, bindings: readonly Binding[]) {
  const own = bindings.find((b) => b.id === topic.bindingId);
  if (own?.chatType === 'p2p') return own.enabled ? own : undefined;
  const direct = directBindings(bindings, topic.appId);
  return direct.length === 1 ? direct[0] : undefined;
}

// The direct chats with a resident agent, each with the open goals that are its owner's. A goal belongs to the chat of its earliest topic whose
// chat has a resident. When no topic leads to a chat, since the goal has none, they are gone, or their apps have no direct chat, it is the
// goal of the only owner there is: it belongs to the only direct chat of the whole control plane, and to nobody when there are several. A
// goal of a chat without a resident belongs to nobody here, since another chat may be that of another owner.
export function residentTargets(topics: Topics, goals: OpenGoal[]): { binding: Binding; target: WakeTarget }[] {
  const { bindings } = topics.store.data;
  const residents = bindings.filter(hasResident);
  if (!residents.length) return [];
  const all = directBindings(bindings);
  const only = all.length === 1 ? all[0] : undefined;
  const byId = topics.byId();
  const chatOf = ({ topicIds }: OpenGoal) => {
    const known = topicIds.flatMap((id) => byId.get(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    const chats = known.flatMap((topic) => directChatOf(topic, bindings) ?? []);
    return chats.length ? chats.find(hasResident) : only;
  };
  const byChat = Map.groupBy(goals, chatOf);
  return residents.map((binding) => {
    const own = byChat.get(binding) ?? [];
    return {
      binding,
      target: {
        kind: 'resident',
        id: residentId(binding.id),
        goals: own.filter((goal) => !goal.led).map((goal) => goal.id),
        own: topics.residentSessions.topicsOf(binding).map((topic) => topic.id),
        led: own.filter((goal) => goal.led).map((goal) => goal.id),
      },
    };
  });
}
