import { uuid } from '../store/core.ts';
import { notice } from '../feishu/message-cards.ts';
import { mayHaveSent } from '../feishu/platform.ts';
import { failureWords } from '../sessions/handoff.ts';
import { slash } from './commands.ts';
import { groupLabel } from './agent-start.ts';
import { agentNameOf } from './agent-name.ts';
import { hasBranch, freeBranch } from './workspaces.ts';
import { randomBranch } from './worktree-branch.mjs';
import { messageInput, messageOfInput, topicLabels } from './topics.ts';
import {
  rotationAt,
  handoffWindowMs,
  handoffPrompt,
  sessionPreamble,
  restartAfterMs,
  residentDown,
  residentOffline,
  hasResident,
  automationNotice,
  residentKind,
} from './resident.ts';
import { fixedConfigCodes, residentConfig } from './agent-configs.ts';
import { brief } from './notices.ts';
import type { Store } from '../store/core.ts';
import type { App, Binding, Resident, Topic } from '../store/state.ts';
import type { Inbound, Message } from './inbound.ts';
import type { Topics } from './topics.ts';

// Why the resident cannot start, in the words of the direct chat: its machine is offline, its configuration says why, or the console does.
function residentDownReason(e: Error & { code?: string }) {
  if (e.code === 'client_offline' || e.code === 'machine_offline' || e.code === 'fixed_config_offline')
    return residentOffline;
  if (fixedConfigCodes.includes(e.code!)) return e.message;
  return '启动失败，请在 Bridge 管理台查看原因';
}

// What the direct chat hears of a message of the owner that will not be answered: the resident did not start on it, or why it did not get it.
function notGiven(reason: keyof typeof failureWords) {
  const outcome =
    reason === 'not_delivered'
      ? '管家没有开始处理这条消息，可能没有收到。'
      : `这条消息可能没有交给管家：${failureWords[reason]}。`;
  return `${outcome}它一直没有回复的话，请再发一次。`;
}

// The resident agent of a direct chat whose binding sets one (see Binding.resident): one topic per chat without a thread, whose replies,
// cards, COT and reactions go into the main flow of the chat, and one long session, which is renewed every day at 04:00 with the handoff
// that its agent writes (see Sessions.renew). The owner's messages are typed into the turn under way; what Bridge tells the resident waits
// until it is free. A change of its agent configuration or its project ends the topic, and the next content opens a new one.
// Resident without the time of its latest failed start: something new for it earns a start that failed another try at once (see mayStart).
// The owner was told of the failure already, and is not told again while the starts keep failing (see tellDown).
function tryAgain(resident: Resident): Resident {
  const { startFailedAt, ...rest } = resident;
  return rest;
}

export class ResidentSessions {
  #store: Store;
  #topics: Topics;
  // In memory: the residents whose start runs now, by topic id.
  #starting = new Set<string>();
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

