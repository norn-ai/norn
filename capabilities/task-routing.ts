import { namingPrompt, branchRules, branchFromText, randomBranch } from './worktree-branch.mjs';
import { kinds, fallbackConfig, chosenConfigText } from './agent-configs.ts';
import { permissionMode } from './agent-spec.ts';
import { hasBranch } from './workspaces.ts';
import type { Store } from './storage.ts';
import type { AskModel } from './model.ts';
import type { ConfigChoice } from './agent-configs.ts';
import type { AgentConfig, Project } from './contracts.ts';

import type { Machine } from '../machines/contracts.ts';
import type { Workspaces } from './workspaces.ts';

// The capability layer's routing of a task: the project, the branch and the agent configuration that a task runs in, which topics, the
// runs of automation tasks and the background asks decide the same way. It reads projects, machines and agent configurations, asks the
// cheap model what is still open (see nameTask) and reserves branch names.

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
// The task runs in workspace, the id of its workspace, whose branch routing reserves in the record of workspaces as it picks it, so that no
// other workspace gets that name (see Workspaces.reserve); a branch that the caller gives is recorded as it is. onRouted hears of the result
// in the same step, before anyone else is routed.
export async function routeTask({
  store,
  askModel,
  label,
  fixedConfigId,
  task,
  projectId,
  branch,
  candidates,
  chosenConfigId,
  workspace,
  workspaces,
  randomPrefix = 'topic',
  onRouted,
}: {
  store: Pick<Store, 'log'> & {
    data: { projects: readonly Project[]; machines: readonly Machine[]; defaultAgentConfigId?: string };
  };
  askModel: AskModel;
  label: string;
  fixedConfigId?: string;
  task: string;
  projectId?: string;
  branch?: string;
  candidates: AgentConfig[];
  chosenConfigId?: string;
  workspace: string;
  workspaces: Pick<Workspaces, 'record' | 'reserve'>;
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
  const { config, choice } = chooseConfig(candidates, named, defaultAgentConfigId, {
    fixedId: fixedConfigId,
    chosenId: chosenConfigId,
  });
  // The branch that the caller gives is recorded as it is; any other is a free one named after what the model named, reserved as it is
  // picked.
  const branchOf = (p: Project) => {
    const entry = { workspace, machineId: config.machineId, project: p.id };
    if (branch === undefined) return workspaces.reserve(entry, named.branch ?? randomBranch(randomPrefix));
    workspaces.record({ ...entry, branch });
    return branch;
  };
  const chosenBranch = hasBranch(project) ? branchOf(project!) : undefined;
  if ((question.projects || question.branch) && named.reason) {
    store.log(
      'Agent 会话',
      `${label}：${direct && !project ? '没有选出项目' : '起名失败'}（${named.reason}），${chosenBranch && !named.branch ? '改用随机分支名' : '没有用上模型的结果'}`,
    );
  }
  if (question.configs && !named.config) {
    store.log(
      'Agent 会话',
      `${label}：模型没有选出 Agent 配置（${named.configReason ?? named.reason}），${chosenConfigText(config, choice)}`,
    );
  }
  const result = { project, branch: chosenBranch, config, choice };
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

// What the cheap model decides when a task starts (see routeTask): the project, in a direct chat; the branch of its worktrees; and the agent
// configuration that runs it, when more than one can. One call answers whatever is open. When the branch is all that is open, the call uses
// the prompt that the worktree-task plugin uses (see worktree-branch.mjs).
const oneLine = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);

// The agent configurations that the model picks one of: the candidates, in the order of the console's list, the machines that name where
// each runs, and the default, which the list marks when it is one of them.
export type ConfigOptions = {
  candidates: AgentConfig[];
  machines: readonly Pick<Machine, 'id' | 'name'>[];
  defaultId?: string;
};
// What a routing call asks: the projects to pick one of (null when the project is fixed), whether to name a branch, and the configurations
// to pick one of (null when there is nothing to pick). fixedProject is the project of the task when it is fixed, such as that of a group,
// which the model reads when it picks a configuration, since the description of one may say which projects it is for.
export type Question = {
  projects: readonly Project[] | null;
  fixedProject?: Project;
  branch: boolean;
  configs: ConfigOptions | null;
};

// How the prompt names the number of lines of the answer.
const lineCount = ['one line', 'two lines', 'three lines'];

// Words joined as a list in a sentence: "a", "a and b", "a, b and c".
function listed(words: string[]) {
  if (words.length === 1) return words[0];
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

// One line of the list of projects: its exact name and, when it has one, its description.
function projectLine(project: Pick<Project, 'name' | 'description'>) {
  const description = project.description ? ': ' + oneLine(project.description, 200) : '';
  return `- ${oneLine(project.name, 100)}${description}`;
}

// What a configuration that may only run some commands says of them: an agent that runs nothing else is no choice for other work.
function commandsTrait(commands: string[]) {
  return commands.length === 1 ? `only runs the command ${commands[0]}` : `only runs the commands ${listed(commands)}`;
}

// One line of the list of configurations: its exact name, then what the model may weigh, then what it is for in the owner's words.
function configLine(config: AgentConfig, options: ConfigOptions) {
  const machine = options.machines.find((m) => m.id === config.machineId)?.name ?? '?';
  const traits = [
    `machine ${machine}`,
    kinds[config.kind],
    ...(config.model ? [`model ${config.model}`] : []),
    ...(config.kind === 'claude' ? [`permission mode ${permissionMode(config)}`] : []),
    ...(config.allowedCommands?.length ? [commandsTrait(config.allowedCommands)] : []),
  ];
  const description = config.description ? '. ' + oneLine(config.description, 500) : '';
  const marked = config.id === options.defaultId ? ' [default]' : '';
  return `- ${oneLine(config.name, 100)}: ${traits.join(', ')}${description}${marked}`;
}

// How the model picks a configuration. A wish that the task states about the agent, model or machine comes first, since the owner writes it
// to get that agent; then the descriptions; then the default, which is the owner's choice for tasks that nothing sets apart, when it is
// listed.
function configRules(options: ConfigOptions) {
  const listsDefault = options.candidates.some((c) => c.id === options.defaultId);
  const lastResort = listsDefault ? ', and the one marked [default] when none fits better than the others.' : '.';
  return [
    'Pick AGENT only from the agent configurations listed below, and write its name exactly as listed:',
    '- If the requirement says which agent, model or machine to run it with (for example "用 Codex", "use Claude" or "在 <machine> 上"), pick the configuration that matches what it says.',
    `- Otherwise pick the configuration whose description fits the requirement best${lastResort}`,
  ].join('\n');
}

// The prompt of a routing call that asks more than the branch alone: the model must answer with exactly the lines of what is open.
function routingPrompt(task: string, { projects, fixedProject, branch, configs }: Question) {
  const lines: { key: string; format: string; duty: string }[] = [];
  if (projects)
    lines.push({
      key: 'PROJECT=',
      format: 'PROJECT=<exact project name from the list, or NONE>',
      duty: 'pick the project the requirement belongs to',
    });
  if (branch) lines.push({ key: 'BRANCH=', format: 'BRANCH=type/short-kebab-name', duty: 'name a git branch for it' });
  if (configs)
    lines.push({
      key: 'AGENT=',
      format: 'AGENT=<exact agent configuration name from the list>',
      duty: 'pick the agent configuration that should run it',
    });
  const onlyLines = `NO explanation, NO markdown, ONLY the ${listed(lines.map((l) => l.key))} line${lines.length > 1 ? 's' : ''}`;
  const sections = [
    `You are a task routing tool. Given a requirement, ${listed(lines.map((l) => l.duty))}.`,
    `Output EXACTLY ${lineCount[lines.length - 1]} in this format, nothing else:\n${lines.map((l) => l.format).join('\n')}`,
  ];
  if (projects) sections.push('Use NONE when no project clearly fits the requirement.');
  sections.push(branch ? `${branchRules}\n- ${onlyLines}` : onlyLines);
  if (configs) sections.push(configRules(configs));
  if (projects) sections.push(`Projects:\n${projects.map(projectLine).join('\n')}`);
  if (configs && fixedProject) sections.push(`The requirement belongs to this project:\n${projectLine(fixedProject)}`);
  if (configs)
    sections.push(`Agent configurations:\n${configs.candidates.map((c) => configLine(c, configs)).join('\n')}`);
  sections.push(`Requirement:\n${task}`);
  return sections.join('\n\n');
}

// What the model made of the task: the project it picked (none when it said NONE, named an unknown project or failed), the branch it
// named, or else why there is none (reason, which also says why a call failed; the caller falls back to a random name), and the
// configuration it picked, or else why it picked none (configReason; the caller falls back to the default).
export type Named = {
  project?: Project;
  branch?: string;
  config?: AgentConfig;
  reason?: string;
  configReason?: string;
};

// The configuration that the AGENT= line of answer names exactly, among the candidates.
function pickedConfig(answer: string, configs: ConfigOptions): Pick<Named, 'config' | 'configReason'> {
  const picked = /^AGENT=(.*)$/m.exec(answer)?.[1].trim();
  const config = configs.candidates.find((c) => oneLine(c.name, 100) === picked);
  if (config) return { config };
  return { configReason: `输出里没有可用的 AGENT= 行：${answer.trim().slice(0, 300)}` };
}

// Asks the model what question leaves open about task, the text of the task without its attachments, which the plugin that got it takes
// out. Never rejects: a task without text, or a call that fails, answers nothing and says why.
export async function nameTask(askModel: AskModel, task: string, question: Question): Promise<Named> {
  const text = task.trim();
  if (!text) return { reason: '任务描述里没有文字' };
  const branchAlone = !question.projects && !question.configs;
  let answer;
  try {
    answer = await askModel(branchAlone ? namingPrompt(text) : routingPrompt(text, question));
  } catch (e) {
    return { reason: e.message };
  }
  const named: Named = question.branch ? branchFromText(answer) : {};
  if (question.projects) {
    const picked = /^PROJECT=(.*)$/m.exec(answer)?.[1].trim();
    const project = question.projects.find((p) => p.name === picked);
    if (project) named.project = project;
  }
  if (question.configs) Object.assign(named, pickedConfig(answer, question.configs));
  return named;
}
