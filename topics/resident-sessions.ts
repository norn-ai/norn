import { visibleTopics } from './storage.ts';
import { isDeepStrictEqual } from 'node:util';
import { uuid } from '../store/core.ts';
import { notice } from '../feishu/message-cards.ts';
import { mayHaveSent } from '../feishu/platform.ts';
import { failureWords } from '../sessions/handoff.ts';
import { slash } from './commands.ts';
import { groupLabel } from './agent-start.ts';
import { agentNameOf } from './agent-name.ts';
import { hasBranch } from '../capabilities/workspaces.ts';
import { randomBranch } from '../capabilities/worktree-branch.mjs';
import { messageInput, messageOfInput, topicLabels } from './topics.ts';
import {
  rotationAt,
  handoffDeadline,
  handoffPrompt,
  sessionPreamble,
  restartAfterMs,
  residentDown,
  residentStartFailed,
  hasResident,
  automationNotice,
  residentKind,
} from './resident.ts';
import { fixedConfigCodes, fixedConfig } from '../capabilities/agent-configs.ts';
import { brief } from './notices.ts';
import { machineWaitCodes } from './lifecycle.ts';
import type { Store } from './storage.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Resident } from './resident-types.ts';
import type { Topic } from './contracts.ts';
import type { Inbound, Message } from './inbound.ts';
import type { Topics } from './topics.ts';

// Why the resident cannot start, in the words of the direct chat: its configuration says why, or the console does. A machine that is away
// is no such reason: the resident waits on it (see waitsOnMachine).
function residentDownReason(e: Error & { code?: string }) {
  if (fixedConfigCodes.includes(e.code!)) return e.message;
  return residentStartFailed;
}

// Whether a start of the resident that failed with code met the machine of its configuration away or not ready, as for a topic (see
// machineWaitCodes), or with fixed_config_offline, with which its configuration says so before the start reaches the machine: while the
// machine is enabled (see start), the resident keeps starting, tries again at each tick, and the owner hears of the machine in person once the start waited 30 seconds (see
// OutageNotices), as for the sessions on it. Before 2026-12-23 the direct chat heard at once that the client of the machine had lost the
// control plane, also when it was herdr that the machine had lost. machineWaitCodes is read only when this is called: lifecycle.ts imports
// this module through topics.ts, so its constants are not there yet while this one loads.
function waitsOnMachine(code: string | undefined) {
  return code === 'fixed_config_offline' || machineWaitCodes.includes(code!);
}

// What the direct chat hears of a message of the owner that will not be answered: the resident did not start on it, or why it did not get it.
function notGiven(reason: keyof typeof failureWords) {
  const outcome =
    reason === 'not_delivered'
      ? '管家没有开始处理这条消息，可能没有收到。'
      : `这条消息可能没有交给管家：${failureWords[reason]}。`;
  return `${outcome}它一直没有回复的话，请再发一次。`;
}

// The input id of the handoff of a renew that is due, or that is asked for, at time at: one renew for each renewAt, so that a renew that runs
// late takes another id than the next day's, in any time zone. The session takes a handoff id once (see Sessions.renew). The topic tells a
// handoff among the inputs of the session by its prefix (see waitingHandoff), which is the resident's own: other inputs of the session
// that start with handoff: are no renew, as the hand-offs of the session layer to a consumer session.
const renewPrefix = 'renew:';
function handoffId(at: number) {
  return renewPrefix + new Date(at).toISOString();
}

// Resident without the time of its latest failed start: something new for it earns a start that failed another try at once (see mayStart).
// The owner was told of the failure already, and is not told again while the starts keep failing (see tellDown).
function tryAgain(resident: Resident): Resident {
  const { startFailedAt, ...rest } = resident;
  return rest;
}

// The resident agent of a direct chat whose binding sets one (see Binding.resident): one topic per chat without a thread, whose replies,
// cards, COT and reactions go into the main flow of the chat, and one long session, which is renewed every day at 04:00 with the handoff
// that its agent writes (see Sessions.renew). The owner's messages and what Bridge tells the resident are typed into the turn under way.
// A change of its agent configuration or its project renews the same session onto an agent of the new ones (see
// reconfigure); the topic ends only when the chat no longer has a resident, and the next content after that opens a new one.
export class ResidentSessions {
  #store: Store;
  #topics: Topics;
  // In memory: the residents whose start runs now, by topic id, and those among them whose project or configuration changed meanwhile,
  // whose start opened a session of the ones before (see start).
  #starting = new Set<string>();
  #changedWhileStarting = new Set<string>();
  // In memory: the message of the owner that went to the session of a resident while no turn was under way, by topic id, until a turn takes
  // it or it fails (see sent). After a restart a turn of Bridge that it is typed into answers in plain messages.
  #waitingMessage = new Map<string, string>();

