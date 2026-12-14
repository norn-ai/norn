import { uuid, enqueue } from '../store/core.ts';
import { notice } from '../feishu/message-cards.ts';
import { mayHaveSent } from '../feishu/platform.ts';
import { slash } from './commands.ts';
import { ownerTag } from './access.ts';
import {
  rotationAt,
  handoffDeadline,
  residentTitle,
  handoffPrompt,
  sessionPreamble,
  lateHandoff,
  takeIntoInbox,
  wakes,
  nextBatch,
  inputRef,
  restartAfterMs,
  residentDown,
  residentOffline,
  hasResident,
  automationNotice,
  residentKind,
} from './resident.ts';
import { fixedConfigCodes, residentConfig } from './agent-configs.ts';
import { reactionEmoji } from './reactions.ts';
import { digestLead } from './handovers.ts';
import { linked, free } from './agent-status.ts';
import { brief } from './notices.ts';
import type { Store } from '../store/core.ts';
import type {
  App,
  Binding,
  InboxItem,
  InboxMessage,
  InboxNotice,
  Machine,
  Reaction,
  ResidentInbox,
  Topic,
} from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { WaitingView } from '../tasks/waiting.ts';
import type { Failure, Inbound, Message, TopicFields } from './inbound.ts';

// Why the resident agent cannot take what waits in its inbox, as the direct chat is told (see residentDown), from the error of a start
// that failed or of a delivery: its machine is offline, its configuration cannot run, which the error names, or the start failed, whose
// details stay in the console and the log like those of any topic.
function residentDownReason(e: (Error & { code?: string }) | undefined) {
  if (e?.code === 'client_offline' || e?.code === 'fixed_config_offline') return residentOffline;
  if (e && fixedConfigCodes.includes(e.code)) return e.message;
  return '启动失败，请在 Bridge 管理台查看原因';
}

// What the direct chat is told when a prompt to the resident may not have reached it (see promptInbox): that the agent never started on
// it (see Runtime.prompt), or the error; and, when it carried a message of the owner, which the notice quotes, that the owner sends it
// again only once the resident does not answer, since it may answer late.
function residentNotGiven(e: Error & { code?: string }, ownerMessage: boolean) {
  const what = ownerMessage ? '这条消息' : '刚交给它的内容';
  const outcome =
    e.code === 'prompt_not_started'
      ? `管家没有开始处理${what}，可能没有收到。`
      : `${what}可能没有交给管家：${brief(e)}。`;
  return ownerMessage ? `${outcome}它一直没有回复的话，请再发一次。` : outcome;
}

export type ResidentSessionsDeps = {
  store: Store;
  prompt: MachineRuntime['prompt'];
  close: MachineRuntime['close'];
  tasks: Tasks;
  app: (id: string) => App;
  online: (m: Machine) => boolean;
  send: Platforms['send'];
  react: Platforms['react'];
  unreact: Platforms['unreact'];
  now: () => number;
  queue: <T>(t: Topic, task: () => T | Promise<T>) => Promise<T>;
  newTopic: (a: App, b: Binding, rootId: string, opts: { title: string; msg?: Message; fields?: TopicFields }) => Topic;
  open: (a: App, b: Binding, t: Topic, fail?: Failure) => Promise<boolean>;
  alive: (a: App, t: Topic) => Promise<AgentState | undefined>;
  lost: (a: App, t: Topic) => Promise<void>;
  end: (a: App, t: Topic, text: string | undefined, reason: string) => Promise<void>;
  update: (t: Topic, fields: Partial<Topic>) => void;
  target: (t: Topic) => Machine;
  attach: (a: App, t: Topic, msg: Message, cwd: string | undefined) => Promise<string>;
  signed: (b: Binding, msg: Message, prompt: string) => string;
  record: (t: Topic, msg: Message) => void;
  taskId: (t: Topic) => string;
  openCot: (a: App, t: Topic, origin: string, agent: AgentState) => Promise<void>;
  notify: (a: App, t: Topic, text: string) => Promise<void>;
  dropReaction: (t: Topic, r?: Reaction | null | '') => Promise<void>;
  keepPosted: (t: Topic, id: string) => void;
  waiting: () => Promise<WaitingView>;
  stopTopic: (a: App, t: Topic) => Promise<void>;
  stopChat: (a: App, b: Binding, msg: Inbound) => Promise<void>;
  workCots: (b: Binding) => Topic[];
};

// Runs the resident agent of direct chats: routing messages into its conversation, queuing and draining its durable inbox, settling
// in-flight items after a restart, daily 04:00 rotation and handoff, and /stop handling for resident chats. It is separate from Topics
// because a resident agent outlives individual daily sessions and serializes delivery per binding rather than per topic.
export class ResidentSessions {
  declare private deps: ResidentSessionsDeps;
  declare private inboxQueues: Map<string, Promise<unknown>>;
  declare private reacting: Map<string, Promise<Reaction | null>>;

