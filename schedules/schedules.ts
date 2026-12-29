import { errorCategory } from '../sessions/handoff.ts';
import { failureWords } from '../sessions/handoff.ts';
import { uuid, enqueue, publicText } from '../store/core.ts';
import { parseCron, zone, next, previous, when, phrase } from './cron.ts';
import { withoutImages } from '../feishu/markdown-images.ts';
import { sendReply } from '../feishu/reply-cards.ts';
import { runCard, failureCard, undeliveredCard } from '../feishu/schedule-cards.ts';
import { eventText } from './event-text.ts';
import { checkName, named, scheduleName, short } from './names.ts';
import { clip } from '../feishu/request-cards.ts';
import { promptLimit } from '../feishu/platform.ts';
import { mentionMembers, membersOrNone, defaultMemberWaitMs } from '../feishu/mentions.ts';
import { withoutAttachments } from '../feishu/attachments.ts';
import { groupLabel } from '../topics/agent-start.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { Workspaces } from '../capabilities/workspaces.ts';
import { startableConfigs, chosenConfigText } from '../capabilities/agent-configs.ts';

import {
  backgroundFallback,
  blockedReason as runBlockedReason,
  conclusionLimit,
  exitedReason as runExitedReason,
  followRun,
  runTurn,
  interruptedReason as runInterruptedReason,
  promptFailedReason,
  restartFailedReason,
  type Conclusion,
} from '../topics/independent-run.ts';
import type { Store } from './storage.ts';
import type { Caller } from '../capabilities/commands.ts';
import { waitsOnAgent, type Sessions } from '../sessions/sessions.ts';
import type { SessionEvent, SessionEventType } from '../sessions/session-types.ts';
import type {
  ActiveRun,
  ExternalEvent,
  Mode,
  ReleasingRun,
  Run,
  RunReport,
  Schedule,
  TriggerKind,
  TriggerMessage,
} from './contracts.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { GraphNodeKey } from '../tasks/graph-types.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Routed } from '../capabilities/task-routing.ts';
import type { TakeOver, Topics } from '../topics/topics.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { AskModel } from '../capabilities/model.ts';

// Schedules: besides a person's message, the other way that work reaches the agents of a binding. At each time of its cron expression in
// its time zone (see cron.ts) a schedule either runs a fresh agent without a Feishu topic (mode run) or gives its task to the agent of one
// topic of the binding (mode into).
//
// A run of mode run is a session of its own (see sessions/sessions.ts) whose input is the task: the capability layer routes the task and
// turns the configuration it chose into the start of an agent in the run's workspace (see routeTask and AgentSpecs), the session layer
// starts and follows the agent, and the run reads the events of its session under its own name, saving how far it read after each event.
// Nobody attends it, so a permission that its agent asks for is denied, and the agent gets another input to go on with when that
// interrupted it (see followRun).
// The agent posts to the bound chat only when it calls norn schedule send, and says with norn task end whether the job was done (see
// Sessions.end), which alone decides whether the run is done or failed once the turn ends; its final reply is the run's conclusion. A run
// that is over closes its session, which closes the agent, and then removes its workspace; what it cannot release yet, as on a machine that
// is offline, it releases later. So a run goes on across a restart of the control plane, which fails only a run whose session was not open
// yet.
//
// A schedule triggered by external events (see events.ts) has no time: its events come to its address, and what it does with one that no
// task holds a link of is its mode, which may also be none.
export const modes: Record<Mode, string> = { run: '独立运行', into: '发进话题', none: '不另外处理' };

// Whether v names a mode: a string that is the name of a property of modes.
export const isMode = (v: unknown): v is Mode => typeof v === 'string' && Object.hasOwn(modes, v);

// Whether v names a trigger kind: cron (default on legacy schedules), message or event.
export const isTriggerKind = (v: unknown): v is TriggerKind => v === 'cron' || v === 'message' || v === 'event';
export const triggerOf = (s: Pick<Schedule, 'trigger'>): TriggerKind =>
  s.trigger === 'message' || s.trigger === 'event' ? s.trigger : 'cron';
export const isMessageSchedule = (s: Pick<Schedule, 'trigger'>): boolean => s.trigger === 'message';
export const isEventSchedule = (s: Pick<Schedule, 'trigger'>): boolean => s.trigger === 'event';

// The cooldown of an event schedule that was given none, in minutes, which is also Persona's for the repeats of one pull request, and the
// longest one. The longest path of the event id in the JSON of an event.
export const defaultCooldown = 2;
const cooldownLimit = 60;
const idFieldLength = 200;
// The path of the address of an event schedule, under the public origin of the control plane (see Schedules.address).
export const hookPrefix = '/hooks/';

// The ids of the events that wait in event schedule s, once each: those that wait for a run of mode run, those that cooldowns hold and
// those decided and not given yet.
export function waitingEventIds(s: Schedule) {
  const ids = new Set<string>();
  for (const e of s.pendingEvents ?? []) ids.add(e.id);
  for (const hold of s.holds ?? []) for (const e of hold.held) ids.add(e.id);
  for (const input of s.outbox ?? []) for (const e of input.events) ids.add(e.id);
  return ids;
}

// Schedule s without the fields that no listing shows (see Inner), its runs and its recent events.
function outer(s: Schedule): Omit<Schedule, Inner | 'runs' | 'recentEvents'> {
  const {
    active,
    releasing,
    sent,
    pendingMessages,
    seenMessageIds,
    secretFor,
    seenEventIds,
    holds,
    outbox,
    eventSeq,
    tallies,
    pendingEvents,
    fallbackRefused,
    runs,
    recentEvents,
    ...rest
  } = s;
  return rest;
}

// The dotted path of the event id in the JSON of an event (see ScheduleEvents), such as message.id, or '' for none: then the id of an event
// is the digest of its body. Throws for a path with an empty segment or one longer than idFieldLength.
function checkIdField(value: unknown) {
  if (value == null || value === '') return '';
  const path = typeof value === 'string' ? value.trim() : '';
  if (!path || path.length > idFieldLength || path.split('.').some((segment) => segment === ''))
    throw Error(`事件 ID 的位置应为 JSON 里的点分路径，例如 id 或 message.id，最长 ${idFieldLength} 个字符`);
  return path;
}

// The cooldown of an event schedule in whole minutes, from a number or the digits that a command gives; defaultCooldown for none.
function checkCooldown(value: unknown) {
  if (value == null || value === '') return defaultCooldown;
  const minutes = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 0 || minutes > cooldownLimit)
    throw Error(`冷却时间应为 0 到 ${cooldownLimit} 之间的整数分钟`);
  return minutes;
}

// Validates an optional list of bot sender IDs for a message-triggered task. Returns undefined when empty or omitted.
export function normalizeSenderIds(value: unknown): string[] | undefined {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw Error('限定发送者应为字符串列表');
  const cleaned: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw Error('限定发送者列表包含无效的 ID');
    const trimmed = item.trim();
    if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
  }
  return cleaned.length ? cleaned : undefined;
}

// The latest time due runs only when it is at most this late; earlier times left while Bridge was down are recorded as missed.
const graceMs = 2 * 3600000;
const defaultRunTimeoutMs = 30 * 60000;
// The wait before a release of a run that failed is tried again: a minute after the first failure, doubling with each one after it, up to
// an hour (see failedRelease).
const releaseRetryMs = { first: 60000, max: 3600000 };
const historyLimit = 20;
const sentHistoryLimit = 50;
const seenMessageLimit = 200;
const triggerMessageContentLimit = 4000;

const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);

const busyReason = '上一次运行还没有结束';
const blockedReason = 'Agent 在等确认，这一次没有发';
// Why a time of a schedule into a topic is skipped while the session of the topic waits on its machine, whose cause the owner hears in
// person (see OutageNotices): the inputs would pile up for the agent until the machine is back.
const machineReason = 'Agent 所在的机器还没有恢复，这一次没有发';
const runTimeoutReason = '运行超过 30 分钟超时，已中止';
const endedReason = '话题当前没有运行中的 Agent 会话，定时任务已暂停';
// A session of the resident agent of a direct chat ends every day, and the resident goes on in the next one (see ResidentSessions.rotate): a schedule
// into one session would stop with it, so none is taken, and one that Bridge took before is paused when it runs.
const residentIntoReason = '常驻 Agent 每天换新会话，不能把定时任务投进它的会话；请用独立运行（run）模式';
const unboundReason = '会话绑定已移除，定时任务已暂停';
const missedReason = 'Bridge 当时没有运行';
// Why a topic-less run whose turn ended fails when its agent did not report the outcome with norn task end: an agent that could do nothing,
// such as one whose every command was refused, ends its turn as normally as one that did the job, and only the agent knows which it was.
const unreportedReason = 'Agent 没有说明结果就结束了';
const droppedReason = (reason: string) => `Agent 放弃了：${reason}`;
// The conclusion of a run whose agent bound itself to the topic titled title (see handOver).
export const boundConclusion = (title: string) => `已绑定到话题「${title}」`;
// What norn task bind tells the agent of a run that is over (see handOver).
const runOverText = '这个 Agent 所属的自动化任务的独立运行已经结束，Agent 会随它关掉，不能绑定到话题';

