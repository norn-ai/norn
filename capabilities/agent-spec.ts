import { publicText } from '../store/core.ts';
import { repoDirNames } from '../machines/repos.ts';
import { workspaceOf } from './workspaces.ts';
import type { Operations } from '../machines/operations.ts';
import type { AgentConfig, Project } from './contracts.ts';
import type { Kind, Machine } from '../machines/contracts.ts';
import type { StartSpec } from '../machines/agent-runtime.ts';
import type { WorkspaceEntry, Workspaces } from './workspaces.ts';

// The capability layer's side of starting an agent: what an agent configuration and a project come to when an agent starts. The preparation
// of the agent's directory (its workspace, its skills and its standing prompt) and the permission mode are here, once, for every start: the
// agent specs of the session layer (see AgentSpecs).
// The directory names of the repositories of a project come from machines/repos.ts, which the client names its directories by.

// How long preparing a workspace (a clone and a fetch) may take, and so removing one.
export const workspaceTimeoutMs = 600000;

// The permission mode of a Claude configuration; one that a migrated binding had without a mode uses default.
export const permissionMode = <T>(c: { permissionMode?: T }) => c.permissionMode || 'default';

// Initial starts and restarts use the same defaults for the settings that can change within one conversation.
export function launchSettings(config: AgentConfig) {
  return {
    ...(config.model && { model: config.model }),
    ...(config.kind === 'claude' && { permissionMode: permissionMode(config) }),
    ...(config.allowedCommands && { allowedCommands: config.allowedCommands }),
  };
}

// A knowledge base as the instructions of an agent show it: its name, its description and how many active entries it has; for one that loads
// by default, preload holds all its active entries in the order they were created, how many characters their titles and bodies count
// together, and the most that they may (see knowledgePreloadLimit in knowledge.ts, which this layer does not import).
export type LaunchKnowledgeBase = {
  name: string;
  description: string;
  activeCount: number;
  preload?: { entries: { id: string; title: string; body: string }[]; chars: number; limit: number };
};

// Antigravity reads only the first 24,000 bytes of a rule file and cuts the rest, and the client writes all the standing prompt into one
// (see docs/topics.md).
export const antigravityRuleBytes = 24000;

// Builds the standing prompt in StartSpec for a project: when a project has two or more repositories, the agent starts in the
// parent directory above their checkouts or worktrees rather than inside a repository, so Bridge prepends one generated line naming those
// directories and how they are arranged; when the project (or all projects) has knowledge bases, Bridge also prepends a short section
// listing those knowledge bases and telling the agent to search them before acting, before the owner's own prompt. After the owner's
// prompt, each knowledge base that loads by default and has active entries gets a section of its own with all of them (see
// preloadSection): they come last, since they change from day to day while the rest stays as it is.
export function projectLaunchPrompt(
  project: Project | undefined,
  branch?: string,
  knowledgeBases: LaunchKnowledgeBase[] = [],
) {
  let layout: string | undefined;
  if (project && project.repos.length >= 2) {
    const dirs = repoDirNames(project.repos)
      .map((name) => `${name}/`)
      .join('、');
    if (project.workMode === 'shared') {
      layout = `当前目录下有这些仓库：${dirs}，这个目录由项目的所有运行共用。`;
    } else if (branch) {
      layout = `当前目录下有这些仓库：${dirs}，都在分支 ${branch} 上。`;
    }
  }
  let knowledgeSection: string | undefined;
  if (knowledgeBases.length) {
    const lines = knowledgeBases.map((kb) => {
      const counted = `${kb.activeCount} 条有效条目${kb.preload ? '，默认加载' : ''}`;
      return kb.description ? `- ${kb.name}（${counted}）：${kb.description}` : `- ${kb.name}（${counted}）`;
    });
    knowledgeSection = [
      '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：',
      ...lines,
    ].join('\n');
  }
  const owner = project?.prompt?.trim() || undefined;
  const parts = [layout, knowledgeSection, owner].filter((part): part is string => Boolean(part));
  const preloaded = knowledgeBases.map(preloadSection).filter((part): part is string => Boolean(part));
  const sections = [...(parts.length ? [parts.join('\n')] : []), ...preloaded];
  return sections.length ? sections.join('\n\n') : undefined;
}

