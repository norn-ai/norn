import { uuid, enqueue } from '../store/core.ts';
import { clip } from '../feishu/request-cards.ts';
import { notice } from '../feishu/message-cards.ts';
import { bareMention, isRootWithdrawn, supported } from '../feishu/platform.ts';
import { titleOf } from '../feishu/attachments.ts';
import { slash } from './commands.ts';
import { readTimeoutMs } from '../feishu/thread-context.ts';
import { openToMembers, roleOf, senderOf, senderTag } from './access.ts';
import { threadSinkName } from './thread-sink.ts';
import { rotationAt } from './resident.ts';
import type { LaunchKnowledgeBase } from '../capabilities/agent-spec.ts';
import { readNew, turnEnded, idleAgent } from '../machines/agent-state.ts';
import { callerRef } from '../sessions/owners.ts';
import type { Owner, OwnerLookup } from '../sessions/owners.ts';
import { linked, free, hasNewReplies } from './agent-status.ts';
import { brief, offline } from './notices.ts';
import { sinkName as ownerSinkName, cardsOf } from '../messages/messages.ts';
import { Reactions, endedReactions } from './reactions.ts';
import { Cot, hasCotNews } from './cot.ts';
import { Attachments } from './attachments.ts';
import { ThreadContext, bareMentionText, bareMentionTitle } from './thread-context.ts';
import { RequestCards, requestIds } from './request-cards.ts';
import { Adoption } from './adoption.ts';
import { Handovers, waitingHandovers } from './handovers.ts';
import { AwaitedTurns } from './awaited-turns.ts';
import { ResidentSessions } from './resident-sessions.ts';
import { Lifecycle } from './lifecycle.ts';
import type { TopicFields, Message, Inbound, Failure } from './inbound.ts';
import type { Store, Operations } from '../store/core.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentReply, AgentState } from '../machines/runtime.ts';
import type { AskModel } from './model.ts';
import type { App, Binding, Machine, Topic, Reaction, Kind, Project } from '../store/state.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import type { Tasks } from '../tasks/task-core.ts';
import type { TaskState } from '../tasks/task-types.ts';
import type { WaitingView } from '../tasks/waiting.ts';
// One Feishu topic = one agent of the runtime of a machine (see runtime.ts): one that the topic starts, or one that already runs on any
// machine and that the topic adopted (/adopt). Everything goes through the runtime of the machine (see machine-runtime.ts), besides what
// the project's workspace, the launch of an agent, attachments and Bridge's skills need on the machine; all of it through the client of
// the machine (see operations in core.ts).
const unsupportedNotice = '暂不支持这类消息，目前只能转发文字、图片和文件';
// The tag of a message that the agent of an asking topic sends into the topic it asked (see AgentTasks.ask), and into a background ask (see
// asks/asks.ts). It is fixed text, so that no name of a person can pass for it.
export const askerTag = '[发起话题的 Agent]';
// The tag of a message that norn task ask --topic sends into a topic or a background ask that the sender did not ask (see
// AgentTasks.continueAsked): it names the title of the sender's own topic, since this target never opened that topic and the tag must not
// read as if it had.
export const otherAgentTag = (title: string) => `[来自话题「${title}」的 Agent]`;
// The tag that msg.fromAsker carries into the prompt of its target (see Topics.signed).
const askerTagOf = (fromAsker: true | { title: string }) =>
  fromAsker === true ? askerTag : otherAgentTag(fromAsker.title);
// How many of the messages that a resident session posted it keeps, to know a reply to one of them (see Topics.post). A day of turns posts a
// COT and a reply or two each, well within this.
const postedLimit = 500;
// How long Bridge keeps a message for a machine whose client is out and expected back before it says that the machine is offline: five
// minutes. A client that restarts with an update, or whose connection dropped, is back within a minute or two; a machine that is still
// out after five is likely to stay out for longer than a person waits, who would rather be told to try later than wait for no word.
export const holdMs = 5 * 60000;
// The codes of the errors of a start that mean that no machine of the configurations was reachable, which a held message may outlast.
const unreachable = ['client_offline', 'configs_offline'];
// What the thread of topic t says of a message whose prompt its agent never started on (see Runtime.prompt): the agent may still have it,
// and may answer late, so the message is sent again only once the agent does not answer.
const notStartedNotice = (t: Topic) =>
  `Agent ${t.agentName} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`;
// Whether the end that the agent of topic t asked for (see AgentTasks) is due: the turn in which it asked has ended.
const ending = (t: Topic, agent: AgentState) => t.endRequest != null && turnEnded(t.endRequest.stateSeq, agent);
// How many notices to the owners a topic keeps, to know a reply to one of them (see keepOwnerNotice).
const noticesKept = 50;
// The messages that msg replies to: the one it quotes and the root of its thread.
const repliedIds = (msg: Inbound) => [msg.replyToMessageId, msg.rootId].filter((id): id is string => Boolean(id));
type Deps = Pick<Operations, 'prepareWorkspace' | 'removeWorkspace' | 'prepareLaunch'> &
  Pick<MachineFiles, 'storeFile' | 'removeDirectory'> &
  Pick<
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
    runtime: MachineRuntime;
    tasks: Tasks;
    askModel: AskModel;
    placeSkills: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
    knowledgeForProject?: (project: Project | undefined) => LaunchKnowledgeBase[];
    machine: (id: string) => Machine;
    online: (m: Machine) => boolean;
    offlineSince?: (m: Machine) => number | undefined;
    app: (id: string) => App;
    ownerOf: OwnerLookup;
    waiting: () => Promise<WaitingView>;
    findScheduleMessage?: (
      bindingId: string,
      messageIds: string[],
    ) => { scheduleId: string; messageId: string; text: string } | undefined;
    now?: () => number;
    threadTimeoutMs?: number;
  };
