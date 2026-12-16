import { text, uuid, oneOf, isRecord } from '../store/core.ts';
import { descriptionText } from './projects.ts';
import { permissionMode } from './agent-spec.ts';
import type { Store } from '../store/core.ts';
import { agentKinds, permissionModes, isAllowedCommand, allowedCommandLimit } from '../store/state.ts';
import type { Machine, AgentConfig, Kind, PermissionMode, State } from '../store/state.ts';
// Agent configurations (see AgentConfig in state.ts): what a topic's agent runs as, on which machine. The machine selects the model
// environment, so the configuration, not the project, names it.
// Claude permission modes: default sends the confirmations Claude asks for to Feishu as cards, auto lets Claude decide and rarely asks, and
// dontAsk refuses whatever the allowed commands and tools do not cover without asking anyone. Codex and Antigravity (agy) have none.
function claudeMode(v: unknown): PermissionMode {
  if (!oneOf(permissionModes, v)) throw Error('权限模式无效');
  return v;
}
// The kinds of agent that configurations start, named as in the console; other agents go by what the runtime calls them.
export const kinds: { [agent: string]: string } = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
// What the console and the cards call a configuration unless it is named: machine, kind and model, such as machine-a · Claude · Seed.
export const configName = (m: Pick<Machine, 'name'>, kind: Kind, model?: string) =>
  [m.name, kinds[kind], model].filter(Boolean).join(' · ');
// A model is named as the agent takes it on its command line, such as sonnet or gpt-5.1-codex, and never starts with a dash.
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:\/[\]-]{0,99}$/;
function model(v: unknown) {
  if (v == null || v === '') return undefined;
  if (typeof v !== 'string' || !modelName.test(v.trim())) throw Error('模型名称无效');
  return v.trim();
}
// The commands that a configuration may run (see isAllowedCommand): each is a program name, such as helper, or a program name with fixed words,
// such as mkdir -p images. What may run is that command, with or without more arguments.
function commands(v: unknown) {
  if (v == null) return [];
  if (!Array.isArray(v) || v.length > allowedCommandLimit || !v.every(isAllowedCommand))
    throw Error('可执行的命令无效');
  return [...new Set<string>(v)];
}
// Whether the switch that field names is on, such as 成员开的话题可以用 (openToMembers) or 只给接口运行用 (apiOnly). Leaving it out means off.
function switchOf(v: unknown, field: string) {
  if (v == null) return false;
  if (typeof v !== 'boolean') throw Error(`字段无效：${field}`);
  return v;
}
// The configuration that b describes, once checked: a new one, or old changed. A Claude configuration has a permission mode, default
// without one, and may restrict the commands its agent runs (the client enforces it, see prepareLaunch in link.ts); a mode that comes with
// another kind is dropped, except dontAsk, which is refused, and commands are refused too. The name defaults to configName and is unique. The description is checked like a project's,
// since the model reads both when it routes a task; an empty description and a switch that is off are left out.
export function normalizeAgentConfig(
  b: {
    name?: unknown;
    machineId?: unknown;
    kind?: unknown;
    model?: unknown;
    permissionMode?: unknown;
    allowedCommands?: unknown;
    description?: unknown;
    openToMembers?: unknown;
    apiOnly?: unknown;
    [field: string]: unknown;
  },
  data: Pick<State, 'machines' | 'agentConfigs'>,
  old?: AgentConfig,
): AgentConfig {
  const machine = data.machines.find((m) => m.id === b.machineId);
  if (!machine) throw Error('机器连接不存在');
  if (!oneOf(agentKinds, b.kind)) throw Error('Agent 类型无效');
  const named = model(b.model);
  const allowed = commands(b.allowedCommands);
  if (allowed.length && b.kind !== 'claude') throw Error('只有 Claude 可以限制可执行的命令');
  const description = descriptionText(b.description);
  const forMembers = switchOf(b.openToMembers, 'openToMembers');
  const forApiOnly = switchOf(b.apiOnly, 'apiOnly');
  if (b.kind !== 'claude' && b.permissionMode === 'dontAsk') throw Error('只有 Claude 可以用 dontAsk 权限模式');
  const name = b.name == null || b.name === '' ? configName(machine, b.kind, named) : text(b.name, 60);
  if (data.agentConfigs.some((c) => c.id !== old?.id && c.name === name)) throw Error('已有同名的 Agent 配置');
  return {
    id: old?.id || uuid(),
    name,
    machineId: machine.id,
    kind: b.kind,
    ...(named && { model: named }),
    ...(b.kind === 'claude' && { permissionMode: claudeMode(b.permissionMode ?? 'default') }),
    ...(allowed.length && { allowedCommands: allowed }),
    ...(description && { description }),
    ...(forMembers && { openToMembers: true }),
    ...(forApiOnly && { apiOnly: true }),
  };
}
// The bindings that fix configuration config, which every start of their chats runs as.
const bindingsFixing = (data: Pick<State, 'bindings'>, config: AgentConfig) =>
  data.bindings.filter((x) => x.agentConfigId === config.id);