// How a topic-less run whose turn ended ends, by the latest report of its agent: done with the result that the agent wrote when it reported
// the job achieved, failed with the agent's reason when it reported it dropped, and failed with unreportedReason when it reported nothing.
function settledBy(report: RunReport | undefined): { outcome: 'done' | 'failed'; reason: string } {
  if (!report) return { outcome: 'failed', reason: unreportedReason };
  if (report.outcome === 'achieved') return { outcome: 'done', reason: report.reason };
  return { outcome: 'failed', reason: droppedReason(report.reason) };
}

// The label that marks the sessions of the runs of schedules, with the schedule's id under schedule and the run's number under run.
const pluginLabel = 'schedule';
// The events of its session that a run reads.
const consumedTypes: SessionEventType[] = ['request.opened', 'stuck', 'turn.ended', 'failed', 'ended', 'closed'];
// The one name of run n of schedule s on every layer: its workspace, the input of its session that is the task, and the consumer that reads the events
// of its session.
export const runIdOf = (s: Pick<Schedule, 'id'>, n: number) => `schedule-${s.id}-${n}`;
// Why a run fails, by what followRun says ends it: a wait that nobody can end, or the reason of the event of an input that failed. An input
// fails as closed only once the run closed its session itself, when it is over.
const failedReasons: Record<string, string> = {
  blocked: runBlockedReason,
  exited: runExitedReason,
  not_delivered: promptFailedReason,
  kind_unsupported: failureWords.kind_unsupported,
  start_failed: restartFailedReason,
};
// How a run ends: done or failed, with why; a run that went to a topic is done in that topic. conclusion is what its agent said last.
type Ending = {
  publicReason?: string;
  outcome: 'done' | 'failed';
  reason?: string;
  conclusion?: string;
  topicId?: string;
};
// Why the run of a schedule that was deleted during it ends. Nobody is told, since the owner deleted the schedule.
const deletedReason = '定时任务已删除，这次运行中止了';

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const runTimeText = (s: Schedule, due: number) => when(due, s.timeZone ?? localTimeZone());

type RunOptions = { messages?: TriggerMessage[]; events?: ExternalEvent[]; manual?: boolean };

function formatTriggerMessages(b: Binding, messages: TriggerMessage[]): string[] {
  const lines = ['', `触发消息（共 ${messages.length} 条）：`];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const sender = m.senderName
      ? m.senderId
        ? `${m.senderName}（${m.senderId}）`
        : m.senderName
      : m.senderId || '未知机器人';
    const time = new Date(m.createTime).toISOString();
    const content = m.content
      ? clip(m.content, triggerMessageContentLimit)
      : '（无文字内容，请按消息 ID 读取完整内容）';
    lines.push(
      `${i + 1}. 发送者：${sender} | 时间：${time} | 聊天：${b.name}（${m.chatId}） | 消息 ID：${m.messageId} | 类型：${m.contentType || '未知'}`,
      `   内容：${content}`,
    );
  }
  return lines;
}

// The prompt given to the agent of a topic-less run (mode run), which names the schedule as agents read it, by its name and its id.
function runPrompt(s: Schedule, b: Binding, n: number, due: number, options: RunOptions = {}): string {
  const header = options.manual
    ? `[${isMessageSchedule(s) ? '自动化任务' : '定时任务'}${named(s)} · 第 ${n} 次运行 · 手动立即运行]`
    : options.messages?.length
      ? `[自动化任务${named(s)} · 第 ${n} 次运行 · 收到 ${options.messages.length} 条消息]`
      : options.events?.length
        ? `[自动化任务${named(s)} · 第 ${n} 次运行 · 收到 ${options.events.length} 个事件]`
        : `[定时任务${named(s)} · 第 ${n} 次运行 · ${runTimeText(s, due)}]`;
  return [
    header,
    '你在自动化任务的一次独立运行中，没有飞书话题，你的最终回复不会发到飞书群里，只会被 Bridge 记为这次运行的结论；本轮结束后你的会话会被关闭。',
    `- 有需要通知聊天成员的内容时，运行 \`norn schedule send --text <正文>\` 以机器人身份发到绑定聊天「${b.name}」（正文里写 \`@名字\` 会变成真正的 @）；没有需要通知的内容就什么都不要发。`,
    '- 结束这一轮之前，报告这次运行的结果：做完了运行 `norn task end --achieved --reason <一两句话写结果>`，检查后发现没有要做的事也算做完；做不成（例如命令被拒绝、没有权限）运行 `norn task end --dropped --reason <原因>`。报告之后照常写最终回复。Bridge 只按你报告的结果记这次运行：--achieved 记为完成，--dropped 记为失败并通知所有者；没有报告就结束，这次运行也记为失败。',
    `- 如果这件事需要持续跟进或和所有者交互，可以运行 \`norn task bind --chat "${b.name}" --title <标题>\` 给自己绑定一个飞书话题；绑定后你的会话不会在本次运行结束时关闭，后续回复会发到那个话题里，这次运行也就交给了那个话题，不用再报告它的结果。`,
    '',
    '任务：',
    s.task,
    ...(options.messages?.length ? formatTriggerMessages(b, options.messages) : []),
    // The events that no task holds a link of follow the task, as the messages of a message-triggered run do.
    ...(options.events?.length ? ['', eventText(s, options.events, { holder: false })] : []),
  ].join('\n');
}

// Where the agent of the active run of a schedule works (see Schedules.runPlaceOf).
export type RunPlace = {
  schedule: string;
  run: number;
  project?: string;
  chatId?: string;
  chatName?: string;
  messageTime: (messageId: string) => number | undefined;
};
// The fields of a schedule that only its runs and its events need, which no listing shows: the active and releasing runs, the sent buffer,
// the message queue and the ids it saw, and what the events of an event schedule left (see events.ts).
type Inner =
  | 'active'
  | 'releasing'
  | 'sent'
  | 'pendingMessages'
  | 'seenMessageIds'
  | 'secretFor'
  | 'seenEventIds'
  | 'holds'
  | 'outbox'
  | 'eventSeq'
  | 'tallies'
  | 'pendingEvents'
  | 'fallbackRefused';
// A schedule as the console lists it (see consoleList): without its inner fields, with what triggers it, its time in words, the time of its
// next run, whether a run is active, how many messages or events wait, the title of the topic of a schedule of mode into, and the address
// of an event schedule, which never holds its secret. The recent events of an event schedule stay, as its runs do.
export type ConsoleSchedule = Omit<Schedule, Inner> & {
  trigger: TriggerKind;
  phrase: string;
  next: number | null;
  active: boolean;
  pendingCount?: number;
  topicTitle?: string | null;
  address?: string;
};
// The detail of a schedule (see consoleDetail): what the console lists of it, always with a name, and with each of its runs the keys of the
// topics that it led to, as the graph of sessions names them, the oldest first: those that its agent opened or bound itself to, and the one
// that a run of mode into went into. A topic that is gone is left out.
export type ConsoleScheduleDetail = Omit<ConsoleSchedule, 'name' | 'runs'> & {
  name: string;
  runs: (Run & { topics: GraphNodeKey[] })[];
};
// A run of a schedule, by the id of the schedule and the number of the run, as the labels of its session name it (see runOf).
export type ScheduleRun = { scheduleId: string; run: number };
// A schedule as list returns it: without its runs, recent events or inner fields, with the time of its next run, and for an event schedule
// its address, without its secret, and when it last got an event (null for never).
export type Listed = Omit<Schedule, 'runs' | 'recentEvents' | Inner> & {
  next: number | null;
  address?: string;
  lastEventAt?: number | null;
};

// A schedule as add takes it, every field still to be checked. A name is optional: the agents' command asks for one, the console and the
// interface may leave it out (see scheduleName).
type Asked = {
  bindingId: unknown;
  mode: unknown;
  name?: unknown;
  topicId?: unknown;
  trigger?: unknown;
  cron?: unknown;
  timeZone?: unknown;
  senderIds?: unknown;
  task?: unknown;
  idField?: unknown;
  cooldown?: unknown;
  createdBy?: Record<string, unknown>;
};

type Deps = {
  topics: Pick<Topics, 'find' | 'openedByRuns' | 'sessionOf' | 'takesInput' | 'promptRun' | 'notify' | 'post'>;
  sessions: Pick<
    Sessions,
    | 'answer'
    | 'finalReply'
    | 'open'
    | 'subscribe'
    | 'send'
    | 'close'
    | 'consume'
    | 'forget'
    | 'list'
    | 'settled'
    | 'suspendedAndDrained'
  >;
  agents: Pick<AgentSpecs, 'agentSpec' | 'releaseWorkspace'>;
  // The record of the workspaces of the capability layer, where routing reserves the branch of a run.
  workspaces: Pick<Workspaces, 'record' | 'reserve'>;
  askModel: AskModel;
  machine: (id: string) => Machine;
  online: (m: Machine) => boolean;
  app: (id: string) => App;
  send: Platforms['send'];
  members: Platforms['members'];
  // The public origin of the control plane (BRIDGE_URL), which the address of an event schedule starts with; without it the address is
  // only its path.
  url?: string;
  now?: () => number;
  every?: number;
  runTimeoutMs?: number;
  memberWaitMs?: number;
};