  constructor(deps: ResidentSessionsDeps) {
    this.deps = deps;
    // In memory: the runs of the loop of the inbox of each resident agent, by binding id (see drainInbox), and the reactions that Feishu
    // has not answered yet of the messages that its inbox took, by message id (see reactInInbox).
    this.inboxQueues = new Map();
    this.reacting = new Map();
  }

  // Whether message msg of binding b goes to the resident agent of the chat (see Binding.resident), where t is the work topic or the topic
  // of the draft card that the message belongs to, if any: a reply to a draft card of a resident session does; so does, outside any topic,
  // a top-level message other than /adopt, and a reply to a message of the resident's conversation (see inResidentConversation).
  goesToResident(b: Binding, msg: Inbound, t: Topic | undefined) {
    if (!b.resident || b.chatType !== 'p2p') return false;
    if (t) return Boolean(t.resident);
    if (!msg.rootId) return msg.content.trim() !== slash.adopt;
    return this.inResidentConversation(b, msg);
  }

  // Whether msg replies to the conversation of the resident agent of binding b, of this day or of an earlier one: to a message that one of
  // its sessions posted, or to a message that the owner gave the resident, which one of its sessions got or its inbox took. A reply in the
  // main flow names both the message it quotes and the first message of the chain of replies, a message in a thread the root of the thread;
  // either one counts.
  inResidentConversation(b: Binding, msg: Inbound) {
    const replied = [msg.replyToMessageId, msg.rootId].filter((id): id is string => Boolean(id));
    const known = (id: string) => replied.includes(id);
    const taken = this.deps.store.data.residentInboxes.find((x) => x.bindingId === b.id)?.seen ?? [];
    if (taken.some(known)) return true;
    return this.sessions(b).some((t) => t.resident!.posted.some(known) || t.messageIds.some(known));
  }

  // The sessions of the resident agent of binding b, of every day, in the order of the state.
  sessions(b: Binding) {
    return this.sessionsOf(b.id);
  }

  // The sessions of the resident agent of the binding with id bindingId, like sessions, also when the binding is gone.
  sessionsOf(bindingId: string) {
    return this.deps.store.data.topics.filter((t) => t.bindingId === bindingId && t.resident);
  }

  // The session of the resident agent of binding b that takes what waits for the resident now (see takesInbox), or undefined when there is
  // none: the loop of the inbox then begins one (see drain).
  current(b: Binding) {
    return this.sessions(b).find((t) => this.takesInbox(t));
  }

  // Whether resident session t takes what waits for the resident: it is starting or running, and not ending (see retiring).
  takesInbox(t: Topic) {
    return ['starting', 'ready'].includes(t.state) && !this.retiring(t);
  }

  // Whether resident session t is ending: Bridge has begun to ask its agent for the handoff, or the day ended long enough ago that it ends
  // without one (see rotate). Its agent may still run until the next list ends it; the inbox goes to the next session meanwhile.
  retiring(t: Topic) {
    return t.resident?.handoffAskedAt != null || this.deps.now() >= handoffDeadline(t.createdAt);
  }

  // Message msg for the resident agent of binding b: /stop stops its turn (see stop); anything else joins the inbox of the chat, marked
  // with the reaction at once (see reactInInbox), and the loop of the inbox gives it to a session (see drainInbox), which resolves once it
  // went or has to wait. A message that the inbox took before, which Feishu delivers again, is dropped. The resident sees the direct chat
  // as one conversation and has seen every message of it that came to it, so no thread is read for context. Never rejects.
  handle(a: App, b: Binding, msg: Inbound) {
    if (msg.content.trim() === slash.stop) return this.stop(a, b, msg);
    if (!msg.messageId) return;
    const message = {
      messageId: msg.messageId,
      content: msg.content,
      ...(msg.resources && { resources: msg.resources }),
      ...(msg.sender && { sender: msg.sender }),
    };
    const item: InboxMessage = { kind: 'message', id: msg.messageId, at: this.deps.now(), message };
    if (!this.receive(b, item)) return;
    this.reactInInbox(a, b, item);
    return this.drainInbox(b);
  }

  // The inbox of the binding with id bindingId, which it gets when it takes its first item.
  inboxOf(bindingId: string): ResidentInbox {
    let inbox = this.deps.store.data.residentInboxes.find((x) => x.bindingId === bindingId);
    if (!inbox) {
      inbox = { bindingId, items: [], seen: [] };
      this.deps.store.data.residentInboxes.push(inbox);
    }
    return inbox;
  }

  // Takes item into the inbox of binding b (see takeIntoInbox), on disk before anything is awaited. A new item earns a start that failed
  // another try at once (see mayStart). Returns whether the inbox took it.
  receive(b: Binding, item: InboxItem) {
    const inbox = this.inboxOf(b.id);
    const { taken, dropped } = takeIntoInbox(inbox, item);
    if (!taken) return false;
    delete inbox.startFailedAt;
    this.deps.store.save();
    if (dropped) this.deps.store.log(residentKind, `${b.name}：在等常驻 Agent 的通知太多，最早的 ${dropped} 条已丢弃`);
    return true;
  }

