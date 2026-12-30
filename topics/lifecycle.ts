import { notice } from '../feishu/message-cards.ts';
import { withoutAttachments } from '../feishu/attachments.ts';
import { slash } from './commands.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import { handoffText } from '../sessions/handoff.ts';
import { groupLabel } from './agent-start.ts';
import { agentNameOf } from './agent-name.ts';
import { allEventTypes, messageInput, topicConsumer, topicLabels } from './topics.ts';
import {
  startableConfigs,
  chosenConfigText,
  noConfigOnline,
  noConfigForMembers,
  fixedConfigCodes,
  chosenConfig,
} from '../capabilities/agent-configs.ts';
import { brief } from './notices.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Pending, Subscriber, Topic } from './contracts.ts';
import type { Routed } from '../capabilities/task-routing.ts';
import type { Consumer, SessionEventType, SessionSpec, StartSpec } from '../sessions/session-types.ts';
import type { Inbound, Message } from './inbound.ts';
import type { Topics } from './topics.ts';
import type { Machine } from '../capabilities/contracts.ts';

// What a new topic says when no agent configuration can run it (see startableConfigs), by the code of the error: none whose machine is
// online, which a later message may find, or none that the owner opened to members, which only the owner can change. A chat whose binding
// fixes a configuration says why that one cannot (see fixedConfigCodes) instead.
const unstartedNotices: Record<string, string> = {
  configs_offline: `${noConfigOnline}，话题没有启动，请稍后重发消息。`,
  no_member_configs: `${noConfigForMembers}，话题没有启动。`,
};

// The codes of a start that met the machine of its agent configuration offline or not ready, or the configurations that could run a topic
// that is not routed yet on enabled machines that are offline or not ready (configs_not_ready): the topic waits for them, and starts once
// they are back. The resident waits on them too (see ResidentSessions).
export const machineWaitCodes = [
  'client_offline',
  'machine_offline',
  'runtime_unreachable',
  'sync_failed',
  'kind_unavailable',
  'configs_not_ready',
];

// How long the agent of a topic may sit idle before the session layer closes it; the next input starts it again on its conversation (see
// SessionSpec.idleExitAfter). It is long enough that an agent the owner comes back to within a working session stays, and short enough that
// the agents of the topics of a day do not pile up.
export const idleExitMs = 2 * 3600000;

// How long a topic that ended or failed keeps its workspace, and how long the session of a topic that does nothing stays open (see sweep).
const keepFor = 7 * 24 * 3600000;

// What the thread hears when an adopted agent went: the topic ends, since nobody can start that agent again.
export const adoptedGone = '被接管的 Agent 已退出、已被替换或所在的终端已关闭，话题已结束接管';