export class Schedules {
  declare store: Store;
  declare topics: Deps['topics'];
  declare sessions: Deps['sessions'];
  declare agents: Deps['agents'];
  declare workspaces: Deps['workspaces'];
  declare askModel: AskModel;
  declare machine: Deps['machine'];
  declare online: Deps['online'];
  declare app: Deps['app'];
  declare send: Platforms['send'];
  declare members: Deps['members'];
  declare now: () => number;
  declare every: number;
  declare runTimeoutMs: number;
  declare memberWaitMs: number;
  declare url: string;
  declare queues: Map<string, Promise<unknown>>;
  declare startingNow: Set<string>;
  declare timer: NodeJS.Timeout | null;
  // In memory: what stops the reading of the events of the active run of each schedule, by the schedule's id, and the work under way, which
  // settled waits for. By the entry of releasing: the releases under way, and when a release that failed is tried again (see failedRelease).
  #readings = new Map<string, () => void>();
  #pending = new Set<Promise<unknown>>();
  #releasesUnderWay = new WeakSet<ReleasingRun>();
  #retries = new WeakMap<ReleasingRun, { at: number; waitMs: number }>();
  #stopped = false;

  constructor(
    store: Store,
    {
      topics,
      sessions,
      agents,
      workspaces,
      askModel,
      machine,
      online,
      app,
      send,
      members,
      url = '',
      now = Date.now,
      every = 10000,
      runTimeoutMs = defaultRunTimeoutMs,
      memberWaitMs = defaultMemberWaitMs,
    }: Deps,
  ) {
    this.store = store;
    this.topics = topics;
    this.sessions = sessions;
    this.agents = agents;
    this.workspaces = workspaces;
    this.askModel = askModel;
    this.machine = machine;
    this.online = online;
    this.app = app;
    this.send = send;
    this.members = members;
    this.now = now;
    this.every = every;
    this.runTimeoutMs = runTimeoutMs;
    this.memberWaitMs = memberWaitMs;
    this.url = url;
    this.queues = new Map();
    this.startingNow = new Set();
    this.timer = null;
  }

  // Goes on from where the records are, once the session layer has started: the active run of each schedule in the schedule's queue (see
  // continueAfterRestart), and what the runs that are over still hold (see release). Then checks the schedules every interval, the first
  // time one interval after the start.
  start() {
    for (const s of this.store.data.schedules) {
      if (s.active || s.going) {
        const resumed = enqueue(this.queues, s.id, () => this.continueAfterRestart(s)).catch((e) =>
          this.log(s, `定时任务 ${short(s)} 重启后没能接着处理运行，${brief(e)}`, 'error'),
        );
        this.#track(resumed);
      }
      void this.release(s);
    }
    this.timer ??= setInterval(() => this.tick(), this.every);
  }