  // Whether message msg of binding b, which belongs to topic t when it belongs to one, goes to the resident of b: in a direct chat with a
  // resident, a message of its topic, a message outside any thread other than /adopt, or a reply to a message of the resident.
  goesToResident(b: Binding, msg: Inbound, t: Topic | undefined) {
    if (!b.resident || b.chatType !== 'p2p') return false;
    if (t) return Boolean(t.resident);
    if (!msg.rootId) return msg.content.trim() !== slash.adopt;
    const replied = [msg.replyToMessageId, msg.rootId].filter((id): id is string => Boolean(id));
    return this.#residentsOf(b.id).some((x) =>
      [...x.resident!.posted, ...x.messageIds].some((id) => replied.includes(id)),
    );
  }

  // The resident topics of binding bindingId, the oldest first: the current one last, and those that a change of the resident ended before
  // it.
  #residentsOf(bindingId: string) {
    return this.#store.data.topics.filter((t) => t.bindingId === bindingId && t.resident && !t.going);
  }

  // The current resident topic of binding b: the latest that did not end.
  current(b: Binding) {
    return this.#residentsOf(b.id)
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
      fields: { resident: { posted: [] }, projectId: b.resident!.projectId, agentConfigId: b.resident!.agentConfigId },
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
        this.#topics.update(t, { pending: [...(t.pending ?? []), message], resident: tryAgain(t.resident!) });
        this.#ensureStarted(b, t);
      })
      .catch((e) => this.#store.log(residentKind, `${b.name}：${brief(e)}`, 'error'));
  }

  // A notice of an automation of the owner for the resident of binding b (see ApiResident), under key, which dedupes it: it waits until the
  // resident is free, as what Bridge tells it does. Resolves to whether it was taken now: a key taken before, and a binding without a
  // resident, take nothing.
  async notice(b: Binding, { key, text }: { key: string; text: string }) {
    if (!hasResident(b)) return false;
    const taken = await this.tell(b, { id: `notice:${key}`, text: automationNotice(text) });
    if (taken) this.#store.log(residentKind, `${b.name}：收到自动化程序转来的通知，等常驻 Agent 空闲时交给它`);
    return taken;
  }

  // Gives input to the resident of binding b, waiting until it is free; while its session is not open, the input waits for it, and the
  // resident starts. Resolves to whether the input is new (see Sessions.send).
  tell(b: Binding, input: { id: string; text: string }) {
    const t = this.#topicOf(b);
    return this.#topics.queue(t, async () => {
      if (t.state === 'open') return this.#deps.sessions.send(t.session!, input);
      if ((t.carry ?? []).some((x) => x.id === input.id)) return false;
      this.#topics.update(t, { carry: [...(t.carry ?? []), input], resident: tryAgain(t.resident!) });
      this.#ensureStarted(b, t);
      return true;
    });
  }

  // At the start of the topics: starts again the residents that were starting, and brings the open ones in line with their sessions (see
  // Lifecycle.settle).
  async start() {
    const work: Promise<unknown>[] = [];
    for (const t of this.#store.data.topics) {
      if (!t.resident || t.going) continue;
      const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
      if (!b) continue;
      if (t.state === 'starting') this.#ensureStarted(b, t);
      else if (t.state === 'open' && t.session) work.push(this.#topics.lifecycle.settleOpen(t));
    }
    await Promise.all(work);
  }

  // Every 10 seconds: renews the residents whose time came (see renew), and starts again a resident whose start failed once restartAfterMs
  // passed and something waits for it.
  async tick() {
    for (const b of this.#store.data.bindings) {
      const t = this.current(b);
      if (!t) continue;
      if (!hasResident(b)) {
        await this.#retire(t, '这个聊天已经没有常驻 Agent');
        continue;
      }
      if (t.state === 'open') await this.#renewIfDue(t);
      else if (this.#waits(t) && this.#mayStart(t)) this.#ensureStarted(b, t);
    }
  }

  // The binding of a direct chat changed (see server.ts): a resident whose configuration or project changed, or that the chat no longer
  // has, ends, and the next content opens a new one.
  async bindingChanged(b: Binding) {
    const t = this.current(b);
    if (!t) return;
    if (!hasResident(b)) return this.#retire(t, '这个聊天已经没有常驻 Agent');
    const { projectId, agentConfigId } = b.resident!;
    if (t.projectId !== projectId || t.agentConfigId !== agentConfigId) await this.#retire(t, '常驻 Agent 的配置变了');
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
    const failedAt = t.resident!.startFailedAt;
    return failedAt == null || this.#topics.now() - failedAt >= restartAfterMs;
  }

  #ensureStarted(b: Binding, t: Topic) {
    if (this.#starting.has(t.id) || !this.#mayStart(t)) return;
    this.#starting.add(t.id);
    void this.#topics.track(this.#start(b, t).finally(() => this.#starting.delete(t.id)));
  }

  // Opens the session of resident topic t of binding b, outside its queue: in the project and as the agent configuration that its binding
  // sets, under the rules of a configuration that a binding fixes, in a workspace of its own (see AgentSpecs.agentSpec), without idle exit.
  // Once it is open, the topic reads it, its agent gets the opening of the day (see opening), and what waited goes to it. A start that fails
  // is told once for a run of failures (see tellDown), and tried again after restartAfterMs.
  async #start(b: Binding, t: Topic) {
    let session: string;
    try {
      const config = residentConfig(this.#store.data, this.#deps.online, t.agentConfigId!);
      if (!t.routed) {
        const project = this.#store.data.projects.find((p) => p.id === t.projectId);
        const branch = hasBranch(project) ? freeBranch(randomBranch('resident'), t, this.#store.data) : undefined;
        this.#topics.update(t, { routed: true, machineId: config.machineId, ...(branch && { branch }) });
      }
      const placement = {
        project: t.projectId,
        branch: t.branch,
        workspace: t.id,
        title: t.title,
        group: groupLabel(b),
      };
      const spec = await this.#deps.agentSpecs.agentSpec(config, placement);
      this.#topics.update(t, { cwd: spec.start.cwd, machineId: spec.machine });
      ({ session } = await this.#deps.sessions.open(
        { title: t.title, labels: topicLabels(t.id), agent: { machine: spec.machine, start: spec.start } },
        t.session ? {} : { id: t.id },
      ));
    } catch (e) {
      this.#store.log(residentKind, `${b.name}：常驻 Agent 没能启动，${brief(e)}`, 'error');
      await this.#topics.queue(t, async () => {
        this.#topics.update(t, {
          state: 'failed',
          error: brief(e),
          resident: { ...t.resident!, startFailedAt: this.#topics.now() },
        });
        await this.#tellDown(b, t, residentDownReason(e));
      });
      return;
    }
    await this.#topics.queue(t, async () => {
      const resident: Resident = { ...t.resident!, renewAt: rotationAt(this.#topics.now()) };
      delete resident.startFailedAt;
      delete resident.ownerTold;
      delete resident.handoffInput;
      this.#topics.update(t, { state: 'open', session, error: '', resident });
      await this.#topics.readSession(t, session);
      this.#store.log(residentKind, `${b.name}：常驻 Agent 的会话已启动`);
      await this.#opening(t);
      for (const input of t.carry ?? []) await this.#deps.sessions.send(session, input);
      delete t.carry;
      this.#store.save();
      await this.#topics.lifecycle.flush(t);
    });
  }

  // Tells the direct chat of resident topic t once for a run of failures that the resident cannot take what waits for it now, with reason.
  // A notice that Feishu surely refused is told again with the next failure.
  async #tellDown(b: Binding, t: Topic, reason: string) {
    if (t.resident!.ownerTold) return;
    this.#topics.update(t, { resident: { ...t.resident!, ownerTold: true } });
    try {
      const id = await this.#deps.send(this.#deps.app(b.appId), b.chatId, { card: notice(residentDown(reason)) });
      this.#topics.keepPosted(t, id);
    } catch (e) {
      this.#store.log('话题通知', `${b.name}：${brief(e)}`, 'error');
      if (!mayHaveSent(e)) {
        const resident = { ...t.resident! };
        delete resident.ownerTold;
        this.#topics.update(t, { resident });
      }
    }
  }

  // In the queue of open resident topic t: what its agent reads at the beginning of a context, after the handoff of the context before it,
  // which the session layer carries (see sessionPreamble). It waits like anything Bridge tells the resident.
  async #opening(t: Topic) {
    const text = sessionPreamble({ waiting: await this.#deps.waiting(), now: this.#topics.now() });
    await this.#deps.sessions.send(t.session!, { id: `opening:${t.session}:${t.resident!.renewAt}`, text });
  }

  // In the queue of open resident topic t, when its renew is due: at renewAt its session is renewed with the handoff that its agent writes
  // (see Sessions.renew), whose replies the chat does not see (see inHandoff); once the handoff turn has not ended within handoffWindowMs, the
  // session is renewed again without it, which replaces the agent at once. The agent gets the opening once it is replaced (see renewed).
  async #renewIfDue(t: Topic) {
    const resident = t.resident!;
    const now = this.#topics.now();
    if (resident.renewAt == null || now < resident.renewAt) return;
    await this.#topics.queue(t, async () => {
      if (t.state !== 'open') return;
      try {
        if (!t.resident!.handoffInput) {
          const handoffInput = `handoff:${new Date(now).toISOString().slice(0, 10)}`;
          this.#topics.update(t, { resident: { ...t.resident!, handoffInput } });
          await this.#deps.sessions.renew(t.session!, { handoff: { id: handoffInput, text: handoffPrompt } });
          this.#store.log(residentKind, `${agentNameOf(t)}：今天的会话到点了，已请 Agent 写交接`);
        } else if (now >= resident.renewAt! + handoffWindowMs && !t.resident!.handoffLate) {
          this.#topics.update(t, { resident: { ...t.resident!, handoffLate: true } });
          await this.#deps.sessions.renew(t.session!);
          this.#store.log(residentKind, `${agentNameOf(t)}：交接没有按时写完，已换新的上下文`);
        }
      } catch (e) {
        this.#store.log(residentKind, `${agentNameOf(t)}：没能换新的上下文，${brief(e)}`, 'error');
      }
    });
  }

  // In the queue of resident topic t: the renew under way replaced its agent, with or without the handoff: the next renew is due tomorrow,
  // and the agent reads the opening of its new context.
  async #renewed(t: Topic) {
    const resident: Resident = { ...t.resident!, renewAt: rotationAt(this.#topics.now()) };
    delete resident.handoffInput;
    delete resident.handoffLate;
    delete resident.handingOff;
    this.#topics.update(t, { resident });
    this.#store.log(residentKind, `${agentNameOf(t)}：已换新的上下文`);
    await this.#opening(t);
  }

  // Whether the turn under way of resident topic t is the handoff of its renew, whose replies are for the context after it, not the chat.
  inHandoff(t: Topic) {
    return Boolean(t.resident?.handingOff);
  }

  // A turn of the resident of topic t started with inputs: its replies quote the first message of the owner among them, under which its COT
  // opens. A turn that Bridge started without one, such as with the opening or a notice, answers the message of the owner that waits to be
  // typed into it (see sent), and else answers in plain messages without a COT. The handoff turn is marked, and answers nobody.
  async turnStarted(t: Topic, inputs: string[]) {
    const handoff = t.resident!.handoffInput;
    if (handoff && inputs.includes(handoff)) {
      this.#topics.update(t, { resident: { ...t.resident!, replyTo: undefined, handingOff: true } });
      return;
    }
    const origin = inputs.map(messageOfInput).find((id) => id !== undefined) ?? this.#waitingMessage.get(t.id);
    this.#waitingMessage.delete(t.id);
    this.#topics.update(t, { resident: { ...t.resident!, replyTo: origin } });
    if (origin) await this.#topics.cot.open(t, origin);
  }

  // A message of the owner, messageId, went to the session of resident topic t. The session types it into the turn under way, while its
  // agent works; a turn that answers no message of the owner then answers this one: its replies quote it and its COT opens under it, as for
  // a message that starts a turn. Without a turn under way the message waits for the next turn, which is its own or one that Bridge started
  // and that it is typed into (see turnStarted). During the handoff it waits for the context after it, whose first turn takes it.
  async sent(t: Topic, messageId: string) {
    if (t.resident!.handingOff) return;
    const { status } = await this.#deps.sessions.get(t.session!);
    if (status !== 'working') {
      if (!this.#waitingMessage.has(t.id)) this.#waitingMessage.set(t.id, messageId);
      return;
    }
    if (t.resident!.replyTo) return;
    this.#topics.update(t, { resident: { ...t.resident!, replyTo: messageId } });
    await this.#topics.cot.open(t, messageId);
  }

  // A turn of the resident of topic t ended with inputs: the end of the handoff turn renews the context (see renewed).
  async turnEnded(t: Topic, inputs: string[]) {
    this.#forgetWaiting(t, inputs);
    const handoff = t.resident!.handoffInput;
    if (handoff && inputs.includes(handoff)) await this.#renewed(t);
  }

  // Inputs of the resident of topic t that will not be answered: a handoff that failed, as when the deadline replaced the agent, renews all
  // the same; a message of the owner gets a notice that says why, which quotes it.
  async failed(t: Topic, inputs: string[], reason: keyof typeof failureWords) {
    this.#forgetWaiting(t, inputs);
    const handoff = t.resident!.handoffInput;
    if (handoff && inputs.includes(handoff)) await this.#renewed(t);
    const message = inputs.map(messageOfInput).find((id) => id !== undefined);
    if (message) await this.#tellNotGiven(t, message, reason);
  }

  // Forgets the message of the owner that waited for a turn of resident topic t once inputs, which a turn took or which failed, hold it.
  #forgetWaiting(t: Topic, inputs: string[]) {
    const waiting = this.#waitingMessage.get(t.id);
    if (waiting && inputs.includes(messageInput(waiting))) this.#waitingMessage.delete(t.id);
  }

  // Tells the direct chat of resident topic t why the message of the owner messageId will not be answered, quoting it.
  async #tellNotGiven(t: Topic, messageId: string, reason: keyof typeof failureWords) {
    const a = this.#deps.app(t.appId);
    try {
      const id = await this.#deps.quote(a, t.chatId, messageId, { card: notice(notGiven(reason)) });
      this.#topics.keepPosted(t, id);
    } catch (e) {
      this.#store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
    }
  }

  // The resident of topic t waits in its terminal, or its machine is offline: the chat hears it once.
  async stuck(t: Topic, reason: 'terminal' | 'machine_offline') {
    if (reason === 'terminal') {
      await this.#topics.notify(t, `Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`);
      return this.#topics.cot.waiting(t, true);
    }
    const b = this.#store.data.bindings.find((x) => x.id === t.bindingId);
    if (b) await this.#tellDown(b, t, residentOffline);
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
    if (t?.state === 'open' && (t.cot || !lifecycle.workCots(b).length))
      return this.#topics.queue(t, () => lifecycle.stop(t));
    return lifecycle.stopChat(a, b, msg);
  }
}
