import type { ClientStatus } from '../../machines/clients.ts';
import type { ConsoleAsk, ConsoleRun, ConsoleState } from '../../server/console-state.ts';
import type { ConsoleTopic } from '../../topics/console-topics.ts';
import type { ConsoleSchedule } from '../../schedules/schedules.ts';
import type { EventRecord } from '../../schedules/contracts.ts';
import type {
  KnowledgeActor,
  KnowledgeConfidence,
  KnowledgeKind,
  KnowledgeRevision,
  KnowledgeRevisionAction,
  KnowledgeStatus,
} from '../../knowledge/knowledge.ts';
import type { Skills } from '../../skill-platform/skills.ts';
import type { SessionStatus } from '../../sessions/session-types.ts';
import type { GraphNode } from '../../tasks/graph-types.ts';
import { allowedCommandLength, allowedCommandLimit, isAllowedCommand } from '../../machines/contracts.ts';
import type { ApiRun, ApiRunFailure } from '../../topics/contracts.ts';
import type { Binding } from '../../feishu/contracts.ts';
import type { Kind, PermissionMode, WorkMode } from '../../machines/contracts.ts';
export type { UnboundGroupDefault } from '../../feishu/contracts.ts';
import type { BridgeState } from './useBridge.ts';

// Pure display derivations from the /api/state payload. No DOM, no requests.

// The parts of the payload that components take one by one, and a skill with its files as /api/skills/read answers.
export type ConsoleApp = ConsoleState['apps'][number];
export type SkillWithFiles = ReturnType<Skills['read']>;

// Tone of a badge: ok | warn | error | neutral. Tables of badges give the tone and the label of each state they know.
export type Tone = 'ok' | 'warn' | 'error' | 'neutral';
type Badges = { [state: string]: [Tone, string] };

const statusLabels: { [status: string]: string } = {
  connected: '已连接',
  disabled: '已停用',
  offline: '离线',
  idle: '未连接',
  error: '连接失败',
  failed: '连接失败',
  connecting: '连接中',
  reconnecting: '重连中',
};

// Label of a machine's runtime status or a platform connection status. A machine is offline while its client is not connected.
export const statusLabel = (status: string) => statusLabels[status] || status;

// Tone of a machine's runtime status or a platform connection status: ok | warn | error | neutral.
export function statusTone(status: string) {
  if (['error', 'failed'].includes(status)) return 'error';
  if (status === 'connected') return 'ok';
  if (['connecting', 'reconnecting'].includes(status)) return 'warn';
  return 'neutral';
}

// How a state of a session or of an automation task reads on every page: its label, its tone, and what the legend of the relation graph
// says of it. The tone answers what the owner looks for: ok is only for a session at work now and an automation task that is on, warn
// only for what waits for the owner, error for what failed, and neutral for all that needs nothing now, whether it is over or goes on with
// the next message. faded marks what does nothing more until the owner takes it up again, which the relation graph draws faded.
export type StateDisplay = { tone: Tone; label: string; description: string; faded?: true };

// What a session is doing, by its status while it is open and by the state of its topic or background ask otherwise. unknown is an open
// one whose session the session layer does not know.
const sessionStates = {
  working: { tone: 'ok', label: '工作中', description: 'Agent 正在处理' },
  starting: { tone: 'ok', label: '启动中', description: 'Agent 正在启动' },
  waiting: { tone: 'warn', label: '等待确认', description: '有审批或提问在等你回答' },
  stuck: { tone: 'warn', label: '等待处理', description: '事情停住了，例如终端里有确认要点，或者机器断开了连接' },
  choosing: { tone: 'warn', label: '待选择', description: '等你选要接管的 Agent' },
  idle: { tone: 'neutral', label: '空闲', description: 'Agent 开着，没有在处理的事' },
  suspended: { tone: 'neutral', label: '已挂起', description: 'Agent 已退出，来了新消息会接着做' },
  unknown: { tone: 'neutral', label: '未知', description: '读不到会话的状态' },
  closed: { tone: 'neutral', label: '已结束', description: '会话已经关闭', faded: true },
  failed: { tone: 'error', label: '启动失败', description: 'Agent 没能启动' },
} satisfies Record<SessionStatus | 'choosing' | 'unknown' | 'failed', StateDisplay>;

