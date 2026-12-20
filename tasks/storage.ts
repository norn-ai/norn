import type { View } from '../store/core.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { TopicTask } from './task-topic.ts';
export function tasksState() {
  return { topicTasks: [] as TopicTask[] };
}
export type Store = View<
  ReturnType<typeof tasksState>,
  {
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    machines: readonly Readonly<Machine>[];
  }
>;
