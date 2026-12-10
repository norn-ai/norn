import { publicText, oneOf } from '../store/core.ts';
import { clip } from '../feishu/request-cards.ts';
import { sinkName } from '../messages/messages.ts';
import { takesHandovers } from './agent-status.ts';
import { openToMembers } from './access.ts';
import type { Store } from '../store/core.ts';
import type { Topic } from '../store/state.ts';
import type { Handovers } from './handovers.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { Judgments } from '../messages/draft-judgments.ts';
import type { Delivery, DeliveryState, Input, TaskView } from '../tasks/task-types.ts';
import { ownerRef } from '../messages/owner-channel.ts';
import type { OwnerMessage } from '../messages/owner-channel.ts';
import type { Address, Body, Receipt } from '../feishu/outbound-cards.ts';

// How a trusted caller hands a live topic's agent the owner's Feishu messages that concern its work. The caller reads the live topics
// (GET /api/topics/context, one of them with ?topicId=), decides which messages matter to which topic, and hands a topic a
// short digest (POST /api/topics/digest). Bridge decides nothing here: it keeps the digest from interrupting the agent and
// frames it as other people's words (see Handovers.hold and Handovers.give). A topic whose task has ended is not live: its work is done
// (see taskEnded), and the digests that wait for it are dropped as the task ends (see Handovers.dropForEndedTask).
//
// The owner's standing rule (2026-12-09): none of this reaches a topic whose binding lets every member of its chat @ the bot (see
// openToMembers in access.ts). A digest carries the owner's other chats and direct messages, and an agent in such a topic answers that
// chat's members, so this interface leaves such a topic out of the list and refuses to read or write it, until the owner decides
// otherwise. Digests already waiting there when its agent next becomes free are dropped rather than delivered (see Handovers.give).

// The refusals of this API and their HTTP statuses. topic_open_to_members is the owner's standing rule (2026-12-09): a digest carries the
// owner's other chats and direct messages, and an agent in a topic whose binding lets every member of its chat @ the bot answers that
// chat's members, so none of this material may reach such a topic until the owner decides otherwise.
const statuses = { invalid_request: 400, unknown_topic: 404, topic_not_live: 409, topic_open_to_members: 409 };
type Refusal = keyof typeof statuses;
const refusals = Object.keys(statuses) as Refusal[];
type Answer = { status: number; body: object };

function refused(code: Refusal, message: string) {
  return Object.assign(Error(message), { code });
}

// A digest is a few lines about a few messages; those that wait together must still fit one prompt (see Handovers.hold).
const keyLimit = 200;
const textLimit = 2000;

// How much of a topic's work each form shows. The list is for telling which topics a message may concern; one topic is
// read to tell what it is doing now, so it shows more. The caller reads the rest in Feishu.
type Limits = { touched: number; touchedChars: number };
const listLimits: Limits = { touched: 10, touchedChars: 200 };
const oneTopicLimits: Limits = { touched: 20, touchedChars: 500 };

// A task's input is a message that the agent brought in as a source (see Messages.attach) when its ref starts with the name of the owner
// channel (see ownerRef).

type Source = {
  messageId: string;
  chatId: string;
  chatName: string;
  sender: string;
  at: number;
  text: string;
  inThread?: boolean;
};
type Draft = {
  chatId: string;
  chatName: string;
  replyTo?: string;
  thread?: boolean;
  state: DeliveryState;
  at: number;
  text: string;
  sent?: { messageId: string; threadRoot?: string; attachments?: string[] };
  sentBy?: 'judge' | 'owner';
};
// What the caller reads of a live topic: what it is about (title, and the goal of its task, or the title when it has
// none), its chat (Feishu's open chat id and the binding's name), how many digests wait for its agent, where that agent
// runs (the machine's name, and the agent's reference in the runtime there; an agent reads the conversation of a topic with
// `norn task history <topic id>`, see AgentHistory), whether the agent runs now (running: false for a topic whose agent
// exited idle, whose reference is then that of the agent it had, and which a digest starts again, see Lifecycle.wake), and of its
// task the messages it brought in and the messages it drafted as the owner, with the ids of the owner channel that the caller needs to
// tie Feishu messages to them.
export type TopicContext = {
  id: string;
  title: string;
  goal: string;
  chatId: string;
  chatName: string;
  createdAt: number;
  adopted: boolean;
  pending: number;
  machine: string;
  agent: string;
  running: boolean;
  sources: Source[];
  drafts: Draft[];
};
// What the caller gets for a digest: whether this request held it, and how many digests wait for the agent.
export type Held = { topicId: string; key: string; created: boolean; pending: number };