const bindingNames = (bindings: { name: string }[]) => bindings.map((x) => x.name).join('、');
// The apps whose unboundGroups default fixes configuration config, which an automatic binding of theirs would run as.
const appsFixing = (data: Pick<State, 'apps'>, config: AgentConfig) =>
  data.apps.filter((a) => a.unboundGroups?.agentConfigId === config.id);
const appNames = (apps: { name: string }[]) => apps.map((a) => a.name).join('、');
// Refuses to make a configuration that something already runs as one for the interface only: a binding or an app that fixes it, the resident
// agent of a direct chat, or the default. What they fix would stop starting topics, and a topic of a chat must never run as it.
function refuseApiOnlyWhenReferenced(
  data: Pick<State, 'bindings' | 'apps' | 'defaultAgentConfigId'>,
  config: AgentConfig,
) {
  const fixing = bindingsFixing(data, config);
  if (fixing.length) throw Error(`${bindingNames(fixing)} 固定用这个配置，不能改成「只给接口运行用」`);
  const apps = appsFixing(data, config);
  if (apps.length) throw Error(`${appNames(apps)} 的「未绑定的群」设置固定用这个配置，不能改成「只给接口运行用」`);
  const resident = data.bindings.filter((x) => x.resident?.agentConfigId === config.id);
  if (resident.length) throw Error(`${bindingNames(resident)}的常驻 Agent 用这个配置，不能改成「只给接口运行用」`);
  if (data.defaultAgentConfigId === config.id) throw Error('这是默认的 Agent 配置，不能改成「只给接口运行用」');
}
// Creates the configuration that b describes, or changes the one that b.id names (see normalizeAgentConfig), and saves it. Resolves to it.
// A configuration created while there is no default becomes the default, so that there is one whenever there is a configuration, unless it is
// for the interface only, which is never the default.
export function saveAgentConfig(store: Store, b: Parameters<typeof normalizeAgentConfig>[0]) {
  const old = b.id === undefined ? undefined : store.data.agentConfigs.find((c) => c.id === b.id);
  if (b.id !== undefined && !old) throw Error('Agent 配置不存在');
  const config = normalizeAgentConfig(b, store.data, old);
  if (old?.openToMembers && !config.openToMembers) {
    const fixing = bindingsFixing(store.data, old).filter((x) => x.access === 'members');
    if (fixing.length) throw Error(`${bindingNames(fixing)} 固定用这个配置，不能取消对群成员开放`);
    const apps = appsFixing(store.data, old).filter((a) => a.unboundGroups?.access === 'members');
    if (apps.length) throw Error(`${appNames(apps)} 的「未绑定的群」设置固定用这个配置，不能取消对群成员开放`);
  }
  if (config.apiOnly && !old?.apiOnly) refuseApiOnlyWhenReferenced(store.data, config);
  if (old) {
    for (const k of ['model', 'permissionMode', 'allowedCommands', 'description', 'openToMembers', 'apiOnly'] as const)
      delete old[k];
    Object.assign(old, config);
  } else {
    store.data.agentConfigs.push(config);
    if (!store.data.defaultAgentConfigId && !config.apiOnly) store.data.defaultAgentConfigId = config.id;
  }
  store.save();
  return old ?? config;
}
// Why a start has no configuration to run as (see startableConfigs), as its error says it. A topic's thread adds what that meant for it (see
// Lifecycle.open), and the run of a schedule records it as its failure (see Schedules.startRun).
export const noConfigOnline = '能用的 Agent 配置所在的机器都不在线';
export const noConfigForMembers = '所有者还没有开放给成员使用的 Agent 配置';
export const noConfigUnattended =
  '没有不用确认就能运行的 Agent 配置：独立运行没有人回答权限请求，权限模式为 default 的 Claude 配置不会被选';
