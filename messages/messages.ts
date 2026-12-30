import { createHash } from 'node:crypto';
import { isRecord } from '../store/core.ts';
import {
  agentPrefix,
  sourceCard,
  draftCard,
  draftNotes,
  judgmentLine,
  linksIn,
  oversized,
  reasonLimit,
  channelOf,
  personToMention,
} from '../feishu/outbound-cards.ts';
import { mentionsIn } from '../feishu/draft-mentions.ts';
import { latestForTask } from '../topics/task-routing.ts';
import { fits, notice } from '../feishu/message-cards.ts';
import { clip } from '../feishu/request-cards.ts';
import type { TopicRoute } from '../topics/task-routing.ts';
import type { Store } from './storage.ts';
import type { ChannelOperations } from '../capabilities/owner-channel.ts';
import type { Judgments, DraftRow } from './draft-judgments.ts';
import type { App } from '../feishu/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Mention } from '../capabilities/owner-channel.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Topics } from '../topics/topics.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { Addition, Address, Attachment, Body, DraftView } from '../feishu/outbound-cards.ts';
import type { DocRole, Outlook, Receipt } from '../feishu/outbound-cards.ts';
import { ownerRef } from '../capabilities/owner-channel.ts';
import type { OwnerMessage } from '../capabilities/owner-channel.ts';
import { brief, failure, imageType, noChannel } from './channel-way.ts';
import type { Expected, Origin, Routes } from './routes.ts';
import {
  attachmentsOut,
  endedUnsent,
  failedSend,
  longestReason,
  nextMessage,
  notOut,
  unansweredSend,
} from './send-words.ts';
import { boundRoute, type Outbox, type Progress } from './outbox.ts';
import { cutShort, unsettled } from '../tasks/task-core.ts';
import { refused } from '../tasks/decisions.ts';
import type { Tasks } from '../tasks/task-core.ts';
import { foundIn } from '../tasks/owner-waits.ts';
import type { WebDecision } from '../tasks/decisions.ts';
import type { Found } from '../tasks/owner-waits.ts';
import type { DraftWait } from '../tasks/waiting.ts';
import type { Delivery, Input, JournalRecord } from '../tasks/task-types.ts';
import type { CardActionResponse } from '@larksuite/channel';
// norn message on the control plane (see message-command.ts), built on the task core (see task-core.ts). The topic of the agent is a task (see Topics.task): a message that the agent brings in (attach) is an input of it, read by its id through the owner's
// channel so that where it came from is what Feishu says, not what the agent tells; a message that it drafts to send as the owner, a reply that
// quotes an input in its chat (reply) or a message to a chat (send), is an output delivered to the sink as-owner, whose policy asks for approval.
// The sink (see owner-sink.ts) sends by Feishu's own API or through the owner channel (see routes.ts), once someone on the app's allowlist clicks
// send on the draft's card in their direct chat with the bot (see Messages.post), or the owner sends it on the web page (see Messages.decide): what
// goes out in the owner's name is theirs to decide, and neither way goes through the agent. The thread shows all this as an observer of the task's
// journal (thread-cards): the source cards and the draft cards are drawn from the records, and what was clicked or decided on the web page turns
// into decisions of the core. The requests come through the client of the agent's machine like those of
// norn schedule, and the topic is that of the agent's pane (see Topics.callerId). Every message sent, and every send that failed, is logged as 消息.
// The agent can take back (withdraw) a draft of its topic that still waits for the owner, which ends it as the owner's 不发 does. A draft
// can carry images and files, which go out after its text, each as a message of its own, and ask for its chat to get access to the docs it
// links once it is sent; their bytes wait in the outbox (see outbox.ts) until the draft is sent or not sent.

