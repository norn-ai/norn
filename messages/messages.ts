import { publicText, isRecord } from '../store/core.ts';
import { sourceCard, draftCard, oversized, links, outgoingText, reasonLimit } from '../feishu/outbound-cards.ts';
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
import type { Address, Attachment, Body, DraftView, DocRole, Receipt } from '../feishu/outbound-cards.ts';
import { ownerRef } from '../capabilities/owner-channel.ts';
import type { OwnerMessage, Sent } from '../capabilities/owner-channel.ts';
import type { Outbox, Progress } from './outbox.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { DraftWait } from '../tasks/waiting.ts';
import type { Delivery, Input, JournalRecord, Sink } from '../tasks/task-types.ts';
import type { CardActionResponse } from '@larksuite/channel';
// norn message on the control plane (see message-command.ts), built on the task core (see task-core.ts). The topic of the agent is a task (see Topics.task): a message that the agent brings in (attach) is an input of it, read by its id through the owner's
// channel so that where it came from is what Feishu says, not what the agent tells; a message that it drafts to send as the owner, a reply that
// quotes an input in its chat (reply) or a message to a chat (send), is an output delivered to the sink as-owner, whose policy asks for approval.
// The sink sends through the owner channel, on the machine whose client loaded one (see owner-channel.ts), once someone on the app's allowlist clicks
// send on the draft's card in their direct chat with the bot (see Messages.post): what goes out in the owner's name is theirs to decide, and a click reaches Bridge from Feishu,
// past the agent. The thread shows all this as an observer of the task's journal (thread-cards): the source cards and the draft cards are drawn
// from the records, and clicks turn into decisions of the core. The requests come through the client of the agent's machine like those of
// norn schedule, and the topic is that of the agent's pane (see Topics.callerId). Every message sent, and every send that failed, is logged as 消息.
// The agent can take back (withdraw) a draft of its topic that still waits for the owner, which ends it as the owner's 不发 does. A draft
// can carry images and files, which go out after its text, each as a message of its own, and ask for its chat to get access to the docs it
// links once it is sent; their bytes wait in the outbox (see outbox.ts) until the draft is sent or not sent.