// The lifecycle of a topic's sessions: routing and starting the first session, starting a new session on the conversation of a topic that
// ended, closing the session of a topic that sat idle for a week, /stop, ending a topic, and removing what a topic leaves behind on its
// machine, also when its binding goes.
export class Lifecycle {
  #store: Store;
  #topics: Topics;
  // In memory: the topics whose start runs now, so that one topic never starts twice at once, those whose cleanup runs now, and the
  // removals of workspaces under way, by topic, which a start of the topic waits for (see removeWorkspace).
  #starting = new Set<string>();
  #cleaning = new Set<string>();
  #removing = new Map<string, Promise<boolean>>();

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  get #deps() {
    return this.#topics.deps;
  }

  // At the start of the topics: starts again the topics that were starting when the control plane stopped, with the route they have, brings
  // the open topics in line with their sessions (see settle), and goes on with the cleanup of the topics of bindings that were removed.
  async start() {
    const work: Promise<unknown>[] = [];
    for (const t of this.#store.data.topics) {
      if (t.going) work.push(this.cleanUp(t));
      else if (t.state === 'starting' && !this.#store.residents.has(t.id)) this.#ensureStarted(t);
      else if (t.state === 'open' && t.session && !this.#store.residents.has(t.id)) work.push(this.settleOpen(t));
    }
    await Promise.all(work);
  }

  // Every 10 seconds: starts again the topics whose start waits for the machine of their agent configuration, once it is online, and goes on
  // with cleanups that a machine kept from finishing. Only a machine that is enabled is waited for: a topic whose machine the owner disabled
  // or removed starts at once too, as does one whose binding was disabled meanwhile, and the start fails (see start and failed).
  async tick() {
    for (const t of this.#store.data.topics) {
      if (t.going) {
        if (this.#machineOnline(t)) void this.#topics.track(this.cleanUp(t));
      } else if (t.state === 'starting' && !this.#store.residents.has(t.id)) {
        if (!this.#awaitsMachine(t) || !this.#bindingOf(t)?.enabled) this.#ensureStarted(t);
      }
    }
  }

  // Whether routed topic t waits for its machine to come back: the machine is enabled, and its client is not ready.
  #awaitsMachine(t: Topic) {
    if (!t.routed) return false;
    const m = this.#store.data.machines.find((x) => x.id === t.machineId);
    return Boolean(m?.enabled && !this.#deps.online(m));
  }

  #bindingOf(t: Topic) {
    return this.#store.data.bindings.find((x) => x.id === t.bindingId);
  }

  // Open topic t, at the start of the topics, in its queue: the topic reads its session, which it has not read since the control plane
  // stopped, and what waits for the session goes to it (see handOn). Then what the thread shows of the session follows what the session is
  // now: the cards of requests that the session does not wait on expire, a request that it waits on gets its card when it has none (one that
  // Feishu refused before the stop, see RequestCards.opened), the reactions of messages that wait for nothing go, and a COT whose turn is
  // over closes, unless its message still waits for a reply.
  settleOpen(t: Topic) {
    return this.#topics.queue(t, () => this.#settle(t));
  }

  async #settle(t: Topic) {
    try {
      await this.#topics.readSession(t, t.session!);
      await this.handOn(t, t.session!);
      const state = await this.#deps.sessions.get(t.session!);
      const waiting = new Set([...state.current, ...state.queued]);
      await this.#topics.requestCards.expireStale(t);
      for (const r of state.requests) await this.#topics.requestCards.opened(t, r);
      for (const r of [...t.reactions]) {
        if (!waiting.has(messageInput(r.messageId))) await this.#topics.reactions.drop(t, r);
      }
      // While the COT's message waits for a reply, the topic has not read what came of it, and that event, still to be read, says whether
      // the COT completes or fails.
      if (t.cot && !this.#topics.cotInput(t) && state.status !== 'working' && state.status !== 'waiting')
        await this.#topics.cot.done(t);
    } catch (e) {
      this.#store.log('Agent 会话', `${agentNameOf(t)}：没能接上会话，${brief(e)}`, 'error');
    }
  }

  // In the queue of topic t, whose session is session and open: who follows the topic follows the session (see subscribeFollowers), the
  // messages that waited go to the session in order (see flush), and so does what was handed to the agent while the topic had no open
  // session (see Topics.giveCarried).
  async handOn(t: Topic, session: string) {
    await this.#subscribeFollowers(t, session);
    await this.flush(t);
    await this.#topics.giveCarried(t);
  }

  // Whether the machine of topic t is enabled and online; a topic without a machine has none.
  #machineOnline(t: Topic) {
    const m = t.machineId ? this.#store.data.machines.find((x) => x.id === t.machineId) : undefined;
    return Boolean(m?.enabled && this.#deps.online(m));
  }

  // Whether topic t, which has no open session, starts one for the next message: a topic whose start failed starts again, with the route it
  // has, or in its directory when it is of before the projects (see beforeProjects); one that ended opens a new session on its conversation
  // when the topics plugin started its agent, in a workspace of its project. An adopted topic never does (its agent was the owner's), nor the
  // resident, which has its own (see ResidentSessions), nor a topic of before the projects that ended, nor one whose root message was
  // withdrawn, under which nothing its agent says can be posted (see abandonWithdrawnRoot).
  restarts(t: Topic) {
    if (t.adopted || this.#store.residents.has(t.id) || t.going || t.rootWithdrawn) return false;
    if (t.state === 'failed') return true;
    return t.state === 'closed' && Boolean(t.routed);
  }

  // In the queue of starting topic t: msg waits until its session is open, and the start runs. An adopted topic starts no agent of its own:
  // its agent is the owner's.
  keep(t: Topic, msg: Message, replyTo?: Consumer) {
    this.#topics.update(t, { pending: [...(t.pending ?? []), pendingOf(msg, replyTo)] });
    if (!t.adopted) this.#ensureStarted(t);
  }

  // In the queue of topic t, which failed or ended: starts it again with msg, which waits until its session is open.
  restart(t: Topic, msg: Message, replyTo?: Consumer) {
    this.#topics.update(t, { pending: [pendingOf(msg, replyTo)] });
    this.reopen(t);
  }

  // In the queue of topic t, which failed or ended: starts it again, on its conversation when it has one; what waits for it goes to its
  // session once it is open (see handOn).
  reopen(t: Topic) {
    this.#topics.update(t, { state: 'starting', error: '' });
    delete t.endedAt;
    this.#store.save();
    this.#ensureStarted(t);
  }

  #ensureStarted(t: Topic) {
    if (this.#starting.has(t.id)) return;
    this.#starting.add(t.id);
    void this.#topics.track(this.#start(t).finally(() => this.#starting.delete(t.id)));
  }

  // Starts the session of starting topic t, outside its queue, so that the messages that come meanwhile wait in pending rather than behind
  // a start that can take a minute: decides its project, branch and agent configuration once (see route), prepares its workspace (see
  // AgentSpecs.agentSpec), which prepares again the workspace of a topic that ended and whose workspace was removed, and opens the session,
  // on the topic's conversation when it has one, with the topic and its followers as consumers from its first event (see consumersOf). The
  // first session of a topic has the topic's id, so that the id that other agents read is the topic's; a later one gets an id of its own
  // (see openSession). Then the topic is open (see opened); a start that failed is told (see failed). A topic whose binding was removed
  // while it started closes what the start opened, and is left to its cleanup (see cleanUp). A topic whose binding the owner disabled, as
  // while it waited on its machine, takes no more work: its start fails, and the thread hears it as any failed start.
  async #start(t: Topic) {
    const b = this.#bindingOf(t);
    if (!b) return;
    let routed: Routed | undefined;
    let session: string;
    try {
      if (!b.enabled) throw Error('会话绑定已停用');
      let spec: { machine: string; start: StartSpec };
      if (beforeProjects(t)) {
        spec = this.#deps.agentSpecs.startSpecOf(this.agentConfig(t), {
          cwd: t.cwd!,
          title: t.title,
          group: groupLabel(b),
        });
      } else {
        routed = await this.route(b, t);
        // A removal of the topic's workspace that began before this start finishes first, so that it does not remove the workspace that
        // the start prepares (see removeWorkspace).
        const removal = this.#removing.get(t.id);
        if (removal) await removal;
        const placement = {
          project: t.projectId,
          branch: t.branch,
          workspace: workspaceOf(t),
          title: t.title,
          group: groupLabel(b),
        };
        spec = await this.#deps.agentSpecs.agentSpec(this.agentConfig(t), placement);
      }
      // The workspace is there again, which a later sweep removes again once the topic ended.
      delete t.swept;
      this.#topics.update(t, { cwd: spec.start.cwd, machineId: spec.machine });
      const start = t.conversation ? { ...spec.start, resume: t.conversation } : spec.start;
      const agent = { machine: spec.machine, start };
      session = await this.openSession(t, {
        title: t.title,
        labels: topicLabels(t.id),
        agent,
        idleExitAfter: idleExitMs,
      });
    } catch (e) {
      if (t.going) return;
      await this.#topics.queue(t, () => this.#failed(b, t, e));
      return;
    }
    if (t.going) return this.#closeUnwanted(t, session);
    await this.#topics.queue(t, () => this.#opened(b, t, session, routed));
  }

  // Opens a session of topic t as spec, with the topic and those that follow it as consumers from its first event (see consumersOf), and
  // resolves to its id; the resident opens its own with it too (see ResidentSessions). A session that is open and labelled as the topic's
  // is one that a start opened before a stop of the control plane cut it off from the topic's record, whichever session of the topic it
  // was: the topic takes it rather than opening another (see leftOpen). The first session of a topic has the id of the topic; when a session
  // that is not the topic's has that id, the topic opens one with an id of its own.
  async openSession(t: Topic, spec: SessionSpec) {
    const left = await this.leftOpen(t);
    if (left) return left;
    const consumers = await this.#consumersOf(t);
    if (t.session) return (await this.#deps.sessions.open(spec, { consumers })).session;
    try {
      return (await this.#deps.sessions.open(spec, { id: t.id, consumers })).session;
    } catch (e) {
      if (e.code !== 'invalid_params' || !(await this.#isSession(t.id))) throw e;
      return (await this.#deps.sessions.open(spec, { consumers })).session;
    }
  }

  // The latest open session labelled as topic t's, or nothing (see openSession, and Adoption for one that a takeover opened).
  async leftOpen(t: Topic) {
    const open = await this.#deps.sessions.list({ labels: topicLabels(t.id), open: true });
    return open.at(-1)?.session;
  }

  // Whether the session layer has a session with id id, open or closed.
  async #isSession(id: string) {
    try {
      await this.#deps.sessions.get(id);
      return true;
    } catch {
      return false;
    }
  }

  // The consumers of a session that topic t opens: the topic itself, for every event, and those that follow the topic (see Topic.subscribers).
  // A follower session that ended takes nothing, and is left out.
  async #consumersOf(t: Topic) {
    const consumers: { consumer: Consumer; types: SessionEventType[] }[] = [
      { consumer: { external: topicConsumer(t.id) }, types: allEventTypes },
    ];
    for (const follower of t.subscribers ?? []) {
      const consumer = followerConsumer(follower);
      if ('session' in consumer && !(await this.#isOpen(consumer.session))) continue;
      consumers.push({ consumer, types: follower.types });
    }
    return consumers;
  }

  async #isOpen(session: string) {
    try {
      return (await this.#deps.sessions.get(session)).status !== 'closed';
    } catch {
      return false;
    }
  }

  // Closes session, which the start of topic t opened after the binding of t was removed: nothing would close it otherwise. The cleanup of the
  // topic goes on with the next tick (see tick).
  async #closeUnwanted(t: Topic, session: string) {
    try {
      await this.#deps.sessions.close(session);
    } catch (e) {
      this.#store.log('话题清理', `${agentNameOf(t)}：未能关闭启动时打开的会话，${brief(e)}`, 'error');
    }
  }

  // In the queue of topic t, whose start opened session: the topic is open, reads the session, and what waits for the session goes to it
  // (see handOn).
  async #opened(b: Binding, t: Topic, session: string, routed: Routed | undefined) {
    delete t.startWait;
    this.#topics.update(t, { state: 'open', session, error: '' });
    delete t.endedAt;
    this.#store.save();
    await this.#topics.readSession(t, session);
    const config = this.#store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
    const configNote = config ? `，${chosenConfigText(config, routed?.choice)}` : '';
    this.#store.log('Agent 会话', `${b.name}：已启动 ${agentNameOf(t)}${configNote}`);
    await this.handOn(t, session);
  }

  // Has those that follow topic t follow session, its session (see Topic.subscribers), as a session that the topic opens has them from its
  // first event (see consumersOf); this is for a session that opened before, which may lack them. Subscribing again changes nothing. A
  // follower that fails, as a background ask whose session ended, is logged and keeps its record: the topic outlives the sessions of both.
  async #subscribeFollowers(t: Topic, session: string) {
    for (const follower of t.subscribers ?? []) {
      const consumer = followerConsumer(follower);
      try {
        await this.#deps.sessions.subscribe(session, consumer, follower.types);
      } catch (e) {
        if (e.code === 'closed' || e.code === 'session_not_found') continue;
        this.#store.log('Agent 会话', `${agentNameOf(t)}：有一个关注这个话题的会话没能订阅，${brief(e)}`, 'error');
      }
    }
  }

  // In the queue of open topic t: gives its session the messages that waited for it, in order, each leaving the list once the session took it
  // or it was turned away with a notice (see Topics.sendMessage). A session that closed before the topic read its close takes none of them:
  // the first stays where it is, they all wait in their order for the next session, which the topic opens once it reads the close (see
  // TopicEvents), and flush stops, since the close comes in the queue that flush holds.
  async flush(t: Topic) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    if (!b) return;
    const a = this.#deps.app(t.appId);
    while (t.state === 'open' && t.pending?.length) {
      const [{ replyTo, ...msg }] = t.pending;
      if (!(await this.#topics.sendMessage(a, b, t, msg, replyTo))) return;
      this.#topics.update(t, { pending: (t.pending ?? []).filter((p) => p.messageId !== msg.messageId) });
    }
    if (t.pending && !t.pending.length) {
      delete t.pending;
      this.#store.save();
    }
  }

  // In the queue of topic t, whose start failed with e. A machine that is enabled while offline or not ready keeps the topic starting with
  // its messages, and the start runs again once the machine is back (see tick); the thread hears nothing of it, and the owner hears of the
  // machine in person once the start waited 30 seconds (see OutageNotices), as for the sessions on the machine. Any other failure fails the
  // topic: the thread says why, unless the owner disabled its binding, the messages that waited lose their reactions, and the agents that
  // wait for the topic hear that it could not start (see tellUnstarted); the next message starts it again.
  async #failed(b: Binding, t: Topic, e: Error & { code?: string; machines?: string[] }) {
    // Only a machine that is enabled comes back by itself: one that the owner disabled or removed fails the start.
    const enabled = (id: string) => Boolean(this.#store.data.machines.find((m) => m.id === id)?.enabled);
    const machines = (t.machineId ? [t.machineId] : e.machines)?.filter(enabled);
    if (machineWaitCodes.includes(e.code!) && machines?.length) {
      const config = this.#store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
      const kind = e.code === 'kind_unavailable' ? config?.kind : undefined;
      // A wait is logged as it begins, not at every tick that tries again: a machine can stay away for days.
      if (this.waitOnMachines(t, brief(e), machines, kind))
        this.#store.log('Agent 会话', `${b.name}：${agentNameOf(t)} 在等机器，${brief(e)}`);
      return;
    }
    this.#store.log('Agent 会话', `${b.name}：启动失败，${brief(e)}`, 'error');
    delete t.startWait;
    const pending = t.pending ?? [];
    this.#topics.update(t, { state: 'failed', error: brief(e), endedAt: this.#topics.now() });
    delete t.pending;
    this.#store.save();
    // Details can hold local paths and raw runtime errors; they stay in the topic and the log, unless no configuration can run the topic,
    // which says why.
    const text = fixedConfigCodes.includes(e.code!)
      ? `Agent 启动失败：${e.message}`
      : (unstartedNotices[e.code!] ?? '启动失败，请在 Bridge 管理台查看原因');
    // A binding that the owner disabled hears nothing in its chat, which the bot no longer serves, as a resident ends without a word there
    // (see ResidentSessions.retire); the reason stays on the topic for the console.
    if (b.enabled) await this.#topics.notify(t, text);
    for (const msg of pending) await this.#topics.reactions.dropOf(t, msg.messageId);
    await this.#tellUnstarted(t, pending, text);
  }

  // Records that the start of topic t waits on machines (see Topic.startWait), with error as the topic's error and kind when the machine
  // cannot run the kind of its agent, and says whether the wait began now; the resident records its waits with it too (see
  // ResidentSessions). A start that waits tries again every 10 seconds for as long as the machines stay away, which may be days: a try that
  // changes nothing writes nothing, since every write of the state file holds up the only thread of the control plane.
  waitOnMachines(t: Topic, error: string, machines: string[], kind?: string) {
    const began = !t.startWait;
    const startWait = { since: t.startWait?.since ?? this.#topics.now(), machines, ...(kind && { kind }) };
    if (!began && t.error === error && sameWait(t.startWait!, startWait)) return false;
    this.#topics.update(t, { error, startWait });
    return began;
  }

  // Tells those that wait for topic t, whose start failed with the notice text, that it could not start, as the session layer tells the
  // consumers of an agent that could not start: those that follow how it goes (see Topic.subscribers) and those that a message that waited
  // names, each once. No session of the topic exists yet that could tell them. A topic hears it as what another session hands it (see
  // Topics.handOff), a background ask as an input of its session.
  async #tellUnstarted(t: Topic, pending: Pending[], text: string) {
    const failed = { type: 'failed' as const, inputs: [], reason: 'start_failed' as const };
    const input = (isBrief: boolean) => ({
      id: `unstarted:${t.id}:${t.endedAt}`,
      text: handoffText({ title: t.title, id: t.id }, failed, { detail: text, brief: isBrief })!,
    });
    for (const { consumer, brief: isBrief } of waitersOf(t, pending)) {
      try {
        if ('external' in consumer) await this.#topics.handOff(consumer, input(isBrief));
        else await this.#deps.sessions.send(consumer.session, input(isBrief));
      } catch (e) {
        this.#store.log('Agent 会话', `${agentNameOf(t)}：没能告诉等它的会话话题没有启动，${brief(e)}`, 'error');
      }
    }
  }

  // The agent configuration that topic t starts with.
  agentConfig(t: Topic) {
    const config = this.#store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
    if (!config) throw Error('Agent 配置不存在');
    return config;
  }

  // Decides, once, the project of topic t, the branch of its worktrees and the agent configuration that runs it, among those that can run it
  // now (see startableConfigs: a topic that a member opened only gets one that the owner opened to members, and the one that the binding
  // fixes is the only one there is); the topic is routed then, and keeps them: a start that failed later, and the start of a topic that
  // ended, do not decide again. A topic that has a configuration before it is routed got it from the agent that opened it, which is then the
  // only candidate (see chosenConfig). Resolves to what it decided, or to nothing for a topic that was decided before. Fails when the project
  // of the topic is gone or no configuration can run it, with configs_not_ready when one could once its machine is back, which the topic
  // waits for (see failed).
  async route(b: Binding, t: Topic) {
    if (t.projectId && !this.#store.data.projects.some((p) => p.id === t.projectId)) throw Error('项目不存在');
    if (t.routed) return;
    const members = !this.#topics.openedByOwner(t);
    const data = this.#store.data;
    const choose = (online: Topics['deps']['online']) =>
      t.agentConfigId
        ? [chosenConfig(data, online, { id: t.agentConfigId, members, fixedConfigId: b.agentConfigId })]
        : startableConfigs(data, online, { members, fixedConfigId: b.agentConfigId });
    let candidates;
    try {
      candidates = choose(this.#deps.online);
    } catch (e) {
      if (e.code !== 'fixed_config_offline' && e.code !== 'configs_offline') throw e;
      // Repeat the same eligibility check with the enabled machines that are not ready: those whose client is offline, as while it
      // restarts for an update, and those whose client is connected while herdr is out of reach or the control plane catches up with its
      // events. Never route to them until readiness is confirmed: the topic waits on those machines, as any input waits on a machine that
      // is away. A disabled machine stays out, and so does a configuration that the rules leave out for any other reason, which fails.
      const notReady = (m: Machine) => m.enabled && !this.#deps.online(m);
      let waiting;
      try {
        waiting = choose((m, kind) => this.#deps.online(m, kind) || notReady(m));
      } catch {
        throw e;
      }
      const machines = data.machines.filter((m) => notReady(m) && waiting.some((c) => c.machineId === m.id));
      throw Object.assign(Error('能用的 Agent 配置所在的机器不在线或者还不能启动 Agent'), {
        code: 'configs_not_ready',
        machines: machines.map((m) => m.id),
      });
    }
    return routeTask({
      store: this.#store,
      askModel: this.#deps.askModel,
      label: b.name,
      fixedConfigId: b.agentConfigId,
      task: withoutAttachments(t.task?.content ?? t.title),
      projectId: t.projectId,
      branch: t.branch,
      candidates,
      chosenConfigId: t.agentConfigId,
      workspace: workspaceOf(t),
      workspaces: this.#deps.workspaces,
      randomPrefix: 'topic',
      onRouted: ({ project, branch, config }) => {
        if (!branch) delete t.branch;
        this.#topics.update(t, {
          routed: true,
          agentConfigId: config.id,
          machineId: config.machineId,
          ...(project && { projectId: project.id }),
          ...(branch && { branch }),
        });
      },
    });
  }

  // Hold the queue only to select the running turn and initiate Esc. Its
  // acknowledgement may arrive after the topic has opened another COT.
  async stop(t: Topic) {
    try {
      const pending = await this.#topics.queue(t, async () => {
        const status = await this.#topics.statusOf(t);
        if (!status || !['working', 'waiting', 'stuck'].includes(status)) {
          await this.#topics.notify(t, 'Agent 当前空闲，无需停止');
          return;
        }
        return { cot: t.cot?.messageId, session: t.session, request: this.#deps.sessions.interrupt(t.session!) };
      });
      if (!pending) return;
      await pending.request;
      this.#store.log('话题停止', `${agentNameOf(t)}：已发送停止`);
      await this.#topics.queue(t, async () => {
        if (t.session !== pending.session || t.cot?.messageId !== pending.cot) return;
        if (t.cot) await this.#topics.cot.closeInterrupted(t);
        else await this.#topics.notify(t, '已停止 Agent 当前的工作');
      });
    } catch (e) {
      this.#store.log('话题停止', `${agentNameOf(t)}：未能停止，${brief(e)}`, 'error');
      return this.#topics.queue(t, () => this.#topics.notify(t, '未能停止 Agent，请稍后重试'));
    }
  }

  // /stop as a root message of binding b, which the stop button of a COT sends in a direct chat: it stops the one open topic of the chat whose
  // COT is open; with none or several the bot asks in the message's thread for /stop in the topic. It never opens a topic. Never rejects.
  async stopChat(a: App, b: Binding, msg: Inbound) {
    const open = this.workCots(b);
    if (open.length === 1) return this.stop(open[0]);
    try {
      await this.#deps.reply(a, b.chatId, msg.messageId, { card: notice(`请在要停止的话题里发送 ${slash.stop}`) });
    } catch (e) {
      this.#store.log('话题停止', `${b.name}：${brief(e)}`, 'error');
    }
  }

  // The open work topics of binding b whose COT is open.
  workCots(b: Binding) {
    return this.#store.data.topics.filter(
      (t) => t.bindingId === b.id && t.state === 'open' && t.cot && !this.#store.residents.has(t.id) && !t.going,
    );
  }

  // Ends open topic t because its root message was withdrawn: Feishu refuses every reply under it, so nothing its agent says can reach the
  // thread any more. The session is closed, and the topic ends without a word in the chat, for good (see restarts); the reason shows in
  // t.error and the log. A topic that is not open any more is left alone. Never rejects.
  async abandonWithdrawnRoot(t: Topic) {
    if (t.state !== 'open') return;
    const reason = '发起的消息已撤回';
    this.#topics.update(t, { error: reason, rootWithdrawn: true });
    await this.end(t, undefined, reason);
    try {
      await this.#deps.sessions.close(t.session!);
    } catch (e) {
      this.#store.log('话题结束', `${agentNameOf(t)}：${reason}，未能关闭 Agent，${brief(e)}`, 'error');
    }
    this.#store.log('话题结束', `${agentNameOf(t)}：${reason}，已结束话题`);
  }

  // Ends open topic t, whose session closed or is about to: it keeps the conversation of its agent, which a later session resumes, says text
  // when given, and wraps up (see wrapUp).
  async end(t: Topic, text: string | undefined, reason: string) {
    if (t.state !== 'open') return;
    const conversation = await this.#topics.conversationOf(t);
    this.#topics.update(t, { state: 'closed', endedAt: this.#topics.now(), ...(conversation && { conversation }) });
    if (text) await this.#topics.notify(t, text);
    await this.wrapUp(t, reason);
  }

  // What a topic leaves behind in the chat and on its machine when its session ends: its open COT shows the run failed with reason, its
  // reactions are removed, its request cards show 已失效 and the directory of its attachments is removed.
  async wrapUp(t: Topic, reason: string) {
    await this.#topics.cot.closeError(t, reason);
    await this.#topics.reactions.dropAll(t);
    await this.#topics.requestCards.dropAll(t);
    await this.#topics.attachments.clean(t);
  }

  // Once a day: closes the sessions of the topics that did nothing for a week, keeping their conversations for the next message, and removes
  // their workspaces; removes the workspaces of the topics that ended or failed more than a week ago; and goes on with the cleanup of the
  // topics of bindings that were removed. A workspace with changes that are not committed stays (see removeWorkspace in link.ts), and the
  // next sweep looks at it again. Never rejects; resolves when all are done.
  async sweep() {
    const now = this.#topics.now();
    const work: Promise<unknown>[] = [];
    for (const t of this.#store.data.topics) {
      if (t.going) work.push(this.cleanUp(t));
      else if (t.state === 'open' && t.routed && !this.#store.residents.has(t.id)) work.push(this.#ageOut(t, now));
      else if (['closed', 'failed'].includes(t.state) && t.endedAt != null && now - t.endedAt > keepFor)
        work.push(this.#removeWorkspace(t));
    }
    await Promise.all(work);
  }

  // Closes the session of open topic t when it shows no activity for keepFor (see Sessions.close), in the topic's queue, and removes its
  // workspace once the session is closed: the open session is never left without its workspace. The session is looked at again in the queue:
  // what waited there before the close, such as a message of the thread, may have just given it something to do, which a close would cut off.
  async #ageOut(t: Topic, now: number) {
    if (!(await this.#quietFor(t, now))) return;
    const closed = await this.#topics.queue(t, async () => {
      if (t.state !== 'open' || !(await this.#quietFor(t, now))) return false;
      await this.end(t, undefined, '话题一周没有动静，Agent 会话已关闭');
      await this.#deps.sessions.close(t.session!);
      return true;
    });
    if (!closed) return;
    this.#store.log('Agent 会话', `${agentNameOf(t)}：一周没有动静，已关闭会话，下一条消息会恢复`);
    await this.#removeWorkspace(t);
  }

  // Whether the session of topic t showed no activity for more than keepFor at time now; a session that the session layer cannot find shows
  // nothing to go by, and is left alone.
  async #quietFor(t: Topic, now: number) {
    try {
      const { lastActiveAt } = await this.#deps.sessions.get(t.session!);
      return now - lastActiveAt > keepFor;
    } catch {
      return false;
    }
  }

  // Removes the workspace of topic t, which has no open session, once: its branch goes with it unless it has commits of its own (see
  // removeWorkspace in link.ts). A topic that the plugin never prepared a workspace for has nothing to remove, and one that opened again
  // meanwhile, or whose start runs, works in it: an open topic never loses its workspace. A start of the topic that comes while the removal
  // runs waits for it (see start), and prepares the workspace again. Resolves to whether nothing is left to remove; a removal that fails is
  // logged and tried again by a later sweep or cleanup.
  #removeWorkspace(t: Topic): Promise<boolean> {
    if (!t.routed || t.swept || t.adopted || !t.machineId) return Promise.resolve(true);
    const running = this.#removing.get(t.id);
    if (running) return running;
    if (this.#starting.has(t.id) || (!t.going && (t.state === 'open' || t.state === 'starting')))
      return Promise.resolve(false);
    const removal = this.#remove(t).finally(() => this.#removing.delete(t.id));
    this.#removing.set(t.id, removal);
    return removal;
  }

  // The removal of the workspace of topic t from its machine (see AgentSpecs.removeWorkspace). The topic keeps the name of its branch, which
  // it prepares its workspace on again when it opens again; the name is released with the record of the topic (see cleanUp). Never rejects.
  async #remove(t: Topic) {
    try {
      await this.#deps.agentSpecs.removeWorkspace(workspaceOf(t));
    } catch (e) {
      if (e.code === 'uncommitted_changes')
        this.#store.log('话题清理', `${agentNameOf(t)}：保留了工作目录，${brief(e)}，下次清理时再看`);
      else this.#store.log('话题清理', `${agentNameOf(t)}：未能删除工作目录，${brief(e)}`, 'error');
      return false;
    }
    this.#topics.update(t, { swept: true });
    this.#store.log('话题清理', `${agentNameOf(t)}：已删除工作目录`);
    return true;
  }

  // Drops the topics of a removed binding. Each is marked as going, so that nothing finds it any more, and cleaned up (see cleanUp); the
  // record goes once nothing of it is left. Resolves once every cleanup ran once.
  unbind(bindingId: string) {
    const dropped = this.#store.data.topics.filter((t) => t.bindingId === bindingId && !t.going);
    for (const t of dropped) t.going = true;
    this.#store.save();
    return Promise.all(dropped.map((t) => this.cleanUp(t)));
  }

  // Cleans up topic t of a removed binding, outside its queue, so that a slow machine holds up nothing else: its session is closed and its
  // agent let go of in its terminal (see Sessions.close with release), the topic stops reading its sessions, its COT shows the run failed,
  // its reactions and cards go, its workspace and its attachments are removed, and then the record, whose workspace the topic releases
  // with it: its branch name is free again unless the machine kept the branch (see AgentSpecs.releaseWorkspace). What cannot be done now, as
  // on a machine that is offline, is tried again (see tick and sweep); a release that waits for its machine to be enabled and online is no
  // failure, and is not logged as one. A topic whose start runs now is left to the next tick: the start may be preparing the workspace, and
  // it closes what it opened once it sees the topic going (see start, and ResidentSessions.starting for the resident); one that is taking an
  // agent over is cleaned up once the takeover let the agent go again (see Adoption). Never rejects.
  async cleanUp(t: Topic) {
    if (this.#cleaning.has(t.id) || this.#starting.has(t.id) || this.#topics.residentSessions.starting(t)) return;
    if (t.takeover && !t.takeover.taken) return;
    this.#cleaning.add(t.id);
    try {
      if (t.session && t.state === 'open') {
        this.#topics.update(t, { state: 'closed', endedAt: this.#topics.now() });
        await this.#deps.sessions.close(t.session, 'release');
      }
      await this.#topics.unfollow(t);
      await this.wrapUp(t, '会话绑定已移除');
      if (!(await this.#removeWorkspace(t))) return;
      if (t.attachmentDir) return;
      try {
        await this.#deps.agentSpecs.releaseWorkspace(workspaceOf(t));
      } catch (e) {
        if (e.code === 'machine_offline') return;
        throw e;
      }
      this.#store.forgetTopic(t.id);
      this.#store.data.topics = this.#store.data.topics.filter((x) => x !== t);
      this.#store.save();
    } catch (e) {
      this.#store.log('话题清理', `${agentNameOf(t)}：${brief(e)}，稍后再试`, 'error');
    } finally {
      this.#cleaning.delete(t.id);
    }
  }
}

// The id of the workspace of topic t (see Topic.workspace).
export const workspaceOf = (t: Topic) => t.workspace ?? t.id;

// Whether topic t is of a binding of a version before the projects: it has the directory it started in, but no route. It keeps that
// directory: it starts again there, without a route or a workspace of a project.
const beforeProjects = (t: Topic) => !t.routed && t.cwd !== undefined;

// Whether start waits a and b, of the same start, wait on the same machines for the same kind.
function sameWait(a: NonNullable<Topic['startWait']>, b: NonNullable<Topic['startWait']>) {
  if (a.kind !== b.kind || a.machines.length !== b.machines.length) return false;
  return a.machines.every((machine, i) => machine === b.machines[i]);
}

// A message that waits for its topic's session, with the consumer of what comes of it.
export const pendingOf = (msg: Message, replyTo?: Consumer): Pending => ({ ...msg, ...(replyTo && { replyTo }) });

// The consumer that follower names, as a session of its topic has it: a follower session that may not read the topic is brief there (see
// handoffText). A topic follower writes its brief texts itself (see TopicEvents).
function followerConsumer(follower: Subscriber): Consumer {
  const { consumer } = follower;
  if ('session' in consumer && follower.brief) return { ...consumer, brief: true };
  return consumer;
}

// The consumers that wait for topic t, whose start failed with the messages pending that waited, each once: those that follow whether it
// fails, briefly as their record says, and those that a message that waited names, which asked the topic.
function waitersOf(t: Topic, pending: Pending[]) {
  const waiters: { consumer: Consumer; brief: boolean }[] = [];
  const add = (consumer: Consumer, isBrief: boolean) => {
    if (waiters.some((w) => sameConsumer(w.consumer, consumer))) return;
    waiters.push({ consumer, brief: isBrief });
  };
  for (const follower of t.subscribers ?? []) {
    if (follower.types.includes('failed')) add(follower.consumer, Boolean(follower.brief));
  }
  for (const msg of pending) {
    if (msg.replyTo) add(msg.replyTo, 'session' in msg.replyTo && Boolean(msg.replyTo.brief));
  }
  return waiters;
}

// Whether a and b are the same consumer: the same session, or the same external consumer.
export function sameConsumer(a: Consumer, b: Consumer) {
  if ('session' in a) return 'session' in b && a.session === b.session;
  return 'external' in b && a.external === b.external;
}
