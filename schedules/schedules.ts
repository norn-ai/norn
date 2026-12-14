import { uuid, enqueue, publicText } from '../store/core.ts';
import { parseCron, zone, next, previous, when, phrase } from './cron.ts';
import { notice, replyCards } from '../feishu/message-cards.ts';
import { clip } from '../feishu/request-cards.ts';
import { promptLimit } from '../feishu/platform.ts';
import { mentionMembers, membersOrNone, defaultMemberWaitMs } from '../feishu/mentions.ts';
import { startAgentSession } from '../topics/agent-start.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import type { LaunchKnowledgeBase } from '../capabilities/agent-spec.ts';
import { startableConfigs, chosenConfigText } from '../topics/agent-configs.ts';
import { ownerChats } from '../topics/owner-chat.ts';
import {
  blockedReason as runBlockedReason,
  closeAgentQuietly,
  conclusionLimit,
  exitedReason as runExitedReason,
  finalReply,
  removeTemporaryWorkspace,
} from '../topics/independent-run.ts';
import { SteadyWatch, claimedAgent, confirmedGone, turnEnded, waits } from '../machines/agent-state.ts';
import type { Store, Operations } from '../store/core.ts';
import type { Owner } from '../sessions/owners.ts';
import type {
  ActiveRun,
  App,
  Binding,
  Kind,
  Machine,
  Mode,
  Project,
  Run,
  RunReport,
  Schedule,
  Topic,
  TriggerKind,
  TriggerMessage,
} from '../store/state.ts';
import type { Outcome } from '../tasks/task-types.ts';
import type { Routed } from '../capabilities/task-routing.ts';
import type { ConsoleSchedule } from '../server/console-state.ts';
import type { Topics } from '../topics/topics.ts';
import type { Lifecycle } from '../topics/lifecycle.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { AskModel } from '../topics/model.ts';

// Schedules: besides a person's message, the other way that work reaches the agents of a binding. At each time of its cron expression in
// its time zone (see cron.ts) a schedule either runs a fresh agent without a Feishu topic (mode run: Bridge follows the agent to the end
// of its turn, records its final reply as the run's conclusion, closes the agent and cleans up its temporary workspace; the agent posts to
// the bound chat only when it calls norn schedule send, and says with norn task end whether the job was done, which alone decides whether
// the run is done or failed) or gives its task to the agent of one topic of the binding (mode into).
export const modes: Record<Mode, string> = { run: '独立运行', into: '发进话题' };

// Whether v names a mode: a string that is the name of a property of modes.
export const isMode = (v: unknown): v is Mode => typeof v === 'string' && Object.hasOwn(modes, v);

// Whether v names a trigger kind: cron (default on legacy schedules) or message.
export const isTriggerKind = (v: unknown): v is TriggerKind => v === 'cron' || v === 'message';
export const triggerOf = (s: Pick<Schedule, 'trigger'>): TriggerKind => (s.trigger === 'message' ? 'message' : 'cron');
export const isMessageSchedule = (s: Pick<Schedule, 'trigger'>): boolean => s.trigger === 'message';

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
const historyLimit = 20;
const sentHistoryLimit = 50;
// How many notices to the owners a topic keeps, to know a reply to one of them (see Schedules.notifyFailure).
const noticesKept = 50;
const seenMessageLimit = 200;
const triggerMessageContentLimit = 4000;

// What cards and logs call schedule s: the first 8 characters of its id, which norn schedule also takes.
export const short = (s: { id: string }) => s.id.slice(0, 8);

const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);

const busyReason = '上一次运行还没有结束';
const blockedReason = 'Agent 在等确认，这一次没有发';
const runTimeoutReason = '运行超过 30 分钟超时，已中止';
const runInterruptedReason = 'Bridge 重启时 Agent 启动未完成';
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

// How a topic-less run whose turn ended ends, by the latest report of its agent: done with the result that the agent wrote when it reported
// the job achieved, failed with the agent's reason when it reported it dropped, and failed with unreportedReason when it reported nothing.
function settledBy(report: RunReport | undefined): { outcome: 'done' | 'failed'; reason: string } {
  if (!report) return { outcome: 'failed', reason: unreportedReason };
  if (report.outcome === 'achieved') return { outcome: 'done', reason: report.reason };
  return { outcome: 'failed', reason: droppedReason(report.reason) };
}

const localTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const runTimeText = (s: Schedule, due: number) => when(due, s.timeZone ?? localTimeZone());

// The card of run n of schedule s in mode into, due at due: which schedule, which run, when, and its task.
const runCard = (s: Schedule, n: number, due: number) => ({
  card: notice(`定时任务 ${short(s)} · 第 ${n} 次运行 · ${runTimeText(s, due)}\n${clip(s.task, 300)}`),
});

