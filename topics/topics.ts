import type { DatabaseSync } from 'node:sqlite';
import { visibleTopics } from './storage.ts';
import { uuid, enqueue } from '../store/core.ts';
import { clip } from '../feishu/request-cards.ts';
import { notice } from '../feishu/message-cards.ts';
import { bareMention, isRootWithdrawn, messageUuid, supported, transient } from '../feishu/platform.ts';
import { titleOf } from '../feishu/attachments.ts';
import { readTimeoutMs } from '../feishu/thread-context.ts';
import { slash } from './commands.ts';
import {
  digestsRefused,
  membersOpenTopics,
  openToMembers,
  roleOf,
  senderOf,
  senderTag,
  takesDigests,
} from './access.ts';
import { agentNameOf } from './agent-name.ts';
import { brief } from './notices.ts';
import { draftsWaiting } from '../messages/messages.ts';
import { Reactions } from './reactions.ts';
import { Cot } from './cot.ts';
import { Attachments } from './attachments.ts';
import { ThreadContext, bareMentionText, bareMentionTitle } from './thread-context.ts';
import { RequestCards } from './request-cards.ts';
import { Adoption, inTopicAlready } from './adoption.ts';
import { AdoptedConversations } from './adopted-conversations.ts';
import { Chats } from './chats.ts';
import { ResidentSessions } from './resident-sessions.ts';
import { Lifecycle, idleExitMs, pendingOf, sameConsumer } from './lifecycle.ts';
import { TopicEvents, failedLine } from './topic-events.ts';
import { OutageNotices } from './outage-notices.ts';
import { sessionOf } from './topic-detail.ts';
import { taskWords } from './opened-topics.ts';
import { recordedInput, readInput, type Message, type Inbound, type TopicFields } from './inbound.ts';
import type { Store } from './storage.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { MachineAgents } from '../capabilities/machine-agents.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { Workspaces } from '../capabilities/workspaces.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type {
  Consumer,
  ExternalConsumer,
  FailureReason,
  Input,
  SessionInput,
  SessionEventType,
  SessionEvent,
  SessionState,
  SessionStatus,
} from '../sessions/session-types.ts';
import type { AskModel } from '../capabilities/model.ts';
import type { App, Binding, Person } from '../feishu/contracts.ts';
import type { Given, OpenedBy, SessionRef, Topic } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import type { Tasks } from '../tasks/task-core.ts';
import type { WaitingView } from '../tasks/waiting.ts';

// One Feishu topic = one session of the session layer at a time (see docs/topics.md): the people of the thread talk to its agent through the
// session's inbox, and what the session does comes back into the thread from the events that the topic reads (see TopicEvents). The topic
// keeps what is Feishu's and its own workspace; the agent, its process and its progress are the session layer's.

const unsupportedNotice = '暂不支持这类消息，目前只能转发文字、图片和文件';
// How long a notice that Feishu did not take waits before each further try (see notify): a busy moment passes within seconds, and the
// tries hold up the topic's queue.
const noticeRetryWaits = [2000, 5000];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// The tag of a message that the agent that asked a topic in a chat sends into it (see AgentTasks), and into a background ask (see
// asks/asks.ts). It is fixed text, so that no name of a person can pass for it.
export const askerTag = '[发起话题的 Agent]';
// The tag of a message that norn task ask --topic sends into a topic or a background ask that the sender did not ask (see
// AgentTasks.continueAsked): it names the title of the sender's own topic, since this target never opened that topic and the tag must not
// read as if it had.
export const otherAgentTag = (title: string) => `[来自话题「${title}」的 Agent]`;
// The tag of a message that the agent of a delegation sends with norn task ask --topic to the topic or the background ask that delegated
// the work to it (see AgentTasks.continueAsked): it names the background session of the delegation by its title and id, which the
// delegator knows from norn task delegate.
export const delegateeTag = ({ title, id }: { title: string; id: string }) =>
  `[你交办的会话「${title}」（ID ${id}）的 Agent]`;
const askerTagOf = (fromAsker: NonNullable<Message['fromAsker']>) => {
  if (fromAsker === true) return askerTag;
  return 'delegatee' in fromAsker ? delegateeTag(fromAsker.delegatee) : otherAgentTag(fromAsker.title);
};
// What norn task end tells the resident agent of a direct chat (see register).
const residentEndRefusal =
  '常驻 Agent 的会话不用结束任务：每天 04:00 会自动换新会话。这一件事做完了，直接回复所有者就行。';
// What norn task ref tells the resident agent of a direct chat (see register).
const residentRefRefusal =
  '常驻 Agent 不能挂链接：常驻 Agent 的任务不会结束，挂上的链接永远不会过期。要跟进一个外部对象，用 norn task open 另开话题，在那个话题里挂';
// The messages that msg replies to: the one it quotes and the root of its thread.
const repliedIds = (msg: Inbound) => [msg.replyToMessageId, msg.rootId].filter((id): id is string => Boolean(id));

// The label of the sessions of topics, and the name of the external consumer under which topic topicId reads its sessions and what other
// sessions hand it: the consumer that the topic names when its agent asks something of another session or follows another topic, so that
// what comes for it reaches whichever session the topic has then, or opens one (see Topics.handOff).
export const pluginLabel = 'topic';
const consumerPrefix = 'topic:';
export const topicConsumer = (topicId: string) => consumerPrefix + topicId;
// The topic or the background ask that consumer is, by its id, whether it is still there or not: the session of a background ask has the id
// of the ask. Nothing for an external consumer that is no topic.
export function sessionRefOf(consumer: Consumer): SessionRef | undefined {
  if ('session' in consumer) return { ask: consumer.session };
  if (!consumer.external.startsWith(consumerPrefix)) return undefined;
  return { topic: consumer.external.slice(consumerPrefix.length) };
}
// An ask can continue by the session ID, even when its topic has since changed sessions.
export const askRetryHint = (id: string) => `可以用 norn task ask --topic ${id} --text <内容> 再说一次。`;
export const topicLabels = (topicId: string) => ({ plugin: pluginLabel, topic: topicId });
// The input of a message of the thread, by its id, and the message of such an input, also of one that is given again (see againId).
export const messageInput = (messageId: string) => 'msg:' + messageId;
export const messageOfInput = (input: string) => (input.startsWith('msg:') ? firstId(input).slice(4) : undefined);
// The id under which the topic gives its session again an input that failed before it reached the agent (see Topics.inputsFailed): the
// session has the old one, and takes an id once. The ids of the topics plugin say nothing to anyone else.
function againId(id: string) {
  const counted = countedId.exec(id);
  return counted ? `${counted[1]}~${Number(counted[2]) + 1}` : `${id}~2`;
}
// The id that an input had before it was given again.
const firstId = (id: string) => countedId.exec(id)?.[1] ?? id;
const countedId = /^(.*)~(\d+)$/;
// Every event of its session goes to the topic but input: the topic knows what it gave its session, and the event of each input that the
// session took is for the console, which reads it from the session layer (see Sessions.events).
export const allEventTypes: SessionEventType[] = [
  'turn.started',
  'reply',
  'reply.confirmed',
  'tool',
  'request.opened',
  'request.closed',
  'stuck',
  'turn.ended',
  'failed',
  'ended',
  'suspended',
  'journal.rebound',
  'resume.failed',
  'renewed',
  'closed',
];

// The id of the session of topic t while the topic is open; one that ended keeps the id of its last session.
const openSession = (t: Topic) => (t.state === 'open' ? t.session : undefined);

// What topics ask of the session layer.
export type TopicSessions = Pick<
  Sessions,
  | 'open'
  | 'send'
  | 'subscribe'
  | 'consume'
  | 'forget'
  | 'configure'
  | 'close'
  | 'interrupt'
  | 'answer'
  | 'get'
  | 'standings'
  | 'waiting'
  | 'list'
  | 'caller'
  | 'renew'
  | 'withdraw'
  | 'settled'
  | 'replyAt'
  | 'finalReply'
  | 'machineWaits'
  | 'pause'
  | 'inputAcceptedAt'
  | 'hasReadOut'
>;

// What a delivery of a message carries besides the message: the reaction that marks it, added outside the queue (see Reactions.add), and the
// consumer that gets what comes of it, for the request of another agent (see AgentTasks.ask).
type Delivery = { reaction?: string; replyTo?: Consumer };

// What a topic that takes over the session of a run of a schedule gets (see takeOver): the title, the session, and the run's workspace: its
// id, the machine and the agent configuration of its agent, and the project, the branch and the directory that it was prepared with.
export type TakeOver = {
  title: string;
  session: string;
  workspace: Pick<Topic, 'machineId' | 'agentConfigId' | 'projectId' | 'branch' | 'cwd'> & { id: string };
};

// Where the agent of a topic works, as AgentKnowledge notes where what the agent writes comes from (see Topics.placeOf): the topic and its
// title, the project it works in, its chat by id and name, who opened it, and when a message of its thread came.
export type TopicPlace = {
  topic: string;
  title: string;
  project?: string;
  chatId?: string;
  chatName?: string;
  opener?: Person;
  messageTime: (messageId: string) => number | undefined;
};

export type TopicsDeps = Pick<
  Platforms,
  | 'reply'
  | 'quote'
  | 'send'
  | 'updateCard'
  | 'react'
  | 'unreact'
  | 'request'
  | 'download'
  | 'threadMessages'
  | 'replyChain'
  | 'message'
  | 'members'
> & {
  sessions: TopicSessions;
  agentSpecs: Pick<AgentSpecs, 'agentSpec' | 'startSpecOf' | 'removeWorkspace' | 'releaseWorkspace'>;
  // The record of the workspaces of the capability layer, where routing reserves the branch of a topic.
  workspaces: Pick<Workspaces, 'record' | 'reserve'>;
  files: Pick<MachineFiles, 'storeFile' | 'removeDirectory'>;
  agents: Pick<MachineAgents, 'list' | 'latestReply'>;
  tasks: Tasks;
  askModel: AskModel;
  machine: (id: string) => Machine;
  online: (m: Machine, kind?: string) => boolean;
  app: (id: string) => App;
  waiting: () => Promise<WaitingView>;
  findScheduleMessage?: (
    bindingId: string,
    messageIds: string[],
  ) => { scheduleId: string; messageId: string; text: string } | undefined;
  // The app whose owners hear of the work of a session that no topic holds, by its labels and id: a run of a schedule, or an ask (see
  // OutageNotices); none for one whose work is nobody's in Feishu.
  appOfSession?: (session: { session: string; labels: Record<string, string> }) => string | undefined;
  // What the agent of a topic is told besides the input that starts a turn, such as the todos of the owner that the topic is asked about;
  // nothing when there is nothing to tell. said is the message of the owner when the input is one. What it returns goes to the agent alone
  // (see note of SessionInput), and never into a turn for a member of the group.
  turnNote?: (topicId: string, said?: string) => string | undefined;
  // The link that opens the thread of topic t in Feishu, or nothing when Feishu does not say where it is.
  topicLink: (t: Topic) => Promise<string | undefined>;
  now?: () => number;
  threadTimeoutMs?: number;
  // Waits ms milliseconds before a notice is tried again (see notify); tests end it at once.
  wait?: (ms: number) => Promise<void>;
};