  constructor({ store, topics }: { store: Store; topics: Topics }) {
    this.#store = store;
    this.#topics = topics;
  }

  get #deps() {
    return this.#topics.deps;
  }

  #record(t: Topic) {
    return this.#store.residents.get(t.id)!;
  }

  #update(t: Topic, { resident, ...fields }: Partial<Topic> & { resident: Resident }) {
    this.#store.residents.replace(t.id, resident);
    this.#topics.update(t, fields);
  }
  // Whether topic t is that of a resident agent, open or ended.
  holds(t: Topic) {
    return this.#store.residents.has(t.id);
  }

  // Whether message msg of binding b, which belongs to topic t when it belongs to one, goes to the resident of b: in a direct chat with a
  // resident, a message of its topic, a message outside any thread other than /adopt, or a reply to a message of the resident.
  goesToResident(b: Binding, msg: Inbound, t: Topic | undefined) {
    if (!b.resident || b.chatType !== 'p2p') return false;
    if (t) return this.#store.residents.has(t.id);
    if (!msg.rootId) return msg.content.trim() !== slash.adopt;
    const replied = [msg.replyToMessageId, msg.rootId].filter((id): id is string => Boolean(id));
    return this.topicsOf(b).some((x) =>
      [...this.#store.residents.get(x.id)!.posted, ...x.messageIds].some((id) => replied.includes(id)),
    );
  }

  // The resident topics of binding b, the oldest first: the current one last, and those that ended before it, as when the chat turned its
  // resident off.
  topicsOf(b: Binding) {
    return visibleTopics(this.#store.data).filter((t) => t.bindingId === b.id && this.#store.residents.has(t.id));
  }

  // The current resident topic of binding b: the latest that did not end.
  current(b: Binding) {
    return this.topicsOf(b)
      .filter((t) => t.state !== 'closed')
      .at(-1);
  }

  // The current resident topic of binding b, or a new one, which starts once something comes for it.
  #topicOf(b: Binding) {
    const current = this.current(b);
    if (current) return current;
    const a = this.#deps.app(b.appId);
    return this.#topics.newTopic(a, b, 'bridge:' + uuid(), {
      title: residentKind,
      initialize: (id) => this.#store.residents.create(id),
      fields: { projectId: b.resident!.projectId, agentConfigId: b.resident!.agentConfigId },
    });
  }

  // A message of the owner for the resident of binding b. /stop stops it. Any other message goes to its session, typed into the turn under
  // way, marked with a reaction until its turn ends; while the session is not open it waits for it. Never rejects.
  handle(a: App, b: Binding, msg: Inbound) {
    if (msg.content.trim() === slash.stop) return this.#stop(a, b, msg);
    if (!msg.messageId) return;
    const t = this.#topicOf(b);
    if (t.messageIds.includes(msg.messageId)) return;
    this.#topics.update(t, { messageIds: [...t.messageIds, msg.messageId].slice(-50) });
    const message: Message = {
      messageId: msg.messageId,
      content: msg.content,
      ...(msg.resources && { resources: msg.resources }),
      ...(msg.sender && { sender: msg.sender }),
    };
    const reacted = this.#topics.reactions.add(a, t, msg.messageId);
    return this.#topics
      .queue(t, async () => {
        await reacted;
        if (t.state === 'open') return await this.#topics.sendMessage(a, b, t, message);
        this.#update(t, { pending: [...(t.pending ?? []), message], resident: tryAgain(this.#record(t)) });
        this.#ensureStarted(b, t);
      })
      .catch((e) => this.#store.log(residentKind, `${b.name}：${brief(e)}`, 'error'));
  }

  // A notice of an automation of the owner for the resident of binding b (see ApiResident), under key, which dedupes it: it reaches the
  // resident at once, as what Bridge tells it does. Resolves to whether it was taken now: a key taken before, and a binding without a
  // resident, take nothing.
  async notice(b: Binding, { key, text }: { key: string; text: string }) {
    const taken = await this.tell(b, { id: `notice:${key}`, text: automationNotice(text) });
    if (taken) this.#store.log(residentKind, `${b.name}：收到自动化程序转来的通知，交给常驻 Agent`);
    return taken;
  }

  // Gives input to the resident of binding b at once; while its session is not open, the input waits for it, and the
  // resident starts. Resolves to whether the input is new (see Sessions.send). A binding that is disabled or sets no resident takes nothing,
  // and starts nothing: a resident that it would start would only be ended again (see tick).
  async tell(b: Binding, input: { id: string; text: string }) {
    if (!hasResident(b)) return false;
    const t = this.#topicOf(b);
    return this.#topics.queue(t, async () => {
      if (t.state === 'open') return this.#deps.sessions.send(t.session!, input);
      if ((t.carry ?? []).some((x) => x.id === input.id)) return false;
      this.#update(t, { carry: [...(t.carry ?? []), input], resident: tryAgain(this.#record(t)) });
      this.#ensureStarted(b, t);
      return true;
    });
  }

  // The open topic of the resident of binding b, for something that can wait until there is one. Without one the resident starts, unless its
  // configuration cannot run now, as while its machine is away: nobody asked for anything, so the chat hears nothing of that.
  ready(b: Binding): Topic | undefined {
    if (!hasResident(b)) return;
    const current = this.current(b);
    if (current?.state === 'open') return current;
    try {
      fixedConfig(this.#store.data, this.#deps.online, b.resident!.agentConfigId, false);
    } catch {
      return;
    }
    this.#ensureStarted(b, this.#topicOf(b));
  }

  // At the start of the topics: starts again the residents that were starting, and brings the open ones in line with their sessions (see
  // settleOpen).
  async start() {
    const work: Promise<unknown>[] = [];
    for (const t of visibleTopics(this.#store.data)) {
      if (!this.#store.residents.has(t.id)) continue;
      const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
      if (!b) continue;
      if (t.state === 'starting') this.#ensureStarted(b, t);
      else if (t.state === 'open' && t.session) work.push(this.#settleOpen(t));
    }
    await Promise.all(work);
  }

  // Open resident topic t at the start of the topics: it records a renew that its session took before Bridge stopped first (see
  // recordWaitingHandoff), so that it reads the events of its session knowing of the renew, and is then brought in line with its session
  // (see Lifecycle.settleOpen), which is when it starts reading them.
  async #settleOpen(t: Topic) {
    await this.#topics.queue(t, () => this.#recordWaitingHandoff(t));
    await this.#topics.lifecycle.settleOpen(t);
  }

  // In the queue of open resident topic t: a handoff that waits in its session while the topic records none belongs to a renew that the
  // session took before Bridge stopped, before the topic recorded it, the daily one or one for a change of the configuration. The topic
  // records it as the renew that it waits on (see recordHandoff): the turn that takes it is the handoff turn, whose replies the chat does not
  // see, the deadline counts from now, since the topic does not know when it was asked for, and the ticks ask for no other renew, which the
  // session would refuse while this one waits.
  async #recordWaitingHandoff(t: Topic) {
    if (this.#record(t).handoffInput) return;
    try {
      const waiting = await this.#waitingHandoff(t);
      if (waiting) this.#recordHandoff(t, waiting);
    } catch (e) {
      this.#store.log(residentKind, `${agentNameOf(t)}：没能接上会话，${brief(e)}`, 'error');
    }
  }

  // Every 10 seconds: ends the residents that their chats no longer have, renews those whose time came (see renewIfDue), and starts again a
  // resident whose start failed once restartAfterMs passed and something waits for it.
  async tick() {
    for (const b of this.#store.data.bindings) {
      const t = this.current(b);
      if (!t) continue;
      if (!hasResident(b)) {
        await this.#retire(t, '这个聊天已经没有常驻 Agent');
        continue;
      }
      if (t.state === 'open') await this.#renewIfDue(b, t);
      else if (this.#waits(t) && this.#mayStart(t)) this.#ensureStarted(b, t);
    }
  }

  // The binding of a direct chat was saved (see server.ts): a resident that the chat no longer has, as when the binding is disabled, ends,
  // and what waits for it goes; one whose project or agent configuration the binding changed goes on with the new ones (see reconfigure).
  async bindingChanged(b: Binding) {
    const t = this.current(b);
    if (!t) return;
    if (!hasResident(b)) return this.#retire(t, '这个聊天已经没有常驻 Agent');
    const { projectId, agentConfigId } = b.resident!;
    if (t.projectId !== projectId || t.agentConfigId !== agentConfigId) await this.#reconfigure(b, t);
  }

  // Agent configuration id was saved (see server.ts): the residents that run as it go on as it is now (see reconfigure).
  async agentConfigSaved(id: string) {
    await this.#reconfigureWhere((t) => t.agentConfigId === id);
  }

  // Project id was saved (see server.ts): the residents that work in it go on as it is now (see reconfigure).
  async projectSaved(id: string) {
    await this.#reconfigureWhere((t) => t.projectId === id);
  }

  // The residents whose topics uses picks go on as their bindings set them now (see reconfigure), one after the other.
  async #reconfigureWhere(uses: (t: Topic) => boolean) {
    for (const b of this.#store.data.bindings) {
      const t = this.current(b);
      if (t && hasResident(b) && uses(t)) await this.#reconfigure(b, t);
    }
  }

  // Resident topic t of binding b goes on as b sets it now, in t's queue, as the same topic with the same session and all that waits for it:
  // the project and the agent configuration that b names become t's, and the next start of an agent of t is one of them; a start that runs
  // now starts again with them (see start). An open session is set to start an agent of them next (see configure); when that is not the
  // agent that runs, the session is renewed with the handoff that the agent writes, so that the agent after the handoff is the new one, and
  // a renew that waits already replaces it with the new one.
  async #reconfigure(b: Binding, t: Topic) {
    await this.#topics.queue(t, async () => {
      if (t.state === 'closed') return;
      const { projectId, agentConfigId } = b.resident!;
      // A workspace and a branch are of a project: one in another project is prepared anew (see prepare).
      if (t.projectId !== projectId) {
        delete t.routed;
        delete t.branch;
      }
      this.#topics.update(t, { projectId, agentConfigId });
      if (this.#starting.has(t.id)) this.#changedWhileStarting.add(t.id);
      if (t.state !== 'open') return;
      const changed = await this.#configure(b, t);
      if (!changed || this.#record(t).handoffInput) return;
      await this.#askHandoff(t, handoffId(this.#topics.now()), '常驻 Agent 的配置变了，已请 Agent 写交接');
    });
  }

  // Ends resident topic t for good, in its queue: its session closes, and what waited for it goes. Its workspace goes with the sweep of the
  // topics that ended (see Lifecycle.sweep).
  async #retire(t: Topic, reason: string) {
    await this.#topics.queue(t, async () => {
      if (t.state === 'closed') return;
      const session = t.state === 'open' ? t.session : undefined;
      for (const msg of t.pending ?? []) await this.#topics.reactions.dropOf(t, msg.messageId);
      delete t.pending;
      delete t.carry;
      if (session) await this.#topics.lifecycle.end(t, undefined, reason);
      else this.#topics.update(t, { state: 'closed', endedAt: this.#topics.now() });
      if (session) await this.#deps.sessions.close(session);
      this.#store.log(residentKind, `${agentNameOf(t)}：${reason}，会话已结束`);
    });
  }

  // Whether something waits for resident topic t, which has no open session.
  #waits(t: Topic) {
    return Boolean(t.pending?.length || t.carry?.length);
  }

  // Whether resident topic t may start now: its latest start did not fail within restartAfterMs, since nothing new came for it (see
  // tryAgain).
  #mayStart(t: Topic) {
    const failedAt = this.#record(t).startFailedAt;
    return failedAt == null || this.#topics.now() - failedAt >= restartAfterMs;
  }

  #ensureStarted(b: Binding, t: Topic) {
    if (this.#starting.has(t.id) || !this.#mayStart(t)) return;
    this.#starting.add(t.id);
    void this.#topics.track(this.#start(b, t).finally(() => this.#starting.delete(t.id)));
  }

  // Whether the start of resident topic t runs now, which may be preparing its workspace (see Lifecycle.cleanUp).
  starting(t: Topic) {
    return this.#starting.has(t.id);
  }

  // Opens the session of resident topic t of binding b, outside its queue: in the project and as the agent configuration that the topic has,
  // in a workspace of its own (see prepare), without idle exit, and keeping what waits for it when a later start of its agent fails, which
  // is tried again after restartAfterMs (see SessionSpec.startRetryAfter); its first session has the topic's id, and one that a start opened
  // before Bridge stopped is taken (see Lifecycle.openSession). Once it is open, the topic reads it, its agent gets the opening of the day
  // (see opening), and what waited goes to it. A start that fails is told once for a run of failures (see tellDown), and tried again after
  // restartAfterMs. What the start opened is closed when the topic no longer wants it once it opened (see wants), and a start whose project
  // or configuration changed meanwhile closes it and starts again with the new ones; nothing was given to it yet.
  async #start(b: Binding, t: Topic) {
    this.#changedWhileStarting.delete(t.id);
    let session: string;
    try {
      const agent = await this.#prepare(b, t);
      const spec = { title: t.title, labels: topicLabels(t.id), agent, startRetryAfter: restartAfterMs };
      session = await this.#topics.lifecycle.openSession(t, spec);
    } catch (e) {
      const config = this.#store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
      // Only a machine that is enabled comes back by itself: a start on one that the owner disabled or removed fails, and is told.
      const machine = config && this.#store.data.machines.find((m) => m.id === config.machineId);
      if (config && machine?.enabled && waitsOnMachine(e.code)) {
        await this.#topics.queue(t, async () => {
          if (!this.#wants(t)) return;
          const kind = e.code === 'kind_unavailable' ? config.kind : undefined;
          // A wait is logged as it begins, not at every tick that tries again.
          if (this.#topics.lifecycle.waitOnMachines(t, brief(e), [config.machineId], kind))
            this.#store.log(residentKind, `${b.name}：常驻 Agent 在等机器，${brief(e)}`);
        });
        return;
      }
      this.#store.log(residentKind, `${b.name}：常驻 Agent 没能启动，${brief(e)}`, 'error');
      await this.#topics.queue(t, async () => {
        if (!this.#wants(t)) return;
        delete t.startWait;
        this.#update(t, {
          state: 'failed',
          error: brief(e),
          resident: { ...this.#record(t), startFailedAt: this.#topics.now() },
        });
        await this.#tellDown(b, t, residentDownReason(e));
      });
      return;
    }
    const outcome = await this.#topics.queue(t, async () => {
      if (!this.#wants(t)) return 'unwanted';
      if (this.#changedWhileStarting.has(t.id)) return 'changed';
      await this.#opened(b, t, session);
      return 'opened';
    });
    if (outcome === 'opened') return;
    await this.#closeOpened(t, session);
    if (outcome === 'changed') await this.#start(b, t);
  }

  // In the queue of resident topic t of binding b, whose start opened session: the topic is open and reads the session, its agent gets the
  // opening of its first context, and what waited goes to it.
  async #opened(b: Binding, t: Topic, session: string) {
    const resident: Resident = { ...this.#record(t), renewAt: rotationAt(this.#topics.now()) };
    delete resident.startFailedAt;
    delete t.startWait;
    this.#update(t, { state: 'open', session, error: '', resident });
    await this.#topics.readSession(t, session);
    this.#store.log(residentKind, `${b.name}：常驻 Agent 的会话已启动`);
    await this.#opening(t, 'open');
    for (const input of t.carry ?? []) await this.#deps.sessions.send(session, input);
    delete t.carry;
    this.#store.save();
    await this.#topics.lifecycle.flush(t);
  }

  // Whether resident topic t still wants the session that its start opens: it did not end, and its chat still has it, enabled.
  #wants(t: Topic) {
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    return !t.going && t.state !== 'closed' && hasResident(b);
  }

  // Closes session, which the start of resident topic t opened and which the topic does not take: nothing else would close it.
  async #closeOpened(t: Topic, session: string) {
    try {
      await this.#deps.sessions.close(session);
    } catch (e) {
      this.#store.log(residentKind, `${agentNameOf(t)}：未能关闭启动时打开的会话，${brief(e)}`, 'error');
    }
  }

  // Prepares the start of an agent of resident topic t of binding b: as the agent configuration of t, under the rules of a configuration
  // that a binding fixes (see fixedConfig), in t's own workspace of its project, on a branch of its own when the project's worktrees have
  // one, which is chosen and reserved once (see Workspaces.reserve). Records where the agent works. Rejects when the configuration cannot be
  // used or the workspace cannot be prepared.
  async #prepare(b: Binding, t: Topic) {
    const config = fixedConfig(this.#store.data, this.#deps.online, t.agentConfigId!, false, '常驻 Agent 的配置');
    if (!t.routed) {
      const project = this.#store.data.projects.find((p) => p.id === t.projectId);
      const where = { workspace: t.id, machineId: config.machineId, ...(project && { project: project.id }) };
      const branch = hasBranch(project) ? this.#deps.workspaces.reserve(where, randomBranch('resident')) : undefined;
      this.#topics.update(t, { routed: true, machineId: config.machineId, ...(branch && { branch }) });
    }
    const placement = { project: t.projectId, branch: t.branch, workspace: t.id, title: t.title, group: groupLabel(b) };
    const spec = await this.#deps.agentSpecs.agentSpec(config, placement);
    this.#topics.update(t, { cwd: spec.start.cwd, machineId: spec.machine });
    return spec;
  }

  // In the queue of open resident topic t of binding b: prepares the start of an agent as t's project and configuration are now (see
  // prepare), and makes it the agent that the next start of t's session starts (see Sessions.configure), which a renew brings about.
  // Resolves to whether it differs from the agent that runs. One that cannot be prepared is logged, and the session goes on as it is.
  async #configure(b: Binding, t: Topic) {
    try {
      const agent = await this.#prepare(b, t);
      const { spec } = await this.#deps.sessions.get(t.session!);
      await this.#deps.sessions.configure(t.session!, { agent });
      return !isDeepStrictEqual(agent, spec.agent);
    } catch (e) {
      this.#store.log(residentKind, `${agentNameOf(t)}：没能按现在的配置准备 Agent，${brief(e)}`, 'error');
      return false;
    }
  }

  // Tells the direct chat of resident topic t once for a run of failures that the resident cannot take what waits for it now, with reason.
  // A notice that Feishu surely refused is told again with the next failure.
  async #tellDown(b: Binding, t: Topic, reason: string) {
    if (this.#record(t).ownerTold) return;
    this.#update(t, { resident: { ...this.#record(t), ownerTold: true } });
    try {
      const id = await this.#deps.send(this.#deps.app(b.appId), b.chatId, { card: notice(residentDown(reason)) });
      this.#store.residents.keepPosted(t.id, id);
    } catch (e) {
      this.#store.log('话题通知', `${b.name}：${brief(e)}`, 'error');
      if (!mayHaveSent(e)) {
        const resident = { ...this.#record(t) };
        delete resident.ownerTold;
        this.#update(t, { resident });
      }
    }
  }

  // In the queue of open resident topic t: what its agent reads at the beginning of a context, after the handoff of the context before it,
  // which the session layer carries (see sessionPreamble). It waits like anything Bridge tells the resident, under an id of that context, so
  // that the opening of a context is given once: open for the first, and the cursor of the renewed event for each one after it.
  async #opening(t: Topic, context: string) {
    const text = sessionPreamble({ waiting: await this.#deps.waiting(), now: this.#topics.now() });
    await this.#deps.sessions.send(t.session!, { id: `opening:${t.session}:${context}`, text });
  }

  // Every tick, for open resident topic t of binding b: at renewAt its session is renewed once with the handoff that its agent writes (see
  // askHandoff), whose replies the chat does not see (see inHandoff), and a handoff that is not written by its deadline is given up (see
  // giveUpHandoff). What the topic records is read in its queue, where the renewed event of a renew that just finished changes it.
  async #renewIfDue(b: Binding, t: Topic) {
    if (!this.#renewDue(t) && !this.#handoffOverdue(t)) return;
    await this.#topics.queue(t, async () => {
      if (t.state !== 'open') return;
      if (this.#handoffOverdue(t)) return this.#giveUpHandoff(t);
      if (this.#renewDue(t)) await this.#renewDaily(b, t);
    });
  }

  // In the queue of open resident topic t of binding b, whose daily renew is due: asks for the renew due at its renewAt (see askHandoff),
  // once it set the agent of the new context as the project and the configuration are now, which an edit may have changed (see configure).
  // A renew that the session took before Bridge stopped, before the topic recorded it, was recorded when the topics started again (see
  // recordWaitingHandoff), so that no daily renew is due while it waits.
  async #renewDaily(b: Binding, t: Topic) {
    await this.#configure(b, t);
    await this.#askHandoff(t, handoffId(this.#record(t).renewAt!), '今天的会话到点了，已请 Agent 写交接');
  }

  // Whether the daily renew of resident topic t is due and not asked for yet.
  #renewDue(t: Topic) {
    const { renewAt, handoffInput } = this.#record(t);
    return !handoffInput && renewAt != null && this.#topics.now() >= renewAt;
  }

  // Whether the handoff of the renew that resident topic t waits on is past its deadline (see handoffDeadline) and not given up yet.
  #handoffOverdue(t: Topic) {
    const { renewAt, handoffInput, handoffRequestedAt, handoffLate } = this.#record(t);
    if (!handoffInput || handoffLate || renewAt == null) return false;
    return this.#topics.now() >= handoffDeadline({ renewAt, requestedAt: handoffRequestedAt });
  }

  // In the queue of open resident topic t: renews its session with the handoff that its agent writes, under input id (see Sessions.renew),
  // and logs done. The topic records the handoff only once the session took it, so that it never waits on a renew that the session does not
  // have; a handoff id that the session had before belongs to a renew that it took already, whose renewed event settles the topic (see
  // renewed). A renew that the session refuses is logged, and the next tick asks again.
  async #askHandoff(t: Topic, id: string, done: string) {
    try {
      const renewing = await this.#deps.sessions.renew(t.session!, { handoff: { id, text: handoffPrompt } });
      if (!renewing) return;
      this.#recordHandoff(t, id);
      this.#store.log(residentKind, `${agentNameOf(t)}：${done}`);
    } catch (e) {
      this.#store.log(residentKind, `${agentNameOf(t)}：没能换新的上下文，${brief(e)}`, 'error');
    }
  }

  // Resident topic t waits on the renew of its session whose handoff is input id, which the session took: the deadline of the handoff counts
  // from now (see handoffDeadline), and the turn that takes it is the handoff turn (see turnStarted).
  #recordHandoff(t: Topic, id: string) {
    this.#update(t, { resident: { ...this.#record(t), handoffInput: id, handoffRequestedAt: this.#topics.now() } });
  }

  // The handoff that waits in the session of open resident topic t, for its agent or in the turn under way, if one does: the session waits on
  // one renew at a time, so there is one at most.
  async #waitingHandoff(t: Topic) {
    const { queued, current } = await this.#deps.sessions.get(t.session!);
    return [...current, ...queued].find((id) => id.startsWith(renewPrefix));
  }

  // In the queue of open resident topic t, whose handoff was not written by its deadline: renews the session again without it, which
  // replaces the agent at once (see Sessions.renew). Only while the handoff waits for the agent or is in its turn: once that turn is over the
  // renew finishes by itself, and another renew now would replace the agent after it as well.
  async #giveUpHandoff(t: Topic) {
    try {
      if ((await this.#waitingHandoff(t)) !== this.#record(t).handoffInput) return;
      await this.#deps.sessions.renew(t.session!);
      this.#update(t, { resident: { ...this.#record(t), handoffLate: true } });
      this.#store.log(residentKind, `${agentNameOf(t)}：交接没有按时写完，已换新的上下文`);
    } catch (e) {
      this.#store.log(residentKind, `${agentNameOf(t)}：没能换新的上下文，${brief(e)}`, 'error');
    }
  }

  // Whether the turn under way of resident topic t is the handoff of its renew, whose replies are for the context after it, not the chat.
  inHandoff(t: Topic) {
    return Boolean(this.#store.residents.get(t.id)?.handingOff);
  }

  // A turn of the resident of topic t started with inputs: its replies quote the first message of the owner among them that is no command,
  // under which its COT opens. A command that starts no turn waits for the quiet window of the machine, and a turn that starts before it
  // ends takes it along with the message after it (see AgentRuntime.deliver); the turn answers the message. A turn that Bridge started
  // without one, such as with the opening or a notice, answers the message of the owner that waits to be typed into it (see sent), and else
  // answers in plain messages without a COT. The handoff turn is marked, and answers nobody. An agent
  // that works started, so a run of failures that the chat heard of is over, and the next one is told again (see tellDown).
  async turnStarted(t: Topic, inputs: string[]) {
    const resident: Resident = { ...this.#record(t) };
    delete resident.ownerTold;
    const handoff = resident.handoffInput;
    if (handoff && inputs.includes(handoff)) {
      this.#update(t, { resident: { ...resident, replyTo: undefined, handingOff: true } });
      return;
    }
    const messages = inputs.filter((id) => !t.residentCommands?.includes(id));
    const origin = messages.map(messageOfInput).find((id) => id !== undefined) ?? this.#waitingMessage.get(t.id);
    this.#waitingMessage.delete(t.id);
    this.#update(t, { resident: { ...resident, replyTo: origin } });
    if (origin) await this.#topics.cot.open(t, origin);
  }

  // A message of the owner, messageId, went to the session of resident topic t. The session types it into the turn under way, while its
  // agent works; a turn that answers no message of the owner then answers this one: its replies quote it and its COT opens under it, as for
  // a message that starts a turn. Without a turn under way the message waits for the next turn, which is its own or one that Bridge started
  // and that it is typed into (see turnStarted). During the handoff it waits for the context after it, whose first turn takes it.
  async sent(t: Topic, messageId: string) {
    if (this.#record(t).handingOff) return;
    const { status } = await this.#deps.sessions.get(t.session!);
    if (status !== 'working') {
      if (!this.#waitingMessage.has(t.id)) this.#waitingMessage.set(t.id, messageId);
      return;
    }
    if (this.#record(t).replyTo) return;
    this.#update(t, { resident: { ...this.#record(t), replyTo: messageId } });
    await this.#topics.cot.open(t, messageId);
  }

  // The session of the resident of topic t finished a renew (see Sessions.renew), which its renewed event at cursor says, whoever asked for
  // it and whether the agent wrote its handoff or not: the agent after it starts on a new context, which reads the opening of its day after
  // what the session carries over, and the next renew is due at the next 04:00. This event is how the topic learns that a renew finished.
  async renewed(t: Topic, cursor: string) {
    const resident: Resident = { ...this.#record(t), renewAt: rotationAt(this.#topics.now()) };
    delete resident.handoffInput;
    delete resident.handoffRequestedAt;
    delete resident.handoffLate;
    delete resident.handingOff;
    this.#update(t, { resident });
    this.#store.log(residentKind, `${agentNameOf(t)}：已换新的上下文`);
    await this.#opening(t, cursor);
  }

  // A turn of the resident of topic t ended with inputs.
  async turnEnded(t: Topic, inputs: string[], unconfirmed = false) {
    const command = t.residentCommands?.includes(inputs[0]);
    this.#forgetWaiting(t, inputs);
    const message = inputs.map(messageOfInput).find((id) => id !== undefined);
    if (unconfirmed && message)
      await this.#quoteNotice(
        t,
        message,
        command
          ? '命令已交给 Agent。norn 无法跟踪这类命令的处理结果，回复会显示在话题里。'
          : 'Agent 已结束本轮处理，无法确认是否完成。',
      );
  }

  // Inputs of the resident of topic t that will not be answered: a message of the owner among them gets a notice that says why, which quotes
  // it. A handoff among them is the session's to deal with: its renew finishes all the same (see renewed).
  async failed(t: Topic, inputs: string[], reason: keyof typeof failureWords) {
    this.#forgetWaiting(t, inputs);
    const message = inputs.map(messageOfInput).find((id) => id !== undefined);
    if (message) await this.#quoteNotice(t, message, notGiven(reason));
  }

  // Forgets the message of the owner that waited for a turn of resident topic t once inputs, which a turn took or which failed, hold it.
  #forgetWaiting(t: Topic, inputs: string[]) {
    if (t.residentCommands?.some((id) => inputs.includes(id))) {
      const remaining = t.residentCommands.filter((id) => !inputs.includes(id));
      this.#topics.update(t, { residentCommands: remaining.length ? remaining : undefined });
    }
    const waiting = this.#waitingMessage.get(t.id);
    if (waiting && inputs.includes(messageInput(waiting))) this.#waitingMessage.delete(t.id);
  }

  // Tells the direct chat of resident topic t why the message of the owner messageId will not be answered, quoting it.
  async #quoteNotice(t: Topic, messageId: string, text: string) {
    const a = this.#deps.app(t.appId);
    try {
      const id = await this.#deps.quote(a, t.chatId, messageId, { card: notice(text) });
      this.#store.residents.keepPosted(t.id, id);
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
    }
  }

  // The resident of topic t waits in its terminal, or its agent could not start again, which the session tries again after restartAfterMs
  // with what waits kept (see SessionSpec.startRetryAfter): the chat hears it once, a start that failed in the words of a first start that
  // failed. What it waits on of its machine the owner hears of by the machine (see OutageNotices), not from the resident.
  async stuck(t: Topic, reason: 'terminal' | 'start_failed') {
    if (reason === 'terminal') {
      await this.#topics.notify(t, `Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`);
      return this.#topics.cot.waiting(t, true);
    }
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    if (b) await this.#tellDown(b, t, residentStartFailed);
  }

  // The session of the resident of topic t closed: the topic ends, and the next content opens a new one.
  async closed(t: Topic) {
    if (t.state !== 'open') return;
    await this.#topics.lifecycle.end(t, undefined, '常驻 Agent 的会话已结束');
  }

  // /stop in the direct chat of binding b: stops the resident when its COT is open, or when no work topic of the chat has one; otherwise it
  // is /stop of the chat (see Lifecycle.stopChat).
  #stop(a: App, b: Binding, msg: Inbound) {
    const t = this.current(b);
    const lifecycle = this.#topics.lifecycle;
    if (t?.state === 'open' && (t.cot || !lifecycle.workCots(b).length)) return lifecycle.stop(t);
    return lifecycle.stopChat(a, b, msg);
  }
}
