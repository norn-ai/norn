import { oneOf, publicText } from '../store/core.ts';
import { askCard, boundCard, messageCard, openedCard } from '../feishu/topic-cards.ts';
import { promptLimit } from '../feishu/platform.ts';
import { clip } from '../feishu/request-cards.ts';
import { postRoot, beginPrompted } from '../topics/api-topics.ts';
import { chosenConfig, kinds, startableConfigs } from '../capabilities/agent-configs.ts';
import { mayRead, openerTypes } from '../topics/opened-topics.ts';
import { membersOpenTopics } from '../topics/access.ts';
import { sameConsumer } from '../topics/lifecycle.ts';
import { residentKind } from '../topics/resident.ts';
import { askerTag, delegateeTag, otherAgentTag, sessionRefOf, topicConsumer } from '../topics/topics.ts';
import type { Store } from './storage.ts';
import type { App, Binding, Person } from '../feishu/contracts.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { OpenedBy, SessionRef, Subscriber, Topic } from '../topics/contracts.ts';
import type { ChatEntry } from '../topics/chats.ts';
import type { Commands, CallerOf } from '../capabilities/commands.ts';
import type { Consumer } from '../sessions/session-types.ts';
import type { Asks } from '../asks/asks.ts';
import type { OpenedTopic } from '../topics/opened-topics.ts';
import type { Topics } from '../topics/topics.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { FeishuLinks } from '../topics/feishu-links.ts';
import type { Adoption } from '../topics/adoption.ts';
import { unsettled } from './task-core.ts';
import type { Tasks } from './task-core.ts';
import type { ScheduleRun, Schedules } from '../schedules/schedules.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentHistory, AgentsAnswer, HistoryAnswer, HistoryRequest } from './agent-history.ts';
import type { WaitingView } from './waiting.ts';
import type { RefAnswer, RefRequest, RefsAnswer, UnrefAnswer, UnrefRequest } from './agent-refs.ts';
import type { Outcome } from './task-types.ts';
import type { Platforms } from '../feishu/platform.ts';
// What the agent of a Feishu topic asks of Bridge with norn task (see task-command.ts). The agent is known as it is to norn schedule and
// norn message: by the machine whose client passed its request on and by the reference of the agent, whose session holds it, which the
// registry of the commands finds before any of them runs (see capabilities/commands.ts).
//
// end ends the task of its topic. Only the agent can tell that the goal of the task is met, so it ends the task itself: the report goes to
// the topic's session (see Sessions.end), and the task log takes it once the turn ends, because the agent usually writes a last reply after
// running the command, and that reply is an output of the task, which the task log refuses once the task has ended (see TopicEvents). The
// agent of a run of an automation task has no topic and no task; for it, end reports how the job of the run went to the run's session,
// which the run applies when the turn ends, since only the agent can tell whether a turn that ended did anything.
//
// chats and bind are for an agent that no topic holds, which has no topic to run the others in. chats lists the chats that are bound
// to Bridge, and bind opens a topic in one of them with the agent linked to it, as if the owner had adopted the agent from a card (see
// Adoption.bind), or with the session of the run of an automation task that the agent does (see Topics.takeOver): the one way an agent gets
// a topic by its own doing.
//
// open hands work to a new agent in a new topic, which the topic or the background ask of the calling agent follows (see Topic.subscribers);
// targets lists the projects and the agent configurations that open and ask can name, and list the topics that the calling agent opened.
// ask asks another agent in a chat, which opens a topic there, or in the background, which a session of the asks plugin runs (see
// asks/asks.ts); continue says more to either. What comes of a request reaches the agent that made it: the topic of the agent, whichever
// session it has by then (see consumerOf), or the session of its background ask, as inputs of its own (see Sessions.send). The agent
// of a background ask may do all of these, as the agent of a topic does.
//
// delegate hands a goal to an agent in the background, as a background ask whose replies go back to nobody (see Asks.delegate): its agent
// reports with end, and the delegator gets that report once; delegate --topic gives it more to do. The agent of a delegation may ask the
// delegator with ask --topic, which is how it asks for a decision.
//
// agents and history show what the other agents are doing and what they said lately; AgentHistory registers and answers them, and says
// who may ask. waiting shows what waits on the owner and what the owner waits on; Waiting registers and answers it, and says who may ask.
// ref, unref and refs keep the links of the outside things that the task of an agent follows; AgentRefs registers and answers them.
// What every request carries: the reference of the agent, as its runtime gave it (see Runtime.caller).
export type AgentRequestFields = {};
// What norn task sends through the client of its machine to end a task: how it ends and why.
export type TaskRequest = AgentRequestFields & { outcome?: string; reason?: string };
// What end resolves to, for norn task to print: how and why the work is going to end, and what ends: the task of the agent's topic, or the
// run of an automation task that the agent does, by the id of its schedule and its number; or, for the agent of a background ask, the ask
// whose session keeps the conclusion, where nothing ends, and which hands the report to its delegator when it is a delegation (delegated).
export type EndAnswer = { note?: string; outcome: Outcome; reason: string } & (
  { task: string } | { schedule: string; run: number } | { ask: string; delegated?: true }
);
// The chats that are bound to Bridge (see Chats).
export type ChatsAnswer = { chats: ChatEntry[] };
// What bind asks: the exact name of the binding of the chat, and the title of the topic.
export type BindRequest = AgentRequestFields & { chat?: unknown; title?: unknown };
// What bind resolves to: the topic, the name of its chat, its title and the id of its root message.
export type BindAnswer = { topicId: string; chat: string; title: string; rootMessageId: string };
// What open asks: the exact name of the binding of the chat (the owner's direct chat when absent), the title of the topic, the prompt that
// is the first message of its agent, and the exact names of the project and the agent configuration of the topic, each of which routing
// decides when absent.
export type OpenRequest = AgentRequestFields & {
  chat?: unknown;
  title?: unknown;
  prompt?: unknown;
  project?: unknown;
  agentConfig?: unknown;
};
// What open resolves to: the topic, the name of its chat, its title and the id of its root message, and whether Bridge tells the calling
// agent how the topic goes, which it does when the agent works in a topic or a background ask, whose session the notices go to.
export type OpenAnswer = BindAnswer & { notifies: boolean };
// What list resolves to: the topics that the calling agent opened and that are still of interest, and how many earlier ones are left out
// (see TopicViews.openedBy).
export type ListAnswer = { topics: OpenedTopic[]; earlier: number };
// What targets resolves to: the projects that open and ask can name, with their descriptions, and the agent configurations that can start a
// topic of the calling agent now, with the machine, the kind of agent and the description of each. A description is '' when there is none.
export type TargetProject = { name: string; description: string };
export type TargetConfig = { name: string; machine: string; kind: string; description: string };
export type TargetsAnswer = { projects: TargetProject[]; configs: TargetConfig[] };
// What ask asks: the exact name of the binding of the chat, which reads the request, or none for a request in the background (see
// asks/asks.ts); as open does, the title and the exact names of the project and the agent configuration, each of which routing decides when
// absent; and the text of the request, which is the first message of the agent.
export type AskRequest = AgentRequestFields & {
  chat?: unknown;
  title?: unknown;
  text?: unknown;
  project?: unknown;
  agentConfig?: unknown;
};
// What ask resolves to: the id of the topic or of the background ask and its title, and where the request went: the name of the chat and the
// id of the root message that the bot posted there, or that it went to an agent in the background, with the name of the agent
// configuration when the request named one; otherwise routing chooses one when the ask starts.
export type AskAnswer = { topicId: string; title: string } & (
  { chat: string; rootMessageId: string } | { background: true; agentConfig?: string }
);
// What continue asks: the id of a topic or of a background ask, which the agent asked or which it did not (see AgentTasks.continueAsked),
// and the text of the message to it.
export type ContinueRequest = AgentRequestFields & { topic?: unknown; text?: unknown };
// What continue resolves to: the id of the topic or of the background ask and its title, and where the message went: the name of the chat
// and the id of the message that the bot posted in the topic's thread, or that it went to the agent of a background ask, which has none.
export type ContinueAnswer = { topicId: string; title: string } & (
  { chat: string; messageId: string } | { background: true }
);
// What delegate asks: a goal for an agent in the background, with its title, its text and, as ask does, the exact names of the project and
// the agent configuration, each of which routing decides when absent; or, with topic, the id of a delegation of the caller, and more to do in
// text.
export type DelegateRequest = AgentRequestFields & {
  title?: unknown;
  text?: unknown;
  project?: unknown;
  agentConfig?: unknown;
  topic?: unknown;
};
// What delegate resolves to: the id of the background session and its title, with the name of the agent configuration when the request
// named one; otherwise routing chooses one when the delegation starts.
export type DelegateAnswer = { topicId: string; title: string; agentConfig?: string };
const outcomes: readonly Outcome[] = ['achieved', 'dropped'];
// What end tells an agent that has neither a topic nor a run of an automation task: it has nothing to end.
const nothingToEnd =
  '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行';
