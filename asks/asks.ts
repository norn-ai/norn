import { enqueue, publicText, uuid } from '../store/core.ts';
import { handoffText } from '../sessions/handoff.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import { chosenConfig, chosenConfigText, startableConfigs } from '../capabilities/agent-configs.ts';
import { withoutAttachments } from '../feishu/attachments.ts';
import { askerTag, otherAgentTag } from '../topics/topics.ts';
import { idleExitMs, sameConsumer } from '../topics/lifecycle.ts';
import { sessionWords, statusWords, taskWords } from '../topics/opened-topics.ts';
import type { Store } from './storage.ts';
import type { Ask } from './contracts.ts';
import type { Binding, Person } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type {
  AgentRequest,
  Consumer,
  SessionEvent,
  SessionEventType,
  SessionState,
} from '../sessions/session-types.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { Workspaces } from '../capabilities/workspaces.ts';
import type { Topics } from '../topics/topics.ts';
import type { AskModel } from '../capabilities/model.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { BlockedWait, UnansweredAsk } from '../tasks/waiting.ts';

// Background asks: the requests that an agent makes of another with norn task ask without naming a chat, such as a review or a diagnosis,
// which nothing of Feishu shows. Each is a session of its own (see sessions/sessions.ts) under the id of the ask, whose agent the capability
// layer starts in a workspace of its own (see AgentSpecs) of an agent configuration that routing chooses on the binding of the owner's direct
// chat (see routeTask). The request, and every later message that an agent sends with norn task ask --topic <id>, is an input of the
// session that names who sent it as its consumer, so that every outcome of it reaches that agent: a reply, a turn that ended without one, a
// failure, an agent that waits in its terminal or on a request, a machine that is offline.
//
// Who asks is a topic, which reads the outcomes under its consumer and hands them to its agent (see Topics.consumerOf), or another ask, whose
// session gets them from the session layer as inputs of its own.
//
// The command answers before the agent is ready, with the id that every outcome names, so the time before the session exists (routing, the
// workspace, the start of the agent) is this plugin's: a failure there, or a restart that cut it, tells the asker in the same words that the
// session layer would (see fail). An ask whose session saw nothing for 7 days is closed, so that its workspace can go; it cannot be continued
// after that. Its agent exits after 2 hours idle meanwhile, and the next input starts it again on its conversation (see
// SessionSpec.idleExitAfter).

// The label that marks the sessions of asks.
const pluginLabel = 'ask';
// The group that the runtime shows the agents of asks under.
export const askGroup = '后台调用';
// How long an ask stays open without activity in its session.
export const askLifetimeMs = 7 * 24 * 3600000;
// The events of its session that an ask reads for itself: the end of each input, which settles who still waits for something, and the end
// of the session.
const consumedTypes: SessionEventType[] = ['turn.ended', 'failed', 'closed'];
// The external consumer under which the session layer reads the events of the session of ask id for it (see read).
export const consumerOf = (id: string) => `ask-${id}`;
// Why an ask that a restart of the control plane found starting fails.
const interruptedReason = '控制面重启时 Agent 还在启动，请求中断了';
// How long a release that failed waits before it is tried again: from the first wait, doubled on each failure, up to the longest.
const releaseRetryMs = { first: 60000, max: 3600000 };
const logKind = '后台调用';

const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
const short = (ask: Ask) => ask.id.slice(0, 8);

// What command, norn message or norn schedule, tells the agent of an ask: they show cards in a Feishu thread for the owner to decide on, and
// an ask has none. What it has goes into its reply, which reaches who asked.
const cardsRefusal = (command: string) =>
  `${command} 不能在后台会话里用：这个会话是另一个 Agent 用 norn task ask 在后台请来的，飞书里没有它的线程，所有者看不到要确认的卡片。` +
  '把要说的写进回复，提请求的 Agent 会收到';
// What norn task bind tells the agent of an ask.
const bindRefusal = '这个 Agent 是另一个 Agent 在后台请来的，会随这个后台会话结束，不能绑定到话题';

// The line in the thread of a topic that hands its agent what came of a background ask that it made (see handOffLine): the title of the
// ask, and whether that was a reply (replied) or progress.
const backgroundLine = (title: string, replied: boolean) =>
  `已把后台话题「${title}」的${replied ? '回复' : '进展'}交给 Agent`;

