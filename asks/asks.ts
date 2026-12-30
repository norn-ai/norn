import { enqueue, publicText, uuid } from '../store/core.ts';
import { handoffInput, handoffText, replyText } from '../sessions/handoff.ts';
import { isSilentReply, noSupplement } from '../sessions/silent-reply.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import { chosenConfig, chosenConfigText, startableConfigs, whereItRunsNow } from '../capabilities/agent-configs.ts';
import { withoutAttachments } from '../feishu/attachments.ts';
import { stateOf, waitingRequest, waitsOf, webAnswer } from '../topics/session-requests.ts';
import { refused } from '../tasks/decisions.ts';
import { foundIn } from '../tasks/owner-waits.ts';
import { askerTag, sessionRefOf } from '../topics/topics.ts';
import { idleExitMs } from '../topics/lifecycle.ts';
import { sessionWords, statusWords, taskWords } from '../topics/opened-topics.ts';
import type { Store } from './storage.ts';
import type { Ask, Delegation } from './contracts.ts';
import type { Binding, Person } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { SessionRef, Topic } from '../topics/contracts.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type {
  Consumer,
  FailureReason,
  SessionInput,
  SessionEvent,
  SessionEventType,
  SessionId,
  SessionReport,
  SessionStanding,
  SessionState,
  SessionStatus,
} from '../sessions/session-types.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { Workspaces } from '../capabilities/workspaces.ts';
import type { Topics } from '../topics/topics.ts';
import type { AskModel } from '../capabilities/model.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { RequestRef } from '../sessions/requests.ts';
import type { WebDecision } from '../tasks/decisions.ts';
import type { Found } from '../tasks/owner-waits.ts';
import type { AskFacts, AskLinks } from '../tasks/graph.ts';
import type { BlockedWait, RequestWait, UnansweredAsk } from '../tasks/waiting.ts';

// Background asks: the requests that an agent makes of another with norn task ask without naming a chat, such as a review or a diagnosis,
// which nothing of Feishu shows. Each is a session of its own (see sessions/sessions.ts) under the id of the ask, whose agent the capability
// layer starts in a workspace of its own (see AgentSpecs) of an agent configuration that routing chooses on the binding of the owner's direct
// chat (see routeTask). The request, and every later message that an agent sends with norn task ask --topic <id>, is an input of the
// session that names who sent it as its consumer, so that every outcome of it reaches that agent: a reply, a turn that ended without one, a
// failure, an agent that waits in its terminal or on a request, a machine that is offline.
//
// Who asks first is the default consumer of the session of the ask besides (see Sessions.open): it gets what comes of the inputs that name
// no consumer and the final reply of each turn that takes no input, such as the turn that the agent writes once the help that it asked for
// came back, one that reports background work, or one that someone typed into its terminal. What answers another agent that said more with
// ask --topic goes to that agent alone. Who asks is a topic, which reads under its consumer and hands what it reads to its agent, whichever
// session it has by then (see topicConsumer), or another ask, whose session gets it from the session layer as inputs of its own.
//
// The command answers before the agent is ready, with the id that every outcome names, so the time before the session exists (routing, the
// workspace, the start of the agent) is this plugin's: a failure there, or a restart that cut it, tells the asker in the same words that the
// session layer would (see fail). An ask whose session saw nothing for 7 days is closed, so that its workspace can go; it cannot be continued
// after that. Its agent exits after 2 hours idle meanwhile, and the next input starts it again on its conversation (see
// SessionSpec.idleExitAfter).
//
// A delegation (norn task delegate) is an ask whose inputs name no consumer, and whose session has no default consumer: a coordinator
// that works for hours, asking helpers and checking on them, would otherwise wake its delegator with every turn. Only the agent knows when
// the work is done, so it reports with norn task end, and this plugin hands that report, with the final reply of its turn, to the delegator
// once (see delegationNews). What the agent cannot report itself, as an exit or a wait in its terminal, this plugin tells the delegator
// once, from the session's own events; and an agent that sits idle without a report is reminded, itself and not the delegator (see
// remindIfIdle). What an asker or a delegator that is gone cannot be told, an owner hears in person (see tell).

// The label that marks the sessions of asks.
export const pluginLabel = 'ask';
// The group that the runtime shows the agents of asks under.
export const askGroup = '后台调用';
// How long an ask stays open without activity in its session.
export const askLifetimeMs = 7 * 24 * 3600000;
// The events of its session that an ask reads for itself: the end of each input, which settles who still waits for something, and the end
// of the session.
const consumedTypes: SessionEventType[] = ['turn.ended', 'failed', 'closed'];
// The events that a delegation reads besides: the reports of its agent, and the waits that the delegator hears of (see delegationNews).
const delegationTypes: SessionEventType[] = [...consumedTypes, 'ended', 'stuck', 'request.opened'];
// The failures of inputs of a delegation that the delegator hears of: the agent left a turn, could not start, or may not have got what it was
// given. A session that closed says so with its closed event, and inputs are withdrawn only by the layers above, which tell no delegator.
const toldFailures: readonly FailureReason[] = ['exited', 'start_failed', 'kind_unsupported', 'not_delivered'];
// How long a delegated agent sits idle without a report before it is reminded, and the least time between two reminders, so that an agent
// that waits on something it cannot name is not reminded over and over. The tick runs every 10 seconds, so a reminder comes within 10
// seconds of its time, and a restart in between changes nothing (see remindIfIdle).
const remindAfterMs = 10 * 60000;
const remindGapMs = 30 * 60000;
// The start of the input id of a reminder: one id for each idle time of a delegation, so that the session takes a reminder once.
const reminderPrefix = 'delegation-reminder:';
const isReminder = (input: string) => input.startsWith(reminderPrefix);
// The statuses of a session whose agent has nothing to do: it runs idle, or it exited and the next input starts it again.
const idleStatuses: readonly SessionStatus[] = ['idle', 'suspended'];
// The external consumer under which the session layer reads the events of the session of ask id for it (see read).
export const consumerOf = (id: string) => `ask-${id}`;
// Why an ask that a restart of the control plane found starting fails.
const interruptedReason = '控制面重启时 Agent 还在启动，请求中断了';
// How long what failed waits before it is tried again, a release or a message to the owners: from the first wait, doubled on each failure,
// up to the longest.
const retryMs = { first: 60000, max: 3600000 };
type Retry = { at: number; waitMs: number };
const logKind = '后台调用';

const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
const short = (ask: Ask) => ask.id.slice(0, 8);
// Ask ask in a line of the log.
const askText = (ask: Ask) => `后台会话「${ask.title}」（ID ${ask.id}）`;

