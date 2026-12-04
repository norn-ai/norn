import { publicText } from './core.ts';
import { permissionMode } from './agent-configs.ts';
import { nameTask } from './routing.ts';
import { workspaceOf, hasBranch, freeBranch } from './workspaces.ts';
import { randomBranch } from './worktree-branch.mjs';
import type { Store, Operations } from './core.ts';
import type { MachineRuntime } from './machine-runtime.ts';
import type { AskModel } from './model.ts';
import type { AgentConfig, Binding, Kind, Machine, Project, Topic } from './state.ts';
import type { Named } from './routing.ts';

// Shared routing and agent startup pipeline used by both Topics and Schedules.

// The group under which the runtime keeps the agents of a binding, such as the workspace of herdr.
export const groupLabel = (b: Binding) => '飞书 · ' + b.name;

// How long preparing a workspace (a clone and a fetch) and a launch may take.
export const workspaceTimeoutMs = 600000;
export const launchTimeoutMs = 60000;

const brief = (e: Error) => publicText(e.message).split('\n')[0].slice(0, 200);

// Decides the project and branch for a task on binding: a group uses its fixed project and names a branch when its worktrees have one;
// a direct chat asks the model to pick a project and name a branch in one call. Branches are deduplicated against all topics and active
// schedule runs.
export async function routeTask({
  store,
  askModel,
  binding,
  task,
  projectId,
  branch,
  currentTopic = null,
  randomPrefix = 'topic',
  onRouted,
}: {
  store: Store;
  askModel: AskModel;
  binding: Binding;
  task: string;
  projectId?: string;
  branch?: string;
  currentTopic?: Topic | null;
  randomPrefix?: string;
  onRouted?: (routed: { project: Project | undefined; branch: string | undefined }) => void;
}): Promise<{ project: Project | undefined; branch: string | undefined }> {
  const projects = store.data.projects;
  let project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  if (projectId && !project) throw Error('项目不存在');
  const direct = !projectId;
  const asking = direct ? projects.length > 0 : hasBranch(project) && !branch;
  let named: Named = {};
  if (asking) {
    named = await nameTask(askModel, task, direct ? projects : null);
    if (direct) project = named.project;
  }
  const chosenBranch = hasBranch(project)
    ? (branch ??
      freeBranch(named.branch ?? randomBranch(randomPrefix), currentTopic, store.data.topics, store.data.schedules))
    : undefined;
  if (asking && named.reason) {
    store.log(
      'Agent 会话',
      `${binding.name}：${direct && !project ? '没有选出项目' : '起名失败'}（${named.reason}），${chosenBranch && !named.branch ? '改用随机分支名' : '没有用上模型的结果'}`,
    );
  }
  const result = { project, branch: chosenBranch };
  // Record synchronously in the same microtask as freeBranch so concurrent callers never pick the same branch.
  onRouted?.(result);
  return result;
}

export type StartDeps = Pick<Operations, 'prepareWorkspace' | 'prepareLaunch'> & {
  runtime: MachineRuntime;
  placeSkills?: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
};

// Prepares the workspace (unless existingCwd is given for a legacy non-routed topic), places project skills, prepares the launch command,
// starts the agent through the runtime (retrying once without resume if resuming fails), and claims the agent.
export async function startAgentSession(
  store: Store,
  deps: StartDeps,
  {
    machine,
    binding,
    config,
    project,
    workspaceId,
    branch,
    existingCwd,
    agentName,
    title,
    resume,
    onWorkspace,
    onAgent,
  }: {
    machine: Machine;
    binding: Binding;
    config: AgentConfig;
    project: Project | undefined;
    workspaceId: string;
    branch?: string;
    existingCwd?: string;
    agentName: string;
    title: string;
    resume?: string;
    onWorkspace?: (dir: string) => void;
    onAgent?: (ref: string) => void;
  },
): Promise<{ dir: string; agent: string; resumed: boolean }> {
  let dir: string;
  if (existingCwd) {
    dir = existingCwd;
  } else {
    const ws = await deps.prepareWorkspace(
      machine,
      { project: workspaceOf(project, machine.id), topicId: workspaceId, ...(branch && { branch }) },
      { timeoutMs: workspaceTimeoutMs },
    );
    dir = ws.dir;
    onWorkspace?.(dir);
  }

  if (deps.placeSkills) {
    try {
      for (const p of await deps.placeSkills(machine, dir, config.kind, project?.skills ?? [])) {
        store.log('skill', `${binding.name}：${p} 已存在同名 skill，不是 Bridge 写入的，未改动`);
      }
    } catch (e) {
      store.log('skill', `${binding.name}：未能在 ${dir} 放置 skill，${brief(e)}`, 'error');
    }
  }

  const launch = async (sessionToResume?: string): Promise<{ agent: string; resumed: boolean }> => {
    const { args, resumed } = await deps.prepareLaunch(
      machine,
      {
        kind: config.kind,
        ...(config.model && { model: config.model }),
        ...(config.kind === 'claude' && { permissionMode: permissionMode(config) }),
        ...(config.allowedCommands && { allowedCommands: config.allowedCommands }),
        dir,
        ...(sessionToResume && { resume: sessionToResume }),
        ...(project?.prompt && { prompt: project.prompt }),
      },
      { timeoutMs: launchTimeoutMs },
    );
    const start = { kind: config.kind, name: agentName, cwd: dir, group: groupLabel(binding), title, command: args };
    try {
      const agent = await deps.runtime.start(machine, start);
      onAgent?.(agent);
      return { agent, resumed };
    } catch (e) {
      if (!resumed) throw e;
      store.log(
        'Agent 会话',
        `${agentName}：未能恢复 Agent 会话 ${sessionToResume}，改为启动新的会话，${brief(e)}`,
        'error',
      );
      return launch(undefined);
    }
  };

  const { agent, resumed } = await launch(resume);
  await deps.runtime.claim(machine, agent);
  return { dir, agent, resumed };
}