  // Marks message item of the inbox of binding b with the reaction that every message a topic takes gets, at once and not behind the loop.
  // The reaction stays on the item while it waits, on disk, and moves to the session that the message reaches (see consume); while Feishu
  // has not answered, reacting holds the promise of it. Never rejects.
  reactInInbox(a: App, b: Binding, item: InboxMessage) {
    const added = (async () => {
      try {
        const r: Reaction = {
          messageId: item.id,
          reactionId: await this.deps.react(a, item.id, reactionEmoji),
          stateSeq: null,
        };
        if (this.inboxOf(b.id).items.includes(item)) {
          item.reaction = r;
          this.deps.store.save();
        }
        return r;
      } catch (e) {
        this.deps.store.log('消息表情', `${b.name}：未能贴上表情，${brief(e)}`, 'error');
        return null;
      } finally {
        this.reacting.delete(item.id);
      }
    })();
    this.reacting.set(item.id, added);
  }

  // Runs the loop of the inbox of binding b (see drain) in the queue of the binding, after the runs before it: one run at a time takes
  // items from the head, so that what waits reaches the resident in the order it came, and only a run picks the session that gets it.
  // Resolves when the run is done. Never rejects.
  drainInbox(b: Binding): Promise<void> {
    return enqueue(this.inboxQueues, b.id, () => this.drain(b)).catch((e) =>
      this.deps.store.log(residentKind, `${b.name}：${brief(e)}`, 'error'),
    );
  }

  // The loop of the inbox of binding b: while items wait, makes sure that a session takes them, begins one when none does, and gives it the
  // items at the head, until the inbox is empty or has to wait: for the agent of the session to be free, for the agent to be dealt with in
  // the terminal, for the client of its machine, or for the next try of a start that failed (see mayStart). A run begins at most one
  // session, and one that it began counts as a start that failed unless it took its first prompt, so that a run never spins.
  async drain(b: Binding) {
    let began = false;
    for (;;) {
      const inbox = this.deps.store.data.residentInboxes.find((x) => x.bindingId === b.id);
      if (!inbox?.items.length) return;
      if (!hasResident(b)) return this.dropInbox(b, inbox);
      const current = this.current(b);
      if (current) {
        const outcome = await this.deps.queue(current, () => this.deliverInbox(b, current, inbox));
        if (outcome === 'later') return;
        continue;
      }
      if (began || !wakes(inbox.items) || !this.mayStart(b, inbox)) return;
      // A start that no new item asked for retries one that failed, which only the log hears of.
      const quiet = inbox.startFailedAt != null;
      const session = this.newResident(b);
      began = true;
      this.deps.store.log(residentKind, `${b.name}：起了常驻 Agent 的新会话 ${session.agentName}`);
      const outcome = await this.deps.queue(session, () => this.beginResident(b, session, inbox, quiet));
      if (outcome === 'unstarted' || outcome === 'gone') {
        inbox.startFailedAt = this.deps.now();
        this.deps.store.save();
        return;
      }
      delete inbox.startFailedAt;
      this.deps.store.save();
      if (outcome === 'later') return;
    }
  }

  // Whether the inbox of binding b may begin a session now: unless a start failed since the latest item came, it may; after such a failure,
  // once restartAfterMs passed and the configuration of the resident can run, so that no session is begun only to fail again while the
  // machine of the configuration is offline.
  mayStart(b: Binding, inbox: ResidentInbox) {
    if (inbox.startFailedAt == null) return true;
    if (this.deps.now() - inbox.startFailedAt < restartAfterMs) return false;
    try {
      residentConfig(this.deps.store.data, this.deps.online, b.resident!.agentConfigId);
      return true;
    } catch {
      return false;
    }
  }

  // Follows a change of binding b (see changeBinding): when its chat no longer has the resident agent, or the binding is off, what waits
  // for the resident is dropped at once (see dropInbox), and not when the loop of the inbox next runs, so that turning the resident off and
  // on again gives the new session none of it. Never rejects.
  async bindingChanged(b: Binding) {
    const inbox = this.deps.store.data.residentInboxes.find((x) => x.bindingId === b.id);
    if (inbox && !hasResident(b)) await this.dropInbox(b, inbox);
  }

  // Drops inbox of binding b, whose chat no longer has the resident agent or is no longer bound, so that nothing would get what waits in
  // it. The reactions of its messages go, and a line of the log says how much went. Never rejects.
  async dropInbox(b: Binding, inbox: ResidentInbox) {
    const dropped = inbox.items;
    this.deps.store.data.residentInboxes = this.deps.store.data.residentInboxes.filter((x) => x !== inbox);
    this.deps.store.save();
    this.deps.store.log(residentKind, `${b.name}：这个聊天已经没有常驻 Agent，在等它的 ${dropped.length} 条消息已丢弃`);
    for (const item of dropped) {
      if (item.kind !== 'message') continue;
      const r = item.reaction ?? (await this.reacting.get(item.id));
      if (!r) continue;
      try {
        await this.deps.unreact(this.deps.app(b.appId), r.messageId, r.reactionId);
      } catch (e) {
        this.deps.store.log('消息表情', `${b.name}：未能取消表情，${brief(e)}`, 'error');
      }
    }
  }