const ops = ['attach', 'reply', 'send', 'withdraw'] as const;
// How many characters of the text of a draft the view of what waits on the owner shows (see waitingDrafts): enough to tell the drafts apart.
const draftTextShown = 80;
type Op = (typeof ops)[number];
// The sink of the owner's messages, as the task core names it.
export const sinkName = 'as-owner';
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
// tasks is the task core, whose only sink is that of ownerSink; topics are those of the bindings (see topics.ts); app(id) returns an app or
// throws; owner() is the machine whose client has the owner channel, null when no machine offers one, and it throws when several do; channel() is
// the channel's name as it was last announced, which stays while the machine is offline, or null when none ever was; channelOps reaches the client of a machine
// (see Clients.call); topics.postFor(id,{card}) posts a card where a topic talks (its thread, or the main flow of the direct chat for the
// resident agent) and resolves to its message id, send(app,chatId,{card}) posts one at the top level of a chat, and
// updateCard(app,messageId,card) replaces it; outbox keeps the bytes of attachments and the progress of sends, shared with ownerSink; now()
// is the clock; prefix says whether the text of a draft goes out behind the agent prefix (see agentPrefixFrom).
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
  now?: () => number;
};
// What is wrong when no machine offers the owner channel.
const noChannel = '没有在线的机器提供所有者通道';
// A short, safe error explanation for an unexpected failure or a card-update log. A refusal of the owner channel keeps its full public explanation below.
const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);
// An error with a code, which the route of the judgment answers with.
const coded = (code: string, message: string) => Object.assign(Error(message), { code });
const toast = (type: string, content: string) => ({ toast: { type, content } });
// The reason a send or a read failed, shared by owner-channel calls and the sink. Unknown errors retain only their short public explanation.
function failure(owner: Machine | null, e: any) {
  if (!owner) return noChannel;
  if (e?.code === 'client_offline') return `${owner.name} 的 Bridge 客户端不在线`;
  if (e?.code === 'channel_unconfigured') return `${owner.name} 的 Bridge 客户端没有配置所有者通道`;
  if (e?.code === 'channel_unreachable' || e?.timedOut) return '所有者通道没有响应';
  if (e?.code === 'channel_refused') return '所有者通道拒绝了这次发送：' + publicText(e?.message);
  return brief(e) || '未知错误';
}
// How long an image or a file may take to reach Feishu through the owner channel, in ms.
const uploadMs = 120000;
// The type of an image by its first bytes, for the kinds that Feishu shows as pictures; undefined for anything else.
function imageType(b: Buffer) {
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (/^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp';
  if (b.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
}
// What a person calls attachment a: 图片 <name> or 文件 <name>.
const label = (a: Attachment) => `${a.kind === 'image' ? '图片' : '文件'} ${a.name}`;
// The sink as-owner of the task core: sends a body to an address as the owner through the owner channel, as a reply when the address has replyTo (inside
// the thread of the message it replies to when the address has thread), else to its chat. Its attachments follow in their order, each where
// the text went: to the chat, quoting the same message, or inside the same thread. Then the chat gets the role of docAccess on the docs that
// the owner channel finds in the sent text; that this fails does not undo the send, and the receipt says so. The delivery's key is the channel's client
// id of the text, which it sends at most once, and an attachment's id that of the attachment; the channel sends a file again on every request,
// so what went out is recorded in the outbox after each step, and a retry sends only the rest. It resolves to the receipt and rejects with
// the explanation of failure, which names what already went out.
export function ownerSink({
  owner,
  channelOps,
  outbox,
  prefix,
}: Pick<Deps, 'owner' | 'channelOps' | 'outbox' | 'prefix'>): Sink {
  return {
    async send(to, body, key) {
      const m = owner(),
        { text, mentions, attachments = [], docAccess } = body as Body,
        address = to as Address;
      if (!m) throw Error(failure(null, null));
      // Only a body with attachments can go out in part, so only its progress is kept.
      const progress: Progress = attachments.length ? outbox.progress(key) : { attachments: {} };
      let sent = progress.text;
      // A text that already went out keeps the prefix it went out with, whatever the switch says now.
      const prefixed = sent ? Boolean(progress.prefixed) : prefix;
      if (!sent) {
        try {
          const params = { clientId: key, text: outgoingText(text, prefixed), mentions };
          sent = (await (address.replyTo
            ? channelOps.ownerReply(m, {
                messageId: address.replyTo,
                ...params,
                ...(address.thread && { thread: true }),
              })
            : channelOps.ownerSend(m, { chatId: address.chatId, ...params }))) as Sent;
        } catch (e) {
          throw Error(failure(m, e));
        }
        progress.text = sent;
        if (prefixed) progress.prefixed = true;
        if (attachments.length) outbox.record(key, progress);
      }
      for (const [i, a] of attachments.entries()) {
        if (Object.hasOwn(progress.attachments, a.id)) continue;
        try {
          const bytes = outbox.read(a.id),
            data = bytes.toString('base64'),
            where = { chatId: address.chatId, ...(address.replyTo && { replyTo: address.replyTo }) };
          if (address.thread && a.kind === 'file' && !sent.threadRoot)
            throw Error('所有者通道没有说回复发进了哪个话题');
          const r =
            a.kind === 'image'
              ? await channelOps.ownerImage(
                  m,
                  {
                    ...where,
                    clientId: a.id,
                    name: a.name,
                    mimeType: imageType(bytes) ?? '',
                    data,
                    ...(address.thread && { thread: true }),
                  },
                  { timeoutMs: uploadMs },
                )
              : await channelOps.ownerFile(
                  m,
                  {
                    ...where,
                    clientId: a.id,
                    name: a.name,
                    data,
                    ...(address.thread && { threadRoot: sent.threadRoot }),
                  },
                  { timeoutMs: uploadMs },
                );
          progress.attachments[a.id] = r.messageId;
          outbox.record(key, progress);
        } catch (e) {
          throw Error(`正文${i ? `和前 ${i} 个附件` : ''}已发出，${label(a)} 没有发出去：${failure(m, e)}`);
        }
      }
      let docs = {};
      if (docAccess) {
        try {
          docs = await channelOps.ownerDocAccess(
            m,
            { messageId: sent.messageId, role: docAccess },
            { timeoutMs: 60000 },
          );
        } catch (e) {
          docs = { docs: [], docsError: failure(m, e) };
        }
      }
      const receipt: Receipt = {
        ...sent,
        ...(prefixed && { prefixed }),
        ...(attachments.length && { attachments: attachments.map((a) => progress.attachments[a.id] ?? null) }),
        ...docs,
      };
      return receipt;
    },
  };
}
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
    deps.tasks.observe('thread-cards', (r) => this.view(r));
  }
  // Registers the operations of norn message, for the agents of sessions; each is done for the topic of the agent.
  register(commands: Commands) {
    for (const op of ops)
      commands.register('messages', op, {
        needs: 'session',
        words: 'norn message',
        run: (caller, body) => this.call(caller, op, body),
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
          return this.reply(task, { ...t, id }, request as MessageRequest);
        case 'send':
          return this.send(task, { ...t, id }, request as MessageRequest, owner);
        case 'withdraw':
          return this.withdraw(task, request as MessageRequest);
      }
    });
  }
  // Brings message messageId into the task: reads it through the owner's channel and adds it as an input, whose ref is its id. The
  // core returns the same input for a message that is already one; its source card is drawn from the journal.
  async attach(task: string, request: MessageRequest, owner: Machine): Promise<Answers['attach']> {
    const messageId = this.id(request.messageId, '消息');
    let m: OwnerMessage;
    try {
      m = await this.deps.channelOps.ownerMessage(owner, { messageId });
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
  ): Promise<Answers['reply']> {
    const messageId = this.id(request.messageId, '消息'),
      quoted = this.quoted(task, messageId);
    if (!quoted) throw Error('这条消息不在本话题的来源里，先用 attach 放进来');
    const { chatId, chatName, chatType, inThread } = quoted;
    const { files, ...body } = this.checked(request);
    const judging = await this.held(t);
    const delivery = await this.draft(
      task,
      { chatId, chatName, chatType, replyTo: messageId, ...(inThread && { thread: true }) },
      body,
      { topic: t.title, judging },
      files,
      quoted,
    );
    return { delivery, ...(judging && { judging }) };
  }
  // Drafts a message to chat chatId, which it reads through the owner's channel.
  async send(
    task: string,
    t: Readonly<Pick<Topic, 'id' | 'title' | 'opener'>>,
    request: MessageRequest,
    owner: Machine,
  ): Promise<Answers['send']> {
    const chatId = this.id(request.chatId, '聊天'),
      { files, ...body } = this.checked(request);
    let chat;
    try {
      chat = await this.deps.channelOps.ownerChat(owner, { chatId });
    } catch (e) {
      throw Error(failure(owner, e));
    }
    const judging = await this.held(t);
    const delivery = await this.draft(task, chat, body, { topic: t.title, judging }, files);
    return { delivery, ...(judging && { judging }) };
  }
  // Takes back draft draftId of the task while it waits for the owner and the owner is not changing its text. Its card is redrawn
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
    if (d.state === 'failed')
      throw Error('所有者点过「发送」但没有发出去，不能撤回：由所有者在卡片上重试或者点「不发」');
    if (d.state === 'rejected') throw Error('这份草稿已经不发了，不用撤回');
    if (this.editing.has(d.id)) throw Error('所有者正在修改这份草稿，不能撤回：等所有者改完发送或者取消修改');
    const delivery = this.deps.tasks.withdraw(d.id);
    await this.deps.tasks.settled();
    return { delivery };
  }
  // The ref of the input that message messageId of the owner channel is; empty when the channel has never been named, which no input has.
  refOf(messageId: string) {
    const channel = this.deps.channel();
    return channel ? ownerRef(channel, messageId) : '';
  }
  // The message that input messageId of task is, if it is one.
  quoted(task: string, messageId: string): OwnerMessage | undefined {
    const ref = this.refOf(messageId);
    if (!ref) return undefined;
    return this.deps.tasks.get(task).inputs.find((i) => i.ref === ref)?.body as OwnerMessage | undefined;
  }
  // Adds body as an output of task, with files as its attachments, and delivers it to as-owner at address, whose policy leaves it awaiting;
  // its card, which shows the title of topic, is drawn from the journal: held for the judgment first when judging says so (see held). A card
  // that would not fit is refused before anything is recorded. The bytes of files go into the outbox, and out again when no draft is made; a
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
    const now = this.deps.now(),
      target = { sink: sinkName, to },
      sized = files.map((f) => ({ kind: f.kind, name: f.name, size: f.bytes.length }));
    // The ids that the card shows are UUIDs, so a probe of that length measures the real card.
    const probe: Delivery = {
      id: '0'.repeat(36),
      task,
      output: '',
      target,
      body: { ...body, ...(files.length && { attachments: sized.map((a) => ({ ...a, id: '0'.repeat(36) })) }) },
      key: '',
      state: 'awaiting',
      receipt: null,
      error: null,
      createdAt: now,
    };
    if (
      !fits(
        draftCard(probe, 'pending', {
          topic,
          render: this.renders + 1,
          now,
          quoted,
          prefix: this.deps.prefix,
          // The card that a judgment to ask or a dry run gives has one more line; measure the longest.
          ...(this.deps.judge && {
            judgment: { send: false, reason: '字'.repeat(reasonLimit), dryRun: true, at: now },
          }),
        }),
      )
    )
      throw Error('正文太长，确认卡片放不下，请缩短后重新提交');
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
    return tasks.get(task).deliveries.find((d) => d.id === delivery.id)!;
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
  // Removes the bytes and the progress of a draft once it was sent or not sent, and those of the drafts that failed in a task that ended,
  // whose retry the task core refuses from then on.
  clean(r: JournalRecord) {
    const one = r.type === 'delivery.delivered' || r.type === 'delivery.rejected';
    if (!one && r.type !== 'task.ended') return;
    const settled = this.deps.tasks
      .get(r.task)
      .deliveries.filter((d) => (one ? d.id === r.data.delivery : d.state === 'failed'));
    for (const d of settled)
      if ('sink' in d.target && d.target.sink === sinkName)
        this.deps.outbox.remove(
          ((d.body as Body).attachments ?? []).map((a) => a.id),
          [d.key],
        );
  }
  // What of the send of delivery d already went out, for a draft with attachments, the only kind that can go out in part.
  progress(d: Delivery): Progress | undefined {
    return (d.body as Body).attachments?.length ? this.deps.outbox.progress(d.key) : undefined;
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
      const input = this.deps.tasks.get(r.task).inputs.find((i) => i.id === r.data.input);
      const prefix = this.refOf('');
      if (prefix && typeof input?.ref === 'string' && input.ref.startsWith(prefix))
        await this.deps.topics.postFor(latest.id, { card: sourceCard(input.body as OwnerMessage, this.deps.now()) });
      return;
    }
    const d = this.deps.tasks.get(r.task).deliveries.find((x) => x.id === r.data.delivery);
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
      if (this.store.cards.primary(t.id, d.id)) return this.draw(t, d, 'pending');
      // The first time the draft awaits, it is held for a judgment when that was decided as the agent drafted it (see draft), also for a
      // record that is seen again after a restart; a retry of a draft that failed never is, and neither is a draft that the judgment
      // already has.
      if (this.isFirstAwaiting(r, d) && (d.target.to as DraftAddress).judging)
        return this.deps.judgments.hold(d.id, d.task, d.createdAt);
      if (judged) return;
      try {
        await this.postPending(t, d);
      } catch (e) {
        this.store.log('消息', `确认卡片没有发出去：${brief(e)}`, 'error');
        this.refused.set(d.id, brief(e));
        await this.deps.tasks.decide(d.id, false, undefined, 'card refused');
      }
    } else if (r.type === 'delivery.delivered') {
      this.store.log('消息', `以 ${(d.receipt as Sent).owner} 的身份发到 ${to.chatName}：${clip(text, 40)}`);
      if (judged?.state === 'sent' && !this.store.cards.primary(t.id, d.id)) await this.postRecord(t, d);
      else await this.draw(t, d, 'sent');
      void this.tell(t.id, d, judged?.state === 'sent' ? 'judge' : this.edited(d) ? 'edited' : 'confirmed');
    } else if (r.type === 'delivery.failed') {
      this.store.log('消息', `未能发到 ${to.chatName}：${d.error}`, 'error');
      // The judgment sent it and the send failed: the owner has to decide now, with the pending card that shows why.
      if (judged?.state === 'sent' && !this.store.cards.primary(t.id, d.id)) {
        this.deps.judgments.setState(d.id, 'asking');
        await this.ask(this.deps.judgments.get(d.id)!);
      } else await this.draw(t, d, 'pending');
      void this.tell(t.id, d, 'failed');
    } else if (r.type === 'delivery.rejected') {
      await this.draw(t, d, r.data.decision === 'withdrawn' ? 'withdrawn' : 'dropped');
      if (r.data.decision === 'rejected' && r.data.note !== 'card refused') void this.tell(t.id, d, 'dropped');
    }
  }
  // Whether a draft that the agent of topic t makes now waits for the judgment before it waits for the owner: when the judgment is on and the
  // agent does not act for a member (see Topics.actingMember). What a member's topic, or a turn for a member, drafts in the owner's name
  // always goes to the owner's confirmation. reply and send decide it once, as the agent drafts, record it with the draft (see draft) and
  // tell the agent so (judging), so that what the agent is told and where the draft goes agree, whatever the agent does meanwhile.
  async held(t: Pick<Topic, 'id' | 'opener'>): Promise<boolean> {
    return Boolean(this.deps.judge) && !(await this.deps.topics.actingMember(t));
  }
  // Whether record r is the first time that delivery d awaits, as opposed to a retry of a draft that failed.
  isFirstAwaiting(r: JournalRecord, d: Delivery): boolean {
    const first = this.deps.tasks
      .journal(d.task)
      .find((x) => x.type === 'delivery.awaiting' && x.data.delivery === d.id);
    return first?.seq === r.seq;
  }
  // The delivery of draft row, if its task still has it.
  deliveryOf(row: DraftRow): Delivery | undefined {
    return this.deps.tasks.get(row.task).deliveries.find((d) => d.id === row.delivery);
  }
  // The topic that shows delivery id of task: the one that holds its card, else the latest topic of the task (see show).
  topicOf(task: string, id: string): TopicRoute | undefined {
    const topics = this.store.routes();
    return (
      topics.find((x) => this.store.links.idFor(x.id) === task && this.store.cards.primary(x.id, id)) ??
      latestForTask(topics, this.store.links, task)
    );
  }
  // Whether the time of a held draft is up. With the judgment off nobody can judge, so a draft that was held before it went off is up at once.
  overdue(row: DraftRow): boolean {
    return !this.deps.judge || this.deps.now() >= row.createdAt + this.deps.judge.timeoutMs;
  }
  // The drafts that a judgment can still decide, the oldest first: held, not yet up, and still waiting for the owner.
  holding(): DraftRow[] {
    return this.deps.judgments.inStates('judging').filter((row) => {
      const d = this.deliveryOf(row);
      return d?.state === 'awaiting' && !this.overdue(row);
    });
  }
  // The drafts that wait for an owner to click 发送 on their card: of a task that is open, awaiting the decision or failed and waiting to be
  // sent again (an ended task refuses both), and not held for the judgment, which decides on them before any owner sees them (see holding).
  // Each with the topic that shows it (see topicOf), whom it goes to, the beginning of its text, why its last send failed, and since when
  // it waits: when the agent drafted it.
  waitingDrafts(): DraftWait[] {
    const judging = new Set(this.holding().map((row) => row.delivery));
    const taskIds = new Set(this.store.routes().flatMap((t) => this.store.links.idFor(t.id) ?? []));
    const drafts: DraftWait[] = [];
    for (const taskId of taskIds) {
      const task = this.deps.tasks.get(taskId);
      if (task.state !== 'open') continue;
      for (const d of task.deliveries) {
        const asOwner = 'sink' in d.target && d.target.sink === sinkName;
        if (!asOwner || !['awaiting', 'failed'].includes(d.state) || judging.has(d.id)) continue;
        const topic = this.topicOf(taskId, d.id);
        if (!topic) continue;
        const to = (d.target as { to: Address }).to;
        drafts.push({
          kind: 'draft',
          topic,
          draftId: d.id,
          to: to.chatName,
          direct: to.chatType === 'p2p',
          text: clip((d.body as Body).text, draftTextShown),
          ...(d.state === 'failed' && { failure: d.error ?? '' }),
          since: d.createdAt,
        });
      }
    }
    return drafts;
  }
  // Applies a judgment to the draft with delivery id: to send it goes out as the owner, with a record card for the owners (see postRecord); to ask, or
  // as a dry run, the owner gets the confirm card. Rejects with code unknown_draft for a draft that Bridge never made as the owner, and
  // not_judging for one that is not held any more (judged, up, or taken back). Resolves to the state of the delivery.
  async judge(id: string, { send, reason, dryRun }: { send: boolean; reason: string; dryRun: boolean }) {
    const row = this.deps.judgments.get(id);
    if (!row)
      throw this.known(id) ? coded('not_judging', '这条草稿没有在等判断') : coded('unknown_draft', '没有这条草稿');
    const d = this.deliveryOf(row);
    if (!d || row.state !== 'judging' || d.state !== 'awaiting' || this.overdue(row))
      throw coded('not_judging', '这条草稿已经不在等判断');
    const sendNow = send && !dryRun;
    this.deps.judgments.judge(id, { send, reason, dryRun, at: this.deps.now() }, sendNow ? 'sent' : 'asking');
    if (sendNow) return (await this.deps.tasks.decide(id, true)).state;
    await this.ask(this.deps.judgments.get(id)!);
    return 'awaiting';
  }
  // Whether delivery id is a draft that was made as the owner, found the slow way, since a draft from before the judgment has no row.
  known(id: string): boolean {
    return this.deps.tasks
      .list()
      .some((task) =>
        this.deps.tasks
          .get(task.id)
          .deliveries.some((d) => d.id === id && 'sink' in d.target && d.target.sink === sinkName),
      );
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
  // whose card could not be posted before. A draft that is not waiting any more is let go. The state is on disk, so a restart keeps the time.
  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const row of this.deps.judgments.inStates('judging', 'asking')) {
        const d = this.deliveryOf(row);
        if (row.state === 'judging') {
          if (d?.state !== 'awaiting') this.deps.judgments.setState(row.delivery, 'asked');
          else if (this.overdue(row)) this.deps.judgments.setState(row.delivery, 'asking');
        }
        const now = this.deps.judgments.get(row.delivery)!;
        if (now.state === 'asking') await this.ask(now);
      }
    } finally {
      this.sweeping = false;
    }
  }
  // The confirm card of draft d in topic t, posted where the owner sees it (see post).
  async postPending(t: TopicRoute, d: Delivery): Promise<void> {
    await this.post(t, d.id, this.cardOf(t, d, 'pending'));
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
    const output = this.deps.tasks.get(d.task).outputs.find((o) => o.id === d.output);
    return (d.body as Body).text !== (output?.body as Body | undefined)?.text;
  }
  // Tells the agent of topic t how draft d ended, with the judgment on: an input of its session under draft-<how>:<delivery id>, which the
  // agent gets at once, without a word in the thread: that Bridge told the agent tells the owner nothing to do, and what the agent
  // replies to it shows there (see Topics.tell). The resident gets it whether its session is open or not (see ResidentSessions.tell). A
  // topic without an open session has nobody to tell, and is not started again for it. Never rejects.
  async tell(topicId: string, d: Delivery, how: 'judge' | 'confirmed' | 'edited' | 'dropped' | 'failed') {
    const t = this.store.routes().find((x) => x.id === topicId);
    if (!t || !this.deps.judge || t.going || (!t.resident && t.state !== 'open')) return;
    const to = (d.target as { to: Address }).to;
    const ended = {
      judge: '助手判断后直接发出了',
      confirmed: '所有者确认后发出了',
      edited: '所有者改过后发出了',
      dropped: '所有者没有发',
      failed: `发送失败（${clip(String(d.error), 100)}），等所有者处理`,
    }[how];
    const input = { id: `draft-${how}:${d.id}`, text: `[Bridge] 你起草发到「${to.chatName}」的消息：${ended}` };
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
    for (const t of this.store.routes().filter((x) => x.appId === a.id && this.store.links.idFor(x.id))) {
      for (const d of this.deps.tasks.get(this.store.links.idFor(t.id)!).deliveries) {
        const old = this.store.cards.primary(t.id, d.id);
        if (!old || this.store.cards.ownerChat(t.id).includes(d.id) || d.state !== 'awaiting') continue;
        if (!('sink' in d.target) || d.target.sink !== sinkName) continue;
        try {
          const quoted = this.quoted(d.task, (d.target.to as Address).replyTo ?? '');
          await this.post(
            t,
            d.id,
            draftCard(d, 'pending', {
              topic: t.title,
              render: ++this.renders,
              now: this.deps.now(),
              quoted,
              prefix: this.deps.prefix,
            }),
          );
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
  // The card of delivery d of topic t as view, which also shows what the judgment made of it.
  cardOf(t: TopicRoute, d: Delivery, view: DraftView, failure?: string): object {
    const judgment = this.deps.judgments.get(d.id)?.judgment;
    return draftCard(d, view, {
      topic: t.title,
      render: ++this.renders,
      now: this.deps.now(),
      quoted: this.quoted(d.task, (d.target as { to: Address }).to.replyTo ?? ''),
      prefix: this.deps.prefix,
      progress: this.progress(d),
      ...(failure && { failure }),
      ...(judgment && { judgment }),
    });
  }
  // Replaces the card of delivery d of topic t, and each of its copies (see MessageCards.ids), as view, with failure above its text when given. A
  // delivery that has no card yet is not drawn. A failed replacement is only logged: in particular, it never turns a successful send into a
  // retry.
  async draw(t: TopicRoute, d: Delivery, view: DraftView, failure?: string): Promise<void> {
    const cards = this.store.cards.ids(t.id, d.id);
    if (!cards.length) return;
    const card = this.cardOf(t, d, view, failure);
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
    const held = this.store
      .routes()
      .filter(
        (x) =>
          x.appId === a.id &&
          this.store.links.idFor(x.id) &&
          this.deps.tasks.get(this.store.links.idFor(x.id)!).deliveries.some((d) => d.id === id),
      );
    const topic =
      held.find((x) => this.store.cards.ids(x.id, id).includes(messageId)) ??
      (held[0] && latestForTask(held, this.store.links, this.store.links.idFor(held[0].id)!));
    if (!topic) return;
    return {
      topic,
      delivery: this.deps.tasks.get(this.store.links.idFor(topic.id)!).deliveries.find((d) => d.id === id)!,
    };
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
    if (d.state === 'sending') return toast('info', '正在发送，请稍候');
    if (d.state === 'delivered') return toast('info', '这条消息已经发送');
    if (d.state === 'rejected') return toast('info', '这条消息已取消发送');
    if (v.draft === 'edit') {
      if (this.progress(d)?.text) return toast('info', '正文已经发出，不能再修改');
      this.editing.add(d.id);
      void this.draw(topic, d, 'editing');
      return toast('info', '请修改正文');
    }
    this.editing.delete(d.id);
    if (v.draft === 'cancel') {
      void this.draw(topic, d, 'pending');
      return toast('info', '已取消修改');
    }
    void this.settle(topic, d, v.draft === 'send', evt.action.formValue?.text);
    return toast('info', v.draft === 'send' ? '正在发送' : '已取消发送');
  }
  // A click of 这条该先问我 on the record of a draft that the judgment sent: the owner's correction, which the judgment reads from then on. It
  // changes nothing about the draft, which went out. Clicking again records nothing new.
  correct(t: TopicRoute, d: Delivery): CardActionResponse {
    if (this.deps.judgments.get(d.id)?.state !== 'sent') return toast('info', '这张卡片已失效');
    this.deps.judgments.correct(d.id, this.deps.now());
    void this.draw(t, d, 'corrected');
    return toast('info', '已记下');
  }
  // Decides delivery d after a click: send approves it, with an edited text as its new body (the core gives that a new key), dropping only those
  // mentions whose @name the new text no longer has; drop rejects it. A failed delivery is retried first, since the click is the approval.
  async settle(t: TopicRoute, d: Delivery, approve: boolean, edited?: unknown): Promise<void> {
    const { tasks } = this.deps,
      current = d.body as Body;
    let body: Body | undefined;
    try {
      if (approve) {
        if (typeof edited === 'string' && edited !== current.text)
          body = { ...current, text: edited, mentions: current.mentions.filter((m) => edited.includes('@' + m.name)) };
        if (!(body ?? current).text.trim()) throw Error('正文不能为空');
      }
      if (d.state === 'failed') await tasks.retry(d.id);
      await tasks.decide(d.id, approve, body);
    } catch (e) {
      this.store.log(
        '消息',
        `未能发到 ${(d.target as { to: Address }).to.chatName}：${brief(e) || '未知错误'}`,
        'error',
      );
      if (approve) await this.draw(t, d, 'pending', brief(e) || '未知错误');
    }
  }
  // The text and mentions of a new draft, its images and files with their bytes, and its doc access. Whitespace-only text is empty, every
  // mention must be visible as @<name> in the text, every image must be one that Feishu shows as a picture, and a doc access needs a link.
  checked(request: MessageRequest) {
    if (typeof request.text !== 'string' || !request.text.trim()) throw Error('正文不能为空');
    const given = request.mentions ?? [];
    if (
      !Array.isArray(given) ||
      given.some((m) => !m || typeof m.id !== 'string' || !m.id.trim() || typeof m.name !== 'string' || !m.name.trim())
    )
      throw Error('提及的人无效，每项都要是 {id,name}');
    const mentions = given.map((m) => ({ id: m.id, name: m.name }));
    for (const m of mentions) if (!request.text!.includes('@' + m.name)) throw Error(`正文里没有 @${m.name}`);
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
    if (docAccess && !links(request.text).length) throw Error('正文里没有链接，没有可以开放权限的文档');
    return { text: request.text, mentions, ...(docAccess && { docAccess }), files };
  }
  // A nonempty external id, without the whitespace a shell argument can accidentally retain.
  id(value: unknown, label: string) {
    if (typeof value !== 'string' || !value.trim()) throw Error(`缺少${label} ID`);
    return value.trim();
  }
}

// Whether drafts go out behind the agent prefix, by BRIDGE_AGENT_MESSAGE_PREFIX of env: on, which is also the default, or off. Anything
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
// an output can share a timestamp. A retry of an earlier draft still belongs to the earlier output.
export function draftsWaiting(tasks: Tasks, task: string, inputRef: string) {
  const pending = new Set(
    tasks
      .get(task)
      .deliveries.filter(
        (d) => 'sink' in d.target && d.target.sink === sinkName && (d.state === 'awaiting' || d.state === 'sending'),
      )
      .map((d) => d.output),
  );
  if (!pending.size) return false;
  const journal = tasks.journal(task);
  const input = journal.findIndex((r) => r.type === 'input.added' && r.data.ref === inputRef);
  return (
    input >= 0 && journal.some((r, i) => i > input && r.type === 'output.added' && pending.has(String(r.data.output)))
  );
}
