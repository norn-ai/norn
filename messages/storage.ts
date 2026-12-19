import type { View } from '../store/core.ts';
import type { App } from '../feishu/contracts.ts';
import type { TopicRoute } from '../topics/task-routing.ts';
import type { MessageCards, messagesState } from './cards.ts';
import type { TopicTasks } from '../tasks/task-topic.ts';
export type Store = View<ReturnType<typeof messagesState>> & {
  links: Pick<TopicTasks, 'idFor' | 'holders' | 'viewFor'>;
  cards: MessageCards;
  routes(): readonly TopicRoute[];
  ownerChats(app: App): string[];
};