  // Removes any resident inbox record for bindingId without unreacting, for when the binding record is already gone.
  removeInbox(bindingId: string) {
    this.deps.store.data.residentInboxes = this.deps.store.data.residentInboxes.filter(
      (x) => x.bindingId !== bindingId,
    );
  }

  // A new session of the resident agent of binding b, which runs in the project and as the configuration of the binding (see
  // routeResident). It is on disk before anything is awaited, so that the loop finds it as the current session from here on; its root is a
  // made-up id, since the inbox, not a message of the chat, begins it.
  newResident(b: Binding) {
    const { resident } = b;
    return this.deps.newTopic(this.deps.app(b.appId), b, 'bridge:' + uuid(), {
      title: residentTitle(this.deps.now()),
      fields: { resident: { posted: [] }, projectId: resident!.projectId, agentConfigId: resident!.agentConfigId },
    });
  }

  // In the queue of new resident session t of binding b: starts its agent (see Lifecycle.open) and gives it its first prompt (see promptInbox). A
  // start that fails tells the direct chat why and that the messages stay (see tellResidentDown) instead of the notice of a topic, which
  // asks for the message again; a quiet one, a retry that no new item asked for, only logs. Resolves to 'unstarted' when the agent did not
  // start, and else like promptInbox: the agent of a new session gets its first prompt whatever it is doing.
  async beginResident(b: Binding, t: Topic, inbox: ResidentInbox, quiet: boolean) {
    const a = this.deps.app(b.appId);
    const first = nextBatch(inbox.items, true).items.find((item) => item.kind === 'message');
    this.deps.update(t, { resident: { ...t.resident!, replyTo: first?.id } });
    const fail: Failure = async (_text, cause) => {
      if (!quiet) await this.tellResidentDown(b, t, inbox, residentDownReason(cause));
    };
    if (!(await this.deps.open(a, b, t, fail))) return 'unstarted';
    this.clearOwnerTold(inbox);
    return this.promptInbox(a, b, t, inbox);
  }

  // Tells the direct chat of binding b that the resident cannot take what waits in inbox now, and why (see residentDown), once in a run of
  // failures: inbox.ownerTold is on disk before the message goes, so that a restart does not repeat it, and only a start or a delivery that
  // went through clears it (see clearOwnerTold). A message that Feishu refused clears it too, so that the next failure tells the chat; one
  // whose send failed in a way that it may still have gone out, such as a timeout, does not (see mayHaveSent). The message is plain, in
  // the main flow, and counts as one that resident session t posted, so that a reply to it reaches the resident. Never rejects.
  async tellResidentDown(b: Binding, t: Topic, inbox: ResidentInbox, reason: string) {
    if (inbox.ownerTold) return;
    inbox.ownerTold = true;
    this.deps.store.save();
    try {
      const id = await this.deps.send(this.deps.app(b.appId), b.chatId, { card: notice(residentDown(reason)) });
      this.deps.keepPosted(t, id);
    } catch (e) {
      this.deps.store.log('话题通知', `${b.name}：${brief(e)}`, 'error');
      if (!mayHaveSent(e)) this.clearOwnerTold(inbox);
    }
  }

  // Lets the next failure for inbox be told to the direct chat again (see tellResidentDown): a start or a delivery for it went through, or
  // Feishu refused the message that told it.
  clearOwnerTold(inbox: ResidentInbox) {
    if (!inbox.ownerTold) return;
    delete inbox.ownerTold;
    this.deps.store.save();
  }

  // In the queue of resident session t of binding b, which the loop found current: checks it again, now that the queue reached it, and gives
  // it the items at the head of inbox (see promptInbox). The session may have stopped taking them since: Bridge began to ask for its
  // handoff, or it ended, or a fresh list shows that its agent is gone, which ends it quietly (see Lifecycle.alive); this resolves to 'gone' then,
  // and the loop looks for the session after it. A message of the owner goes at once, as in any topic, with the items before it; text alone
  // waits for the agent to be free, so that it cuts no turn short, and once the day of the session ended (see rotationAt) for the next
  // session. Nothing goes to an agent that waits in the terminal, which a notice in the chat tells the owner (see Topics.sync), or that cannot be
  // reached, which the chat hears of when its client is offline (see tellResidentDown). Resolves to 'later' when the items have to wait.
  async deliverInbox(b: Binding, t: Topic, inbox: ResidentInbox) {
    const a = this.deps.app(b.appId);
    if (!this.takesInbox(t)) return 'gone';
    // Only a run of the loop starts a session, and it waits for the start, so a session that is still starting is one that another start
    // holds; the loop waits rather than look again at once.
    if (t.state !== 'ready') return 'later';
    let agent;
    try {
      agent = await this.deps.alive(a, t);
    } catch (e) {
      this.deps.store.log('消息投递', `${a.name} → ${b.name}：${brief(e)}`, 'error');
      if (e.code === 'client_offline') await this.tellResidentDown(b, t, inbox, residentOffline);
      return 'later';
    }
    if (!agent) return 'gone';
    if (agent.status === 'blocked') return 'later';
    const owner = inbox.items.some((item) => item.kind === 'message');
    if (!owner && !(free(t, agent) && this.deps.now() < rotationAt(t.createdAt))) return 'later';
    return this.promptInbox(a, b, t, inbox);
  }

