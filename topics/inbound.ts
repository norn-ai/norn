import type { NormalizedMessage, ResourceDescriptor } from '@larksuite/channel';
import type { Person, Topic } from '../store/state.ts';

// What a start or a delivery says when it failed: the notice for the thread, and whatever else the message that met it is owed (see
// Topics.forward). cause is the error of a start that failed, from which a session of the resident agent says why in its own words.
export type Failure = (text: string, cause?: Error & { code?: string }) => Promise<void>;

// What a new topic may get besides its title and its message (see Topics.newTopic).
export type TopicFields = Pick<
  Topic,
  'openKey' | 'opener' | 'askedBy' | 'background' | 'openedBy' | 'resident' | 'projectId' | 'agentConfigId'
>;

// A message that the agent of a topic gets: a person's (see Platforms.receive) or the task of a schedule's run (see schedules.ts). A message
// of a person on the bot path has its sender, which the prompt names (see Topics.forward). A message that the agent of an asking topic sends
// into the topic it asked, with bridge-task ask, is fromAsker true, and the prompt carries askerTag instead of a sender. A message that
// bridge-task ask --topic sends into a topic that did not ask it (see AgentTasks.continueAsked) is fromAsker with the title of the sender's
// topic, which the prompt names instead, since the target did not open that topic and must not be told that it did. A message of a topic in
// the background (see Topic.background) is no message of Feishu, and its messageId is empty.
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
  fromAsker?: true | { title: string };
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