const scheduleStates = {
  running: { tone: 'ok', label: '运行中', description: '有一次运行正在进行' },
  enabled: { tone: 'ok', label: '启用', description: '到了时间或者收到消息、事件时运行' },
  paused: { tone: 'neutral', label: '已暂停', description: '恢复之前不会自动运行', faded: true },
  lastFailed: { tone: 'error', label: '上次运行失败', description: '最近一次运行没有成功' },
} satisfies Record<string, StateDisplay>;

// The list of automation tasks tells by green which of them are on. On the relation graph green says that something is at work now, so an
// enabled task that waits for its time is neutral there.
const nodeScheduleStates = {
  ...scheduleStates,
  enabled: { ...scheduleStates.enabled, tone: 'neutral' },
} satisfies Record<string, StateDisplay>;

// Every state that a node of the relation graph can have, in the order of its legend.
export const nodeStates: StateDisplay[] = [...Object.values(sessionStates), ...Object.values(nodeScheduleStates)];

// The state of a session, by the state and the status of its topic or background ask.
export function sessionStatus({ state, status }: { state: string; status?: SessionStatus }): StateDisplay {
  if (state === 'ready' || state === 'open') return sessionStates[status ?? 'unknown'];
  // A state that the table does not have shows as it is.
  const known: { [state: string]: StateDisplay | undefined } = sessionStates;
  return known[state] ?? { tone: 'neutral', label: state, description: '' };
}

// The state of an automation task. A run that is under way counts also when the task is paused, since a pause lets it finish.
export function scheduleStatus(s: Pick<ConsoleSchedule, 'paused' | 'active'> & { lastOutcome?: string }): StateDisplay {
  if (s.active) return scheduleStates.running;
  if (s.paused) return scheduleStates.paused;
  return s.lastOutcome === 'failed' ? scheduleStates.lastFailed : scheduleStates.enabled;
}

// The state of a node of the relation graph, which is that of its session or of its automation task.
export function nodeStatus(node: GraphNode): StateDisplay {
  if (node.kind !== 'schedule') return sessionStatus(node);
  const state = scheduleStatus({
    paused: node.state === 'paused',
    active: node.live === true,
    lastOutcome: node.outcome,
  });
  return state === scheduleStates.enabled ? nodeScheduleStates.enabled : state;
}

// The state of an agent on its machine, as the runtime reports it, in the words for the session that it runs. done is an agent that
// finished and whose terminal nobody has looked at since.
const agentStates: { [status: string]: Pick<StateDisplay, 'tone' | 'label'> | undefined } = {
  idle: sessionStates.idle,
  working: sessionStates.working,
  blocked: sessionStates.waiting,
  done: { tone: 'neutral', label: '已完成' },
  unknown: sessionStates.unknown,
};
export const agentStatus = (status: string) => agentStates[status] ?? { tone: 'neutral' as const, label: status };

const clientStates: Badges = {
  online: ['ok', '客户端在线'],
  refused: ['error', '客户端被拒绝'],
  offline: ['neutral', '客户端离线'],
};

// Badge of the connection of a machine's client: online, refused (its last hello failed, for a reason the card shows) or offline.
export function clientStatus(client: ClientStatus) {
  const [tone, label] = clientStates[client?.state] || clientStates.offline;
  return { tone, label };
}

// Enabled machines whose client is connected. Bridge reaches a machine's runtime only through its client,
// so only these report agents and can take a binding.
export const onlineMachines = (state: BridgeState) =>
  state.machines.filter((m) => m.enabled && m.client?.state === 'online');

export function metrics(state: BridgeState) {
  const online = onlineMachines(state);
  return {
    machinesOnline: online.length,
    machines: state.machines.length,
    platformsConnected: state.apps.filter((a) => a.connection === 'connected').length,
    platforms: state.apps.length,
    bindings: state.bindings.length,
    // A machine that is still connecting may not have its lists yet.
    agents: online.reduce((n, m) => n + (m.agents?.length ?? 0), 0),
  };
}