  // Gives the agent of resident session t of binding b the items at the head of inbox as one prompt (see nextBatch): the opening of its day
  // first while it has not had one (see sessionPreamble), then each item as the resident reads it. The items leave the inbox only once the
  // runtime took the prompt (see consume). At most once, like a message of a work topic, whose id is on disk before the runtime is called:
  // the items carry the mark of the prompt (inFlight) on disk while the runtime has not answered, and a restart counts what carries it as
  // given (see settleInFlight). When the runtime says that the agent did not get the prompt, the items lose the mark and stay at the head
  // of the inbox: when the agent turns out to be gone, the session ends quietly and they wait for the next session ('gone'); when it waits
  // for a confirmation or the client of its machine is offline, they wait for the next try ('later'). After any other failure, the agent
  // never starting on the prompt among them (see Runtime.prompt), it is not known whether the agent got them, and like a message of any
  // topic they are not given twice: the chat is told, quoting the owner message that they carried, if any. Resolves to 'given' else.
  async promptInbox(a: App, b: Binding, t: Topic, inbox: ResidentInbox) {
    const preamble = !t.resident!.preambleTaken;
    const batch = nextBatch(inbox.items, preamble);
    const message = batch.items.find((item): item is InboxMessage => item.kind === 'message');
    // A turn that an owner message starts answers it in the chat, and its replies quote it; one that only text starts answers no message of
    // the chat, and its replies go out as plain messages (see Topics.post).
    this.deps.update(t, { resident: { ...t.resident!, replyTo: message?.id } });
    // When a resident prompt carries anything besides owner messages (preamble, notices, digests, or handoff),
    // prefix each owner message with [所有者] so the agent can always tell what the owner wrote apart from notices.
    const mixed = preamble || batch.items.some((item) => item.kind !== 'message');
    const opening =
      preamble &&
      sessionPreamble({ handoff: batch.handoff?.text, waiting: await this.deps.waiting(), now: this.deps.now() });
    const parts = opening ? [opening] : [];
    let previous: InboxItem['kind'] | undefined;
    for (const item of batch.items) {
      if (item.kind === 'message') {
        const body = await this.deps.attach(a, t, item.message, t.cwd);
        const text = this.deps.signed(b, item.message, body);
        parts.push(mixed ? `${ownerTag} ${text}` : text);
      } else if (item.kind === 'handoff') {
        parts.push(lateHandoff(item.text));
      } else if (item.kind === 'digest' && previous !== 'digest') {
        // Digests that come one after another share the frame of digests (see digestLead).
        parts.push(digestLead, item.text);
      } else {
        parts.push(item.text);
      }
      previous = item.kind;
    }
    const taken = [...(batch.handoff ? [batch.handoff] : []), ...batch.items];
    this.markInFlight(taken, t.id);
    let prompted;
    try {
      prompted = await this.deps.prompt(this.deps.target(t), t.agent, parts.join('\n\n'));
    } catch (e) {
      const notReceived = ['agent_not_found', 'agent_blocked', 'client_offline'].includes(e.code);
      if (notReceived) this.markInFlight(taken, undefined);
      if (e.code === 'agent_not_found') {
        await this.deps.lost(a, t);
        return 'gone';
      }
      this.deps.store.log('消息投递', `${a.name} → ${b.name}：${brief(e)}`, 'error');
      if (e.code === 'client_offline') await this.tellResidentDown(b, t, inbox, residentOffline);
      if (notReceived) return 'later';
      await this.consume(t, taken, undefined);
      await this.deps.notify(a, t, residentNotGiven(e, Boolean(message)));
      return 'given';
    }
    this.deps.store.log('消息投递', `${a.name} → ${b.name}：已发送到 ${t.agentName}`);
    this.clearOwnerTold(inbox);
    await this.consume(t, taken, prompted);
    return 'given';
  }

  // Marks items, which a prompt to resident session sessionId carries, as on their way to its agent, or takes the mark off them when
  // sessionId is undefined; on disk either way (see promptInbox).
  markInFlight(items: InboxItem[], sessionId: string | undefined) {
    for (const item of items) {
      if (sessionId) item.inFlight = sessionId;
      else delete item.inFlight;
    }
    this.deps.store.save();
  }

