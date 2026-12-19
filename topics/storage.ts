import type { View } from '../store/core.ts';
import type { Proposal } from '../schedules/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { App, Binding } from '../feishu/contracts.ts';
export function topicsState() {
  return { topics: [] as Topic[] };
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
  links: import('../tasks/task-topic.ts').TopicTasks;
  draftTopic(appId: string, ids: string[]): string | undefined;
  forgetTopic(id: string): void;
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

export function setProposal(store: Store, t: Topic, proposal: Proposal) {
  t.proposal = proposal;
  store.save();
}
export function clearProposal(store: Store, t: Topic, proposal: Proposal) {
  if (t.proposal !== proposal) return;
  delete t.proposal;
  store.save();
}
