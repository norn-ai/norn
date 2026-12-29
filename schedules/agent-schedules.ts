import { uuid, publicText } from '../store/core.ts';
import { parseCron, upcoming, when, phrase } from './cron.ts';
import { isEventSchedule, isMode, isMessageSchedule, triggerOf } from './schedules.ts';
import { checkName, scheduleName, short } from './names.ts';
import { factsOf, pendingCard, settledCard } from '../feishu/schedule-cards.ts';
import { fits } from '../feishu/message-cards.ts';
import { refused } from '../tasks/decisions.ts';
import type { Store } from './storage.ts';
import type { App } from '../feishu/contracts.ts';
type Destination = Pick<Topic, 'id' | 'title' | 'bindingId' | 'appId'>;
import type { Topic } from '../topics/contracts.ts';
import type { EventRecord, Proposal, Submission, Schedule, Run, TriggerKind } from './contracts.ts';
import type { Topics } from '../topics/topics.ts';
import type { Schedules, Listed } from './schedules.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click, Decider } from '../feishu/request-cards.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { View, Outcome } from '../feishu/schedule-cards.ts';
import { foundIn } from '../tasks/owner-waits.ts';
import type { WebDecision } from '../tasks/decisions.ts';
import type { Found } from '../tasks/owner-waits.ts';
import type { ProposalWait } from '../tasks/waiting.ts';
// Schedules as the agent of a topic manages them with norn schedule (see schedule-command.ts). The agent is known by its machine, the one
// whose client passed its request on (see Clients), and its pane, which resolve to the open topic whose session holds that agent (see
// Topics.topicOf), and it reaches only the schedules of that topic's binding. Listing, the runs, pausing, resuming and removing act at once:
// they can only make schedules run less. Adding one or changing its time or task posts a card into the topic's thread, and takes effect
// only when a person on the app's allowlist clicks 确认 on it (see Platforms), or the owner confirms it on the web page (see decide): the
// agent may have misread the time, or have been talked into it by what it read, and neither way goes through the agent. The token of the
// client proves the machine, but no secret proves the pane: an agent that claims another pane of its machine reaches that topic's
// schedules, which it can then read, pause or remove, and its cards go to that topic, where they still need the owner's decision.
// How long a card waits for its click: enough to read it and to come back from a short interruption, short enough that the runs it lists
// still lie ahead, that a card left alone soon stops blocking the next submission of its topic, and that a card the agent was talked into
// does not stay clickable for long.
const wait = 30 * 60000;
// The runs a card lists.
const shown = 5;
const toast = (type: string, content: string) => ({ toast: { type, content } });
// What resume tells the agent of a turn for a member.
const memberResumeRefusal = '群成员开的话题、或者这一轮里有群成员的消息时，不能恢复定时任务';
const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
// What the owner calls what proposal p adds or changes, in the toast of a click on its card: an automation task when external events trigger
// it, else a schedule.
const kindOf = (p: Proposal) => (p.fields.trigger === 'event' ? '自动化任务' : '定时任务');
// What norn schedule sends through the client of its machine (see call and schedule-command.ts): the options that it was given and the id,
// with the agent's pane and session, whatever the operation; and the answer of each operation. A schedule is listed as entry shows it, and
// a proposal as propose returns it.
export type ScheduleRequest = {
  id?: string;
  name?: string;
  mode?: string;
  trigger?: string;
  cron?: string;
  timeZone?: string;
  task?: string;
  idField?: string;
  cooldown?: string;
  text?: string;
};
type Entry = Listed & { phrase: string; here?: boolean; topicTitle?: string | null };
// A proposal as the agent reads it; name is the schedule's name as people read it once the proposal takes effect.
type Proposed = {
  id: string;
  kind: Proposal['kind'];
  name: string;
  scheduleId?: string;
  trigger?: TriggerKind;
  expiresAt: number;
  timeZone: string;
  phrase: string;
  next: number[];
};
type Answers = {
  add: { proposal: Proposed };
  list: { binding: { id: string; name: string }; topicId: string; schedules: Entry[] };
  runs: { schedule: Entry; runs: Run[]; events?: EventRecord[] };
  update: { proposal: Proposed };
  pause: { schedule: Entry };
  resume: { schedule: Entry };
  remove: { schedule: Entry };
  send: { chat: string; messageIds: string[] };
};
export type ScheduleOps = { [K in keyof Answers]: { request: ScheduleRequest; answer: Answers[K] } };
// A request as it arrives, every field still to be checked.
type Received = { [K in keyof ScheduleRequest]?: unknown };
const ops: (keyof Answers)[] = ['add', 'list', 'runs', 'update', 'pause', 'resume', 'remove', 'send'];
type Deps = {
  privateOutput?: (t: Topic) => boolean;
  topics: Pick<Topics, 'callerTopic' | 'post' | 'actingMember'>;
  schedules: Schedules;
  app: (id: string) => App;
  updateCard: Platforms['updateCard'];
  now?: () => number;
  every?: number;
};
export class AgentSchedules {
  declare store: Store;
  declare topics: Deps['topics'];
  declare privateOutput: Deps['privateOutput'];
  declare schedules: Schedules;
  declare app: Deps['app'];
  declare updateCard: Deps['updateCard'];
  declare now: () => number;
  declare every: number;
  declare timer: NodeJS.Timeout | null;
  declare drawing: Map<string, Promise<void>>;
  // topics and schedules are those of the bindings (see topics.ts and schedules.ts); a card goes where the messages of its topic go (see
  // Topics.post). app(id) returns an app or throws, and updateCard(app,messageId,card) replaces a card. now() is the clock, and every the
  // milliseconds between two checks for cards that expired.
  constructor(
    store: Store,
    { privateOutput, topics, schedules, app, updateCard, now = Date.now, every = 30000 }: Deps,
  ) {
    this.store = store;
    this.topics = topics;
    this.privateOutput = privateOutput;
    this.schedules = schedules;
    this.app = app;
    this.updateCard = updateCard;
    this.now = now;
    this.every = every;
    this.timer = null;
    // In memory: the cards being drawn once settled, by proposal id → the promise of the update.
    this.drawing = new Map();
  }
  start() {
    this.timer ??= setInterval(() => this.expire(), this.every);
  }
  stop() {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }
  // Registers the operations of norn schedule, for the agents of sessions: send for the agent of a run of a schedule, the others for the
  // agent of a topic.
  register(commands: Commands) {
    for (const op of ops)
      commands.register('schedules', op, {
        needs: 'session',
        words: 'norn schedule',
        run: (caller, body) => this.call(caller, op, body),
      });
  }
  // Request op of caller. op is one of ops: id names a schedule for runs, update, pause, resume and remove; add takes mode, name, cron,
  // timeZone and task, update any of the last four. Resolves to what the agent reads, and rejects with what to tell it.
  async call(caller: Caller, op: keyof Answers, request: Received): Promise<Answers[keyof Answers]> {
    if (op === 'send') return this.schedules.sendFromRun(caller, request.text);
    const t = this.topics.callerTopic(caller, 'norn schedule');
    return this[op](t, request);
  }
  // A ready topic belongs to a binding (see Lifecycle.unbind).
  list(t: Topic): Answers['list'] {
    const b = this.binding(t)!;
    return {
      binding: { id: b.id, name: b.name },
      topicId: t.id,
      schedules: this.schedules.list(b.id).map((s) => this.entry(t, s)),
    };
  }
  // The runs of a schedule, and the recent events of one triggered by external events, which say why an event reached no task.
  runs(t: Topic, { id }: Received): Answers['runs'] {
    const s = this.own(t, id);
    return {
      schedule: this.listed(t, s.id),
      runs: this.schedules
        .runs(s.id)
        .map(({ publicReason, ...run }) =>
          publicReason && !this.privateOutput?.(t) ? { ...run, reason: publicReason } : run,
        ),
      ...(isEventSchedule(s) && { events: this.schedules.eventsOf(s.id) }),
    };
  }
  pause(t: Topic, { id }: Received): Answers['pause'] {
    const s = this.own(t, id);
    this.schedules.pause(s.id);
    return { schedule: this.listed(t, s.id) };
  }
  // A turn for a member of the group (see Topics.actingMember) may not resume a schedule, which the owner may have paused: it would make the
  // schedule run again on a member's word. Pausing and removing only make schedules run less, which a member's turn may do.
  async resume(t: Topic, { id }: Received): Promise<Answers['resume']> {
    const s = this.own(t, id);
    if (await this.topics.actingMember(t)) throw Error(memberResumeRefusal);
    this.schedules.resume(s.id);
    return { schedule: this.listed(t, s.id) };
  }
  remove(t: Topic, { id }: Received): Answers['remove'] {
    const s = this.own(t, id),
      schedule = this.listed(t, s.id);
    this.schedules.remove(s.id);
    return { schedule };
  }
  // norn schedule add asks the agent for a name; one that is given is checked like the other fields, before the card is posted.
  add(t: Topic, request: Received): Promise<Answers['add']> {
    const { mode, name, trigger, cron, timeZone, task } = request;
    if (trigger === 'event') return this.addEvent(t, request);
    if (trigger != null && trigger !== 'cron')
      throw Error(
        '触发方式无效：norn schedule add 只能提交定时（cron）或收到外部事件时（event）触发的任务；收到消息时触发的任务由所有者在管理台或接口建立',
      );
    if (mode === 'new') {
      throw Error(
        '模式 new 已改为 run（独立运行，不开飞书话题；有需要通知的内容时由 Agent 用 norn schedule send 发消息）。请先运行 norn schedule --help 查看新写法，再改用 --mode run 或 --mode into 重新提交',
      );
    }
    if (mode === 'none') throw Error('模式 none 只用于收到外部事件时触发的任务（--trigger event）');
    if (!isMode(mode)) throw Error('模式无效，应为 run（独立运行）或 into（发进这个话题）');
    // Refused before a card is posted, with the words that the click on the card would meet (see Schedules.add).
    if (mode === 'into') this.schedules.checkInto(t);
    return this.propose(t, {
      kind: 'add',
      fields: {
        mode,
        ...(name != null && { name: checkName(name) }),
        ...(mode === 'into' && { topicId: t.id }),
        ...this.schedules.check({ cron, timeZone, task }),
      },
    });
  }
  // A schedule triggered by external events, which only the agent of the owner's direct chat submits: once it is confirmed, Bridge gives
  // that agent its secret (see ScheduleEvents), which the agent of a group would show to the people of the group in its replies. The owner
  // makes one for a group through the interface. Its mode into goes into this topic, which may be the resident agent's.
  addEvent(t: Topic, { mode, name, cron, timeZone, task, idField, cooldown }: Received): Promise<Answers['add']> {
    if (this.binding(t)?.chatType !== 'p2p')
      throw Error(
        '收到外部事件时触发的任务只能由所有者私聊里的 Agent 提交：确认之后 Bridge 会把密钥交给提交它的 Agent，群里的人看得到它的回复。要给群建这样的任务，请所有者用访问密钥调用 POST /api/schedules/add',
      );
    if (cron != null || timeZone != null) throw Error('收到外部事件时触发的任务没有定时时间，不要给 --cron 或 --tz');
    if (!isMode(mode)) throw Error('模式无效，应为 run（独立运行）、into（发进这个话题）或 none（不另外处理）');
    if (mode === 'into') this.schedules.checkInto(t, { event: true });
    return this.propose(t, {
      kind: 'add',
      fields: {
        mode,
        name: checkName(name),
        trigger: 'event',
        ...(mode === 'into' && { topicId: t.id }),
        ...this.schedules.checkEvent({ mode, task, idField, cooldown }),
      },
    });
  }
  // The mode stays, and so does the topic of mode into. Message-triggered tasks only allow updating the name and the task text, and those
  // triggered by events the name, the task, the path of the event id and the cooldown. A name that is not given stays as the schedule has
  // it, or none for one without.
  update(t: Topic, { id, name, cron, timeZone, task, idField, cooldown }: Received): Promise<Answers['update']> {
    const s = this.own(t, id);
    const nextName = name != null ? checkName(name) : s.name;
    const names = {
      before: s.name == null ? {} : { name: s.name },
      after: nextName == null ? {} : { name: nextName },
    };
    if (isEventSchedule(s)) {
      if (cron != null || timeZone != null)
        throw Error(
          '收到外部事件时触发的任务没有定时时间，不能修改 cron 或时区；只能修改名称、任务文字、事件 ID 的位置（--id-field）和冷却时间（--cooldown）',
        );
      if (name == null && task == null && idField == null && cooldown == null)
        throw Error('没有要修改的内容：请给出新的名称、任务文字、事件 ID 的位置（--id-field）或冷却时间（--cooldown）');
      return this.propose(t, {
        kind: 'update',
        scheduleId: s.id,
        before: { ...names.before, task: s.task, ...(s.idField && { idField: s.idField }), cooldown: s.cooldown },
        fields: {
          mode: s.mode,
          ...names.after,
          trigger: 'event',
          ...(s.mode === 'into' && { topicId: s.topicId }),
          ...this.schedules.checkEvent({
            mode: s.mode,
            task: task ?? s.task,
            idField: idField ?? s.idField,
            cooldown: cooldown ?? s.cooldown,
          }),
        },
      });
    }
    if (isMessageSchedule(s)) {
      if (cron != null || timeZone != null) {
        throw Error(
          '收到消息时触发的任务没有定时时间，不能修改 cron 或时区；只能用 --name 修改名称、用 --task 修改任务文字',
        );
      }
      if (name == null && task == null)
        throw Error('没有要修改的内容：请用 --name 给出新的名称，或用 --task 给出新的任务文字');
      const checkedTask = task == null ? s.task : this.schedules.checkTask(task);
      return this.propose(t, {
        kind: 'update',
        scheduleId: s.id,
        before: { ...names.before, task: s.task },
        fields: { mode: s.mode, ...names.after, trigger: 'message', task: checkedTask },
      });
    }
    if (name == null && cron == null && timeZone == null && task == null)
      throw Error('没有要修改的内容：请给出新的名称、cron、时区或任务文字');
    const fields = {
      mode: s.mode,
      ...names.after,
      ...(s.mode === 'into' && { topicId: s.topicId }),
      ...this.schedules.check({ cron: cron ?? s.cron, timeZone: timeZone ?? s.timeZone, task: task ?? s.task }),
    };
    return this.propose(t, {
      kind: 'update',
      scheduleId: s.id,
      before: { ...names.before, cron: s.cron, timeZone: s.timeZone, task: s.task },
      fields,
    });
  }
  // The schedule of the binding of topic t whose id is id or starts with it, such as the 8 characters that cards show.
  own(t: Topic, id: unknown) {
    if (typeof id !== 'string' || !id.trim()) throw Error('缺少定时任务 ID');
    const found = this.store.data.schedules.filter(
      (s) => !s.going && s.bindingId === t.bindingId && s.id.startsWith(id.trim()),
    );
    if (found.length > 1) throw Error(`有多个定时任务的 ID 以 ${id.trim()} 开头，请写完整的 ID`);
    if (!found.length) throw Error('定时任务不存在');
    return found[0];
  }
  // Schedule s as listed (see Schedules.list) with its trigger phrase, and for mode into whether it goes into topic t and the title of its topic.
  entry(t: Topic, s: Listed): Entry {
    const stored = this.store.data.schedules.find((x) => x.id === s.id);
    const cronPhrase = stored
      ? this.schedules.describeSchedule(stored, this.now()).cronPhrase
      : isMessageSchedule(s)
        ? '群里其他机器人'
        : phrase(parseCron(s.cron));
    return {
      ...s,
      phrase: cronPhrase,
      ...(s.mode === 'into' && { here: s.topicId === t.id, topicTitle: this.topic(s.topicId)?.title ?? null }),
    };
  }
  // A schedule found by own is listed.
  listed(t: Topic, id: string) {
    return this.entry(
      t,
      this.schedules.list(t.bindingId).find((s) => s.id === id)!,
    );
  }
  // Posts the card that asks to confirm proposal p ({kind, scheduleId?, before?, fields}) where the messages of topic t go: into its thread,
  // or for a session of the resident agent of a direct chat into the main flow of the chat, which is the only place it has (see Topics.post).
  // The topic holds one such card at a time: while one waits another is refused, and one that expired is settled as such first. The record
  // is on the topic before the card is posted, so that a request meanwhile is refused, and it goes again when the card cannot be posted.
  // Resolves to the proposal as the agent reads it.
  async propose(t: Topic, p: Submission): Promise<{ proposal: Proposed }> {
    const now = this.now(),
      waiting = this.store.routing.proposal(t.id),
      localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (waiting && waiting.expiresAt > now)
      throw Error(
        `这个话题已有一张等待确认的定时任务卡片，到 ${when(waiting.expiresAt, waiting.fields.timeZone ?? localTz, { weekday: true })} 过期。请所有者先在卡片上点确认或取消，再重新提交`,
      );
    if (waiting) this.close(t, waiting, { result: 'expired' });
    const proposal: Proposal = { id: uuid(), ...p, messageId: '', expiresAt: now + wait },
      timeZone = p.fields.timeZone ?? localTz,
      v = this.view(t, proposal, now);
    const card = pendingCard(v.card, proposal.id, when(proposal.expiresAt, timeZone, { weekday: true }));
    if (!fits(card)) throw Error('任务文字太长，确认卡片放不下，请缩短后重新提交');
    this.store.routing.reserve(t.id, proposal);
    try {
      const messageId = await this.topics.post(t, { card });
      this.store.routing.posted(t.id, proposal, messageId);
    } catch (e) {
      this.store.routing.clear(t.id, proposal);
      this.log(t, `确认卡片未发出，${brief(e)}`, 'error');
      throw Error('确认卡片没有发出去，请稍后重试');
    }
    this.log(
      t,
      p.kind === 'add' ? '已发出定时任务的确认卡片' : `已发出修改定时任务 ${short({ id: p.scheduleId })} 的确认卡片`,
    );
    // view has the next runs, from now on.
    return {
      proposal: {
        id: proposal.id,
        kind: p.kind,
        name: v.card.name,
        ...(p.scheduleId && { scheduleId: p.scheduleId }),
        ...(p.fields.trigger && { trigger: p.fields.trigger }),
        expiresAt: proposal.expiresAt,
        timeZone,
        phrase: v.card.phrase,
        next: v.next ?? [],
      },
    };
  }
  // A click on 确认 or 取消 of a card by someone on the app's allowlist (see Platforms), answered at once with a toast; the card shows the
  // outcome afterwards. 确认 adds or changes the schedule as the card shows it, unless the card has expired or what it needs is gone.
  click(a: App, evt: Click) {
    const v = evt.action?.value || {},
      t = this.store.routes().find((x) => x.appId === a.id && this.store.routing.proposal(x.id)?.id === v.proposal),
      p = t && this.store.routing.proposal(t.id);
    if (!t || !p || !['confirm', 'cancel'].includes(v.schedule)) return toast('info', '这张卡片已失效');
    // A click can come before the post of the card has resolved to its id.
    p.messageId ||= evt.messageId;
    const outcome = this.settle(t, p, v.schedule === 'confirm', evt.operator);
    switch (outcome.result) {
      case 'expired':
        return toast('info', `这张卡片已过期，${kindOf(p)}没有生效`);
      case 'cancelled':
        return toast('info', '已取消');
      case 'failed':
        return toast('error', '没有生效：' + outcome.reason);
      case 'confirmed':
        return toast('success', p.kind === 'add' ? kindOf(p) + '已生效' : kindOf(p) + '已修改');
    }
  }
  // What the owner decided on the web page about the proposal with id id (see ApiPending): confirm or cancel, which takes effect at once and
  // which the card then shows. Rejects with invalid_request for anything else, with settled when the proposal does not wait any more: it was
  // decided or replaced, or it expired; and with failed and the reason when it could not take effect, which ends the proposal too.
  async decide(id: string, { action }: WebDecision): Promise<void> {
    if (action !== 'confirm' && action !== 'cancel') throw refused('invalid_request', '定时任务只能确认或者取消');
    const t = this.store.routes().find((x) => this.store.routing.proposal(x.id)?.id === id);
    const p = t && this.store.routing.proposal(t.id);
    if (!t || !p?.messageId) throw refused('settled', '这个定时任务已经处理过，或者已过期');
    const outcome = this.settle(t, p, action === 'confirm', 'web');
    if (outcome.result === 'expired') throw refused('settled', `已过期，${kindOf(p)}没有生效`);
    if (outcome.result === 'failed') throw refused('failed', '没有生效：' + outcome.reason);
  }
  // Settles proposal p of topic t as who decided, for a click as for the web page: confirm adds or changes the schedule as the card shows it,
  // unless the proposal expired or what it needs is gone. Whatever comes of it, the proposal is over, and its card shows the outcome, which
  // this returns.
  settle(t: Destination, p: Proposal, confirm: boolean, who: Decider): Outcome {
    let outcome: Outcome = { result: 'expired' };
    let s: Schedule | undefined;
    if (p.expiresAt > this.now()) {
      outcome = { result: confirm ? 'confirmed' : 'cancelled', who };
      try {
        if (confirm) s = this.apply(t, p, who);
      } catch (e) {
        outcome = { result: 'failed', reason: brief(e) };
      }
    }
    void this.close(t, p, outcome, s);
    return outcome;
  }
  // Adds the schedule of proposal p of topic t for who confirmed it, or changes it, and returns its copy; throws when it cannot: its
  // binding is gone, the schedule it changes is gone, a mode into schedule's topic has ended, or its time no longer runs.
  apply(t: Destination, p: Proposal, who: Decider) {
    if (p.kind === 'add') {
      const createdBy = { topicId: t.id, ...(who === 'web' ? { web: true } : { openId: who.openId }) };
      return this.schedules.add({ bindingId: t.bindingId, ...p.fields, createdBy });
    }
    const s = this.store.data.schedules.find((x) => x.id === p.scheduleId);
    if (s?.bindingId !== t.bindingId) throw Error('定时任务不存在');
    return this.schedules.update(s.id, p.fields);
  }
  // The proposals that wait for the owner to confirm them: with their card posted, and not expired yet, whether or not the timer drew them as
  // expired (see expire). Each with its topic, what its card tells of the schedule (see factsOf), with the task of the schedule that it changes
  // as it is now, its next runs from now (none for one that something else triggers), its task, when its card went out (it lives for wait,
  // see propose) and when it expires.
  waitingProposals(): Promise<Found<ProposalWait>> {
    const now = this.now();
    const topicText = (t: Destination) => `话题「${t.title}」（ID ${t.id}）提交的定时任务`;
    return foundIn(this.store.routes(), topicText, (t) => {
      const p = this.store.routing.proposal(t.id);
      if (!p?.messageId || p.expiresAt <= now) return [];
      const { card, next = [] } = this.view(t, p, now);
      const { current, ...facts } = factsOf(card);
      return [
        {
          kind: 'proposal' as const,
          topic: t,
          proposalId: p.id,
          ...facts,
          ...(current && p.before && { current: { ...current, task: p.before.task } }),
          next,
          task: p.fields.task,
          since: p.expiresAt - wait,
          expiresAt: p.expiresAt,
        },
      ];
    });
  }
  // Draws the cards of the proposals that expired without a click as expired. Never rejects; resolves once they are drawn.
  expire() {
    const now = this.now();
    return Promise.all(
      this.store.routes().flatMap((t) => {
        const p = this.store.routing.proposal(t.id);
        return p && p.expiresAt <= now ? [this.close(t, p, { result: 'expired' })] : [];
      }),
    );
  }
  // Drops proposal p of topic t and draws its card as outcome (see settledCard), a confirmed one with schedule s and its next runs. At most
  // once, like the other cards: the record goes before Feishu is called, and a failed update is only logged. Resolves once drawn; never rejects.
  close(t: Destination, p: Proposal, outcome: Outcome, s?: Schedule) {
    this.store.routing.clear(t.id, p);
    if (outcome.result === 'cancelled' || outcome.result === 'expired')
      this.log(t, `定时任务的确认卡片${outcome.result === 'cancelled' ? '已取消' : '已过期'}`);
    const done = (async () => {
      try {
        const v = this.view(t, p, s?.handledUntil);
        if (s) v.card.scheduleId = short(s);
        await this.updateCard(this.app(t.appId), p.messageId, settledCard(v.card, outcome));
      } catch (e) {
        this.log(t, `确认卡片未能更新，${brief(e)}`, 'error');
      }
    })().finally(() => this.drawing.delete(p.id));
    this.drawing.set(p.id, done);
    return done;
  }
  // What the cards of proposal p of topic t show (see schedule-cards.ts) as card, with the runs after from, when given, as next: their
  // instants, and as wall times in the card. A change shows the name that the schedule had, which is how people know it.
  view(t: Destination, p: Proposal, from?: number): { next: number[] | undefined; card: View } {
    const f = p.fields,
      b = this.binding(t),
      messageTriggered = f.trigger === 'message',
      names = { name: scheduleName(f), ...(p.before && { formerName: scheduleName(p.before) }) };
    if (f.trigger === 'event') {
      return {
        next: undefined,
        card: {
          kind: p.kind,
          ...names,
          ...(p.scheduleId && { scheduleId: short({ id: p.scheduleId }) }),
          trigger: 'event',
          phrase: '收到外部事件时',
          cooldown: f.cooldown,
          ...(p.before && { formerCooldown: p.before.cooldown }),
          ...(f.idField && { idField: f.idField }),
          task: f.task,
          taskChanged: !!p.before && p.before.task !== f.task,
          mode: f.mode,
          here: f.topicId === t.id,
          ...(f.mode === 'into' && f.topicId && this.store.isResident(f.topicId) && { resident: true }),
          topicTitle: this.topic(f.topicId)?.title,
          binding: b?.name ?? '已删除的绑定',
        },
      };
    }
    if (messageTriggered) {
      const existing = p.scheduleId ? this.store.data.schedules.find((x) => x.id === p.scheduleId) : undefined;
      const triggerPhrase = existing
        ? this.schedules.describeSchedule(existing, this.now()).cronPhrase
        : '群里其他机器人';
      return {
        next: undefined,
        card: {
          kind: p.kind,
          ...names,
          ...(p.scheduleId && { scheduleId: short({ id: p.scheduleId }) }),
          trigger: 'message',
          phrase: triggerPhrase,
          task: f.task,
          taskChanged: !!p.before && p.before.task !== f.task,
          mode: f.mode,
          here: f.topicId === t.id,
          topicTitle: this.topic(f.topicId)?.title,
          binding: b?.name ?? '已删除的绑定',
        },
      };
    }
    const cron = f.cron!,
      timeZone = f.timeZone!,
      changed = p.before && (p.before.cron !== cron || p.before.timeZone !== timeZone);
    const next = from == null ? undefined : upcoming(parseCron(cron), timeZone, from, shown);
    return {
      next,
      card: {
        kind: p.kind,
        ...names,
        ...(p.scheduleId && { scheduleId: short({ id: p.scheduleId }) }),
        trigger: triggerOf(f),
        phrase: phrase(parseCron(cron)),
        cron,
        timeZone,
        ...(next && { next: next.map((x) => when(x, timeZone, { weekday: true })) }),
        task: f.task,
        taskChanged: !!p.before && p.before.task !== f.task,
        mode: f.mode,
        here: f.topicId === t.id,
        topicTitle: this.topic(f.topicId)?.title,
        binding: b?.name ?? '已删除的绑定',
        // Only a change has a time before.
        ...(changed &&
          p.before?.cron &&
          p.before?.timeZone && {
            before: { phrase: phrase(parseCron(p.before.cron)), cron: p.before.cron, timeZone: p.before.timeZone },
          }),
      },
    };
  }
  binding(t: Destination) {
    return this.store.binding(t.bindingId);
  }
  topic(id: string | undefined) {
    return id ? this.store.routes().find((t) => t.id === id) : undefined;
  }
  log(t: Destination, text: string, level?: 'info' | 'error') {
    const b = this.binding(t);
    this.store.log('定时任务', (b ? b.name + '：' : '') + text, level);
  }
}