export type TaskOps = {
  end: { request: TaskRequest; answer: EndAnswer };
  chats: { request: AgentRequestFields; answer: ChatsAnswer };
  bind: { request: BindRequest; answer: BindAnswer };
  open: { request: OpenRequest; answer: OpenAnswer };
  list: { request: AgentRequestFields; answer: ListAnswer };
  targets: { request: AgentRequestFields; answer: TargetsAnswer };
  ask: { request: AskRequest; answer: AskAnswer };
  continue: { request: ContinueRequest; answer: ContinueAnswer };
  delegate: { request: DelegateRequest; answer: DelegateAnswer };
  agents: { request: AgentRequestFields; answer: AgentsAnswer };
  history: { request: HistoryRequest; answer: HistoryAnswer };
  waiting: { request: AgentRequestFields; answer: WaitingView };
  ref: { request: AgentRequestFields & RefRequest; answer: RefAnswer };
  unref: { request: AgentRequestFields & UnrefRequest; answer: UnrefAnswer };
  refs: { request: AgentRequestFields; answer: RefsAnswer };
};
// The longest title of a topic that an agent binds; a longer one is cut.
const titleLimit = 60;
// The most characters that the text of an ask may have. The bot posts the text in the root message or in the thread as a card, which Feishu takes
// up to 28000 bytes (see fits in message-cards.ts). The costliest character of a text is one that JSON escapes as \u0000, which takes 7 bytes in
// a card that is serialized into a message, so 3000 characters take at most 21000, which leaves room for the longest title, the summary of
// the card (100 characters) and its layout (see topic-cards.ts).
export const askTextLimit = 3000;
type Deps = {
  hooks?: {
    opened(caller: CallerOf<'agent'>, topicId: string): void;
    endNote(topicId: string): string;
  };
  topics: Pick<
    Topics,
    | 'queue'
    | 'callerTopic'
    | 'topicOf'
    | 'topicOfSession'
    | 'find'
    | 'begin'
    | 'task'
    | 'deliver'
    | 'post'
    | 'actingMember'
    | 'takeOver'
    | 'receiving'
    | 'replyFollowers'
    | 'conversations'
    | 'chats'
    | 'residentSessions'
  >;
  adoption: Pick<Adoption, 'bind'>;
  views: Pick<TopicViews, 'openedBy'>;
  links: Pick<FeishuLinks, 'threadUrls'>;
  tasks: Pick<Tasks, 'state' | 'deliveries'>;
  history: Pick<AgentHistory, 'allowCaller'>;
  runs: Pick<Schedules, 'runOf' | 'handOver' | 'nameOf'>;
  sessions: Pick<Sessions, 'end'>;
  asks: Pick<Asks, 'ask' | 'continue' | 'delegate' | 'redelegate' | 'find' | 'askOf' | 'holds'>;
  app: (id: string) => App;
  online: (m: Machine) => boolean;
  send: Platforms['send'];
};
export class AgentTasks {
  declare store: Store;
  declare deps: Deps;
  // topics, runs and asks find the topic, the run of an automation task or the background ask of the caller, and topics take its
  // requests; views list what the caller opened; tasks is the task core; runs hand a run of an automation task to the topic that its agent
  // binds itself to, and sessions keep the reports of the agents and give the consumer of a caller; app(id) returns an app or throws;
  // online(m) says whether the client of machine m is connected, which an agent configuration that open names needs; send(app,chatId,{card})
  // posts a message of the bot into a chat outside any thread and resolves to its id, which is the root of a bound topic.
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }
  // Registers the operations of norn task, apart from agents, history and waiting, with what each needs of its caller: the chats, binding
  // and opening a topic, and the targets are for any agent, also one that no session holds; the rest are for the agents of sessions.
  register(commands: Commands) {
    const words = 'norn task';
    commands.register('tasks', 'end', { needs: 'session', words, run: (caller, body) => this.endTask(caller, body) });
    commands.register('tasks', 'chats', { needs: 'agent', words, run: () => this.chats() });
    commands.register('tasks', 'bind', { needs: 'agent', words, run: (caller, body) => this.bind(caller, body) });
    commands.register('tasks', 'open', { needs: 'agent', words, run: (caller, body) => this.open(caller, body) });
    commands.register('tasks', 'list', { needs: 'session', words, run: (caller) => this.list(caller) });
    commands.register('tasks', 'targets', { needs: 'agent', words, run: (caller) => this.targets(caller) });
    commands.register('tasks', 'ask', { needs: 'session', words, run: (caller, body) => this.ask(caller, body) });
    commands.register('tasks', 'continue', {
      needs: 'session',
      words,
      run: (caller, body) => this.continueAsked(caller, body),
    });
    commands.register('tasks', 'delegate', {
      needs: 'session',
      words,
      run: (caller, body) => this.delegate(caller, body),
    });
  }
  // A plugin runs after the operation has succeeded. A failed notification must
  // not prompt a caller to repeat the operation and open another topic.
  #notify<T>(topicId: string, run: (hooks: NonNullable<Deps['hooks']>) => T): T | undefined {
    if (!this.deps.hooks) return;
    try {
      return run(this.deps.hooks);
    } catch (e) {
      this.store.log('话题通知', topicId + '：' + publicText(String(e)), 'error');
    }
  }
  // end: checks the outcome and the reason, then reports on the session of the open topic of the agent, in the topic's queue; the agent of a
  // run of an automation task reports on the session of its run instead (see reportRun), and the agent of a background ask on the session of
  // the ask. Any other agent, such as that of a run through the interface, has nothing to end. The topics refuse the resident agent of a
  // direct chat before (see Topics.register), which has no task to end.
  async endTask(caller: CallerOf<'session'>, request: Record<string, unknown>): Promise<EndAnswer> {
    const { outcome, reason } = request;
    if (!oneOf(outcomes, outcome)) throw Error('结果无效，应为 achieved（已完成）或 dropped（已放弃）');
    if (typeof reason !== 'string' || !reason.trim()) throw Error('需要说明原因：用一两句话写结果，或者为什么放弃');
    const run = this.deps.runs.runOf(caller);
    if (run) return this.reportRun(caller.session, run, outcome, reason.trim());
    if (this.deps.asks.holds(caller)) return this.reportAsk(caller, outcome, reason.trim());
    const t = this.deps.topics.topicOf(caller);
    if (!t) throw Error(nothingToEnd);
    const answer = await this.deps.topics.queue(t, () => this.end(t, outcome, reason.trim()));
    const note = this.#notify(t.id, (hooks) => hooks.endNote(t.id));
    return note ? { ...answer, note } : answer;
  }
  // end from the agent of run of an automation task, whose session is session: the report goes to that session (see Sessions.end), which the
  // run applies when the turn ends. A run whose session has closed has ended, and has nothing to end.
  async reportRun(session: string, run: ScheduleRun, outcome: Outcome, reason: string): Promise<EndAnswer> {
    await this.report(session, outcome, reason);
    return { schedule: run.scheduleId, run: run.run, outcome, reason };
  }
  // end from the agent of the background ask whose session holds caller: the report goes to the session (see Sessions.end), which the
  // console shows; the asker reads how it went in the replies. The delegator of a delegation gets the report once the turn ends (see
  // Asks.delegate). An ask whose session has closed has ended, and has nothing to end.
  async reportAsk(caller: CallerOf<'session'>, outcome: Outcome, reason: string): Promise<EndAnswer> {
    await this.report(caller.session, outcome, reason);
    const delegated = Boolean(this.deps.asks.askOf(caller)?.delegation);
    return { ask: caller.session, outcome, reason, ...(delegated && { delegated: true as const }) };
  }
  // In the queue of open topic t: reports the end on its session, which the task log takes once the turn ends (see TopicEvents). The latest
  // report of a turn wins. A task that has ended cannot end again, and an achieved task has no draft waiting for the owner or still being
  // sent.
  async end(t: Topic, outcome: Outcome, reason: string): Promise<EndAnswer> {
    const { tasks } = this.deps;
    const task = this.deps.topics.task(t);
    if (tasks.state(task) !== 'open') throw Error('任务已经结束，不用再结束');
    if (outcome === 'achieved' && tasks.deliveries(task, unsettled).length)
      throw Error('还有草稿在等所有者确认：等所有者处理完再以 achieved 结束，或者所有者说不要了就用 dropped');
    await this.report(t.session!, outcome, reason);
    return { task, outcome, reason };
  }
  // Reports outcome and reason on session (see Sessions.end); a session that has closed has nothing to end.
  async report(session: string, outcome: Outcome, reason: string) {
    try {
      await this.deps.sessions.end(session, { achieved: outcome === 'achieved', summary: reason });
    } catch (e) {
      if (e.code === 'closed' || e.code === 'session_not_found') throw Error(nothingToEnd);
      throw e;
    }
  }
  // chats: the bindings, in store order, as the agent reads them to choose a chat. It needs an agent only so that a request that does not
  // come from an agent of a connected machine is refused like any other.
  chats(): ChatsAnswer {
    return { chats: this.deps.topics.chats.list() };
  }
  // bind: opens a topic in the chat of the binding that request.chat names exactly, titled request.title, for the agent of the request: its
  // root message says that an agent works there, and the topic takes the agent over (see Adoption.bind). An agent whose conversation had a
  // topic in that chat goes on in it instead, under the title that the topic has. Nothing is left behind when a check fails or the bot
  // cannot post. The agent of a run of an automation task takes its run along: the topic takes over the run's session and
  // its workspace in the run's hand-over (see Schedules.handOver and Topics.takeOver), only while the run is active, so that the run's end
  // never closes the agent that the topic now has; the agent of a run that is over is refused.
  async bind(caller: CallerOf<'agent'>, request: Record<string, unknown>): Promise<BindAnswer> {
    const name = text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'),
      title = clip(text(request.title, 'title（话题的标题）'), titleLimit);
    const b = this.deps.topics.chats.named(name);
    const a = this.deps.app(b.appId);
    const run = this.deps.runs.runOf(caller);
    const post = () => postRoot(this.store, this.deps.send, a, b.chatId, boundCard(title));
    if (!run && !caller.agent) throw Error('这个 Agent 已经由会话接管');
    const t = run
      ? await this.deps.runs.handOver(run, async (handed) =>
          this.deps.topics.takeOver(a, b, await post(), { title, openedBy: openedByRun(run), ...handed }),
        )
      : await this.deps.adoption.bind(a, b, caller.machine, caller.agent!, { title, post });
    return { topicId: t.id, chat: b.name, title: t.title, rootMessageId: t.rootId };
  }
  // open: opens a topic with a new agent for the work that request.prompt describes, in the chat of the binding that request.chat names
  // exactly or else the owner's direct chat with the bot of the calling agent (see chatOf), as if the owner had written the prompt there as
  // a new message (see beginPrompted), in the project and with the agent configuration that the request names, if it does (see choice). The
  // calling agent is not linked to the new topic and need not have a topic or a background ask of its own, unless it names no chat. When it
  // has one, the new topic records it as openedBy, for norn task list, and the caller follows how the new topic goes (a topic whichever
  // session it has then, see Topic.subscribers): how its work ended,
  // and what keeps it from going on (see openerTypes), in brief when the chat of the caller may not read the chat of the new topic (see
  // mayRead). A topic that the agent of a run of an automation task opens records the run as openedBy, but the run follows nothing, since
  // it is over once its turn ends.
  //
  // The new topic is opened by whom the caller acts for (see Topics.actingMember): the member of the group whose topic it is or
  // whose message its turn took, so that what a member's message opens stays that member's and only runs as a configuration open to members
  // (see Topics.openedByOwner); otherwise the opener of the caller, when it has one, or none, which counts as opened by the owner. A member
  // may have the agent open a topic only where the member could open one: neither the group of the caller nor the chat of the new topic may
  // be a group where members cannot open topics (see membersOpenTopics: one where only the owners open topics, or only they may @ the bot),
  // since the owner chose such a group so that its members start no new agent, in it or anywhere else. From a group where members open
  // topics, the owner's direct chat takes such a topic. Nothing is left behind when a check fails or the bot cannot post.
  async open(agent: CallerOf<'agent'>, request: Record<string, unknown>): Promise<OpenAnswer> {
    const caller = this.topicOrAskOf(agent);
    const member = caller && (await this.deps.topics.actingMember(caller));
    const opener = member ?? caller?.opener;
    const forMember = opener?.owner === false;
    const own = caller && this.deps.topics.chats.of(caller);
    if (forMember && own && closedToMembers(own)) throw Error(memberOpenRefusal(own.name));
    const title = clip(text(request.title, 'title（话题的标题）'), titleLimit),
      prompt = promptOf(request.prompt);
    const b = this.chatOf(request, caller);
    if (forMember && closedToMembers(b)) throw Error(memberOpenRefusal(b.name));
    const chosen = this.choice(b, opener, request);
    const a = this.deps.app(b.appId);
    // Only the owner reads a direct chat, so only there does the root message say what was handed over (see openedCard).
    const card = openedCard(
      title,
      b.chatType === 'p2p' ? { from: this.nameOfCaller(agent, caller), ...this.namesOf(chosen), prompt } : undefined,
    );
    const root = await postRoot(this.store, this.deps.send, a, b.chatId, card);
    const topic = beginPrompted(this.deps.topics, a, b, root, {
      source: 'agent',
      title,
      prompt,
      opener,
      openedBy: this.whoOpens(agent, caller),
      ...(caller && { subscribers: [this.openerOf(caller, b)] }),
      ...chosen,
    });
    this.#notify(topic.id, (hooks) => hooks.opened(agent, topic.id));
    this.store.log('开话题', `${b.name}：Agent 开了话题「${title}」`);
    return { topicId: topic.id, chat: b.name, title, rootMessageId: root, notifies: Boolean(caller) };
  }
  // Who the topic that agent opens was opened by (see Topic.openedBy): caller, the topic or the background ask that it works in, or the run
  // of an automation task whose agent it is; nothing for any other agent.
  whoOpens(agent: CallerOf<'agent'>, caller: Topic | Ask | undefined): OpenedBy | undefined {
    if (caller) return refTo(caller);
    const run = this.deps.runs.runOf(agent);
    return run && openedByRun(run);
  }
  // What people call where agent works, as the root card of a topic that it opens names it: the resident agent, the title of caller, its
  // topic or background ask, or the name of the automation task whose run it does; nothing for any other agent.
  nameOfCaller(agent: CallerOf<'agent'>, caller: Topic | Ask | undefined) {
    if (!caller) {
      const run = this.deps.runs.runOf(agent);
      return run && this.deps.runs.nameOf(run);
    }
    if (!isAsk(caller) && this.deps.topics.residentSessions.holds(caller)) return residentKind;
    return caller.title;
  }
  // The names of the project and the agent configuration that a request chose (see choice).
  namesOf({ projectId, agentConfigId }: { projectId?: string; agentConfigId?: string }) {
    const { projects, agentConfigs } = this.store.data;
    return {
      project: projects.find((p) => p.id === projectId)?.name,
      agentConfig: agentConfigs.find((c) => c.id === agentConfigId)?.name,
    };
  }
  // caller, the topic or the background ask whose agent opens a topic in the chat of binding b, as it follows the new topic: brief when the
  // chat of the caller may not read that chat. A caller whose binding is gone reads no other chat.
  openerOf(caller: Topic | Ask, b: Binding): Subscriber {
    const own = this.deps.topics.chats.of(caller);
    const reader = { chatId: own?.chatId ?? '', direct: own?.chatType === 'p2p' };
    return {
      consumer: consumerOf(caller),
      types: openerTypes,
      ...(!mayRead({ chatId: b.chatId }, reader) && { brief: true as const }),
    };
  }
  // The project and the agent configuration that request names for a topic of binding b that opener's agent opens or asks, checked under the
  // rules of routing, so that what the start of the topic would refuse is refused now, before anything is posted: the project must exist,
  // and a group whose binding has a project works only in that one; the configuration must be one that the start may run as (see
  // chosenConfig). Each is left out when the request does not name it, for routing to decide.
  choice(b: Binding, opener: Person | undefined, request: Record<string, unknown>) {
    const chosen: { projectId?: string; agentConfigId?: string } = {};
    if (request.project != null) chosen.projectId = this.projectNamed(b, request.project);
    if (request.agentConfig != null) chosen.agentConfigId = this.configNamed(b, opener, request.agentConfig);
    return chosen;
  }
  // The id of the project that name names exactly, for a topic of binding b.
  projectNamed(b: Binding, name: unknown) {
    const named = text(name, 'project（项目的名称，norn task targets 列出的）');
    const { projects } = this.store.data;
    const project = projects.find((p) => p.name === named);
    if (!project) throw Error(`没有名为「${named}」的项目。用 norn task targets 看有哪些项目，照列出的名称写`);
    if (b.defaultProjectId && b.defaultProjectId !== project.id) {
      const own = projects.find((p) => p.id === b.defaultProjectId);
      throw Error(
        `「${b.name}」的话题都在项目「${own?.name ?? b.defaultProjectId}」里，不能指定别的项目：去掉 --project`,
      );
    }
    return project.id;
  }
  // The id of the agent configuration that name names exactly, for a topic of binding b that opener's agent opens.
  configNamed(b: Binding, opener: Person | undefined, name: unknown) {
    const named = text(name, 'agentConfig（Agent 配置的名称，norn task targets 列出的）');
    const config = this.store.data.agentConfigs.find((c) => c.name === named);
    if (!config)
      throw Error(`没有名为「${named}」的 Agent 配置。用 norn task targets 看现在能启动的配置，照列出的名称写`);
    if (config.apiOnly)
      throw Error(`Agent 配置「${named}」只给接口运行用，话题不能用它。用 norn task targets 看现在能启动的配置`);
    try {
      chosenConfig(this.store.data, this.deps.online, {
        id: config.id,
        members: opener?.owner === false,
        fixedConfigId: b.agentConfigId,
      });
    } catch (e) {
      throw Error(`${e.message}。用 norn task targets 看现在能启动的配置，或者不写 --agent-config`);
    }
    return config.id;
  }
  // list: the topics that the calling agent opened, through the topic or the background ask that it works in, with what each is doing (see
  // TopicViews.openedBy), and the link that opens each in Feishu (see FeishuLinks). An agent without either opened none that Bridge knows
  // of, and is told so.
  async list(agent: CallerOf<'session'>): Promise<ListAnswer> {
    const caller = this.topicOrAskOf(agent);
    if (!caller)
      throw Error(
        '这个 Agent 不属于任何进行中的飞书话题，Bridge 只记得话题里的 Agent 开的话题：你没有开过能列出的话题',
      );
    const { topics, earlier } = await this.deps.views.openedBy(refTo(caller));
    const urls = await this.deps.links.threadUrls(topics.flatMap((t) => this.deps.topics.find(t.topicId) ?? []));
    return {
      topics: topics.map((t) => {
        const url = urls.get(t.topicId);
        return url ? { ...t, url } : t;
      }),
      earlier,
    };
  }
  // targets: what open and ask can name. Every project can be named, though a group works only in its own; the agent configurations are
  // those that can start a topic that the calling agent opens now, under the rules of routing, as a topic opened for a member only gets those
  // open to members (see open and startableConfigs). None can start when no machine of them is online.
  async targets(caller: CallerOf<'agent'>): Promise<TargetsAnswer> {
    const own = this.topicOrAskOf(caller);
    const opener = own && ((await this.deps.topics.actingMember(own)) ?? own.opener);
    const { projects, machines } = this.store.data;
    return {
      projects: projects.map((p) => ({ name: p.name, description: p.description ?? '' })),
      configs: this.startableFor(opener).map((c) => ({
        name: c.name,
        machine: machines.find((x) => x.id === c.machineId)?.name ?? '?',
        kind: kinds[c.kind] ?? c.kind,
        description: c.description ?? '',
      })),
    };
  }
  // The agent configurations that can start a topic that opener's agent opens now; none when no machine of them is online, or when a
  // member's topic has none open to members.
  startableFor(opener: Person | undefined) {
    try {
      return startableConfigs(this.store.data, this.deps.online, { members: opener?.owner === false });
    } catch (e) {
      if (e.code === 'configs_offline' || e.code === 'no_member_configs') return [];
      throw e;
    }
  }
  // ask: a request of the calling agent, in the project and with the agent configuration that the request names, if it does (see choice).
  // With request.chat, it opens a topic as open's does in the chat of the binding that it names exactly, for a request that the chat reads:
  // the root message shows the text with the title, the request is the first message of the new topic, whose outcome goes to the caller
  // (see consumerOf), and the caller gets the final reply of every later turn of the new topic too (see Topic.subscribers), since people in
  // the asked chat may answer the asked agent in the thread and its answer then follows their message. Without one, it goes to an agent in the background
  // (see askInBackground). The calling agent must have a topic or a background ask to get the replies in (see askingCaller). Every check
  // comes before the root is posted, so nothing is left behind when one fails or the bot cannot post.
  async ask(caller: CallerOf<'session'>, request: Record<string, unknown>): Promise<AskAnswer> {
    const asker = await this.askingCaller(caller);
    const title = clip(text(request.title, 'title（话题的标题）'), titleLimit),
      body = askText(request.text);
    if (request.chat == null) return this.askInBackground(asker, title, body, request);
    const b = this.deps.topics.chats.named(
      text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'),
      '提请求',
    );
    const chosen = this.choice(b, asker.opener, request);
    const a = this.deps.app(b.appId);
    const replyTo = consumerOf(asker);
    const root = await postRoot(this.store, this.deps.send, a, b.chatId, askCard(title, body));
    const topic = beginPrompted(this.deps.topics, a, b, root, {
      source: 'agent',
      title,
      prompt: body,
      opener: asker.opener,
      asker: replyTo,
      subscribers: [{ consumer: replyTo, types: ['turn.ended'] }],
      ...chosen,
    });
    this.#notify(topic.id, (hooks) => hooks.opened(caller, topic.id));
    this.store.log('开话题', `${b.name}：Agent 提了请求，开了话题「${title}」`);
    return { topicId: topic.id, chat: b.name, title, rootMessageId: root };
  }
  // ask without a chat, from asker, a topic or a background ask whose agent asks: a background ask (see asks/asks.ts), so that the requests
  // that agents make of one another for the owner, such as reviews and diagnoses, do not fill the owner's direct chat with topics that the
  // owner does not read. It routes on the binding of the owner's direct chat with the bot of the asker (see ownerChat), whose rules the
  // project and the configuration that the request names are checked under (see choice). The answer names the configuration that the
  // request named; otherwise routing chooses one as the ask starts, which this does not wait for.
  async askInBackground(
    asker: Topic | Ask,
    title: string,
    body: string,
    request: Record<string, unknown>,
  ): Promise<AskAnswer> {
    const b = this.deps.topics.chats.ownerChat(asker.appId);
    const chosen = this.choice(b, asker.opener, request);
    const ask = await this.deps.asks.ask({
      asker: consumerOf(asker),
      title,
      text: body,
      binding: b,
      ...(asker.opener && { opener: asker.opener }),
      ...chosen,
    });
    const config = this.store.data.agentConfigs.find((c) => c.id === chosen.agentConfigId);
    return { topicId: ask.id, title, background: true, ...(config && { agentConfig: config.name }) };
  }
  // continue: the calling agent says more in a background ask (see continueAsk) or in a topic, which request.topic names by its id or by the
  // id of one of its sessions, as a hand-off names it. The topic is one that the caller asked in a chat (the caller follows the topic's
  // replies, see ask and speaksForAny) or one it did not (see messagingTopic, which only an agent in a topic of the owner's direct chat, or
  // one Bridge has no record of, may do): the target's agent gets the text as its next message, tagged as coming from another agent (see signed), and the bot
  // posts it in the target's thread first. It waits behind a turn under way, and a topic that ended and that Bridge started goes on with it.
  // The target must be one that can take a message. What comes of the message goes to the caller (see consumerOf): to a topic whichever
  // session it has then.
  async continueAsked(agent: CallerOf<'session'>, request: Record<string, unknown>): Promise<ContinueAnswer> {
    const id = text(request.topic, 'topic（话题 ID 或后台会话的 ID，norn task ask、agents 或 list 列出的）');
    const ask = this.deps.asks.find(id);
    if (ask) return this.continueAsk(agent, request, ask);
    const asked = this.deps.topics.find(id) ?? (await this.deps.topics.topicOfSession(id));
    if (!asked) throw Error(`没有这个话题：${id}`);
    const self = this.topicOrAskOf(agent);
    const asking = Boolean(self && (await this.speaksForAny(self, this.deps.topics.replyFollowers(asked))));
    const delegatee = !asking && self && delegatedBy(self, { external: topicConsumer(asked.id) }) ? self : undefined;
    const caller = asking
      ? await this.askingCaller(agent)
      : (delegatee ?? (await this.messagingTopic(agent, asked.id)));
    const { app, chat: b } = this.deps.topics.receiving(asked);
    const body = askText(request.text);
    const replyTo = consumerOf(caller);
    const messageId = await this.postInThread(asked, body);
    // The agent of the topic is not waited for: it may have to start, which takes minutes. What keeps the message from it is told to the
    // thread and to the caller (see TopicEvents).
    const fromAsker = asking
      ? (true as const)
      : delegatee
        ? { delegatee: { title: delegatee.title, id: delegatee.id } }
        : { title: caller.title };
    void this.deps.topics.deliver(app, b, asked, { messageId, content: body, fromAsker }, { replyTo });
    this.store.log('开话题', `${b.name}：Agent ${asking ? '接着问了' : '发了消息给'}话题「${asked.title}」`);
    return { topicId: asked.id, title: asked.title, chat: b.name, messageId };
  }
  // continue to background ask ask (see Asks.continue): the agent that asked it first, the agent of a delegation that ask delegated, which
  // asks its delegator to decide, or the agent of a topic that may message what it did not ask (see messagingTopic), gets the outcome of
  // what it says, tagged as from whom it comes; the agent of the ask itself cannot. The ask routes on the owner's direct chat, which must
  // still be there.
  async continueAsk(agent: CallerOf<'session'>, request: Record<string, unknown>, ask: Ask): Promise<ContinueAnswer> {
    const self = this.topicOrAskOf(agent);
    if (self && isAsk(self) && self.id === ask.id) throw Error('不能把消息发给自己所在的话题');
    let caller: Consumer, tag: string;
    if (self && ask.asker && (await this.speaksForAny(self, [ask.asker]))) {
      caller = consumerOf(await this.askingCaller(agent));
      tag = askerTag;
    } else if (self && delegatedBy(self, { session: ask.id })) {
      caller = consumerOf(self);
      tag = delegateeTag(self);
    } else {
      const topic = await this.messagingTopic(agent, ask.id);
      caller = consumerOf(topic);
      tag = otherAgentTag(topic.title);
    }
    const b = this.deps.topics.chats.of(ask);
    if (!b || !b.enabled)
      throw Error(`后台会话「${ask.title}」按所有者的单聊运行，单聊的绑定已经不存在或已停用，不能接着问`);
    await this.deps.asks.continue(ask.id, caller, tag, askText(request.text));
    return { topicId: ask.id, title: ask.title, background: true };
  }
  // delegate: hands the goal in request.text to an agent in the background, as a delegation of the calling agent's topic or background ask
  // (see Asks.delegate), which routes on the owner's direct chat with the project and the agent configuration that the request names, as a
  // background ask does (see askInBackground). With request.topic, it gives more to do to a delegation of the caller instead (see
  // redelegate). Whether the delegated agent can ask the delegator back is settled now: a topic that takes no message of another agent, as
  // the session of the resident agent or an adopted topic, cannot be asked (see Topics.receiving).
  async delegate(agent: CallerOf<'session'>, request: Record<string, unknown>): Promise<DelegateAnswer> {
    if (request.topic != null) return this.redelegate(agent, request);
    const delegator = await this.askingCaller(agent, delegateRefusals);
    const title = clip(text(request.title, 'title（交办的事的标题）'), titleLimit),
      body = delegatedText(request.text);
    const b = this.deps.topics.chats.ownerChat(delegator.appId);
    const chosen = this.choice(b, delegator.opener, request);
    const ask = await this.deps.asks.delegate({
      asker: consumerOf(delegator),
      title,
      text: body,
      binding: b,
      ...(delegator.opener && { opener: delegator.opener }),
      ...chosen,
      asksBack: this.asksBack(delegator),
    });
    const config = this.store.data.agentConfigs.find((c) => c.id === chosen.agentConfigId);
    return { topicId: ask.id, title, ...(config && { agentConfig: config.name }) };
  }
  // delegate --topic: more to do for the delegation with the id in request.topic, from the agent that delegated it, which gets the next
  // report (see Asks.redelegate). An ask that is no delegation is continued with ask --topic instead, and a delegation of someone else is
  // not the caller's to extend. The delegation routes on the owner's direct chat, which must still be there.
  async redelegate(agent: CallerOf<'session'>, request: Record<string, unknown>): Promise<DelegateAnswer> {
    const id = text(request.topic, 'topic（交办出去的后台会话的 ID，norn task delegate 输出的）');
    const body = delegatedText(request.text);
    const ask = this.deps.asks.find(id);
    if (!ask) throw Error(`没有这个交办出去的后台会话：${id}`);
    if (!ask.delegation)
      throw Error(`后台会话「${ask.title}」是用 norn task ask 提的请求，不是交办：接着说用 norn task ask --topic`);
    const self = this.topicOrAskOf(agent);
    if (!self || !(await this.speaksForAny(self, [ask.delegation.delegator])))
      throw Error(`后台会话「${ask.title}」不是你交办的：只有交办它的 Agent 能追加要求`);
    const delegator = await this.askingCaller(agent, delegateRefusals);
    const b = this.deps.topics.chats.of(ask);
    if (!b || !b.enabled)
      throw Error(`后台会话「${ask.title}」按所有者的单聊运行，单聊的绑定已经不存在或已停用，不能追加要求`);
    await this.deps.asks.redelegate(ask.id, consumerOf(delegator), body);
    return { topicId: ask.id, title: ask.title };
  }
  // Whether the agent of a delegation of delegator, a topic or a background ask, can ask it back with ask --topic: a background ask always
  // can while it is open, and a topic when it takes a message of another agent.
  asksBack(delegator: Topic | Ask) {
    if (isAsk(delegator)) return true;
    try {
      this.deps.topics.receiving(delegator);
      return true;
    } catch {
      return false;
    }
  }
  // The caller's own topic, for a message to askedId, a topic or a background ask that the caller did not ask: who may send one follows the
  // same rule as norn task agents and history (see AgentHistory.allowCaller), since the risk is the same, that what the caller puts into
  // another topic may be seen where it should not be, by the members of a group topic, or by the agent that asked a background ask or that
  // runs an automation run and reads this one back as if it were its own. The caller must already have a topic of its own for what comes of
  // the message to go to: an agent without one is told to bind one, as asking a new topic does (see askingCaller). It must not be the
  // target itself.
  async messagingTopic(caller: CallerOf<'session'>, askedId: string): Promise<Topic> {
    try {
      this.deps.history.allowCaller(caller);
    } catch (e) {
      if (!('where' in e)) throw e;
      throw messagingRefusal(e.where);
    }
    let topic: Topic;
    try {
      topic = this.deps.topics.callerTopic(caller, 'norn task');
    } catch (e) {
      if (e.code !== 'no_topic') throw e;
      throw Error('这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再发消息');
    }
    if (topic.id === askedId) throw Error('不能把消息发给自己所在的话题');
    return topic;
  }
  // Posts body, a message of the asking agent, as the bot in the thread of asked topic t, where the people of its chat read it, and resolves
  // to the id of the message. Rejects with what to tell the agent when the bot cannot post.
  async postInThread(t: Topic, body: string) {
    try {
      return await this.deps.topics.post(t, { card: messageCard(body) });
    } catch (e) {
      throw Error('机器人未能在这个话题里发消息：' + publicText(e.message).split('\n')[0].slice(0, 200));
    }
  }
  // Whether caller, the topic or the background ask of an agent, is one of consumers, which asked or delegated something, or a topic that has
  // the conversation of one of them now, which ended (see AdoptedConversations.standsFor): the agent that did it is the same.
  async speaksForAny(caller: Topic | Ask, consumers: Consumer[]) {
    if (consumers.some((consumer) => sameConsumer(consumer, consumerOf(caller)))) return true;
    if (isAsk(caller)) return false;
    for (const consumer of consumers) {
      const ref = sessionRefOf(consumer);
      if (ref && 'topic' in ref && (await this.deps.topics.conversations.standsFor(caller, ref.topic))) return true;
    }
    return false;
  }
  // The topic or the background ask of the calling agent, which gets what comes of what it asks or delegates. An agent without either is told
  // to bind a topic first; one that acts for a member (see Topics.actingMember) is refused: a member's message would make the bot post
  // into another chat, or start an agent as the owner. refusals words both for the command.
  async askingCaller(agent: CallerOf<'session'>, refusals = askRefusals): Promise<Topic | Ask> {
    const caller = this.topicOrAskOf(agent);
    if (!caller) throw Error(refusals.noTopic);
    if (await this.deps.topics.actingMember(caller)) throw Error(refusals.member);
    return caller;
  }
  // The open topic or the background ask whose session holds the agent of caller, or nothing: the agent of a run, or one that Bridge has no
  // record of, has neither.
  topicOrAskOf(caller: CallerOf<'agent'>): Topic | Ask | undefined {
    return this.deps.asks.askOf(caller) ?? this.deps.topics.topicOf(caller);
  }
  // The binding of the chat in which open begins a topic: the one that request.chat names exactly, or when it names none, the owner's direct
  // chat with the bot of caller, the topic or the background ask of the calling agent (see ownerChat). An agent without either has no bot to
  // go by, and no bot stands for the others, so it is told to name the chat.
  chatOf(request: Record<string, unknown>, caller: Topic | Ask | undefined): Binding {
    const { chats } = this.deps.topics;
    if (request.chat != null)
      return chats.named(text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'), '开话题');
    if (!caller)
      throw Error(
        `这个 Agent 没有飞书话题，不写 --chat 时不知道开在哪个机器人的单聊里：用 --chat 指定聊天。现有的聊天：${chats.names()}`,
      );
    return chats.ownerChat(caller.appId);
  }
}
// The consumer that caller, the topic or the background ask of an agent, names for what it asks and under which it follows another session:
// the topic's own consumer, under which it reads whatever session it has by then (see topicConsumer), or the session of the ask.
const consumerOf = (caller: Topic | Ask): Consumer =>
  isAsk(caller) ? { session: caller.id } : { external: topicConsumer(caller.id) };