  // Counts the items of the inboxes that a prompt to a resident session carried when Bridge stopped, before the runtime answered (see
  // promptInbox), as given to that session (see consume), and logs a line that names them: the agent may have got them, and they are not
  // given twice. Runs as Bridge starts, when no prompt of its own can be under way. Items whose session no longer exists only leave the
  // inbox.
  settleInFlight() {
    for (const inbox of this.deps.store.data.residentInboxes) {
      const carried = inbox.items.filter((item) => item.inFlight);
      for (const [sessionId, items] of Map.groupBy(carried, (item) => item.inFlight!)) {
        const t = this.deps.store.data.topics.find((x) => x.id === sessionId);
        const ids = items.map((item) => item.id).join('、');
        const line = `Bridge 重启前已经发给 Agent、还没等到运行时确认的 ${items.length} 条按已交出处理，不再重发：${ids}`;
        if (!t) {
          inbox.items = inbox.items.filter((item) => !items.includes(item));
          this.deps.store.save();
          this.deps.store.log(residentKind, line);
          continue;
        }
        this.deps.store.log(residentKind, `${t.agentName}：${line}`);
        this.consume(t, items, undefined).catch((e) =>
          this.deps.store.log(residentKind, `${t.agentName}：${brief(e)}`, 'error'),
        );
      }
    }
  }

  // Takes items, which a prompt to the agent of resident session t carried, off the inbox of its chat: agent is the agent as the runtime
  // returned it once it took the prompt, and missing when that is not known. They become inputs of the task of t (see recordInbox), the
  // messages of the owner join those of t, by which a reply to one of them reaches the resident (see inResidentConversation), and the
  // session has had the opening of its day. The reaction of a message moves to the session and marks it until its turn ends (see Topics.sync),
  // unless its COT takes its place (see Cot.open); that of a prompt that may not have arrived goes.
  async consume(t: Topic, items: InboxItem[], agent: AgentState | undefined) {
    const inbox = this.inboxOf(t.bindingId);
    const given = new Set(items);
    inbox.items = inbox.items.filter((item) => !given.has(item));
    const messages = items.filter((item): item is InboxMessage => item.kind === 'message');
    this.deps.update(t, {
      messageIds: [...t.messageIds, ...messages.map((item) => item.id)].slice(-50),
      resident: { ...t.resident!, preambleTaken: true },
    });
    this.recordInbox(t, items);
    for (const item of messages) {
      const r = item.reaction ?? (await this.reacting.get(item.id));
      if (!r) continue;
      const kept: Reaction = { ...r, stateSeq: agent ? agent.stateSeq : null };
      this.deps.update(t, { reactions: [...(t.reactions || []), kept] });
      if (!agent) await this.deps.dropReaction(t, kept);
    }
    if (agent && messages.length) await this.deps.openCot(this.deps.app(t.appId), t, messages[0].id, agent);
  }

  // Records items, which reached the agent of resident session t, as inputs of its task: a message of the owner like that of any topic (see
  // record), anything else under its ref (see inputRef). The session answers what Bridge hands it like a message of the owner, and its
  // replies are outputs of its task, which a task that ended refuses: its task does not end by norn task end (see AgentTasks.endTask), so
  // reopening only mends one that ended anyway. Never throws: a task that cannot take them is only logged.
  recordInbox(t: Topic, items: InboxItem[]) {
    for (const item of items) {
      if (item.kind === 'message') {
        this.deps.record(t, item.message);
        continue;
      }
      try {
        const task = this.deps.taskId(t);
        if (this.deps.tasks.get(task).state !== 'open')
          this.deps.tasks.reopen(task, 'Bridge handed the resident agent what waited for it');
        this.deps.tasks.addInput(task, { text: item.text }, inputRef(item));
      } catch (e) {
        this.deps.store.log('话题任务', `${t.agentName}：未能记录交给常驻 Agent 的消息，${brief(e)}`, 'error');
      }
    }
  }

  // Runs the loop for every resident inbox whose items the refreshed agent list of machine m may let through (see inboxDue).
  async syncInboxes(m: Machine, agents: AgentState[]) {
    const due = this.deps.store.data.residentInboxes.filter((inbox) => this.inboxDue(m, agents, inbox));
    await Promise.all(due.map((inbox) => this.drainOf(inbox)));
  }

  // Whether the list agents of machine m may let items of inbox through, so that its loop runs (see drain) without asking a runtime for
  // nothing: the chat no longer has the resident, which drops them; no session takes them and they may begin one (see mayStart); or the
  // agent of the current session runs on m and this list shows it gone, or not waiting in the terminal and either free before the end of
  // its day or with a message of the owner waiting, which goes at once. A list of another machine says nothing about that session; the
  // lists of its own machine bring its items through.
  inboxDue(m: Machine, agents: AgentState[], inbox: ResidentInbox) {
    if (!inbox.items.length) return false;
    const b = this.deps.store.data.bindings.find((x) => x.id === inbox.bindingId);
    if (!hasResident(b)) return true;
    const current = this.current(b);
    if (!current) return wakes(inbox.items) && this.mayStart(b, inbox);
    if (current.state !== 'ready' || current.machineId !== m.id) return false;
    const agent = linked(current, agents);
    if (!agent) return true;
    if (agent.status === 'blocked') return false;
    const owner = inbox.items.some((item) => item.kind === 'message');
    return owner || (free(current, agent) && this.deps.now() < rotationAt(current.createdAt));
  }

