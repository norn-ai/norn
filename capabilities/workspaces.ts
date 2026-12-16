import { DatabaseSync } from 'node:sqlite';
import type { Project } from '../store/state.ts';
import type { WorkspaceProject } from '../machines/link.ts';
// The project of a topic that has none (a direct chat that found none) works in an empty directory of its own, as a project without
// repositories whose topics are isolated; none is no id of a real project, which are uuids.
const emptyProject: WorkspaceProject = { id: 'none', repos: [], workMode: 'isolated' };
// project as the client of machine machineId needs it to prepare or remove a workspace (see ClientApi in link.ts): the directory that a
// project adopted counts only on the machine it adopted it on.
export const workspaceOf = (p: Project | undefined, machineId: string): WorkspaceProject =>
  !p
    ? emptyProject
    : {
        id: p.id,
        repos: p.repos,
        workMode: p.workMode,
        ...(p.adopted?.machineId === machineId && { adoptedDir: p.adopted.dir }),
      };
// Whether the worktrees of project p have a branch of their own: it has repositories and gives each topic a directory.
export const hasBranch = (p: Project | undefined) => Boolean(p?.repos.length && p.workMode === 'isolated');

// The workspaces that the capability layer prepares for agents, and the branches that they have, which the layer owns (see Workspaces).

// A workspace as the record holds it: its id, which the plugin that asked for it gives (see RunWorkspace in agent-spec.ts), the machine
// it is on, its project, and its branch when the project's worktrees have one.
export type WorkspaceEntry = { workspace: string; machineId: string; project?: string; branch?: string };

type Row = { workspace: string; machine_id: string; project: string | null; branch: string | null };

const schema = `create table workspaces (
  workspace text primary key,
  machine_id text not null,
  project text,
  branch text)`;

// The record of the workspaces that the capability layer prepares, in a table of its own in the database of the control plane, which only
// this class reads and writes. The layer that prepares a workspace and its branch records it, so that the name of a branch has one owner:
// routing reserves a branch in the same step in which it picks the name (see reserve), so that two tasks routed at the same time never get
// the same one, and the preparation of a workspace records it before the machine makes it (see AgentSpecs.agentSpec). An entry goes once
// the workspace is gone and its branch with it (see AgentSpecs.removeWorkspace), or once the plugin that asked for it no longer needs it
// (see forget). Git lets only one worktree have a branch, and a branch that the machine kept holds commits that a new workspace on its name
// would take over, so a name stays taken while an entry has it.
export class Workspaces {
  #db: DatabaseSync;

  // Opens the record in the database at path (':memory:' for tests). A database without it gets it, filled in the same transaction with
  // the workspaces that initial gives: those that the plugins held before the record was there, which the release that brings it takes
  // over (see workspacesOfState in store/migration.ts). A record that is there is opened as it is.
  constructor(path: string, { initial }: { initial?: () => WorkspaceEntry[] } = {}) {
    this.#db = new DatabaseSync(path);
    const exists = this.#db.prepare("select 1 from sqlite_master where type = 'table' and name = 'workspaces'").get();
    if (exists) return;
    this.#db.exec('begin');
    try {
      this.#db.exec(schema);
      for (const entry of initial?.() ?? []) this.record(entry);
      this.#db.exec('commit');
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
  }

  // Records entry, in place of what the record held of the same workspace.
  record({ workspace, machineId, project, branch }: WorkspaceEntry) {
    this.#db
      .prepare(
        `insert into workspaces (workspace, machine_id, project, branch) values (?, ?, ?, ?)
         on conflict (workspace) do update set machine_id = excluded.machine_id, project = excluded.project, branch = excluded.branch`,
      )
      .run(workspace, machineId, project ?? null, branch ?? null);
  }

  // Records entry with a branch of its own and returns the branch: wanted, or the first of wanted-2, wanted-3, … that no other workspace
  // has. Picking the name and recording it are one step, so that nobody else can pick the same name in between.
  reserve(entry: Omit<WorkspaceEntry, 'branch'>, wanted: string) {
    const taken = new Set(
      this.entries()
        .filter((x) => x.workspace !== entry.workspace)
        .map((x) => x.branch),
    );
    let branch = wanted;
    for (let n = 2; taken.has(branch); n++) branch = `${wanted}-${n}`;
    this.record({ ...entry, branch });
    return branch;
  }

  // Drops the entry of workspace, whose branch name is free again: the plugin that asked for the workspace no longer needs it, and the
  // machine holds nothing of it on that name.
  forget(workspace: string) {
    this.#db.prepare('delete from workspaces where workspace = ?').run(workspace);
  }

  // Every entry of the record.
  entries(): WorkspaceEntry[] {
    const rows = this.#db.prepare('select * from workspaces').all() as Row[];
    return rows.map((row) => ({
      workspace: row.workspace,
      machineId: row.machine_id,
      ...(row.project !== null && { project: row.project }),
      ...(row.branch !== null && { branch: row.branch }),
    }));
  }

  close() {
    this.#db.close();
  }
}