type RunOptions = { messages?: TriggerMessage[]; manual?: boolean };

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

// The prompt given to the agent of a topic-less run (mode run).
function runPrompt(s: Schedule, b: Binding, n: number, due: number, options: RunOptions = {}): string {
  const header = options.manual
    ? `[${isMessageSchedule(s) ? '自动化任务' : '定时任务'} ${short(s)} · 第 ${n} 次运行 · 手动立即运行]`
    : options.messages?.length
      ? `[自动化任务 ${short(s)} · 第 ${n} 次运行 · 收到 ${options.messages.length} 条消息]`
      : `[定时任务 ${short(s)} · 第 ${n} 次运行 · ${runTimeText(s, due)}]`;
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
  ].join('\n');
}

// A schedule as list returns it: without its runs, active state, sent buffer or message queue, with the time of its next run.
export type Listed = Omit<Schedule, 'runs' | 'active' | 'sent' | 'pendingMessages' | 'seenMessageIds'> & {
  next: number | null;
};

// A schedule as add takes it, every field still to be checked.
type Asked = {
  bindingId: unknown;
  mode: unknown;
  topicId?: unknown;
  trigger?: unknown;
  cron?: unknown;
  timeZone?: unknown;
  senderIds?: unknown;
  task: unknown;
  createdBy?: Record<string, unknown>;
};

type Deps = {
  topics: Pick<Topics, 'queue' | 'prompt' | 'notify' | 'post' | 'topicOfAgent'>;
  lifecycle: Pick<Lifecycle, 'alive' | 'continuable' | 'comesBack'>;
  runtime: MachineRuntime;
  askModel: AskModel;
  prepareWorkspace: Operations['prepareWorkspace'];
  removeWorkspace: Operations['removeWorkspace'];
  prepareLaunch: Operations['prepareLaunch'];
  placeSkills: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject?: (project: Project | undefined) => LaunchKnowledgeBase[];
  machine: (id: string) => Machine;
  online: (m: Machine) => boolean;
  app: (id: string) => App;
  send: Platforms['send'];
  members: Platforms['members'];
  now?: () => number;
  every?: number;
  runTimeoutMs?: number;
  memberWaitMs?: number;
};

export class Schedules {
  declare store: Store;
  declare topics: Deps['topics'];
  declare lifecycle: Deps['lifecycle'];
  declare runtime: MachineRuntime;
  declare askModel: AskModel;
  declare prepareWorkspace: Operations['prepareWorkspace'];
  declare removeWorkspace: Operations['removeWorkspace'];
  declare prepareLaunch: Operations['prepareLaunch'];
  declare placeSkills: Deps['placeSkills'];
  declare knowledgeForProject: Deps['knowledgeForProject'];
  declare machine: Deps['machine'];
  declare online: Deps['online'];
  declare app: Deps['app'];
  declare send: Platforms['send'];
  declare members: Deps['members'];
  declare now: () => number;
  declare every: number;
  declare runTimeoutMs: number;
  declare memberWaitMs: number;
  declare queues: Map<string, Promise<unknown>>;
  declare blocked: SteadyWatch;
  declare startingNow: Set<string>;
  declare timer: NodeJS.Timeout | null;

