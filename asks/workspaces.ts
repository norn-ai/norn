import type { WorkspaceSeed } from '../capabilities/workspaces.ts';
import type { Ask } from './contracts.ts';
export function asksWorkspaces(asks: readonly Ask[], add: WorkspaceSeed) {
  for (const ask of asks) {
    if (ask.machineId) add(ask.id, ask.machineId, ask.projectId, ask.branch);
  }
}