// What command, norn message or norn schedule, tells the agent of an ask: they show cards in a Feishu thread for the owner to decide on, and
// an ask has none. What it has goes into its reply, which reaches who asked.
const cardsRefusal = (command: string) =>
  `${command} 不能在后台会话里用：这个会话是另一个 Agent 用 norn task ask 在后台请来的，飞书里没有它的线程，所有者看不到要确认的卡片。` +
  '把要说的写进回复，提请求的 Agent 会收到';
// What command tells the agent of a delegation instead, whose replies go back to nobody.
const delegatedCardsRefusal = (command: string) =>
  `${command} 不能在后台会话里用：这件事是另一个 Agent 用 norn task delegate 在后台交办给你的，飞书里没有你的线程，所有者看不到要确认的卡片。` +
  '要让交办给你的 Agent 知道的，写进 norn task end 的汇报';
// What norn task bind tells the agent of an ask.
const bindRefusal = '这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题';

// The delegator as the texts of a delegated agent name it: the title and the id of the topic or the ask that delegated, which norn task ask
// --topic takes.
type Named = { title: string; id: string };

// How the agent of a delegation asks the delegator to decide something: with norn task ask --topic, whose answer comes back to it, when
// the delegator takes that; otherwise in a report that it gave up, which the delegator answers with more to do.
function askBackWords(delegator: Named | undefined, asksBack: boolean) {
  if (delegator && asksBack) return `用 norn task ask --topic ${delegator.id} --text <问题> 问它`;
  return '用 norn task end --dropped 汇报，原因里写清要它决定什么';
}

// What follows the goal in the first input of a delegated agent: who delegated it, that its replies go back to nobody, how to report and
// when, and how to ask the delegator.
function delegationNote(delegator: Named | undefined, asksBack: boolean) {
  const who = delegator ? `「${delegator.title}」（ID ${delegator.id}）的 Agent` : '另一个 Agent';
  const decided =
    delegator && asksBack ? '，它的回答会交给你。' : '；它决定以后会用 norn task delegate --topic 把要求交给你。';
  return (
    `[Bridge] 这件事是${who} 用 norn task delegate 交办给你的，你在一个后台会话里做，飞书里没有你的话题。` +
    '你的回复不会自动交给它。做完了，或者决定不做了，用 norn task end --achieved 或 --dropped --reason <结果或原因> 汇报，' +
    '汇报和那一轮的最终回复会交给它一次；还有后台任务（例如部署、测试）在跑时，等它结束再汇报。' +
    `需要它决定的事，${askBackWords(delegator, asksBack)}${decided}`
  );
}

// What a delegated agent that sat idle without a report reads (see remindIfIdle): it decides itself, Bridge only reminds.
function reminderText(delegator: Named | undefined, asksBack: boolean) {
  return (
    '[Bridge] 你空闲了一段时间，还没有汇报交办给你的事。做完了，或者决定不做了，用 norn task end 汇报；' +
    `还在等后台任务，就继续等它结束；需要发起方决定的事，${askBackWords(delegator, asksBack)}。`
  );
}

// What the delegator reads of report, which the agent of source made in a turn whose final reply was reply: the report as the session
// layer words it, and the reply under it, cut as a hand-off cuts it.
function reportText(source: Named, report: SessionReport, reply: string | undefined) {
  const reported = handoffText(source, { type: 'ended', ...report })!;
  const text = reply?.trim();
  return text ? `${reported}\n这一轮的最终回复：\n${replyText(text)}` : reported;
}

// What the delegator of a delegation hears, and what the delegation keeps no more once the delegator has it.
type News = { input: SessionInput; settle?: () => void };

// Delegation d handed its report on. Nothing is owed after it, unless more came for the agent while the report waited (see
// Delegation.owedAfterReport): a report on that is still owed.
function reported(d: Delegation) {
  d.owed = d.owedAfterReport === true;
  delete d.report;
  delete d.owedAfterReport;
}

// The start of the agent of the session of an ask, which always starts its agent rather than taking one over.
function startOf(session: SessionState | undefined) {
  const agent = session?.spec.agent;
  return agent && 'start' in agent ? agent.start : undefined;
}

// What the waiting view says that the agent of an ask is doing: starting while the ask starts, else what its session does.
function statusOf(ask: Ask, session: SessionState | undefined) {
  if (ask.state === 'starting') return statusWords.starting;
  if (!session) return statusWords.closed;
  return sessionWords(session);
}

// What ask asks: who asks, the title and the text of the request, the binding of the owner's direct chat that routes it, the opener of the
// asker, and the project and the agent configuration that the request named, if it did.
export type AskRequest = {
  asker: Consumer;
  title: string;
  text: string;
  binding: Binding;
  opener?: Person;
  projectId?: string;
  agentConfigId?: string;
};

// Where the agent of an ask works (see Asks.placeOf).
export type AskPlace = { ask: string; title: string; project?: string };

type Deps = {
  sessions: Pick<
    Sessions,
    | 'open'
    | 'configure'
    | 'send'
    | 'subscribe'
    | 'consume'
    | 'forget'
    | 'get'
    | 'standings'
    | 'waiting'
    | 'answer'
    | 'close'
    | 'settled'
    | 'finalReply'
  >;
  agents: Pick<AgentSpecs, 'agentSpec' | 'releaseWorkspace'>;
  // The record of the workspaces of the capability layer, where routing reserves the branch of an ask.
  workspaces: Pick<Workspaces, 'record' | 'reserve'>;
  topics: Pick<Topics, 'topicOfConsumer' | 'handOff' | 'tellOwners'>;
  askModel: AskModel;
  // Whether machine m can start an agent now, which takes its runtime, and whether its client is connected to the control plane, whatever its
  // runtime does (see whereItRunsNow).
  online: (m: Machine) => boolean;
  connected: (m: Machine) => boolean;
  now?: () => number;
};

export class Asks {
  #store: Store;
  #deps: Deps;
  #now: () => number;
  // In memory: the queue of each ask, so that what is done for one ask (its start, its events, its close) never overlaps.
  #queues = new Map<string, Promise<unknown>>();
  // In memory: what stops the reading of the events of each open ask.
  #readings = new Map<string, () => void>();
  // In memory: the releases under way, which go outside the queue of their ask, and when a release or a message to the owners that failed is
  // tried again, by the id of the ask.
  #releasesUnderWay = new Set<string>();
  #releaseRetries = new Map<string, Retry>();
  #ownerRetries = new Map<string, Retry>();
  // In memory: the work under way, which settled waits for.
  #pending = new Set<Promise<unknown>>();
  #stopped = false;

