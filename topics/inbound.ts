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
export type Message = Pick<NormalizedMessage, 'messageId' | 'content'> & {
  resources?: ResourceDescriptor[];
  sender?: Person;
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