  constructor(
    store: Store,
    {
      topics,
      lifecycle,
      runtime,
      askModel,
      prepareWorkspace,
      removeWorkspace,
      prepareLaunch,
      placeSkills,
      knowledgeForProject,
      machine,
      online,
      app,
      send,
      members,
      now = Date.now,
      every = 10000,
      runTimeoutMs = defaultRunTimeoutMs,
      memberWaitMs = defaultMemberWaitMs,
    }: Deps,
  ) {
    this.store = store;
    this.topics = topics;
    this.lifecycle = lifecycle;
    this.runtime = runtime;
    this.askModel = askModel;
    this.prepareWorkspace = prepareWorkspace;
    this.removeWorkspace = removeWorkspace;
    this.prepareLaunch = prepareLaunch;
    this.placeSkills = placeSkills;
    this.knowledgeForProject = knowledgeForProject;
    this.machine = machine;
    this.online = online;
    this.app = app;
    this.send = send;
    this.members = members;
    this.now = now;
    this.every = every;
    this.runTimeoutMs = runTimeoutMs;
    this.memberWaitMs = memberWaitMs;
    this.queues = new Map();
    this.blocked = new SteadyWatch();
    this.startingNow = new Set();
    this.timer = null;

    // A start interrupted by a restart cannot be resumed; mark it failed and notify the owner.
    const interrupted = store.data.schedules.filter((s) => s.active?.state === 'starting');
    for (const s of interrupted) {
      const active = s.active!;
      const run = this.findActiveRun(s, active);
      delete s.active;
      if (run) {
        run.outcome = 'failed';
        run.reason = runInterruptedReason;
        run.endedAt = this.now();
      }
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行在 Bridge 重启时启动未完成，已标记失败`, 'error');
      void this.notifyFailure(s, this.binding(s.bindingId), active.n, active.due, runInterruptedReason);
    }
    if (interrupted.length) store.save();
  }

  start() {
    this.timer ??= setInterval(() => this.tick(), this.every);
  }

  stop() {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  add({ bindingId, mode, topicId, trigger, cron, timeZone, senderIds, task, createdBy }: Asked) {
    const b = this.binding(bindingId);
    if (!b) throw Error('会话绑定不存在');
    if (trigger != null && !isTriggerKind(trigger)) {
      throw Error('触发方式无效，应为 cron 或 message');
    }
    const resolvedTrigger: TriggerKind = trigger ?? 'cron';
    if (!isMode(mode)) throw Error('模式无效，应为 run 或 into');

    const now = this.now();
    const author: Schedule['createdBy'] = {
      ...(typeof createdBy?.topicId === 'string' && { topicId: createdBy.topicId }),
      ...(typeof createdBy?.openId === 'string' && { openId: createdBy.openId }),
      ...(createdBy?.api === true && { api: true as const }),
    };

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
    const topic = mode === 'into' ? this.store.data.topics.find((t) => t.id === topicId && t.bindingId === b.id) : null;
    if (mode === 'into') this.checkInto(topic);
    const s: Schedule = {
      id: uuid(),
      bindingId: b.id,
      mode,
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

  // Throws when topic, the topic of a schedule of mode into that the binding has (none when it has no such topic), cannot take one: it is a
  // session of the resident agent (see residentIntoReason), it runs in the background, where a run would have no thread for its card (see
  // Topic.background), or its agent session has ended, so that the schedule would never run.
  checkInto(topic: Topic | null | undefined) {
    if (!topic) throw Error('话题不存在');
    if (topic.resident) throw Error(residentIntoReason);
    if (topic.background) throw Error('后台的话题没有飞书线程，不能添加发进它的定时任务');
    if (topic.state !== 'ready') throw Error('该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务');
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

  update(
    id: string,
    fields: {
      trigger?: unknown;
      cron?: unknown;
      timeZone?: unknown;
      senderIds?: unknown;
      task?: unknown;
      [field: string]: unknown;
    } = {},
  ) {
    const s = this.get(id);
    const { trigger, cron, timeZone, senderIds, task } = fields;
    if (trigger != null && trigger !== triggerOf(s)) {
      throw Error('触发方式创建后不能修改');
    }
    if (isMessageSchedule(s)) {
      if (cron != null || timeZone != null) {
        throw Error('收到消息时触发的任务没有定时时间，不能修改 cron 或时区');
      }
      const nextTask = task != null ? this.checkTask(task) : s.task;
      const hasSenders = Object.hasOwn(fields, 'senderIds');
      const nextSenders = hasSenders ? normalizeSenderIds(senderIds) : s.senderIds;
      s.task = nextTask;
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

  remove(id: string) {
    const s = this.get(id);
    this.store.data.schedules = this.store.data.schedules.filter((x) => x !== s);
    this.blocked.forget(s.id);
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 已删除`);
  }

  // Computes the human-readable trigger phrase and next run timestamp for schedule s.
  // Message-triggered tasks have no next run time; cron tasks whose cron or time zone can no longer be parsed return nextRun: null.
  describeSchedule(s: Schedule, now: number): { cronPhrase: string; nextRun: number | null } {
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
      .filter((s) => !bindingId || s.bindingId === bindingId)
      .map((s) => {
        const { runs, active, sent, pendingMessages, seenMessageIds, ...rest } = s;
        return {
          ...structuredClone(rest),
          next: this.describeSchedule(s, now).nextRun,
        };
      });
  }

  // Schedules shaped for the console (/api/state): includes runs, trigger, phrase, next run, active flag and topic title, without sent or queued message bodies.
  consoleList(): ConsoleSchedule[] {
    const now = this.now();
    return this.store.data.schedules.map((s) => {
      const { active, sent, pendingMessages, seenMessageIds, ...rest } = s;
      const { cronPhrase, nextRun } = this.describeSchedule(s, now);
      return {
        ...structuredClone(rest),
        trigger: triggerOf(s),
        phrase: cronPhrase,
        next: nextRun,
        active: Boolean(active),
        ...(pendingMessages?.length ? { pendingCount: pendingMessages.length } : {}),
        ...(s.mode === 'into' && {
          topicTitle: this.store.data.topics.find((t) => t.id === s.topicId)?.title ?? null,
        }),
      };
    });
  }

  runs(id: string) {
    return structuredClone(this.get(id).runs);
  }