// channel() is the name of the owner channel as it was last announced, or null when none ever was (see Messages).
type Deps = {
  handovers: Pick<Handovers, 'hold'>;
  tasks: Pick<Tasks, 'get'>;
  judgments: Pick<Judgments, 'get'>;
  channel: () => string | null;
};

export class ApiDigests {
  declare store: Store;
  declare handovers: Deps['handovers'];
  declare tasks: Deps['tasks'];
  declare judgments: Deps['judgments'];
  declare channel: Deps['channel'];
  constructor(store: Store, { handovers, tasks, judgments, channel }: Deps) {
    this.judgments = judgments;
    this.channel = channel;
    this.store = store;
    this.handovers = handovers;
    this.tasks = tasks;
  }

  // GET /api/topics/context: every live work topic, in the order of the state (see live). The sessions of the resident agent of a direct
  // chat are left out: the owner talks to the resident directly, and a caller that decides which work a message concerns has no business
  // with it. So is a topic whose binding lets every member of its chat @ the bot (see openToMembers): its digests would carry the owner's
  // other chats and direct messages to an agent that answers that chat's members, which the owner does not want.
  context(): { topics: TopicContext[] } {
    const live = this.store.data.topics.filter(
      (topic) => this.live(topic) && !topic.resident && !this.bindingOpenToMembers(topic),
    );
    return { topics: live.map((topic) => this.contextOf(topic, listLimits)) };
  }

  // GET /api/topics/context?topicId=: one live topic with more of its work, or a refusal.
  topic(topicId: unknown): Answer {
    return answered(() => {
      const topic = this.liveTopic(topicId);
      return { topic: this.contextOf(topic, oneTopicLimits) };
    });
  }

  // POST /api/topics/digest: 200 with what give returns, or a refusal.
  answer(request: Record<string, unknown>): Answer {
    return answered(() => this.give(request));
  }

  // Hands digest text to the agent of a topic under key (see Handovers.hold). A key the topic accepted before changes
  // nothing and is no refusal, even once the topic has ended, so that asking again is safe.
  give(request: Record<string, unknown>): Held {
    const { topicId, key, text } = request;
    checkTopicId(topicId);
    if (typeof key !== 'string' || !key || key.length > keyLimit)
      throw refused('invalid_request', `key 应为 1 到 ${keyLimit} 个字符`);
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.length > textLimit) throw refused('invalid_request', `text 为空或超过 ${textLimit} 个字符`);
    const topic = this.knownTopic(topicId);
    if (topic.digests?.keys.includes(key))
      return { topicId, key, created: false, pending: topic.digests.pending.length };
    this.checkLive(topic);
    this.checkNotOpenToMembers(topic);
    return { topicId, key, ...this.handovers.hold(topic, { key, text: trimmed }) };
  }

  knownTopic(topicId: string) {
    const topic = this.store.data.topics.find((candidate) => candidate.id === topicId);
    if (!topic) throw refused('unknown_topic', '话题不存在');
    return topic;
  }

  liveTopic(topicId: unknown) {
    checkTopicId(topicId);
    const topic = this.knownTopic(topicId);
    this.checkLive(topic);
    this.checkNotOpenToMembers(topic);
    return topic;
  }

  // Whether a digest for topic would reach its agent: the topic takes digests (see takesHandovers), its agent running or exited idle, and
  // its task has not ended (see taskEnded).
  live(topic: Topic): boolean {
    return takesHandovers(topic) && !this.taskEnded(topic);
  }

  // Refuses a topic that is not live (see live). A topic that takes no digests has no agent session that a digest would reach: its agent
  // went otherwise than idle, it is starting, or it is not adopted yet.
  checkLive(topic: Topic) {
    if (!takesHandovers(topic)) throw refused('topic_not_live', '话题当前没有运行中的 Agent 会话');
    if (this.taskEnded(topic)) throw refused('topic_not_live', '话题的任务已经结束，摘要不会交给它的 Agent');
  }

  // Whether the task of topic has ended, achieved or dropped. Its work is done, and a digest would only have the agent spend a turn on
  // something nobody acts on, so the topic is not live until the owner's next message reopens the task (see Topics.record). A topic
  // without a task, such as an adopted one, has nothing that ended. Nor has a session of the resident agent: what reaches it waits in the
  // inbox of its chat for the resident, which outlives the task of any one session (see ResidentSessions.recordInbox).
  taskEnded(topic: Topic): boolean {
    if (topic.resident || !topic.taskId) return false;
    return this.tasks.get(topic.taskId).state !== 'open';
  }

  // Whether topic's binding lets every member of its chat @ the bot (see openToMembers), judged by the binding's access as it stands now:
  // there is nothing to migrate when the owner changes it later (see the module comment).
  bindingOpenToMembers(topic: Topic): boolean {
    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    return Boolean(binding && openToMembers(binding));
  }

  // Refuses a topic whose binding lets every member of its chat @ the bot.
  checkNotOpenToMembers(topic: Topic) {
    if (this.bindingOpenToMembers(topic))
      throw refused('topic_open_to_members', '这个群允许群里所有人 @ 机器人，摘要不会转交给这样的话题');
  }

  // Reads the topic's task without making one for a topic that has none.
  contextOf(topic: Topic, limits: Limits): TopicContext {
    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    const task = topic.taskId ? this.tasks.get(topic.taskId) : undefined;
    return {
      id: topic.id,
      title: topic.title,
      goal: task?.goal ?? topic.title,
      chatId: topic.chatId,
      chatName: binding?.name ?? '',
      createdAt: topic.createdAt,
      adopted: Boolean(topic.adopted),
      pending: topic.digests?.pending.length ?? 0,
      machine: this.store.data.machines.find((candidate) => candidate.id === topic.machineId)?.name ?? '',
      agent: topic.agent,
      running: topic.state === 'ready',
      sources: task ? sourcesOf(task, this.channel(), limits) : [],
      drafts: task ? draftsOf(task, limits, this.judgments) : [],
    };
  }
}

