import { isRecord, oneOf } from '../store/core.ts';
import type { NormalizedMessage, ResourceDescriptor } from '@larksuite/channel';
import type { Person } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';

// What a new topic may get besides its title and its message (see Topics.newTopic).
export type TopicFields = Pick<
  Topic,
  'openKey' | 'opener' | 'openedBy' | 'subscribers' | 'projectId' | 'agentConfigId'
>;

// A message that the agent of a topic gets: a person's (see Platforms.receive), or one that Bridge posted in the thread for an agent (see
// AgentTasks). A message of a person on the bot path has its sender, which the prompt names (see Topics.promptOf). A message that the agent
// that asked a topic sends into it with norn task ask is fromAsker true, and the prompt carries askerTag instead of a sender. A message that
// norn task ask --topic sends into a topic that the sender did not ask (see AgentTasks.continueAsked) is fromAsker with the title of the
// sender's topic, which the prompt names instead, since the target did not open that topic and must not be told that it did. A message that
// the agent of a delegation sends to the topic that delegated to it is fromAsker with the delegatee, its background session, by title and id.
export type Message = Pick<NormalizedMessage, 'messageId' | 'content'> &
  Partial<Pick<NormalizedMessage, 'rootId' | 'threadId' | 'replyToMessageId'>> & {
    resources?: ResourceDescriptor[];
    sender?: Person;
    // Who wrote content, when that is not the person who sent the message: a message that only mentions the bot has a sender, and its content is
    // the stand-in of Bridge.
    source?: 'agent' | 'bridge' | 'schedule';
    context?: string;
    // The message that context already holds, which the context of the thread leaves out.
    contextMessageId?: string;
    // The message is in a thread of the chat, so that the thread has messages that the agent has not seen.
    inThread?: true;
    // The message quotes a chain of replies that is not in a thread, whose root is rootId, and opens the topic: the chain before time before
    // is the context of its first prompt.
    inReplyChain?: { rootId: string; before?: number };
    fromAsker?: true | { title: string } | { delegatee: { title: string; id: string } };
  };

// A message of a person, or of another bot that @-mentioned the bot, in a bound chat, as Topics reads it; a missing mention, root or sender
// counts as none. Who the sender is, whether a bot, and whether an owner, Topics works out from senderId, senderName and senderType (see
// senderOf).
export type Inbound = Message &
  Pick<NormalizedMessage, 'rawContentType'> &
  Partial<
    Pick<
      NormalizedMessage,
      | 'rootId'
      | 'threadId'
      | 'replyToMessageId'
      | 'mentionedBot'
      | 'senderId'
      | 'senderName'
      | 'senderType'
      | 'createTime'
    >
  >;

// A topic's opener identifies whose work it is, never who wrote an individual input.
// Keep provenance with the input, beyond the topic's short history of message IDs: role is who wrote its text, and sentBy is which person
// sent it, if a person did. The two differ for a message that only mentions the bot, whose text Bridge wrote: what is said in it is not a
// statement of its sender, and the turn that takes it is for its sender all the same.
export type InputRole = 'owner' | 'member' | 'agent' | 'bridge' | 'schedule';
function roleOf(msg: Message): InputRole | undefined {
  if (msg.source) return msg.source;
  if (msg.fromAsker) return 'agent';
  if (!msg.sender) return undefined;
  return msg.sender.owner ? 'owner' : 'member';
}
export function recordedInput(topicId: string, msg: Message) {
  const prefix = msg.context ? msg.context + '\n\n' : '';
  const role = roleOf(msg);
  const { sender } = msg;
  const source = {
    topicId,
    role,
    ...(sender && { sentBy: sender.owner ? 'owner' : 'member' }),
    ...(sender?.name && { senderName: sender.name }),
    ...(sender && !sender.owner && { senderId: sender.id, ...(sender.bot && { senderIsBot: true }) }),
    ...(prefix && { contextLength: prefix.length }),
  };
  return { text: prefix + msg.content, ...(role && { source }), ...(msg.resources && { resources: msg.resources }) };
}

export function readInput(body: unknown) {
  if (!isRecord(body) || typeof body.text !== 'string') return;
  const source = body.source;
  if (
    !isRecord(source) ||
    typeof source.topicId !== 'string' ||
    !oneOf(['owner', 'member', 'agent', 'bridge', 'schedule'], source.role)
  )
    return { role: 'unknown' as const, text: body.text };
  const { topicId, role } = source;
  const text = body.text.slice(typeof source.contextLength === 'number' ? source.contextLength : 0);
  let senderName = typeof source.senderName === 'string' ? source.senderName : undefined;
  if (role === 'agent') senderName = 'Agent';
  if (role === 'bridge') senderName = 'Bridge';
  if (role === 'schedule') senderName = '自动化任务';
  const sentBy = sentByOf(source);
  return { role, sentBy, topicId, text, senderName, sender: sentBy === 'member' ? memberOf(source) : undefined };
}

// Which person sent a recorded input, by its source; none for what no person sent. Those that earlier releases recorded only have the role,
// which names the sender of a message that a person wrote.
function sentByOf({ role, sentBy }: Record<string, unknown>): 'owner' | 'member' | undefined {
  const people = ['owner', 'member'] as const;
  if (oneOf(people, sentBy)) return sentBy;
  return oneOf(people, role) ? role : undefined;
}

// The member who sent a recorded input, by its source. Those that earlier releases recorded name no id.
function memberOf(source: Record<string, unknown>): Person | undefined {
  if (typeof source.senderId !== 'string') return undefined;
  return {
    id: source.senderId,
    ...(typeof source.senderName === 'string' && { name: source.senderName }),
    owner: false,
    ...(source.senderIsBot === true && { bot: true as const }),
  };
}