// A binding is usable while its platform app is connected and a usable agent configuration has an online machine: either the configuration
// the group binding fixes, or any configuration when the binding routes per task (see startableConfigs in agent-configs.ts).
export function bindingStatus(binding: Binding, state: BridgeState): { tone: Tone; label: string } {
  const app = state.apps.find((a) => a.id === binding.appId);
  if (app?.connection !== 'connected') return { tone: 'neutral', label: '等待平台连接' };
  const online = onlineMachines(state);
  const configs = binding.agentConfigId
    ? state.agentConfigs.filter((c) => c.id === binding.agentConfigId)
    : state.agentConfigs.filter((c) => !c.apiOnly);
  if (!configs.some((c) => online.some((m) => m.id === c.machineId))) return { tone: 'neutral', label: '机器未连接' };
  return { tone: 'ok', label: '可用' };
}

// The agent kinds of a configuration, named as the control plane names them in Feishu (see kinds in adoption.ts, which a browser cannot load).
export const agentKinds: { id: Kind; name: string }[] = [
  { id: 'claude', name: 'Claude' },
  { id: 'codex', name: 'Codex' },
  { id: 'agy', name: 'Antigravity' },
];

// What an agent configuration is called unless it is named: machine, kind and model, like configName in agent-configs.ts.
export const configName = (machine: { name: string } | undefined, kind: Kind, model: string) =>
  [machine?.name, agentKinds.find((k) => k.id === kind)?.name, model].filter(Boolean).join(' · ');

// Claude permission modes a configuration starts its agent with, and what each does.
export const permissionModes: { id: PermissionMode; note: string }[] = [
  { id: 'default', note: '需要确认的操作在飞书里发确认卡片' },
  { id: 'auto', note: '由 Claude 自动决定，很少需要确认' },
  { id: 'bypassPermissions', note: '所有操作直接执行，不发确认卡片' },
  { id: 'dontAsk', note: '不询问：没放行的操作一律拒绝' },
];

// Parses and validates the one-command-per-line editor text for Claude's allowedCommands.
// Each non-empty line must match the same rule as machines/contracts.ts (program name plus optional fixed words,
// up to 8 words, 200 chars, single spaces, no shell metacharacters, quotes, or globs), with at most 60 entries.
export function parseAllowedCommands(text: string): { commands: string[]; error?: string } {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length > allowedCommandLimit) {
    return {
      commands: lines,
      error: `最多只能填 ${allowedCommandLimit} 条命令（当前 ${lines.length} 条）`,
    };
  }
  for (let i = 0; i < lines.length; i += 1) {
    const cmd = lines[i];
    if (isAllowedCommand(cmd as unknown)) continue;
    const lineNo = i + 1;
    if (cmd.length > allowedCommandLength) {
      return { commands: lines, error: `第 ${lineNo} 行超过 ${allowedCommandLength} 个字符` };
    }
    if (/[;&|`$<>()\\'"*]/.test(cmd)) {
      return {
        commands: lines,
        error: `第 ${lineNo} 行「${cmd}」包含不允许的符号（不能有 ; & | \` $ < > ( ) \\、引号和星号）`,
      };
    }
    if (/\s{2,}|\t/.test(cmd)) {
      return { commands: lines, error: `第 ${lineNo} 行「${cmd}」词之间只能有一个空格` };
    }
    if (cmd.split(' ').length > 8) {
      return { commands: lines, error: `第 ${lineNo} 行「${cmd}」超过 8 个词` };
    }
    return {
      commands: lines,
      error: `第 ${lineNo} 行「${cmd}」格式无效（每条以程序名开头，词里只能用字母、数字和 _ . + = : @ / , -）`,
    };
  }
  return { commands: [...new Set(lines)] };
}

// How the topics of a project share its directory.
export const workModes: { id: WorkMode; name: string }[] = [
  { id: 'isolated', name: '每个话题独立' },
  { id: 'shared', name: '所有话题共用' },
];

// The name of a repository: the last part of its address, such as webapp for an ssh address ending in example/webapp.git.
export const repoName = (url: string) =>
  url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\.git$/, '')
    .split(/[/:]/)
    .at(-1)!;

// The SKILL.md of a skill as /api/skills/read returns it, with its files in base64, as text.
export const skillText = (skill: Pick<SkillWithFiles, 'files'>) =>
  new TextDecoder().decode(Uint8Array.from(atob(skill.files['SKILL.md'] || ''), (c) => c.charCodeAt(0)));

