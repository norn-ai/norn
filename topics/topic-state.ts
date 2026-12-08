import { publicText } from '../store/core.ts';
import type { NormalizedMessage, ResourceDescriptor } from '@larksuite/channel';
import type { AgentState } from '../machines/runtime.ts';
import type { Person, Topic } from '../store/state.ts';

// The first line of what an error says, as the logs and notices show it.
export const brief = (e: Error) => publicText(e.message).split('\n')[0].slice(0, 200);

// What a topic says when the client of its machine is offline (see Clients.call): the error names the machine, and after says what that
// meant for the message.
export const offline = (e: Error, after: string) => `${brief(e)}。${after}`;

// While Bridge holds the claim of an agent (see Runtime.claim), the permission and question hooks of Claude and Codex wait for an answer
// from Feishu (see RequestCards); Antigravity has no such hooks, so its questions and the approvals its ask rules raise get the blocked notice;
// it is launched with always-proceed, so it asks nothing else. Bridge claims the agent before a topic is ready and releases it when it lets go
// of an agent that keeps running. The runtime drops the claim when the agent exits, is released or another agent takes its place, so a ready
// topic is linked to its agent for as long as the agent reports the claim.
export const linked = (t: Topic, agents: AgentState[]) => agents.find((x) => x.ref === t.agent && x.claimed);

// Whether the turn that a prompt with stateSeq seq started has ended: the agent is idle or done and has changed state since.
export const turnEnded = (seq: number | null | undefined, agent: AgentState) =>
  ['idle', 'done'].includes(agent.status) && seq != null && agent.stateSeq > seq;

// Whether agent waits for a confirmation: on a request card, or blocked on something that gets the blocked notice.
export const waits = (agent: AgentState) => agent.status === 'blocked' || agent.requestIds.length > 0;

// An agent that reports idle or done and waits for no confirmation. A turn of its topic may still be under way (see free).
export const idleAgent = (agent: AgentState) => ['idle', 'done'].includes(agent.status) && !waits(agent);

// Whether the agent of topic t can get digests or handbacks now: idle, and no turn of the topic under way, which an open COT or a
// marked message shows whatever the status says.
export const free = (t: Topic, agent: AgentState) => idleAgent(agent) && !t.cot && !t.reactions?.length;

// The tag of a message that the agent of an asking topic sends into the topic it asked (see AgentTasks.ask). It is fixed text, so that no
// name of a person can pass for it.
export const askerTag = '[发起话题的 Agent]';

// The Feishu card callback toast response.
export const toast = (type: string, content: string) => ({ toast: { type, content } });

// What a start or a delivery says when it failed: the notice for the thread, and whatever else the message that met it is owed (see
// Topics.forward). cause is the error of a start that failed, from which a session of the resident agent says why in its own words.
export type Failure = (text: string, cause?: Error & { code?: string }) => Promise<void>;

// What a new topic may get besides its title and its message (see Topics.newTopic).
export type TopicFields = Pick<
  Topic,
  'openKey' | 'opener' | 'askedBy' | 'openedBy' | 'resident' | 'projectId' | 'agentConfigId'
>;

// A message that the agent of a topic gets: a person's (see Platforms.receive) or the task of a schedule's run (see schedules.ts). A message
// of a person on the bot path has its sender, which the prompt names (see Topics.forward). A message that the agent of an asking topic sends
// into the topic it asked, with bridge-task ask, is fromAsker, and the prompt carries askerTag instead of a sender.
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
  fromAsker?: true;
};

// A message of a person in a bound chat, as Topics reads it; a missing mention, root or sender counts as none. Who the sender is, and whether
// an owner, Topics works out from senderId and senderName (see senderOf).
export type Inbound = Message &
  Pick<NormalizedMessage, 'rawContentType'> &
  Partial<
    Pick<
      NormalizedMessage,
      'rootId' | 'threadId' | 'replyToMessageId' | 'mentionedBot' | 'senderId' | 'senderName' | 'createTime'
    >
  >;
