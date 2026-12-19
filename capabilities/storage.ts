import type { View } from '../store/core.ts';
import type { Project, AgentConfig } from './contracts.ts';
import type { Machine } from '../machines/contracts.ts';
export function capabilitiesState() {
  return { projects: [] as Project[], agentConfigs: [] as AgentConfig[] };
}
export type Store = View<
  ReturnType<typeof capabilitiesState> & { defaultAgentConfigId?: string },
  { machines: readonly Readonly<Machine>[]; skills: readonly { name: string }[] }
> & {
  checkConfig(id: string, change: 'members' | 'apiOnly' | 'delete'): void;
  mergeProject(from: string, to: string): void;
  checkProject(id: string): void;
  checkActiveConfig(id: string): void;
};

export function checkMachine(data: Store['data'], id: string) {
  if (data.agentConfigs.some((x) => x.machineId === id)) throw Error('请先移除该机器上的 Agent 配置');
  if (data.projects.some((x) => x.adopted?.machineId === id)) throw Error('请先移除该机器上的项目');
}