// Runs a request; a refusal becomes its status with {error, code}, and any other failure is the server's to answer.
function answered(handle: () => object): Answer {
  try {
    return { status: 200, body: handle() };
  } catch (error) {
    const code: unknown = error.code;
    if (!oneOf(refusals, code)) throw error;
    return { status: statuses[code], body: { error: publicText(error.message).slice(0, 1200), code } };
  }
}

function checkTopicId(topicId: unknown): asserts topicId is string {
  if (typeof topicId !== 'string' || !topicId) throw refused('invalid_request', 'topicId 应为话题的 ID');
}

function sourcesOf(task: TaskView, channel: string | null, limits: Limits): Source[] {
  if (!channel) return [];
  const prefix = ownerRef(channel, '');
  return task.inputs
    .filter((input) => input.ref?.startsWith(prefix))
    .slice(-limits.touched)
    .map((input) => sourceOf(input, limits));
}

function sourceOf(input: Input, limits: Limits): Source {
  const message = input.body as OwnerMessage;
  return {
    messageId: message.messageId,
    chatId: message.chatId,
    chatName: message.chatName,
    sender: message.sender?.name ?? '',
    at: message.at,
    text: clip(message.text ?? '', limits.touchedChars),
    ...(message.inThread && { inThread: true }),
  };
}

// The messages the agent drafted as the owner, sent or not.
function draftsOf(task: TaskView, limits: Limits, judgments: Deps['judgments']): Draft[] {
  return task.deliveries
    .filter((delivery) => sinkOf(delivery) === sinkName)
    .slice(-limits.touched)
    .map((delivery) => draftOf(delivery, limits, judgments));
}

function draftOf(delivery: Delivery, limits: Limits, judgments: Deps['judgments']): Draft {
  const to = (delivery.target as { to: Address }).to;
  const draft: Draft = {
    chatId: to.chatId,
    chatName: to.chatName,
    ...(to.replyTo && { replyTo: to.replyTo }),
    ...(to.thread && { thread: true }),
    state: delivery.state,
    at: delivery.createdAt,
    text: clip((delivery.body as Body).text ?? '', limits.touchedChars),
  };
  if (delivery.state === 'delivered') {
    draft.sent = sentOf(delivery.receipt as Receipt);
    // A draft from before the judgment, and one that the owner confirmed, was sent by the owner.
    draft.sentBy = judgments.get(delivery.id)?.state === 'sent' ? 'judge' : 'owner';
  }
  return draft;
}

// The ids of what went out, in the owner channel,: the message, the root of its thread, and the messages of its images.
function sentOf(receipt: Receipt): NonNullable<Draft['sent']> {
  const attachments = receipt.attachments?.filter((id): id is string => Boolean(id)) ?? [];
  return {
    messageId: receipt.messageId,
    ...(receipt.threadRoot && { threadRoot: receipt.threadRoot }),
    ...(attachments.length && { attachments }),
  };
}

function sinkOf(delivery: Delivery) {
  return 'sink' in delivery.target ? delivery.target.sink : undefined;
}