// Where a topic comes from, as the session list and detail name it: the binding of its chat.
export function topicSource(topic: ConsoleTopic, bindings: Binding[]) {
  return bindings.find((b) => b.id === topic.bindingId)?.name || topic.chatId;
}

// Whether a background ask belongs to the "未结束" session filter.
export const isAskOpen = (ask: Pick<ConsoleAsk, 'state'>) => ask.state === 'starting' || ask.state === 'open';

// Where a background ask comes from, as the session list subtitle and detail name it.
export function askSource(ask: Pick<ConsoleAsk, 'askerTitle'>) {
  return ask.askerTitle ? `后台调用 · 由「${ask.askerTitle}」发起` : '后台调用';
}

const taskStates: Badges = {
  open: ['warn', '进行中'],
  achieved: ['ok', '已完成'],
  dropped: ['neutral', '不做了'],
};

// Badge of a topic's task state in the session detail view.
export function taskStatus(state: string) {
  const [tone, label] = taskStates[state] || ['neutral', state];
  return { tone, label };
}

// Formats an ISO timestamp from a transcript entry, falling back to the raw string when unparseable.
export function formatTranscriptTime(at?: string) {
  if (!at) return '';
  const parsed = Date.parse(at);
  return Number.isNaN(parsed) ? at : formatDateTime(parsed);
}

// Label of a schedule mode. For a schedule triggered by external events it says what happens to an event that no task holds a link of.
export function scheduleModeLabel(mode: string, topicTitle?: string | null) {
  if (mode === 'run') return '独立运行';
  if (mode === 'none') return '不另外处理';
  return topicTitle ? `发进话题「${topicTitle}」` : '发进话题';
}

// What became of a recent event of a schedule triggered by external events, in the words of norn schedule runs.
export function scheduleEventResult(e: EventRecord) {
  const results: Record<EventRecord['result'], string> = {
    matched: `交给了 ${e.matched} 个任务`,
    fallback: '没有对上的任务，走了兜底',
    recorded: '没有对上的任务，只记下',
    duplicate: '重复，没有再交',
    rerouted: '交给的任务已经不在，转去兜底',
    undelivered: '兜底的话题没有收下',
  };
  return results[e.result];
}

// The cooldown of a schedule triggered by external events, in minutes.
export const scheduleCooldownLabel = (minutes: number) => (minutes > 0 ? `${minutes} 分钟` : '不冷却，每个事件单独交');

// One-line summary of how an automation task triggers: cron schedule with time zone, or message trigger phrase.
export function scheduleTriggerLabel(s: Pick<ConsoleSchedule, 'trigger' | 'phrase' | 'timeZone'>) {
  if (s.trigger === 'message') return `收到消息时 · ${s.phrase}`;
  return s.timeZone ? `定时 · ${s.phrase}（${s.timeZone}）` : `定时 · ${s.phrase}`;
}

