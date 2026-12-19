import type { View } from '../store/core.ts';
import type { Schedule, Proposal } from './contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
export function schedulesState() {
  return { schedules: [] as Schedule[] };
}
export type Store = View<
  ReturnType<typeof schedulesState>,
  {
    machines: readonly Readonly<Machine>[];
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    defaultAgentConfigId?: string;
    bindings: readonly Readonly<Binding>[];
    topics: readonly Readonly<Topic>[];
  }
> & {
  setProposal(t: Topic, proposal: Proposal): void;
  clearProposal(t: Topic, proposal: Proposal): void;
};
