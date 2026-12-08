import type { AgentState } from '../machines/runtime.ts';
import type { Topic } from '../store/state.ts';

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

// Whether the linked agent of topic t, whose latest reply has seq replySeq (none for a runtime that keeps no replies), has replies that
// the topic has not relayed yet (see Topics.pull).
export const hasNewReplies = (t: Topic, replySeq: number | undefined): replySeq is number =>
  replySeq != null && replySeq !== (t.replySeq || 0);

// Whether topic t takes what Bridge hands to its agent (digests, what other topics give back, the outcomes of its drafts): its agent runs,
// or Bridge closed the agent for sitting idle (see Topic.idleExited) and starts it again to give it what came (see Lifecycle.wake), as if
// the agent had stayed. A topic that ended any other way takes nothing.
export const takesHandovers = (t: Topic) => t.state === 'ready' || (t.state === 'closed' && Boolean(t.idleExited));

// Whether the agent of topic t can get digests or handbacks now: idle, and no turn of the topic under way, which an open COT or a
// marked message shows whatever the status says.
export const free = (t: Topic, agent: AgentState) => idleAgent(agent) && !t.cot && !t.reactions?.length;
