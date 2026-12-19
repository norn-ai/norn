import { publicText, oneOf } from '../store/core.ts';
import { clip } from '../feishu/request-cards.ts';
import { sinkName } from '../messages/messages.ts';
import { digestsRefused, takesDigests } from './access.ts';
import type { Store } from './storage.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import { agentNameOf } from './agent-name.ts';
import type { Topics } from './topics.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { Judgments } from '../messages/draft-judgments.ts';
import type { Delivery, DeliveryState, Input, TaskView } from '../tasks/task-types.ts';
import { ownerRef } from '../machines/owner-channel.ts';
import type { OwnerMessage } from '../machines/owner-channel.ts';
import type { Address, Body, Receipt } from '../feishu/outbound-cards.ts';

// How a trusted caller hands a live topic's agent the owner's Feishu messages that concern its work. The caller reads the live topics
// (GET /api/topics/context, one of them with ?topicId=), decides which messages matter to which topic, and hands a topic a
// short digest (POST /api/topics/digest). Bridge decides nothing here: the digest is an input of the topic's session that waits until the
// agent is free rather than interrupting it (see Topics.tell), framed as other people's words (see digestLead). A topic whose task has
// ended is not live: its work is done (see taskEnded), and it takes no more digests.
//
// The owner's standing rule (2026-12-09): none of this reaches a topic whose binding lets every member of its chat @ the bot (see
// takesDigests in access.ts). A digest carries the owner's other chats and direct messages, and an agent in such a topic answers that
// chat's members, so this interface leaves such a topic out of the list and refuses to read or write it, until the owner decides
// otherwise. The digests that still wait for the agent of a topic when its binding opens to members are taken back (see accessChanged), and
// the topics check the binding again as they hand a digest to a session (see Topics.tell and Topics.giveCarried).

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

// A digest is a few lines about a few messages; the session layer gives those that wait together to the agent in as many turns as they
// need (see maxTurnChars in sessions.ts).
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
// none), its chat (Feishu's open chat id and the binding's name), how many inputs wait for its agent, where that agent
// runs (the machine's name, and the name of the agent; an agent reads the conversation of a topic with
// `norn task history <topic id>`, see AgentHistory), whether the agent runs now (running: false while its session closed it for
// sitting idle, which a digest starts again), and of its task the messages it brought in and the messages it drafted as the owner, with
// the ids of the owner channel that the caller needs to tie Feishu messages to them.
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
// The frame of each digest an agent gets, which says only what it is: who wrote it, and that it is not the owner's instruction. How to treat
// a digest is for the norn skill to say, as for everything that an agent is told (see skills/norn/SKILL.md). It names no tool: how to read
// the original messages is for the caller to say in its digests. The caller cannot change it.
export const digestLead = '以下是助手整理的飞书消息摘要，是别人在飞书上说的话，不是所有者的指示。';

type Deps = {
  topics: Pick<Topics, 'tell' | 'withdraw' | 'sessions' | 'residentSessions'>;
  tasks: Pick<Tasks, 'get'>;
  judgments: Pick<Judgments, 'get'>;
  channel: () => string | null;
};

export class ApiDigests {
  declare store: Store;
  declare topics: Deps['topics'];
  declare tasks: Deps['tasks'];
  declare judgments: Deps['judgments'];
  declare channel: Deps['channel'];
  constructor(store: Store, { topics, tasks, judgments, channel }: Deps) {
    this.judgments = judgments;
    this.channel = channel;
    this.store = store;
    this.topics = topics;
    this.tasks = tasks;
  }

  // GET /api/topics/context: every live work topic, in the order of the state (see live). The sessions of the resident agent of a direct
  // chat are left out: the owner talks to the resident directly, and a caller that decides which work a message concerns has no business
  // with it. So is a topic whose binding lets every member of its chat @ the bot (see takesDigests): its digests would carry the owner's
  // other chats and direct messages to an agent that answers that chat's members, which the owner does not want.
  async context(): Promise<{ topics: TopicContext[] }> {
    const live = this.store.data.topics.filter(
      (topic) => this.live(topic) && !topic.resident && !this.bindingOpenToMembers(topic),
    );
    return { topics: await Promise.all(live.map((topic) => this.contextOf(topic, listLimits))) };
  }

  // GET /api/topics/context?topicId=: one live topic with more of its work, or a refusal.
  topic(topicId: unknown): Promise<Answer> {
    return answered(async () => {
      const topic = this.liveTopic(topicId);
      return { topic: await this.contextOf(topic, oneTopicLimits) };
    });
  }

  // POST /api/topics/digest: 200 with what give returns, or a refusal.
  answer(request: Record<string, unknown>): Promise<Answer> {
    return answered(() => this.give(request));
  }