  // Runs the loop of inbox (see drainInbox), or drops the inbox when its binding is gone, which leaves nothing to run the loop for.
  drainOf(inbox: ResidentInbox) {
    const b = this.deps.store.data.bindings.find((x) => x.id === inbox.bindingId);
    if (b) return this.drainInbox(b);
    this.deps.store.data.residentInboxes = this.deps.store.data.residentInboxes.filter((x) => x !== inbox);
    this.deps.store.save();
  }

  // /stop for the resident agent of binding b, a direct chat: it stops the turn of the current session. The stop button of the COT of a
  // work topic in the chat sends /stop as a top-level message too, so while the resident has no turn under a COT and a work topic has one,
  // the /stop is for that topic (see Lifecycle.stopChat). Never rejects.
  stop(a: App, b: Binding, msg: Inbound) {
    const current = this.current(b);
    if (current?.state === 'ready' && (current.cot || !this.deps.workCots(b).length))
      return this.deps.queue(current, () => this.deps.stopTopic(a, current));
    return this.deps.stopChat(a, b, msg);
  }

  // In the queue of resident session t, whose day has ended (see rotationAt), with agent of the list of machine m: once the agent is free,
  // it is asked for a handoff (see askHandoff), and the session ends once the handoff is in (see keepHandoff), or at the deadline whatever
  // the agent did (see handoffDeadline). Never rejects.
  async rotate(m: Machine, t: Topic, agent: AgentState) {
    const resident = t.resident!;
    if (resident.handoff != null || this.deps.now() >= handoffDeadline(t.createdAt)) return this.retire(m, t);
    if (resident.handoffSeq == null && free(t, agent)) await this.askHandoff(t);
  }

  // Asks the agent of resident session t, which a fresh list confirms free and whose replies have all gone out, for the handoff of its day
  // (see handoffPrompt). The turn answers no message of the chat; its reply is the handoff (see Topics.pull). A prompt that fails is only logged,
  // and the next list that finds the agent free asks again. Never rejects.
  async askHandoff(t: Topic) {
    try {
      const agent = await this.deps.alive(this.deps.app(t.appId), t);
      if (!agent || !free(t, agent)) return;
      // A reply of an earlier turn that is still to be fetched would be taken for the handoff (see Topics.pull): the next list fetches it first.
      if (agent.replySeq != null && agent.replySeq !== (t.replySeq || 0)) return;
      // On disk before the request goes out. From here on the session takes no message (see retiring), so that a message that comes while
      // the runtime has not answered yet goes to the next session instead of into this turn, and every reply after this is the handoff.
      if (t.resident!.handoffAskedAt == null)
        this.deps.update(t, { resident: { ...t.resident!, handoffAskedAt: this.deps.now(), replyTo: undefined } });
      const prompted = await this.deps.prompt(this.deps.target(t), t.agent, handoffPrompt);
      this.deps.update(t, { resident: { ...t.resident!, handoffSeq: prompted.stateSeq } });
      this.deps.store.log(residentKind, `${t.agentName}：今天的会话到点了，已请 Agent 写交接`);
    } catch (e) {
      this.deps.store.log(residentKind, `${t.agentName}：没能请 Agent 写交接，${brief(e)}`, 'error');
    }
  }

  // Keeps text, the reply of the agent of resident session t to the request for a handoff, as the handoff of its day; the chat does not
  // see it, and it goes to the session after it once t ends (see retire).
  keepHandoff(t: Topic, text: string) {
    this.deps.update(t, { resident: { ...t.resident!, handoff: text } });
    this.deps.store.log(residentKind, `${t.agentName}：Agent 写好了交接`);
  }

  // Ends resident session t at the end of its day, quietly: the handoff that it wrote joins the inbox of its chat first (see queueHandoff),
  // so that Bridge stopping while the session ends loses nothing; then its agent on machine m is closed, and the session ends like a topic
  // whose agent is gone, without a notice (see Lifecycle.end). A close that fails is only logged: the session ends all the same, so that the next
  // message begins a new one, and the agent drops its claim once it exits. Once the session ended, the loop of the inbox runs for the
  // handoff (see drainInbox).
  async retire(m: Machine, t: Topic) {
    const b = this.queueHandoff(t);
    try {
      await this.deps.close(m, t.agent);
    } catch (e) {
      this.deps.store.log(residentKind, `${t.agentName}：没能关闭 Agent，${brief(e)}`, 'error');
    }
    await this.deps.end(this.deps.app(t.appId), t, undefined, '常驻 Agent 换了新的会话');
    const handoff = t.resident!.handoff != null ? '交接留给下一个会话' : '没有交接';
    this.deps.store.log(residentKind, `${t.agentName}：今天的会话已结束，${handoff}`);
    if (b) void this.drainInbox(b);
  }

