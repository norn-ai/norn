import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { Project } from './contracts.ts';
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
// it is on, its project, and its branch when the project's worktrees have one. prepared says that the capability layer asked the machine to
// make it: from then on the machine may hold the workspace or its branch, also when the preparation never answered, until the machine
// removed them.
export type WorkspaceEntry = {
  workspace: string;
  machineId: string;
  project?: string;
  branch?: string;
  prepared?: true;
};

type Row = { workspace: string; machine_id: string; project: string | null; branch: string | null; prepared: number };

const schema = `create table workspaces (
  workspace text primary key,
  machine_id text not null,
  project text,
  branch text,
  prepared integer not null default 0)`;

// The record of the workspaces that the capability layer prepares, in a table of its own in the database of the control plane, which only
// this class reads and writes. The layer that prepares a workspace and its branch records it, so that the name of a branch has one owner:
// routing reserves a branch in the same step in which it picks the name (see reserve), so that two tasks routed at the same time never get
// the same one, and the preparation of a workspace records it before the machine makes it (see AgentSpecs.agentSpec). Git lets only one
// worktree have a branch, and a branch that the machine kept holds commits that a new workspace on its name would take over, so a name
// stays taken while an entry has it. When an entry goes is decided in one place, AgentSpecs.releaseWorkspace, which the plugin that asked
// for the workspace calls once it is done with it.
export class Workspaces {
  #db: DatabaseSync;

  // Opens the record in the database at path (':memory:' for tests). A database without it gets it, filled in the same transaction with
  // the workspaces that initial gives: those that the plugins held before the record was there, which the release that brings it takes
  // over (see workspacesOfState in server/migration.ts). A record that is there is opened as it is.
  constructor(path: string, { initial }: { initial?: () => WorkspaceEntry[] } = {}) {
    this.#db = openDatabase(path);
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

  // Records entry, in place of what the record held of the same workspace. A workspace that was prepared stays so until its machine removed
  // it (see removed): routing a workspace again does not make the machine forget what it made.
  record({ workspace, machineId, project, branch, prepared }: WorkspaceEntry) {
    this.#db
      .prepare(
        `insert into workspaces (workspace, machine_id, project, branch, prepared) values (?, ?, ?, ?, ?)
         on conflict (workspace) do update set machine_id = excluded.machine_id, project = excluded.project, branch = excluded.branch,
           prepared = max(prepared, excluded.prepared)`,
      )
      .run(workspace, machineId, project ?? null, branch ?? null, prepared ? 1 : 0);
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

  // The machine removed workspace and its branch: nothing of it is left there, and its entry keeps the name for the plugin that prepares it
  // again on it later.
  removed(workspace: string) {
    this.#db.prepare('update workspaces set prepared = 0 where workspace = ?').run(workspace);
  }

  // Drops the entry of workspace, whose branch name is free again: the plugin that asked for the workspace no longer needs it, and the
  // machine holds nothing of it on that name.
  forget(workspace: string) {
    this.#db.prepare('delete from workspaces where workspace = ?').run(workspace);
  }

  // The entry of workspace, if the record has one.
  entry(workspace: string): WorkspaceEntry | undefined {
    const row = this.#db.prepare('select * from workspaces where workspace = ?').get(workspace) as Row | undefined;
    return row && entryOf(row);
  }

  // Every entry of the record.
  entries(): WorkspaceEntry[] {
    const rows = this.#db.prepare('select * from workspaces').all() as Row[];
    return rows.map(entryOf);
  }

  close() {
    this.#db.close();
  }
}

const entryOf = (row: Row): WorkspaceEntry => ({
  workspace: row.workspace,
  machineId: row.machine_id,
  ...(row.project !== null && { project: row.project }),
  ...(row.branch !== null && { branch: row.branch }),
  ...(row.prepared === 1 && { prepared: true }),
});

export type WorkspaceSeed = (
  workspace: string,
  machineId: string,
  project: string | undefined,
  branch: string | undefined,
) => void;
