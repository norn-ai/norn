import { fallbackConfig, chosenConfigText } from '../topics/agent-configs.ts';
import { nameTask } from '../topics/routing.ts';
import { hasBranch, freeBranch } from '../topics/workspaces.ts';
import { randomBranch } from '../topics/worktree-branch.mjs';
import type { Store } from '../store/core.ts';
import type { AskModel } from '../topics/model.ts';
import type { AgentConfig, Binding, Project, Topic } from '../store/state.ts';
import type { Named, Question } from '../topics/routing.ts';
import type { ConfigChoice } from '../topics/agent-configs.ts';

// The capability layer's routing of a task: the project, the branch and the agent configuration that a task runs in, which topics and the
// runs of automation tasks decide the same way. It reads projects, machines and agent configurations and reserves branch names. The
// helpers it uses for agent configurations, the naming call of the model and the branches of workspaces still live under topics/ and move
// into this layer with the agent configurations.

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
// Branches are deduplicated against all topics and the runs of schedules whose workspaces are there (see freeBranch).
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