  // Stops the checks and the reading of the runs' events. Work under way is left as it is; the records let the next Schedules go on.
  stop() {
    this.#stopped = true;
    for (const stop of this.#readings.values()) stop();
    this.#readings.clear();
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  // Resolves once the runs and their sessions have done all that follows from what happened so far. For tests.
  async settled() {
    for (;;) {
      await this.sessions.settled();
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  add(asked: Asked) {
    const { bindingId, mode, name, topicId, trigger, cron, timeZone, senderIds, task, createdBy } = asked;
    const b = this.binding(bindingId);
    if (!b) throw Error('会话绑定不存在');
    if (trigger != null && !isTriggerKind(trigger)) {
      throw Error('触发方式无效，应为 cron、message 或 event');
    }
    const resolvedTrigger: TriggerKind = trigger ?? 'cron';
    if (!isMode(mode))
      throw Error(resolvedTrigger === 'event' ? '模式无效，应为 run、into 或 none' : '模式无效，应为 run 或 into');
    const now = this.now();
    const author: Schedule['createdBy'] = {
      ...(typeof createdBy?.topicId === 'string' && { topicId: createdBy.topicId }),
      ...(typeof createdBy?.openId === 'string' && { openId: createdBy.openId }),
      ...(createdBy?.api === true && { api: true as const }),
      ...(createdBy?.web === true && { web: true as const }),
    };
    if (resolvedTrigger === 'event') return this.#addEvent(b, mode, author, asked);
    if (mode === 'none') throw Error('模式 none 只用于收到外部事件时触发的任务');
    const nameField = name == null ? {} : { name: checkName(name) };

    if (resolvedTrigger === 'message') {
      if (b.chatType !== 'group') throw Error('收到消息时触发的任务只能建在群聊绑定上');
      if (mode !== 'run') throw Error('收到消息时触发的任务只支持独立运行模式（run）');
      if (cron != null && cron !== '') throw Error('收到消息时触发的任务不需要设置 cron 或时区');
      if (timeZone != null && timeZone !== '') throw Error('收到消息时触发的任务不需要设置 cron 或时区');
      const checkedTask = this.checkTask(task);
      const senders = normalizeSenderIds(senderIds);
      const s: Schedule = {
        id: uuid(),
        bindingId: b.id,
        mode: 'run',
        ...nameField,
        trigger: 'message',
        ...(senders && { senderIds: senders }),
        task: checkedTask,
        paused: false,
        createdBy: author,
        createdAt: now,
        handledUntil: now,
        count: 0,
        runs: [],
      };
      this.store.data.schedules.push(s);
      this.store.save();
      const scope = senders ? `限定 ${senders.length} 个发送者` : '群里其他机器人';
      this.log(s, `已添加自动化任务 ${short(s)}（收到消息时，${scope}，${modes[mode]}）`);
      return structuredClone(s);
    }

    if (senderIds != null) throw Error('定时触发的任务不能设置限定发送者');
    const found = mode === 'into' && typeof topicId === 'string' ? this.topics.find(topicId) : undefined;
    const topic = found?.bindingId === b.id ? found : null;
    if (mode === 'into') this.checkInto(topic);
    const s: Schedule = {
      id: uuid(),
      bindingId: b.id,
      mode,
      ...nameField,
      ...(topic && { topicId: topic.id }),
      ...this.check({ cron, timeZone, task }),
      paused: false,
      createdBy: author,
      createdAt: now,
      handledUntil: now,
      count: 0,
      runs: [],
    };
    this.store.data.schedules.push(s);
    this.store.save();
    this.log(s, `已添加定时任务 ${short(s)}（${s.cron}，${s.timeZone}，${modes[mode]}）`);
    return structuredClone(s);
  }

  // An event schedule of binding b in mode, made by author (see add). It needs a name: one of mode none has no task to be called by. One of
  // mode into goes into a topic of the binding that takes input, which may be the resident agent's (see checkInto). One that the agent of
  // a topic submitted keeps that topic in secretFor, whose agent is then given its address and secret (see ScheduleEvents.handSecrets).
  #addEvent(b: Binding, mode: Mode, author: Schedule['createdBy'], asked: Asked) {
    const { name, topicId, cron, timeZone, senderIds, task, idField, cooldown } = asked;
    if ((cron != null && cron !== '') || (timeZone != null && timeZone !== ''))
      throw Error('收到外部事件时触发的任务没有定时时间，不需要设置 cron 或时区');
    if (senderIds != null) throw Error('只有收到消息时触发的任务能限定发送者');
    const checkedName = checkName(name);
    let topic: Topic | null = null;
    if (mode === 'into') {
      const found = typeof topicId === 'string' ? this.topics.find(topicId) : undefined;
      topic = found?.bindingId === b.id ? found : null;
      this.checkInto(topic, { event: true });
    }
    const checked = this.checkEvent({ mode, task, idField, cooldown });
    const now = this.now();
    const s: Schedule = {
      id: uuid(),
      bindingId: b.id,
      mode,
      name: checkedName,
      ...(topic && { topicId: topic.id }),
      trigger: 'event',
      task: checked.task,
      ...(checked.idField && { idField: checked.idField }),
      cooldown: checked.cooldown,
      paused: false,
      createdBy: author,
      createdAt: now,
      handledUntil: now,
      count: 0,
      runs: [],
      ...(author.topicId && { secretFor: author.topicId }),
    };
    this.store.data.schedules.push(s);
    this.store.save();
    this.log(s, `已添加自动化任务 ${short(s)}（收到外部事件时，对不上时${modes[mode]}）`);
    return structuredClone(s);
  }

  // Throws when topic, the topic of a schedule of mode into that the binding has (none when it has no such topic), cannot take one: it is a
  // session of the resident agent (see residentIntoReason), or takes no input (see Topics.takesInput), so that the schedule would never run.
  // An event schedule may go into the resident agent: an event is a thing for it to judge, as a notice left for it is, and needs no record
  // of a run each time as a time of a schedule does.
  checkInto(topic: Topic | null | undefined, { event = false } = {}) {
    if (!topic) throw Error('话题不存在');
    if (!event && this.store.isResident(topic.id)) throw Error(residentIntoReason);
    if (!this.topics.takesInput(topic))
      throw Error('该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务');
  }

  // The fields of an event schedule of mode, checked: its task, which one of mode none does not have; the dotted path of its event id in the
  // JSON of an event, '' for none, when the id is the digest of the body; and its cooldown in whole minutes from 0 to cooldownLimit,
  // defaultCooldown when none is given.
  checkEvent({ mode, task, idField, cooldown }: { mode: Mode; task: unknown; idField: unknown; cooldown: unknown }) {
    let checkedTask = '';
    if (mode !== 'none') checkedTask = this.checkTask(task);
    else if (typeof task === 'string' && task.trim()) throw Error('模式 none 不另外处理对不上的事件，不需要任务文字');
    return { task: checkedTask, idField: checkIdField(idField), cooldown: checkCooldown(cooldown) };
  }

  // The address of event schedule s, to which senders post its events: the public origin of the control plane, when it is known, and the
  // path of s.
  address(s: Pick<Schedule, 'id'>) {
    return this.url + hookPrefix + s.id;
  }

  checkTask(task: unknown): string {
    if (typeof task !== 'string' || !task.trim() || task.trim().length > promptLimit) {
      throw Error(`任务文字为空或超过 ${promptLimit} 字`);
    }
    return task.trim();
  }

  check({ cron, timeZone, task }: { cron: unknown; timeZone: unknown; task: unknown }) {
    const c = parseCron(cron);
    const tz = zone(timeZone);
    const checkedTask = this.checkTask(task);
    if (next(c, tz, this.now()) == null) throw Error('这个时间表达式不会再运行');
    return { cron: String(cron).trim().split(/\s+/).join(' '), timeZone: tz, task: checkedTask };
  }

  // Changes the fields of schedule id that are given; a name that is not given stays as it is. Everything is checked before anything
  // changes, so that a refused update leaves the schedule as it was.
  update(
    id: string,
    fields: {
      name?: unknown;
      trigger?: unknown;
      cron?: unknown;
      timeZone?: unknown;
      senderIds?: unknown;
      task?: unknown;
      idField?: unknown;
      cooldown?: unknown;
      [field: string]: unknown;
    } = {},
  ) {
    const s = this.get(id);
    const { name, trigger, cron, timeZone, senderIds, task, idField, cooldown } = fields;
    if (trigger != null && trigger !== triggerOf(s)) {
      throw Error('触发方式创建后不能修改');
    }
    const nextName = name != null ? checkName(name) : s.name;
    if (isEventSchedule(s)) {
      if (cron != null || timeZone != null) throw Error('收到外部事件时触发的任务没有定时时间，不能修改 cron 或时区');
      if (senderIds != null) throw Error('只有收到消息时触发的任务能限定发送者');
      const checked = this.checkEvent({
        mode: s.mode,
        task: task ?? s.task,
        idField: idField ?? s.idField,
        cooldown: cooldown ?? s.cooldown,
      });
      s.task = checked.task;
      s.cooldown = checked.cooldown;
      if (checked.idField) s.idField = checked.idField;
      else delete s.idField;
      if (nextName) s.name = nextName;
      this.store.save();
      this.log(s, `自动化任务 ${short(s)} 已修改`);
      return structuredClone(s);
    }
    if (isMessageSchedule(s)) {
      if (cron != null || timeZone != null) {
        throw Error('收到消息时触发的任务没有定时时间，不能修改 cron 或时区');
      }
      const nextTask = task != null ? this.checkTask(task) : s.task;
      const hasSenders = Object.hasOwn(fields, 'senderIds');
      const nextSenders = hasSenders ? normalizeSenderIds(senderIds) : s.senderIds;
      s.task = nextTask;
      if (nextName) s.name = nextName;
      if (nextSenders) s.senderIds = nextSenders;
      else delete s.senderIds;
      this.store.save();
      this.log(s, `自动化任务 ${short(s)} 已修改`);
      return structuredClone(s);
    }
    if (senderIds != null) throw Error('定时触发的任务不能设置限定发送者');
    Object.assign(s, this.check({ cron: cron ?? s.cron, timeZone: timeZone ?? s.timeZone, task: task ?? s.task }), {
      handledUntil: this.now(),
    });
    if (nextName) s.name = nextName;
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 已修改（${s.cron}，${s.timeZone}）`);
    return structuredClone(s);
  }

  pause(id: string) {
    const s = this.get(id);
    s.paused = true;
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 已暂停`);
    return structuredClone(s);
  }

  resume(id: string) {
    const s = this.get(id);
    Object.assign(s, { paused: false, handledUntil: this.now() });
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 已恢复`);
    return structuredClone(s);
  }

  // Deletes schedule id. One with a run under way, or with runs that still hold a session or a workspace, is marked going instead: it is gone
  // from the lists and the commands at once, its run ends in its queue without telling anyone (see retire), and the record goes once its
  // runs released all they held (see release), which a restart goes on with. Deleting the record before would leave the agent of the run
  // running and its workspace on the machine, with nothing left that releases them. A run that is still routed has nothing yet and does not
  // start once it is routed (see startRun).
  remove(id: string) {
    const s = this.get(id);
    if (s.active || s.releasing?.length) {
      s.going = true;
      this.store.save();
      this.#track(enqueue(this.queues, s.id, () => this.#retire(s)));
    } else {
      this.#drop(s);
    }
    this.log(s, `定时任务 ${short(s)} 已删除`);
  }

  // In the queue of schedule s, which was deleted while a run of it held something (see remove): its active run ends, and the record goes
  // when nothing is left to release. An active run without a session is one whose start a restart cut short, whose session the start may
  // have opened without recording it: that session is closed first, as for a run that is interrupted (see interrupt).
  async #retire(s: Schedule) {
    if (s.active && !s.active.session) await this.#closeUnrecordedSessions(s, s.active);
    if (s.active) await this.endRun(s, { outcome: 'failed', reason: deletedReason });
    this.#dropIfReleased(s);
  }

  // Deletes the record of schedule s, which was deleted, once its runs released all they held.
  #dropIfReleased(s: Schedule) {
    if (s.going && !s.active && !s.releasing?.length) this.#drop(s);
  }

  #drop(s: Schedule) {
    this.store.data.schedules = this.store.data.schedules.filter((x) => x !== s);
    this.store.save();
  }

  // Whether schedule s still runs: it is in the records and was not deleted.
  #live(s: Schedule) {
    return this.store.data.schedules.includes(s) && !s.going;
  }

  // Computes the human-readable trigger phrase and next run timestamp for schedule s.
  // Message-triggered tasks have no next run time; cron tasks whose cron or time zone can no longer be parsed return nextRun: null.
  describeSchedule(s: Schedule, now: number): { cronPhrase: string; nextRun: number | null } {
    if (isEventSchedule(s)) return { cronPhrase: '收到外部事件时', nextRun: null };
    if (isMessageSchedule(s)) {
      if (!s.senderIds?.length) return { cronPhrase: '群里其他机器人', nextRun: null };
      const seen = this.binding(s.bindingId)?.seenBots ?? [];
      const names = s.senderIds.map((id) => seen.find((x) => x.id === id)?.name || id);
      return { cronPhrase: '只认 ' + names.join('、'), nextRun: null };
    }
    try {
      const parsed = parseCron(s.cron);
      const nextRun = s.paused ? null : next(parsed, s.timeZone!, Math.max(now, s.handledUntil));
      return { cronPhrase: phrase(parsed), nextRun };
    } catch {
      return { cronPhrase: s.cron ?? '', nextRun: null };
    }
  }

  list(bindingId?: string): Listed[] {
    const now = this.now();
    return this.store.data.schedules
      .filter((s) => !s.going && (!bindingId || s.bindingId === bindingId))
      .map((s) => ({
        ...structuredClone(outer(s)),
        next: this.describeSchedule(s, now).nextRun,
        ...(isEventSchedule(s) && { address: this.address(s), lastEventAt: s.recentEvents?.at(-1)?.at ?? null }),
      }));
  }

  // What the place of each schedule in the graph of sessions follows from (see tasks/graph.ts).
  graphLinks() {
    return this.store.data.schedules.filter((s) => !s.going).map(({ id, createdAt }) => ({ id, createdAt }));
  }

  // Schedules shaped for the console (/api/state): with their runs and recent events, trigger, phrase, next run, active flag, how many
  // messages or events wait, topic title and the address of an event schedule, without their inner fields (see Inner).
  consoleList(): ConsoleSchedule[] {
    const now = this.now();
    return this.store.data.schedules.filter((s) => !s.going).map((s) => this.#consoleView(s, now));
  }

  // The detail of schedule id (see ConsoleScheduleDetail), or nothing when there is none.
  consoleDetail(id: string | null): ConsoleScheduleDetail | undefined {
    const s = this.store.data.schedules.find((x) => x.id === id && !x.going);
    if (!s) return undefined;
    const view = this.#consoleView(s, this.now());
    const opened = this.topics.openedByRuns(s.id);
    const topicsOf = (run: Run): GraphNodeKey[] => {
      const ids = opened.filter((topic) => topic.run === run.n).map((topic) => topic.topicId);
      if (run.topicId && !ids.includes(run.topicId) && this.topics.find(run.topicId)) ids.push(run.topicId);
      return ids.map((topic): GraphNodeKey => `topic:${topic}`);
    };
    return { ...view, name: scheduleName(s), runs: view.runs.map((run) => ({ ...run, topics: topicsOf(run) })) };
  }

  #consoleView(s: Schedule, now: number): ConsoleSchedule {
    const { going, ...rest } = outer(s);
    const { cronPhrase, nextRun } = this.describeSchedule(s, now);
    const waiting = isEventSchedule(s) ? waitingEventIds(s).size : (s.pendingMessages?.length ?? 0);
    return {
      ...structuredClone({ ...rest, runs: s.runs, ...(s.recentEvents && { recentEvents: s.recentEvents }) }),
      trigger: triggerOf(s),
      phrase: cronPhrase,
      next: nextRun,
      active: Boolean(s.active),
      ...(waiting ? { pendingCount: waiting } : {}),
      ...(s.mode === 'into' && {
        topicTitle: (s.topicId && this.topics.find(s.topicId)?.title) ?? null,
      }),
      ...(isEventSchedule(s) && { address: this.address(s) }),
    };
  }

  runs(id: string) {
    return structuredClone(this.get(id).runs);
  }

  // The recent events of schedule id (see ScheduleEvents), oldest first; none for a schedule that is not triggered by events.
  eventsOf(id: string) {
    return structuredClone(this.get(id).recentEvents ?? []);
  }

  get(id: string) {
    const s = this.store.data.schedules.find((x) => x.id === id && !x.going);
    if (!s) throw Error('定时任务不存在');
    return s;
  }

  // Ends the active runs that took too long, also the run of a deleted schedule that a failure left (see retire), and releases again what the
  // runs that are over still hold (see release), then runs what is due in non-paused schedules. Never rejects.
  tick() {
    const now = this.now();
    const tasks: Promise<unknown>[] = [];

    for (const s of this.store.data.schedules) {
      if (s.going) {
        tasks.push(enqueue(this.queues, s.id, () => this.#retire(s)));
        void this.release(s);
        continue;
      }
      if (s.active && (s.active.background || now - s.active.startedAt >= this.runTimeoutMs)) {
        tasks.push(enqueue(this.queues, s.id, () => this.#checkRun(s)));
      }
      void this.release(s);
    }

    for (const s of this.store.data.schedules.filter((x) => !x.paused && !x.going)) {
      // A schedule triggered by messages or events has no time: what came for it waits for a run until it has none active.
      if (isMessageSchedule(s) || isEventSchedule(s)) {
        if (!s.active && (s.pendingMessages?.length || s.pendingEvents?.length)) {
          tasks.push(enqueue(this.queues, s.id, () => this.drainPending(s)));
        }
        continue;
      }
      let due: number | undefined;
      try {
        due = this.due(s, now);
      } catch (e) {
        s.paused = true;
        this.store.save();
        this.log(s, `定时任务 ${short(s)} 的时间无法计算，已暂停：${brief(e)}`, 'error');
        continue;
      }
      if (due != null) {
        tasks.push(enqueue(this.queues, s.id, () => this.fire(s, due!)));
      }
    }

    const done = tasks.map((task) =>
      task.catch((e) => this.store.log('定时任务', `定时任务出错，${brief(e)}`, 'error')),
    );
    return this.#track(Promise.all(done));
  }

  // Delivers a bot message from a bound group to any matching non-paused message-triggered tasks. Messages arriving while a run is active
  // are persisted in pendingMessages so a restart does not lose them and they merge into the next run once the active one ends.
  receiveMessage(bindingId: string, msg: TriggerMessage) {
    const tasks: Promise<unknown>[] = [];
    for (const s of this.store.data.schedules) {
      if (s.bindingId !== bindingId || !isMessageSchedule(s) || s.paused || s.going) continue;
      if (s.senderIds?.length && (!msg.senderId || !s.senderIds.includes(msg.senderId))) continue;
      if (s.seenMessageIds?.includes(msg.messageId)) continue;
      s.seenMessageIds = [...(s.seenMessageIds ?? []), msg.messageId].slice(-seenMessageLimit);
      s.pendingMessages = [...(s.pendingMessages ?? []), msg];
      this.store.save();
      tasks.push(enqueue(this.queues, s.id, () => this.drainPending(s)));
    }
    return Promise.all(tasks);
  }

  // Keeps events, which event schedule s of mode run has for its fallback (see ScheduleEvents), for a run: saved, so that a restart does not
  // lose them, and given to one run with what else waits once no run of s is active, as the messages of a message-triggered schedule are.
  // An event that waits already is not kept twice.
  queueEvents(s: Schedule, events: ExternalEvent[]) {
    const waiting = new Set((s.pendingEvents ?? []).map((e) => e.id));
    const added = events.filter((e) => !waiting.has(e.id));
    if (!added.length) return;
    s.pendingEvents = [...(s.pendingEvents ?? []), ...added];
    this.store.save();
    this.#track(enqueue(this.queues, s.id, () => this.drainPending(s)));
  }

  // Starts one merged run for all messages or events queued on schedule s when it is idle and not paused.
  async drainPending(s: Schedule) {
    if (s.paused || !this.#live(s) || s.active || !(s.pendingMessages?.length || s.pendingEvents?.length)) return;
    const messages = s.pendingMessages;
    const events = s.pendingEvents;
    delete s.pendingMessages;
    delete s.pendingEvents;
    this.store.save();
    const now = this.now();
    try {
      await this.startRun(s, now, now, messages?.length ? { messages } : { events });
    } catch (e) {
      const reason = '运行出错，详见连接日志';
      this.record(s, {
        due: now,
        at: now,
        outcome: 'failed',
        reason,
        endedAt: this.now(),
        ...(messages?.length ? { messageCount: messages.length } : { eventCount: events?.length }),
      });
      this.log(s, `自动化任务 ${short(s)} 运行出错，${brief(e)}`, 'error');
      await this.notifyFailure(s, this.binding(s.bindingId), undefined, now, reason);
    }
  }

  // Triggers an immediate manual run of schedule id. Validation throws synchronously so HTTP callers get 400 immediately; the run itself
  // executes asynchronously on the schedule's queue.
  triggerNow(id: string): Promise<void> {
    const s = this.get(id);
    // A run of an event schedule without an event would not show what the schedule does with one.
    if (isEventSchedule(s)) throw Error('收到外部事件时触发的任务不能立即运行：要试，就往它的接收地址发一个事件');
    const b = this.binding(s.bindingId);
    if (!b) throw Error('会话绑定不存在');
    if (!b.enabled) throw Error('会话绑定已停用');
    if (s.active || this.startingNow.has(s.id)) throw Error('该任务正在运行');
    if (s.mode === 'into') {
      const t = s.topicId ? this.topics.find(s.topicId) : undefined;
      if (!t || !this.topics.takesInput(t)) throw Error('该话题当前没有运行中的 Agent 会话');
    }
    this.startingNow.add(s.id);
    const now = this.now();
    return enqueue(this.queues, s.id, async () => {
      try {
        if (!this.#live(s)) return;
        if (s.mode === 'into') await this.into(s, now, now);
        else await this.startRun(s, now, now, { manual: true });
      } catch (e) {
        const reason = '运行出错，详见连接日志';
        this.record(s, { due: now, at: now, outcome: 'failed', reason, endedAt: this.now(), manual: true });
        this.log(s, `定时任务 ${short(s)} 运行出错，${brief(e)}`, 'error');
        if (s.mode === 'run') {
          await this.notifyFailure(s, this.binding(s.bindingId), undefined, now, reason);
        }
      } finally {
        this.startingNow.delete(s.id);
      }
    });
  }

  // The run of a schedule whose session holds caller's agent (see capabilities/commands.ts), by the session's labels; or nothing. A session
  // that a run closed holds its agent until the agent is closed, and then #activeRun finds no run.
  runOf(caller: Pick<Caller, 'labels'>): ScheduleRun | undefined {
    const labels = caller.labels;
    if (labels?.plugin !== pluginLabel || !labels.schedule || !labels.run) return undefined;
    return { scheduleId: labels.schedule, run: Number(labels.run) };
  }

  // The name of the schedule of run as people read it (see scheduleName); nothing once the schedule is gone.
  nameOf(run: ScheduleRun) {
    const s = this.store.data.schedules.find((x) => x.id === run.scheduleId);
    return s && scheduleName(s);
  }

  // The app of the binding of the schedule whose run a session with labels is, whose owners hear what the machine of the run does (see
  // OutageNotices); nothing for another session, or once the schedule or its binding is gone.
  appOf(labels: Caller['labels']): string | undefined {
    const run = this.runOf({ labels });
    const s = run && this.store.data.schedules.find((x) => x.id === run.scheduleId);
    return s ? this.binding(s.bindingId)?.appId : undefined;
  }

  // norn task bind from the agent of run (see AgentTasks.bind): link hands the run's session and its workspace to a
  // topic (see Topics.takeOver) and resolves to it. All of it runs in the schedule's queue, so that nothing ends the run in between, such as
  // its timeout: while the run is active, link runs, and the run is then done in that topic, which owns the session and the workspace from
  // then on (see endRun). A run that is over, also one whose session is still closing its agent, refuses without calling link, since that
  // agent is about to be closed. Resolves to the topic once the run is handed over.
  handOver<T extends { id: string; title: string }>(
    run: ScheduleRun,
    link: (run: Omit<TakeOver, 'title'>) => Promise<T>,
  ): Promise<T> {
    const handed = enqueue(this.queues, run.scheduleId, async () => {
      const s = this.#active(run);
      const active = s?.active;
      if (!s || !active?.session) throw Error(runOverText);
      const topic = await link({ session: active.session, workspace: this.#workspaceOf(s, active) });
      await this.endRun(s, { outcome: 'done', topicId: topic.id, conclusion: boundConclusion(topic.title) });
      return topic;
    });
    return this.#track(handed);
  }

  // The workspace of active, the active run of schedule s, as a topic that takes the run over keeps it (see TakeOver).
  #workspaceOf(s: Schedule, active: ActiveRun): TakeOver['workspace'] {
    return {
      id: runIdOf(s, active.n),
      machineId: active.machineId,
      agentConfigId: active.agentConfigId,
      ...(active.projectId && { projectId: active.projectId }),
      ...(active.branch && { branch: active.branch }),
      ...(active.cwd && { cwd: active.cwd }),
    };
  }

  // Finds a recent bot message sent by a schedule of bindingId matching any of messageIds.
  findSentMessage(
    bindingId: string,
    messageIds: string[],
  ): { scheduleId: string; messageId: string; text: string } | undefined {
    if (!messageIds.length) return undefined;
    for (const s of this.store.data.schedules) {
      if (s.going || s.bindingId !== bindingId || !s.sent?.length) continue;
      for (let i = s.sent.length - 1; i >= 0; i--) {
        const entry = s.sent[i];
        const messageId = entry.messageIds.find((id) => messageIds.includes(id));
        if (messageId) return { scheduleId: s.id, messageId, text: entry.text };
      }
    }
    return undefined;
  }

  // The schedule whose active run holds caller's agent, or nothing: the caller is held by no run of a schedule, or that run has ended.
  #activeRun(caller: Pick<Caller, 'labels'>): Schedule | undefined {
    const run = this.runOf(caller);
    return run && this.#active(run);
  }

  inDirectChat(caller: Pick<Caller, 'labels'>) {
    const schedule = this.#activeRun(caller);
    return !!schedule && this.binding(schedule.bindingId)?.chatType === 'p2p';
  }

  // Where the agent of caller works while it is the agent of the active run of a schedule (see #activeRun), as AgentKnowledge notes where
  // what the agent writes comes from: the schedule and the run, the project of the run, which is that of its binding when routing chose
  // none, the chat of its binding by id and name, and when a message that triggered the run was sent, as Feishu gave it.
  runPlaceOf(caller: Pick<Caller, 'labels'>): RunPlace | undefined {
    const s = this.#activeRun(caller);
    if (!s?.active) return undefined;
    const b = this.binding(s.bindingId);
    const project = s.active.projectId ?? b?.defaultProjectId;
    const sentAt = new Map<string, number>();
    for (const msg of s.active.triggerMessages ?? []) {
      if (typeof msg.createTime === 'number' && Number.isFinite(msg.createTime))
        sentAt.set(msg.messageId, msg.createTime);
    }
    return {
      schedule: s.id,
      run: s.active.n,
      ...(project && { project }),
      ...(b && { chatId: b.chatId, chatName: b.name }),
      messageTime: (messageId) => sentAt.get(messageId),
    };
  }

  // The schedule whose active run is run, or nothing once that run has ended.
  #active(run: ScheduleRun): Schedule | undefined {
    const s = this.store.data.schedules.find((x) => x.id === run.scheduleId && !x.going);
    return s?.active?.n === run.run ? s : undefined;
  }

  // norn schedule send: posts text as the bot into the bound chat of the active run that holds caller's agent. Only the agent of such a run
  // may send.
  async sendFromRun(caller: Pick<Caller, 'labels'>, rawText: unknown): Promise<{ chat: string; messageIds: string[] }> {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      throw Error('消息正文不能为空');
    }
    const body = rawText.trim();
    if (body.length > promptLimit) {
      throw Error(`消息正文超过 ${promptLimit} 个字符，请缩短后再发送`);
    }
    const s = this.#activeRun(caller);
    if (!s?.active) {
      throw Error(
        '当前 Agent 不是正在运行的独立定时任务：只有在定时任务独立运行时才能用 norn schedule send 往绑定的聊天发消息',
      );
    }
    const b = this.binding(s.bindingId);
    if (!b) throw Error('会话绑定不存在');
    const a = this.app(b.appId);
    const chatMembers = body.includes('@') ? await membersOrNone(this.members(a, b.chatId), this.memberWaitMs) : [];
    // No image of the text is uploaded. They become text before the names become mentions, so that a caption can mention someone too.
    const text = mentionMembers(withoutImages(body), chatMembers);
    const messageIds: string[] = [];
    for await (const id of sendReply({ text }, (card) => this.send(a, b.chatId, { card }))) {
      messageIds.push(id);
    }
    s.sent = [...(s.sent ?? []), { messageIds, text: body, at: this.now() }].slice(-sentHistoryLimit);
    const run = this.findActiveRun(s, s.active);
    if (run) {
      run.sentCount = (run.sentCount ?? 0) + 1;
    }
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 第 ${s.active.n} 次运行已往「${b.name}」发送消息`);
    return { chat: b.name, messageIds };
  }

  due(s: Schedule, now: number) {
    const c = parseCron(s.cron);
    const first = next(c, s.timeZone!, s.handledUntil);
    if (first == null || first > now) return;
    const latest = previous(c, s.timeZone!, now + 1)!;
    const late = now - latest > graceMs;
    s.handledUntil = latest;
    if (late || first < latest) {
      const last = late ? latest : previous(c, s.timeZone!, latest)!;
      this.record(s, { due: first, ...(last > first && { last }), at: now, outcome: 'missed', reason: missedReason });
    } else {
      this.store.save();
    }
    return late ? undefined : latest;
  }

  async fire(s: Schedule, due: number) {
    if (s.paused || !this.#live(s)) return;
    const at = this.now();
    try {
      await (s.mode === 'into' ? this.into(s, due, at) : this.startRun(s, due, at));
    } catch (e) {
      const reason = '运行出错，详见连接日志';
      this.record(s, { due, at, outcome: 'failed', reason, endedAt: this.now() });
      this.log(s, `定时任务 ${short(s)} 运行出错，${brief(e)}`, 'error');
      if (s.mode === 'run') {
        await this.notifyFailure(s, this.binding(s.bindingId), undefined, due, reason);
      }
    }
  }

  // Starts a topic-less run (mode run) for schedule s. Each run is routed like a new topic, with the task as its text (see routeTask): the
  // project of the binding, or in a direct chat the one the model picks, and the agent configuration that the model picks among those that
  // can run it now, or the one that the binding fixes. A schedule counts as the owner's, so every configuration is a candidate. A run that
  // no configuration can run fails with the reason, and the owner is told (see recordStartFailure). A schedule deleted while its run is
  // routed starts no run.
  //
  // The run is recorded as active first. Then the capability layer prepares its agent in the run's workspace (see AgentSpecs.agentSpec), and
  // the run's session is opened, subscribed to under the run's name and given the task as its input. The session is recorded once all of
  // that is done, so a run that a restart finds without one lost its start (see continueAfterRestart). A failure at any step ends the run
  // with its reason, and what was made is released (see endRun).
  async startRun(s: Schedule, due: number, at: number, options: RunOptions = {}) {
    const b = this.binding(s.bindingId);
    if (!b) {
      s.paused = true;
      this.record(s, { due, at, outcome: 'skipped', reason: unboundReason });
      this.log(s, `定时任务 ${short(s)} 的会话绑定已移除，已暂停`);
      return;
    }
    await this.#checkRun(s);
    if (s.active) {
      this.record(s, { due, at, outcome: 'skipped', reason: busyReason });
      return;
    }

    const n = s.count + 1;
    let routed: Routed | undefined;
    let routingFailure: Error | undefined;
    try {
      routed = await routeTask({
        store: this.store,
        askModel: this.askModel,
        label: b.name,
        fixedConfigId: b.agentConfigId,
        task: withoutAttachments(s.task),
        projectId: b.defaultProjectId,
        candidates: startableConfigs(this.store.data, this.online, {
          members: false,
          fixedConfigId: b.agentConfigId,
          unattended: true,
        }),
        workspace: runIdOf(s, n),
        workspaces: this.workspaces,
        randomPrefix: 'schedule',
      });
    } catch (e) {
      routingFailure = e;
    }
    // A schedule deleted while the run was routed had no active run that would end it (see remove): the run does not start, and nobody is
    // told of it. The branch that routing reserved for it is free again, since nothing was prepared on it.
    if (!this.#live(s)) {
      if (routed) await this.agents.releaseWorkspace(runIdOf(s, n));
      return;
    }
    if (!routed) {
      await this.recordStartFailure(s, b, n, due, at, `Agent 启动失败：${brief(routingFailure)}`, options);
      return;
    }
    const { project, branch, config } = routed;
    const runId = runIdOf(s, n);
    // The session's title is what the console lists the run by, so it names the schedule as people read it.
    const title = `定时任务「${scheduleName(s)}」 · 第 ${n} 次`;

    s.count = n;
    this.record(s, {
      due,
      at,
      outcome: 'running',
      n,
      ...(options.messages?.length ? { messageCount: options.messages.length } : {}),
      ...(options.events?.length ? { eventCount: options.events.length } : {}),
      ...(options.manual ? { manual: true } : {}),
    });
    const active: ActiveRun = {
      n,
      due,
      at,
      startedAt: this.now(),
      machineId: config.machineId,
      agentConfigId: config.id,
      ...(project && { projectId: project.id }),
      ...(branch && { branch }),
      ...(options.messages?.length && {
        triggerMessages: options.messages.map((msg) => ({
          messageId: msg.messageId,
          ...(msg.senderId && { senderId: msg.senderId }),
          ...(msg.senderName && { senderName: msg.senderName }),
          ...(typeof msg.createTime === 'number' && { createTime: msg.createTime }),
        })),
      }),
    };
    s.active = active;
    this.store.save();

    let session: string;
    try {
      const placement = { project: project?.id, branch, workspace: runId, title, group: groupLabel(b) };
      const spec = await this.agents.agentSpec(config, placement);
      active.cwd = spec.start.cwd;
      this.store.save();
      const labels = { plugin: pluginLabel, schedule: s.id, run: String(n) };
      ({ session } = await this.sessions.open({ title, labels, agent: spec }));
    } catch (e) {
      // A machine that is offline says so itself, in words that name it.
      const offline = e.code === 'client_offline' || e.code === 'machine_offline';
      this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行启动失败，${brief(e)}`, 'error');
      await this.endRun(s, { outcome: 'failed', reason: offline ? brief(e) : `Agent 启动失败：${brief(e)}` });
      return;
    }
    try {
      await this.sessions.subscribe(session, { external: runId }, consumedTypes);
      await this.sessions.send(session, { id: runId, text: runPrompt(s, b, n, due, options) });
    } catch (e) {
      active.session = session;
      this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行的任务没有发给 Agent，${brief(e)}`, 'error');
      await this.endRun(s, { outcome: 'failed', reason: promptFailedReason });
      return;
    }
    active.session = session;
    this.store.save();
    this.#read(s);
    this.log(s, `定时任务 ${short(s)} 第 ${n} 次独立运行已启动，${chosenConfigText(config, routed.choice)}`);
  }

  // In the queue of schedule s, after a restart of the control plane (see start): a schedule that was deleted goes on going (see retire); an
  // active run with a session reads its events on from where it got (see read); an active run without one fails as interrupted, since its
  // start is lost (see interrupt).
  async continueAfterRestart(s: Schedule) {
    if (s.going) await this.#retire(s);
    else if (s.active?.session) this.#read(s);
    else if (s.active) await this.interrupt(s);
  }

  // A run whose start a restart of the control plane cut short: the session that its start may have opened is closed, and the run fails as
  // interrupted, which releases its workspace and tells the owners.
  async interrupt(s: Schedule) {
    await this.#closeUnrecordedSessions(s, s.active!);
    await this.endRun(s, { outcome: 'failed', reason: runInterruptedReason });
  }

  // Closes the sessions that the start of the active run active of schedule s opened, found by their labels, for a run that a restart found
  // before it recorded its session: nothing else would close them.
  async #closeUnrecordedSessions(s: Schedule, active: ActiveRun) {
    const labels = { plugin: pluginLabel, schedule: s.id, run: String(active.n) };
    for (const { session } of await this.sessions.list({ labels, open: true })) {
      await this.sessions
        .close(session)
        .catch((e) => this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行未能结束会话，${brief(e)}`, 'error'));
    }
  }

  // Has the session layer read the events of the session of the active run of schedule s for the run, which handles each in the schedule's
  // queue (see handle), until the run is over (see endRun). The session layer keeps how far the run got, and gives an event again when its
  // handling failed (see Sessions.consume).
  #read(s: Schedule) {
    const active = s.active;
    if (this.#stopped || !active?.session || this.#readings.has(s.id)) return;
    const handle = (event: SessionEvent) =>
      this.#track(enqueue(this.queues, s.id, () => this.handle(s, active, event)));
    this.#readings.set(s.id, this.sessions.consume(runIdOf(s, active.n), handle));
  }

  // In the queue of schedule s: what an event of the session of its active run active means for the run, saved. An event that comes after
  // the run is over changes nothing, and one that comes again after a restart finds the run as the event left it.
  async handle(s: Schedule, active: ActiveRun, event: SessionEvent) {
    if (s.active !== active || event.session !== active.session) return;
    switch (event.type) {
      case 'ended':
        // The report does not stop the agent, which writes its final reply after it: it counts when the turn ends, and a later report
        // replaces it. The report of the turn that left background work stays as it is while the run waits on that work, unless the agent
        // got another input after a denied request (see followRun), whose turn reports like the first one.
        if (!active.background || active.denials?.input)
          active.report = { outcome: event.achieved ? 'achieved' : 'dropped', reason: event.summary };
        break;
      case 'closed':
        // Only the run closes its session, once it is over: a session that closes under a run that is not over was closed by someone else,
        // and the run reports that as an unexpected exit of its agent.
        await this.endRun(s, { outcome: 'failed', reason: runExitedReason });
        return;
      default: {
        const input = runIdOf(s, active.n);
        if (event.type === 'turn.ended' && event.error && runTurn(active, input, event))
          return this.endRun(s, {
            outcome: 'failed',
            reason: event.error.message,
            publicReason: errorCategory(event.error.category),
            conclusion: active.background?.original,
          });
        const end = await followRun(active, event, {
          sessions: this.sessions,
          input,
          deadline: active.startedAt + this.runTimeoutMs,
          replyLimit: conclusionLimit,
          save: () => this.store.save(),
          log: (line, level) => this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行${line}`, level),
        });
        if (!end) break;
        if ('conclusion' in end) return this.finishRun(s, active, end.conclusion);
        const reason = failedReasons[end.failed];
        if (reason) return this.endRun(s, { outcome: 'failed', reason });
      }
    }
    this.store.save();
  }

  async finishRun(s: Schedule, active: ActiveRun, { reply, note, unconfirmed }: Conclusion) {
    const result = settledBy(active.report);
    if (unconfirmed) result.reason = active.report ? result.reason + '（最终回复无法确认）' : '无法确认是否完成';
    else if (note) result.reason += '（' + note + '）';
    await this.endRun(s, { ...result, conclusion: reply });
  }

  // A continuation has no input to fail when the process exits. Check for that exit before applying the deadline.
  async #checkRun(s: Schedule) {
    const active = s.active;
    if (
      active?.background &&
      !active.denials?.input &&
      active.session &&
      this.sessions.suspendedAndDrained(active.session, runIdOf(s, active.n))
    ) {
      return this.endRun(s, { outcome: 'failed', reason: runExitedReason, conclusion: active.background.original });
    }
    if (s.active && this.now() - s.active.startedAt >= this.runTimeoutMs) {
      if (s.active.background) return this.finishRun(s, s.active, backgroundFallback(s.active.background, 'timeout'));
      await this.endRun(s, { outcome: 'failed', reason: runTimeoutReason });
    }
  }

  // In the queue of schedule s: its active run is over as ending says. One save records the end in the history, ends the active run and
  // records what the run still holds as releasing, so that a restart before it is released goes on with it: its session, and its workspace
  // unless the run went to a topic, whose agent goes on working there. The workspace is released also when the run never got its directory:
  // its preparation may be under way on the machine, or routing reserved its branch (see AgentSpecs.releaseWorkspace). The run stops reading
  // its session. After notifying the owners of any failure, release retires the consumer along with the other resources.
  // The run does not wait for release. The messages that came during the run start the next one
  // afterwards, in the schedule's queue, so that what ends a run, such as the agent's norn task bind, need not wait for the next run to
  // start.
  async endRun(s: Schedule, { outcome, reason, publicReason, conclusion, topicId }: Ending) {
    const active = s.active;
    if (!active) return;
    const run = this.findActiveRun(s, active);
    if (run) {
      Object.assign(run, {
        outcome,
        endedAt: this.now(),
        ...(reason && { reason }),
        ...(publicReason && { publicReason }),
        ...(active.background?.original && { originalConclusion: active.background.original }),
        ...(conclusion && { conclusion }),
        ...(topicId && { topicId }),
      });
    }
    delete s.active;
    this.#readings.get(s.id)?.();
    this.#readings.delete(s.id);
    const handedOver = topicId !== undefined;
    // Even a handover has a reader to retire. Save that obligation with the
    // outcome, without taking the session or workspace back from the topic.
    const releasing: ReleasingRun = { n: active.n, machineId: active.machineId };
    if (!handedOver) {
      if (active.session) releasing.session = active.session;
      releasing.workspace = {
        ...(active.projectId && { projectId: active.projectId }),
        ...(active.branch && { branch: active.branch }),
      };
    }
    s.releasing = [...(s.releasing ?? []), releasing];
    this.store.save();
    if (outcome === 'done') {
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次独立运行已完成${handedOver ? `，${conclusion}` : ''}`);
    } else {
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次独立运行失败：${reason}`, 'error');
      if (!s.going) await this.notifyFailure(s, this.binding(s.bindingId), active.n, active.due, reason!);
    }
    void this.release(s);
    if (s.pendingMessages?.length || s.pendingEvents?.length)
      this.#track(enqueue(this.queues, s.id, () => this.drainPending(s)));
  }

  // Starts releasing what the runs of schedule s that are over still hold, each run on its own (see releaseRun) and outside the schedule's
  // queue, so that a release that takes long, such as the removal of a workspace on a machine that is slow to answer, holds up neither the
  // events of the active run nor a hand-over, nor the release of the other runs. A run whose release is under way, or that waits to be tried
  // again (see failedRelease), is left as it is, and so is everything once the schedules stopped. What is left is tried again by the next
  // tick, or after a restart. Resolves once the releases that it started are done; never rejects.
  release(s: Schedule) {
    if (this.#stopped) return Promise.resolve();
    const now = this.now();
    const due = (s.releasing ?? []).filter(
      (entry) => !this.#releasesUnderWay.has(entry) && (this.#retries.get(entry)?.at ?? now) <= now,
    );
    return this.#track(Promise.all(due.map((entry) => this.#releaseRun(s, entry))));
  }

  // Releases run entry of schedule s as far as it can now (see released); a run that holds nothing any more leaves releasing.
  async #releaseRun(s: Schedule, entry: ReleasingRun) {
    this.#releasesUnderWay.add(entry);
    try {
      if (!(await this.#released(s, entry))) return;
      s.releasing = s.releasing?.filter((x) => x !== entry);
      if (!s.releasing?.length) delete s.releasing;
      this.store.save();
      this.#dropIfReleased(s);
    } catch (e) {
      this.#failedRelease(s, entry, e);
    } finally {
      this.#releasesUnderWay.delete(entry);
    }
  }

  // Releases what run entry of schedule s still holds, and resolves to whether it holds nothing any more. The session goes first: closing it
  // closes the agent (see Sessions.close), also when the machine is offline, where the session layer closes the agent once the machine is
  // back. Then the workspace is released (see AgentSpecs.releaseWorkspace); a workspace is never removed while its session is open. A
  // release that has to wait for its machine to be enabled and online leaves the run holding the workspace, without a failure. A workspace
  // with changes that are not committed stays where it is, and the run no longer holds it: removing it again would not remove it either,
  // while someone may still want those changes (see removeWorkspace in link.ts). Rejects when a step fails.
  async #released(s: Schedule, entry: ReleasingRun) {
    if (entry.session) {
      try {
        await this.sessions.close(entry.session);
      } catch (e) {
        if (e.code !== 'session_not_found') throw e;
      }
      delete entry.session;
      this.store.save();
    }
    await this.sessions.forget(runIdOf(s, entry.n));
    if (entry.workspace) {
      try {
        await this.agents.releaseWorkspace(runIdOf(s, entry.n));
      } catch (e) {
        if (e.code === 'machine_offline') return false;
        if (e.code !== 'uncommitted_changes') throw e;
        this.log(s, `定时任务 ${short(s)} 第 ${entry.n} 次运行保留了工作目录，${brief(e)}`);
      }
      delete entry.workspace;
      this.store.save();
    }
    return true;
  }

  // The release of run entry of schedule s failed with e: it is tried again after a wait that doubles with each failure (see
  // releaseRetryMs). Only the first failure is logged, so that a machine that keeps failing the release does not fill the log.
  #failedRelease(s: Schedule, entry: ReleasingRun, e: Error) {
    const last = this.#retries.get(entry);
    const waitMs = last ? Math.min(last.waitMs * 2, releaseRetryMs.max) : releaseRetryMs.first;
    this.#retries.set(entry, { at: this.now() + waitMs, waitMs });
    if (last) return;
    const what = entry.session ? '结束会话' : '清理订阅或工作目录';
    this.log(s, `定时任务 ${short(s)} 第 ${entry.n} 次运行未能${what}，${brief(e)}，之后会再试`, 'error');
  }

  #track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }

  async recordStartFailure(
    s: Schedule,
    b: Binding,
    n: number,
    due: number,
    at: number,
    reason: string,
    options: RunOptions = {},
  ) {
    s.count = n;
    this.record(s, {
      due,
      at,
      outcome: 'failed',
      n,
      reason,
      endedAt: this.now(),
      ...(options.messages?.length ? { messageCount: options.messages.length } : {}),
      ...(options.events?.length ? { eventCount: options.events.length } : {}),
      ...(options.manual ? { manual: true } : {}),
    });
    this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行失败，${reason}`, 'error');
    await this.notifyFailure(s, b, n, due, reason);
  }

  // Notifies the owners of the app of binding b of a failed run of schedule s with a card (see failureCard and notifyOwners).
  async notifyFailure(s: Schedule, b: Binding | undefined, n: number | undefined, due: number, reason: string) {
    if (!b) return;
    const card = failureCard({
      name: scheduleName(s),
      trigger: triggerOf(s),
      phrase: this.describeSchedule(s, due).cronPhrase,
      task: s.task,
      chat: b.name,
      n,
      time: runTimeText(s, due),
      reason,
    });
    await this.#notifyOwners(s, b, card, { what: '运行失败', reason });
  }

  // Notifies the owners of the app of event schedule s that events of it were not handed over at time at, for reason, with a card (see
  // undeliveredCard and notifyOwners).
  async notifyUndelivered(s: Schedule, at: number, reason: string) {
    const b = this.binding(s.bindingId);
    if (!b) return;
    const card = undeliveredCard({
      name: scheduleName(s),
      task: s.task,
      chat: b.name,
      time: runTimeText(s, at),
      reason,
    });
    await this.#notifyOwners(s, b, card, { what: '的外部事件没有交出去', reason });
  }

  // Sends card about schedule s, of binding b, to the owners of the app of b in their direct chats with its bot (see ownerChats), and never
  // in a group, whose people must not read what went wrong. A notice that Feishu refuses, as for an owner outside the availability of the
  // app, is logged and goes nowhere else. Schedules keeps notices by topic even after schedule removal, so that a reply to one in a direct
  // chat without a binding reaches it (see Topics.handleUnbound). what says what went wrong in the log, and reason why.
  async #notifyOwners(s: Schedule, b: Binding, card: object, { what, reason }: { what: string; reason: string }) {
    let a: App;
    try {
      a = this.app(b.appId);
    } catch (e) {
      this.log(s, `定时任务 ${short(s)} ${what}，但未能通知所有者，${brief(e)}：${reason}`, 'error');
      return;
    }
    const chats = this.store.ownerChats(a);
    if (!chats.length) this.log(s, `定时任务 ${short(s)} ${what}，但应用没有所有者，未能通知：${reason}`, 'error');
    // The topic that a notice about s belongs to: the topic that it goes into, else the one whose agent submitted it; none for a schedule
    // that was made through the interface.
    const topicId = s.topicId ?? s.createdBy.topicId;
    for (const to of chats) {
      try {
        const id = await this.send(a, to, { card });
        if (topicId) this.store.routing.keepNotice(topicId, id);
      } catch (e) {
        this.log(s, `定时任务 ${short(s)} 的通知未能发给所有者（${what}），${brief(e)}`, 'error');
      }
    }
  }

  // Mode into: the card of the run goes into the thread of the topic (see Topics.post), and the task goes to the topic as a message of a
  // person would (see Topics.promptRun): it reaches the agent at once, also into a turn under way; an agent that sat idle long enough to exit starts again on its
  // conversation, and a topic that ended but starts again for a message, as one that aged out, opens again with it. A topic that takes no
  // message any more pauses the schedule (see ended), and an agent that waits for the owner skips the run. A schedule into the resident
  // agent, which Bridge took before it refused them (see checkInto), is paused too.
  async into(s: Schedule, due: number, at: number) {
    const t = s.topicId ? this.topics.find(s.topicId) : undefined;
    if (t && this.store.isResident(t.id)) return this.pauseResidentInto(s, { due, at });
    if (!t || !this.binding(t.bindingId) || !this.topics.takesInput(t)) return this.ended(s, t, { due, at });
    const session = await this.topics.sessionOf(t);
    if (session && waitsOnAgent(session)) return this.record(s, { due, at, outcome: 'skipped', reason: blockedReason });
    if (session?.status === 'stuck') return this.record(s, { due, at, outcome: 'skipped', reason: machineReason });
    const n = s.count + 1;
    const shown = {
      name: scheduleName(s),
      n,
      phrase: this.describeSchedule(s, due).cronPhrase,
      time: runTimeText(s, due),
      task: s.task,
    };
    let card: string;
    try {
      card = await this.topics.post(t, { card: runCard(shown) });
    } catch (e) {
      this.record(s, { due, at, outcome: 'failed', reason: '未能在话题里发出这次运行的消息' });
      this.log(s, `定时任务 ${short(s)} 未能发出运行的消息，${brief(e)}`, 'error');
      return;
    }
    s.count = n;
    const run = this.record(s, { due, at, outcome: 'started', n, topicId: t.id });
    try {
      await this.topics.promptRun(t, { messageId: card, content: s.task });
    } catch (e) {
      this.log(s, `定时任务 ${short(s)} 的任务没有发给 Agent，${brief(e)}`, 'error');
      this.failRun(run, '任务没有发给 Agent');
    }
  }

  async ended(s: Schedule, t: Topic | undefined, run: { due: number; at: number }) {
    s.paused = true;
    this.record(s, { ...run, outcome: 'skipped', reason: endedReason });
    this.log(s, `定时任务 ${short(s)} 所在的话题没有运行中的 Agent 会话，已暂停`);
    if (t) await this.topics.notify(t, `定时任务「${scheduleName(s)}」已暂停：该话题当前没有运行中的 Agent 会话`);
  }

  // Pauses schedule s, which goes into a session of the resident agent (see residentIntoReason), and records run as skipped with the reason.
  pauseResidentInto(s: Schedule, run: { due: number; at: number }) {
    s.paused = true;
    this.record(s, { ...run, outcome: 'skipped', reason: residentIntoReason });
    this.log(s, `定时任务 ${short(s)} 投进的是常驻 Agent 的会话，已暂停：${residentIntoReason}`);
  }

  findActiveRun(s: Schedule, active: ActiveRun): Run | undefined {
    for (let i = s.runs.length - 1; i >= 0; i--) {
      const r = s.runs[i];
      if (r.n === active.n && r.due === active.due) return r;
    }
    return undefined;
  }

  record(s: Schedule, run: Run) {
    s.runs = [...s.runs, run].slice(-historyLimit);
    this.store.save();
    return run;
  }

  failRun(run: Run, reason: string) {
    Object.assign(run, { outcome: 'failed', reason, endedAt: this.now() });
    this.store.save();
  }

  binding(id: unknown) {
    return typeof id === 'string' ? this.store.binding(id) : undefined;
  }

  log(s: Schedule, text: string, level?: 'info' | 'error') {
    const b = this.binding(s.bindingId);
    this.store.log('定时任务', (b ? b.name + '：' : '') + text, level);
  }
}
