import type { View } from '../store/core.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
export type Store = View<
  {},
  {
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    machines: readonly Readonly<Machine>[];
  }
>;