const ops = ['attach', 'reply', 'send', 'withdraw'] as const;
type Op = (typeof ops)[number];
// The sink of the owner's messages, as the task core names it.
export const sinkName = 'as-owner';
// The note of a decision of the owner on the web page (see Messages.decide), by which the card tells where it was made. A click has none.
const webNote = 'on the web page';
// The note of the end of a draft whose confirm card Feishu refused, which its agent hears of as it drafts (see Messages.draft).
const cardRefusedNote = 'card refused';
// Where a draft goes, as the target of its delivery keeps it for the sink: the address of the message, and judging when the draft waits for
// the judgment before it waits for the owner, as decided once while the agent drafted it (see Messages.held), which a record of the draft
// that is seen again after a restart goes by.
type DraftAddress = Address & { judging?: true };
// A request of norn message as the client of the agent's machine passes it on: the agent's reference, whatever the op; attach and
// reply name a message by its id in the owner channel (messageId; that of reply is an input of the topic's task), send a chat (chatId), and reply and send
// carry the text, with @<name> in it for each of mentions, the images and files that go out after it (attachments, their bytes as base64) and
// docAccess, the role on the linked docs that the chat gets. withdraw names a draft by its delivery's id or a unique start of it (draftId).
export type Upload = { kind: 'image' | 'file'; name: string; data: string };
export type MessageRequest = {
  messageId?: string;
  chatId?: string;
  text?: string;
  mentions?: Mention[];
  attachments?: Upload[];
  docAccess?: DocRole;
  draftId?: string;
};
// What each op resolves to, for norn message to print (see message-command.ts): the input it added, whose body is the message as read, or the
// delivery whose card it posted or that it withdrew.
export type Answers = {
  attach: { input: Input & { body: OwnerMessage } };
  reply: { delivery: Delivery; judging?: true };
  send: { delivery: Delivery; judging?: true };
  withdraw: { delivery: Delivery; judging?: undefined };
};
export type MessageOps = { [K in Op]: { request: MessageRequest; answer: Answers[K] } };
// tasks is the task core, whose sink as-owner is that of ownerSink; topics are those of the bindings (see topics.ts); app(id) returns an app or
// throws; owner() is the machine whose client has the owner channel, null when no machine offers one, and it throws when several do; channel() is
// the channel's name as it was last announced, which stays while the machine is offline, or null when none ever was; channelOps reaches the client of a machine
// (see Clients.call); topics.postFor(id,{card}) posts a card where a topic talks (its thread, or the main flow of the direct chat for the
// resident agent) and resolves to its message id, send(app,chatId,{card}) posts one at the top level of a chat, and
// updateCard(app,messageId,card) replaces it; outbox keeps the bytes of attachments and the progress of sends, shared with ownerSink; now()
// is the clock; prefix says whether the text of a draft goes out behind the agent prefix through the owner channel (see agentPrefixFrom); and
// routes says which way a draft will go out.
type Deps = {
  tasks: Tasks;
  topics: Pick<Topics, 'callerId' | 'withTask' | 'actingMember' | 'postFor' | 'tellDraft'>;
  judgments: Judgments;
  judge?: { timeoutMs: number };
  app: (id: string) => App;
  owner: () => Machine | null;
  channel: () => string | null;
  channelOps: ChannelOperations;
  send: Platforms['send'];
  updateCard: Platforms['updateCard'];
  outbox: Outbox;
  prefix: boolean;
  routes: Pick<Routes, 'open' | 'expected' | 'unclear'>;
  now?: () => number;
};
// An error with a code, which the route of the judgment answers with.
const coded = (code: string, message: string) => Object.assign(Error(message), { code });
const toast = (type: string, content: string) => ({ toast: { type, content } });
// Why a draft is refused whose card Feishu would not take (see Messages.cardFits).
const cardTooLong = '正文太长，确认卡片放不下，请缩短';
// An id of the length of those that a card shows, for measuring one.
const anyId = '0'.repeat(36);
// How long the version of a draft is (see Messages.versionOf).
const versionLength = 16;
// Why the text of a draft cannot change when only its attachments are left to send.
const textWentOut = '正文已经发出，不能再修改';
// Why it cannot when Feishu's own API was asked to send it and gave no answer.
const textMayBeOut = '这条消息可能已经发出，正文不能再改：可以原样再发，或者不发';
// Why a text that the owner changed did not go out at once (see Messages.revise).
const wayChanged = '发送方式、账号或者会 @ 的人变了';
// How long a reply waits for its source to be read again, in ms (see Messages.addition).
const rereadMs = 5000;
// answer as the client of the agent's machine gets it: whose ids a draft holds, and what Bridge asked the channel for it, are the affair of
// Bridge (see Address).
function forClient(answer: Answers[Op]): Answers[Op] {
  if (!('delivery' in answer)) return answer;
  const { delivery } = answer;
  const { channel: _channel, addition: _addition, ...to } = (delivery.target as { to: Address }).to;
  return { ...answer, delivery: { ...delivery, target: { ...delivery.target, to } as Delivery['target'] } };
}
// How a draft ended, or that its send did not succeed, as its agent is told (see Messages.tell).
type DraftOutcome = 'judge' | 'confirmed' | 'edited' | 'dropped' | 'failed';
// What a drawing of the card of a draft shows besides the draft (see Messages.cardOf).
type DrawOptions = { notBegun?: string; onWeb?: boolean };
// The reasons with which the release before wrote down a send that got no answer as one that failed. They are what that release wrote, and
// stay so whatever failure says now.
const unansweredThen = ['所有者通道没有响应', '连接已断开'];
// Draft d in a line of the log.
const draftText = (d: Delivery) => `发到「${(d.target as { to: Address }).to.chatName}」的草稿（ID ${d.id}）`;
// The deps stay in deps: reply and call are also names of ops and of the method that dispatches them.
// editing holds the deliveries whose card shows the form of 修改, which withdraw leaves alone. It is not saved: after a restart a withdraw can
// replace an open form, whose submission then finds the draft not sent.
export class Messages {
  declare store: Store;
  declare deps: Omit<Required<Deps>, 'judge'> & Pick<Deps, 'judge'>;
  declare unposted: Set<string>;
  declare sweeping: boolean;
  declare posting: Set<string>;
  declare renders: number;
  declare refused: Map<string, string>;
  declare editing: Set<string>;
  // Starts the observer thread-cards, which shows the tasks of topics in their threads.
  constructor(store: Store, { now = Date.now, ...deps }: Deps) {
    this.store = store;
    this.deps = { ...deps, now };
    this.renders = 0;
    this.refused = new Map();
    this.editing = new Set();
    this.unposted = new Set();
    this.sweeping = false;
    this.posting = new Set();
    this.markUnanswered();
    deps.tasks.observe('thread-cards', (r) => this.view(r));
  }
  // At start: a send that a stop of Bridge cut before it was recorded, or that the release before wrote down as one that failed, got no
  // answer, which its progress says from then on, since the error of the delivery is that of the last send only.
  markUnanswered() {
    const { tasks, outbox } = this.deps;
    for (const d of tasks.deliveriesTo(sinkName, ['awaiting', 'failed'])) {
      if (d.error === null) continue;
      try {
        const progress = this.progress(d);
        // A record with a route says itself what may have gone out (see Progress).
        if (progress.route) continue;
        const next = nextMessage(d, progress);
        if (!next || progress.unanswered?.id === next.id) continue;
        // The whole error has to be the one of that release: the explanation of a refusal may end in the same words.
        const before = next.attachment ? notOut(attachmentsOut(progress), next.attachment) : '';
        const reason = unansweredThen.find((words) => d.error === before + words);
        if (d.error !== cutShort && !reason) continue;
        outbox.record(d.key, { ...progress, unanswered: { id: next.id, ...(reason && { reason }) } });
      } catch (e) {
        this.store.log('消息', `${draftText(d)}的发送记录没有更新：${brief(e)}`, 'error');
      }
    }
  }
  // Registers the operations of norn message, for the agents of sessions; each is done for the topic of the agent.
  register(commands: Commands) {
    for (const op of ops)
      commands.register('messages', op, {
        needs: 'session',
        words: 'norn message',
        run: async (caller, body) => forClient(await this.call(caller, op, body)),
      });
  }
  // Request op of caller, done for the topic of its agent. Resolves to what the agent reads, and rejects with what to tell it.
  async call(caller: Caller, op: Op, request: Record<string, unknown>): Promise<Answers[Op]> {
    const id = this.deps.topics.callerId(caller, 'norn message');
    const owner = this.deps.owner();
    if (!owner) throw Error(`${noChannel}：请所有者在一台机器的客户端配置里加上 ownerChannel`);
    // One operation at a time in a topic also keeps its task from being made twice.
    return this.deps.topics.withTask<Answers[Op]>(id, (task, t) => {
      switch (op) {
        case 'attach':
          return this.attach(task, request as MessageRequest, owner);
        case 'reply':
          return this.reply(task, { ...t, id }, request as MessageRequest, owner);
        case 'send':
          return this.send(task, { ...t, id }, request as MessageRequest, owner);
        case 'withdraw':
          return this.withdraw(task, request as MessageRequest);
      }
    });
  }
  // What a read of the owner channel for task asks besides: the ids of the open platform, when a draft of task can go out by it.
  officialIds(task: string): { officialIds?: true } {
    return this.deps.routes.open(this.appOfTask(task)) ? { officialIds: true } : {};
  }
  // Brings message messageId into the task: reads it through the owner's channel and adds it as an input, whose ref is its id. The
  // core returns the same input for a message that is already one; its source card is drawn from the journal.
  async attach(task: string, request: MessageRequest, owner: Machine): Promise<Answers['attach']> {
    const messageId = this.id(request.messageId, '消息');
    let m: OwnerMessage;
    try {
      m = await this.deps.channelOps.ownerMessage(owner, { messageId, ...this.officialIds(task) });
    } catch (e) {
      throw Error(failure(owner, e));
    }
    const input = this.deps.tasks.addInput(task, m, this.refOf(messageId)) as Answers['attach']['input'];
    await this.deps.tasks.settled();
    return { input };
  }
  // Drafts a reply to input messageId of the task of topic t, in the chat of that message, and inside its thread when it is a reply in one.
  async reply(
    task: string,
    t: Readonly<Pick<Topic, 'id' | 'title' | 'opener'>>,
    request: MessageRequest,
    owner: Machine,
  ): Promise<Answers['reply']> {
    const messageId = this.id(request.messageId, '消息'),
      replied = { replyTo: messageId, ...this.channelNow() },
      source = this.quoted(task, replied);
    if (!source) throw Error('这条消息不在本话题的来源里，先用 attach 放进来');
    const { files, ...body } = this.checked(request);
    const { chatId, chatName, chatType, openChatId, inThread } = source;
    const address: Address = {
      chatId,
      chatName,
      chatType,
      ...(openChatId && { openChatId }),
      ...replied,
      ...(inThread && { thread: true }),
      ...(await this.addition(task, source, owner)),
    };
    const judging = await this.held(t);
    const quoted = this.quoted(task, address);
    const delivery = await this.draft(task, address, body, { topic: t.title, judging }, files, quoted);
    return { delivery, ...(judging && { judging }) };
  }
  // What source, the message that a reply of task answers, lacks of what sending the reply by Feishu's own API takes, for the address of the
  // draft: a message from before the owner logged in came without it, and so does one from an older channel. The message is read again for
  // it, for a short time only, as the agent waits; without an answer the draft goes through the channel. It is kept with the draft, because an
  // input of a task stays as the topic got it. Nothing is taken from an answer that is not of the same message.
  async addition(
    task: string,
    source: OwnerMessage,
    owner: Machine,
  ): Promise<Pick<Address, 'openChatId' | 'addition'>> {
    const { messageId, chatId, openChatId, at, sender, own, inThread, root } = source;
    const whole = openChatId && own !== undefined && sender.bot !== undefined && (root || !inThread);
    const asked = this.officialIds(task);
    if (whole || !asked.officialIds) return {};
    try {
      const m = await this.deps.channelOps.ownerMessage(owner, { messageId, ...asked }, { timeoutMs: rereadMs });
      const same = m.messageId === messageId && m.chatId === chatId && m.at === at && m.sender.id === sender.id;
      if (!same || Boolean(m.inThread) !== Boolean(inThread)) return {};
      const { bot } = m.sender;
      const addition: Addition = {
        ...(m.topicGroup && { topicGroup: true }),
        ...(m.root && { root: m.root }),
        ...(m.own !== undefined && { own: m.own }),
        ...(bot !== undefined && { bot }),
      };
      return { ...(!openChatId && m.openChatId && { openChatId: m.openChatId }), addition };
    } catch (e) {
      this.store.log('消息', `起草回复时没有读到来源缺少的官方信息：${failure(owner, e)}`);
      return {};
    }
  }
  // Drafts a message to chat chatId, which it reads through the owner's channel.
  async send(
    task: string,
    t: Readonly<Pick<Topic, 'id' | 'title' | 'opener'>>,
    request: MessageRequest,
    owner: Machine,
  ): Promise<Answers['send']> {
    const chatId = this.id(request.chatId, '聊天'),
      { files, ...body } = this.checked(request),
      channel = this.channelNow();
    let chat;
    try {
      chat = await this.deps.channelOps.ownerChat(owner, { chatId, ...this.officialIds(task) });
    } catch (e) {
      throw Error(failure(owner, e));
    }
    const judging = await this.held(t);
    const delivery = await this.draft(task, { ...chat, ...channel }, body, { topic: t.title, judging }, files);
    return { delivery, ...(judging && { judging }) };
  }
  // Takes back draft draftId of the task while it waits for the owner, who did not change its text and is not doing it. Its card is redrawn
  // from the journal, which records the decision as withdrawn. A draft that was sent, is being sent, failed after the owner's 发送, or was not
  // sent is refused with what the agent can do instead.
  async withdraw(task: string, request: MessageRequest): Promise<Answers['withdraw']> {
    const id = this.id(request.draftId, '草稿');
    const found = this.deps.tasks
      .get(task)
      .deliveries.filter((d) => 'sink' in d.target && d.target.sink === sinkName && d.id.startsWith(id));
    if (found.length > 1) throw Error(`有多个草稿的 ID 以 ${id} 开头，请写完整的 ID`);
    const d = found[0];
    if (!d) throw Error(`本话题没有 ID 以 ${id} 开头的草稿：只能撤回这个话题里起草的草稿，ID 见 reply 或 send 的输出`);
    if (d.state === 'sending') throw Error('这份草稿正在发送，不能撤回');
    if (d.state === 'delivered') throw Error('这份草稿已经发出，不能撤回');
    if (d.state === 'rejected') throw Error('这份草稿已经不发了，不用撤回');
    // Also one that was put back to waiting as the owner sent it again, when Bridge stopped then.
    if (d.error !== null) {
      const unsure = unansweredSend(d, this.progress(d));
      const how = unsure ? '发送没有结果，消息可能已经发出' : '没有发出去';
      throw Error(`所有者点过「发送」但${how}，不能撤回：由所有者在卡片上重试或者点「不发」`);
    }
    if (this.editing.has(d.id)) throw Error('所有者正在修改这份草稿，不能撤回：等所有者改完发送或者取消修改');
    // What the owner wrote was saved without going out (see revise).
    if (!this.asDrafted(d)) throw Error('所有者改过这份草稿的正文，不能撤回：由所有者在卡片上发送或者点「不发」');
    const delivery = this.deps.tasks.withdraw(d.id);
    await this.deps.tasks.settled();
    return { delivery };
  }
  // The ref of the input that message messageId of the owner channel is; empty when the channel has never been named, which no input has.
  refOf(messageId: string) {
    const channel = this.deps.channel();
    return channel ? ownerRef(channel, messageId) : '';
  }
  // The channel that a message is drafted with now, for its address.
  channelNow(): Pick<Address, 'channel'> {
    const channel = this.deps.channel();
    return channel ? { channel } : {};
  }
  // The message that a draft of task to address to answers, if it answers one, as the topic got it from the channel of the draft, with what the
  // channel said of it only as the draft was made.
  quoted(task: string, to: Pick<Address, 'replyTo' | 'channel' | 'addition'>): OwnerMessage | undefined {
    const channel = channelOf(to, this.deps.channel());
    if (!to.replyTo || !channel) return undefined;
    const source = this.deps.tasks.inputByRef(task, ownerRef(channel, to.replyTo))?.body as OwnerMessage | undefined;
    if (!source || !to.addition) return source;
    const { bot, ...more } = to.addition;
    return { ...more, ...source, sender: { ...(bot !== undefined && { bot }), ...source.sender } };
  }
  // Adds body as an output of task, with files as its attachments, and delivers it to as-owner at address, whose policy leaves it awaiting;
  // its card, which shows the title of topic, is drawn from the journal: held for the judgment first when judging says so (see held). A card
  // that would not fit is refused before anything is recorded, and so is a text of which nobody can tell for sure whom it mentions, when the
  // draft would go out by Feishu's own API (see Routes.unclear). The bytes of files go into the outbox, and out again when no draft is made; a
  // card that Feishu refuses rejects the delivery again (see view), which removes them.
  async draft(
    task: string,
    address: Address,
    body: Body,
    { topic, judging }: { topic: string; judging: boolean },
    files: { kind: Attachment['kind']; name: string; bytes: Buffer }[] = [],
    quoted?: OwnerMessage,
  ): Promise<Delivery> {
    const to: DraftAddress = { ...address, ...(judging && { judging: true }) };
    const target = { sink: sinkName, to },
      sized = files.map((f) => ({ kind: f.kind, name: f.name, size: f.bytes.length }));
    const whole = { ...body, ...(files.length && { attachments: sized.map((a) => ({ ...a, id: anyId })) }) };
    const app = this.appOfTask(task);
    const unclear = this.deps.routes.unclear({ app, confirmed: true, quoted, to, body: whole });
    if (unclear) throw Error(unclear);
    if (!this.cardFits(to, whole, { title: topic, app }, quoted)) throw Error(`${cardTooLong}后重新提交`);
    const attachments: Attachment[] = sized.map((a, i) => ({ ...a, id: this.deps.outbox.put(files[i].bytes) }));
    const { tasks } = this.deps;
    let delivery;
    try {
      delivery = await tasks.deliver(
        tasks.addOutput(task, { ...body, ...(attachments.length && { attachments }) }).id,
        target,
      );
    } catch (e) {
      this.deps.outbox.remove(attachments.map((a) => a.id));
      throw e?.code === 'ended'
        ? Error('这个任务已经结束，不能再起草消息：所有者在话题里再写一条消息后任务会重新打开')
        : e;
    }
    await tasks.settled();
    const reason = this.refused.get(delivery.id);
    if (reason !== undefined) {
      this.refused.delete(delivery.id);
      throw Error(`确认卡片没有发出去：${reason}，请稍后重试`);
    }
    return tasks.delivery(delivery.id)!;
  }
  // Whether the card of a draft to address that says body, of the topic with the title topic, fits into a Feishu message, which every draft
  // has to: on it the owner sees what goes out and decides. app is that of the topic.
  cardFits(address: Address, body: Body, { title, app }: { title: string; app?: App }, quoted?: OwnerMessage): boolean {
    const now = this.deps.now();
    // With a login the card says how the draft goes out, and a reason can come up at any time until it did; measure both.
    const way = this.deps.routes.expected({ app, confirmed: true, quoted, to: address, body });
    const saysHow = way.by === 'official' || way.reason !== undefined;
    const sentBy = { app: app?.name ?? '', account: way.by === 'official' ? way.account.name : '' };
    // The ids that the card shows are UUIDs, so a probe with one of that length measures the real card.
    const probe: Delivery = {
      id: anyId,
      task: '',
      output: '',
      target: { sink: sinkName, to: address },
      body,
      key: '',
      state: 'awaiting',
      receipt: null,
      error: null,
      createdAt: now,
    };
    const card = draftCard(probe, 'pending', {
      topic: title,
      render: this.renders + 1,
      version: anyId.slice(0, versionLength),
      now,
      quoted,
      prefix: this.deps.prefix,
      ...(saysHow && { sentBy, notOfficial: longestReason }),
      // The card that a judgment to ask or a dry run gives has one more line; measure the longest.
      ...(this.deps.judge && { judgment: { send: false, reason: '字'.repeat(reasonLimit), dryRun: true, at: now } }),
    });
    return fits(card);
  }
  // The observer thread-cards: draws one record of a task of a topic in the topic's thread, then lets go of the attachments that it settles
  // (see clean), after the card that may still show what of them went out. A record that cannot be drawn is logged and skipped, never thrown,
  // so that one broken card does not stop the view of every later record.
  async view(r: JournalRecord): Promise<void> {
    try {
      await this.show(r);
    } catch (e) {
      this.store.log('消息', `话题里的卡片未能画出：${brief(e)}`, 'error');
    }
    try {
      this.clean(r);
    } catch (e) {
      this.store.log('消息', `草稿的附件未能删除：${brief(e)}`, 'error');
    }
  }
  // Removes the bytes of a draft once it was sent or not sent, and those of the drafts that failed in a task that ended, whose retry the
  // task core refuses from then on. The progress goes too once the draft was sent, or ended before anything went out: otherwise it says what
  // went out, for a card that is drawn later and for a task that is reopened.
  clean(r: JournalRecord) {
    const one = r.type === 'delivery.delivered' || r.type === 'delivery.rejected';
    if (!one && r.type !== 'task.ended') return;
    const settled = one ? [this.recorded(r)] : this.deps.tasks.deliveries(r.task, ['failed']);
    for (const d of settled) {
      if (!d || !('sink' in d.target) || d.target.sink !== sinkName) continue;
      this.deps.outbox.remove(((d.body as Body).attachments ?? []).map((a) => a.id));
      if (d.state === 'delivered' || (d.state === 'rejected' && this.surelyUnsent(d)))
        this.deps.outbox.remove([], [d.key]);
    }
  }
  // The delivery that journal record r is about, as it is now, if it is about one.
  recorded(r: JournalRecord): Delivery | undefined {
    return typeof r.data.delivery === 'string' ? this.deps.tasks.delivery(r.data.delivery) : undefined;
  }
  // What of the send of delivery d already went out, or may have.
  progress(d: Delivery): Progress {
    return this.deps.outbox.progress(d.key);
  }
  // Whether nothing of delivery d went out, nor may have.
  surelyUnsent(d: Delivery): boolean {
    const { text, unanswered } = this.progress(d);
    return !text && !unanswered;
  }
  // What a record changes where the topic talks (see Topics.post): a task that ended or reopened gets a notice with the reason; an input that is a message gets its source card. The cards of
  // deliveries are for the owners alone (see post): an awaiting delivery gets its draft card, or a redrawn one when a retry made it await again;
  // delivered, failed and rejected deliveries redraw it as sent, pending with the reason, and dropped; one that the judgment sent gets its record.
  async show(r: JournalRecord): Promise<void> {
    const latest = latestForTask(this.store.routes(), this.store.links, r.task);
    if (!latest) return;
    const ended =
      r.type === 'task.ended'
        ? (r.data.outcome === 'achieved' ? '任务已完成：' : '任务已放弃：') + String(r.data.reason)
        : r.type === 'task.reopened'
          ? '任务已重新打开'
          : '';
    if (ended) return void (await this.deps.topics.postFor(latest.id, { card: notice(ended) }));
    if (r.type === 'input.added') {
      const prefix = this.refOf('');
      if (!prefix || typeof r.data.ref !== 'string' || !r.data.ref.startsWith(prefix)) return;
      const input = this.deps.tasks.inputByRef(r.task, r.data.ref);
      if (input)
        await this.deps.topics.postFor(latest.id, { card: sourceCard(input.body as OwnerMessage, this.deps.now()) });
      return;
    }
    const d = this.recorded(r);
    if (!d || !('sink' in d.target) || d.target.sink !== sinkName) return;
    // A card that an earlier topic of the task posted stays in its own thread, which is where it is redrawn; a new one goes to the latest topic.
    const t =
      this.store
        .routes()
        .find((x) => this.store.links.idFor(x.id) === r.task && this.store.cards.primary(x.id, d.id)) ?? latest;
    const to = d.target.to as Address,
      { text } = d.body as Body;
    if (r.type === 'delivery.delivered' || r.type === 'delivery.rejected') this.editing.delete(d.id);
    const judged = this.deps.judgments.get(d.id);
    if (r.type === 'delivery.awaiting') {
      // The owner decided on the web page before this record came up here: no card asks for it any more.
      if (d.state === 'delivered' || d.state === 'rejected') return;
      if (this.store.cards.primary(t.id, d.id)) return this.draw(t, d, 'pending');
      // A draft that failed awaits again only while the decision to send it again is applied (see settle). One without a card, which Feishu
      // refused while the owner sent it on the web page, is not posted for that moment.
      if (!this.isFirstAwaiting(r, d)) return;
      // The first time the draft awaits, it is held for a judgment when that was decided as the agent drafted it (see draft), also for a
      // record that is seen again after a restart; a draft that the judgment already has is not.
      if ((d.target.to as DraftAddress).judging) return this.deps.judgments.hold(d.id, d.task, d.createdAt);
      if (judged) return;
      try {
        await this.postPending(t, d);
      } catch (e) {
        this.store.log('消息', `确认卡片没有发出去：${brief(e)}`, 'error');
        // Once the owner decided on the web page meanwhile, the draft stands as they decided, and its agent has nothing to draft again.
        if (this.recorded(r)?.state !== 'awaiting') return;
        this.refused.set(d.id, brief(e));
        await this.deps.tasks.decide(d.id, false, cardRefusedNote);
      }
    } else if (r.type === 'delivery.delivered') {
      this.store.log('消息', `以 ${(d.receipt as Receipt).owner} 的身份发到 ${to.chatName}：${clip(text, 40)}`);
      if (judged?.state === 'sent' && !this.store.cards.primary(t.id, d.id)) await this.postRecord(t, d);
      else await this.drawDecided(t, d);
      void this.tell(t.id, d, judged?.state === 'sent' ? 'judge' : this.edited(d) ? 'edited' : 'confirmed');
    } else if (r.type === 'delivery.failed') {
      this.store.log('消息', `发到 ${to.chatName}：${this.outcomeOf(d, 'failed').said}`, 'error');
      // The judgment sent it and the send failed: the owner has to decide now, with the pending card that shows why.
      if (judged?.state === 'sent' && !this.store.cards.primary(t.id, d.id)) {
        this.deps.judgments.setState(d.id, 'asking');
        await this.ask(this.deps.judgments.get(d.id)!);
      } else await this.draw(t, d, 'pending');
      void this.tell(t.id, d, 'failed');
    } else if (r.type === 'delivery.rejected') {
      await this.drawDecided(t, d);
      if (r.data.decision === 'rejected' && r.data.note !== cardRefusedNote) void this.tell(t.id, d, 'dropped');
    }
  }
  // Whether a draft that the agent of topic t makes now waits for the judgment before it waits for the owner: when the judgment is on and the
  // agent does not act for a member (see Topics.actingMember). What a member's topic, or a turn for a member, drafts in the owner's name
  // always goes to the owner's confirmation. reply and send decide it once, as the agent drafts, record it with the draft (see draft) and
  // tell the agent so (judging), so that what the agent is told and where the draft goes agree, whatever the agent does meanwhile.
  async held(t: Pick<Topic, 'id' | 'opener'>): Promise<boolean> {
    return Boolean(this.deps.judge) && !(await this.deps.topics.actingMember(t));
  }
  // Whether record r is the first time that delivery d awaits, as opposed to a retry of a draft that failed. Every time comes after the record
  // of the output that d hands over, so what is before that one need not be read.
  isFirstAwaiting(r: JournalRecord, d: Delivery): boolean {
    for (const earlier of this.deps.tasks.journalBack(d.task, r.seq)) {
      if (earlier.type === 'delivery.awaiting' && earlier.data.delivery === d.id) return false;
      if (earlier.type === 'output.added' && earlier.data.output === d.output) return true;
    }
    return true;
  }
  // The delivery of draft row, if it is still there.
  deliveryOf(row: DraftRow): Delivery | undefined {
    return this.deps.tasks.delivery(row.delivery);
  }
  // The topic that shows delivery id of task: the one that holds its card, else the latest topic of the task (see show).
  topicOf(task: string, id: string): TopicRoute | undefined {
    const topics = this.store.routes();
    return (
      topics.find((x) => this.store.links.idFor(x.id) === task && this.store.cards.primary(x.id, id)) ??
      latestForTask(topics, this.store.links, task)
    );
  }
  // Whether the judgment decides on draft d now, which no owner sees yet: it waits, held for the judgment, and its time is not up. A draft that
  // was made to be held is so from the start, before its record came up here (see show). With the judgment off nobody can judge, so the time of
  // a draft that was held before it went off is up at once.
  judging(d: Delivery): boolean {
    const { judge, judgments } = this.deps;
    if (d.state !== 'awaiting' || !judge || this.deps.now() >= d.createdAt + judge.timeoutMs) return false;
    if (!this.topicOf(d.task, d.id)) return false;
    const row = judgments.get(d.id);
    return row ? row.state === 'judging' : Boolean((d.target as { to: DraftAddress }).to.judging);
  }
  // The drafts that a judgment can still decide, the oldest first.
  holding(): DraftRow[] {
    return this.deps.judgments.inStates('judging').filter((row) => {
      const d = this.deliveryOf(row);
      return d !== undefined && this.judging(d);
    });
  }
  // Why draft d does not wait for the decision of an owner, as an owner who decides on it is told, or nothing when it does wait: awaiting it,
  // or failed and waiting to be sent again.
  notWaiting(d: Delivery): string | undefined {
    if (d.state === 'sending') return '正在发送，请稍候';
    if (d.state === 'delivered') return '这条消息已经发送';
    if (d.state === 'rejected') return '这条消息已取消发送';
    if (this.deps.tasks.state(d.task) !== 'open') return '这个任务已经结束，草稿不能再发送';
    if (this.judging(d)) return '助手还在判断这条草稿，没有交给所有者确认';
  }
  // Why the last send of draft d did not succeed, as its card and the web page tell the owner, whole (see failedSend).
  failureOf(d: Delivery): string | undefined {
    const failed = failedSend(d, this.progress(d));
    return failed?.hint ? `${failed.said}。${failed.hint}` : failed?.said;
  }
  // Where delivery id comes from, which decides the way it goes out (see Routes).
  originOf(id: string): Origin {
    const d = this.deps.tasks.delivery(id)!;
    return {
      app: this.appOf(this.topicOf(d.task, id)),
      confirmed: this.deps.judgments.get(id)?.state !== 'sent',
      quoted: this.quoted(d.task, (d.target as { to: Address }).to),
    };
  }
  // The app of topic, unless it was removed: such a one has no login, and the owner can still send what waits.
  appOf(topic: Pick<TopicRoute, 'appId'> | undefined): App | undefined {
    try {
      return topic && this.deps.app(topic.appId);
    } catch {
      return undefined;
    }
  }
  // The app from whose topic a draft made for task now goes out (see topicOf).
  appOfTask(task: string): App | undefined {
    return this.appOf(latestForTask(this.store.routes(), this.store.links, task));
  }
  // The way of draft d: the one that it goes on, else the one that it will probably take.
  wayOf(d: Delivery, progress: Progress): Expected {
    const { to } = d.target as { to: Address },
      body = d.body as Body;
    return boundRoute(progress, body) ?? this.deps.routes.expected({ ...this.originOf(d.id), to, body });
  }
  // The person whom draft d mentions by Feishu's own API besides those of its text, when it answers a message (see personToMention).
  answeredBy(d: Delivery): OwnerMessage['sender'] | undefined {
    const { to } = d.target as { to: Address };
    return personToMention({ to, body: d.body as Body, quoted: this.quoted(d.task, to) });
  }
  // How draft d goes out, as far as it is not in its text: by Feishu's own API these are the app, the account and everybody whom it mentions.
  // The owner channel is always the owner's own, and reads the text itself.
  sentAs(d: Delivery) {
    const way = this.wayOf(d, this.progress(d));
    if (way.by === 'channel') return [];
    const people = [this.answeredBy(d), ...(d.body as Body).mentions].filter((p) => p !== undefined);
    return [way.app, way.account.id, ...people.map(({ id, name }) => [id, name])];
  }
  // Whether the text of draft d can still change, by the progress of its send. Once Feishu's own API was asked to send it without an answer,
  // the owner can only send the same again, which adds nothing for some time. The channel takes another text, as it always did.
  editable(d: Delivery, progress: Progress): boolean {
    if (progress.text) return false;
    return !progress.unanswered || boundRoute(progress, d.body as Body)?.by === 'channel';
  }
  // The version of draft d as the owner sees it on its card or on the web page: all that decides what people get when it is sent now, and
  // whether they get it once more. That is what it says and carries, where it goes, by which way and as which account, whom Feishu's API
  // mentions, what of it went out, and which requests may have; and the key, under which Feishu and the owner channel tell a repetition from
  // another message, so that a text that was changed back is not the one from before. It is made of nothing that a restart changes, so a card
  // stays good through one.
  versionOf(d: Delivery): string {
    const progress = this.progress(d);
    const { text, attachments, unanswered } = progress;
    const { to } = d.target as { to: Address };
    const body = d.body as Body;
    const seen = [
      d.key,
      [to.channel, to.chatId, to.openChatId, to.replyTo, to.thread],
      [body.text, this.prefixed(d, progress), body.mentions.map(({ id, name }) => [id, name])],
      [(body.attachments ?? []).map(({ id }) => id), body.docAccess],
      this.sentAs(d),
      [Boolean(text), Object.keys(attachments), unanswered?.id, unanswered?.at, body.unansweredBefore],
    ];
    return createHash('sha256').update(JSON.stringify(seen)).digest('hex').slice(0, versionLength);
  }
  // Throws changed, and brings the card of draft d of topic t up to date, unless d is still what the owner saw as version when they decided to
  // send it, or to change its text when sending is false. It can have become something else since: they sent another text from elsewhere, a
  // send ended without an answer, or another account logged in, and Feishu may not have taken the card that says so. What names no version was
  // drawn by a release that did not know them, or is a page that does not send it. The owner then saw the draft as it was drafted, on its way
  // through the channel, and can send no other; the form that changes the text shows the way again.
  checkShown(t: TopicRoute, d: Delivery, version: unknown, { sending = true } = {}): void {
    if (version === undefined) {
      const progress = this.progress(d);
      const byChannel = this.wayOf(d, progress).by === 'channel';
      if (this.asDrafted(d) && !unansweredSend(d, progress) && (byChannel || !sending)) return;
    } else if (version === this.versionOf(d)) return;
    this.editing.delete(d.id);
    void this.draw(t, d, 'pending');
    throw refused('changed', '内容或发送方式已经变了，请看最新的卡片');
  }
  // What the owner has to know of way, by which a draft goes out: a draft without a login takes the usual way, of which nothing is said.
  outlook(way: Expected): Outlook {
    if (way.by === 'official') return { sentBy: { app: way.appName, account: way.account.name } };
    return way.reason === undefined ? {} : { notOfficial: way.reason };
  }
  // Whether the text of draft d goes out behind the agent prefix, with progress for what of its send went out: a text that went out keeps the
  // prefix that it went out with, whatever the switch says now.
  prefixed(d: Delivery, progress: Progress): boolean {
    if (progress.text) return Boolean(progress.prefixed);
    return this.deps.prefix && this.wayOf(d, progress).by === 'channel';
  }
  // The drafts that wait for the decision of an owner (see notWaiting), whether or not their card reached Feishu, each with the topic that
  // shows it (see topicOf) and what the card tells: whom it goes to, all that it says and what it answers, what it carries, what the judge made
  // of it, and why its last send failed; and since when it waits: when the agent drafted it.
  waitingDrafts(): Promise<Found<DraftWait>> {
    const drafts = this.deps.tasks.deliveriesTo(sinkName, ['awaiting', 'failed']);
    return foundIn(drafts, draftText, (d) => {
      if (this.notWaiting(d) !== undefined) return [];
      const topic = this.topicOf(d.task, d.id);
      if (!topic) return [];
      const { to } = d.target as { to: Address };
      const { text, attachments = [], docAccess } = d.body as Body;
      const quoted = this.quoted(d.task, to);
      const progress = this.progress(d);
      const judgment = judgmentLine(this.deps.judgments.get(d.id)?.judgment ?? undefined);
      const failure = this.failureOf(d);
      const notes = Object.values(
        draftNotes(d, { ...this.outlook(this.wayOf(d, progress)), quoted, textOut: Boolean(progress.text) }),
      ) as string[];
      const draft: DraftWait = {
        kind: 'draft',
        topic,
        draftId: d.id,
        version: this.versionOf(d),
        to: { chatId: to.chatId, name: to.chatName, direct: to.chatType === 'p2p' },
        text,
        ...(this.prefixed(d, progress) && { prefix: agentPrefix }),
        ...(quoted && { replyTo: { sender: quoted.sender.name, text: quoted.text, at: quoted.at } }),
        ...(to.thread && { thread: true }),
        attachments: attachments.map(({ kind, name, size }) => ({ kind, name, size })),
        ...(docAccess && { docAccess }),
        ...(notes.length && { notes }),
        ...(judgment && { judgment }),
        ...(failure !== undefined && { failure }),
        editable: this.editable(d, progress),
        since: d.createdAt,
      };
      return [draft];
    });
  }
  // Applies a judgment to the draft with delivery id: to send it goes out as the owner, with a record card for the owners (see postRecord); to ask, or
  // as a dry run, the owner gets the confirm card. Rejects with code unknown_draft for a draft that Bridge never made as the owner, and
  // not_judging for one that is not held any more (judged, up, or taken back). Resolves to the state of the delivery.
  async judge(id: string, { send, reason, dryRun }: { send: boolean; reason: string; dryRun: boolean }) {
    const row = this.deps.judgments.get(id);
    if (!row)
      throw this.known(id) ? coded('not_judging', '这条草稿没有在等判断') : coded('unknown_draft', '没有这条草稿');
    const d = this.deliveryOf(row);
    if (!d || !this.judging(d)) throw coded('not_judging', '这条草稿已经不在等判断');
    const sendNow = send && !dryRun;
    this.deps.judgments.judge(id, { send, reason, dryRun, at: this.deps.now() }, sendNow ? 'sent' : 'asking');
    if (sendNow) return (await this.deps.tasks.decide(id, true)).state;
    await this.ask(this.deps.judgments.get(id)!);
    return 'awaiting';
  }
  // Whether delivery id is a draft that was made as the owner; a draft from before the judgment has no row.
  known(id: string): boolean {
    const d = this.deps.tasks.delivery(id);
    return d !== undefined && 'sink' in d.target && d.target.sink === sinkName;
  }
  // Posts the confirm card of the draft in row, which needs the owner, and records that it is posted. A card that cannot be posted is logged
  // once and tried again by the next sweep; the draft stays as it is. A call for a draft whose card is being posted returns at once: the card
  // is only recorded when its send returns, so without this a sweep that runs meanwhile would post a second card. Never rejects.
  async ask(row: DraftRow): Promise<void> {
    if (this.posting.has(row.delivery)) return;
    this.posting.add(row.delivery);
    try {
      await this.askOnce(row);
    } finally {
      this.posting.delete(row.delivery);
    }
  }
  async askOnce(row: DraftRow): Promise<void> {
    const d = this.deliveryOf(row),
      t = this.topicOf(row.task, row.delivery);
    // Sent on the web page, and not there yet: only the end of the send tells whether the owner has to be asked (see sweep).
    if (d?.state === 'sending') return;
    if (!d || !t || (d.state !== 'awaiting' && d.state !== 'failed') || this.store.cards.primary(t.id, d.id)) {
      this.deps.judgments.setState(row.delivery, 'asked');
      return;
    }
    try {
      await this.postPending(t, d);
      this.deps.judgments.setState(row.delivery, 'asked');
      this.unposted.delete(d.id);
    } catch (e) {
      if (!this.unposted.has(d.id)) this.store.log('消息', `确认卡片没有发出去：${brief(e)}`, 'error');
      this.unposted.add(d.id);
    }
  }
  // Moves the drafts along that time moves, which the server calls every few seconds: held drafts that are up go to the owner, and so does a draft
  // whose card could not be posted before. A draft that is not waiting any more is let go (see askOnce). The state is on disk, so a restart
  // keeps the time.
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const row of this.deps.judgments.inStates('judging', 'asking')) {
        const d = this.deliveryOf(row);
        if (row.state === 'judging' && !(d && this.judging(d))) this.deps.judgments.setState(row.delivery, 'asking');
        const now = this.deps.judgments.get(row.delivery)!;
        if (now.state === 'asking') await this.ask(now);
      }
    } finally {
      this.sweeping = false;
    }
  }
  // The confirm card of draft d in topic t, posted where the owner sees it (see post). When the owner decided on the web page before the card
  // was there, it shows that at once.
  async postPending(t: TopicRoute, d: Delivery): Promise<void> {
    await this.post(t, d.id, this.cardOf(t, d, 'pending'));
    const now = this.deps.tasks.delivery(d.id);
    if (!now || now.state === d.state) return;
    if (now.state === 'failed') await this.draw(t, now, 'pending');
    else if (now.state !== 'sending') await this.drawDecided(t, now);
  }
  // The record of a draft that the judgment sent, where the owners see it and nobody else does (see post): it shows the text that went out in
  // the owner's name, where it went and why the judge sent it, which the people of the topic's group must not read. The owner has nothing to
  // decide, and can say that it should have been asked. A record that reaches no owner is only logged: the message already went out, and
  // nothing about the send is retried or undone. Never rejects.
  async postRecord(t: TopicRoute, d: Delivery): Promise<void> {
    try {
      await this.post(t, d.id, this.cardOf(t, d, 'direct'));
    } catch (e) {
      this.store.log('消息', `直接发出的记录卡片没有发给所有者：${brief(e)}`, 'error');
    }
  }
  // Whether the owner changed the text of draft d before it went out.
  edited(d: Delivery): boolean {
    return (d.body as Body).text !== (this.deps.tasks.output(d.output).body as Body).text;
  }
  // Whether the text of draft d never changed. One that was changed back is another message for whoever gets it (see Tasks.revise). The text is
  // compared too, since a release before did not write down that it changed it.
  asDrafted(d: Delivery): boolean {
    if (this.edited(d)) return false;
    for (const r of this.recordsOf(d)) if (r.type === 'delivery.revised') return false;
    return true;
  }
  // How draft d ended or stands, for its agent and the log, and the name of that. A send without a result has a name of its own: it says
  // more than one that failed, and has to reach an agent that heard of such a one before (see tell). When the progress of d cannot be read,
  // nobody knows what went out, and that is all there is to say.
  outcomeOf(d: Delivery, how: DraftOutcome): { name: DraftOutcome | 'unanswered'; said: string } {
    if (how === 'judge') return { name: how, said: '助手判断后直接发出了' };
    if (how === 'confirmed') return { name: how, said: '所有者确认后发出了' };
    if (how === 'edited') return { name: how, said: '所有者改过后发出了' };
    try {
      const progress = this.progress(d);
      if (how === 'dropped')
        return {
          name: how,
          said: endedUnsent(d, progress, { unsent: '所有者没有发', stoppedSending: '所有者没有再发' }),
        };
      const failed = failedSend(d, progress);
      return { name: failed?.hint ? 'unanswered' : how, said: failed?.said ?? '' };
    } catch (e) {
      return { name: how, said: brief(e) };
    }
  }
  // Tells the agent of topic t how draft d ended, with the judgment on: an input of its session under draft-<name>:<delivery id> (see
  // outcomeOf), of which a session takes one, which the agent gets at once, without a word in the thread: that Bridge told the agent tells
  // the owner nothing to do, and what the agent replies to it shows there (see Topics.tell). The resident gets it whether its session is
  // open or not (see ResidentSessions.tell). Which other topics get it is theirs to say (see Topics.tellDraft). Never rejects.
  async tell(topicId: string, d: Delivery, how: DraftOutcome) {
    const t = this.store.routes().find((x) => x.id === topicId);
    if (!t || !this.deps.judge) return;
    const to = (d.target as { to: Address }).to;
    const { name, said } = this.outcomeOf(d, how);
    const ended = how === 'failed' ? `${clip(said, 400)}，等所有者处理` : said;
    const input = { id: `draft-${name}:${d.id}`, text: `[Bridge] 你起草发到「${to.chatName}」的消息：${ended}` };
    try {
      await this.deps.topics.tellDraft(t.id, input);
    } catch (e) {
      this.store.log('消息', `草稿的结果没有告诉 Agent：${brief(e)}`, 'error');
    }
  }
  // Posts card, the card of delivery id of topic t (its confirm card, or the record of a send that the judgment made), where the owners of the
  // topic's app see it and notice it: at the top level of the direct chat of each of them with the bot (see ownerChats), never in the thread
  // of the topic or in a group, whose people must not read what goes out in the owner's name, and records where it went: the first copy as
  // the card of the delivery, the others as its copies (see MessageCards.ids), so that a click on any copy finds it and a reply to any copy reaches
  // the topic (see Topics.draftCardTopic). A copy that Feishu refuses, as for an owner outside the availability of the app, is logged and the
  // others go on. Rejects when no copy went out.
  async post(t: TopicRoute, id: string, card: object): Promise<void> {
    const a = this.deps.app(t.appId);
    const posted: string[] = [],
      refused: Error[] = [];
    for (const to of this.store.ownerChats(a)) {
      try {
        posted.push(await this.deps.send(a, to, { card }));
      } catch (e) {
        refused.push(e);
      }
    }
    if (!posted.length) throw refused[0] ?? Error('应用没有所有者，卡片没有地方发');
    for (const e of refused) this.store.log('消息', `卡片没有发给其中一位所有者：${brief(e)}`, 'error');
    this.store.cards.recordDelivery(t.id, id, posted);
  }
  // At start, once app a is connected: the cards of drafts that still wait for the owner and sit in a thread, as an earlier version posted
  // them, are posted again in the direct chats of the owners (see post), and the old ones say that they moved (see 'moved' in draftCard).
  // Drafts that were decided have nothing left to click, so their cards stay. A card that cannot be posted stays where it is, to be moved by a
  // later start. Running it again moves nothing, since a card that moved is recorded in the owner chat list. Never rejects.
  async moveCards(a: App): Promise<void> {
    if (!this.store.ownerChats(a).length) return;
    const waiting = this.deps.tasks.deliveriesTo(sinkName, ['awaiting']);
    for (const t of this.store.routes().filter((x) => x.appId === a.id)) {
      const task = this.store.links.idFor(t.id);
      for (const { id } of waiting.filter((d) => d.task === task)) {
        const old = this.store.cards.primary(t.id, id);
        if (!old || this.store.cards.ownerChat(t.id).includes(id)) continue;
        // Moving the cards before this one took a while, in which the owner may have decided the draft.
        const d = this.deps.tasks.delivery(id);
        if (d?.state !== 'awaiting') continue;
        try {
          await this.postPending(t, d);
        } catch (e) {
          this.store.log('消息', `确认卡片没有移到私聊：${brief(e)}`, 'error');
          continue;
        }
        try {
          await this.deps.updateCard(a, old, this.cardOf(t, d, 'moved'));
        } catch (e) {
          this.store.log('消息', `旧的确认卡片未能更新：${brief(e)}`, 'error');
        }
      }
    }
  }
  // The card of delivery d of topic t as view, with why its last send did not succeed above its text, and why the one that the owner asked
  // for now did not begin (notBegun); onWeb says that the owner decided it on the web page. It also shows what the judgment made of the
  // draft.
  cardOf(t: TopicRoute, d: Delivery, view: DraftView, options: DrawOptions = {}): object {
    const { notBegun, onWeb } = options;
    const judgment = this.deps.judgments.get(d.id)?.judgment;
    const progress = this.progress(d);
    const failure = [this.failureOf(d), notBegun && `这次没有发送：${notBegun}`].filter(Boolean).join('\n');
    const stoppedSending = onWeb ? '已在网页上取消发送' : '已取消发送';
    const unsent = onWeb ? stoppedSending : '未发送';
    return draftCard(d, view, {
      topic: t.title,
      render: ++this.renders,
      version: this.versionOf(d),
      now: this.deps.now(),
      quoted: this.quoted(d.task, (d.target as { to: Address }).to),
      prefix: this.prefixed(d, progress),
      ...this.outlook(this.wayOf(d, progress)),
      textOut: Boolean(progress.text),
      editable: this.editable(d, progress),
      ...(failure && { failure }),
      ...(view === 'dropped' && { ended: endedUnsent(d, progress, { unsent, stoppedSending }) }),
      ...(judgment && { judgment }),
      ...(onWeb && { onWeb }),
    });
  }
  // Draws the card of delivery d of topic t, which was sent or ended, as it ended and where the owner decided that.
  async drawDecided(t: TopicRoute, d: Delivery): Promise<void> {
    const decided = this.decisionOn(d);
    const view = d.state === 'delivered' ? 'sent' : decided?.data.decision === 'withdrawn' ? 'withdrawn' : 'dropped';
    await this.draw(t, d, view, { onWeb: decided?.data.note === webNote });
  }
  // The record of the decision on delivery d: of what sent it the last time, or ended it.
  decisionOn(d: Delivery): JournalRecord | undefined {
    for (const r of this.recordsOf(d)) if (r.type === 'delivery.sending' || r.type === 'delivery.rejected') return r;
  }
  // The records about delivery d, the latest first. Every one comes after that of the output that d hands over, so none is before it.
  *recordsOf(d: Delivery): Generator<JournalRecord, void> {
    for (const r of this.deps.tasks.journalBack(d.task)) {
      if (r.data.delivery === d.id) yield r;
      if (r.type === 'output.added' && r.data.output === d.output) return;
    }
  }
  // Replaces the card of delivery d of topic t, and each of its copies (see MessageCards.ids), as view (see cardOf). A delivery that has no card
  // yet is not drawn. A failed replacement is only logged: in particular, it never turns a successful send into a retry. Never rejects.
  async draw(t: TopicRoute, d: Delivery, view: DraftView, options?: DrawOptions): Promise<void> {
    const cards = this.store.cards.ids(t.id, d.id);
    if (!cards.length) return;
    let card: object;
    try {
      card = this.cardOf(t, d, view, options);
    } catch (e) {
      return this.store.log('消息', `确认卡片未能画出：${brief(e)}`, 'error');
    }
    for (const cardId of cards) {
      try {
        await this.deps.updateCard(this.deps.app(t.appId), cardId, card);
      } catch (e) {
        this.store.log('消息', `确认卡片未能更新：${brief(e)}`, 'error');
      }
    }
  }
  // The topic and the delivery of delivery id, for an app, for a click on the card, or a copy of it, with message id messageId. Of the topics
  // that hold the task of the delivery, the topic is the one that has the card, so that a card of an earlier thread is still redrawn there,
  // else (the click came before the post that posted it returned) the topic of the task (see latestForTask). A click on a card of before the
  // task core, or of another app, finds none.
  find(a: App, id: string, messageId: string): { topic: TopicRoute; delivery: Delivery } | undefined {
    const delivery = this.deps.tasks.delivery(id);
    if (!delivery) return;
    const held = this.store.routes().filter((x) => x.appId === a.id && this.store.links.idFor(x.id) === delivery.task);
    const topic =
      held.find((x) => this.store.cards.ids(x.id, id).includes(messageId)) ??
      latestForTask(held, this.store.links, delivery.task);
    return topic && { topic, delivery };
  }
  // A click on a draft card from someone on the app's allowlist (see Platforms.cardAction), answered at once: send, edit, drop or cancel
  // (see draftCard in outbound-cards.ts). The delivery's own state, which the core changes synchronously, guards against a second click.
  click(a: App, evt: Click): CardActionResponse {
    const v = evt.action?.value || {},
      found = typeof v.deliveryId === 'string' ? this.find(a, v.deliveryId, evt.messageId) : undefined;
    if (!found || !v.draft || !['send', 'edit', 'drop', 'cancel', 'correct'].includes(v.draft))
      return toast('info', '这张卡片已失效');
    const { topic, delivery: d } = found;
    // Feishu can deliver the click before the reply that posted the card returned its message id.
    this.store.cards.recordClick(topic.id, d.id, evt.messageId);
    if (v.draft === 'correct') return this.correct(topic, d);
    const notWaiting = this.notWaiting(d);
    if (notWaiting !== undefined) return toast('info', notWaiting);
    if (v.draft !== 'edit') this.editing.delete(d.id);
    if (v.draft === 'cancel') {
      void this.draw(topic, d, 'pending');
      return toast('info', '已取消修改');
    }
    if (v.draft === 'send' || v.draft === 'edit') {
      try {
        // A card that names its version has no 修改 once the text went out.
        if (v.draft === 'edit' && v.version === undefined && this.progress(d).text) return toast('info', textWentOut);
        this.checkShown(topic, d, v.version, { sending: v.draft === 'send' });
      } catch (e) {
        return toast('error', brief(e));
      }
    }
    if (v.draft === 'edit') {
      this.editing.add(d.id);
      void this.draw(topic, d, 'editing');
      return toast('info', '请修改正文');
    }
    void this.applyClick(topic, d, v.draft === 'send', { text: evt.action.formValue?.text, version: v.version });
    return toast('info', v.draft === 'send' ? '正在发送' : '已取消发送');
  }
  // Applies a click of 发送, with the text of the form when the card showed one, or of 不发 to delivery d. A 发送 that could not even begin shows
  // why on the card, as long as the draft still waits; how a send ended is drawn from the journal (see show). Never rejects.
  async applyClick(t: TopicRoute, d: Delivery, approve: boolean, seen: { text?: unknown; version?: unknown }) {
    try {
      await this.settle(d.id, approve, seen);
    } catch (e) {
      // The card shows by now what changed.
      if (e.code === 'changed') return;
      const notBegun = brief(e) || '未知错误';
      const { to } = d.target as { to: Address };
      this.store.log('消息', `发到 ${to.chatName}：没有发送，${notBegun}`, 'error');
      const now = this.deps.tasks.delivery(d.id);
      if (approve && now && this.notWaiting(now) === undefined) await this.draw(t, now, 'pending', { notBegun });
    }
  }
  // What the owner decided on the web page about the draft with delivery id (see ApiPending): send, with text when they changed it, or drop.
  // version is that of the draft as the page showed it. Resolves once the draft went out or ended, which its card then shows. Rejects with
  // invalid_request for what cannot be done or sent, with changed when the draft is not what the page showed (see checkShown), when it is not
  // with the new text (see revise), or when its text can only be sent again as it is (see editable), with settled when the draft does not wait
  // for the owner (see notWaiting), and with failed and the reason when the send failed: the draft then waits to be sent again.
  async decide(id: string, { action, text, version }: WebDecision): Promise<void> {
    if (action !== 'send' && action !== 'drop') throw refused('invalid_request', '草稿只能发送或者取消发送');
    if (action === 'send') {
      const { topic, delivery } = this.waiting(id);
      this.checkShown(topic, delivery, version);
    }
    const d = await this.settle(id, action === 'send', { text, version }, webNote);
    if (d.state === 'failed') throw refused('failed', this.failureOf(d) ?? '');
  }
  // A click of 这条该先问我 on the record of a draft that the judgment sent: the owner's correction, which the judgment reads from then on. It
  // changes nothing about the draft, which went out. Clicking again records nothing new.
  correct(t: TopicRoute, d: Delivery): CardActionResponse {
    if (this.deps.judgments.get(d.id)?.state !== 'sent') return toast('info', '这张卡片已失效');
    this.deps.judgments.correct(d.id, this.deps.now());
    void this.draw(t, d, 'corrected');
    return toast('info', '已记下');
  }
  // The draft with delivery id, which waits for the decision of an owner, and its topic; throws settled when there is none (see notWaiting).
  waiting(id: string): { topic: TopicRoute; delivery: Delivery } {
    const delivery = this.known(id) ? this.deps.tasks.delivery(id) : undefined;
    const topic = delivery && this.topicOf(delivery.task, id);
    if (!topic) throw refused('settled', '没有这条草稿');
    const notWaiting = this.notWaiting(delivery);
    if (notWaiting !== undefined) throw refused('settled', notWaiting);
    return { topic, delivery };
  }
  // Decides the draft with delivery id, for a click as for the web page: approve sends it, with text as its new text when given, and otherwise
  // it ends. The state of the draft is read here and moves on before anything is waited for, so of two decisions on it one takes effect,
  // and the other rejects with settled. A failed draft is put back to waiting first, since the decision is the approval. version is what the
  // owner saw of a draft that they send (see checkShown). note goes into the record of the decision. Resolves to the delivery as the decision
  // left it: sent, failed or ended.
  async settle(
    id: string,
    approve: boolean,
    { text, version }: { text?: unknown; version?: unknown },
    note?: string,
  ): Promise<Delivery> {
    const { tasks } = this.deps;
    let { topic, delivery: d } = this.waiting(id);
    // A page may send back the text that it shows, which is no change.
    const changed = approve && text !== undefined && text !== (d.body as Body).text;
    const body = changed ? this.rewritten(d, text) : undefined;
    this.editing.delete(id);
    try {
      if (d.state === 'failed') {
        await tasks.retry(id);
        // Another decision or another login can have come first meanwhile.
        ({ topic, delivery: d } = this.waiting(id));
        if (approve) this.checkShown(topic, d, version);
      }
      if (body) this.revise(topic, d, body);
      return await tasks.decide(id, approve, note);
    } catch (e) {
      // Another decision came first while the failed draft was put back.
      if (e.code === 'bad_state' || e.code === 'ended') throw refused('settled', '这条草稿已经处理过');
      throw e;
    }
  }
  // Gives draft d of topic t the new body, whose text the owner wrote. The channel stays the way of a draft that goes through it, since it can
  // know the text from before; everything else is found out anew for the new text. Throws changed when the draft then goes out otherwise than
  // the owner saw it while they wrote: the text is saved, and its card and the web page show how it goes out, for the owner to send it.
  revise(t: TopicRoute, d: Delivery, body: Body): void {
    const { tasks, outbox } = this.deps;
    const seen = this.sentAs(d);
    const { route } = this.progress(d);
    const revised = tasks.revise(d.id, body);
    // The record says that nothing of the new text went out, also when Bridge stopped during the send before (see markUnanswered).
    const kept = typeof route === 'object' && route.by === 'channel' ? route : 'choosing';
    outbox.record(revised.key, { route: kept, attachments: {} });
    outbox.remove([], [d.key]);
    if (JSON.stringify(this.sentAs(revised)) === JSON.stringify(seen)) return;
    void this.draw(t, revised, 'pending', { notBegun: `正文已保存，但${wayChanged}，请看过再发送` });
    throw refused('changed', `正文已保存，还没有发送：${wayChanged}，请看过最新的卡片再发送`);
  }
  // The body of draft d with text as its text, and without those mentions that the new text does not name any more: the channel gets everybody
  // whose @<name> is in the text, which it reads itself, and Feishu's own API only whom it surely mentions (see mentionsIn). The core gives
  // another body a new key, so the body itself keeps that a send of the text before got no answer. Throws invalid_request for a text that
  // cannot go out and for one whose card would not fit, as when an agent drafts it (see draft), and once the text of d went out or may have
  // (see editable).
  rewritten(d: Delivery, text: unknown): Body {
    const body = d.body as Body;
    const progress = this.progress(d);
    if (!this.editable(d, progress)) {
      const byChannel = boundRoute(progress, body)!.by === 'channel';
      throw refused(byChannel ? 'invalid_request' : 'changed', progress.text ? textWentOut : textMayBeOut);
    }
    if (typeof text !== 'string' || !text.trim()) throw refused('invalid_request', '正文不能为空');
    const forChannel: Body = {
      ...body,
      text,
      mentions: body.mentions.filter(({ name }) => text.includes('@' + name)),
      ...(unansweredSend(d, progress) && { unansweredBefore: true }),
    };
    const places = mentionsIn(text, forChannel.mentions, this.answeredBy({ ...d, body: forChannel }));
    const official: Body = {
      ...forChannel,
      mentions: forChannel.mentions.filter(({ id, name }) =>
        places.some(({ person }) => person.id === id && person.name === name),
      ),
    };
    const changed = this.wayOf({ ...d, body: official }, progress).by === 'official' ? official : forChannel;
    const { to } = d.target as { to: Address };
    const topic = this.topicOf(d.task, d.id);
    const where = { title: topic?.title ?? '', app: this.appOf(topic) };
    if (!this.cardFits(to, changed, where, this.quoted(d.task, to))) throw refused('invalid_request', cardTooLong);
    return changed;
  }
  // The text and mentions of a new draft, its images and files with their bytes, and its doc access. Whitespace-only text is empty, every
  // mention must be visible as @<name> in the text, every image must be one that Feishu shows as a picture, and a doc access needs a link.
  // Whether it is clear whom the text mentions depends on where the draft goes (see draft).
  checked(request: MessageRequest) {
    const { text } = request;
    if (typeof text !== 'string' || !text.trim()) throw Error('正文不能为空');
    const given = request.mentions ?? [];
    if (
      !Array.isArray(given) ||
      given.some((m) => !m || typeof m.id !== 'string' || !m.id.trim() || typeof m.name !== 'string' || !m.name.trim())
    )
      throw Error('提及的人无效，每项都要是 {id,name}');
    const mentions = given.map((m) => ({ id: m.id, name: m.name }));
    for (const { name } of mentions) if (!text.includes('@' + name)) throw Error(`正文里没有 @${name}`);
    const uploads = request.attachments ?? [];
    if (!Array.isArray(uploads)) throw Error('附件无效');
    const files = uploads.map((u) => {
      if (!isRecord(u) || (u.kind !== 'image' && u.kind !== 'file'))
        throw Error('附件只能是图片（image）或文件（file）');
      const name = typeof u.name === 'string' ? u.name.trim() : '';
      if (!name) throw Error('附件缺少文件名');
      if (name.length > 255) throw Error('文件名不能超过 255 个字');
      if (typeof u.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(u.data))
        throw Error(`${name} 的内容不是 base64`);
      const bytes = Buffer.from(u.data, 'base64');
      if (!bytes.length) throw Error(`${name} 是空的`);
      if (u.kind === 'image' && !imageType(bytes)) throw Error(`${name} 不是 PNG、JPEG、GIF、WebP 或 BMP 图片`);
      return { kind: u.kind, name, bytes };
    });
    const refused = oversized(files.map((f) => ({ kind: f.kind, name: f.name, size: f.bytes.length })));
    if (refused) throw Error(refused);
    const { docAccess } = request;
    if (docAccess !== undefined && docAccess !== 'view' && docAccess !== 'edit')
      throw Error('文档权限只能是 view（查看）或 edit（编辑）');
    if (docAccess && !linksIn(text).length) throw Error('正文里没有链接，没有可以开放权限的文档');
    return { text, mentions, ...(docAccess && { docAccess }), files };
  }
  // A nonempty external id, without the whitespace a shell argument can accidentally retain.
  id(value: unknown, label: string) {
    if (typeof value !== 'string' || !value.trim()) throw Error(`缺少${label} ID`);
    return value.trim();
  }
}

