import { brief } from './notices.ts';
import { permissionMode, fallbackConfig, chosenConfigText } from './agent-configs.ts';
import { repoDirNames } from './projects.ts';
import { nameTask } from './routing.ts';
import { workspaceOf, hasBranch, freeBranch } from './workspaces.ts';
import { randomBranch } from './worktree-branch.mjs';
import type { Store, Operations } from '../store/core.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AskModel } from './model.ts';
import type { AgentConfig, Binding, Kind, Machine, Project, Topic } from '../store/state.ts';
import type { Named, Question } from './routing.ts';
import type { ConfigChoice } from './agent-configs.ts';

// Shared routing and agent startup pipeline used by both Topics and Schedules.

// The group under which the runtime keeps the agents of a binding, such as the workspace of herdr.
export const groupLabel = (b: Pick<Binding, 'name'>) => '飞书 · ' + b.name;

// How long preparing a workspace (a clone and a fetch) and a launch may take.
export const workspaceTimeoutMs = 600000;
export const launchTimeoutMs = 60000;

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
      '当前可用的知识库（做事前先用 bridge-knowledge search 查阅，具体用法见 bridge-knowledge --help）：',
      ...lines,
    ].join('\n');
  }
  const owner = project?.prompt?.trim() || undefined;
  const parts = [layout, knowledgeSection, owner].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join('\n') : undefined;
}

// What routing decided for a start: the project (none in a direct chat whose task fits none), the branch of its worktrees, the agent
// configuration that runs it and how that was chosen.
export type Routed = {
  project: Project | undefined;
  branch: string | undefined;
  config: AgentConfig;
  choice: ConfigChoice;
};

// Decides the project, the branch and the agent configuration for a task on binding, in at most one call of the model, which gets only what
// is still open: a direct chat's project, among all projects (with the branch, since the project it picks may need one); the branch of a
// group's fixed project when its worktrees have one; and the configuration when more than one of candidates (see startableConfigs) can run
// the task, with the fixed project named, whose description that of a configuration may refer to. With nothing open the model is not
// asked, which is also the case when the binding fixes a configuration: the candidates are then that one alone. A configuration that the
// model does not pick is the fallback (see fallbackConfig). chosenConfigId names the configuration that the agent that opened the topic
// chose, which is then the only candidate; it only tells how the configuration was chosen.
// Branches are deduplicated against all topics and active schedule runs.
export async function routeTask({
  store,
  askModel,
  binding,
  task,
  projectId,
  branch,
  candidates,
  chosenConfigId,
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
  candidates: AgentConfig[];
  chosenConfigId?: string;
  currentTopic?: Topic | null;
  randomPrefix?: string;
  onRouted?: (routed: Routed) => void;
}): Promise<Routed> {
  const { projects, machines, defaultAgentConfigId } = store.data;
  let project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  if (projectId && !project) throw Error('项目不存在');
  const direct = !projectId;
  const question: Question = {
    projects: direct && projects.length > 0 ? projects : null,
    fixedProject: project,
    branch: direct ? projects.length > 0 : hasBranch(project) && !branch,
    configs: candidates.length > 1 ? { candidates, machines, defaultId: defaultAgentConfigId } : null,
  };
  const asking = Boolean(question.projects || question.branch || question.configs);
  let named: Named = {};
  if (asking) {
    named = await nameTask(askModel, task, question);
    if (direct) project = named.project;
  }
  const chosenBranch = hasBranch(project)
    ? (branch ??
      freeBranch(named.branch ?? randomBranch(randomPrefix), currentTopic, store.data.topics, store.data.schedules))
    : undefined;
  if ((question.projects || question.branch) && named.reason) {
    store.log(
      'Agent 会话',
      `${binding.name}：${direct && !project ? '没有选出项目' : '起名失败'}（${named.reason}），${chosenBranch && !named.branch ? '改用随机分支名' : '没有用上模型的结果'}`,
    );
  }
  const { config, choice } = chooseConfig(candidates, named, defaultAgentConfigId, {
    fixedId: binding.agentConfigId,
    chosenId: chosenConfigId,
  });
  if (question.configs && !named.config) {
    store.log(
      'Agent 会话',
      `${binding.name}：模型没有选出 Agent 配置（${named.configReason ?? named.reason}），${chosenConfigText(config, choice)}`,
    );
  }
  const result = { project, branch: chosenBranch, config, choice };
  // Record synchronously in the same microtask as freeBranch so concurrent callers never pick the same branch.
  onRouted?.(result);
  return result;
}

