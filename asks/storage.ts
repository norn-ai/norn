import type { View } from '../store/core.ts';
import type { Ask } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Binding } from '../feishu/contracts.ts';
export function asksState() {
  return { asks: [] as Ask[] };
}
export type Store = View<
  ReturnType<typeof asksState>,
  {
    machines: readonly Readonly<Machine>[];
    projects: readonly Readonly<Project>[];
    agentConfigs: readonly Readonly<AgentConfig>[];
    defaultAgentConfigId?: string;
  }
> & { binding(id: string): Readonly<Binding> | undefined };