// Secondary metadata of one automation run: sequence number, manual/message trigger origin, sent messages, bound topic.
export function scheduleRunMeta(run: ConsoleRun) {
  return [
    run.n != null ? `第 ${run.n} 次` : '',
    run.manual ? '手动运行' : '',
    run.messageCount ? `由 ${run.messageCount} 条消息触发` : '',
    run.eventCount ? `由 ${run.eventCount} 个事件触发` : '',
    run.sentCount ? `发了 ${run.sentCount} 条消息` : '',
    run.outcome === 'done' && run.topicId ? '已绑定话题' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

const runOutcomes: Badges = {
  running: [scheduleStates.running.tone, scheduleStates.running.label],
  done: ['ok', '已完成'],
  started: ['ok', '已运行'],
  failed: ['error', '失败'],
  skipped: ['neutral', '跳过'],
  missed: ['neutral', '错过'],
};

// Badge of a single schedule run's outcome.
export function runOutcomeStatus(outcome: string) {
  const [tone, label] = runOutcomes[outcome] || ['neutral', outcome];
  return { tone, label };
}

const apiRunStates: Badges = {
  starting: ['warn', '运行中'],
  running: ['warn', '运行中'],
  done: ['ok', '完成'],
  failed: ['error', '失败'],
};

// Badge of an interface run's state.
export function apiRunStatus(state: ApiRun['state'] | string): { tone: Tone; label: string } {
  const [tone, label] = apiRunStates[state] || ['neutral', state];
  return { tone, label };
}

const apiRunFailureLabels: Record<ApiRunFailure, string> = {
  unconfirmed: '无法确认是否完成',
  start_failed: '没能启动',
  timeout: '超时',
  blocked: '停在等操作',
  exited: 'Agent 意外退出',
  interrupted: 'Bridge 重启时中断',
};

// Human-readable Chinese label for an interface run's failure code.
export function apiRunFailureLabel(failure?: ApiRunFailure | string): string {
  if (!failure) return '';
  return apiRunFailureLabels[failure as ApiRunFailure] || failure;
}

// Formats a duration in milliseconds as a concise Chinese string (e.g. "< 1 秒", "12 秒", "1 分 23 秒").
export function formatDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSeconds = Math.floor(clamped / 1000);
  if (totalSeconds < 1) return '< 1 秒';
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} 秒`);
  return parts.join(' ');
}

// Label of a Feishu chat type: p2p is a direct chat, anything else a group.
export const chatTypeLabel = (type: string) => (type === 'p2p' ? '私聊' : '群聊');

// Address of an app's bot avatar, or null without one. The update time busts the browser cache after a new download.
export const avatarUrl = (app: Pick<ConsoleApp, 'id' | 'avatar'> | undefined) =>
  app?.avatar ? `/api/apps/avatar?id=${encodeURIComponent(app.id)}&v=${app.avatar.updatedAt}` : null;

export const formatDateTime = (time: number) =>
  new Date(time).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

export const formatTime = (time: number) =>
  new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export const formatLogTime = (time: number) =>
  new Date(time).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

// Compact relative time label for master lists (for example "刚刚", "15 分钟前", "3 小时前", or "10/12").
export function formatRelativeTime(time: number, now = Date.now()) {
  const diff = Math.max(0, now - time);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days} 天前`;
  return new Date(time).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
}

export const scheduleNameMaxLength = 20;

// Checks an automation task's name in the create form before submitting; the server's checkName remains the authority.
export function checkScheduleName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return `名称不能为空，请给一个最多 ${scheduleNameMaxLength} 个字的名称`;
  if (/[\r\n]/.test(trimmed)) return '名称只能写一行';
  const length = [...trimmed].length;
  if (length > scheduleNameMaxLength) return `名称最多 ${scheduleNameMaxLength} 个字，现在有 ${length} 个字，请改短`;
  return null;
}

// Concise list/header title of an automation task: its name when set, otherwise the first non-empty line of its task text.
export function scheduleHeadline(s: Pick<ConsoleSchedule, 'name' | 'task'>) {
  if (s.name) return s.name;
  const line =
    s.task
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) || s.task.trim();
  return line || '未命名任务';
}

const registrationMessages: { [status: string]: string } = {
  starting: '正在打开飞书…',
  pending: '等待飞书确认',
  connecting: '正在连接…',
  completed: '已准备就绪',
  expired: '二维码已过期',
  denied: '未完成授权',
  cancelled: '请重新添加',
  error: '暂时无法连接飞书',
  connection_error: '应用已添加，连接未成功',
  needs_owner: '请设置可操作用户',
};

// What the "add Feishu" dialog keeps itself; previousId is null or undefined without a registration before.
type RegistrationLocal = { opening: boolean; previousId?: string | null; scanning: boolean };

// View of the "add Feishu" dialog.
// local.opening: the dialog was just opened; the registration that existed before (local.previousId) is ignored
// until a new flow appears or the flow is active. The returned `opening` is the value to keep for the next render.
export function registrationView(
  registration: ConsoleState['registration'],
  apps: ConsoleApp[],
  { opening, previousId, scanning }: RegistrationLocal,
) {
  let r = registration;
  let stillOpening = opening;
  if (opening) {
    if (r && (r.id !== previousId || ['starting', 'pending', 'connecting'].includes(r.status))) stillOpening = false;
    else r = null;
  }
  const status = r?.status || 'starting';
  const app = apps.find((a) => a.id === r?.appId);
  const connected = app?.connection === 'connected';
  const completed = connected || status === 'completed';
  const problem = ['error', 'expired', 'denied', 'cancelled'].includes(status);
  const setup = ['connection_error', 'needs_owner'].includes(status) && !connected;
  const pending = status === 'pending';
  return {
    opening: stillOpening,
    title: completed ? '飞书已连接' : '在飞书中添加应用',
    subtitle: (completed && app?.name) || '',
    spinner: !(completed || problem || setup || (scanning && Boolean(r?.qr))),
    result: completed ? 'success' : problem || setup ? 'problem' : null,
    qr: scanning && pending && r?.qr ? r.qr : null,
    message: completed ? '已准备就绪' : registrationMessages[status] || '正在连接…',
    link: pending && r?.url ? r.url : null,
    scan: pending && Boolean(r?.qr),
    scanLabel: scanning ? '收起二维码' : '手机扫码',
    retry: problem,
    done: completed,
    configure: setup,
    manual: !completed,
  };
}

