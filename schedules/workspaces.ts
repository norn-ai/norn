import type { WorkspaceSeed } from '../capabilities/workspaces.ts';
import type { Schedule } from './contracts.ts';
import { runIdOf } from './schedules.ts';
export function schedulesWorkspaces(schedules: readonly Schedule[], add: WorkspaceSeed) {
  for (const s of schedules) {
    const { active } = s;
    if (active?.machineId) add(runIdOf(s, active.n), active.machineId, active.projectId, active.branch);
    for (const r of s.releasing ?? []) {
      if (r.workspace) add(runIdOf(s, r.n), r.machineId, r.workspace.projectId, r.workspace.branch);
    }
  }
}