type TopicActivity =
  | { kind: 'closed' }
  | { kind: 'owner'; at: number; key: string }
  | { kind: 'turn'; event: Extract<SessionEvent, { type: 'turn.ended' }> }
  // Inputs that the agent will not answer (see FailureReason).
  | { kind: 'failed'; inputs: string[] };

// The topics of the bindings. The deps are kept as they are given, so that a test may replace one of them on the object it gave.
export class Topics {
  // Stage facts before saving the record. A replayed message never reaches the insertion callback.
  onOpening?: (topic: Topic, source?: Message['source']) => void;
  onClosing?: (topic: Topic) => void;
  onMessageRecorded?: (db: DatabaseSync, topic: Topic, msg: Message, at: number) => void;
  inputNote?: (topic: Topic, session: string, text: string, sender?: Message['sender']) => Promise<string | undefined>;

  onActivity?: (topicId: string, event: TopicActivity) => void | { retrying: true };
  #notifyActivity(t: Topic, event: TopicActivity) {
    try {
      return this.onActivity?.(t.id, event);
    } catch (e) {
      this.store.log('话题通知', t.id + ' ' + brief(e), 'error');
    }
  }

  readonly store: Store;
  readonly deps: TopicsDeps;
  readonly reactions: Reactions;
  readonly cot: Cot;
  readonly attachments: Attachments;
  readonly threadContext: ThreadContext;
  readonly requestCards: RequestCards;
  readonly adoption: Adoption;
  // The conversations of the agents that topics adopted, which outlive the topics, and what waits for them.
  readonly conversations: AdoptedConversations;
  // The chats of the bindings, as the commands of agents name and reach them.
  readonly chats: Chats;
  readonly residentSessions: ResidentSessions;
  readonly lifecycle: Lifecycle;
  readonly events: TopicEvents;
  readonly outageNotices: OutageNotices;
  // In memory: the queue of each topic, so that what is done for one topic never overlaps, and the readings of the topics' sessions, by
  // topic id (see follow).
  #queues = new Map<string, Promise<unknown>>();
  #readings = new Map<string, () => void>();
  // In memory: the work under way, which settled waits for.
  #pending = new Set<Promise<unknown>>();

  constructor(store: Store, deps: TopicsDeps) {
    this.store = store;
    this.deps = deps;
    this.reactions = new Reactions({
      store,
      app: (id) => this.deps.app(id),
      react: (...args) => this.deps.react(...args),
      unreact: (...args) => this.deps.unreact(...args),
      update: (t, fields) => this.update(t, fields),
    });
    this.cot = new Cot({
      store,
      app: (id) => this.deps.app(id),
      request: (...args) => this.deps.request(...args),
      update: (t, fields) => this.update(t, fields),
      dropReaction: (t, r) => this.reactions.drop(t, r),
      abandonWithdrawnRoot: (t) => this.lifecycle.abandonWithdrawnRoot(t),
    });
    this.attachments = new Attachments({
      store,
      download: (...args) => this.deps.download(...args),
      storeFile: (...args) => this.deps.files.storeFile(...args),
      removeDirectory: (...args) => this.deps.files.removeDirectory(...args),
      target: (t) => this.machineOf(t),
      directoryOf: (t) => this.directoryOf(t),
      update: (t, fields) => this.update(t, fields),
      notify: async (_a, t, text) => {
        await this.notify(t, text);
      },
    });
    this.threadContext = new ThreadContext({
      store,
      threadMessages: (...args) => this.deps.threadMessages(...args),
      replyChain: (...args) => this.deps.replyChain(...args),
      message: (...args) => this.deps.message(...args),
      members: (...args) => this.deps.members(...args),
      threadTimeoutMs: () => this.deps.threadTimeoutMs ?? readTimeoutMs,
      attach: (a, t, msg) => this.attachments.attach(a, t, msg),
      update: (t, fields) => this.update(t, fields),
    });
    this.requestCards = new RequestCards({
      store,
      sessions: this.deps.sessions,
      app: (id) => this.deps.app(id),
      post: (t, content) => this.post(t, content),
      updateCard: (...args) => this.deps.updateCard(...args),
      update: (t, fields) => this.update(t, fields),
      queue: (t, task) => this.queue(t, task),
    });
    this.lifecycle = new Lifecycle({ store, topics: this });
    this.adoption = new Adoption({ store, topics: this });
    this.conversations = new AdoptedConversations({ store, topics: this });
    this.chats = new Chats(store);
    this.residentSessions = new ResidentSessions({ store, topics: this });
    this.events = new TopicEvents({ store, topics: this });
    this.outageNotices = new OutageNotices(store, {
      sessions: {
        machineWaits: () => this.deps.sessions.machineWaits(),
        pause: (machine) => this.deps.sessions.pause(machine),
      },
      starts: () =>
        visibleTopics(this.store.data).flatMap((t) =>
          t.state === 'starting' && t.startWait ? [{ appId: t.appId, wait: t.startWait }] : [],
        ),
      appOf: (session) => this.appOf(session.labels) ?? this.deps.appOfSession?.(session),
      app: (id) => this.deps.app(id),
      send: (...args) => this.deps.send(...args),
      updateCard: (...args) => this.deps.updateCard(...args),
      now: () => this.now(),
    });
  }

  get tasks() {
    return this.deps.tasks;
  }

  get sessions() {
    return this.deps.sessions;
  }

  now() {
    return (this.deps.now ?? Date.now)();
  }

  // Goes on from the records: the messages that the topics were giving their sessions as the control plane stopped are where they belong (see
  // settleUnread), and every topic reads under its consumer again, also one without a session, for which what other sessions hand it may
  // wait (see handOff); those that follow each open topic follow its session; it starts again the topics that were starting, a topic
  // whose takeover of an agent was cut off goes on with it (see Adoption.start), and the residents whose day is over renew (see
  // ResidentSessions.start). Resolves once that is done; what fails is logged.
  async start() {
    for (const t of visibleTopics(this.store.data)) {
      this.#settleUnread(t);
      this.follow(t);
    }
    await this.lifecycle.start();
    await this.adoption.start();
    await this.residentSessions.start();
  }

  // Stops reading the sessions of the topics. Work under way is left as it is.
  stop() {
    for (const stop of this.#readings.values()) stop();
    this.#readings.clear();
  }

  // Every 10 seconds (see server.ts): starts again the topics whose start waits for a machine, goes on with the takeovers of agents that have
  // steps left (see Adoption.tick), gives the agents what could not be given to them before (see giveLeft), tells the owner what waits in ended topics (see AdoptedConversations.tick), posts again the request cards that Feishu refused, renews the residents whose time came (see
  // ResidentSessions.tick), and tells the owners what the machines do (see OutageNotices). Never rejects.
  async tick() {
    await this.lifecycle.tick();
    this.adoption.tick();
    this.#giveLeft();
    this.conversations.tick();
    await this.requestCards.postAgain();
    await this.residentSessions.tick();
    await this.outageNotices.tick();
  }

  // Reads the sessions of topic t under its consumer, unless it does already; each event is handled in the topic's queue (see TopicEvents).
  follow(t: Topic) {
    if (this.#readings.has(t.id)) return;
    const stop = this.deps.sessions.consume(topicConsumer(t.id), (event) =>
      this.queue(t, () => this.events.handle(t, event)),
    );
    this.#readings.set(t.id, stop);
  }

  // Lets topic t read session, a session of its own: it subscribes to every event of the session and reads it (see follow).
  async readSession(t: Topic, session: string) {
    await this.deps.sessions.subscribe(session, { external: topicConsumer(t.id) }, allEventTypes);
    this.follow(t);
  }

  // Stops reading the sessions of topic t for good: its consumer goes, with what it had not read.
  async unfollow(t: Topic) {
    this.#readings.get(t.id)?.();
    this.#readings.delete(t.id);
    await this.deps.sessions.forget(topicConsumer(t.id));
  }

  // A routed message. Never rejects: failures end up as topic states, notices in the thread or error logs.
  async handle(a: App, b: Binding, msg: Inbound) {
    // A binding that requires the mention drops every message without it, in a topic thread and its commands too, as if it never came.
    if (b.requireMention && !msg.mentionedBot) return;
    return this.take(a, b, msg, b.chatType === 'p2p' ? this.draftCardTopic(a, msg) : undefined);
  }

  // A message of an owner in a direct chat of app a that has no binding (see Platforms.receiveFromPerson). A reply to a draft card there, or
  // to a notice about a schedule of a topic, goes to the topic of that card or notice, and true is returned.
  // Anything else is not for the topics, and false is returned, so that the chat is asked for a binding as before.
  handleUnbound(a: App, msg: NormalizedMessage): boolean {
    if (msg.chatType !== 'p2p') return false;
    const t = this.draftCardTopic(a, msg) ?? this.noticeTopic(a, msg);
    const b = t && this.store.data.bindings.find((x) => x.id === t.bindingId);
    if (!t || !b) return false;
    void this.take(a, b, msg, t).catch((e) => this.store.log('消息投递', `${a.name}：${brief(e)}`, 'error'));
    return true;
  }

  // Message msg of binding b, or, when the owner replied to a card of topic drafted in a direct chat (see draftCardTopic and handleUnbound),
  // of that topic.
  async take(a: App, b: Binding, msg: Inbound, drafted?: Topic) {
    const sender = senderOf(a, msg);
    if (sender) msg = { ...msg, sender };
    if (!drafted && this.opensForbiddenTopic(b, msg)) return;
    if (!supported(msg)) return this.unsupported(a, b, msg);
    // The agent is not given an empty message: a bare mention is a request to look at the thread, which the stand-in says.
    const bare = bareMention(msg);
    if (bare) msg = { ...msg, content: bareMentionText, source: 'bridge' };
    // The commands decide about topics and agents, which only an owner does.
    if (sender && !sender.owner && [slash.adopt, slash.release, slash.stop].includes(msg.content.trim())) {
      this.store.log(
        '话题命令',
        `${b.name}：忽略了${roleOf(sender)} ${sender.name ?? sender.id} 的 ${msg.content.trim()}，命令只有所有者可以用`,
      );
      return;
    }
    const place = this.topicPlace(b, msg);
    const { rootId } = place;
    const t = drafted ?? this.workTopic(b, rootId);
    // A reply to a draft card is the owner talking in the topic of the draft, whose binding may be another chat's.
    if (drafted) b = this.store.data.bindings.find((x) => x.id === drafted.bindingId) ?? b;
    if (this.residentSessions.goesToResident(b, msg, t)) return this.residentSessions.handle(a, b, msg);
    // A message in a thread has earlier messages of the thread that its agent may not have seen.
    if (place.inThread && !drafted) msg = { ...msg, inThread: true };
    if (!msg.messageId || t?.messageIds.includes(msg.messageId)) return;
    const text = msg.content.trim();
    if (!t) return this.open(a, b, msg, { place, bare });
    // At most once: the id is on disk before anything is done with the message, and a message seen before is dropped. So is whether a
    // member sent it, before its agent can have it (see actingMember).
    t.messageIds = [...t.messageIds, msg.messageId].slice(-50);
    if (sender && !sender.owner)
      t.memberMessages = [...(t.memberMessages ?? []), { messageId: msg.messageId, sender }].slice(-50);
    this.store.save();
    if (t.adopted && t.state === 'open' && text === slash.release)
      return this.queue(t, () => this.adoption.release(a, b, t)).catch((e) =>
        this.store.log('话题接管', `${b.name}：${brief(e)}`, 'error'),
      );
    if (t.state === 'open' && text === slash.stop) return this.lifecycle.stop(t);
    // The commands mean nothing to a topic without a session.
    if (t.state !== 'open' && [slash.stop, slash.release].includes(text)) return;
    return this.deliver(a, b, t, msg, { reaction: msg.messageId });
  }

  // Whether message msg of binding b would open a topic that its sender may not open: no topic holds it, and the group lets only the owners
  // open topics (see membersOpenTopics) while someone else sent it. take drops it without a word, before even the notice for a kind that
  // Bridge cannot forward, as a chat for the owners only drops every message of anyone else (see Platforms.toTopics).
  opensForbiddenTopic(b: Binding, msg: Inbound) {
    if (!msg.sender || msg.sender.owner || membersOpenTopics(b)) return false;
    return !this.workTopic(b, this.topicPlace(b, msg).rootId);
  }

  // Message msg of binding b, in place, which no topic has: a command of the chat, or the first message of a new topic.
  open(a: App, b: Binding, msg: Inbound, { place, bare }: { place: ReturnType<Topics['topicPlace']>; bare: boolean }) {
    const { rootId } = place;
    const text = msg.content.trim();
    // A command in the message that would be the root of its topic is a command of the chat; in a topic's thread it is a message like any
    // other.
    const isRoot = rootId === msg.messageId;
    if (isRoot && text === slash.adopt) return this.adoption.offer(a, b, msg);
    if (isRoot && text === slash.stop) return this.lifecycle.stopChat(a, b, msg);
    const replied = [msg.rootId, msg.replyToMessageId].filter((x): x is string => Boolean(x));
    const sent = replied.length ? this.deps.findScheduleMessage?.(b.id, replied) : undefined;
    const withContext: Message = sent
      ? {
          ...msg,
          contextMessageId: sent.messageId,
          context:
            `[上下文：以下是此前定时任务（${sent.scheduleId.slice(0, 8)}）以机器人身份在聊天里发出的消息，下面有人在这条消息的话题里回复了]\n` +
            clip(sent.text, 4000),
        }
      : msg;
    const opened: Message = place.chainRoot
      ? { ...withContext, inReplyChain: { rootId: place.chainRoot, before: msg.createTime } }
      : withContext;
    // The topic is recorded before anything is awaited (see begin), so a bare mention opens it under the fixed title, and the root post names
    // it when it has been read.
    const title = bare ? bareMentionTitle : titleOf(msg);
    const { topic, delivered } = this.begin(a, b, rootId, { title, msg: opened, reaction: msg.messageId });
    if (bare) void this.threadContext.nameFromRoot(a, b, topic, place.chainRoot ?? rootId);
    return delivered;
  }

  // Where message msg of binding b belongs, the one place that decides which message is the root of its topic: rootId, and whether the
  // message is in a thread that has messages before it (inThread, see Message). In a direct chat, and in a Feishu thread, the root is the one
  // that Feishu names, and a message without one is its own root. A quote reply in the main flow of a group, which has the root of its chain
  // as rootId and no threadId, goes on in the topic that the root of its chain or the message it quotes is the root of, and otherwise it is
  // the root of a new topic; chainRoot is then the root of the chain it quotes, which the topic is given as context (see ThreadContext.chain).
  topicPlace(b: Binding, msg: Inbound): { rootId: string; inThread: boolean; chainRoot?: string } {
    const named = msg.rootId || msg.messageId;
    if (b.chatType === 'p2p' || msg.threadId) return { rootId: named, inThread: Boolean(msg.rootId) };
    const quoted = [msg.rootId, msg.replyToMessageId].filter((id): id is string => Boolean(id));
    const joined = quoted.find((id) => this.workTopic(b, id));
    if (joined) return { rootId: joined, inThread: true };
    return { rootId: msg.messageId, inThread: false, chainRoot: msg.rootId };
  }

  // The topic of binding b whose thread has root rootId: a work topic, since the resident agent of a direct chat has no thread of its own.
  workTopic(b: Binding, rootId: string) {
    return visibleTopics(this.store.data).find(
      (x) => x.bindingId === b.id && x.rootId === rootId && !this.store.residents.has(x.id),
    );
  }

  // The topic of app a one of whose draft cards, or a copy of it, is the message that msg replies to in a direct chat of an owner (see
  // Messages.post); undefined for any other message.
  draftCardTopic(a: App, msg: Inbound): Topic | undefined {
    const id = this.store.draftTopic(a.id, repliedIds(msg));
    return id ? this.find(id) : undefined;
  }
  async postFor(id: string, content: { card: object }) {
    const t = this.find(id);
    if (!t) throw Error('话题不存在');
    return this.post(t, content);
  }
  // What became of a draft of topic id, for its agent. A topic without an open session has nobody to tell, and is not started again for it;
  // for one that adopted an agent it waits for the conversation, as anything that comes for it does (see relay).
  async tellDraft(id: string, input: Input) {
    const t = this.find(id);
    if (!t) return;
    if (this.store.residents.has(t.id)) {
      const binding = this.store.data.bindings.find((b) => b.id === t.bindingId);
      if (binding) await this.residentSessions.tell(binding, input);
    } else if (t.adopted) await this.queue(t, () => this.relay(t, input));
    else if (t.state === 'open') await this.tell(t, input);
  }
  noticeTopic(a: App, msg: Inbound): Topic | undefined {
    const id = this.store.noticeTopic(a.id, repliedIds(msg));
    return id ? this.find(id) : undefined;
  }

  // Opens a topic of binding b whose root is message rootId and gives its agent message msg (see deliver): the one way into a new topic, for
  // a person's message, an agent's norn task open or ask and a caller of the API alike. The record is on disk before the first await, so
  // messages arriving meanwhile join this topic. fields are what the topic gets besides, such as who opened it. Returns {topic, delivered}:
  // the record, and what deliver resolves to.
  begin(
    a: App,
    b: Binding,
    rootId: string,
    { title, msg, reaction, replyTo, fields }: { title: string; msg: Message; fields?: TopicFields } & Delivery,
  ) {
    const topic = this.newTopic(a, b, rootId, { title, msg, fields });
    return { topic, delivered: this.deliver(a, b, topic, msg, { reaction, replyTo }) };
  }

  // The record of a new topic of binding b whose root is message rootId, titled title, with fields, on disk with its task: starting, without a
  // session until its start opens one (see Lifecycle.start). msg is the message that opens it, which it holds.
  newTopic(
    a: App,
    b: Binding,
    rootId: string,
    {
      title,
      msg,
      fields,
      initialize,
    }: { title: string; msg?: Message; fields?: TopicFields; initialize?: (topicId: string) => void },
  ) {
    const t: Topic = {
      id: uuid(),
      bindingId: b.id,
      appId: a.id,
      chatId: b.chatId,
      rootId,
      ...(b.defaultProjectId && { projectId: b.defaultProjectId }),
      title,
      state: 'starting',
      error: '',
      messageIds: msg ? [msg.messageId] : [],
      ...(msg?.sender && !msg.sender.owner && { memberMessages: [{ messageId: msg.messageId, sender: msg.sender }] }),
      reactions: [],
      cards: [],
      ...(msg && {
        task: { messageId: msg.messageId, content: msg.content, ...(msg.resources && { resources: msg.resources }) },
      }),
      ...(msg?.sender && { opener: msg.sender }),
      // A topic that a message in a thread opens gets that thread from its start; any other topic only what comes after it.
      ...(msg?.inThread && { contextAt: 0 }),
      ...fields,
      createdAt: this.now(),
    };
    this.store.data.topics.push(t);
    this.onOpening?.(t, msg?.source);
    initialize?.(t.id);
    this.task(t);
    return t;
  }

  // Gives message msg to the agent of topic t, in the topic's queue (see take). reaction is the id of the message of a person that marks it,
  // added right away, not behind the queue. Resolves once the message is in the session's inbox, waits for the topic's start, or was turned
  // away with a notice. Never rejects.
  deliver(a: App, b: Binding, t: Topic, msg: Message, { reaction, replyTo }: Delivery = {}) {
    const reacted = reaction ? this.reactions.add(a, t, reaction) : undefined;
    return this.queue(t, async () => {
      await reacted;
      await this.takeMessage(a, b, t, msg, replyTo);
    }).catch((e) => this.store.log('消息投递', `${a.name} → ${b.name}：${brief(e)}`, 'error'));
  }

  // In the queue of topic t: what message msg meets. An open topic gives it to its session; a starting one keeps it until its session is
  // open; one that failed starts again, and one that ended opens a new session on its conversation, both with it (see Lifecycle.restart). A
  // topic that waits for an agent to adopt asks for the choice. One that adopted an agent and ended keeps the message of an owner until the
  // conversation of the agent is adopted again (see AdoptedConversations), unless the owner ended it with /release, which said that its
  // thread gives the agent no more. Any other topic that cannot start again takes nothing.
  async takeMessage(a: App, b: Binding, t: Topic, msg: Message, replyTo?: Consumer) {
    if (t.going) return this.reactions.dropOf(t, msg.messageId);
    if (t.state === 'choosing') {
      await this.reactions.dropOf(t, msg.messageId);
      return this.notify(t, '请先在上面的卡片中选择要接管的 Agent');
    }
    if (t.state === 'open') return this.sendMessage(a, b, t, msg, replyTo);
    if (t.state === 'starting') return this.lifecycle.keep(t, msg, replyTo);
    if (this.lifecycle.restarts(t)) return this.lifecycle.restart(t, msg, replyTo);
    if (!this.conversations.waits(t) || t.adopted!.released) return this.reactions.dropOf(t, msg.messageId);
    if (!this.#outlives(t, msg)) return this.reactions.dropOf(t, msg.messageId);
    this.#keepWaiting(t, msg, replyTo);
  }

  // Whether message msg of topic t, which its session never gave the agent, waits for the next session. The next session of an adopted topic
  // may be days away, and only the owner decides that there is one: there only the messages of an owner wait.
  #outlives(t: Topic, msg: Message) {
    return !t.adopted || Boolean(msg.sender?.owner);
  }

  // In the queue of open topic t: puts message msg into its session's inbox, with its attachments stored and the messages of the thread that
  // its agent has not seen in front (see promptOf). It goes to the agent at once, into the turn under way when the agent works, as typing
  // into its terminal does (see Sessions.send). The message is an input of the topic's task first (see record). A session that closed before the topic read its close does not take it: the message waits in
  // pending, with its reaction, for the next session, which the topic opens once it reads the close (see TopicEvents), and the promise
  // resolves to false, since that session takes nothing more (see keepWaiting). One that the session does not take for any other reason gets
  // a notice that asks to send it again; what the session layer said goes to the log alone. An adopted topic keeps the message of an owner
  // until a turn took it (see Topic.unread), since its session ends with an agent that Bridge cannot start again, and drops any other that a
  // closed session does not take (see outlives).
  async sendMessage(a: App, b: Binding, t: Topic, msg: Message, replyTo?: Consumer) {
    this.record(t, msg);
    const { text, seenUntil } = await this.promptOf(a, b, t, msg);
    const id = messageInput(msg.messageId);
    const note = await this.#noteFor(t, { id, text }, msg);
    if (t.adopted && this.#outlives(t, msg)) this.#keepUnread(t, msg, replyTo);
    try {
      await this.deps.sessions.send(t.session!, { id, text, ...(note && { note }) }, replyTo && { replyTo });
    } catch (e) {
      this.#forgetUnread(t, [id]);
      this.store.log('消息投递', `${a.name} → ${b.name}：${brief(e)}`, 'error');
      if (e.code === 'closed') {
        if (this.#outlives(t, msg)) this.#keepWaiting(t, msg, replyTo);
        return false;
      }
      await this.reactions.dropOf(t, msg.messageId);
      await this.notify(t, failedLine(t, 'not_delivered'));
      return true;
    }
    this.store.log('消息投递', `${a.name} → ${b.name}：已交给 ${agentNameOf(t)}`);
    // Messages posted for another agent also have ids. Only a person in the thread expects a reply here.
    const awaited = msg.sender && !msg.sender.bot && !this.store.residents.has(t.id);
    if (awaited) this.update(t, { awaitingReply: [...(t.awaitingReply ?? []), id] });
    if (seenUntil && seenUntil > (t.contextAt ?? t.createdAt)) this.update(t, { contextAt: seenUntil });
    if (this.store.residents.has(t.id)) {
      if (text.startsWith('/')) this.update(t, { residentCommands: [...(t.residentCommands ?? []), id] });
      await this.residentSessions.sent(t, msg.messageId);
    }
    // A message that joins the turn under way starts no turn of its own, so no start of a turn opens its COT.
    if (awaited) await this.openWaitingCot(t, { message: id });
    return true;
  }

  // What the agent of open topic t is told besides input (see turnNote of TopicsDeps), which is message msg when it came as one: nothing
  // unless input starts a turn that is for the owner, and nothing beside a command, which the agent takes only on its own.
  async #noteFor(t: Topic, input: SessionInput, msg?: Message) {
    if ((!this.deps.turnNote && !this.inputNote) || input.text.startsWith('/')) return undefined;
    const state = await this.sessionOf(t);
    if (!state || state.turn || state.status === 'working' || state.current.length || state.queued.length)
      return undefined;
    try {
      const own =
        this.openedByOwner(t) && msg?.sender?.owner !== false ? this.deps.turnNote?.(t.id, msg?.content) : undefined;
      const note = await this.inputNote?.(t, state.session, msg?.content ?? input.text, msg?.sender);
      return [own, note].filter(Boolean).join('\n') || undefined;
    } catch (e) {
      // The input matters more than what goes with it.
      this.store.log('消息投递', `${agentNameOf(t)}：没有附上要告诉 Agent 的内容，${brief(e)}`, 'error');
      return undefined;
    }
  }

  // Opens a COT in topic t under a message of a person that waits for a reply, unless one is open: under the one with input message, or
  // without one under the one that has waited longest. The turn that the agent works on shows how it goes there, also a turn that the
  // message did not start. The session must say that a turn is under way, whatever the caller has just read: the topic may be behind, and
  // the session also works while a text is typed whose turn has not started. A message that the session no longer holds gets none, since no
  // end of a turn would close that COT. message gets none either while another message of the turn under way still has its reaction, which
  // stands for one that never had a COT, as when the topic has yet to read the start of its turn, which opens it there. The reaction can
  // mislead, as when Feishu refused the COT of that message, or after /stop with several messages that followed: message then gets none here.
  async openWaitingCot(t: Topic, { message }: { message?: string } = {}) {
    if (t.cot || !t.awaitingReply) return;
    const state = await this.sessionOf(t);
    if (!state || state.status !== 'working' || !state.turn) return;
    const unshown = (id: string) => t.reactions.some((r) => r.messageId === messageOfInput(id));
    if (
      message !== undefined &&
      state.current.some((id) => id !== message && t.awaitingReply?.includes(id) && unshown(id))
    )
      return;
    const held = new Set([...state.current, ...state.queued]);
    const input = t.awaitingReply.find((id) => held.has(id) && (message === undefined || id === message));
    const origin = input && messageOfInput(input);
    if (origin) await this.cot.open(t, origin);
  }

  // The input of the message under which the COT of topic t is open, while that message waits for a reply.
  cotInput(t: Topic) {
    const input = t.cot && messageInput(t.cot.origin);
    return input && t.awaitingReply?.includes(input) ? input : undefined;
  }

  // Settle just these inputs and return the last message from a person among them. Queued messages still expect a reply.
  settleReplies(t: Topic, inputs: string[]) {
    if (!t.awaitingReply) return;
    const last = t.awaitingReply.findLast((id) => inputs.includes(id));
    if (!last) return;
    const remaining = t.awaitingReply.filter((id) => !inputs.includes(id));
    this.update(t, { awaitingReply: remaining.length ? remaining : undefined });
    return messageOfInput(last);
  }

  // Keeps message msg of topic t in pending for the next session of the topic, since its session closed (see sendMessage). A message that
  // waits there already, as the first of those that Lifecycle.flush gives, keeps its place; any other came after those that wait, and goes
  // behind them: they reach the next session in the order in which they came.
  #keepWaiting(t: Topic, msg: Message, replyTo?: Consumer) {
    if (t.pending?.some((p) => p.messageId === msg.messageId)) return;
    this.update(t, { pending: [...(t.pending ?? []), pendingOf(msg, replyTo)] });
  }

  // Keeps message msg, which the session of topic t is about to get, until a turn took it (see Topic.unread).
  #keepUnread(t: Topic, msg: Message, replyTo?: Consumer) {
    const others = (t.unread ?? []).filter((m) => m.messageId !== msg.messageId);
    this.update(t, { unread: [...others, { ...pendingOf(msg, replyTo), readUntil: t.contextAt ?? t.createdAt }] });
  }

  #forgetUnread(t: Topic, inputs: string[]) {
    if (!t.unread) return;
    const unread = t.unread.filter((m) => !inputs.includes(messageInput(m.messageId)));
    if (unread.length === t.unread.length) return;
    if (unread.length) t.unread = unread;
    else delete t.unread;
    this.store.save();
  }

  // At the start of the topics, before topic t reads any event: the control plane may have stopped after the topic recorded that its session
  // gets a message (see unread) and before the session had it, or before the message left those that wait. The inbox of the session tells
  // the two apart. A message that is not in it waits again. One that is in it waits no more, since the events of the session, which the
  // topic is about to read, say what became of it.
  #settleUnread(t: Topic) {
    const given = (t.unread ?? []).map((m) => messageInput(m.messageId));
    if (!given.length) return;
    const had = given.filter((id) => t.session && this.deps.sessions.inputAcceptedAt(t.session, id));
    const lost = given.filter((id) => !had.includes(id));
    if (t.pending) this.update(t, { pending: t.pending.filter((m) => !had.includes(messageInput(m.messageId))) });
    this.#waitAgain(t, lost);
    this.#forgetUnread(t, lost);
  }

  // The messages among inputs that the closed session of topic t never gave its agent wait for the next session, before those that came
  // after them, and the agent has read the thread only as far as before the first of them.
  #waitAgain(t: Topic, inputs: string[]) {
    const back = (t.unread ?? []).filter((m) => inputs.includes(messageInput(m.messageId)));
    if (!back.length) return;
    const later = (t.pending ?? []).filter((m) => !back.some((x) => x.messageId === m.messageId));
    this.update(t, { pending: [...back.map(({ readUntil: _, ...m }) => m), ...later], contextAt: back[0].readUntil });
  }

  // The text that the agent of topic t gets for message msg: the context that the message carries, the messages of the thread that the agent
  // has not seen (for a message in a thread) or the chain that it quotes, and the message itself with its sender (see signed), its images and
  // files stored in the topic's directory first (see Attachments.attach). seenUntil is how far the thread was read.
  async promptOf(a: App, b: Binding, t: Topic, msg: Message) {
    const signed = this.signed(b, msg, await this.attachments.attach(a, t, msg));
    const thread = msg.inThread ? await this.threadContext.thread(a, b, t, msg) : undefined;
    const chain = msg.inReplyChain ? await this.threadContext.chain(a, b, t, msg) : undefined;
    const text = [msg.context, thread?.text, chain, signed].filter(Boolean).join('\n\n');
    return { text, seenUntil: thread?.seenUntil };
  }

  // Gives input to the open session of topic t, which gives it to the agent at once, also into a turn under way, as everything does (a
  // draft's result, a digest). given marks a digest (see Topic.given), which is on disk before the session has the input:
  // it is what lets the digest be taken back (see ApiDigests.accessChanged). An input whose id the session had before changes nothing. A topic without an open session rejects with topic_not_open: what Bridge tells it is not
  // worth starting its agent again for. A digest for a topic that may not get one any more, whose binding opened to its members since the
  // caller looked, rejects with topic_open_to_members (see digestWithheld). Resolves to whether the input is new (see Sessions.send).
  tell(t: Topic, input: Input, given?: Given) {
    return this.queue(t, async () => {
      const session = this.#openSession(t);
      if (this.#digestWithheld(t, given)) throw Object.assign(Error(digestsRefused), { code: 'topic_open_to_members' });
      const had = Boolean(t.given?.[input.id]);
      if (given) this.#keepGiven(t, input.id, given);
      let added: boolean;
      try {
        added = await this.deps.sessions.send(session, input);
      } catch (e) {
        if (!had) this.forgetGiven(t, [input.id]);
        throw e;
      }
      if (!added && !had) this.forgetGiven(t, [input.id]);
      return added;
    });
  }

  // Gives msg, the task of a run of a schedule into topic t whose card msg is (see Schedules.into), to its agent as what another session
  // hands it (see relay): it reaches the agent at once, and a topic that ended or whose start failed opens again for it, as for a
  // message. Like a message of the thread, it is an input of the topic's task, which opens a task that ended again (see record), so that what
  // the agent replies to it reaches the thread. A topic that takes no input (see takesInput) rejects with topic_not_open.
  promptRun(t: Topic, msg: Message) {
    return this.queue(t, async () => {
      if (!this.takesInput(t))
        throw Object.assign(Error(`话题「${t.title}」现在不能接收消息`), { code: 'topic_not_open' });
      this.record(t, { ...msg, source: 'schedule' });
      await this.relay(t, { id: messageInput(msg.messageId), text: msg.content }, { startAgain: true });
    });
  }

  // Whether topic t takes what is given to its agent now: an open or starting one does, and one that failed or ended when Bridge can start
  // it again (see Lifecycle.restarts). A topic that is going takes nothing.
  // The app that posts in the thread of topic t and its chat, as another agent's message to t goes there (see AgentTasks.continueAsked).
  // Throws with what to tell that agent when t takes no message from another agent: the session of the resident agent, which is the
  // owner's conversation with it; a topic whose chat is gone or disabled; one that adopted an agent that runs in a terminal; and one whose
  // agent ended and that Bridge cannot start again.
  receiving(t: Topic): { app: App; chat: Binding } {
    if (this.store.residents.has(t.id))
      throw Error('常驻 Agent 的会话不能作为目标：它是所有者和它自己的会话，不能当作话题去问');
    const chat = this.chats.of(t);
    if (!chat || !chat.enabled) throw Error(`话题「${t.title}」所在的聊天已经不存在或已停用，不能接着问`);
    if (t.adopted) throw Error(`话题「${t.title}」是接管了已有 Agent 的话题，不能接着问`);
    if (!this.takesInput(t))
      throw Error(`话题「${t.title}」现在不能接收消息：它的 Agent 已经结束，Bridge 也不能再启动它`);
    return { app: this.deps.app(t.appId), chat };
  }

  takesInput(t: Topic) {
    if (t.going) return false;
    return t.state === 'open' || t.state === 'starting' || this.lifecycle.restarts(t);
  }

  // The topic whose consumer consumer is (see topicConsumer), while its binding is there; nothing for any other consumer.
  topicOfConsumer(consumer: Consumer) {
    const ref = sessionRefOf(consumer);
    return ref && 'topic' in ref ? this.find(ref.topic) : undefined;
  }

  // Hands input to the agent of the topic whose consumer consumer is (see topicConsumer), in the queue of that topic (see relay); the thread
  // says nothing of it. takes says, in the queue just before, whether the topic still takes it, for a caller whose input is only for a topic
  // in some state that what runs before it in the queue may change, such as an event on a link that the task of the topic holds (see
  // AgentRefs.deliver). Resolves to whether its agent gets it, now or once the topic can give it; never rejects.
  async handOff(consumer: ExternalConsumer, input: SessionInput, takes: (t: Topic) => boolean = () => true) {
    const t = this.topicOfConsumer(consumer);
    if (!t) {
      this.store.log('话题转交', `${consumer.external} 不是任何话题，没有转交`, 'error');
      return false;
    }
    return this.queue(t, () => (takes(t) ? this.relay(t, input) : false)).catch((e) => {
      this.store.log('话题转交', `${agentNameOf(t)}：没有转交，${brief(e)}`, 'error');
      return this.#carries(t, input.id);
    });
  }

  // In the queue of topic t: gives input, which another session or Bridge hands to its agent, to its open session through its carry, which
  // gives it to the agent at once (see giveCarried). While the topic has no open session, input waits in its carry for the next one (see
  // Lifecycle.handOn), and a topic that ended and that Bridge can start again opens again for it (see Lifecycle.reopen): what is handed to a
  // topic outlives its sessions. A topic whose start failed keeps input without trying again, so that a topic that cannot start does not
  // try, and say so, for each thing that other sessions hand it; a message of its thread starts it again (see Lifecycle.restart), and so
  // does input with startAgain, which is as good as one (see promptRun). The resident gets it as what Bridge tells it (see ResidentSessions.tell).
  // A topic that adopted an agent and ended keeps input until the conversation of the agent is adopted again (see AdoptedConversations). What
  // a session of its had before leaves the carry again (see dropHad): input is on disk before the sessions are asked, so that a question that
  // fails loses nothing, and the topic gives it later (see giveLeft). A topic that is going, one of before the projects that ended, one whose
  // root message was withdrawn, and one that waits for an agent to adopt, take nothing, which is logged. Resolves to whether the agent of
  // the topic gets it.
  async relay(t: Topic, input: SessionInput, { startAgain = false } = {}) {
    if (t.going) return false;
    if (this.store.residents.has(t.id)) return this.#tellResident(t, input);
    if (t.state === 'open' || t.state === 'starting' || this.conversations.waits(t)) {
      this.#carry(t, input);
      try {
        if (t.state === 'open') await this.giveCarried(t);
        else await this.#dropHad(t);
      } catch (e) {
        if (!t.adopted) throw e;
        this.#leftInCarry(t, e);
      }
      return true;
    }
    if (!this.lifecycle.restarts(t)) {
      this.store.log('话题转交', `${agentNameOf(t)}：话题不能再启动，没有交给 Agent`);
      return false;
    }
    this.#carry(t, input);
    if (t.state === 'closed' || startAgain) this.lifecycle.reopen(t);
    return true;
  }

  // In the queue of topic t: when it adopted an agent, what waits in its carry and a session of its had before leaves it (see hadBefore). An
  // input that the topic gives again waits there under an id that no session had yet (see inputsFailed), and stays.
  async #dropHad(t: Topic) {
    if (!t.adopted) return;
    for (const { id } of t.carry ?? []) if (await this.#hadBefore(t, id)) this.#uncarry(t, [id]);
  }

  // Whether a session of topic t, of the present one and those that ended, had input id in its inbox, also under an id under which the topic
  // gave it again (see againId): the agent took it, or the topic keeps it for the next session. A session takes an id once, but each
  // adoption of a conversation is a new session on it, and all of them are one agent.
  async #hadBefore(t: Topic, id: string) {
    const sessions = await this.deps.sessions.list({ labels: topicLabels(t.id) });
    const ids = [id];
    // The topic gives an input again at most once for each session that closed with it.
    for (let i = 0; i < sessions.length; i++) ids.push(againId(ids.at(-1)!));
    return sessions.some((s) => ids.some((x) => this.deps.sessions.inputAcceptedAt(s.session, x)));
  }

  // Gives input to the resident of topic t, as what Bridge tells it (see ResidentSessions.tell), outside the queue of t, which that takes
  // in its turn.
  #tellResident(t: Topic, input: Input) {
    const b = this.store.data.bindings.find((x) => x.id === t.bindingId);
    if (!b) return false;
    void this.track(this.residentSessions.tell(b, input)).catch((e) =>
      this.store.log('话题转交', `${agentNameOf(t)}：${brief(e)}`, 'error'),
    );
    return true;
  }

  // Gives the agents of the open topics that adopted one what still waits in the carry of the topic, since the session layer failed as it was
  // to be given (see giveCarried). The takeover of an agent gives what waited for it itself (see Adoption). In a topic whose agent Bridge
  // starts, carry holds what a start that failed left, which waits for the next turn (see inputsFailed).
  #giveLeft() {
    for (const t of visibleTopics(this.store.data)) {
      if (!t.adopted || t.state !== 'open' || t.takeover || !t.carry?.length) continue;
      void this.queue(t, () => this.giveCarried(t)).catch((e) => this.#leftInCarry(t, e));
    }
  }

  // Logs that the session layer failed with e, so that what waits in the carry of adopted topic t is given later (see giveLeft).
  #leftInCarry(t: Topic, e: Error) {
    this.store.log('话题转交', `${agentNameOf(t)}：等着的内容还没有交给 Agent，${brief(e)}，稍后再试`, 'error');
  }

  // Whether input id waits in the carry of topic t, also under the id of one that is given again (see againId).
  #carries(t: Topic, id: string) {
    return Boolean(t.carry?.some((x) => firstId(x.id) === firstId(id)));
  }

  // Keeps input in the carry of topic t, for its session; an input that waits there already stays as it is.
  #carry(t: Topic, { id, text, full }: SessionInput) {
    if (this.#carries(t, id)) return;
    this.update(t, { carry: [...(t.carry ?? []), { id, text, ...(full !== undefined && { full }) }] });
  }

  // In the queue of open topic t: gives its session what waits in its carry, in order; each leaves the carry once the session has it (see
  // handTo). What an earlier session had goes first (see dropHad), and a digest that the topic may not get any more is dropped instead (see
  // digestWithheld). What a session that closed meanwhile did not take stays in carry, for the next session. Rejects when the session layer
  // fails, with the rest still in carry.
  async giveCarried(t: Topic) {
    if (t.state === 'open') await this.#dropHad(t);
    while (t.state === 'open' && t.carry?.length) {
      const [next] = t.carry;
      if (this.#digestWithheld(t, t.given?.[next.id])) {
        this.#dropCarried(t, [next.id]);
        continue;
      }
      if (!(await this.#handTo(t, next))) return;
      this.#uncarry(t, [next.id]);
    }
  }

  // Gives input, which waits in the carry of open topic t, to its session, which gives it to the agent at once. The topic keeps it as
  // handed (see Topic.handed) until a turn takes it, from before the send, so that a restart between the two loses nothing; one that the
  // session had before, which the topic does not keep, was taken or failed then, and is not given again, also when the session closed
  // meanwhile. Resolves to false for any other input and a session that closed meanwhile, which takes nothing more.
  async #handTo(t: Topic, input: SessionInput) {
    const { id } = input;
    const had = Boolean(t.handed?.some((x) => x.id === id));
    if (!had) this.update(t, { handed: [...(t.handed ?? []), input] });
    const note = await this.#noteFor(t, input);
    let added: boolean;
    try {
      added = await this.deps.sessions.send(t.session!, { ...input, ...(note && { note }) });
    } catch (e) {
      if (!had) this.#unhand(t, [id]);
      if (e.code === 'closed') return !had && Boolean(this.deps.sessions.inputAcceptedAt(t.session!, id));
      throw e;
    }
    if (!added && !had) {
      this.#unhand(t, [id]);
      this.forgetGiven(t, [id]);
    }
    return true;
  }

  // Inputs of the session of topic t that a turn of its agent took (see TopicEvents): the topic keeps them no more (see Topic.handed and
  // Topic.unread). One is still in carry when a stop of the control plane came before it left.
  inputsTaken(t: Topic, inputs: string[]) {
    this.#uncarry(t, inputs);
    this.#unhand(t, inputs);
    this.#forgetUnread(t, inputs);
  }

  // Inputs of the session of topic t that failed for reason (see TopicEvents): their digest marks go, and those that the
  // topic handed its session from carry and that never reached the agent, because the agent could not start again or the session closed, go
  // back to carry with their digest mark, under a new id, since the session has the old one: the session gets them at the next turn of its agent,
  // and a new session once it opens (see giveCarried). The messages that an adopted topic gave a session that closed wait again too.
  inputsFailed(t: Topic, inputs: string[], reason: FailureReason) {
    this.#notifyActivity(t, { kind: 'failed', inputs });
    const unreached = reason === 'start_failed' || reason === 'closed';
    const back = unreached ? (t.handed ?? []).filter((x) => inputs.includes(x.id)) : [];
    this.#uncarry(t, inputs);
    for (const x of back) {
      const id = againId(x.id);
      this.update(t, { carry: [...(t.carry ?? []), { ...x, id }] });
      const given = t.given?.[x.id];
      if (given) this.#keepGiven(t, id, given);
    }
    this.#unhand(t, inputs);
    if (reason === 'closed') this.#waitAgain(t, inputs);
    this.#forgetUnread(t, inputs);
    this.forgetGiven(t, inputs);
  }

  // Drops what waits for the next session of topic t, which will have none (see TopicEvents): the messages in pending and what is in carry,
  // with their digest marks.
  dropWaiting(t: Topic) {
    delete t.pending;
    this.#dropCarried(
      t,
      (t.carry ?? []).map((x) => x.id),
    );
    this.store.save();
  }

  // Takes back inputs that the topics plugin gave the agent of topic t and that still wait for it, at once, not in the queue of t, so that
  // nothing that waits there can let the agent get them first: those that wait in its carry go, and those that wait in its open session fail
  // as withdrawn (see Sessions.withdraw), which forgets their digest marks (see TopicEvents). One that the agent got
  // already, or that is on its way to the agent, stays with it.
  async withdraw(t: Topic, inputs: string[]) {
    this.#dropCarried(t, inputs);
    if (t.state === 'open' && t.session) await this.deps.sessions.withdraw(t.session, inputs);
  }

  // Removes inputs from the carry of topic t, with their digest marks.
  #dropCarried(t: Topic, inputs: string[]) {
    const dropped = (t.carry ?? []).filter((x) => inputs.includes(x.id)).map((x) => x.id);
    if (!dropped.length) return;
    this.#uncarry(t, dropped);
    this.forgetGiven(t, dropped);
  }

  #uncarry(t: Topic, inputs: string[]) {
    if (!t.carry?.some((x) => inputs.includes(x.id))) return;
    const carry = t.carry.filter((x) => !inputs.includes(x.id));
    if (carry.length) this.update(t, { carry });
    else {
      delete t.carry;
      this.store.save();
    }
  }

  #unhand(t: Topic, inputs: string[]) {
    if (!t.handed?.some((x) => inputs.includes(x.id))) return;
    const handed = t.handed.filter((x) => !inputs.includes(x.id));
    if (handed.length) this.update(t, { handed });
    else {
      delete t.handed;
      this.store.save();
    }
  }

  // Whether given marks a digest that topic t may not get: its binding lets every member of its chat @ the bot (see takesDigests).
  #digestWithheld(t: Topic, given: Given | undefined) {
    if (!given || !('digest' in given)) return false;
    const b = this.store.data.bindings.find((x) => x.id === t.bindingId);
    return !b || !takesDigests(b);
  }

  // Marks input of topic t a digest until a turn takes it or it fails (see Topic.given).
  #keepGiven(t: Topic, input: string, given: Given) {
    this.update(t, { given: { ...t.given, [input]: given } });
  }

  // Forgets the digest marks of inputs of topic t, which a turn took or which failed.
  forgetGiven(t: Topic, inputs: string[]) {
    if (!t.given || !inputs.some((id) => id in t.given!)) return;
    const given = { ...t.given };
    for (const id of inputs) delete given[id];
    if (Object.keys(given).length) this.update(t, { given });
    else {
      delete t.given;
      this.store.save();
    }
  }

  // The open session of topic t; throws with topic_not_open for a topic without one.
  #openSession(t: Topic) {
    if (t.state !== 'open' || t.going)
      throw Object.assign(Error(`话题「${t.title}」现在没有运行中的会话`), { code: 'topic_not_open' });
    return t.session!;
  }

  // norn task bind from the agent of a run of a schedule (see Schedules.handOver): a new topic of binding b of app a, whose root is message
  // root, titled title, takes over session, the session of the run, with the run's workspace, and remembers the run as openedBy. The record
  // holds the session and the workspace, the session is labelled as the topic's, and the topic reads it from now on: the topic is open, and
  // from then on the session and the workspace are its own, which it closes and removes as it does its own (see Lifecycle). A topic whose
  // session cannot be taken over is closed, and the promise rejects.
  async takeOver(
    a: App,
    b: Binding,
    root: string,
    { title, openedBy, session, workspace }: TakeOver & { openedBy: OpenedBy },
  ) {
    const t = this.newTopic(a, b, root, { title, fields: { openedBy } });
    this.update(t, {
      state: 'open',
      session,
      machineId: workspace.machineId,
      agentConfigId: workspace.agentConfigId,
      workspace: workspace.id,
      ...(workspace.projectId && { projectId: workspace.projectId }),
      ...(workspace.branch && { branch: workspace.branch }),
      ...(workspace.cwd && { cwd: workspace.cwd }),
      routed: true,
    });
    if (!workspace.projectId) delete t.projectId;
    try {
      // The run's agent had no idle exit, which the agent of a topic has (see Lifecycle).
      await this.deps.sessions.configure(session, { labels: topicLabels(t.id), idleExitAfter: idleExitMs });
      await this.readSession(t, session);
    } catch (e) {
      this.update(t, { state: 'closed', endedAt: this.now(), error: brief(e) });
      throw e;
    }
    this.store.log('Agent 会话', `${b.name}：定时任务运行里的 Agent 绑定了话题「${title}」`);
    return t;
  }

  // The topics that the runs of schedule schedule opened or bound themselves to (see Topic.openedBy), while their bindings are there, the oldest
  // first, each by its id with the number of its run.
  openedByRuns(schedule: string): { topicId: string; run: number }[] {
    return visibleTopics(this.store.data).flatMap((t) => {
      const by = t.openedBy;
      return by && 'schedule' in by && by.schedule === schedule ? [{ topicId: t.id, run: by.run }] : [];
    });
  }

  // The topic with id id, while its binding is there.
  find(id: string) {
    return visibleTopics(this.store.data).find((t) => t.id === id);
  }

  // The topics that find finds, by their ids, for who looks up many at once.
  byId(): ReadonlyMap<string, Topic> {
    return new Map(visibleTopics(this.store.data).map((t) => [t.id, t]));
  }

  // Runs task in the queue of topic t, after what is queued there, and resolves or rejects like it.
  queue<T>(t: Topic, task: () => T | Promise<T>) {
    return this.track(enqueue(this.#queues, t.id, task));
  }

  // Keeps work, which runs outside the queue of a topic, among the work under way that settled waits for, and returns it.
  track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }

  // Resolves once the topics and their sessions have done all that follows from what happened so far. For tests.
  async settled() {
    for (;;) {
      await this.deps.sessions.settled();
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  // Whether caller, the agent of a command (see capabilities/commands.ts), is held by the session of a topic, by the session's labels.
  holds(caller: Pick<Caller, 'labels'>) {
    return caller.labels?.plugin === pluginLabel && Boolean(caller.labels.topic);
  }

  // The app of the topic whose session has labels, whose owners hear what its machine does to it (see OutageNotices); also of a topic that
  // ended, as a session can close while it waits on its machine.
  appOf(labels: Record<string, string>) {
    if (!this.holds({ labels })) return undefined;
    return this.find(labels.topic)?.appId;
  }

  // The open topic whose session holds caller's agent, or nothing: the caller is held by no session of a topic, or that topic has ended.
  topicOf(caller: Pick<Caller, 'labels'>) {
    if (!this.holds(caller)) return undefined;
    return visibleTopics(this.store.data).find((x) => x.id === caller.labels!.topic && x.state === 'open');
  }

  // The open topic of caller, for command, which only the agent of a topic may run. Throws with what to tell the agent, naming command; with
  // the code no_topic when no open topic holds the agent.
  callerTopic(caller: Pick<Caller, 'labels'>, command: string) {
    const t = this.topicOf(caller);
    if (!t)
      throw Object.assign(Error(`这个 Agent 不属于任何进行中的飞书话题：${command} 只能由飞书话题里的 Agent 运行`), {
        code: 'no_topic',
      });
    return t;
  }

  callerId(caller: Pick<Caller, 'labels'>, command: string) {
    return this.callerTopic(caller, command).id;
  }

  // Resolve the task inside the queue so a preceding adoption is visible to the command.
  async withTask<T>(id: string, run: (taskId: string, topic: Readonly<Pick<Topic, 'title' | 'opener'>>) => Promise<T>) {
    const t = this.find(id);
    if (!t) throw Error('话题不存在');
    return this.queue(t, () => run(this.task(t), { title: t.title, ...(t.opener && { opener: { ...t.opener } }) }));
  }

  // Where the agent of caller works while an open topic holds it (see topicOf and TopicPlace). A message of the thread came when the task of
  // the topic recorded it as an input.
  placeOf(caller: Pick<Caller, 'labels'>): TopicPlace | undefined {
    const t = this.topicOf(caller);
    if (!t) return undefined;
    const chat = this.chats.of(t);
    const chatId = t.chatId || chat?.chatId;
    return {
      topic: t.id,
      title: t.title,
      ...(t.projectId && { project: t.projectId }),
      ...(chatId && { chatId }),
      ...(chat && { chatName: chat.name }),
      ...(t.opener && { opener: t.opener }),
      messageTime: (messageId) => this.#inputOf(t, 'feishu:' + messageId)?.at,
    };
  }

  // The input of the task of topic t with ref ref, if the topic has a task and the task has it.
  #inputOf(t: Topic, ref: string) {
    const id = this.store.links.idFor(t.id);
    return id ? this.deps.tasks.inputByRef(id, ref) : undefined;
  }

  // The topics' rules for commands that other modules register, for the agents of topics: such an agent cannot bind itself to another topic,
  // and the resident agent of a direct chat has no task to end and holds no link. Its conversation with the owner goes on in a new context
  // every day by itself (see ResidentSessions), and a task that ended would refuse the replies of its later turns; since its task never
  // ends, a link that it held would never stop bringing events (see AgentRefs).
  register(commands: Commands) {
    commands.guard('tasks', (caller) => (this.holds(caller) ? inTopicAlready : undefined), ['bind']);
    commands.guard(
      'tasks',
      (caller) => (this.store.residents.has(this.topicOf(caller)?.id) ? residentEndRefusal : undefined),
      ['end'],
    );
    commands.guard(
      'tasks',
      (caller) => (this.store.residents.has(this.topicOf(caller)?.id) ? residentRefRefusal : undefined),
      ['ref'],
    );
  }

  // The consumers that follow the final replies of topic t, as the agent that asked it in a chat does (see AgentTasks.ask): what its agent
  // replies goes on to them.
  replyFollowers(t: Topic): Consumer[] {
    return (t.subscribers ?? []).filter((s) => s.types.includes('turn.ended')).map((s) => s.consumer);
  }

  // Whether consumer follows the final replies of topic t (see replyFollowers).
  followsReplies(t: Topic, consumer: Consumer) {
    return this.replyFollowers(t).some((follower) => sameConsumer(follower, consumer));
  }

  // Topic t as norn task agents describes the topic of an agent: its title, the name of its chat, its id, and how its task stands in words,
  // which is empty for a topic without a task, such as a session of the resident agent.
  described(t: Topic) {
    const chat = this.chats.of(t)?.name ?? '';
    return { title: t.title, chat, topicId: t.id, task: this.#taskWords(t) };
  }

  #taskWords(t: Topic) {
    const id = this.store.links.idFor(t.id);
    if (!id) return '';
    try {
      return taskWords[this.deps.tasks.state(id)];
    } catch {
      return '';
    }
  }

  // Where the conversation of the agent of topic t is read, for norn task history: the machine, the kind of agent, the conversation of its
  // session or the one it kept once it ended (see conversationOf), and the directory.
  async transcriptOf(t: Topic) {
    const config = this.store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
    const { kind, sessionId } = sessionOf(t, await this.conversationOf(t), config?.kind);
    return { machineId: t.machineId, kind, conversation: sessionId, cwd: t.cwd };
  }

  // The topic whose session is session: the topic of its label, or nothing for a session of another plugin.
  async topicOfSession(session: string) {
    let labels: Record<string, string>;
    try {
      labels = (await this.deps.sessions.get(session)).spec.labels ?? {};
    } catch {
      return undefined;
    }
    if (labels.plugin !== pluginLabel) return undefined;
    return this.find(labels.topic);
  }

  // The state of the session of topic t, or nothing for a topic without an open session.
  async sessionOf(t: Topic): Promise<SessionState | undefined> {
    const session = openSession(t);
    if (!session) return undefined;
    try {
      return await this.deps.sessions.get(session);
    } catch {
      return undefined;
    }
  }

  // The status of the session of topic t, as the views show it, or nothing for a topic without an open session.
  async statusOf(t: Topic): Promise<SessionStatus | undefined> {
    return (await this.sessionOf(t))?.status;
  }

  // The statuses of topics, by the ids of the topics, as statusOf gives that of each, read at once for a view that shows every topic.
  async statusesOf(topics: readonly Topic[]): Promise<Map<string, SessionStatus>> {
    const standings = await this.deps.sessions.standings(topics.flatMap((t) => openSession(t) ?? []));
    const statuses = new Map<string, SessionStatus>();
    for (const t of topics) {
      const session = openSession(t);
      const standing = session && standings.get(session);
      if (standing) statuses.set(t.id, standing.status);
    }
    return statuses;
  }

  // The conversation of the agent of topic t, which a later session resumes and the transcript is read from: that of its session while the
  // session layer keeps it, else the one that the topic kept.
  async conversationOf(t: Topic) {
    if (!t.session) return t.conversation;
    try {
      return (await this.deps.sessions.get(t.session)).conversation ?? t.conversation;
    } catch {
      return t.conversation;
    }
  }

  // Whether topic t, or a background ask, which carries the opener of its asker, was opened by an owner. One without an opener counts as
  // opened by an owner.
  openedByOwner(t: Pick<Topic, 'opener'>) {
    return t.opener?.owner !== false;
  }

  // The member of the group on whose behalf the agent of topic t, or of a background ask, acts now, or nothing when it acts for an owner, so
  // that the agent may neither ask, delegate nor resume a schedule for a member, and what it opens is that
  // member's topic, or nothing where only the owners open topics (see AgentTasks). It is the opener when a member opened it. Otherwise it
  // goes by the turn under way of its session, as the session layer has it when the agent runs the command, against the messages that
  // someone other than an owner sent (see memberAmong):
  // - the sender of the first such message among its inputs: those that its agent works on (current) and those that are being typed into it
  //   or wait for it (queued, which the session layer lists together; a message that waits counts too, since it may join the turn before the
  //   agent is done);
  // - for a turn that the agent started on its own to go on with an earlier turn once background work of that turn was done, whom that turn
  //   was for (see turnEnded), so that the work a member asked for stays the member's however many such turns follow;
  // - for a turn that the session layer has not heard start yet, while no input waits: the latest member who talked, as the turn may be one
  //   that goes on with a member's, which is not known yet; and so is a turn that goes on with one that the topic has not recorded.
  // A turn that took only messages of an owner, or what Bridge gives the agent itself, is an owner's. A topic where no member talked has only
  // turns of an owner. A background ask has no members talking to it, and goes by its opener alone. When the session cannot be read, it is
  // the latest member who talked.
  async actingMember(t: Pick<Topic, 'id' | 'opener'>): Promise<Person | undefined> {
    if (!this.openedByOwner(t)) return t.opener;
    const topic = this.find(t.id);
    if (!topic?.memberMessages?.length || !topic.session) return undefined;
    const latest = topic.memberMessages.at(-1)!.sender;
    let state: SessionState;
    try {
      state = await this.deps.sessions.get(topic.session);
    } catch {
      return latest;
    }
    const inputs = [...state.current, ...state.queued];
    const member = this.#memberAmong(topic, inputs);
    if (member) return member;
    if (!state.turn) return inputs.length ? undefined : latest;
    const continued = state.turn.continues;
    if (continued === undefined) return undefined;
    const earlier = topic.turns?.find((x) => x.id === continued);
    return earlier ? earlier.member : latest;
  }
  // For decisions about who answered in this turn, a member opener alone is
  // insufficient. Mixed turns count as member turns. Absent a known sender,
  // let the caller fall back to the usual actingMember policy.
  async turnSender(t: Topic): Promise<'member' | 'owner' | 'pending' | undefined> {
    if (!t.session) return;
    let state: SessionState;
    try {
      state = await this.deps.sessions.get(t.session);
    } catch {
      return;
    }
    // A queued member may join before the command takes effect. A queued
    // owner has not authorized the agent to act on that message yet.
    const confirmed = state.turn?.confirmed ?? [];
    const uncertain = state.current.filter((id) => !confirmed.includes(id)).concat(state.queued);
    const waiting = this.#senderOfTurn(t, uncertain);
    if (waiting === 'member') return 'member';
    const sender = this.#senderOfTurn(t, confirmed, state.turn?.continues);
    if (sender) return sender;
    if (waiting === 'owner') return 'pending';
    if (!state.turn && !state.current.length && t.memberMessages?.length) return 'member';
  }

  // The sender of the first message among inputs that someone other than an owner sent in topic t, if one. The topic has the latest such
  // messages as they come (see Topic.memberMessages), but only so many of them. The record of the input has the sender of every one that went
  // to the agent, so that a message that waited behind many others is its member's all the same, also one whose text Bridge wrote (see
  // recordedInput). A message whose record names no sender may be a member's, as when the record could not be written: it counts as the
  // latest member's who talked, as whatever is not known does (see actingMember). What Bridge itself gives the agent is no message, or its
  // record says that no person sent it.
  #memberAmong(t: Topic, inputs: string[]): Person | undefined {
    let unnamed = false;
    for (const input of inputs) {
      const message = messageOfInput(input);
      if (!message) continue;
      const latest = t.memberMessages?.find((m) => m.messageId === message);
      if (latest) return latest.sender;
      const recorded = this.#recordedMessage(t, message);
      if (recorded?.sender) return recorded.sender;
      if (!recorded || recorded.role === 'unknown' || recorded.sentBy === 'member') unnamed = true;
    }
    return unnamed ? t.memberMessages?.at(-1)?.sender : undefined;
  }

  // Message message as an input of the task of topic t records it (see record), if it does.
  #recordedMessage(t: Topic, message: string) {
    return readInput(this.#inputOf(t, 'feishu:' + message)?.body);
  }

  // A continuation carries the earlier participants even when new messages
  // join it. If the earlier record expired, use the same caution as actingMember.
  #senderOfTurn(t: Topic, inputs: string[], continues?: string): 'member' | 'owner' | undefined {
    if (this.#memberAmong(t, inputs)) return 'member';
    const earlier = t.turns?.find((turn) => turn.id === continues);
    if (earlier?.member || (continues !== undefined && !earlier && t.memberMessages?.length)) return 'member';
    let owner = Boolean(earlier?.owner);
    for (const input of inputs) {
      const message = messageOfInput(input);
      if (!message) continue;
      const sentBy = this.#recordedMessage(t, message)?.sentBy;
      if (sentBy === 'member') return 'member';
      if (sentBy === 'owner') owner = true;
    }
    if (owner) return 'owner';
  }

  // Records the turn of the agent of topic t that event ended, with whom it was for (see actingMember): the member whose message it took, or
  // for a turn that went on with an earlier one, whom that one was for, the latest member who talked when the topic has not recorded it. Only
  // a topic where a member talked records its turns, and only those that the runtime names.
  turnEnded(t: Topic, event: Extract<SessionEvent, { type: 'turn.ended' }>) {
    const outcome = this.#notifyActivity(t, { kind: 'turn', event });
    if (!t.memberMessages?.length || event.turnId === undefined) return outcome;
    let member = this.#memberAmong(t, event.inputs);
    if (!member && event.continuesTurnId !== undefined) {
      const earlier = t.turns?.find((x) => x.id === event.continuesTurnId);
      member = earlier ? earlier.member : t.memberMessages.at(-1)!.sender;
    }
    const owner = !member && this.#senderOfTurn(t, event.inputs, event.continuesTurnId) === 'owner';
    const turns = (t.turns ?? []).filter((x) => x.id !== event.turnId);
    t.turns = [...turns, { id: event.turnId, ...(member && { member }), ...(owner && { owner: true as const }) }].slice(
      -20,
    );
    this.store.save();
    return outcome;
  }

  // A message of a kind that Bridge cannot forward gets a notice in its thread, which opens no topic. Never rejects.
  async unsupported(a: App, b: Binding, msg: Inbound) {
    try {
      await this.deps.reply(a, b.chatId, this.topicPlace(b, msg).rootId, { card: notice(unsupportedNotice) });
    } catch (e) {
      this.store.log('话题通知', `${b.name}：${brief(e)}`, 'error');
    }
  }

  // The prompt of message msg of binding b, with its sender in front where an agent can meet more than the owner: in a binding that is open to
  // its members every message names its sender, the owner as 所有者, and anywhere a message of a non-owner does. A message of another agent
  // is always tagged, since a member of the thread may write in it too.
  signed(b: Binding, msg: Message, prompt: string) {
    if (msg.fromAsker) return `${askerTagOf(msg.fromAsker)} ${prompt}`;
    const { sender } = msg;
    return sender && (!sender.owner || openToMembers(b)) ? `${senderTag(sender)} ${prompt}` : prompt;
  }

  // A click on a request card or adopt picker card by someone on the app's allowlist (see Platforms).
  click(a: App, evt: Click) {
    if (evt.action?.value?.adopt) return this.adoption.choose(a, evt);
    return this.requestCards.click(a, evt);
  }

  // The id of the task of topic t, which it gets now if it has none: its goal is the message that opened the topic, or its title.
  task(t: Topic): string {
    const goal = this.store.residents.has(t.id) ? t.title : t.task?.content.trim() || t.title || '飞书话题';
    return this.store.links.ensureFor(t.id, goal, this.tasks);
  }

  // Records message msg, which is about to be given to the agent of topic t, as an input of its task, whose ref is the message id. A message
  // that is already an input (Feishu delivering it twice) is not added again. Never rejects.
  record(t: Topic, msg: Message) {
    try {
      const task = this.task(t);
      // Someone wrote again: an ended task is open before its input is added, and an end that the agent reported in the turn under way no
      // longer stands (see TopicTasks.takeReport).
      if (this.deps.tasks.state(task) !== 'open') this.deps.tasks.reopen(task, 'the owner wrote again');
      this.store.links.takeReport(t.id);
      const body = recordedInput(t.id, msg);
      const input = this.deps.tasks.addInput(task, body, 'feishu:' + msg.messageId, (db, at) =>
        this.onMessageRecorded?.(db, t, msg, at),
      );
      if (body.source?.role === 'owner') this.#notifyActivity(t, { kind: 'owner', at: input.at, key: msg.messageId });
    } catch (e) {
      this.store.log('话题任务', `${agentNameOf(t)}：未能记录消息，${brief(e)}`, 'error');
    }
  }

  // A draft predating the last message cannot answer it.
  draftsWaiting(t: Topic, messageId: string) {
    const task = this.store.links.idFor(t.id);
    return task && draftsWaiting(this.tasks, task, 'feishu:' + messageId);
  }

  // The directory that the agent of topic t works in, where the images and files of its messages go (see Attachments.attach) and which the
  // relative paths of the images in its replies start from (see withUploadedImages): the one that the topic recorded as it started its
  // agent, and for an adopted topic the directory of the agent that it took over (see Adoption.directoryOf). Resolves to nothing when no
  // directory is known.
  async directoryOf(t: Topic) {
    return t.adopted ? this.adoption.directoryOf(t) : t.cwd;
  }

  // The machine of topic t, where its agent, its workspace and its attachments are. Throws for a topic without one, and for a machine that
  // the owner disabled.
  machineOf(t: Topic) {
    if (!t.machineId) throw Error('话题还没有机器');
    const m = this.deps.machine(t.machineId);
    if (!m.enabled) throw Error('机器连接已停用');
    return m;
  }

  update(t: Topic, fields: Partial<Topic>) {
    const closes = t.state !== 'closed' && fields.state === 'closed';
    Object.assign(t, fields);
    if (closes) this.onClosing?.(t);
    this.store.save();
    if (fields.state === 'closed' || fields.going) this.#notifyActivity(t, { kind: 'closed' });
  }

  // Posts text as a notice where the messages of topic t go (see post), and resolves to the id of the message, or to nothing when it did
  // not go out, which is logged. Never rejects. A notice in a thread that failed only because Feishu was not reached, did not answer in
  // time or was busy (see transient) is tried again, at most twice, after the waits of noticeRetryWaits: a notice is how the thread learns
  // that a message did not reach the agent or that the machine is away, and one that a busy moment of the control plane or of Feishu cost
  // was lost for good. Every try carries the same uuid, so Feishu posts the notice once also when a try that timed out did reach it. A caller
  // that notifies again what a stop of the control plane cut short gives the uuid itself (see messageUuid). A
  // notice of the resident goes into the main flow of the direct chat through the channel library, which takes no uuid, so a try that may
  // have reached Feishu is not repeated there, as no send of Bridge is (see mayHaveSent). The tries hold up the topic's queue, at most for
  // the waits and three timeouts of a call.
  async notify(t: Topic, text: string, key: string = uuid()): Promise<string | undefined> {
    const content = { card: notice(text) };
    const waits = this.store.residents.has(t.id) ? [] : noticeRetryWaits;
    for (let tried = 0; ; tried++) {
      try {
        return await this.post(t, content, { uuid: key });
      } catch (e) {
        if (tried === waits.length || !transient(e)) {
          this.store.log('话题通知', `${agentNameOf(t)}：${brief(e)}`, 'error');
          return undefined;
        }
        await (this.deps.wait ?? wait)(waits[tried]);
      }
    }
  }

  // Tells the owners of app appId text in person, in their direct chats with its bot (see ownerChats), for what has no thread to say it in.
  // Rejects when none of them got it, so that the caller tries again. key names what is told, and is the same when the caller tries again, also
  // after a restart: an owner whom a try reached whose answer did not come gets the message once, within the hour for which Feishu knows it.
  // An app without an owner has nobody to tell, which is logged.
  async tellOwners(appId: string, text: string, key: string) {
    const a = this.deps.app(appId);
    const chats = this.store.ownerChats(a);
    if (!chats.length) this.store.log('话题通知', `${a.name}：应用没有所有者，没能告诉所有者：${text}`, 'error');
    let refusal: Error | undefined;
    let told = false;
    for (const chat of chats) {
      try {
        await this.deps.send(a, chat, { card: notice(text) }, { uuid: messageUuid(key, chat) });
        told = true;
      } catch (e) {
        refusal = e;
        this.store.log('话题通知', `${a.name}：没能告诉一位所有者，${brief(e)}`, 'error');
      }
    }
    if (refusal && !told) throw refusal;
  }

  // Posts content where the messages of topic t go, and resolves to the id of the message: into the thread of the topic, or for the resident
  // into the main flow of the direct chat, quoting the owner message that the turn under way answers, and as a plain message when it answers
  // none. The resident records the message, so that a reply to it reaches the resident. Rejects when Feishu refuses it. A topic whose root
  // message was withdrawn ends (see Lifecycle.abandonWithdrawnRoot); the rejection still goes to the caller. A uuid makes Feishu post a reply
  // into the thread once for every post that carries it (see Platforms.reply); the main flow of the direct chat does not take one.
  async post(t: Topic, content: { card: object }, { uuid }: { uuid?: string } = {}) {
    const a = this.deps.app(t.appId);
    if (!this.store.residents.has(t.id)) {
      try {
        return await this.deps.reply(a, t.chatId, t.rootId, content, { uuid });
      } catch (e) {
        if (isRootWithdrawn(e)) await this.lifecycle.abandonWithdrawnRoot(t);
        throw e;
      }
    }
    const answered = t.cot?.origin ?? this.store.residents.replyTo(t.id);
    const id = answered
      ? await this.deps.quote(a, t.chatId, answered, content)
      : await this.deps.send(a, t.chatId, content);
    this.store.residents.keepPosted(t.id, id);
    return id;
  }
}