export class Topics {
  declare store: Store;
  declare runtime: MachineRuntime;
  declare tasks: Tasks;
  declare machine: Deps['machine'];
  declare online: Deps['online'];
  declare offlineSince: NonNullable<Deps['offlineSince']>;
  declare reheld: Set<Message>;
  declare app: Deps['app'];
  declare reply: Deps['reply'];
  declare quote: Deps['quote'];
  declare send: Deps['send'];
  declare updateCard: Deps['updateCard'];
  declare react: Deps['react'];
  declare unreact: Deps['unreact'];
  declare request: Deps['request'];
  declare download: Deps['download'];
  declare storeFile: Deps['storeFile'];
  declare removeDirectory: Deps['removeDirectory'];
  declare askModel: AskModel;
  declare prepareWorkspace: Deps['prepareWorkspace'];
  declare removeWorkspace: Deps['removeWorkspace'];
  declare prepareLaunch: Deps['prepareLaunch'];
  declare placeSkills: Deps['placeSkills'];
  declare knowledgeForProject: Deps['knowledgeForProject'];
  declare ownerOf: OwnerLookup;
  declare waiting: Deps['waiting'];
  declare findScheduleMessage: Deps['findScheduleMessage'];
  declare threadMessages: Deps['threadMessages'];
  declare replyChain: Deps['replyChain'];
  declare message: Deps['message'];
  declare members: Deps['members'];
  declare threadTimeoutMs: number;
  declare now: () => number;
  declare topicQueues: Map<string, Promise<unknown>>;
  declare reactions: Reactions;
  declare cot: Cot;
  declare attachments: Attachments;
  declare threadContext: ThreadContext;
  declare requestCards: RequestCards;
  declare adoption: Adoption;
  declare handovers: Handovers;
  declare awaitedTurns: AwaitedTurns;
  declare residentSessions: ResidentSessions;
  declare lifecycle: Lifecycle;
  // On machine m, through its client (see operations in core.ts): runtime reaches the runtime of m (see machine-runtime.ts); storeFile(m,root,dir,name,body)
  // writes a file and resolves to its absolute path, and removeDirectory(m,dir) removes such a directory (see MachineFiles); askModel(prompt)
  // asks the model (see routing.ts); prepareWorkspace, removeWorkspace and prepareLaunch take the params of their ClientApi entry (see
  // link.ts). Each rejects with the code client_offline while the client of m is offline. placeSkills(m,cwd,kind,skills)
  // places the skills of a project, named in skills, other than those loaded by default, where an agent of binding kind kind reads them in directory cwd on machine m, takes away those
  // that Bridge placed there before and that are no longer wanted, and resolves to the paths of same-name skills of others (see Skills.place). machine(id) and app(id) return a machine or an app, or throw;
  // online(m) says whether the client of machine m is connected, which a new topic's agent configuration needs (see startableConfigs);
  // offlineSince(m) says since when it has not been, or nothing while it is (see Clients.offlineSince), which decides whether a message waits
  // for it (see holdable); reply(app,chatId,rootId,{card})
  // answers in the topic thread with a card and resolves to the message id, and quote(app,chatId,messageId,{card}) and send(app,chatId,{card})
  // post one in the main flow of the chat, quoting a message or not, which the resident agent does (see post); updateCard(app,messageId,card)
  // replaces a card sent that way;
  // react(app,messageId,emojiType) resolves to a reaction id for unreact(app,messageId,reactionId); request(app,options) calls a Feishu OpenAPI
  // that the SDK lacks, such as the COT calls, and resolves to its data. download(app,messageId,resource,limit) resolves to {body, type} of
  // a resource of a received message, or rejects with code too_large past limit bytes. threadMessages(app,messageId,{after,limit}) reads the
  // thread that a message is in and members(app,chatId) the people of a chat, which name the writers of the thread (see
  // Platforms.threadMessages); replyChain(app,chatId,rootId,{before,limit}) reads a chain of quoted replies out of the chat (see
  // Platforms.replyChain); message(app,messageId) reads one message back, which names a topic that a bare mention opens (see
  // nameFromRoot); threadTimeoutMs is how long the thread may be read. ownerOf tells who holds an agent (see sessions/owners.ts), and
  // waiting() is what waits on the owner and what the owner waits on, with which a session of the resident agent opens its day (see
  // tasks/waiting.ts). now() is the clock.
  constructor(
    store: Store,
    {
      runtime,
      tasks,
      storeFile,
      removeDirectory,
      askModel,
      prepareWorkspace,
      removeWorkspace,
      prepareLaunch,
      placeSkills,
      knowledgeForProject,
      machine,
      online,
      offlineSince = () => undefined,
      app,
      reply,
      quote,
      send,
      updateCard,
      react,
      unreact,
      request,
      download,
      ownerOf,
      waiting,
      findScheduleMessage,
      threadMessages,
      replyChain,
      message,
      members,
      threadTimeoutMs = readTimeoutMs,
      now = Date.now,
    }: Deps,
  ) {
    this.store = store;
    this.runtime = runtime;
    this.tasks = tasks;
    this.machine = machine;
    this.online = online;
    this.offlineSince = offlineSince;
    this.reheld = new Set();
    this.app = app;
    this.reply = reply;
    this.quote = quote;
    this.send = send;
    this.updateCard = updateCard;
    this.react = react;
    this.unreact = unreact;
    this.request = request;
    this.download = download;
    this.storeFile = storeFile;
    this.removeDirectory = removeDirectory;
    this.askModel = askModel;
    this.prepareWorkspace = prepareWorkspace;
    this.removeWorkspace = removeWorkspace;
    this.prepareLaunch = prepareLaunch;
    this.placeSkills = placeSkills;
    this.knowledgeForProject = knowledgeForProject;
    this.ownerOf = ownerOf;
    this.waiting = waiting;
    this.findScheduleMessage = findScheduleMessage;
    this.threadMessages = threadMessages;
    this.replyChain = replyChain;
    this.message = message;
    this.members = members;
    this.threadTimeoutMs = threadTimeoutMs;
    this.now = now;
    this.topicQueues = new Map();
    this.reactions = new Reactions({
      store,
      app: (id) => this.app(id),
      react: (...args) => this.react(...args),
      unreact: (...args) => this.unreact(...args),
      update: (t, fields) => this.update(t, fields),
    });
    this.cot = new Cot({
      store,
      toolCalls: (m, agent, after) => this.runtime.toolCalls(m, agent, after),
      app: (id) => this.app(id),
      request: (...args) => this.request(...args),
      update: (t, fields) => this.update(t, fields),
      keepPosted: (t, id) => this.keepPosted(t, id),
      dropReaction: (t, r) => this.reactions.drop(t, r),
      abandonWithdrawnRoot: (a, t) => this.lifecycle.abandonWithdrawnRoot(a, t),
    });
    this.attachments = new Attachments({
      store,
      download: (...args) => this.download(...args),
      storeFile: (...args) => this.storeFile(...args),
      removeDirectory: (...args) => this.removeDirectory(...args),
      target: (t) => this.target(t),
      update: (t, fields) => this.update(t, fields),
      notify: (a, t, text) => this.notify(a, t, text),
    });
    this.threadContext = new ThreadContext({
      store,
      threadMessages: (...args) => this.threadMessages(...args),
      replyChain: (...args) => this.replyChain(...args),
      message: (...args) => this.message(...args),
      members: (...args) => this.members(...args),
      threadTimeoutMs: () => this.threadTimeoutMs,
      attach: (a, t, msg, cwd) => this.attachments.attach(a, t, msg, cwd),
      update: (t, fields) => this.update(t, fields),
    });
    this.requestCards = new RequestCards({
      store,
      list: (m) => this.runtime.list(m),
      requests: (m, agent) => this.runtime.requests(m, agent),
      answer: (m, agent, requestId, answer) => this.runtime.answer(m, agent, requestId, answer),
      app: (id) => this.app(id),
      target: (t) => this.target(t),
      post: (t, content) => this.post(t, content),
      updateCard: (...args) => this.updateCard(...args),
      update: (t, fields) => this.update(t, fields),
      onBlocked: (t, seq) => this.handovers.tellProgress(t, { kind: 'blocked' }, seq),
    });
    this.adoption = new Adoption({
      store,
      list: (m) => this.runtime.list(m),
      replies: (m, agent, after) => this.runtime.replies(m, agent, after),
      claim: (m, agent) => this.runtime.claim(m, agent),
      release: (m, agent) => this.runtime.release(m, agent),
      tasks,
      machine: (id) => this.machine(id),
      target: (t) => this.target(t),
      reply: (...args) => this.reply(...args),
      updateCard: (...args) => this.updateCard(...args),
      ownerOf: (machineId, ref) => this.ownerOf(machineId, ref),
      queue: (t, task) => this.queue(t, task),
      update: (t, fields) => this.update(t, fields),
      notify: (a, t, text) => this.notify(a, t, text),
      relay: (t, r) => this.relay(t, r),
      alive: (a, t) => this.lifecycle.alive(a, t),
      end: (a, t, text, reason) => this.lifecycle.end(a, t, text, reason),
      now: () => this.now(),
    });
    this.handovers = new Handovers({
      store,
      prompt: (m, agent, text) => this.runtime.prompt(m, agent, text),
      tasks,
      app: (id) => this.app(id),
      now: () => this.now(),
      alive: (a, t) => this.lifecycle.alive(a, t),
      update: (t, fields) => this.update(t, fields),
      post: (t, content) => this.post(t, content),
      notify: (a, t, text) => this.notify(a, t, text),
      openCot: (a, t, origin, agent) => this.cot.open(a, t, origin, agent),
      taskId: (t) => this.task(t),
      taskState: (t) => this.taskState(t),
      toResidentInbox: (session, item, kind) => this.residentSessions.toInbox(session, item, kind),
      isBlocked: (t) => this.requestCards.isBlocked(t),
      residentSessions: (b) => this.residentSessions.sessions(b),
      turnStarted: (t, prompted) => this.turnStarted(t, prompted),
    });
    this.awaitedTurns = new AwaitedTurns({
      update: (t, fields) => this.update(t, fields),
      tellProgress: (t, event, occurrence) => this.handovers.tellProgress(t, event, occurrence),
    });
    this.residentSessions = new ResidentSessions({
      store,
      prompt: (m, agent, text) => this.runtime.prompt(m, agent, text),
      close: (m, agent) => this.runtime.close(m, agent),
      tasks,
      app: (id) => this.app(id),
      online: (m) => this.online(m),
      send: (...args) => this.send(...args),
      react: (...args) => this.react(...args),
      unreact: (...args) => this.unreact(...args),
      now: () => this.now(),
      queue: (t, task) => this.queue(t, task),
      newTopic: (a, b, rootId, opts) => this.newTopic(a, b, rootId, opts),
      open: (a, b, t, fail) => this.lifecycle.open(a, b, t, fail),
      alive: (a, t) => this.lifecycle.alive(a, t),
      lost: (a, t) => this.lifecycle.lost(a, t),
      end: (a, t, text, reason) => this.lifecycle.end(a, t, text, reason),
      update: (t, fields) => this.update(t, fields),
      target: (t) => this.target(t),
      attach: (a, t, msg, cwd) => this.attachments.attach(a, t, msg, cwd),
      signed: (b, msg, prompt) => this.signed(b, msg, prompt),
      record: (t, msg) => this.record(t, msg),
      taskId: (t) => this.task(t),
      openCot: (a, t, origin, agent) => this.cot.open(a, t, origin, agent),
      notify: (a, t, text) => this.notify(a, t, text),
      dropReaction: (t, r) => this.reactions.drop(t, r),
      keepPosted: (t, id) => this.keepPosted(t, id),
      waiting: () => this.waiting(),
      stopTopic: (a, t) => this.lifecycle.stop(a, t),
      stopChat: (a, b, msg) => this.lifecycle.stopChat(a, b, msg),
      workCots: (b) => this.lifecycle.workCots(b),
    });
    this.lifecycle = new Lifecycle({
      store,
      runtime,
      askModel: (prompt) => this.askModel(prompt),
      prepareWorkspace: (...args) => this.prepareWorkspace(...args),
      removeWorkspace: (...args) => this.removeWorkspace(...args),
      prepareLaunch: (...args) => this.prepareLaunch(...args),
      placeSkills: (...args) => this.placeSkills(...args),
      knowledgeForProject: () => this.knowledgeForProject,
      online: (m) => this.online(m),
      app: (id) => this.app(id),
      reply: (...args) => this.reply(...args),
      now: () => this.now(),
      queue: (t, task) => this.queue(t, task),
      target: (t) => this.target(t),
      update: (t, fields) => this.update(t, fields),
      notify: (a, t, text) => this.notify(a, t, text),
      openedByOwner: (t) => this.openedByOwner(t),
      taskState: (t) => this.taskState(t),
      finishTask: (t) => this.finish(t),
      tellProgress: (t, event, occurrence) => this.handovers.tellProgress(t, event, occurrence),
      dropDigests: (t, reason) => this.handovers.dropDigests(t, reason),
      dropHandbacks: (t, reason) => this.handovers.dropHandbacks(t, reason),
      closeCotError: (t, reason) => this.cot.closeError(t, reason),
      closeCotInterrupted: (t) => this.cot.closeInterrupted(t),
      dropReactions: (t) => this.reactions.dropAll(t),
      dropCards: (a, t) => this.requestCards.dropAll(a, t),
      cleanAttachments: (t) => this.attachments.clean(t),
      dropResidentInbox: (bindingId) => this.residentSessions.removeInbox(bindingId),
      draftsWaiting: (t) => this.draftsWaiting(t),
    });
    // A start interrupted by a restart cannot be resumed; the next message in the topic retries it.
    const interrupted = store.data.topics.filter((t) => t.state === 'starting');
    // It ended now, so that the sweep removes the workspace it may have prepared (see Lifecycle.sweep).
    for (const t of interrupted)
      Object.assign(t, { state: 'failed', error: 'Bridge 重启时 Agent 启动未完成', endedAt: this.now() });
    if (interrupted.length) store.save();
    this.residentSessions.settleInFlight();
    this.residentSessions.recoverHandoffs();
    // The end of the task of a topic that an agent opened is told to the topic that opened it (see Handovers.observeTask). The task core keeps where the
    // observer got to, so an end is told once, also across a restart.
    tasks.observe('opener-notices', (r) => this.handovers.observeTask(r));
  }
  // A routed message. Never rejects: failures end up as topic states, notices in the thread or error logs.
  async handle(a: App, b: Binding, msg: Inbound) {
    // A binding that requires the mention drops every message without it, in a topic thread and its commands too, as if it never came.
    if (b.requireMention && !msg.mentionedBot) return;
    return this.take(a, b, msg, b.chatType === 'p2p' ? this.draftCardTopic(a, msg) : undefined);
  }
  // A message of an owner in a direct chat of app a that has no binding (see Platforms.receiveFromPerson), where the bot writes to the owners
  // of an app that has no binding of a direct chat (see ownerChats). A reply to a draft card there (a confirm card or a record of a direct send, see draftCardTopic), or to a notice about a schedule of a topic
  // (see Topic.ownerNotices), goes to the topic of that card or notice, as a reply to a draft card in a bound direct chat does, and true is
  // returned. Anything else is not for the topics, and false is returned, so that the chat is asked for a binding as before. A bound direct
  // chat does not look at the notices: a reply to one there opens a topic of that chat, which an unbound chat cannot.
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
    if (!supported(msg)) return this.unsupported(a, b, msg);
    // The agent is not given an empty message: a bare mention is a request to look at the thread, which the stand-in says.
    const bare = bareMention(msg);
    if (bare) msg = { ...msg, content: bareMentionText };
    const sender = senderOf(a, msg);
    if (sender) msg = { ...msg, sender };
    // The commands decide about topics and agents, which only an owner does: a member's, or another bot's, is neither run nor passed on to
    // the agent.
    if (sender && !sender.owner && [slash.adopt, slash.release, slash.stop].includes(msg.content.trim())) {
      this.store.log(
        '话题命令',
        `${b.name}：忽略了${roleOf(sender)} ${sender.name ?? sender.id} 的 ${msg.content.trim()}，命令只有所有者可以用`,
      );
      return;
    }
    const place = this.topicPlace(b, msg),
      { rootId } = place,
      t = drafted ?? this.workTopic(b, rootId);
    // A reply to a draft card is the owner talking in the topic of the draft, whose binding may be another chat's.
    if (drafted) b = this.store.data.bindings.find((x) => x.id === drafted.bindingId) ?? b;
    if (this.residentSessions.goesToResident(b, msg, t)) return this.residentSessions.handle(a, b, msg);
    // A message in a thread has earlier messages of the thread that its agent may not have seen. A reply to a draft card is in the thread of
    // the card in the owner's direct chat, which is not the thread of the topic.
    if (place.inThread && !drafted) msg = { ...msg, inThread: true };
    if (!msg.messageId || t?.messageIds.includes(msg.messageId)) return;
    const text = msg.content.trim();
    if (!t) {
      // A command in the message that would be the root of its topic is a command of the chat; in a topic's thread or chain it is a message to
      // the agent like any other.
      const isRoot = rootId === msg.messageId;
      if (isRoot && text === slash.adopt) return this.adoption.offer(a, b, msg);
      if (isRoot && text === slash.stop) return this.lifecycle.stopChat(a, b, msg);
      const repliedIds = [msg.rootId, msg.replyToMessageId].filter((x): x is string => Boolean(x));
      const sent = repliedIds.length ? this.findScheduleMessage?.(b.id, repliedIds) : undefined;
      const openingMsg: Message = sent
        ? {
            ...msg,
            contextMessageId: sent.messageId,
            context:
              `[上下文：以下是此前定时任务（${sent.scheduleId.slice(0, 8)}）以机器人身份在聊天里发出的消息，下面有人在这条消息的话题里回复了]\n` +
              clip(sent.text, 4000),
          }
        : msg;
      const opened: Message = place.chainRoot
        ? { ...openingMsg, inReplyChain: { rootId: place.chainRoot, before: msg.createTime } }
        : openingMsg;
      // The topic is recorded before anything is awaited (see begin), so a bare mention opens it under the fixed title, and the root post
      // names it when it has been read.
      const title = bare ? bareMentionTitle : titleOf(msg);
      const { topic, delivered } = this.begin(a, b, rootId, { title, msg: opened, reaction: msg.messageId });
      if (bare) void this.threadContext.nameFromRoot(a, b, topic, place.chainRoot ?? rootId);
      return delivered;
    }
    // At most once: the id is on disk before the runtime is called, and a message seen before is dropped.
    t.messageIds = [...t.messageIds, msg.messageId].slice(-50);
    this.store.save();
    if (t.adopted && t.state === 'ready' && text === slash.release)
      return enqueue(this.topicQueues, t.id, () => this.adoption.release(a, b, t)).catch((e) =>
        this.store.log('话题接管', `${b.name}：${brief(e)}`, 'error'),
      );
    if (t.state === 'ready' && text === slash.stop)
      return enqueue(this.topicQueues, t.id, () => this.lifecycle.stop(a, t));
    // The commands mean nothing to a topic whose agent is gone, which any other message starts again (see Lifecycle.continuable).
    if (t.state === 'closed' && [slash.stop, slash.release].includes(text)) return;
    return this.deliver(a, b, t, msg, { reaction: msg.messageId });
  }
  // Where message msg of binding b belongs, the one place that decides which message is the root of its topic: rootId, and whether the
  // message is in a thread that has messages before it (inThread, see Message). In a direct chat, and in a Feishu thread, the root is the one
  // that Feishu names, and a message without one is its own root. A quote reply in the main flow of a group, which has the root of its chain
  // as rootId and no threadId, goes on in the topic that the root of its chain or the message it quotes is the root of, and otherwise it is
  // the root of a new topic, so that the replies and the COT go under the message that was written and not under the first of the chain;
  // chainRoot is then the root of the chain it quotes, which the topic is given as context (see ThreadContext.chain).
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
    return this.store.data.topics.find((x) => x.bindingId === b.id && x.rootId === rootId && !x.resident);
  }
  // How the task of topic t stands; a topic that has no task yet counts as open.
  taskState(t: Topic): TaskState {
    return t.taskId ? this.tasks.get(t.taskId).state : 'open';
  }
  // The topic of app a one of whose draft cards, or a copy of it, is the message that msg replies to in a direct chat of an owner, where
  // Messages posts the cards of drafts that wait for the owner and the records of drafts that the judgment sent (see Messages.post);
  // undefined for any other message.
  draftCardTopic(a: App, msg: Inbound): Topic | undefined {
    const replied = repliedIds(msg);
    return this.store.data.topics.find(
      (t) => t.appId === a.id && t.cardsInOwnerChat?.some((id) => cardsOf(t, id).some((x) => replied.includes(x))),
    );
  }
  // The topic of app a one of whose notices to the owners (see Topic.ownerNotices) is the message that msg replies to; undefined for any other
  // message.
  noticeTopic(a: App, msg: Inbound): Topic | undefined {
    const replied = repliedIds(msg);
    return this.store.data.topics.find((t) => t.appId === a.id && t.ownerNotices?.some((x) => replied.includes(x)));
  }
  // Keeps messageId, a notice that went to the direct chats of the owners about something of topic topicId, such as a failed run of a schedule
  // that the topic submitted or goes into, so that a reply to it in a direct chat without a binding reaches the topic (see handleUnbound). The
  // topic keeps the latest noticesKept; a topic that is gone keeps nothing.
  keepOwnerNotice(topicId: string, messageId: string) {
    const t = this.store.data.topics.find((x) => x.id === topicId);
    if (!t) return;
    this.update(t, { ownerNotices: [...(t.ownerNotices ?? []), messageId].slice(-noticesKept) });
  }
  // Opens a topic of binding b whose root is message rootId and gives its agent message msg (see deliver): the one way into a new topic, for
  // a person's message, a schedule's run and a caller of the API alike (see schedules.ts and api-topics.ts). The record is on disk before the
  // first await, so messages arriving meanwhile join this topic instead of opening another tab; it holds the id of msg, which is not handled
  // again, and fields, such as the schedule run that opened it or the key of the request of the API. It has no agent configuration and no
  // machine until its first start routes it (see Lifecycle.route). Returns {topic, delivered}: the record, and what deliver resolves to.
  begin(
    a: App,
    b: Binding,
    rootId: string,
    { title, msg, reaction, fields }: { title: string; msg: Message; reaction?: string; fields?: TopicFields },
  ) {
    const topic = this.newTopic(a, b, rootId, { title, msg, fields });
    return { topic, delivered: this.deliver(a, b, topic, msg, { reaction }) };
  }
  // The record of a new topic of binding b whose root is message rootId, titled title, with fields, on disk with its task: starting, and
  // without an agent until it starts (see Lifecycle.open). msg is the message that opens it, which it holds; a session of the resident agent has none,
  // since what it gets comes from the inbox of its chat (see ResidentSessions.newResident).
  newTopic(
    a: App,
    b: Binding,
    rootId: string,
    { title, msg, fields }: { title: string; msg?: Message; fields?: TopicFields },
  ) {
    const id = uuid();
    const t: Topic = {
      id,
      bindingId: b.id,
      appId: a.id,
      chatId: b.chatId,
      rootId,
      machineId: '',
      ...(b.defaultProjectId && { projectId: b.defaultProjectId }),
      agent: '',
      agentName: 'feishu-' + id.slice(0, 8),
      title,
      state: 'starting',
      error: '',
      messageIds: msg ? [msg.messageId] : [],
      replySeq: 0,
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
    this.task(t);
    return t;
  }
  // Gives message msg ({messageId, content, resources?}) to the agent of topic t in the topic's queue (see prompt). reaction is the id of the
  // message of a person that marks it, added right away: not behind the queue, where an earlier message may be starting the agent for a
  // minute. A message that did not reach the agent since the client of its machine is offline gets a notice that says so. Resolves to the
  // prompted agent, or to nothing. Never rejects.
  deliver(a: App, b: Binding, t: Topic, msg: Message, { reaction }: { reaction?: string } = {}) {
    const reacted = reaction && this.reactions.add(a, t, reaction);
    return enqueue(this.topicQueues, t.id, () => this.promptOrNotify(a, b, t, msg, reacted));
  }
  // prompt for a message that deliver gives, in the queue of topic t: a failure is logged, and a client that is offline gets a
  // notice that says so. Resolves to the prompted agent, or to nothing. Never rejects.
  async promptOrNotify(a: App, b: Binding, t: Topic, msg: Message, reacted?: Promise<Reaction | null> | '') {
    // What waits for the machine goes first: a message that came after it joins the list, and the list is tried in order.
    if (t.held?.length) {
      await this.reactions.drop(t, await reacted);
      await this.hold(a, t, msg);
      // A topic that has no machine yet waits for a client to join, since each try runs its start (see settleHeld).
      if (t.machineId && this.online(this.machine(t.machineId))) await this.releaseHeld(a, b, t);
      return;
    }
    try {
      return await this.prompt(a, b, t, msg, { reacted });
    } catch (e) {
      await this.deliveryFailed(a, b, t, msg, e);
    }
  }
  // What a message that the runtime did not take meets: it is logged; one that found the client of its machine out is kept while the machine is
  // expected back (see holdable). Any other is not given again, since it may be in the agent's terminal already, as when the agent never
  // started on it (prompt_not_started): the thread is told, and so is the asking agent when the message is its own (see notifyFailure).
  async deliveryFailed(a: App, b: Binding, t: Topic, msg: Message, e: Error & { code?: string }) {
    this.store.log('消息投递', `${a.name} → ${b.name}：${brief(e)}`, 'error');
    if (e.code === 'client_offline' && this.holdable(t)) await this.hold(a, t, msg);
    else if (e.code === 'client_offline')
      await this.notifyFailure(a, t, offline(e, '这条消息没有发给 Agent，请稍后重发'), msg);
    else if (e.code === 'prompt_not_started') await this.notifyFailure(a, t, notStartedNotice(t), msg);
    else await this.notifyFailure(a, t, '消息没有发给 Agent：' + brief(e), msg);
  }
  // The machines whose client message of topic t waits for: its own machine, or while it has none, every enabled machine.
  machinesWaitedFor(t: Topic) {
    return this.store.data.machines.filter((m) => m.enabled && (!t.machineId || m.id === t.machineId));
  }
  // Whether the machine of topic t is expected back soon: the client of one of them is out, and has been for less than holdMs. A message
  // for a topic like that is kept (see hold) instead of being refused.
  holdable(t: Topic) {
    return this.machinesWaitedFor(t).some((m) => {
      const since = this.offlineSince(m);
      return since != null && this.now() - since < holdMs;
    });
  }
  // Keeps message msg for topic t until its machine is back (see releaseHeld), on disk, at the end of what already waits. The first message
  // of a run says in the thread that it waits, so that no one sends it again. A message that is already on the list, which a release tried and
  // met the offline client again, stays where it is.
  async hold(a: App, t: Topic, msg: Message) {
    if (t.held?.includes(msg)) {
      this.reheld.add(msg);
      return;
    }
    const first = !t.held?.length;
    this.update(t, { held: [...(t.held ?? []), msg] });
    this.store.log('消息投递', `${t.agentName}：机器不在线，消息先留着，等它连回来`);
    if (first) await this.notify(a, t, this.heldNotice(t));
  }
  // What the thread of topic t hears when its first message starts to wait.
  heldNotice(t: Topic) {
    const name = t.machineId ? this.machine(t.machineId).name : '';
    const where = name ? `机器 ${name} ` : '能用的 Agent 配置所在的机器都';
    return `${where}暂时不在线，这条消息先留着，机器连上后会自动交给 Agent，不用重发。`;
  }
  // What the thread of topic t hears when its messages waited longer than holdMs for a machine that did not come back.
  expiredNotice(t: Topic) {
    if (!t.machineId) return '能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。';
    return `机器 ${this.machine(t.machineId).name} 离线超过 ${holdMs / 60000} 分钟，它的 Bridge 客户端没有连回来。这条消息没有发给 Agent，请稍后重发`;
  }
  // Settles the messages that wait for a machine, on every tick and when a client joins (joined): a topic whose machine is in gets them, in
  // order; one whose machine is out for longer than holdMs is told that it is offline, and loses them. A topic that has no machine yet,
  // since no start routed it, is tried when a client joins and not on a tick, since each try runs the start. Never rejects.
  async settleHeld(joined?: Machine) {
    const waiting = this.store.data.topics.filter((t) => t.held?.length);
    await Promise.all(
      waiting.map((t) =>
        this.queue(t, async () => {
          if (!t.held?.length) return;
          const b = this.store.data.bindings.find((x) => x.id === t.bindingId);
          if (!b) return;
          try {
            const a = this.app(t.appId);
            const machine = t.machineId ? this.machine(t.machineId) : undefined;
            const reachable = machine ? this.online(machine) : Boolean(joined);
            if (reachable) await this.releaseHeld(a, b, t);
            else if (!this.holdable(t)) await this.expireHeld(a, t);
          } catch (e) {
            this.store.log('消息投递', `${t.agentName}：${brief(e)}`, 'error');
          }
        }),
      ),
    );
  }
  // In the queue of topic t: gives its held messages to its agent one at a time, in order, each leaving the list once it is delivered. It
  // stops at the first that meets an offline client again, which stays on the list with those after it.
  async releaseHeld(a: App, b: Binding, t: Topic) {
    while (t.held?.length) {
      const [msg] = t.held;
      this.reheld.delete(msg);
      try {
        await this.prompt(a, b, t, msg);
      } catch (e) {
        await this.deliveryFailed(a, b, t, msg, e);
      }
      if (this.reheld.delete(msg)) return;
      this.update(t, { held: t.held.slice(1) });
    }
    this.update(t, { held: undefined });
  }
  // In the queue of topic t: tells its thread that its held messages did not reach the agent, and drops them.
  async expireHeld(a: App, t: Topic) {
    const held = t.held ?? [];
    this.update(t, { held: undefined });
    const text = this.expiredNotice(t);
    for (const msg of held) await this.notifyFailure(a, t, text, msg);
  }
  // Runs task in the queue of topic t, after what is queued there, and resolves or rejects like it.
  queue<T>(t: Topic, task: () => T | Promise<T>) {
    return enqueue(this.topicQueues, t.id, task);
  }
  // The topics' answer to who holds the agent with reference ref on machine machineId (see sessions/owners.ts): the topic that is ready
  // with it, or that starts it, since a start claims its agent before the topic is ready (see Lifecycle.open); or nothing. An empty
  // reference names no agent: a topic that starts has none until its agent runs.
  holding(machineId: string, ref: string): Owner | undefined {
    if (!ref) return undefined;
    const t = this.store.data.topics.find(
      (x) => x.machineId === machineId && x.agent === ref && ['starting', 'ready'].includes(x.state),
    );
    return t && { kind: 'topic', topicId: t.id };
  }
  // The ready topic that owner names, or nothing: owner is no topic, or its topic starts or has ended. Whether its agent is still alive is not
  // looked at (see liveTopic).
  readyTopic(owner: Owner | undefined) {
    if (owner?.kind !== 'topic') return undefined;
    return this.store.data.topics.find((x) => x.id === owner.topicId && x.state === 'ready');
  }
  // The ready topic that owner names whose agent is still linked: read in the topic's queue, where a topic whose agent is gone ends (see
  // Lifecycle.alive). Nothing for any other owner. Rejects when the runtime cannot be read.
  async liveTopic(owner: Owner | undefined) {
    const t = this.readyTopic(owner);
    if (!t || !(await this.queue(t, () => this.lifecycle.alive(this.app(t.appId), t)))) return undefined;
    return t;
  }
  // The topic of the agent that a request of an agent command names (see callerRef), whose agent is still linked (see liveTopic). Rejects
  // with what to tell the agent, naming command; with the code no_topic when no such topic holds the agent.
  async caller(m: Machine, request: { agent?: unknown }, command: string) {
    const t = await this.liveTopic(this.ownerOf(m.id, callerRef(m, request, command)));
    if (!t)
      throw Object.assign(Error(`这个 Agent 不属于任何进行中的飞书话题：${command} 只能由飞书话题里的 Agent 运行`), {
        code: 'no_topic',
      });
    return t;
  }
  // In the queue of topic t: sends message msg to its agent (see forward), opening the topic first when it is new or failed, and opens the
  // COT of the turn under msg. A message with reacted, the promise of its reaction record (see Reactions.add), keeps its reaction until its turn
  // ends (see Topics.sync) or its COT takes its place, when it was prompted; any other message loses it now. The messages of the owner for the
  // resident agent of a direct chat do not come this way but through its inbox (see ResidentSessions.handle), and no schedule goes into a session of the
  // resident (see Schedules.checkInto). Resolves to the prompted agent, or to nothing; rejects when the runtime fails.
  async prompt(
    a: App,
    b: Binding,
    t: Topic,
    msg: Message,
    { reacted }: { reacted?: Promise<Reaction | null> | '' } = {},
  ): Promise<AgentState | undefined> {
    let agent, origin;
    // Settled in the queue, so a later message that closes the topic finds this record.
    try {
      this.record(t, msg);
      // A resident session answers in the main flow, quoting the message of the owner that started the turn (see post), and so does a
      // notice that the message did not reach its agent.
      origin = this.turnOrigin(t, msg);
      if (t.resident) this.update(t, { resident: { ...t.resident, replyTo: origin } });
      agent = await this.forward(a, b, t, msg);
    } finally {
      const r = await reacted;
      if (agent && r) {
        r.stateSeq = agent.stateSeq;
        this.store.save();
      } else await this.reactions.drop(t, r);
    }
    if (agent && origin) await this.cot.open(a, t, origin, agent);
    return agent;
  }
  // The message that the turn of message msg in topic t answers in the chat, under which its COT goes: msg itself. In a resident session it
  // is only a message of the owner: what Bridge tells the resident is no message of the chat, and the replies of its turn go out as plain
  // messages (see post).
  turnOrigin(t: Topic, msg: Message) {
    if (t.resident && !msg.sender) return undefined;
    return msg.messageId;
  }
  // A message of a kind that Bridge cannot forward gets a notice in its thread, which opens no topic. Never rejects.
  async unsupported(a: App, b: Binding, msg: Inbound) {
    try {
      await this.reply(a, b.chatId, this.topicPlace(b, msg).rootId, { card: notice(unsupportedNotice) });
    } catch (e) {
      this.store.log('话题通知', `${b.name}：${brief(e)}`, 'error');
    }
  }
  // Sends message msg to the topic's agent, opening the topic first when it is new or failed, or when it ended and Bridge started it: a
  // reply continues the topic in its project, on its branch and with its agent configuration as it is now, resuming the agent session it
  // recorded where it can (see Lifecycle.open), and its workspace is prepared again, which restores one that the sweep removed (see Lifecycle.sweep). A topic still waiting for an agent to adopt, and an adopted one that ended, prompt nothing. The images and files of the message are written under the agent's working directory first (see Attachments.attach): the topic's
  // own for a topic that Bridge started, and for an adopted one what the runtime reports for the agent. Resolves to the prompted agent, or
  // to nothing when the message was not prompted.
  async forward(a: App, b: Binding, t: Topic, msg: Message) {
    if (t.state === 'closed' && !this.lifecycle.continuable(t)) return;
    if (t.state === 'choosing') {
      await this.notify(a, t, '请先在上面的卡片中选择要接管的 Agent');
      return;
    }
    let agent;
    if (t.state === 'ready') {
      agent = await this.lifecycle.alive(a, t);
      if (!agent && !this.lifecycle.continuable(t)) return;
    }
    // A failure that keeps the message from the agent is told to the thread, and to the topic that asked when the message is its own.
    // A start that found no client of the machine in keeps the message for it, when the machine is expected back (see holdable).
    const fail: Failure = (text, cause) =>
      cause && unreachable.includes(cause.code!) && this.holdable(t)
        ? this.hold(a, t, msg)
        : this.notifyFailure(a, t, text, msg);
    if (!agent && !(await this.lifecycle.open(a, b, t, fail))) return;
    // An adopted topic that gets here is ready, with its agent.
    const cwd = t.adopted ? agent!.cwd : t.cwd;
    const signed = this.signed(b, msg, await this.attachments.attach(a, t, msg, cwd));
    const thread = msg.inThread ? await this.threadContext.thread(a, b, t, msg, cwd) : undefined;
    const chain = msg.inReplyChain ? await this.threadContext.chain(a, b, t, msg, cwd) : undefined;
    const text = [msg.context, thread?.text, chain, signed].filter(Boolean).join('\n\n');
    let prompted;
    try {
      prompted = await this.runtime.prompt(this.target(t), t.agent, text);
    } catch (e) {
      if (e.code !== 'agent_blocked') throw e;
      await fail(`Agent ${t.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`);
      await this.requestCards.noticed(t);
      return;
    }
    this.turnStarted(t, prompted);
    this.store.log('消息投递', `${a.name} → ${b.name}：已发送到 ${t.agentName}`);
    if (thread?.seenUntil && thread.seenUntil > (t.contextAt ?? t.createdAt))
      this.update(t, { contextAt: thread.seenUntil });
    return prompted;
  }
  // Bridge gave the agent of topic t an input, which the agent started on, and prompted is the agent as the prompt resolved to it: the agent
  // is not idle (see Lifecycle.notIdle), and the turn of the input is followed for the agent that opened or asked t (see AwaitedTurns).
  // Every input that Bridge gives the agent of a topic comes here once the prompt went through: a message (see forward) and what waited for
  // the agent (see Handovers.give).
  turnStarted(t: Topic, prompted: AgentState) {
    this.lifecycle.notIdle(t);
    this.awaitedTurns.started(t, prompted);
  }
  // The prompt of message msg of binding b, with its sender in front where an agent can meet more than the owner: in a binding that is open to
  // its members every message names its sender, the owner as 所有者, and anywhere a message of a non-owner does. Without a sender, as for the
  // run of a schedule, and for the owner in a binding for the owner only, the prompt is as it is. A message of the asking agent is always
  // tagged, since a member of the thread may write in it too.
  signed(b: Binding, msg: Message, prompt: string) {
    if (msg.fromAsker) return `${askerTagOf(msg.fromAsker)} ${prompt}`;
    const { sender } = msg;
    return sender && (!sender.owner || openToMembers(b)) ? `${senderTag(sender)} ${prompt}` : prompt;
  }
  // Whether topic t was opened by an owner, which is what the owner's own path (see Messages) needs to know about it: a draft in the owner's
  // name that a member's topic produced is for the owner to confirm. A topic without an opener, such as one of before openers were recorded,
  // counts as opened by an owner.
  openedByOwner(t: Topic) {
    return t.opener?.owner !== false;
  }
  // Takes the agent list of machine m after each refresh (see AgentState in runtime.ts). The linked agent of a ready topic reports replySeq,
  // the seq of its latest reply (none for a runtime that keeps no replies), stateSeq, which grows with every status change, requestIds, and
  // its agent session, which the topic records right away (see keepSession), like how long the agent has been idle (see
  // Lifecycle.watchIdle). In the topic's queue, so that they never overlap with prompts: new replies are fetched and then the reactions of
  // ended turns removed (a failed fetch keeps the reactions for the next list), and the turns that the topic that opened or asked this one
  // waits on are settled, one that ended without a reply being told to it (see AwaitedTurns); the cards follow the requests (see
  // RequestCards.reconcile); a blocked agent gets its notice (see RequestCards.blocked); and last, so that it never holds back any of these,
  // the open COT follows the agent (see Cot.advance), after which an agent that is free gets the digests that wait for it (see
  // Handovers.give), a resident session whose day has ended moves towards its end (see ResidentSessions.rotate), and an agent that has sat
  // idle long enough exits (see Lifecycle.exitIdle); then a topic whose agent exited idle and that was handed something starts again (see
  // Lifecycle.wake). A topic without its linked agent in the list waits on no request, and ends when a list read in its queue confirms that
  // the agent is gone: this list may have been read before the topic claimed its agent. Once that is done, the inboxes of the resident
  // agents whose items this list may let through run their loop (see inboxDue). Never rejects; resolves when the work it queued is done.
  async sync(m: Machine, agents: AgentState[]) {
    await Promise.all(
      this.store.data.topics
        .filter((t) => t.machineId === m.id && t.state === 'ready')
        .map((t) => {
          const agent = linked(t, agents),
            seq = agent?.replySeq,
            fetch = hasNewReplies(t, seq);
          this.keepSession(t, agent);
          this.lifecycle.watchIdle(t, agent);
          const ids = requestIds(agent),
            cards = this.requestCards.hasChanges(t, ids),
            blocked = this.requestCards.blocked(t, agent, ids),
            cot = agent && hasCotNews(t, agent);
          // On every list, so that two lists in a row confirm a turn that ended without a reply.
          const silenceConfirmed = this.awaitedTurns.confirmedSilence(t, agent);
          const endedTurns = agent && this.awaitedTurns.hasEnded(t, agent);
          // A resident session whose day has ended writes its handoff and ends (see ResidentSessions.rotate); what waits for the resident goes to the
          // session after it (see ResidentSessions.deliverInbox).
          const rotating = Boolean(t.resident) && this.now() >= rotationAt(t.createdAt);
          // Digests wait for an agent that may be free once the work above is done, which closes the COT of a turn that ended.
          const give = agent && waitingHandovers(t) > 0 && idleAgent(agent);
          const idle = agent && this.lifecycle.idleExitDue(t, agent);
          if (
            agent &&
            !fetch &&
            !endedReactions(t, agent).length &&
            !cards &&
            blocked == null &&
            !cot &&
            !endedTurns &&
            !ending(t, agent) &&
            !give &&
            !rotating &&
            !idle
          )
            return;
          return enqueue(this.topicQueues, t.id, async () => {
            if (!agent) {
              if (cards) await this.requestCards.reconcile(m, t, ids);
              await this.lifecycle.alive(this.app(t.appId), t);
              return;
            }
            try {
              if (fetch) await this.pull(m, t, seq);
              await this.reactions.dropEnded(t, agent);
              // Only after the replies up to this list went out: one that failed to be fetched leaves the end for the next list, and the
              // turns that it ended too.
              if (ending(t, agent) && t.state === 'ready') await this.finish(t);
              if (endedTurns && t.state === 'ready') this.awaitedTurns.settle(t, agent, silenceConfirmed);
            } catch (e) {
              this.store.log('回复转发', `${t.agentName}：${brief(e)}`, 'error');
            }
            if (cards) await this.requestCards.reconcile(m, t, ids);
            if (blocked != null && t.state === 'ready' && t.blockedSeq !== blocked) {
              this.requestCards.markBlocked(t, blocked);
              await this.notify(this.app(t.appId), t, `Agent ${t.agentName} 正在终端里等待操作，请到终端里打开它处理`);
            }
            if (cot) await this.cot.advance(m, t, agent);
            if (give && t.state === 'ready' && free(t, agent)) await this.handovers.give(m, t);
            if (rotating && t.state === 'ready') await this.residentSessions.rotate(m, t, agent);
            if (idle && t.state === 'ready') await this.lifecycle.exitIdle(this.app(t.appId), t);
          }).catch((e) => this.store.log('话题通知', `${t.agentName}：${brief(e)}`, 'error'));
        }),
    );
    // After the work above, which may have handed something to such a topic, as the reply of a topic that it asked.
    await Promise.all(
      this.store.data.topics
        .filter((t) => t.machineId === m.id && t.idleExited)
        .map((t) => this.lifecycle.wake(t, agents)),
    );
    this.residentSessions.recoverHandoffs();
    await this.residentSessions.syncInboxes(m, agents);
  }
  // Records the agent session that agent, linked to topic t, reports, when it is not the one recorded (Claude's /clear starts another).
  // Recorded for all agent kinds so the console can locate transcripts even after a topic ends; whether a later start resumes it still
  // depends on resumableKinds (see Lifecycle.resumable). Outside the queue, since it waits for nothing and prompts do not read it. An adopted topic
  // keeps the session it adopted (see Adoption.adopt).
  // The record holds the directory of the session, which a later start compares with its own before it resumes the session (see
  // startAgentSession): t.cwd, because only a ready topic is synced, and the start that made it ready wrote the directory that it prepared
  // into t.cwd before it launched this agent there (see Lifecycle.open), or launched it in the t.cwd that a topic of before the projects
  // has. The directory that Herdr reports for the agent is not used, as it can be that of the shell in the pane and move with it. A report
  // of the session recorded changes nothing, so its directory never changes, and a record without one stays without: a later start
  // writes its own directory into t.cwd, which says nothing about where that session ran.
  keepSession(t: Topic, agent: AgentState | undefined) {
    const id = agent?.session;
    const kind = agent?.kind;
    if (t.adopted || !kind || !id || (t.session?.agent === kind && t.session.id === id)) return;
    this.update(t, { session: { agent: kind, id, ...(t.cwd && { dir: t.cwd }) } });
  }
  // A click on a request card or adopt picker card by someone on the app's allowlist (see Platforms).
  click(a: App, evt: Click) {
    if (evt.action?.value?.adopt) return this.adoption.choose(a, evt);
    return this.requestCards.click(a, evt);
  }
  // The id of the task of topic t, which it gets now if it has none: its goal is the message that opened the topic, or its title when that has
  // no text (or 'Feishu topic' when the title is empty too). A topic that began before tasks, and an adopted one, get theirs the first time something needs it.
  task(t: Topic): string {
    if (!t.taskId) {
      // A resident session has no one goal: its first message is only the first of the day, and its title names the day.
      const goal = t.resident ? t.title : t.task?.content.trim() || t.title || '飞书话题';
      t.taskId = this.tasks.create(goal).id;
      this.store.save();
    }
    return t.taskId;
  }
  // Records message msg, which is about to be given to the agent of topic t, as an input of its task, whose ref is the message id: the one
  // place every message of the agent goes through, whether it is a person's, the first one of the topic or the run of a schedule. A message that
  // is already an input (Feishu delivering it twice) is not added again. Never rejects: a task that cannot take it is only logged.
  record(t: Topic, msg: Message) {
    try {
      const task = this.task(t);
      // The owner wrote again: an ended task is open before its input is added, and an end that the agent asked for in this turn no longer stands.
      if (this.tasks.get(task).state !== 'open') this.tasks.reopen(task, 'the owner wrote again');
      if (t.endRequest) this.update(t, { endRequest: undefined });
      const recordedText = msg.context ? `${msg.context}\n\n${msg.content}` : msg.content;
      // A message of Feishu is an input once, under its id, as Feishu may deliver it twice. A message that has no id, such as one of an
      // agent, is none: nothing delivers it twice.
      const ref = msg.messageId ? 'feishu:' + msg.messageId : undefined;
      this.tasks.addInput(task, { text: recordedText, ...(msg.resources && { resources: msg.resources }) }, ref);
    } catch (e) {
      this.store.log('话题任务', `${t.agentName}：未能记录消息，${brief(e)}`, 'error');
    }
  }
  // Whether a draft that the agent of topic t wrote to go out as the owner (see Messages.draft) waits for the owner: for the decision, being
  // sent, or failed and waiting to be sent again. How it ends goes back to the agent (see Messages.tell).
  draftsWaiting(t: Topic) {
    if (!t.taskId) return false;
    return this.tasks
      .get(t.taskId)
      .deliveries.some(
        (d) =>
          'sink' in d.target && d.target.sink === ownerSinkName && ['awaiting', 'sending', 'failed'].includes(d.state),
      );
  }
  // Applies the end that the agent of topic t asked for (see AgentTasks) and forgets the request, whatever comes of it: a task that cannot end
  // (a draft became pending meanwhile, the policy refused) stays open, the failure is logged and the thread says why. A task that ended
  // drops the Feishu digests that wait for the agent (see Handovers.dropForEndedTask). Never rejects.
  async finish(t: Topic) {
    const r = t.endRequest;
    if (!r) return;
    this.update(t, { endRequest: undefined });
    let task;
    try {
      task = this.tasks.end(this.task(t), r.outcome, r.reason);
    } catch (e) {
      this.store.log('话题任务', `${t.agentName}：任务没有结束，${brief(e)}`, 'error');
      await this.notify(this.app(t.appId), t, `任务没有结束：${brief(e)}`);
      return;
    }
    if (task.state !== 'open') this.handovers.dropForEndedTask(t);
  }
  // Sends the agent's replies after t.replySeq, up to seq from the agent list, into the thread.
  async pull(m: Machine, t: Topic, seq: number) {
    const last = t.replySeq || 0,
      b = this.store.data.bindings.find((x) => x.id === t.bindingId);
    // Checked again in the queue: an earlier sync of the same list may have sent them, a message may have closed the topic or the binding is gone.
    if (!b || t.state !== 'ready' || seq === last) return;
    // Also read when the runtime counts from 1 again (see readNew).
    const a = this.app(t.appId),
      replies = await readNew(seq, last, (after) => this.runtime.replies(m, t.agent, after));
    for (const r of replies) {
      // At most once, like messages: the seq is on disk before the delivery, and a failed one is not sent again.
      this.update(t, { replySeq: r.seq });
      // Once the handoff is asked, nothing reaches the agent of a resident session any more (see ResidentSessions.takesInbox): what it says is the
      // handoff.
      if (t.resident?.handoffAskedAt != null) {
        this.residentSessions.keepHandoff(t, r.text);
        continue;
      }
      try {
        const d = await this.relay(t, r);
        if (d.state === 'failed') this.store.log('回复转发', `${b.name}：${t.agentName} 的回复${d.error}`, 'error');
        else this.store.log('回复转发', `${b.name}：已转发 ${t.agentName} 的回复`);
      } catch (e) {
        this.store.log('回复转发', `${b.name}：${t.agentName} 的回复未发出，${brief(e)}`, 'error');
      }
    }
  }
  // Records reply r of the agent of topic t as an output of its task and delivers it to the thread sink, which posts it as cards (see
  // threadSink); a topic that was asked also gives the reply to the topic that asked it (see Handovers.handBack). Resolves to the delivery,
  // failed when a card did not go out. A reply is never delivered twice: the caller keeps its seq.
  async relay(t: Topic, r: Pick<AgentReply, 'text' | 'truncated'>) {
    // First, so that every topic that is owed this reply still hears of it when the thread could not take it.
    for (const to of this.handbackTargets(t)) this.handovers.handBackReply(t, r.text, to);
    const task = this.task(t),
      output = this.tasks.addOutput(task, { text: r.text, ...(r.truncated && { truncated: true }) });
    return this.tasks.deliver(output.id, { sink: threadSinkName, to: task });
  }
  // The topics that are owed the next final reply or failure of topic t: the topic that asked it, for as long as it keeps asking
  // (t.askedBy, which this leaves as it is, since every later reply goes to the same place), and the first of pendingHandbacks, the
  // topics that sent t a message it did not ask for (see AgentTasks.continueAsked), which this takes off the list, since each is owed
  // only once; a topic that asked t and also sent it such a message still gets this reply twice, once for each. Both lists are usually
  // empty, so this is usually nothing.
  handbackTargets(t: Topic): string[] {
    const [next, ...rest] = t.pendingHandbacks ?? [];
    if (next !== undefined) this.update(t, { pendingHandbacks: rest });
    return [...(t.askedBy ? [t.askedBy] : []), ...(next !== undefined ? [next] : [])];
  }
  target(t: Topic) {
    const m = this.machine(t.machineId);
    if (!m.enabled) throw Error('机器连接已停用');
    return m;
  }
  update(t: Topic, fields: Partial<Topic>) {
    Object.assign(t, fields);
    this.store.save();
  }
  // Keeps what background ask title (see asks/asks.ts) has to tell topic topicId, which asked it, until the agent of the topic is free to
  // get it, as the replies of a topic asked in a chat are kept (see Handovers.handOver); kind says whether it is a reply or how the ask
  // went, which the line of the topic's thread names. id makes the same event told again, as after a restart, kept once. A topic that is
  // gone gets nothing. Until topics are sessions, which then get it from the session layer.
  handBackFromBackground(
    topicId: string,
    { id, text, title, kind }: { id: string; text: string; title: string; kind: 'reply' | 'progress' },
  ) {
    const t = this.store.data.topics.find((x) => x.id === topicId);
    if (!t) return;
    const what = kind === 'reply' ? '回复' : '进展';
    this.handovers.handOver(
      t,
      { id, text, notice: `已把后台话题「${title}」的${what}交给 Agent` },
      { kind: '话题提问', notGiven: (why) => `话题「${title}」的${what}没有交给它：${why}` },
    );
  }
  // Whether topic topicId still takes what comes back from what it asked (see Handovers.stillAsks), for the view of what the owner waits on
  // (see Asks.unanswered). Until topics are sessions.
  stillAsks(topicId: string) {
    const t = this.store.data.topics.find((x) => x.id === topicId);
    return Boolean(t && this.handovers.stillAsks(t));
  }
  // Notices the thread of topic t of a failure that kept message msg from its agent. When the message is the asking agent's, the same words go to
  // the topic that asked (see Handovers.handBack).
  async notifyFailure(a: App, t: Topic, text: string, msg: Message) {
    await this.notify(a, t, text);
    if (msg.fromAsker) for (const to of this.handbackTargets(t)) this.handovers.handBackFailure(t, text, to);
  }
  // Posts text as a notice where the messages of topic t go (see post).
  async notify(a: App, t: Topic, text: string) {
    try {
      await this.post(t, { card: notice(text) });
    } catch (e) {
      this.store.log('话题通知', `${a.name}：${brief(e)}`, 'error');
    }
  }
  // Posts content, {card}, where the messages of topic t go, and resolves to the id of the message: into the thread of the topic, or for a
  // session of the resident agent into the main flow of the direct chat, quoting the owner message that the current turn answers (the one
  // under its open COT, else the latest that the owner gave it) and as a plain message when the turn answers none (see turnOrigin). A
  // resident session records the message, so that a reply to it reaches the resident (see inResidentConversation). Rejects when Feishu
  // refuses it. A topic's root message that was withdrawn is abandoned instead of retried elsewhere (see isRootWithdrawn and Lifecycle.abandonWithdrawnRoot); the rejection still goes
  // to the caller, so a failed delivery is logged as it always is.
  async post(t: Topic, content: { card: object }) {
    const a = this.app(t.appId);
    if (!t.resident) {
      try {
        return await this.reply(a, t.chatId, t.rootId, content);
      } catch (e) {
        if (isRootWithdrawn(e)) await this.lifecycle.abandonWithdrawnRoot(a, t);
        throw e;
      }
    }
    const answered = t.cot?.origin ?? t.resident.replyTo;
    const id = answered ? await this.quote(a, t.chatId, answered, content) : await this.send(a, t.chatId, content);
    this.keepPosted(t, id);
    return id;
  }
  // Records message id as one that resident session t posted, keeping the latest postedLimit.
  keepPosted(t: Topic, id: string) {
    const resident = t.resident!;
    this.update(t, { resident: { ...resident, posted: [...resident.posted, id].slice(-postedLimit) } });
  }
}
