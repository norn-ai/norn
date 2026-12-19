import type { WorkspaceSeed } from '../capabilities/workspaces.ts';
import type { Topic, ApiRun } from './contracts.ts';
export function topicsWorkspaces(topics: readonly Topic[], add: WorkspaceSeed) {
  for (const t of topics) {
    if (t.routed && t.machineId && !t.adopted) add(t.workspace ?? t.id, t.machineId, t.projectId, t.branch);
  }
}
export function apiWorkspaces(apiRuns: readonly ApiRun[], add: WorkspaceSeed) {
  for (const run of apiRuns) {
    if (run.cwd) add(run.workspaceId, run.machineId, undefined, undefined);
  }
}
