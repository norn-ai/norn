import type { View } from '../store/core.ts';

import type { Topic } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import { outageNoticesState } from './outage-notices.ts';
export function topicsState() {
  return { topics: [] as Topic[], ...outageNoticesState() };
}
// Cleanup still needs the records of removed bindings. Lookups and routing see the same topics as after cleanup.
export function visibleTopics(data: { topics: readonly Topic[] }) {
  return data.topics.filter((topic) => !topic.going);
}

export type Store = View<
  ReturnType<typeof topicsState>,
  {
    machines: readonly Readonly<Machine>[];
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    defaultAgentConfigId?: string;
    apps: readonly Readonly<App>[];
    bindings: readonly Readonly<Binding>[];
  }
> & {
  residents: import('./resident-records.ts').Residents;
  links: import('../tasks/task-topic.ts').TopicTasks;
  noticeTopic(appId: string, ids: string[]): string | undefined;
  draftTopic(appId: string, ids: string[]): string | undefined;
  forgetTopic(id: string): void;
  // The direct chats of the owners of an app (see feishu/owner-chat.ts), where they hear what a machine does (see OutageNotices).
  ownerChats(app: App): string[];
  // Keep the project in use while the bot posts the root. A failed post must leave no saved binding.
  pendingBindings: Set<Binding>;
  addBinding(
    fields: import('../feishu/platform.ts').BindingFields,
    chat: Pick<Binding, 'appId' | 'chatId' | 'chatType'>,
  ): Binding;
};
export function checkActiveConfig(topics: Topic[], id: string) {
  if (topics.some((t) => t.agentConfigId === id && ['starting', 'open'].includes(t.state)))
    throw Error('该 Agent 配置还有进行中的话题');
}
export function checkActiveProject(topics: Topic[], id: string) {
  if (topics.some((t) => t.projectId === id && ['starting', 'open'].includes(t.state)))
    throw Error('该项目还有进行中的话题');
}

export function replaceTopicProject(topics: Topic[], from: string, to: string) {
  for (const t of topics) if (t.projectId === from) t.projectId = to;
}