// The section of the standing prompt for knowledge base kb when it loads by default: what it is and how to change it, then each active
// entry under its title and id. A base without active entries has none.
function preloadSection(kb: LaunchKnowledgeBase) {
  const { preload } = kb;
  if (!preload?.entries.length) return undefined;
  const head =
    `知识库「${kb.name}」是默认加载的，下面是它全部的有效条目（${preload.entries.length} 条，已用 ${preload.chars}/${preload.limit} 字），` +
    '由 Bridge 在启动时写在这里，不用再搜。要改用 norn knowledge update <条目 ID>，不再成立的用 norn knowledge supersede；' +
    '改动从之后启动的会话起出现在这里。';
  const entries = preload.entries.map((e) => `### ${e.title}（${e.id}）\n${e.body}`);
  return [head, ...entries].join('\n\n');
}

// What preparing the directory of an agent needs: the machine operation that prepares a workspace, the placement of Bridge's skills, and the
// knowledge bases of a project. Some tests of topics start agents without the last two.
export type DirectoryDeps = Pick<Operations, 'prepareWorkspace'> & {
  placeSkills?: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject?: (project: Project | undefined) => LaunchKnowledgeBase[];
};

// The directory of an agent of kind kind: the workspace named workspace of project (an empty one of its own without a project), on branch
// when the project's worktrees have one; or existing, the directory that a topic of before the projects already has.
export type AgentDirectory = { kind: Kind; project: Project | undefined } & (
  { workspace: string; branch?: string } | { existing: string }
);

// Where the preparation of a directory tells what it met: the warnings of the workspace, and the skills that it kept or could not place.
// The starts of topics and of sessions log them under their own names.
export type DirectoryLog = {
  workspace: (line: string) => void;
  skills: (line: string, level: 'info' | 'error') => void;
};

const brief = (e: Error) => publicText(e.message).split('\n')[0].slice(0, 200);

// Prepares the directory of an agent on machine m: the workspace of directory (or the existing directory as it is), with the skills that the
// kind of agent gets and the project's own placed in it, and the standing prompt of the project: its layout, its knowledge bases and its own
// prompt (see projectLaunchPrompt). Resolves to the directory and the standing prompt, which is undefined when there is nothing to say. A
// workspace that cannot be prepared rejects; skills that cannot be placed are logged, and the agent starts without them. onWorkspace hears
// of a workspace as soon as it is prepared, before the skills are placed, so that a start that stops while they are placed still knows the
// workspace that it made.
export async function prepareAgentDirectory(
  deps: DirectoryDeps,
  m: Machine,
  directory: AgentDirectory,
  log: DirectoryLog,
  onWorkspace?: (dir: string) => void,
): Promise<{ dir: string; instructions: string | undefined }> {
  const { kind, project } = directory;
  let dir: string;
  let branch: string | undefined;
  if ('existing' in directory) {
    dir = directory.existing;
  } else {
    branch = directory.branch;
    const prepared = await deps.prepareWorkspace(
      m,
      { project: workspaceOf(project, m.id), topicId: directory.workspace, ...(branch && { branch }) },
      { timeoutMs: workspaceTimeoutMs },
    );
    dir = prepared.dir;
    for (const warning of prepared.warnings ?? []) log.workspace(warning);
    onWorkspace?.(dir);
  }
  if (deps.placeSkills) {
    try {
      for (const kept of await deps.placeSkills(m, dir, kind, project?.skills ?? [])) {
        log.skills(`${kept} 已存在同名 skill，不是 Bridge 写入的，未改动`, 'info');
      }
    } catch (e) {
      log.skills(`未能在 ${dir} 放置 skill，${brief(e)}`, 'error');
    }
  }
  const knowledgeBases = deps.knowledgeForProject?.(project) ?? [];
  return { dir, instructions: projectLaunchPrompt(project, branch, knowledgeBases) };
}

type Deps = Pick<Operations, 'prepareWorkspace' | 'removeWorkspace'> & {
  placeSkills: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject: (project: Project | undefined) => LaunchKnowledgeBase[];
  // The machine with id id, or nothing once it is gone.
  machine: (id: string) => Machine | undefined;
  // Whether the client of machine m is connected.
  online: (m: Machine) => boolean;
  // The project with id id, or nothing once it is gone.
  project: (id: string) => Project | undefined;
  // The record of the workspaces that this layer prepares, with their branches (see Workspaces).
  workspaces: Pick<Workspaces, 'record' | 'entry' | 'removed' | 'forget'>;
  log?: (line: string, level?: 'info' | 'error') => void;
};