  constructor(store: Store, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  // Goes on from where the records are, after the session layer started: an ask that was starting finds out whether its session opened (see
  // resume), an open ask reads the events of its session on from where it got and makes its asker the default consumer of its session (see
  // keepAsker), which changes nothing for a session that has it already and gives it to the session of an ask that a release before this one
  // opened, and what waits to be released is released.
  start() {
    for (const ask of this.#store.data.asks) {
      if (ask.state === 'starting') this.#track(this.#queue(ask.id, () => this.#resume(ask)));
      else if (ask.state === 'open') {
        this.#read(ask);
        this.#track(this.#queue(ask.id, () => this.#keepAsker(ask)));
      }
    }
    this.#releaseDue();
  }

  // Stops reading the events of the asks. Work under way is left as it is; the records let the next Asks go on.
  stop() {
    this.#stopped = true;
    for (const stop of this.#readings.values()) stop();
    this.#readings.clear();
  }

  // Resolves once the asks and their sessions have done all that follows from what happened so far. For tests.
  async settled() {
    for (;;) {
      await this.#deps.sessions.settled();
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  // Records a background ask of request and starts it in its queue (see begin); resolves to the ask, whose id the asker uses from then on,
  // before its agent is ready.
  async ask(request: AskRequest): Promise<Ask> {
    return this.#record(request, request.asker);
  }

  // Records a delegation of request, a background ask whose inputs name no consumer, and starts it as ask does. Its delegator is the asker,
  // which gets the reports of its agent and what the agent cannot report itself (see delegationNews); asksBack says whether the agent can
  // ask the delegator with norn task ask --topic.
  async delegate(request: AskRequest & { asksBack: boolean }): Promise<Ask> {
    const delegator = request.asker;
    return this.#record(request, delegator, { delegator, asksBack: request.asksBack, owed: true });
  }

  // Records the ask of request from asker, a delegation when delegation is given, and starts it in its queue (see begin). The first input of
  // an ask names the asker as its consumer, that of a delegation nobody (see handOver).
  async #record(request: AskRequest, asker: Consumer, delegation?: Delegation): Promise<Ask> {
    const id = uuid();
    const now = this.#now();
    const ask: Ask = {
      id,
      title: request.title,
      asker,
      bindingId: request.binding.id,
      appId: request.binding.appId,
      ...(request.opener && { opener: request.opener }),
      text: request.text,
      ...(request.projectId && { projectId: request.projectId }),
      ...(request.agentConfigId && { agentConfigId: request.agentConfigId }),
      state: 'starting',
      askers: delegation ? {} : { [id]: asker },
      unanswered: delegation ? [] : [id],
      createdAt: now,
      lastInputAt: now,
      ...(delegation && { delegation }),
    };
    this.#store.data.asks.push(ask);
    this.#store.save();
    const what = delegation ? '交办了' : '提了请求';
    this.#store.log(logKind, `Agent 在后台${what}「${ask.title}」（${short(ask)}）`);
    this.#track(this.#queue(id, () => this.#begin(ask)));
    return ask;
  }

  // The ask with id id, if there is one.
  find(id: string) {
    return this.#store.data.asks.find((a) => a.id === id);
  }

  // Gives text to the agent of the ask with id id, as a message of caller, which gets its outcome, after tag, which says who sends it (see
  // AgentTasks.continueAsk). Rejects, with what to tell the agent, while the ask starts and once it ended.
  async continue(id: string, from: Consumer, tag: string, text: string) {
    const ask = this.find(id);
    if (!ask) throw Error(`没有这个后台会话：${id}`);
    if (ask.state === 'starting') throw Error(`后台会话「${ask.title}」还在启动，等它回复以后再接着说`);
    if (ask.state !== 'open')
      throw Error(`后台会话「${ask.title}」已经结束，不能接着说；需要的话用 norn task ask 重新提`);
    const caller = from;
    const input = uuid();
    // Recorded before the input goes in, so that its outcome finds whom it is for.
    ask.askers[input] = caller;
    ask.unanswered.push(input);
    ask.lastInputAt = this.#now();
    this.#store.save();
    try {
      await this.#deps.sessions.send(id, { id: input, text: `${tag} ${text}` }, { replyTo: caller });
    } catch (e) {
      delete ask.askers[input];
      ask.unanswered = ask.unanswered.filter((waiting) => waiting !== input);
      this.#store.save();
      if (e.code === 'closed' || e.code === 'session_not_found')
        throw Error(`后台会话「${ask.title}」已经结束，不能接着说；需要的话用 norn task ask 重新提`);
      throw e;
    }
    this.#store.log(logKind, `Agent 接着问了后台会话「${ask.title}」（${short(ask)}）`);
    return ask;
  }

  // Gives text, more to do, to the agent of the delegation with id id from its delegator from, as an input that names no consumer, like the
  // first: a report is owed again, which reaches from (see give). In the queue of the ask, so that what its events do to the delegation never
  // overlaps. Rejects, with what to tell the agent, while the delegation starts and once it ended.
  async redelegate(id: string, from: Consumer, text: string) {
    const ask = this.find(id);
    if (!ask?.delegation) throw Error(`没有这个交办出去的后台会话：${id}`);
    if (ask.state === 'starting') throw Error(`后台会话「${ask.title}」还在启动，等它开始做以后再追加要求`);
    const ended = () => Error(`后台会话「${ask.title}」已经结束，不能追加要求；需要的话用 norn task delegate 重新交办`);
    if (ask.state !== 'open') throw ended();
    return this.#track(
      enqueue(this.#queues, id, async () => {
        try {
          await this.#give(ask, { id: uuid(), text: `${askerTag} ${text}` }, from);
        } catch (e) {
          if (e.code === 'closed' || e.code === 'session_not_found') throw ended();
          throw e;
        }
        this.#store.log(logKind, `Agent 给交办出去的后台会话「${ask.title}」（${short(ask)}）追加了要求`);
        return ask;
      }),
    );
  }

  // Hands input, which Bridge has for the agent of the open ask with id id, such as an event on a link that the ask holds (see AgentRefs), to
  // its session as an input that names no consumer (see give): what the agent concludes on it goes to the default consumer of the session,
  // the asker of an ask, and a delegation owes its delegator a report on it again, as when the delegator gives it more to do. In the queue of
  // the ask, as redelegate; takes says there, just before, whether the ask still takes it, for a caller whose input is only for an ask in
  // some state that may change meanwhile, such as an event on a link that the ask holds (see AgentRefs.deliver). Resolves to whether the
  // session has it, which it also has when it got the same input id before; an ask that is not open, or whose session ended, takes nothing.
  async handOff(id: string, input: SessionInput, takes: (ask: Ask) => boolean = () => true) {
    return this.#track(
      enqueue(this.#queues, id, async () => {
        const ask = this.find(id);
        if (ask?.state !== 'open' || !takes(ask)) return false;
        try {
          await this.#give(ask, input);
        } catch (e) {
          if (e.code === 'closed' || e.code === 'session_not_found') return false;
          throw e;
        }
        return true;
      }),
    );
  }

  // Whether caller, the agent of a command (see capabilities/commands.ts), is held by the session of an ask, by the session's labels.
  holds(caller: Pick<Caller, 'labels'>) {
    return caller.labels?.plugin === pluginLabel;
  }

  // The ask whose session holds caller's agent, while its record is there.
  askOf(caller: Pick<Caller, 'session' | 'labels'>) {
    return this.holds(caller) ? this.find(caller.session!) : undefined;
  }

  // The app of the ask of a session (the app of the binding that it routes on), whose owners hear what the machine of the ask does (see
  // OutageNotices); nothing for another session, or once the record of the ask is gone.
  appOf(session: Pick<Caller, 'session' | 'labels'>) {
    return this.askOf(session)?.appId;
  }

  // Where the agent of caller works while the session of an ask holds it, as AgentKnowledge notes who wrote: the ask, its title and the
  // project of the ask. It has no chat whose messages it could name.
  placeOf(caller: Pick<Caller, 'session' | 'labels'>): AskPlace | undefined {
    const ask = this.askOf(caller);
    if (!ask) return undefined;
    return { ask: ask.id, title: ask.title, ...(ask.projectId && { project: ask.projectId }) };
  }

  // The asks' rules for commands that other modules register, for the agents of asks: an ask ends with its request, so its agent cannot bind
  // itself to a topic, and it has no thread for the cards of norn message and norn schedule.
  register(commands: Commands) {
    commands.guard('tasks', (caller) => (this.holds(caller) ? bindRefusal : undefined), ['bind']);
    commands.guard('messages', (caller) => this.#cardsRefusal(caller, 'norn message'));
    commands.guard('schedules', (caller) => this.#cardsRefusal(caller, 'norn schedule'));
  }

  // What command, of norn message or norn schedule, tells the agent of caller when an ask holds it, by whether it is a delegation; nothing for
  // any other agent.
  #cardsRefusal(caller: Pick<Caller, 'session' | 'labels'>, command: string) {
    if (!this.holds(caller)) return undefined;
    return this.askOf(caller)?.delegation ? delegatedCardsRefusal(command) : cardsRefusal(command);
  }

  // The asks whose answer has not come back, which the owner waits on (see tasks/waiting.ts): one that starts, or an open one with inputs
  // that have no outcome yet, or a delegation whose report is owed, from askers that are still there (see places). Each with what its agent
  // is doing and since when: its latest input.
  async unanswered(): Promise<Found<UnansweredAsk>> {
    const there = this.#store.data.asks.filter((ask) => ask.state === 'starting' || ask.state === 'open');
    return foundIn(there, askText, async (ask) => {
      const waiting = ask.unanswered.map((input) => ask.askers[input]).filter((asker) => asker !== undefined);
      if (ask.delegation?.owed) waiting.push(ask.delegation.delegator);
      const askers = this.#places(waiting);
      if (!askers.length) return [];
      const session = ask.state === 'open' ? await this.#sessionState(ask.id) : undefined;
      return [{ kind: 'ask', topic: ask, askers, status: statusOf(ask, session), since: ask.lastInputAt }];
    });
  }

  // The askers that are still there, each once, as the asks or the topics that they are: an ask while it starts or is open, and a topic while
  // its binding is there, since what comes for it opens it again when its session closed (see Topics.handOff).
  #places(askers: Consumer[]) {
    const places: (Topic | Ask)[] = [];
    for (const asker of askers) {
      const place = this.#placeOf(asker);
      if (place && !places.includes(place)) places.push(place);
    }
    return places;
  }

  // Only live askers can receive more replies.
  #placeOf(asker: Consumer) {
    const place = this.#recordOf(asker);
    if (place && 'askers' in place && !['starting', 'open'].includes(place.state)) return;
    return place;
  }

  // A closed ask no longer receives replies but still identifies where a request originated.
  #recordOf(asker: Consumer): Topic | Ask | undefined {
    if ('external' in asker) return this.#deps.topics.topicOfConsumer(asker);
    return this.find(asker.session);
  }

  // Follow the original request through nested asks and delegations, never a later sender.
  originTopic(ask: Ask): Topic | undefined {
    const seen = new Set<string>();
    let place: Topic | Ask | undefined = ask;
    while (place && 'askers' in place) {
      if (seen.has(place.id)) return undefined;
      seen.add(place.id);
      const from: Consumer | undefined = place.delegation?.delegator ?? place.asker;
      place = from && this.#recordOf(from);
    }
    return place;
  }

  // The ask with id id as norn task agents lists its agent: its title, and how the job stands, by the latest report of its session.
  async described(id: string) {
    const ask = this.find(id);
    if (!ask) return undefined;
    const report = (await this.#sessionState(id))?.report;
    const task = report ? taskWords[report.achieved ? 'achieved' : 'dropped'] : taskWords.open;
    return { id, title: ask.title, task };
  }

  // Where the conversation of the agent of the ask with id id is read, for norn task history and the console: the machine, the kind of agent,
  // the conversation and the directory, from its session while it is there and from the ask once it is gone. Nothing for an id of no ask.
  async transcriptOf(id: string) {
    const ask = this.find(id);
    if (!ask) return undefined;
    const session = await this.#sessionState(id);
    const start = startOf(session);
    return {
      machineId: session?.spec.agent.machine ?? ask.machineId,
      kind: start?.kind ?? ask.kind,
      conversation: session?.conversation ?? ask.conversation,
      cwd: start?.cwd ?? ask.cwd,
    };
  }

  // What the agents of the open asks wait on that only the owner can give (see tasks/waiting.ts): the requests that can be answered now, and
  // the waits in a terminal. An ask has no thread, so nothing of Feishu shows its requests: the owner answers on the web page (see decide) or
  // in the terminal. An ask whose machine is offline waits on the machine, not on the owner.
  async waitingAgents(): Promise<Found<RequestWait | BlockedWait>> {
    const waiting = await this.#deps.sessions.waiting();
    const open = this.#store.data.asks.filter((ask) => ask.state === 'open' && waiting.has(ask.id));
    return foundIn(open, askText, async (ask) => {
      const { requests, terminal } = await waitsOf(this.#deps.sessions, ask.id);
      return [
        ...requests.map((wait) => ({ kind: 'request' as const, topic: ask, session: ask.id, ...wait })),
        ...(terminal ? [{ kind: 'blocked' as const, topic: ask, ...terminal }] : []),
      ];
    });
  }

  // What the owner decided on the web page about the request that ref names, of the agent of the ask with id id (see ApiPending): resolves
  // once the agent has the answer. Rejects with invalid_request for an answer that the request does not take, with settled when the ask ended,
  // with request_answering when somebody else answers it, with request_not_found when the agent does not wait on it any more, and with what
  // the session layer says when the answer does not get through or nobody knows whether it did (see mayHaveTakenEffect); the request then
  // waits as before.
  async decide(id: string, ref: RequestRef, decision: WebDecision): Promise<void> {
    const ask = this.find(id);
    if (ask?.state !== 'open') throw refused('settled', '这个后台会话已经结束，请求已失效');
    const request = await waitingRequest(this.#deps.sessions, id, ref);
    await this.#deps.sessions.answer(id, request, webAnswer(request, decision));
    this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）的请求 #${ref.id} 已在网页上回答`);
  }

  // The asks as the console shows them: the title, who asked and whether it delegated, how it stands, and the status and the latest report of
  // its session, which the ask keeps once it closed (see closed).
  async view() {
    const standings = await this.#standings();
    return this.#store.data.asks.map((ask) => this.#viewOf(ask, standings.get(ask.id)));
  }

  // How the sessions of the open asks stand, by the ids of the asks, read at once for a view that shows every ask.
  #standings(): Promise<Map<SessionId, SessionStanding>> {
    const open = this.#store.data.asks.filter((ask) => ask.state === 'open');
    return this.#deps.sessions.standings(open.map((ask) => ask.id));
  }

  // Ask ask as the console shows it, whose session stands as session says while it is open.
  #viewOf(ask: Ask, session: SessionStanding | undefined) {
    const report = session?.report ?? ask.report;
    return {
      id: ask.id,
      title: ask.title,
      ...this.#askerOf(ask),
      ...(ask.delegation && { delegated: true as const }),
      bindingId: ask.bindingId,
      state: ask.state,
      ...(ask.error && { error: ask.error }),
      ...(session && { status: session.status }),
      ...(report && { report }),
      createdAt: ask.createdAt,
      lastActiveAt: session?.lastActiveAt ?? ask.closedAt ?? ask.lastInputAt,
      ...(ask.closedAt !== undefined && { closedAt: ask.closedAt }),
    };
  }

  // What the graph of root sessions and their trees needs of each ask (see tasks/graph.ts): what the console shows of it, and where its agent
  // runs, with whether that machine can be reached now.
  async graphFacts(): Promise<AskFacts[]> {
    const standings = await this.#standings();
    return this.#store.data.asks.map((ask) => ({
      ...this.#viewOf(ask, standings.get(ask.id)),
      ...whereItRunsNow(this.#store.data, ask, this.#deps.connected),
    }));
  }

  // What the place of each ask in the graph of sessions follows from (see tasks/graph.ts).
  graphLinks(): AskLinks[] {
    return this.#store.data.asks.map((ask) => ({
      id: ask.id,
      createdAt: ask.createdAt,
      asker: this.#askerOf(ask).asker,
      ...(ask.delegation && { delegated: true as const }),
    }));
  }

  // The topic or the ask that asked or delegated ask, and its title, while it is there.
  #askerOf({ asker }: Ask): { asker?: SessionRef; askerTitle?: string } {
    if (!asker) return {};
    const there = this.#recordOf(asker);
    return there ? { asker: sessionRefOf(asker), askerTitle: there.title } : {};
  }

  // Every 10 seconds: closes the asks whose session saw nothing for askLifetimeMs, reminds the agents of delegations that sit idle without a
  // report (see remindIfIdle), tells the owners what Feishu refused before (see tellOwners), and releases what the asks that ended still
  // hold. Never rejects.
  async tick() {
    for (const ask of this.#store.data.asks) {
      if (ask.forOwners && (this.#ownerRetries.get(ask.id)?.at ?? 0) <= this.#now())
        this.#track(this.#queue(ask.id, () => this.#tellOwners(ask)));
      if (ask.state !== 'open') continue;
      this.#track(this.#queue(ask.id, () => this.#closeIfOld(ask)));
      const d = ask.delegation;
      if (d) this.#track(this.#queue(ask.id, () => this.#remindIfIdle(ask, d)));
    }
    this.#releaseDue();
    await this.#track(Promise.resolve());
  }

  // In the queue of ask: closes its session when it saw nothing for askLifetimeMs. The close fails the inputs that still wait, which reaches
  // their askers, and its closed event ends the ask (see closed).
  async #closeIfOld(ask: Ask) {
    if (ask.state !== 'open') return;
    const session = await this.#sessionState(ask.id);
    if (!session || this.#now() - session.lastActiveAt < askLifetimeMs) return;
    this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）7 天没有动静，已关闭`);
    await this.#deps.sessions.close(ask.id);
  }

  // In the queue of ask, delegation d: reminds its agent of its report, as an input that names no consumer, when a report is owed, the agent
  // has sat idle for remindAfterMs since a turn that left no work in the background, nothing waits for it, and it was not reminded in this
  // idle time nor within remindGapMs. The turn of a reminder starts no new idle time (see delegationNews), so an agent that does not report
  // on a reminder is reminded again only after it did something else. The time of the reminder is saved before the reminder goes in, and
  // its input id is made from the idle time, so a restart reminds no agent twice. Bridge decides nothing for the agent, and the delegator
  // hears nothing of it.
  async #remindIfIdle(ask: Ask, d: Delegation) {
    if (ask.state !== 'open' || !d.owed || d.report || d.background || d.idleSince === undefined) return;
    const now = this.#now();
    if (now - d.idleSince < remindAfterMs) return;
    if (d.remindedAt !== undefined && (d.remindedAt >= d.idleSince || now - d.remindedAt < remindGapMs)) return;
    const session = await this.#sessionState(ask.id);
    if (!session || !idleStatuses.includes(session.status) || session.current.length || session.queued.length) return;
    d.remindedAt = now;
    this.#store.save();
    const text = reminderText(this.#named(d.delegator), d.asksBack);
    try {
      await this.#deps.sessions.send(ask.id, { id: `${reminderPrefix}${ask.id}:${d.idleSince}`, text });
    } catch (e) {
      this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）没能提醒 Agent 汇报，${brief(e)}`, 'error');
      return;
    }
    this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）空闲了一段时间还没有汇报，已提醒它的 Agent`);
  }

  // In the queue of ask, as it begins: routes it on its binding, prepares the workspace and the start of its agent, opens its session under
  // its id, and gives the agent the request (see handOver). A failure at any step ends the ask and tells the asker (see fail).
  async #begin(ask: Ask) {
    if (ask.state !== 'starting') return;
    const binding = this.#store.binding(ask.bindingId);
    if (!binding?.enabled) return this.#fail(ask, '所有者的单聊已经不存在或已停用');
    let config, choice;
    try {
      ({ config, choice } = await routeTask({
        store: this.#store,
        askModel: this.#deps.askModel,
        label: binding.name,
        fixedConfigId: binding.agentConfigId,
        task: withoutAttachments(ask.text ?? ''),
        projectId: ask.projectId ?? binding.defaultProjectId,
        candidates: this.#candidates(ask, binding),
        chosenConfigId: ask.agentConfigId,
        workspace: ask.id,
        workspaces: this.#deps.workspaces,
        randomPrefix: 'ask',
        onRouted: ({ project, branch, config: routed }) => {
          if (project) ask.projectId = project.id;
          if (branch) ask.branch = branch;
          ask.agentConfigId = routed.id;
          ask.machineId = routed.machineId;
          ask.kind = routed.kind;
          this.#store.save();
        },
      }));
    } catch (e) {
      return this.#fail(ask, brief(e));
    }
    let agent;
    try {
      agent = await this.#deps.agents.agentSpec(config, {
        project: ask.projectId,
        branch: ask.branch,
        workspace: ask.id,
        title: ask.title,
        group: askGroup,
      });
    } catch (e) {
      return this.#fail(ask, brief(e));
    }
    ask.cwd = agent.start.cwd;
    this.#store.save();
    const labels = { plugin: pluginLabel };
    try {
      await this.#deps.sessions.open(
        { title: ask.title, labels, agent, idleExitAfter: idleExitMs },
        { id: ask.id, ...(!ask.delegation && ask.asker && { defaultConsumer: ask.asker }) },
      );
    } catch (e) {
      return this.#fail(ask, brief(e));
    }
    // The configuration and how routing chose it, which only this start knows; the one that a request names was named by the asker.
    const machine = this.#store.data.machines.find((m) => m.id === config.machineId);
    const configNote =
      choice === 'chosen' ? `提请求的 Agent 指定了 Agent 配置「${config.name}」` : chosenConfigText(config, choice);
    this.#store.log(
      logKind,
      `后台会话「${ask.title}」（${short(ask)}）已在 ${machine?.name ?? config.machineId} 启动 Agent，${configNote}`,
    );
    await this.#handOver(ask);
  }

  // The configurations that the start of ask may run as: the one that the request named, or those that can start a topic of its binding now,
  // as a topic that the asker's opener opened would get (see startableConfigs).
  #candidates(ask: Ask, binding: Binding) {
    const members = ask.opener?.owner === false;
    if (ask.agentConfigId)
      return [
        chosenConfig(this.#store.data, this.#deps.online, {
          id: ask.agentConfigId,
          members,
          fixedConfigId: binding.agentConfigId,
        }),
      ];
    return startableConfigs(this.#store.data, this.#deps.online, { members, fixedConfigId: binding.agentConfigId });
  }

  // In the queue of ask, whose session is open: subscribes to its session and gives the agent the request, as the input whose id is the
  // ask's, whose outcomes go to the asker; then the ask is open and reads the events of its session. The goal of a delegation names no
  // consumer and carries how to report (see delegationNote), and the delegation reads more of the events of its session. Both are kept by
  // the session layer under their names, so doing them again after a restart changes nothing. A failure ends the ask and closes the
  // session.
  async #handOver(ask: Ask) {
    try {
      const d = ask.delegation;
      await this.#deps.sessions.subscribe(
        ask.id,
        { external: consumerOf(ask.id) },
        d ? delegationTypes : consumedTypes,
      );
      const request = `${askerTag} ${ask.text ?? ''}`;
      if (d) {
        const text = `${request}\n\n${delegationNote(this.#named(d.delegator), d.asksBack)}`;
        await this.#deps.sessions.send(ask.id, { id: ask.id, text });
      } else {
        await this.#deps.sessions.send(ask.id, { id: ask.id, text: request }, { replyTo: ask.asker! });
      }
    } catch (e) {
      return this.#fail(ask, brief(e));
    }
    ask.state = 'open';
    delete ask.text;
    this.#store.save();
    this.#read(ask);
  }

  // In the queue of ask, an open ask: makes its asker the default consumer of its session (see Sessions.configure), so that what the ask
  // concludes on what names no consumer reaches the asker, as for an ask that opens now (see begin). Doing it again changes nothing. A
  // delegation has none (see delegationNews), and nor has an ask without an asker. A session that ended meanwhile is left to the events
  // that end the ask.
  async #keepAsker(ask: Ask) {
    if (ask.delegation || !ask.asker) return;
    try {
      await this.#deps.sessions.configure(ask.id, { defaultConsumer: ask.asker });
    } catch (e) {
      if (e.code !== 'closed' && e.code !== 'session_not_found') throw e;
    }
  }

  // In the queue of ask, after a restart of the control plane: an ask whose session opened before the stop is handed over again, which
  // changes nothing of what was done (see handOver); one without a session lost its start and fails as interrupted.
  async #resume(ask: Ask) {
    if (ask.state !== 'starting') return;
    if (await this.#sessionState(ask.id)) return this.#handOver(ask);
    await this.#fail(ask, interruptedReason);
  }

  // Ends ask, which has no session that goes on, as failed for detail: its asker is told that the agent could not start, as the session
  // layer would say it (see handoffText), its session is closed when it was opened, and its workspace is released once routing named it,
  // also when its preparation never answered or never began (see AgentSpecs.releaseWorkspace). The delegator of a delegation is told the
  // same, once (see tell). They are told first: a stop of the control plane before the ask is recorded as failed fails it again at the next
  // start, under the same ids.
  async #fail(ask: Ask, detail: string) {
    const d = ask.delegation;
    const event = { type: 'failed' as const, inputs: [ask.id], reason: 'start_failed' as const };
    const text = handoffText({ title: ask.title, id: ask.id }, event, { detail })!;
    for (const [input, asker] of this.#waitingOnStart(ask))
      await this.#tell(ask, asker, { id: `ask-unstarted:${ask.id}:${input}`, text });
    if (d) d.owed = false;
    Object.assign(ask, { state: 'failed', error: detail, closedAt: this.#now(), askers: {}, unanswered: [] });
    delete ask.text;
    if (ask.machineId) ask.releasing = true;
    this.#store.save();
    this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）没能启动，${detail}`, 'error');
    await this.#stopReading(ask);
    await this.#closeSession(ask);
    this.#releaseDue();
  }

  // Who waits on the start of ask, each with the input that it waits on: the askers of the inputs that have no outcome, or the delegator of
  // a delegation whose report is owed.
  #waitingOnStart(ask: Ask): (readonly [string, Consumer])[] {
    const d = ask.delegation;
    if (d) return d.owed ? [[ask.id, d.delegator]] : [];
    return ask.unanswered.flatMap((input) => (ask.askers[input] ? [[input, ask.askers[input]] as const] : []));
  }

  // Tells asker, the asker of ask or its delegator, input, under an id of this plugin that makes the same telling once: a topic as what
  // another session hands it (see Topics.handOff), and another ask as an input of its session. What an asker that is gone cannot take, as a
  // topic whose chat was unbound or an ask that ended, is for the owners of the app, since nobody else would ever read it. Once this
  // resolves, the asker has the input or it is on disk for the owners, whom the queue of ask tells after what it does now: a stop of the
  // control plane before that is done makes this tell the same input again, which the record still has then.
  async #tell(ask: Ask, asker: Consumer, input: SessionInput) {
    let taken = true;
    try {
      if ('external' in asker) taken = await this.#deps.topics.handOff(asker, input);
      else await this.#deps.sessions.send(asker.session, input);
    } catch (e) {
      taken = false;
      this.#store.log(logKind, `${askText(ask)}的结果没有交给提请求的会话，${brief(e)}`);
    }
    if (taken) return;
    const waiting = ask.forOwners ?? [];
    if (!waiting.some((x) => x.id === input.id)) ask.forOwners = [...waiting, { id: input.id, text: input.text }];
    this.#store.save();
    this.#track(this.#queue(ask.id, () => this.#tellOwners(ask)));
  }

  // In the queue of ask: tells the owners of its app in person what its asker could not take (see tell). What Feishu refuses is told later
  // (see tick). The id of the input names it, so that a restart tells it to nobody twice.
  async #tellOwners(ask: Ask) {
    while (ask.forOwners?.length) {
      const [{ id, text }, ...rest] = ask.forOwners;
      const told = `一条后台会话的结果没有交出去，等它的会话已经不在了：\n${text}`;
      try {
        await this.#deps.topics.tellOwners(ask.appId, told, `ask ${ask.id} ${id}`);
      } catch (e) {
        this.#ownerRetries.set(ask.id, this.#retryAfter(this.#ownerRetries.get(ask.id)));
        this.#store.log(logKind, `${askText(ask)}的结果没能告诉所有者，${brief(e)}，之后会再试`, 'error');
        return;
      }
      if (rest.length) ask.forOwners = rest;
      else delete ask.forOwners;
      this.#ownerRetries.delete(ask.id);
      this.#store.save();
    }
  }

  // When what failed is tried again, whose last try waited as last says: the wait doubles with each failure.
  #retryAfter(last: Retry | undefined): Retry {
    const waitMs = last ? Math.min(last.waitMs * 2, retryMs.max) : retryMs.first;
    return { at: this.#now() + waitMs, waitMs };
  }

  // The delegator as the texts of a delegated agent name it: the topic or the ask that it is, while it is there.
  #named(delegator: Consumer): Named | undefined {
    const place = this.#placeOf(delegator);
    return place && { title: place.title, id: place.id };
  }

  // Has the session layer read the events of the session of ask for it, which handles each in the ask's queue (see handle), up to the close
  // of the session, which is its last event. The session layer keeps how far the ask got, and gives an event again when its handling failed
  // (see Sessions.consume).
  #read(ask: Ask) {
    if (this.#stopped || this.#readings.has(ask.id)) return;
    const handle = (event: SessionEvent) => this.#track(this.#queue(ask.id, () => this.#handle(ask, event)));
    this.#readings.set(ask.id, this.#deps.sessions.consume(consumerOf(ask.id), handle));
  }

  // Stops reading the events of the session of ask, which ended, and forgets its consumer, whose events nobody reads any more.
  async #stopReading(ask: Ask) {
    this.#readings.get(ask.id)?.();
    this.#readings.delete(ask.id);
    await this.#deps.sessions
      .forget(consumerOf(ask.id))
      .catch((e) =>
        this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）没能停止读会话，${brief(e)}`, 'error'),
      );
  }

  // In the queue of ask: settles the inputs that event ends, tells the delegator of a delegation what it hears of (see delegationNews), and
  // ends the ask when its session closed, saved. The askers get the outcomes from the session layer. A delegation owes its report until the
  // delegator has it, and the telling has an id of its own, so an event that is read again after a restart is told once.
  async #handle(ask: Ask, event: SessionEvent) {
    // The askers stay while the ask is open, for the inputs that wait (see unanswered) and to tell them if the ask fails.
    if (event.type === 'turn.ended' || event.type === 'failed')
      ask.unanswered = ask.unanswered.filter((input) => !event.inputs.includes(input));
    const d = ask.delegation;
    if (d && ask.state === 'open') {
      const news = this.#delegationNews(ask, d, event);
      this.#store.save();
      if (news) await this.#tell(ask, d.delegator, news.input);
      news?.settle?.();
    }
    if (event.type === 'closed') await this.#closed(ask);
    this.#store.save();
  }

  // What event of the session of ask, delegation d, keeps and what the delegator hears of it, if anything:
  // - A report of the agent is kept until the end of its turn, the latest of the turn winning, and then goes with the final reply of that
  //   turn; a turn that ends as the agent exits, or as the session closes, takes the report along without a reply. A report always goes,
  //   since only the agent knows that the work is done.
  // - What the agent cannot report itself goes while a report is owed: an input that failed for a reason the agent could not help (see
  //   toldFailures), a wait of the agent (in the terminal, on a start or on a draft in its composer), a request, the end of the session. A
  //   reminder that may not have reached the agent is no news for the delegator. What the agent waits on of its machine is no event of the
  //   session: the owner hears of it in person (see Sessions.machineWaits). Nothing else goes: the replies of the agent and the ends of its
  //   turns are its own.
  // - The end of a turn starts the idle time that a reminder waits on, unless the turn only answered a reminder, and says whether work runs
  //   in the background; an exit ends the idle time, since the delegator heard of it (see remindIfIdle).
  #delegationNews(ask: Ask, d: Delegation, event: SessionEvent): News | undefined {
    const source = { title: ask.title, id: ask.id };
    const told = (text: string) => ({ input: { id: `delegated:${ask.id}:${event.cursor}`, text } });
    const report = (reply?: string) => ({ ...told(reportText(source, d.report!, reply)), settle: () => reported(d) });
    switch (event.type) {
      case 'ended':
        d.report = { achieved: event.achieved, summary: event.summary };
        return undefined;
      case 'turn.ended':
        if (!event.inputs.length || !event.inputs.every(isReminder)) d.idleSince = event.at;
        if (event.backgroundPending) d.background = true;
        else delete d.background;
        if (d.report) {
          const final = this.#deps.sessions.finalReply(event);
          return report(final && isSilentReply(final) ? noSupplement : final?.text);
        }
        if (!d.owed || !event.error) return;
        const retryHint = `可以用 norn task delegate --topic ${ask.id} --text <内容> 再说一次。`;
        return { input: { id: event.error.id, ...handoffInput(source, event, { retryHint })! } };
      case 'failed':
        if (event.reason === 'exited') delete d.idleSince;
        if (d.report && (event.reason === 'exited' || event.reason === 'closed')) return report();
        if (!d.owed || !toldFailures.includes(event.reason)) return undefined;
        if (event.reason === 'not_delivered' && event.inputs.every(isReminder)) return undefined;
        return told(handoffText(source, event)!);
      case 'stuck':
      case 'request.opened': {
        // A paused journal that a session from before the owner's decision holds among its events says nothing (see handoffText).
        const text = handoffText(source, event);
        return d.owed && text ? told(text) : undefined;
      }
      case 'closed':
        if (d.report) return report();
        if (!d.owed) return undefined;
        return { ...told(handoffText(source, event)!), settle: () => (d.owed = false) };
      default:
        return undefined;
    }
  }

  // The session of ask closed: the ask is closed, keeps what it takes to read its conversation later, and its workspace is released.
  async #closed(ask: Ask) {
    if (ask.state !== 'open') return;
    const session = await this.#sessionState(ask.id);
    Object.assign(ask, { state: 'closed', closedAt: this.#now(), askers: {}, unanswered: [] });
    if (session) {
      ask.machineId = session.spec.agent.machine;
      const start = startOf(session);
      if (start) ask.kind = start.kind;
      if (session.conversation) ask.conversation = session.conversation;
      if (session.report) ask.report = session.report;
    }
    ask.releasing = true;
    this.#store.save();
    await this.#stopReading(ask);
    this.#releaseDue();
  }

  // Starts releasing what the asks that ended still hold, each on its own and outside the queue of its ask, so that a slow machine holds up
  // nothing else: one whose release is under way, or that waits to be tried again (see failedRelease), is left as it is, and so is everything
  // once the asks stopped.
  #releaseDue() {
    if (this.#stopped) return;
    const now = this.#now();
    for (const ask of this.#store.data.asks) {
      if (!ask.releasing || ask.state === 'open' || ask.state === 'starting') continue;
      if (this.#releasesUnderWay.has(ask.id) || (this.#releaseRetries.get(ask.id)?.at ?? now) > now) continue;
      this.#track(this.#release(ask));
    }
  }

  // Releases the workspace of ask, which ended: its session is closed first, since a workspace is never removed while its session is open,
  // and then the workspace is released (see AgentSpecs.releaseWorkspace). A release that has to wait for its machine to be enabled and
  // online is tried again by the next tick, without a log. A workspace with changes that are not committed stays where it is, and the ask no
  // longer holds it.
  async #release(ask: Ask) {
    this.#releasesUnderWay.add(ask.id);
    try {
      if (!(await this.#closeSession(ask))) return;
      try {
        await this.#deps.agents.releaseWorkspace(ask.id);
      } catch (e) {
        if (e.code === 'machine_offline') return;
        if (e.code !== 'uncommitted_changes') throw e;
        this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）保留了工作目录，${brief(e)}`);
      }
      delete ask.releasing;
      this.#releaseRetries.delete(ask.id);
      this.#store.save();
    } catch (e) {
      this.#failedRelease(ask, e);
    } finally {
      this.#releasesUnderWay.delete(ask.id);
    }
  }

  // The release of ask failed with e: it is tried again after a wait that doubles with each failure. Only the first failure is logged.
  #failedRelease(ask: Ask, e: Error) {
    const last = this.#releaseRetries.get(ask.id);
    this.#releaseRetries.set(ask.id, this.#retryAfter(last));
    if (last) return;
    this.#store.log(
      logKind,
      `后台会话「${ask.title}」（${short(ask)}）未能清理工作目录，${brief(e)}，之后会再试`,
      'error',
    );
  }

  // Closes the session of ask, also one that is closed already or that never opened. Returns whether it is closed; one that cannot be closed
  // now is closed later.
  async #closeSession(ask: Ask) {
    try {
      await this.#deps.sessions.close(ask.id);
      return true;
    } catch (e) {
      if (e.code === 'session_not_found') return true;
      this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）未能关闭会话，${brief(e)}`, 'error');
      return false;
    }
  }

  // The session of the ask with id id as the session layer has it now, or nothing once it is gone or before it opened.
  #sessionState(id: string) {
    return stateOf(this.#deps.sessions, id);
  }

  // In the queue of ask: gives input to its agent as an input that names no consumer, like the first. For a delegation a report on it is
  // owed, to delegator, or to the delegator so far when none is given, also after a report of the turn under way that waits for the end of
  // the turn, which is on what came before (see Delegation.owedAfterReport). That is recorded before the input goes in, so that a report on
  // it finds whom it is for, and taken back when the input does not go in: when the session ended, or had the same input id before, for which
  // nothing new is owed. The ask was last given something now. Resolves to whether the input is new to the session; rejects with closed or
  // session_not_found once the session ended.
  async #give(ask: Ask, input: SessionInput, delegator?: Consumer) {
    const d = ask.delegation;
    const before = d && { delegator: d.delegator, owed: d.owed, owedAfterReport: d.owedAfterReport };
    if (d) {
      Object.assign(d, { delegator: delegator ?? d.delegator, owed: true });
      if (d.report) d.owedAfterReport = true;
    }
    ask.lastInputAt = this.#now();
    this.#store.save();
    const restore = () => {
      if (!d || !before) return;
      Object.assign(d, { delegator: before.delegator, owed: before.owed });
      if (before.owedAfterReport) d.owedAfterReport = true;
      else delete d.owedAfterReport;
      this.#store.save();
    };
    let added: boolean;
    try {
      added = await this.#deps.sessions.send(ask.id, input);
    } catch (e) {
      restore();
      throw e;
    }
    if (!added) restore();
    return added;
  }

  #queue<T>(id: string, task: () => T | Promise<T>) {
    return enqueue(this.#queues, id, task).catch((e) =>
      this.#store.log(logKind, `后台会话 ${id.slice(0, 8)} 出错，${brief(e)}`, 'error'),
    );
  }

  #track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }
}