  get(id: string) {
    const s = this.store.data.schedules.find((x) => x.id === id);
    if (!s) throw Error('定时任务不存在');
    return s;
  }

  // Checks active runs for topic handoff or timeout, then runs what is due in non-paused schedules. Never rejects.
  tick() {
    const now = this.now();
    const tasks: Promise<unknown>[] = [];

    for (const s of this.store.data.schedules) {
      if (s.active?.state === 'running') {
        tasks.push(
          enqueue(this.queues, s.id, async () => {
            if (s.active?.state !== 'running') return;
            if (this.reconcileBound(s)) return;
            if (this.now() - s.active.startedAt >= this.runTimeoutMs) {
              await this.abortRun(s, runTimeoutReason);
            }
          }),
        );
      }
    }

    for (const s of this.store.data.schedules.filter((x) => !x.paused)) {
      if (isMessageSchedule(s)) {
        if (!s.active && s.pendingMessages?.length) {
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

    return Promise.all(tasks);
  }

  // Delivers a bot message from a bound group to any matching non-paused message-triggered tasks. Messages arriving while a run is active
  // are persisted in pendingMessages so a restart does not lose them and they merge into the next run once the active one ends.
  receiveMessage(bindingId: string, msg: TriggerMessage) {
    const tasks: Promise<unknown>[] = [];
    for (const s of this.store.data.schedules) {
      if (s.bindingId !== bindingId || !isMessageSchedule(s) || s.paused) continue;
      if (s.senderIds?.length && (!msg.senderId || !s.senderIds.includes(msg.senderId))) continue;
      if (s.seenMessageIds?.includes(msg.messageId)) continue;
      s.seenMessageIds = [...(s.seenMessageIds ?? []), msg.messageId].slice(-seenMessageLimit);
      s.pendingMessages = [...(s.pendingMessages ?? []), msg];
      this.store.save();
      tasks.push(enqueue(this.queues, s.id, () => this.drainPending(s)));
    }
    return Promise.all(tasks);
  }

  // Starts one merged run for all messages queued on schedule s when it is idle and not paused.
  async drainPending(s: Schedule) {
    if (s.paused || !this.store.data.schedules.includes(s) || s.active || !s.pendingMessages?.length) return;
    const messages = s.pendingMessages;
    delete s.pendingMessages;
    this.store.save();
    const now = this.now();
    try {
      await this.startRun(s, now, now, { messages });
    } catch (e) {
      const reason = '运行出错，详见连接日志';
      this.record(s, {
        due: now,
        at: now,
        outcome: 'failed',
        reason,
        endedAt: this.now(),
        messageCount: messages.length,
      });
      this.log(s, `自动化任务 ${short(s)} 运行出错，${brief(e)}`, 'error');
      await this.notifyFailure(s, this.binding(s.bindingId), undefined, now, reason);
    }
  }

  scheduleDrain(s: Schedule) {
    if (isMessageSchedule(s) && !s.paused && !s.active && s.pendingMessages?.length) {
      void enqueue(this.queues, s.id, () => this.drainPending(s));
    }
  }

  // Triggers an immediate manual run of schedule id. Validation throws synchronously so HTTP callers get 400 immediately; the run itself
  // executes asynchronously on the schedule's queue.
  triggerNow(id: string): Promise<void> {
    const s = this.get(id);
    const b = this.binding(s.bindingId);
    if (!b) throw Error('会话绑定不存在');
    if (!b.enabled) throw Error('会话绑定已停用');
    if (s.active) this.reconcileBound(s);
    if (s.active || this.startingNow.has(s.id)) throw Error('该任务正在运行');
    if (s.mode === 'into') {
      const t = this.store.data.topics.find((x) => x.id === s.topicId);
      if (!t || !['starting', 'ready'].includes(t.state)) {
        throw Error('该话题当前没有运行中的 Agent 会话');
      }
    }
    this.startingNow.add(s.id);
    const now = this.now();
    return enqueue(this.queues, s.id, async () => {
      try {
        if (!this.store.data.schedules.includes(s)) return;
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

  // Follows active topic-less runs on machine m from each 5-second poll (see refresh in server.ts). Never rejects.
  sync(m: Machine, agents: AgentState[]) {
    const activeSchedules = this.store.data.schedules.filter(
      (s) => s.active?.state === 'running' && s.active.machineId === m.id,
    );
    return Promise.all(
      activeSchedules.map((s) => {
        const active = s.active!;
        const agent = claimedAgent(agents, active.agent);
        const bound = Boolean(this.topics.topicOfAgent(m, active.agent));
        const timedOut = this.now() - active.startedAt >= this.runTimeoutMs;
        // A run has nobody to answer anything, so every wait for an answer counts.
        const waitSeq = agent && waits(agent) ? agent.stateSeq : undefined;
        const blocked = agent ? this.blocked.confirmed(s.id, waitSeq) : false;
        const finished = agent ? turnEnded(active.stateSeq, agent) : false;

        if (agent && !bound && !timedOut && !blocked && !finished) return;

        return enqueue(this.queues, s.id, async () => {
          if (s.active?.state !== 'running') return;
          if (this.reconcileBound(s)) return;
          if (this.now() - s.active.startedAt >= this.runTimeoutMs) {
            await this.abortRun(s, runTimeoutReason);
            return;
          }
          if (!agent) {
            await this.handleMissingAgent(s, m);
            return;
          }
          if (blocked) {
            await this.abortRun(s, runBlockedReason);
            return;
          }
          if (finished) {
            await this.finishRun(s, m, agent);
          }
        }).catch((e) => this.log(s, `定时任务 ${short(s)} 跟进状态出错，${brief(e)}`, 'error'));
      }),
    );
  }

  // The schedules' answer to who holds the agent with reference ref on machine machineId (see sessions/owners.ts): the active run of a
  // schedule, starting or running, once it has its agent; or nothing.
  holding(machineId: string, ref: string): Owner | undefined {
    if (!ref) return undefined;
    const s = this.store.data.schedules.find((x) => x.active?.machineId === machineId && x.active.agent === ref);
    return s?.active && { kind: 'schedule-run', scheduleId: s.id, run: s.active.n };
  }

  // Finds a recent bot message sent by a schedule of bindingId matching any of messageIds.
  findSentMessage(
    bindingId: string,
    messageIds: string[],
  ): { scheduleId: string; messageId: string; text: string } | undefined {
    if (!messageIds.length) return undefined;
    for (const s of this.store.data.schedules) {
      if (s.bindingId !== bindingId || !s.sent?.length) continue;
      for (let i = s.sent.length - 1; i >= 0; i--) {
        const entry = s.sent[i];
        const messageId = entry.messageIds.find((id) => messageIds.includes(id));
        if (messageId) return { scheduleId: s.id, messageId, text: entry.text };
      }
    }
    return undefined;
  }

  // The schedule whose active run owner names, or nothing: owner is no run of a schedule, or that run has ended.
  activeRun(owner: Owner | undefined): Schedule | undefined {
    if (owner?.kind !== 'schedule-run') return undefined;
    const s = this.store.data.schedules.find((x) => x.id === owner.scheduleId);
    return s?.active?.n === owner.run ? s : undefined;
  }

  // norn schedule send: posts text as the bot into the bound chat of the active run that owner, the holder of the calling agent (see
  // sessions/owners.ts), names. Only the agent of such a run may send.
  async sendFromRun(owner: Owner | undefined, rawText: unknown): Promise<{ chat: string; messageIds: string[] }> {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      throw Error('消息正文不能为空');
    }
    const body = rawText.trim();
    if (body.length > promptLimit) {
      throw Error(`消息正文超过 ${promptLimit} 个字符，请缩短后再发送`);
    }
    const s = this.activeRun(owner);
    if (!s?.active) {
      throw Error(
        '当前 Agent 不是正在运行的独立定时任务：只有在定时任务独立运行时才能用 norn schedule send 往绑定的聊天发消息',
      );
    }
    const b = this.binding(s.bindingId);
    if (!b) throw Error('会话绑定不存在');
    const a = this.app(b.appId);
    const chatMembers = body.includes('@') ? await membersOrNone(this.members(a, b.chatId), this.memberWaitMs) : [];
    const mentioned = mentionMembers(body, chatMembers);
    const cards = replyCards({ text: mentioned });
    const messageIds: string[] = [];
    for (const card of cards) {
      messageIds.push(await this.send(a, b.chatId, { card }));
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

  // norn task end from the agent of an active run (see AgentTasks.endTask), which owner names: records on the run how the agent says the job
  // went. It does not stop the agent, which still writes its final reply after it; finishRun applies the report when the turn ends, and a
  // later report replaces an earlier one. Returns the schedule and the number of the run, or nothing when owner names no active run.
  report(owner: Owner, outcome: Outcome, reason: string): { schedule: string; run: number } | undefined {
    const s = this.activeRun(owner);
    if (!s?.active) return undefined;
    s.active.report = { outcome, reason };
    this.store.save();
    return { schedule: s.id, run: s.active.n };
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
    if (s.paused || !this.store.data.schedules.includes(s)) return;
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
  // no configuration can run fails with the reason, and the owner is told (see recordStartFailure).
  async startRun(s: Schedule, due: number, at: number, options: RunOptions = {}) {
    const b = this.binding(s.bindingId);
    if (!b) {
      s.paused = true;
      this.record(s, { due, at, outcome: 'skipped', reason: unboundReason });
      this.log(s, `定时任务 ${short(s)} 的会话绑定已移除，已暂停`);
      return;
    }
    if (s.active) {
      this.reconcileBound(s);
    }
    if (s.active && s.active.state === 'running' && this.now() - s.active.startedAt >= this.runTimeoutMs) {
      await this.abortRun(s, runTimeoutReason);
    }
    if (s.active) {
      this.record(s, { due, at, outcome: 'skipped', reason: busyReason });
      return;
    }

    const n = s.count + 1;
    let routed: Routed;
    let m: Machine;
    try {
      routed = await routeTask({
        store: this.store,
        askModel: this.askModel,
        binding: b,
        task: s.task,
        projectId: b.defaultProjectId,
        candidates: startableConfigs(this.store.data, this.online, {
          members: false,
          fixedConfigId: b.agentConfigId,
          unattended: true,
        }),
        randomPrefix: 'schedule',
      });
      m = this.machine(routed.config.machineId);
    } catch (e) {
      await this.recordStartFailure(s, b, n, due, at, `Agent 启动失败：${brief(e)}`, options);
      return;
    }
    const { project, branch, config } = routed;

    const agentName = `schedule-${short(s)}-${n}`;
    const workspaceId = `schedule-${s.id}-${n}`;

    s.count = n;
    const run = this.record(s, {
      due,
      at,
      outcome: 'running',
      n,
      ...(options.messages?.length ? { messageCount: options.messages.length } : {}),
      ...(options.manual ? { manual: true } : {}),
    });
    const active: ActiveRun = {
      n,
      due,
      at,
      startedAt: this.now(),
      state: 'starting',
      machineId: m.id,
      agent: '',
      agentName,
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

    try {
      await startAgentSession(
        this.store,
        {
          runtime: this.runtime,
          prepareWorkspace: this.prepareWorkspace,
          prepareLaunch: this.prepareLaunch,
          placeSkills: this.placeSkills,
          knowledgeForProject: this.knowledgeForProject,
        },
        {
          machine: m,
          binding: b,
          config,
          project,
          workspaceId,
          branch,
          agentName,
          title: `定时任务 ${short(s)} · 第 ${n} 次`,
          onWorkspace: (dir) => {
            active.cwd = dir;
            this.store.save();
          },
          onAgent: (agentRef) => {
            active.agent = agentRef;
            this.store.save();
          },
        },
      );
    } catch (e) {
      const reason = e.code === 'client_offline' ? brief(e) : `Agent 启动失败：${brief(e)}`;
      if (active.agent) await this.closeAgentQuietly(s, m, active.agent);
      if (active.cwd) await this.cleanupWorkspace(s, active);
      delete s.active;
      this.failRun(run, reason);
      this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行启动失败，${brief(e)}`, 'error');
      await this.notifyFailure(s, b, n, due, reason);
      return;
    }

    let prompted: AgentState;
    try {
      prompted = await this.runtime.prompt(m, active.agent, runPrompt(s, b, n, due, options));
    } catch (e) {
      const reason = e.code === 'agent_blocked' ? runBlockedReason : '任务没有发给 Agent';
      await this.closeAgentQuietly(s, m, active.agent);
      await this.cleanupWorkspace(s, active);
      delete s.active;
      this.failRun(run, reason);
      this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行的任务没有发给 Agent，${brief(e)}`, 'error');
      await this.notifyFailure(s, b, n, due, reason);
      return;
    }

    active.state = 'running';
    active.stateSeq = prompted.stateSeq;
    active.replySeq = prompted.replySeq ?? 0;
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 第 ${n} 次独立运行已启动，${chosenConfigText(config, routed.choice)}`);
  }

  // Checks whether the active run's agent has bound itself to a ready topic; if so, hands off cleanly without closing it.
  reconcileBound(s: Schedule): boolean {
    const active = s.active;
    if (!active || !active.agent) return false;
    let m: Machine;
    try {
      m = this.machine(active.machineId);
    } catch {
      return false;
    }
    const topic = this.topics.topicOfAgent(m, active.agent);
    if (!topic) return false;
    const run = this.findActiveRun(s, active);
    delete s.active;
    this.blocked.forget(s.id);
    if (run) {
      run.outcome = 'done';
      run.topicId = topic.id;
      run.endedAt = this.now();
      run.conclusion = `已绑定到话题「${topic.title}」`;
    }
    this.store.save();
    this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行已绑定到话题「${topic.title}」`);
    this.scheduleDrain(s);
    return true;
  }

  // Confirms with a fresh runtime.list before failing a run whose agent was missing from a poll.
  async handleMissingAgent(s: Schedule, m: Machine) {
    const active = s.active;
    if (!active || active.state !== 'running') return;
    const gone = await confirmedGone(this.runtime, m, active.agent);
    if (s.active !== active) return;
    if (this.reconcileBound(s)) return;
    if (!gone) return;
    await this.cleanupWorkspace(s, active);
    const run = this.findActiveRun(s, active);
    delete s.active;
    this.blocked.forget(s.id);
    if (run) this.failRun(run, runExitedReason);
    else this.store.save();
    this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行的 Agent 意外退出`, 'error');
    await this.notifyFailure(s, this.binding(s.bindingId), active.n, active.due, runExitedReason);
    await this.drainPending(s);
  }

  // Completes a topic-less run once its agent's turn has ended: records the final reply as the conclusion, closes the agent and removes its
  // temporary workspace. How the run ends is what the agent reported with norn task end (see settledBy); a run that fails tells the owners
  // like any other failed run (see notifyFailure).
  async finishRun(s: Schedule, m: Machine, agent: AgentState) {
    const active = s.active;
    if (!active || active.state !== 'running') return;
    let conclusion = '';
    try {
      conclusion = await finalReply(this.runtime, m, active.agent, agent, active.replySeq ?? 0, conclusionLimit);
    } catch (e) {
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行未能读取最终回复，${brief(e)}`, 'error');
    }
    await this.closeAgentQuietly(s, m, active.agent);
    await this.cleanupWorkspace(s, active);
    const run = this.findActiveRun(s, active);
    delete s.active;
    this.blocked.forget(s.id);
    const { outcome, reason } = settledBy(active.report);
    if (run) {
      run.outcome = outcome;
      run.reason = reason;
      run.endedAt = this.now();
      if (conclusion) run.conclusion = conclusion;
    }
    this.store.save();
    if (outcome === 'done') {
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次独立运行已完成`);
    } else {
      this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次独立运行失败：${reason}`, 'error');
      await this.notifyFailure(s, this.binding(s.bindingId), active.n, active.due, reason);
    }
    await this.drainPending(s);
  }

  // Stops a timed-out or blocked run. Even if closing the agent fails (e.g. machine offline), records failure and clears active.
  async abortRun(s: Schedule, reason: string) {
    const active = s.active;
    if (!active) return;
    if (this.reconcileBound(s)) return;
    const run = this.findActiveRun(s, active);
    const b = this.binding(s.bindingId);
    if (active.agent) {
      try {
        const m = this.machine(active.machineId);
        await this.closeAgentQuietly(s, m, active.agent);
      } catch (e) {
        this.log(s, `定时任务 ${short(s)} 未能关闭 Agent，${brief(e)}`, 'error');
      }
    }
    if (active.cwd) {
      await this.cleanupWorkspace(s, active);
    }
    delete s.active;
    this.blocked.forget(s.id);
    if (run) this.failRun(run, reason);
    else this.store.save();
    this.log(s, `定时任务 ${short(s)} 第 ${active.n} 次运行已中止：${reason}`, 'error');
    await this.notifyFailure(s, b, active.n, active.due, reason);
    await this.drainPending(s);
  }

  closeAgentQuietly(s: Schedule, m: Machine, agentRef: string) {
    return closeAgentQuietly(this.runtime, m, agentRef, (e) =>
      this.log(s, `定时任务 ${short(s)} 未能关闭 Agent ${agentRef}，${brief(e)}`, 'error'),
    );
  }

  async cleanupWorkspace(s: Schedule, active: ActiveRun) {
    const project = active.projectId ? this.store.data.projects.find((p) => p.id === active.projectId) : undefined;
    if (active.projectId && !project) return;
    const onError = (e: Error) => this.log(s, `定时任务 ${short(s)} 未能清理临时工作目录，${brief(e)}`, 'error');
    try {
      const m = this.machine(active.machineId);
      await removeTemporaryWorkspace(
        this.removeWorkspace,
        m,
        { project, workspaceId: `schedule-${s.id}-${active.n}`, branch: active.branch },
        onError,
      );
    } catch (e) {
      onError(e);
    }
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
      ...(options.manual ? { manual: true } : {}),
    });
    this.log(s, `定时任务 ${short(s)} 第 ${n} 次运行失败，${reason}`, 'error');
    await this.notifyFailure(s, b, n, due, reason);
  }

  // Notifies the owners of the app of binding b of a failed run of schedule s in their direct chats with its bot (see ownerChats), and never
  // in a group, whose people must not read why it failed. A notice that Feishu refuses, as for an owner outside the availability of the app,
  // is logged and goes nowhere else. The topic of the schedule keeps the notices that went out (see noticeTopic), so that a reply to one in
  // a direct chat without a binding reaches it (see Topics.handleUnbound).
  async notifyFailure(s: Schedule, b: Binding | undefined, n: number | undefined, due: number, reason: string) {
    if (!b) return;
    const runPart = n != null ? ` · 第 ${n} 次` : '';
    const text = `定时任务 ${short(s)} 运行失败（${b.name}${runPart} · ${runTimeText(s, due)}）：${reason}`;
    let a: App;
    try {
      a = this.app(b.appId);
    } catch (e) {
      this.log(s, `定时任务 ${short(s)} 运行失败，但未能通知所有者，${brief(e)}：${reason}`, 'error');
      return;
    }
    const chats = ownerChats(this.store.data.bindings, a);
    if (!chats.length) this.log(s, `定时任务 ${short(s)} 运行失败，但应用没有所有者，未能通知：${reason}`, 'error');
    const t = this.noticeTopic(s);
    for (const to of chats) {
      try {
        const id = await this.send(a, to, { card: notice(text) });
        if (t) {
          t.ownerNotices = [...(t.ownerNotices ?? []), id].slice(-noticesKept);
          this.store.save();
        }
      } catch (e) {
        this.log(s, `定时任务 ${short(s)} 的失败通知未能发给所有者，${brief(e)}`, 'error');
      }
    }
  }
  // The topic that a notice about schedule s belongs to: the topic that it goes into, else the one whose agent submitted it, while that
  // topic is still there; none for a schedule that was made through the interface.
  noticeTopic(s: Schedule): Topic | undefined {
    const id = s.topicId ?? s.createdBy.topicId;
    return id ? this.store.data.topics.find((t) => t.id === id) : undefined;
  }

  // Mode into: the card of the run goes into the thread of the topic (see Topics.post), and the task goes to the topic's agent like a message
  // of the chat, which starts the agent again in its session when it went and comes back so (see comesBack). A schedule into a session of
  // the resident agent, which Bridge took before it refused them (see checkInto), is paused instead, like one whose topic ended.
  async into(s: Schedule, due: number, at: number) {
    const t = this.store.data.topics.find((x) => x.id === s.topicId);
    const b = t && this.binding(t.bindingId);
    if (t?.resident) return this.pauseResidentInto(s, { due, at });
    if (!t || !b || !(['starting', 'ready'].includes(t.state) || this.comesBack(t)))
      return this.ended(s, t, { due, at });
    await this.topics.queue(t, async () => {
      const a = this.app(t.appId);
      // Read in the queue: the agent may have exited idle while the run waited (see Lifecycle.exitIdle).
      const agent = await this.lifecycle.alive(a, t);
      if (!agent && !this.comesBack(t)) return this.ended(s, t, { due, at });
      if (agent?.status === 'blocked') return this.record(s, { due, at, outcome: 'skipped', reason: blockedReason });
      const n = s.count + 1;
      let card: string;
      try {
        card = await this.topics.post(t, runCard(s, n, due));
      } catch (e) {
        this.record(s, { due, at, outcome: 'failed', reason: '未能在话题里发出这次运行的消息' });
        this.log(s, `定时任务 ${short(s)} 未能发出运行的消息，${brief(e)}`, 'error');
        return;
      }
      s.count = n;
      const run = this.record(s, { due, at, outcome: 'started', n, topicId: t.id });
      let agentPrompted;
      try {
        agentPrompted = await this.topics.prompt(a, b, t, { messageId: card, content: s.task });
      } catch (e) {
        this.log(s, `定时任务 ${short(s)} 的任务没有发给 Agent，${brief(e)}`, 'error');
      }
      if (!agentPrompted) this.failRun(run, '任务没有发给 Agent');
    });
  }

  // Whether topic t, which ended, takes a run like a message: the run starts its agent again, and the agent comes back in the session that
  // t recorded (see Lifecycle.comesBack), as one that exited idle does. A topic whose agent would start without that session pauses the
  // schedule instead (see ended): a new agent would not know what the runs before it did.
  comesBack(t: Topic) {
    return this.lifecycle.continuable(t) && this.lifecycle.comesBack(t);
  }

  async ended(s: Schedule, t: Topic | undefined, run: { due: number; at: number }) {
    s.paused = true;
    this.record(s, { ...run, outcome: 'skipped', reason: endedReason });
    this.log(s, `定时任务 ${short(s)} 所在的话题没有运行中的 Agent 会话，已暂停`);
    if (t) {
      await this.topics.notify(this.app(t.appId), t, `定时任务 ${short(s)} 已暂停：该话题当前没有运行中的 Agent 会话`);
    }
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
    return this.store.data.bindings.find((x) => x.id === id);
  }

  log(s: Schedule, text: string, level?: 'info' | 'error') {
    const b = this.binding(s.bindingId);
    this.store.log('定时任务', (b ? b.name + '：' : '') + text, level);
  }
}