// The workspace of a run: the one named workspace of the project with id project (an empty one of its own without a project), on branch when
// the project's worktrees have one. Whoever asked for it releases it once it is done with it (see releaseWorkspace). The id is unique among
// the workspaces of all plugins, which name it after their own records (a topic's id, a run's id).
export type RunWorkspace = { project?: string; workspace: string; branch?: string };

// Where an agent works and what people see of it: the workspace of the run, and the title and the group that the runtime shows the agent
// under.
export type Placement = RunWorkspace & { title: string; group: string };

// Where an agent starts that needs nothing prepared: cwd, a directory that exists, of the project with id project when there is one, on
// branch when the project's worktrees have one, and the title and the group that the runtime shows the agent under.
export type StartPlace = { cwd: string; title: string; group: string; project?: string; branch?: string };

const projectGone = (id: string) => Object.assign(Error(`项目 ${id} 已被删除`), { code: 'project_not_found' });
// What a release that has to ask machine m to remove a workspace rejects with while m is disabled or its client is not connected.
const unreachable = (m: Machine) =>
  Object.assign(Error(m.enabled ? `机器 ${m.name} 离线：它的 Bridge 客户端没有连上` : `机器 ${m.name} 已停用`), {
    code: 'machine_offline',
  });

// The start of an agent of an agent configuration, as the session layer takes it (see SessionSpec): the machine of the configuration, and
// the start, with the configuration's kind, model, permission mode and allowed commands, in a workspace prepared for it, with the skills
// placed there and the standing prompt.
export class AgentSpecs {
  #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  // Prepares the workspace of placement on the machine of config, places the skills there and resolves to the spec of an agent of config
  // in it (see specIn). The workspace is recorded, with its branch, before the machine makes it (see Workspaces). A project that is gone
  // rejects with project_not_found before anything is prepared, and a workspace that cannot be prepared rejects; skills that cannot be
  // placed are logged, and the agent starts without them. A project that is deleted once its workspace is prepared still gives the spec,
  // with the project as it was looked up: whoever asked then knows the workspace that it has to remove, which a rejection here would leave on
  // the machine with nobody to remove it.
  async agentSpec(config: AgentConfig, placement: Placement): Promise<{ machine: string; start: StartSpec }> {
    const project = this.#projectOf(placement.project);
    const m = this.#deps.machine(config.machineId);
    if (!m) throw Error('机器连接不存在');
    this.#deps.workspaces.record({
      workspace: placement.workspace,
      machineId: m.id,
      ...(placement.project !== undefined && { project: placement.project }),
      ...(placement.branch && { branch: placement.branch }),
      prepared: true,
    });
    const log = (line: string, level?: 'info' | 'error') => this.#deps.log?.(`${placement.title}：${line}`, level);
    const { dir } = await prepareAgentDirectory(
      this.#deps,
      m,
      { kind: config.kind, project, workspace: placement.workspace, branch: placement.branch },
      { workspace: (line) => log(line), skills: log },
    );
    const { title, group, branch } = placement;
    return this.#specIn(config, { cwd: dir, title, group, branch }, project);
  }

  // The spec of an agent of config that starts in place, a directory that exists, as the session layer takes it, without preparing or
  // placing anything (see specIn). A project that is gone throws project_not_found. An agent that starts again in a workspace that is still
  // there needs nothing else.
  startSpecOf(config: AgentConfig, place: StartPlace): { machine: string; start: StartSpec } {
    return this.#specIn(config, place, this.#projectOf(place.project));
  }

  // The project with id id, none without an id; a project that is gone throws project_not_found.
  #projectOf(id: string | undefined) {
    if (id === undefined) return undefined;
    const project = this.#deps.project(id);
    if (!project) throw projectGone(id);
    return project;
  }

  // The spec of an agent of config that starts in place, of project: the machine of the configuration, and the start with the
  // configuration's kind, model, permission mode and allowed commands, and the standing prompt of the project: its layout, its knowledge
  // bases and its own prompt (see projectLaunchPrompt).
  #specIn(config: AgentConfig, place: StartPlace, project: Project | undefined): { machine: string; start: StartSpec } {
    const instructions = projectLaunchPrompt(project, place.branch, this.#deps.knowledgeForProject(project));
    // An Antigravity agent would not read the end of longer instructions; it still starts, since one that misses some of them does more
    // than one that does not start, and the log tells the owner to shorten them.
    const bytes = instructions ? Buffer.byteLength(instructions) : 0;
    if (config.kind === 'agy' && bytes > antigravityRuleBytes) {
      this.#deps.log?.(
        `${place.title}：给 Agent 的说明有 ${bytes} 字节，Antigravity 只读每个规则文件的前 ${antigravityRuleBytes} 字节，后面的会被截掉`,
        'error',
      );
    }
    const start: StartSpec = {
      kind: config.kind,
      cwd: place.cwd,
      title: place.title,
      group: place.group,
      ...launchSettings(config),
      ...(instructions && { instructions }),
    };
    return { machine: config.machineId, start };
  }

  // Removes workspace from its machine and keeps its branch name, for a plugin that prepares the same workspace on the same branch again
  // later, as a topic that opens again does. The record holds then that nothing of it is left on the machine, unless the machine kept the
  // branch, which has commits of its own (see removeFromMachine). Rejects when the machine cannot be reached, and with the code
  // uncommitted_changes when the machine keeps the workspace for its changes (see removeWorkspace in link.ts).
  async removeWorkspace(workspace: string) {
    const entry = this.#deps.workspaces.entry(workspace);
    if (!entry?.prepared) return;
    const place = this.#placeOf(entry);
    if (!place || !(await this.#removeFromMachine(entry, place))) this.#deps.workspaces.removed(workspace);
  }

  // The plugin that asked for workspace is done with it, and its branch name is free again once nothing of it is left on the machine. A
  // workspace that routing named but this layer never prepared has nothing on the machine, and its name is free at once, whatever its
  // machine is doing. One that was prepared, also one whose preparation never answered, is removed from its machine first, which succeeds
  // for a workspace that is gone, and its name stays taken when the machine kept the branch, which has commits of its own, or the
  // workspace, for its changes: a new workspace on that name would take them over, or git would refuse it. Only that removal needs the
  // machine: while the machine is disabled or its client is not connected, this rejects with the code machine_offline, and the plugin tries
  // again later. It also rejects when the machine cannot be reached otherwise, and with the code uncommitted_changes when the machine keeps
  // the workspace (see removeWorkspace in link.ts); the name stays taken in all those cases. A machine or a project that is gone has nothing
  // left to remove (see placeOf), and the name is free.
  async releaseWorkspace(workspace: string) {
    const entry = this.#deps.workspaces.entry(workspace);
    if (!entry) return;
    const place = entry.prepared ? this.#placeOf(entry) : undefined;
    if (place) {
      if (!place.m.enabled || !this.#deps.online(place.m)) throw unreachable(place.m);
      if (await this.#removeFromMachine(entry, place)) return;
    }
    this.#deps.workspaces.forget(workspace);
  }

  // The machine and the project in which the workspace of entry is, when there is a workspace of its own to remove there. A machine or a
  // project that is gone has nothing left that can be named, and a project whose runs share its directory, or that adopted a directory,
  // has no workspace of the run: for those there is none.
  #placeOf({ machineId, project: projectId }: WorkspaceEntry) {
    const m = this.#deps.machine(machineId);
    const project = projectId === undefined ? undefined : this.#deps.project(projectId);
    if (!m || (projectId !== undefined && !project)) return undefined;
    if (project?.workMode === 'shared' || project?.adopted) return undefined;
    return { m, project };
  }

  // Removes the workspace of entry from machine m, in project, and resolves to whether the machine kept its branch. A client that is not
  // connected when the call goes out, also one that dropped since the machine was found online, rejects with machine_offline, as a machine
  // found offline does: the plugin waits for it the same way.
  async #removeFromMachine(
    { workspace, branch }: WorkspaceEntry,
    { m, project }: { m: Machine; project: Project | undefined },
  ) {
    try {
      const { branchKept } = await this.#deps.removeWorkspace(
        m,
        { project: workspaceOf(project, m.id), topicId: workspace, ...(branch && { branch }) },
        { timeoutMs: workspaceTimeoutMs },
      );
      return branchKept;
    } catch (e) {
      if (e.code === 'client_offline') throw Object.assign(Error(e.message), { code: 'machine_offline' });
      throw e;
    }
  }
}