// What a request that the agent of an ask waits on asks of the owner, for the view of what waits on the owner.
function requestWords(request: AgentRequest) {
  if (request.kind === 'question') return `在等一个提问的回答（${request.questions?.[0]?.question ?? ''}）`;
  return `在等一个权限请求的回答（${request.toolName}）`;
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
  return sessionWords(session.status);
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
    'open' | 'send' | 'subscribe' | 'consume' | 'forget' | 'get' | 'close' | 'settled' | 'asConsumer'
  >;
  agents: Pick<AgentSpecs, 'agentSpec' | 'releaseWorkspace'>;
  // The record of the workspaces of the capability layer, where routing reserves the branch of an ask.
  workspaces: Pick<Workspaces, 'record' | 'reserve'>;
  topics: Pick<Topics, 'topicOfConsumer' | 'handOff'>;
  askModel: AskModel;
  online: (m: Machine) => boolean;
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
  // In memory: the releases under way, which go outside the queue of their ask, and when a release that failed is tried again.
  #releasesUnderWay = new Set<string>();
  #retries = new Map<string, { at: number; waitMs: number }>();
  // In memory: the work under way, which settled waits for.
  #pending = new Set<Promise<unknown>>();
  #stopped = false;

  constructor(store: Store, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  // Goes on from where the records are, after the session layer started: an ask that was starting finds out whether its session opened (see
  // resume), an open ask reads the events of its session on from where it got, and what waits to be released is released.
  start() {
    for (const ask of this.#store.data.asks) {
      if (ask.state === 'starting') this.#track(this.#queue(ask.id, () => this.#resume(ask)));
      else if (ask.state === 'open') this.#read(ask);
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
  // before its agent is ready. The asker continues what its agent works on as it asks (see askerNow).
  async ask(request: AskRequest): Promise<Ask> {
    const id = uuid();
    const now = this.#now();
    const asker = await this.#askerNow(request.asker);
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
      askers: { [id]: asker },
      unanswered: [id],
      createdAt: now,
      lastInputAt: now,
    };
    this.#store.data.asks.push(ask);
    this.#store.save();
    this.#store.log(logKind, `Agent 在后台提了请求「${ask.title}」（${short(ask)}）`);
    this.#track(this.#queue(id, () => this.#begin(ask)));
    return ask;
  }

  // The ask with id id, if there is one.
  find(id: string) {
    return this.#store.data.asks.find((a) => a.id === id);
  }

  // Gives text to the agent of the ask with id id, as a message of caller, which gets its outcome; tagged as from the agent that asked first
  // when caller is that one, else with title, the title of the caller's own topic. Rejects, with what to tell the agent, while the ask starts
  // and once it ended.
  async continue(id: string, from: Consumer, title: string, text: string) {
    const ask = this.find(id);
    if (!ask) throw Error(`没有这个后台会话：${id}`);
    if (ask.state === 'starting') throw Error(`后台会话「${ask.title}」还在启动，等它回复以后再接着说`);
    if (ask.state !== 'open')
      throw Error(`后台会话「${ask.title}」已经结束，不能接着说；需要的话用 norn task ask 重新提`);
    const tag = ask.asker && sameConsumer(ask.asker, from) ? askerTag : otherAgentTag(title);
    const caller = await this.#askerNow(from);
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

  // Whether caller, the agent of a command (see capabilities/commands.ts), is held by the session of an ask, by the session's labels.
  holds(caller: Pick<Caller, 'labels'>) {
    return caller.labels?.plugin === pluginLabel;
  }

  // The ask whose session holds caller's agent, while its record is there.
  askOf(caller: Pick<Caller, 'session' | 'labels'>) {
    return this.holds(caller) ? this.find(caller.session!) : undefined;
  }

  // Where the agent of caller works while the session of an ask holds it, as AgentKnowledge notes who wrote: the ask, its title and the
  // project of the ask. It has no chat whose messages it could name.
  placeOf(caller: Pick<Caller, 'session' | 'labels'>): AskPlace | undefined {
    const ask = this.askOf(caller);
    if (!ask) return undefined;
    return { ask: ask.id, title: ask.title, ...(ask.projectId && { project: ask.projectId }) };
  }

  // The line that the thread of a topic shows when its agent is handed what came of source, the session of an ask that it made, a reply
  // (replied) or progress (see TopicsDeps.handOffLine); nothing for a session that is no ask's.
  handOffLine(source: SessionState, replied: boolean) {
    if (source.spec.labels?.plugin !== pluginLabel) return undefined;
    return backgroundLine(source.spec.title, replied);
  }

  // The asks' rules for commands that other modules register, for the agents of asks: an ask ends with its request, so its agent cannot bind
  // itself to a topic, and it has no thread for the cards of norn message and norn schedule.
  register(commands: Commands) {
    commands.guard('tasks', (caller) => (this.holds(caller) ? bindRefusal : undefined), ['bind']);
    commands.guard('messages', (caller) => (this.holds(caller) ? cardsRefusal('norn message') : undefined));
    commands.guard('schedules', (caller) => (this.holds(caller) ? cardsRefusal('norn schedule') : undefined));
  }

  // The asks whose answer has not come back, which the owner waits on (see tasks/waiting.ts): one that starts, or an open one with inputs
  // that have no outcome yet, from askers that are still there (see places). Each with what its agent is doing and since when: its latest
  // input.
  async unanswered(): Promise<UnansweredAsk[]> {
    const items: UnansweredAsk[] = [];
    for (const ask of this.#store.data.asks) {
      if (ask.state !== 'starting' && ask.state !== 'open') continue;
      const askers = this.#places(
        ask.unanswered.map((input) => ask.askers[input]).filter((asker) => asker !== undefined),
      );
      if (!askers.length) continue;
      const session = ask.state === 'open' ? await this.#sessionState(ask.id) : undefined;
      items.push({ kind: 'ask', topic: ask, askers, status: statusOf(ask, session), since: ask.lastInputAt });
    }
    return items;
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

  // The ask that starts or is open, or the topic, that asker is, or nothing.
  #placeOf(asker: Consumer): Topic | Ask | undefined {
    if ('external' in asker) return this.#deps.topics.topicOfConsumer(asker);
    const ask = this.find(asker.session);
    return ask && ['starting', 'open'].includes(ask.state) ? ask : undefined;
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

  // The agents of the open asks that wait on the owner in their terminal, for the view of what waits on the owner (see tasks/waiting.ts):
  // stuck on a confirmation, or on requests that nobody answers from Feishu, since an ask has no cards; each says what it waits on. An ask
  // whose machine is offline waits on the machine, not on the owner.
  async stuckAgents(): Promise<BlockedWait[]> {
    const waits: BlockedWait[] = [];
    for (const ask of this.#store.data.asks) {
      if (ask.state !== 'open') continue;
      const session = await this.#sessionState(ask.id);
      if (session?.stuck === 'terminal') waits.push({ kind: 'blocked', topic: ask });
      else if (session?.requests.length)
        waits.push({ kind: 'blocked', topic: ask, waitsOn: session.requests.map(requestWords).join('，') });
    }
    return waits;
  }

  // The asks as the console shows them: the title and who asked, how it stands, and the status and the latest report of its session, which
  // the ask keeps once it closed (see closed).
  async view() {
    const views = [];
    for (const ask of this.#store.data.asks) {
      const session = ask.state === 'open' ? await this.#sessionState(ask.id) : undefined;
      const report = session?.report ?? ask.report;
      views.push({
        id: ask.id,
        title: ask.title,
        askerTitle: this.#askerTitle(ask.asker),
        bindingId: ask.bindingId,
        state: ask.state,
        ...(ask.error && { error: ask.error }),
        ...(session && { status: session.status }),
        ...(report && { report }),
        createdAt: ask.createdAt,
        lastActiveAt: session?.lastActiveAt ?? ask.closedAt ?? ask.lastInputAt,
        ...(ask.closedAt !== undefined && { closedAt: ask.closedAt }),
      });
    }
    return views;
  }

  // The title of the ask or the topic that asker is, while it is there.
  #askerTitle(asker: Consumer | undefined) {
    if (!asker) return undefined;
    if ('external' in asker) return this.#deps.topics.topicOfConsumer(asker)?.title;
    return this.find(asker.session)?.title;
  }

  // Every 10 seconds: closes the asks whose session saw nothing for askLifetimeMs, and releases what the asks that ended still hold. Never
  // rejects.
  async tick() {
    for (const ask of this.#store.data.asks) {
      if (ask.state !== 'open') continue;
      this.#track(this.#queue(ask.id, () => this.#closeIfOld(ask)));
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

  // In the queue of ask, as it begins: routes it on its binding, prepares the workspace and the start of its agent, opens its session under
  // its id, and gives the agent the request (see handOver). A failure at any step ends the ask and tells the asker (see fail).
  async #begin(ask: Ask) {
    if (ask.state !== 'starting') return;
    const binding = this.#store.data.bindings.find((b) => b.id === ask.bindingId);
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
      await this.#deps.sessions.open({ title: ask.title, labels, agent, idleExitAfter: idleExitMs }, { id: ask.id });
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
  // ask's, whose outcomes go to the asker; then the ask is open and reads the events of its session. Both are kept by the session layer
  // under their names, so doing them again after a restart changes nothing. A failure ends the ask and closes the session.
  async #handOver(ask: Ask) {
    try {
      await this.#deps.sessions.subscribe(ask.id, { external: consumerOf(ask.id) }, consumedTypes);
      const text = `${askerTag} ${ask.text ?? ''}`;
      await this.#deps.sessions.send(ask.id, { id: ask.id, text }, { replyTo: ask.asker! });
    } catch (e) {
      return this.#fail(ask, brief(e));
    }
    ask.state = 'open';
    delete ask.text;
    this.#store.save();
    this.#read(ask);
  }

  // Asker as it asks now: the session of another ask continues the inputs that its agent works on (see Sessions.asConsumer), taken when its
  // agent asks, since the ask reaches the session layer only once it started, when that turn may have ended. A session that is gone
  // continues nothing. A topic comes as it asks (see Topics.consumerOf).
  async #askerNow(asker: Consumer): Promise<Consumer> {
    if ('external' in asker) return asker;
    try {
      return await this.#deps.sessions.asConsumer(asker.session);
    } catch (e) {
      if (e.code === 'session_not_found') return asker;
      throw e;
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
  // also when its preparation never answered or never began (see AgentSpecs.releaseWorkspace).
  async #fail(ask: Ask, detail: string) {
    const askers = ask.unanswered.map((input) => [input, ask.askers[input]] as const).filter(([, asker]) => asker);
    Object.assign(ask, { state: 'failed', error: detail, closedAt: this.#now(), askers: {}, unanswered: [] });
    delete ask.text;
    if (ask.machineId) ask.releasing = true;
    this.#store.save();
    this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）没能启动，${detail}`, 'error');
    const event = { type: 'failed' as const, inputs: [ask.id], reason: 'start_failed' as const };
    const text = handoffText({ title: ask.title, id: ask.id }, event, { detail })!;
    for (const [input, asker] of askers) await this.#tellUnstarted(ask, asker, input, text);
    await this.#stopReading(ask);
    await this.#closeSession(ask);
    this.#releaseDue();
  }

  // Tells asker, who gave input to ask, that the agent could not start for it, with text, under an id of this plugin that makes the same
  // telling once, continuing what the asker continued as it asked: a topic as what another session hands it (see Topics.handOff), with the
  // line of its thread, and another ask as an input of its session.
  async #tellUnstarted(ask: Ask, asker: Consumer, input: string, text: string) {
    const told = { id: `ask-unstarted:${ask.id}:${input}`, text };
    try {
      if ('external' in asker) {
        const line = backgroundLine(ask.title, false);
        await this.#deps.topics.handOff(asker, { input: told, continues: asker.continues, line });
      } else {
        await this.#deps.sessions.send(asker.session, told, asker.continues ? { continues: asker.continues } : {});
      }
    } catch (e) {
      this.#store.log(logKind, `后台会话「${ask.title}」（${short(ask)}）的结果没有交给提请求的会话，${brief(e)}`);
    }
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

  // In the queue of ask: settles the inputs that event ends, and ends the ask when its session closed, saved. The askers get the outcomes
  // from the session layer.
  async #handle(ask: Ask, event: SessionEvent) {
    // The askers stay: a later turn of the agent on what comes back of its own asks continues these inputs, and its outcomes name them.
    if (event.type === 'turn.ended' || event.type === 'failed')
      ask.unanswered = ask.unanswered.filter((input) => !event.inputs.includes(input));
    if (event.type === 'closed') await this.#closed(ask);
    this.#store.save();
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
      if (this.#releasesUnderWay.has(ask.id) || (this.#retries.get(ask.id)?.at ?? now) > now) continue;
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
      this.#retries.delete(ask.id);
      this.#store.save();
    } catch (e) {
      this.#failedRelease(ask, e);
    } finally {
      this.#releasesUnderWay.delete(ask.id);
    }
  }

  // The release of ask failed with e: it is tried again after a wait that doubles with each failure. Only the first failure is logged.
  #failedRelease(ask: Ask, e: Error) {
    const last = this.#retries.get(ask.id);
    const waitMs = last ? Math.min(last.waitMs * 2, releaseRetryMs.max) : releaseRetryMs.first;
    this.#retries.set(ask.id, { at: this.#now() + waitMs, waitMs });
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
  async #sessionState(id: string) {
    try {
      return await this.#deps.sessions.get(id);
    } catch (e) {
      if (e.code === 'session_not_found') return undefined;
      throw e;
    }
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