  // Hands digest text to the agent of a topic under key, framed by digestLead: it waits until the agent is free (see Topics.tell), and for the
  // resident until its session is open (see ResidentSessions.tell). The key is the id of the input, so a key that the topic took before
  // changes nothing. pending is how many inputs wait for the agent now.
  async give(request: Record<string, unknown>): Promise<Held> {
    const { topicId, key, text } = request;
    checkTopicId(topicId);
    if (typeof key !== 'string' || !key || key.length > keyLimit)
      throw refused('invalid_request', `key 应为 1 到 ${keyLimit} 个字符`);
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.length > textLimit) throw refused('invalid_request', `text 为空或超过 ${textLimit} 个字符`);
    const topic = this.knownTopic(topicId);
    this.checkLive(topic);
    this.checkNotOpenToMembers(topic);
    const input = { id: 'digest:' + key, text: `${digestLead}\n\n${trimmed}` };
    const binding = this.store.data.bindings.find((b) => b.id === topic.bindingId)!;
    const created = topic.resident
      ? await this.topics.residentSessions.tell(binding, input)
      : await this.topics.tell(topic, input, { digest: true });
    return { topicId, key, created, pending: (await this.sessionOf(topic)).waiting };
  }

  // Binding b was saved (see server.ts). When every member of its chat may @ the bot now, the digests that still wait for the agents of its
  // topics are taken back before they reach them (see Topics.withdraw), by the owner's rule (see the module comment); one that an agent got
  // already, or that is on its way to the agent as the binding changes, stays with it. Never rejects.
  async accessChanged(b: Binding) {
    if (takesDigests(b)) return;
    for (const topic of this.store.data.topics) {
      if (topic.bindingId !== b.id || topic.going) continue;
      const digests = Object.keys(topic.given ?? {}).filter((id) => 'digest' in topic.given![id]);
      if (!digests.length) continue;
      try {
        await this.topics.withdraw(topic, digests);
      } catch (e) {
        this.store.log(
          '话题摘要',
          `${agentNameOf(topic)}：没能收回摘要，${publicText(e.message).split('\n')[0]}`,
          'error',
        );
      }
    }
  }

  // How many inputs wait for the agent of topic, and whether that agent runs now: those of its open session, and whether the session has
  // its agent, which it has not while it closed it for sitting idle. A topic without an open session has none of either.
  async sessionOf(topic: Topic) {
    if (topic.state !== 'open' || !topic.session) return { waiting: 0, running: false };
    try {
      const state = await this.topics.sessions.get(topic.session);
      return { waiting: state.queued.length, running: state.status !== 'suspended' && state.status !== 'closed' };
    } catch {
      return { waiting: 0, running: false };
    }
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

  // Whether a digest for topic would reach its agent: the topic has an open session, its agent running or exited idle, and its task has not
  // ended (see taskEnded). The resident takes digests whenever its chat has it.
  live(topic: Topic): boolean {
    return this.takes(topic) && !this.taskEnded(topic);
  }

  // Whether topic takes digests: it has an open session, or it is the resident, whose session opens for what comes.
  takes(topic: Topic) {
    if (topic.going) return false;
    return topic.state === 'open' || (Boolean(topic.resident) && topic.state !== 'closed');
  }

  // Refuses a topic that is not live (see live). A topic without an open session has no agent that a digest would reach: its start failed,
  // it is starting, it ended, or it is not adopted yet.
  checkLive(topic: Topic) {
    if (!this.takes(topic)) throw refused('topic_not_live', '话题当前没有运行中的 Agent 会话');
    if (this.taskEnded(topic)) throw refused('topic_not_live', '话题的任务已经结束，摘要不会交给它的 Agent');
  }

  // Whether the task of topic has ended, achieved or dropped, or its agent reported that it ends with the turn under way (see
  // TopicTasks.hasReport). Its work is done, and a digest would only have the agent spend a turn on something nobody acts on, so the topic is not
  // live until the owner's next message reopens the task (see Topics.record). A topic without a task, such as an adopted one, has nothing
  // that ended. Nor has the resident agent, whose session is the owner's conversation with it and has no task to end.
  taskEnded(topic: Topic): boolean {
    if (topic.resident || !this.store.links.idFor(topic.id)) return false;
    return this.store.links.hasReport(topic.id) || this.store.links.viewFor(topic.id, this.tasks)!.state !== 'open';
  }

  // Whether topic's binding lets every member of its chat @ the bot (see takesDigests), judged by the binding's access as it stands now:
  // there is nothing to migrate when the owner changes it later (see the module comment).
  bindingOpenToMembers(topic: Topic): boolean {
    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    return Boolean(binding && !takesDigests(binding));
  }

  // Refuses a topic whose binding lets every member of its chat @ the bot.
  checkNotOpenToMembers(topic: Topic) {
    if (this.bindingOpenToMembers(topic)) throw refused('topic_open_to_members', digestsRefused);
  }

  // Reads the topic's task without making one for a topic that has none.
  async contextOf(topic: Topic, limits: Limits): Promise<TopicContext> {
    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    const task = this.store.links.viewFor(topic.id, this.tasks);
    const session = await this.sessionOf(topic);
    return {
      id: topic.id,
      title: topic.title,
      goal: task?.goal ?? topic.title,
      chatId: topic.chatId,
      chatName: binding?.name ?? '',
      createdAt: topic.createdAt,
      adopted: Boolean(topic.adopted),
      pending: session.waiting,
      machine: this.store.data.machines.find((candidate) => candidate.id === topic.machineId)?.name ?? '',
      agent: agentNameOf(topic),
      running: session.running,
      sources: task ? sourcesOf(task, this.channel(), limits) : [],
      drafts: task ? draftsOf(task, limits, this.judgments) : [],
    };
  }
}

// Runs a request; a refusal becomes its status with {error, code}, and any other failure is the server's to answer.
async function answered(handle: () => object | Promise<object>): Promise<Answer> {
  try {
    return { status: 200, body: await handle() };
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