// The configuration of a start among candidates: the only one there is (which the binding fixed, when it fixes one, or the agent that opened
// the topic chose), else the one that the model named, else the fallback.
function chooseConfig(
  candidates: AgentConfig[],
  named: Named,
  defaultId: string | undefined,
  { fixedId, chosenId }: { fixedId?: string; chosenId?: string },
) {
  if (candidates.length === 1) {
    const [config] = candidates;
    return { config, choice: onlyChoice(config, fixedId, chosenId) };
  }
  if (named.config) return { config: named.config, choice: 'model' as const };
  return fallbackConfig(candidates, defaultId);
}

// How the only candidate of a start came to be the only one: the binding fixes it, the agent that opened the topic chose it, or it is the only
// one that can run.
function onlyChoice(config: AgentConfig, fixedId: string | undefined, chosenId: string | undefined): ConfigChoice {
  if (config.id === fixedId) return 'fixed';
  if (config.id === chosenId) return 'chosen';
  return 'only';
}

export type StartDeps = Pick<Operations, 'prepareWorkspace' | 'prepareLaunch'> & {
  runtime: MachineRuntime;
  placeSkills?: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject?: (project: Project | undefined) => LaunchKnowledgeBase[];
};

// Whether a start in directory dir may ask the client to resume session: only when the session ran there. The client cannot see where an
// Antigravity conversation ran, and agy resumes a conversation in the directory where it first ran, while Bridge puts the project's
// instructions and the attachments in dir; so for every kind the directory recorded with the session (see Topics.keepSession) must be
// this one. A session recorded without a directory is left to the client, which checks the directory of a Claude or Codex session itself;
// such a session of Antigravity never gets here (see Lifecycle.resumable). The paths are compared as the client gave them, so a directory
// that the client gives in another form counts as another one and leads to a new session, never to one that resumes elsewhere.
const ranIn = (session: { dir?: string }, dir: string) => session.dir === undefined || session.dir === dir;

// Prepares the workspace (unless existingCwd is given for a legacy non-routed topic), places project skills, prepares the launch command,
// starts the agent through the runtime (retrying once without resume if resuming fails), and claims the agent. resume is the recorded
// session that the start resumes when it ran in this start's directory (see ranIn); otherwise the start logs why and starts a new one.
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
    group,
    onWorkspace,
    onAgent,
  }: {
    machine: Machine;
    binding: Pick<Binding, 'name'>;
    config: AgentConfig;
    project: Project | undefined;
    workspaceId: string;
    branch?: string;
    existingCwd?: string;
    agentName: string;
    title: string;
    resume?: { id: string; dir?: string };
    // The group that the runtime keeps the agent under, the binding's by default; a run that belongs to no chat names its own.
    group?: string;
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
    for (const warning of ws.warnings ?? []) {
      store.log('Agent 会话', `${binding.name}：${warning}`);
    }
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

  const knowledgeBases = deps.knowledgeForProject?.(project) ?? [];
  const prompt = projectLaunchPrompt(project, branch, knowledgeBases);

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
        ...(prompt && { prompt }),
      },
      { timeoutMs: launchTimeoutMs },
    );
    const start = {
      kind: config.kind,
      name: agentName,
      cwd: dir,
      group: group ?? groupLabel(binding),
      title,
      command: args,
    };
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

  let toResume: string | undefined;
  if (resume && ranIn(resume, dir)) {
    toResume = resume.id;
  } else if (resume) {
    store.log(
      'Agent 会话',
      `${agentName}：Agent 会话 ${resume.id} 是在 ${resume.dir} 运行的，这次的工作目录是 ${dir}，改为启动新的会话`,
    );
  }
  const { agent, resumed } = await launch(toResume);
  await deps.runtime.claim(machine, agent);
  return { dir, agent, resumed };
}
