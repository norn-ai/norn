import { oneOf, isRecord, publicText } from '../store/core.ts';
import { notice } from '../feishu/message-cards.ts';
import { promptLimit } from '../feishu/platform.ts';
import { clip } from '../feishu/request-cards.ts';
import { postRoot, beginPrompted } from '../topics/api-topics.ts';
import { chosenConfig, startableConfigs } from '../capabilities/agent-configs.ts';
import { directBindings } from '../topics/owner-chat.ts';
import { mayRead, openerTypes } from '../topics/opened-topics.ts';
import { kinds } from '../capabilities/agent-configs.ts';
import { callerRef } from '../sessions/owners.ts';
import { sameConsumer } from '../topics/lifecycle.ts';
import { topicConsumer } from '../topics/topics.ts';
import type { Store } from '../store/core.ts';
import type { App, Ask, Binding, Machine, Person, Subscriber, Topic } from '../store/state.ts';
import type { Consumer } from '../sessions/session-types.ts';
import type { Asks } from '../asks/asks.ts';
import type { OpenedTopic } from '../topics/opened-topics.ts';
import type { Topics } from '../topics/topics.ts';
import type { TopicViews } from '../topics/topic-views.ts';
import type { Adoption } from '../topics/adoption.ts';
import type { Tasks } from './task-core.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { AgentHistory, AgentsAnswer, HistoryAnswer, HistoryRequest } from './agent-history.ts';
import type { Waiting, WaitingView } from './waiting.ts';
import type { Outcome } from './task-types.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Owner, OwnerLookup } from '../sessions/owners.ts';
// What the agent of a Feishu topic asks of Bridge with norn task (see task-command.ts). The agent is known as it is to norn schedule and
// norn message: by the machine whose client passed its request on and by the reference of the agent, whose session holds it (see callerRef
// and ownerOf in sessions/owners.ts).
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
// session it has by then (see Topics.consumerOf), or the session of its background ask, as inputs of its own (see Sessions.send). The agent
// of a background ask may do all of these, as the agent of a topic does.
//
// agents and history show what the other agents are doing and what they said lately; AgentHistory answers them, and says who may ask.
// waiting shows what waits on the owner and what the owner waits on; Waiting answers it, and says who may ask.
// What every request carries: the reference of the agent, as its runtime gave it (see Runtime.caller).
export type AgentRequestFields = { agent?: string };
// What norn task sends through the client of its machine to end a task: how it ends and why.
export type TaskRequest = AgentRequestFields & { outcome?: string; reason?: string };
// What end resolves to, for norn task to print: how and why the work is going to end, and what ends: the task of the agent's topic, or the
// run of an automation task that the agent does, by the id of its schedule and its number; or, for the agent of a background ask, the ask
// whose session keeps the conclusion, where nothing ends.
export type EndAnswer = { outcome: Outcome; reason: string } & (
  { task: string } | { schedule: string; run: number } | { ask: string }
);
// A chat that is bound to Bridge, as chats lists it: the binding's name, whether the chat is a group or the owner's direct chat (p2p), and
// whether the binding is enabled; a topic can only be opened in an enabled one.
export type ChatEntry = { name: string; chatType: Binding['chatType']; enabled: boolean };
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
const outcomes: readonly Outcome[] = ['achieved', 'dropped'];
// The holder of an agent that does a run of an automation task.
type RunOwner = Extract<Owner, { kind: 'schedule-run' }>;
// What end tells the resident agent of a direct chat, and what it does instead.
const residentEndRefusal =
  '常驻 Agent 的会话不用结束任务：每天 04:00 会自动换新会话。这一件事做完了，直接回复所有者就行。';
// What end tells an agent that has neither a topic nor a run of an automation task: it has nothing to end.
const nothingToEnd =
  '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn task end 只能由飞书话题或自动化任务独立运行里的 Agent 运行';