// Whether drafts go out behind the agent prefix through the owner channel, by BRIDGE_AGENT_MESSAGE_PREFIX of env: on, which is also the default, or off. Anything
// else is refused, so that a typo does not silently send messages without the prefix.
export function agentPrefixFrom(env: NodeJS.ProcessEnv): boolean {
  const value = env.BRIDGE_AGENT_MESSAGE_PREFIX?.trim() || 'on';
  if (value !== 'on' && value !== 'off') throw Error(`BRIDGE_AGENT_MESSAGE_PREFIX 只能是 on 或 off，现在是 ${value}`);
  return value === 'on';
}

// Whether drafts are held for a judgment, and for how long, by BRIDGE_DRAFT_JUDGE (on or off, which is the default) and
// BRIDGE_DRAFT_JUDGE_TIMEOUT_S (seconds, 300 by default) of env. Off is undefined. A bad value stops Bridge from starting, so that a typo does
// not leave drafts held for ever or never.
export function judgeFrom(env: NodeJS.ProcessEnv): { timeoutMs: number } | undefined {
  const value = env.BRIDGE_DRAFT_JUDGE?.trim() || 'off';
  if (value !== 'on' && value !== 'off') throw Error(`BRIDGE_DRAFT_JUDGE 只能是 on 或 off，现在是 ${value}`);
  if (value === 'off') return undefined;
  const seconds = env.BRIDGE_DRAFT_JUDGE_TIMEOUT_S?.trim() || '300';
  if (!/^[1-9][0-9]*$/.test(seconds)) throw Error(`BRIDGE_DRAFT_JUDGE_TIMEOUT_S 应为正整数的秒数，现在是 ${seconds}`);
  return { timeoutMs: Number(seconds) * 1000 };
}

// Only a draft produced after the input can stand in for its reply. Use journal order because an input and
// an output can share a timestamp. A retry of an earlier draft still belongs to the earlier output. The input is that of
// the turn that ended, so reading back from the latest record gets to it soon.
export function draftsWaiting(tasks: Tasks, task: string, inputRef: string) {
  const pending = new Set(
    tasks
      .deliveries(task, unsettled)
      .filter((d) => 'sink' in d.target && d.target.sink === sinkName)
      .map((d) => d.output),
  );
  if (!pending.size) return false;
  let drafted = false;
  for (const r of tasks.journalBack(task)) {
    if (r.type === 'input.added' && r.data.ref === inputRef) return drafted;
    if (r.type === 'output.added' && pending.has(String(r.data.output))) drafted = true;
  }
  return false;
}