// Why a start whose configuration was settled before it, by the binding of its chat (see Binding in state.ts), by the resident setting of a
// direct chat or by the agent that opened the topic (see chosenConfig), cannot run, by the code of the error: the configuration is gone, its
// machine is disabled or offline, a member opened the topic and it is not open to members, or the binding of the chat fixes another one.
// The message names the configuration, and a thread tells it as it is.
export const fixedConfigCodes = [
  'fixed_config_missing',
  'fixed_config_offline',
  'fixed_config_not_for_members',
  'fixed_config_other',
];
const fixedConfigError = (code: string, message: string) => Object.assign(Error(message), { code });
// The only candidate of a start whose binding fixes the configuration that fixedId names, under the same rules as any candidate. It never
// falls back to another configuration: when this one cannot run the start, the start fails and says why, calling it holder.
function fixedConfig(
  data: Pick<State, 'agentConfigs' | 'machines'>,
  online: (m: Machine) => boolean,
  fixedId: string,
  members: boolean,
  holder = '这个群固定的 Agent 配置',
) {
  const config = data.agentConfigs.find((c) => c.id === fixedId);
  if (!config) throw fixedConfigError('fixed_config_missing', `${holder}不存在`);
  const named = `${holder}「${config.name}」`;
  if (config.apiOnly) throw fixedConfigError('fixed_config_missing', `${named}只给接口运行用，话题不能用它`);
  if (members && !config.openToMembers)
    throw fixedConfigError('fixed_config_not_for_members', `${named}没有对群成员开放`);
  const machine = data.machines.find((m) => m.id === config.machineId);
  if (!machine?.enabled || !online(machine)) throw fixedConfigError('fixed_config_offline', `${named}所在的机器不在线`);
  return config;
}
// The configuration that a session of the resident agent of a direct chat runs as (see Binding.resident): the one that its binding names,
// under the rules of a configuration that a binding fixes, so that its errors are among fixedConfigCodes.
export function residentConfig(
  data: Pick<State, 'agentConfigs' | 'machines'>,
  online: (m: Machine) => boolean,
  id: string,
) {
  return fixedConfig(data, online, id, false, '常驻 Agent 的配置');
}
// The configuration that the agent that opened a topic chose for it with --agent-config of norn task open or ask (see AgentTasks.choice),
// which the start of the topic runs as (see Lifecycle.route). It is checked when the agent asks and again when the topic starts, under the
// rules of any candidate (see startableConfigs), and is never replaced by another: in a chat whose binding fixes a configuration
// (fixedConfigId) only that one can be chosen, a topic that a member opened (members) only gets one that is open to members, and its
// machine must be enabled and online. Throws with one of fixedConfigCodes and a message that names the configuration.
export function chosenConfig(
  data: Pick<State, 'agentConfigs' | 'machines'>,
  online: (m: Machine) => boolean,
  { id, members, fixedConfigId }: { id: string; members: boolean; fixedConfigId?: string },
) {
  if (fixedConfigId && fixedConfigId !== id) {
    const fixed = data.agentConfigs.find((c) => c.id === fixedConfigId);
    const named = fixed ? `「${fixed.name}」` : '';
    throw fixedConfigError('fixed_config_other', `这个群固定用 Agent 配置${named}，不能指定别的配置`);
  }
  return fixedConfig(data, online, id, members, '指定的 Agent 配置');
}
// The configurations that a start may run as, in the order of the console's list: those whose machine is enabled and whose client is
// connected (online), since a start on any other machine fails; for a topic that a member of a group opened (members), only those that the
// owner opened to members, so that what a member writes cannot get an agent that the owner keeps to themself. Throws with the code
// no_member_configs when the owner opened none to members, and with the code configs_offline when none of them can run now, which waiting
// may change. A start that nobody watches (unattended) leaves out the Claude configurations in the default permission mode, which stop at a
// prompt in the terminal for every command that is not allowed in advance; when that leaves none of those that can run, it throws with the
// code no_unattended_configs. When the binding of the chat fixes a configuration (fixedConfigId), that one is the only candidate, even for
// an unattended start since the owner chose it, or the start throws with one of fixedConfigCodes.
export function startableConfigs(
  data: Pick<State, 'agentConfigs' | 'machines'>,
  online: (m: Machine) => boolean,
  { members, fixedConfigId, unattended = false }: { members: boolean; fixedConfigId?: string; unattended?: boolean },
) {
  if (fixedConfigId) return [fixedConfig(data, online, fixedConfigId, members)];
  const topicConfigs = data.agentConfigs.filter((c) => !c.apiOnly);
  const allowed = members ? topicConfigs.filter((c) => c.openToMembers) : topicConfigs;
  if (members && !allowed.length) throw Object.assign(Error(noConfigForMembers), { code: 'no_member_configs' });
  const startable = allowed.filter((c) => {
    const machine = data.machines.find((m) => m.id === c.machineId);
    return Boolean(machine?.enabled && online(machine));
  });
  if (!startable.length) throw Object.assign(Error(noConfigOnline), { code: 'configs_offline' });
  if (!unattended) return startable;
  const withoutPrompts = startable.filter((c) => !(c.kind === 'claude' && permissionMode(c) === 'default'));
  if (!withoutPrompts.length) throw Object.assign(Error(noConfigUnattended), { code: 'no_unattended_configs' });
  return withoutPrompts;
}
// How the configuration of a start was chosen (see routeTask in capabilities/task-routing.ts): the model picked it; the model picked none and it is the
// default; the model picked none, the default cannot run it, and it is the first that can; it was the only one that can, and nobody was
// asked; the binding of the chat fixes it, and nobody was asked either; or the agent that opened the topic chose it (see chosenConfig).
export type ConfigChoice = 'model' | 'default' | 'first' | 'only' | 'fixed' | 'chosen';
// The configuration that a start runs as when the model picks none of candidates, which are not empty: the default when it is one of them,
// else the first, in the order of the console's list.
export function fallbackConfig(candidates: AgentConfig[], defaultId: string | undefined) {
  const fallback = candidates.find((c) => c.id === defaultId);
  if (fallback) return { config: fallback, choice: 'default' as const };
  return { config: candidates[0], choice: 'first' as const };
}
// How a log line says which configuration a start runs as and how it was chosen; without a choice, for a start that kept the configuration
// of an earlier one, only which.
export function chosenConfigText(config: AgentConfig, choice?: ConfigChoice) {
  switch (choice) {
    case 'model':
      return `模型按任务选了 Agent 配置「${config.name}」`;
    case 'default':
      return `用默认的 Agent 配置「${config.name}」`;
    case 'first':
      return `默认的 Agent 配置不可用，用了第一个可用的「${config.name}」`;
    case 'only':
      return `只有 Agent 配置「${config.name}」可用`;
    case 'fixed':
      return `绑定固定用 Agent 配置「${config.name}」`;
    case 'chosen':
      return `开话题的 Agent 指定了 Agent 配置「${config.name}」`;
    default:
      return `Agent 配置「${config.name}」`;
  }
}
// Makes the configuration that id names the default: the one a start falls back to when routing picks none.
export function setDefaultAgentConfig(store: Store, id: unknown) {
  const config = store.data.agentConfigs.find((c) => c.id === id);
  if (!config) throw Error('Agent 配置不存在');
  if (config.apiOnly) throw Error('「只给接口运行用」的 Agent 配置不能设为默认');
  store.data.defaultAgentConfigId = config.id;
  store.save();
}
// Removes a configuration, unless a binding fixes it, an app's unboundGroups default fixes it, the resident agent of a direct chat runs
// as it, or a topic of it is starting or running, which still need it. The default goes only
// as the last configuration; while there are others that can be the default (those that are not for the interface only), one of them has to
// become the default first.
export function removeAgentConfig(store: Store, id: unknown) {
  const { data } = store;
  const config = data.agentConfigs.find((c) => c.id === id);
  if (!config) throw Error('Agent 配置不存在');
  const fixing = bindingsFixing(data, config);
  if (fixing.length) throw Error(`${bindingNames(fixing)} 固定用这个配置，不能删除`);
  const apps = appsFixing(data, config);
  if (apps.length) throw Error(`${appNames(apps)} 的「未绑定的群」设置固定用这个配置，不能删除`);
  const resident = data.bindings.filter((x) => x.resident?.agentConfigId === config.id);
  if (resident.length) throw Error(`${bindingNames(resident)}的常驻 Agent 用这个配置，不能删除`);
  const isDefault = data.defaultAgentConfigId === config.id;
  if (isDefault && data.agentConfigs.some((c) => c !== config && !c.apiOnly))
    throw Error('这是默认的 Agent 配置，先把另一套设为默认再删除。');
  if (data.topics.some((t) => t.agentConfigId === config.id && ['starting', 'open'].includes(t.state)))
    throw Error('该 Agent 配置还有进行中的话题');
  data.agentConfigs = data.agentConfigs.filter((c) => c !== config);
  if (isDefault) delete data.defaultAgentConfigId;
  store.save();
}