// Whether caller, the topic or the background ask of an agent, is a delegation that delegator, a consumer as a topic or an ask names it (see
// consumerOf), delegated.
const delegatedBy = (caller: Topic | Ask, delegator: Consumer) =>
  isAsk(caller) && Boolean(caller.delegation && sameConsumer(caller.delegation.delegator, delegator));
// What askingCaller tells an agent that has no topic or background ask, and one that acts for a member (see Topics.actingMember): for ask,
// and for delegate. What open tells it for a group named chat where members cannot open topics is memberOpenRefusal.
const askRefusals = {
  noTopic: '这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再提请求',
  member: '群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求',
};
const delegateRefusals = {
  noTopic: '这个 Agent 还没有飞书话题，汇报没有地方交给它：先用 norn task bind 绑定一个话题，再交办',
  member: '群成员开的话题、或者这一轮里有群成员的消息时，不能交办',
};
const memberOpenRefusal = (chat: string) =>
  `群「${chat}」只有所有者能开新话题，这次是替群成员开的（群成员开的话题、或者这一轮里有群成员的消息），所以不能开`;
// Whether binding b is a group whose members may not open topics, where open opens nothing for a member (see open). A direct chat is not.
const closedToMembers = (b: Binding) => b.chatType === 'group' && !membersOpenTopics(b);
// The text of an ask: not blank, trimmed, of at most askTextLimit characters. Line breaks are kept.
function askText(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw Error('需要 text（发给对方 Agent 的请求，聊天里的人都能看到）');
  const body = v.trim();
  if (body.length > askTextLimit) throw Error(`text 超过 ${askTextLimit} 个字符，缩短后再试`);
  return body;
}
// Why an agent that AgentHistory.allowCaller refuses may not send a message to a topic it did not ask, worded for norn task ask --topic
// instead of for agents and history: where names the same kind of agent that allowCaller already found (a group topic, a background ask
// or an automation run), each with the risk of using this from there, in its style.
const messagingRisks: Record<string, string> = {
  群聊的话题里: '群里的人都能看到发出的消息，也看得到对方的回复',
  后台会话里: '它自己的回复另有地方去，不该再向别的话题发消息',
  自动化任务运行里: '它的输出该发到任务的聊天里，不该转去向别的话题发消息',
};
const messagingRefusal = (where: string) =>
  Error(`${where}的 Agent 不能用 ask --topic 向没问过的话题发消息：${messagingRisks[where] ?? '不合适'}`);