  // Puts the handoff that resident session t wrote at the end of its day into the inbox of its chat, under handoff:<id of t>, once: the
  // session records that it did (handoffQueued) on disk with the item, so that the handoff goes there once whatever happens after, also
  // once the inbox no longer holds it because a session got it or the resident was turned off. A handoff begins no session by itself (see
  // wakes): a session that began while it was being written gets it once its agent is free, and else the opening of the day of the next
  // session carries it (see nextBatch). Returns the binding of t when the inbox took the handoff.
  queueHandoff(t: Topic) {
    const { handoff, handoffQueued } = t.resident!;
    if (handoff == null || handoffQueued) return;
    t.resident = { ...t.resident!, handoffQueued: true };
    const b = this.keepForResident(t, this.handoffItem(t), residentKind);
    this.deps.store.save();
    return b;
  }

  // The handoff of resident session t as an item of the inbox of its chat, under an id of its own.
  handoffItem(t: Topic): InboxNotice {
    return { kind: 'handoff', id: 'handoff:' + t.id, at: this.deps.now(), text: t.resident!.handoff! };
  }

  // Puts into the inbox of its chat the handoff of each resident session that ended before its handoff got there (see queueHandoff), with
  // a line of the log: a session that a Bridge from before ended and then stopped before the handoff joined the inbox, or one whose agent
  // exited after it wrote its handoff and before the session retired. A handoff that another session of the chat got already, which a
  // Bridge from before did not record as queued, is only recorded (see handoffTaken). Runs as Bridge starts and with each list, before the
  // inboxes run their loop.
  recoverHandoffs() {
    const lost = this.deps.store.data.topics.filter(
      (t) => t.state === 'closed' && t.resident?.handoff != null && !t.resident.handoffQueued,
    );
    for (const t of lost) {
      if (this.handoffTaken(t)) {
        this.deps.update(t, { resident: { ...t.resident!, handoffQueued: true } });
        continue;
      }
      if (this.queueHandoff(t)) this.deps.store.log(residentKind, `${t.agentName}：会话结束时交接没有进收件箱，已补上`);
    }
  }

  // Whether another session of the chat of resident session t got the handoff of t: it is an input of the task of that session (see
  // recordInbox). A task that cannot be read counts as one without it.
  handoffTaken(t: Topic) {
    const ref = inputRef(this.handoffItem(t));
    const others = this.sessionsOf(t.bindingId).filter((x) => x !== t && x.taskId);
    return others.some((x) => {
      try {
        return this.deps.tasks.get(x.taskId!).inputs.some((input) => input.ref === ref);
      } catch {
        return false;
      }
    });
  }

  // Puts a notice from a trusted automation program into the inbox of direct chat binding b and drains the inbox so a session wakes or
  // receives it when free. Returns true if the inbox accepted the notice, or false if the key is already waiting or was seen recently.
  notice(b: Binding, { key, text }: { key: string; text: string }): boolean {
    const item: InboxNotice = {
      kind: 'notice',
      id: `notice:${key}`,
      at: this.deps.now(),
      text: automationNotice(text),
    };
    if (!this.receive(b, item)) {
      return false;
    }
    this.deps.store.log(residentKind, `${b.name}：收到自动化程序转来的通知，等常驻 Agent 空闲时交给它`);
    void this.drainInbox(b);
    return true;
  }

  // Puts item, which is for resident session session, into the inbox of its chat (see keepForResident), and runs the loop of the inbox
  // (see drainInbox), which gives it to the session that takes what waits for the resident now, or begins one; its replies go out as plain
  // messages, since no owner message started its turn. Returns whether the inbox took it.
  toInbox(session: Topic, item: InboxItem, kind: string) {
    const b = this.keepForResident(session, item, kind);
    if (!b) return false;
    void this.drainInbox(b);
    return true;
  }

  // Puts item, which is for resident session session, into the inbox of its chat, whichever session it was meant for. The item is dropped,
  // with a line of kind, when the chat no longer has the resident, and when the inbox took it before. Returns the binding of the chat when
  // the inbox took it.
  keepForResident(session: Topic, item: InboxItem, kind: string) {
    const b = this.deps.store.data.bindings.find((x) => x.id === session.bindingId);
    if (!hasResident(b)) {
      this.deps.store.log(kind, `${session.agentName}：这个聊天已经没有常驻 Agent，要交给它的消息已丢弃`);
      return;
    }
    if (!this.receive(b, item)) {
      this.deps.store.log(kind, `${b.name}：要交给常驻 Agent 的消息已经收下过，没有再记一次`);
      return;
    }
    return b;
  }
}
