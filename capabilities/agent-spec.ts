import { repoDirNames } from '../topics/projects.ts';
import { workspaceOf } from '../topics/workspaces.ts';
import type { Operations } from '../store/core.ts';
import type { AgentConfig, Kind, Machine, Project } from '../store/state.ts';
import type { StartSpec } from '../machines/agent-runtime.ts';

// The capability layer's side of starting an agent: what an agent configuration and a project come to when an agent starts. The standing
// prompt and the permission mode are here, once, for every start: the starts of topics and schedules (see startAgentSession) and the
// agent specs of the session layer (see AgentSpecs).
// The directory names and the workspaces of projects come from topics/projects.ts and topics/workspaces.ts, which the client shares (see
// machines/workspace.ts); the projects move into this layer with the agent configurations.

// How long preparing a workspace (a clone and a fetch) may take, and so removing one.
export const workspaceTimeoutMs = 600000;

// The permission mode of a Claude configuration; one that a migrated binding had without a mode uses default.
export const permissionMode = <T>(c: { permissionMode?: T }) => c.permissionMode || 'default';

export type LaunchKnowledgeBase = { name: string; description: string; activeCount: number };

// Builds the standing prompt passed to prepareLaunch for a project: when a project has two or more repositories, the agent starts in the
// parent directory above their checkouts or worktrees rather than inside a repository, so Bridge prepends one generated line naming those
// directories and how they are arranged; when the project (or all projects) has knowledge bases, Bridge also prepends a short section
// listing those knowledge bases and telling the agent to search them before acting, before the owner's own prompt.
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
    const lines = knowledgeBases.map((kb) =>
      kb.description
        ? `- ${kb.name}（${kb.activeCount} 条有效条目）：${kb.description}`
        : `- ${kb.name}（${kb.activeCount} 条有效条目）`,
    );
    knowledgeSection = [
      '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：',
      ...lines,
    ].join('\n');
  }
  const owner = project?.prompt?.trim() || undefined;
  const parts = [layout, knowledgeSection, owner].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join('\n') : undefined;
}

type Deps = Pick<Operations, 'prepareWorkspace' | 'removeWorkspace'> & {
  placeSkills: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject: (project: Project | undefined) => LaunchKnowledgeBase[];
  machine: (id: string) => Machine;
  log?: (line: string, level?: 'info' | 'error') => void;
};

// Where an agent works and what people see of it: a temporary workspace that belongs to no project, named temporary, which whoever asked for
// it removes once the agent is done (see removeTemporary); and the title and the group that the runtime shows the agent under.
export type Placement = { temporary: string; title: string; group: string };

// The start of an agent of an agent configuration, as the session layer takes it (see SessionSpec): the machine of the configuration, and
// the start, with the configuration's kind, model, permission mode and allowed commands, in a workspace prepared for it, with the skills
// placed there and the standing prompt.
export class AgentSpecs {
  #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  // Prepares the temporary workspace of placement on the machine of config, places the skills there and resolves to the spec. A workspace
  // that cannot be prepared rejects; skills that cannot be placed are logged, and the agent starts without them.
  async agentSpec(config: AgentConfig, placement: Placement): Promise<{ machine: string; start: StartSpec }> {
    const m = this.#deps.machine(config.machineId);
    const workspace = await this.#deps.prepareWorkspace(
      m,
      { project: workspaceOf(undefined, m.id), topicId: placement.temporary },
      { timeoutMs: workspaceTimeoutMs },
    );
    for (const warning of workspace.warnings ?? []) this.#deps.log?.(`${placement.title}：${warning}`);
    await this.#placeSkills(m, workspace.dir, config.kind, placement.title);
    const instructions = projectLaunchPrompt(undefined, undefined, this.#deps.knowledgeForProject(undefined));
    const start: StartSpec = {
      kind: config.kind,
      cwd: workspace.dir,
      title: placement.title,
      group: placement.group,
      ...(config.model && { model: config.model }),
      ...(config.kind === 'claude' && { permissionMode: permissionMode(config) }),
      ...(config.allowedCommands && { allowedCommands: config.allowedCommands }),
      ...(instructions && { instructions }),
    };
    return { machine: m.id, start };
  }

  // Removes the temporary workspace named temporary from machine machineId. Rejects when the machine cannot be reached.
  async removeTemporary(machineId: string, temporary: string) {
    const m = this.#deps.machine(machineId);
    await this.#deps.removeWorkspace(
      m,
      { project: workspaceOf(undefined, m.id), topicId: temporary },
      { timeoutMs: workspaceTimeoutMs },
    );
  }

  async #placeSkills(m: Machine, dir: string, kind: Kind, title: string) {
    try {
      for (const kept of await this.#deps.placeSkills(m, dir, kind, [])) {
        this.#deps.log?.(`${title}：${kept} 已存在同名 skill，不是 Bridge 写入的，未改动`);
      }
    } catch (e) {
      this.#deps.log?.(`${title}：未能在 ${dir} 放置 skill，${e.message}`, 'error');
    }
  }
}