// Whether asker, a topic or a background ask, is a background ask.
const isAsk = (asker: Topic | Ask): asker is Ask => 'askers' in asker;
// caller, a topic or a background ask, and run, the run of an automation task, as a topic that their agent opens names them (see
// Topic.openedBy).
const refTo = (caller: Topic | Ask): SessionRef => (isAsk(caller) ? { ask: caller.id } : { topic: caller.id });
const openedByRun = ({ scheduleId, run }: ScheduleRun): OpenedBy => ({ schedule: scheduleId, run });
// The text of a delegation: what to do, not blank, trimmed, of at most promptLimit characters, like the prompt of open, since nothing posts
// it in a chat. Line breaks are kept.
function delegatedText(v: unknown) {
  if (typeof v !== 'string' || !v.trim())
    throw Error('需要 text（交给后台 Agent 的事：目标、背景、材料在哪里、要交付什么）');
  const body = v.trim();
  if (body.length > promptLimit) throw Error(`text 超过 ${promptLimit} 个字符，缩短后再试`);
  return body;
}
// The prompt of a request: a text that is not blank, trimmed, of at most promptLimit characters. Line breaks are kept.
function promptOf(v: unknown) {
  if (typeof v !== 'string' || !v.trim()) throw Error('需要 prompt（新 Agent 的第一条消息，写清楚要做什么）');
  const prompt = v.trim();
  if (prompt.length > promptLimit) throw Error(`prompt 超过 ${promptLimit} 个字符，缩短后再试`);
  return prompt;
}
// Field v of a request, a text that is not blank, trimmed and with its whitespace collapsed. Throws naming what the field is.
function text(v: unknown, what: string) {
  if (typeof v !== 'string' || !v.trim()) throw Error(`需要 ${what}`);
  return v.replace(/\s+/g, ' ').trim();
}