const ops = [
  'end',
  'chats',
  'bind',
  'open',
  'list',
  'targets',
  'ask',
  'continue',
  'agents',
  'history',
  'waiting',
] as const;
export type TaskOps = {
  end: { request: TaskRequest; answer: EndAnswer };
  chats: { request: AgentRequestFields; answer: ChatsAnswer };
  bind: { request: BindRequest; answer: BindAnswer };
  open: { request: OpenRequest; answer: OpenAnswer };
  list: { request: AgentRequestFields; answer: ListAnswer };
  targets: { request: AgentRequestFields; answer: TargetsAnswer };
  ask: { request: AskRequest; answer: AskAnswer };
  continue: { request: ContinueRequest; answer: ContinueAnswer };
  agents: { request: AgentRequestFields; answer: AgentsAnswer };
  history: { request: HistoryRequest; answer: HistoryAnswer };
  waiting: { request: AgentRequestFields; answer: WaitingView };
};
// The longest title of a topic that an agent binds; a longer one is cut.
const titleLimit = 60;
// The most characters that the text of an ask may have. The bot posts the text in the root message or in the thread as a card, which Feishu takes
// up to 28000 bytes (see fits in message-cards.ts). The costliest character of a text is one that JSON escapes as \u0000, which takes 7 bytes in
// a card that is serialized into a message, so 3000 characters take at most 21000, and the longest title and the summary of the card
// (100 characters) at most 1200 more.
export const askTextLimit = 3000;
type Deps = {
  topics: Pick<
    Topics,
    | 'queue'
    | 'caller'
    | 'topicOf'
    | 'topicOfSession'
    | 'find'
    | 'begin'
    | 'task'
    | 'deliver'
    | 'post'
    | 'openedByOwner'
    | 'takeOver'
    | 'consumerOf'
    | 'takesInput'
  >;
  adoption: Pick<Adoption, 'bind'>;
  views: Pick<TopicViews, 'openedBy'>;
  tasks: Pick<Tasks, 'get'>;
  history: Pick<AgentHistory, 'agents' | 'history' | 'allowCaller'>;
  waiting: Pick<Waiting, 'read'>;
  runs: Pick<Schedules, 'handOver'>;
  sessions: Pick<Sessions, 'holding' | 'end' | 'asConsumer'>;
  asks: Pick<Asks, 'ask' | 'continue' | 'find' | 'ownedBy'>;
  ownerOf: OwnerLookup;
  app: (id: string) => App;
  online: (m: Machine) => boolean;
  send: Platforms['send'];
};
export class AgentTasks {
  declare store: Store;
  declare deps: Deps;
  // topics resolve the caller and take its requests; views list what the caller opened; tasks is the task core; runs hand a run of an
  // automation task to the topic that its agent binds itself to, and sessions keep the reports of the agents and give the consumer of a
  // caller; ownerOf tells who holds the calling agent (see sessions/owners.ts); app(id) returns an app or throws; online(m) says whether the
  // client of machine m is connected, which an agent configuration that open names needs; send(app,chatId,{card}) posts a message of the
  // bot into a chat outside any thread and resolves to its id, which is the root of a bound topic.
  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
  }
  // Request op of the agent agent on machine m, the machine whose client passed the request on.
  // Resolves to what the agent reads, and rejects with what to tell it.
  call<K extends keyof TaskOps>(m: Machine, op: K, request: unknown): Promise<TaskOps[K]['answer']>;
  call(m: Machine, op: string, request: unknown): Promise<TaskOps[keyof TaskOps]['answer']>;
  async call(m: Machine, op: string, request: unknown): Promise<TaskOps[keyof TaskOps]['answer']> {
    if (!oneOf(ops, op)) throw Error('未知的操作：' + op);
    if (!isRecord(request)) throw Error('请求内容无效');
    switch (op) {
      case 'end':
        return this.endTask(m, request);
      case 'chats':
        return this.chats(m, request);
      case 'bind':
        return this.bind(m, request);
      case 'open':
        return this.open(m, request);
      case 'list':
        return this.list(m, request);
      case 'targets':
        return this.targets(m, request);
      case 'ask':
        return this.ask(m, request);
      case 'continue':
        return this.continueAsked(m, request);
      case 'agents':
        return this.deps.history.agents(m, request);
      case 'history':
        return this.deps.history.history(m, request);
      case 'waiting':
        return this.deps.waiting.read(m, request);
    }
  }
  // end: checks the outcome and the reason, then reports on the session of the open topic of the agent, in the topic's queue; the agent of a
  // run of an automation task reports on the session of its run instead (see reportRun), and the agent of a background ask on the session of
  // the ask. Any other agent, such as that of a run through the interface, has nothing to end. The resident agent of a direct chat has no
  // task to end: it is the owner's conversation with it, which goes on in a new context every day by itself (see ResidentSessions), and a
  // task that ended would refuse the replies of its later turns.
  async endTask(m: Machine, request: Record<string, unknown>): Promise<EndAnswer> {
    const { outcome, reason } = request;
    if (!oneOf(outcomes, outcome)) throw Error('结果无效，应为 achieved（已完成）或 dropped（已放弃）');
    if (typeof reason !== 'string' || !reason.trim()) throw Error('需要说明原因：用一两句话写结果，或者为什么放弃');
    const ref = callerRef(m, request, 'norn task');
    const owner = this.deps.ownerOf(m.id, ref);
    if (owner?.kind === 'schedule-run') return this.reportRun(m, ref, owner, outcome, reason.trim());
    if (owner?.kind === 'ask') return this.reportAsk(owner.session, outcome, reason.trim());
    const t = this.deps.topics.topicOf(owner);
    if (!t) throw Error(nothingToEnd);
    if (t.resident) throw Error(residentEndRefusal);
    return this.deps.topics.queue(t, () => this.end(t, outcome, reason.trim()));
  }
  // end from the agent ref of machine m, which does run of an automation task: the report goes to the session of the run (see Sessions.end),
  // which the run applies when the turn ends. A run whose session has closed has ended, and has nothing to end.
  async reportRun(m: Machine, ref: string, run: RunOwner, outcome: Outcome, reason: string): Promise<EndAnswer> {
    const held = this.deps.sessions.holding(m.id, ref);
    if (!held) throw Error(nothingToEnd);
    await this.report(held.session, outcome, reason);
    return { schedule: run.scheduleId, run: run.run, outcome, reason };
  }
  // end from the agent of the background ask whose session is session: the report goes to the session (see Sessions.end), which the console
  // shows; the asker reads how it went in the replies. An ask whose session has closed has ended, and has nothing to end.
  async reportAsk(session: string, outcome: Outcome, reason: string): Promise<EndAnswer> {
    await this.report(session, outcome, reason);
    return { ask: session, outcome, reason };
  }
  // In the queue of open topic t: reports the end on its session, which the task log takes once the turn ends (see TopicEvents). The latest
  // report of a turn wins. A task that has ended cannot end again, and an achieved task has no draft waiting for the owner or still being
  // sent.
  async end(t: Topic, outcome: Outcome, reason: string): Promise<EndAnswer> {
    const task = this.deps.topics.task(t),
      view = this.deps.tasks.get(task);
    if (view.state !== 'open') throw Error('任务已经结束，不用再结束');
    if (outcome === 'achieved' && view.deliveries.some((d) => d.state === 'awaiting' || d.state === 'sending'))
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
  // chats: the bindings, in store order, as the agent reads them to choose a chat. The agent is checked only so that a request that does not
  // come from an agent of a connected machine is refused like any other.
  chats(m: Machine, request: Record<string, unknown>): ChatsAnswer {
    callerRef(m, request, 'norn task');
    return {
      chats: this.store.data.bindings.map((b) => ({ name: b.name, chatType: b.chatType, enabled: b.enabled })),
    };
  }
  // bind: opens a topic in the chat of the binding that request.chat names exactly, titled request.title, for the agent of the request: its
  // root message says that an agent works there, and the topic takes the agent over (see Adoption.bind). Nothing is left behind when a check
  // fails or the bot cannot post. The agent of a run of an automation task takes its run along: the topic takes over the run's session and
  // its workspace in the run's hand-over (see Schedules.handOver and Topics.takeOver), only while the run is active, so that the run's end
  // never closes the agent that the topic now has; the agent of a run that is over is refused.
  async bind(m: Machine, request: Record<string, unknown>): Promise<BindAnswer> {
    const agent = callerRef(m, request, 'norn task');
    const name = text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'),
      title = clip(text(request.title, 'title（话题的标题）'), titleLimit);
    const b = this.binding(name);
    const a = this.deps.app(b.appId);
    const owner = this.deps.ownerOf(m.id, agent);
    const post = () => postRoot(this.store, this.deps.send, a, b.chatId, rootText(title));
    const t =
      owner?.kind === 'schedule-run'
        ? await this.deps.runs.handOver(owner, async (run) =>
            this.deps.topics.takeOver(a, b, await post(), { title, ...run }),
          )
        : await this.deps.adoption.bind(a, b, m, agent, { title, post });
    return { topicId: t.id, chat: b.name, title, rootMessageId: t.rootId };
  }
  // open: opens a topic with a new agent for the work that request.prompt describes, in the chat of the binding that request.chat names
  // exactly or else the owner's direct chat with the bot of the calling agent (see chatOf), as if the owner had written the prompt there as
  // a new message (see beginPrompted), in the project and with the agent configuration that the request names, if it does (see choice). The
  // calling agent is not linked to the new topic and need not have a topic or a background ask of its own, unless it names no chat. When it
  // has one, the new topic records it as openedBy, for norn task list, and the caller follows how the new topic goes (a topic whichever
  // session it has then, see Topic.subscribers): how its work ended,
  // and what keeps it from going on (see openerTypes), in brief when the chat of the caller may not read the chat of the new topic (see
  // mayRead). The new topic has the opener of the caller, when it has one, so that what a member's agent opens stays a member's (see
  // Topics.openedByOwner); otherwise it has none and counts as opened by the owner. Nothing is left behind when a check fails or the bot
  // cannot post.
  async open(m: Machine, request: Record<string, unknown>): Promise<OpenAnswer> {
    const caller = this.caller(m, request);
    const opener = caller?.opener;
    const title = clip(text(request.title, 'title（话题的标题）'), titleLimit),
      prompt = promptOf(request.prompt);
    const b = this.chatOf(request, caller);
    const chosen = this.choice(b, opener, request);
    const a = this.deps.app(b.appId);
    const root = await postRoot(this.store, this.deps.send, a, b.chatId, rootText(title));
    const topic = beginPrompted(this.deps.topics, a, b, root, {
      title,
      prompt,
      opener,
      ...(caller && { openedBy: isAsk(caller) ? { ask: caller.id } : { topic: caller.id } }),
      ...(caller && { subscribers: [this.openerOf(caller, b)] }),
      ...chosen,
    });
    this.store.log('开话题', `${b.name}：Agent 开了话题「${title}」`);
    return { topicId: topic.id, chat: b.name, title, rootMessageId: root, notifies: Boolean(caller) };
  }
  // caller, the topic or the background ask whose agent opens a topic in the chat of binding b, as it follows the new topic: brief when the
  // chat of the caller may not read that chat. A caller whose binding is gone reads no other chat.
  openerOf(caller: Topic | Ask, b: Binding): Subscriber {
    const own = this.store.data.bindings.find((x) => x.id === caller.bindingId);
    const reader = { chatId: own?.chatId ?? '', direct: own?.chatType === 'p2p' };
    return {
      consumer: followerOf(caller),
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
  // TopicViews.openedBy). An agent without either opened none that Bridge knows of, and is told so.
  async list(m: Machine, request: Record<string, unknown>): Promise<ListAnswer> {
    const caller = this.caller(m, request);
    if (!caller)
      throw Error(
        '这个 Agent 不属于任何进行中的飞书话题，Bridge 只记得话题里的 Agent 开的话题：你没有开过能列出的话题',
      );
    return this.deps.views.openedBy(isAsk(caller) ? { ask: caller.id } : { topic: caller.id });
  }
  // targets: what open and ask can name. Every project can be named, though a group works only in its own; the agent configurations are
  // those that can start a topic of the calling agent now, under the rules of routing, as the topics of a member's agent only get those
  // open to members (see startableConfigs). None can start when no machine of them is online.
  targets(m: Machine, request: Record<string, unknown>): TargetsAnswer {
    const opener = this.caller(m, request)?.opener;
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
  // (see consumerOf), and the caller gets every later reply of the new topic too (see Topic.subscribers), since people in the asked chat
  // may answer the asked agent in the thread and its answer then follows their message. Without one, it goes to an agent in the background
  // (see askInBackground). The calling agent must have a topic or a background ask to get the replies in (see askingCaller). Every check
  // comes before the root is posted, so nothing is left behind when one fails or the bot cannot post.
  async ask(m: Machine, request: Record<string, unknown>): Promise<AskAnswer> {
    const asker = await this.askingCaller(m, request);
    const title = clip(text(request.title, 'title（话题的标题）'), titleLimit),
      body = askText(request.text);
    if (request.chat == null) return this.askInBackground(asker, title, body, request);
    const b = this.binding(text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'), '提请求');
    const chosen = this.choice(b, asker.opener, request);
    const a = this.deps.app(b.appId);
    const replyTo = await this.consumerOf(asker);
    const root = await postRoot(this.store, this.deps.send, a, b.chatId, askRootText(title, body));
    const topic = beginPrompted(this.deps.topics, a, b, root, {
      title,
      prompt: body,
      opener: asker.opener,
      asker: replyTo,
      subscribers: [{ consumer: followerOf(asker), types: ['reply'] }],
      ...chosen,
    });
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
    const b = this.ownerChat(asker.appId);
    const chosen = this.choice(b, asker.opener, request);
    const ask = await this.deps.asks.ask({
      asker: await this.consumerOf(asker),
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
  // replies, see ask) or one it did not (see messagingTopic, which only an agent in a topic of the owner's direct chat, or one Bridge has no
  // record of, may do): the target's agent gets the text as its next message, tagged as coming from another agent (see signed), and the bot
  // posts it in the target's thread first. It waits behind a turn under way, and a topic that ended and that Bridge started goes on with it.
  // The target must be one that can take a message. What comes of the message goes to the caller (see consumerOf): to a topic whichever
  // session it has then.
  async continueAsked(m: Machine, request: Record<string, unknown>): Promise<ContinueAnswer> {
    callerRef(m, request, 'norn task');
    const id = text(request.topic, 'topic（话题 ID 或后台会话的 ID，norn task ask、agents 或 list 列出的）');
    const ask = this.deps.asks.find(id);
    if (ask) return this.continueAsk(m, request, ask);
    const asked = this.deps.topics.find(id) ?? (await this.deps.topics.topicOfSession(id));
    if (!asked) throw Error(`没有这个话题：${id}`);
    const self = this.caller(m, request);
    const asking = Boolean(
      self && asked.subscribers?.some((s) => sameConsumer(s.consumer, followerOf(self)) && s.types.includes('reply')),
    );
    const caller = asking ? await this.askingCaller(m, request) : await this.messagingTopic(m, request, asked.id);
    if (asked.resident) throw Error('常驻 Agent 的会话不能作为目标：它是所有者和它自己的会话，不能当作话题去问');
    const b = this.store.data.bindings.find((x) => x.id === asked.bindingId);
    if (!b || !b.enabled) throw Error(`话题「${asked.title}」所在的聊天已经不存在或已停用，不能接着问`);
    if (asked.adopted) throw Error(`话题「${asked.title}」是接管了已有 Agent 的话题，不能接着问`);
    if (!this.deps.topics.takesInput(asked))
      throw Error(`话题「${asked.title}」现在不能接收消息：它的 Agent 已经结束，Bridge 也不能再启动它`);
    const body = askText(request.text);
    const replyTo = await this.consumerOf(caller);
    const messageId = await this.postInThread(asked, body);
    // The agent of the topic is not waited for: it may have to start, which takes minutes. What keeps the message from it is told to the
    // thread and to the caller (see TopicEvents).
    const fromAsker = asking ? (true as const) : { title: caller.title };
    void this.deps.topics.deliver(
      this.deps.app(asked.appId),
      b,
      asked,
      { messageId, content: body, fromAsker },
      { replyTo },
    );
    this.store.log('开话题', `${b.name}：Agent ${asking ? '接着问了' : '发了消息给'}话题「${asked.title}」`);
    return { topicId: asked.id, title: asked.title, chat: b.name, messageId };
  }
  // The consumer that caller, the topic or the background ask of the calling agent, names for what it asks now: the topic, continuing what
  // its agent works on (see Topics.consumerOf), or the session of the ask, likewise (see Sessions.asConsumer).
  consumerOf(caller: Topic | Ask): Promise<Consumer> {
    if (isAsk(caller)) return this.deps.sessions.asConsumer(caller.id);
    return this.deps.topics.consumerOf(caller);
  }
  // continue to background ask ask (see Asks.continue): the agent that asked it first, or the agent of a topic that may message what it did
  // not ask (see messagingTopic), gets the outcome of what it says; the agent of the ask itself cannot. The ask routes on the owner's direct
  // chat, which must still be there.
  async continueAsk(m: Machine, request: Record<string, unknown>, ask: Ask): Promise<ContinueAnswer> {
    const self = this.caller(m, request);
    if (self && isAsk(self) && self.id === ask.id) throw Error('不能把消息发给自己所在的话题');
    let caller: Consumer, title: string;
    if (self && ask.asker && sameConsumer(ask.asker, followerOf(self))) {
      caller = await this.consumerOf(await this.askingCaller(m, request));
      title = '';
    } else {
      const topic = await this.messagingTopic(m, request, ask.id);
      caller = await this.consumerOf(topic);
      title = topic.title;
    }
    const b = this.store.data.bindings.find((x) => x.id === ask.bindingId);
    if (!b || !b.enabled)
      throw Error(`后台会话「${ask.title}」按所有者的单聊运行，单聊的绑定已经不存在或已停用，不能接着问`);
    await this.deps.asks.continue(ask.id, caller, title, askText(request.text));
    return { topicId: ask.id, title: ask.title, background: true };
  }
  // The caller's own topic, for a message to askedId, a topic or a background ask that the caller did not ask: who may send one follows the
  // same rule as norn task agents and history (see AgentHistory.allowCaller), since the risk is the same, that what the caller puts into
  // another topic may be seen where it should not be, by the members of a group topic, or by the agent that asked a background ask or that
  // runs an automation run and reads this one back as if it were its own. The caller must already have a topic of its own for what comes of
  // the message to go to: an agent without one is told to bind one, as asking a new topic does (see askingCaller). It must not be the
  // target itself.
  async messagingTopic(m: Machine, request: Record<string, unknown>, askedId: string): Promise<Topic> {
    try {
      this.deps.history.allowCaller(m, request);
    } catch (e) {
      if (!('where' in e)) throw e;
      throw messagingRefusal(e.where);
    }
    let topic: Topic;
    try {
      topic = this.deps.topics.caller(m, request, 'norn task');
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
      return await this.deps.topics.post(t, { card: notice(`Agent：${body}`) });
    } catch (e) {
      throw Error('机器人未能在这个话题里发消息：' + publicText(e.message).split('\n')[0].slice(0, 200));
    }
  }
  // The topic or the background ask of the calling agent, which gets what comes of what it asks. An agent without either is told to bind a
  // topic first; one that a member opened is refused: a member's message would make the bot post into another chat, or start an agent as
  // the owner.
  async askingCaller(m: Machine, request: Record<string, unknown>): Promise<Topic | Ask> {
    const caller = this.caller(m, request);
    if (!caller)
      throw Error('这个 Agent 还没有飞书话题，对方的回复没有地方交给它：先用 norn task bind 绑定一个话题，再提请求');
    if (!this.deps.topics.openedByOwner(caller)) throw Error('群成员开的话题不能向别的聊天提请求');
    return caller;
  }
  // The open topic or the background ask whose session holds the calling agent, or nothing: the agent of a run, or one that Bridge has no
  // record of, has neither.
  caller(m: Machine, request: Record<string, unknown>): Topic | Ask | undefined {
    const owner = this.deps.ownerOf(m.id, callerRef(m, request, 'norn task'));
    return this.deps.asks.ownedBy(owner) ?? this.deps.topics.topicOf(owner);
  }
  // The binding of the chat in which open begins a topic: the one that request.chat names exactly, or when it names none, the owner's direct
  // chat with the bot of caller, the topic or the background ask of the calling agent (see ownerChat). An agent without either has no bot to
  // go by, and no bot stands for the others, so it is told to name the chat.
  chatOf(request: Record<string, unknown>, caller: Topic | Ask | undefined): Binding {
    if (request.chat != null)
      return this.binding(text(request.chat, 'chat（聊天的名称，norn task chats 里列出的）'), '开话题');
    if (!caller)
      throw Error(
        `这个 Agent 没有飞书话题，不写 --chat 时不知道开在哪个机器人的单聊里：用 --chat 指定聊天。现有的聊天：${names(this.store.data.bindings)}`,
      );
    return this.ownerChat(caller.appId);
  }
  // The owner's direct chat with the bot of app appId, in which open begins a topic and on which a background ask routes: the one
  // enabled binding of a direct chat of that app. The app does not say whose direct chat a binding is, so with none or several the agent is
  // told to name the chat; a direct chat of another app is another bot's, and not the owner's direct chat for this one.
  ownerChat(appId: string): Binding {
    const direct = directBindings(this.store.data.bindings, appId);
    if (direct.length === 1) return direct[0];
    const detail = direct.length
      ? `这个话题的机器人有 ${direct.length} 个单聊（${names(direct)}），不能确定是哪一个`
      : '这个话题的机器人没有可用的单聊';
    throw Error(`${detail}：用 --chat 指定聊天。现有的聊天：${names(this.store.data.bindings)}`);
  }
  // The one enabled binding named name exactly. Throws with the names that can be chosen when none or several are named so, and when the
  // binding is disabled.
  binding(name: string, doing = '绑定'): Binding {
    const { bindings } = this.store.data;
    const named = bindings.filter((b) => b.name === name);
    if (!named.length) throw Error(`没有名为「${name}」的聊天。现有的聊天：${names(bindings)}`);
    if (named.length > 1)
      throw Error(`有 ${named.length} 个聊天叫「${name}」，不能确定是哪一个。现有的聊天：${names(bindings)}`);
    if (!named[0].enabled) throw Error(`「${name}」已停用，不能${doing}。现有的聊天：${names(bindings)}`);
    return named[0];
  }
}
// The consumer under which caller, the topic or the background ask of an agent, follows another topic: the topic's own consumer, under which
// it reads whatever session it has (see Topics.consumerOf), or the session of the ask.
const followerOf = (caller: Topic | Ask): Consumer =>
  isAsk(caller) ? { session: caller.id } : { external: topicConsumer(caller.id) };
// The root message of a topic that an agent bound: it says that an agent works on title.
const rootText = (title: string) => `Agent：${title}`;
// The root message of an ask: the title, and under it the request, which everybody in the chat reads.
const askRootText = (title: string, body: string) => `Agent：${title}\n\n${body}`;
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
// The names of bindings, as the agent is told to choose from them; a disabled one is marked.
const names = (bindings: Binding[]) =>
  bindings.map((b) => `「${b.name}」${b.enabled ? '' : '（已停用）'}`).join('、') || '没有';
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