export const knowledgeKinds: { id: KnowledgeKind; label: string }[] = [
  { id: 'fact', label: '事实' },
  { id: 'convention', label: '约定' },
  { id: 'constraint', label: '限制' },
  { id: 'qa', label: '问答' },
  { id: 'owner', label: '负责人' },
];

export const knowledgeKindLabel = (kind: KnowledgeKind) => knowledgeKinds.find((k) => k.id === kind)?.label ?? kind;

export const knowledgeConfidences: { id: KnowledgeConfidence; label: string }[] = [
  { id: 'confirmed', label: '已确认' },
  { id: 'single_source', label: '只有一个人说过' },
];

export const knowledgeConfidenceLabel = (confidence: KnowledgeConfidence) =>
  knowledgeConfidences.find((c) => c.id === confidence)?.label ?? confidence;

export function knowledgeStatusInfo(status: KnowledgeStatus): { tone: Tone; label: string } {
  return status === 'superseded' ? { tone: 'neutral', label: '已失效' } : { tone: 'ok', label: '有效' };
}

// Human-readable label for who created or updated a knowledge entry, written from the owner's point of view.
export function knowledgeActorLabel(actor: KnowledgeActor): string {
  if (actor.kind === 'owner') return '你';
  if (actor.kind === 'topic') {
    if (actor.title) return `话题「${actor.title}」`;
    if (actor.chatName) return `${actor.chatName} 话题 Agent`;
    return '话题 Agent';
  }
  if (actor.kind === 'schedule') {
    const run = actor.run != null ? `（第 ${actor.run} 次）` : '';
    return actor.chatName ? `${actor.chatName} 自动化任务${run}` : `自动化任务${run}`;
  }
  if (actor.kind === 'ask') return `后台调用「${actor.title}」`;
  return actor.source ? `导入（${actor.source}）` : '导入';
}

const revisionActionLabels: Record<KnowledgeRevisionAction, string> = {
  create: '新建',
  update: '修改',
  supersede: '标记失效',
  import_create: '导入新建',
  import_update: '导入更新',
  delete: '删除',
};

export const knowledgeRevisionActionLabel = (action: KnowledgeRevisionAction) => revisionActionLabels[action] ?? action;

// Summarizes which fields changed in a single revision for the revision history list.
export function knowledgeRevisionSummary(rev: KnowledgeRevision): string {
  if (rev.action === 'create' || rev.action === 'import_create') return '创建了这条知识';
  if (rev.action === 'delete') return '删除了这条知识';
  if (rev.action === 'supersede') {
    return rev.note ? `标记为已失效：${rev.note}` : '标记为已失效';
  }
  if (!rev.before || !rev.after) return rev.note || '更新了内容';
  const changed: string[] = [];
  if (rev.before.base !== rev.after.base) changed.push('知识库');
  if (rev.before.title !== rev.after.title) changed.push('标题');
  if (rev.before.summary !== rev.after.summary) changed.push('摘要');
  if (rev.before.body !== rev.after.body) changed.push('正文');
  if (rev.before.kind !== rev.after.kind) changed.push('类型');
  if (rev.before.confidence !== rev.after.confidence) changed.push('可信度');
  if (rev.before.status !== rev.after.status) changed.push('状态');
  if (JSON.stringify(rev.before.sources) !== JSON.stringify(rev.after.sources)) changed.push('来源');
  const fields = changed.length ? `修改了${changed.join('、')}` : '更新了内容';
  return rev.note ? `${fields}（${rev.note}）` : fields;
}
