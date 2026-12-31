import { directBindings } from '../feishu/owner-chat.ts';
import type { Binding } from '../feishu/contracts.ts';
import { hasResident } from '../topics/resident.ts';
import type { Topics } from '../topics/topics.ts';
import type { Topic } from '../topics/contracts.ts';
import { residentId, type WakeTarget } from './wakes.ts';

type OpenGoal = { id: string; led: boolean; topicIds: string[] };

// The direct chat where the owner of topic is reached: that of the topic, or for a topic of a group the direct chat of the same app, when it
// has only one. No app stands in for another (see owner-chat.ts).
function directChatOf(topic: Topic, bindings: readonly Binding[]) {
  const own = bindings.find((b) => b.id === topic.bindingId);
  if (own?.chatType === 'p2p') return own;
  const direct = directBindings(bindings, topic.appId);
  return direct.length === 1 ? direct[0] : undefined;
}

// The direct chats with a resident agent, each with the open goals that are its owner's. A goal belongs to the chat of its earliest topic whose
// chat has a resident. One whose topics are all gone, or that has none, says nothing of whose it is: it belongs to the resident when there is
// only one. A goal of a chat without a resident belongs to nobody here.
export function residentTargets(topics: Topics, goals: OpenGoal[]): { binding: Binding; target: WakeTarget }[] {
  const { bindings } = topics.store.data;
  const residents = bindings.filter(hasResident);
  if (!residents.length) return [];
  const byId = topics.byId();
  const chatOf = ({ topicIds }: OpenGoal) => {
    const known = topicIds.flatMap((id) => byId.get(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
    if (!known.length) return residents.length === 1 ? residents[0] : undefined;
    return known.map((topic) => directChatOf(topic, bindings)).find(hasResident);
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
