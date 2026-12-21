// Herdr CLI types used by the adapter, independent of the machine link.
import type { AgentNetwork } from '../../machines/runtime.ts';
import type { Timed } from '../../machines/owner-channel.ts';
export const runtimeErrorCodes = [
  'agent_not_found',
  'agent_blocked',
  'agent_not_ready',
  'prompt_not_started',
  'request_not_found',
  'runtime_unreachable',
  'runtime_invalid_response',
  'runtime_refused',
  'timed_out',
  'invalid_params',
] as const;
export type RuntimeErrorCode = (typeof runtimeErrorCodes)[number];

// What an agent is doing: idle at its prompt, working on a turn, blocked on a confirmation, done (idle after a turn that it finished), or
// unknown.
export const agentStatuses = ['idle', 'working', 'blocked', 'done', 'unknown'] as const;
export type AgentStatus = (typeof agentStatuses)[number];

// An agent as the runtime reports it:
// - ref: its reference.
// - kind: which agent CLI it is (claude, codex, agy, or another that the runtime recognizes), and kindName, how the runtime names that
//   kind to people; neither when the runtime does not know.
// - name: the agent's name in the runtime, when it has one.
// - cwd: the directory that the agent works in, when the runtime knows it.
// - claimed: whether norn holds the agent now (see claim).
// - session: the id of the agent CLI's own session (a Claude or Codex session), when the agent reported one to the runtime.
// - requestIds: the ids of the requests that it waits on, in ascending order.
// - replySeq, toolCallSeq and stateSeq count its replies, its tool call events and the changes of its status: each is the seq of the
//   latest one, and grows with every new one. A runtime that keeps no replies or no tool calls leaves out their counter. Herdr keeps its
//   counters growing across a restart and a live handoff (since herdrnet 9d0d78a9): it starts them above every value that it handed out
//   before and counts each agent that it brings back as one change; it keeps no earlier replies or tool calls then, and the next ones have
//   greater seqs. The contract still lets a runtime start counting again: a counter lower than one that norn saw before means that it did,
//   and norn reads on from there (see readNew in machines/agent-state.ts).
export type AgentState = {
  ref: string;
  kind?: string;
  kindName?: string;
  name?: string;
  cwd?: string;
  status: AgentStatus;
  claimed: boolean;
  session?: string;
  requestIds: number[];
  replySeq?: number;
  toolCallSeq?: number;
  stateSeq: number;
};
// An agent of the list, with labels: the names that people gave to where it runs, the most specific first, by which norn names the agent
// to people. For herdr they are the labels of its pane, its tab and its workspace, leaving out the number that herdr shows for a tab that
// nobody named. hidden is set only for an agent that the runtime keeps out of sight of people, such as one in a hidden herdr workspace:
// norn does not offer it for adoption because nobody needs to watch it, and it is still an agent of the list, so a topic that holds it
// finds it there. A runtime that has no such agents leaves it out.
export type ListedAgent = AgentState & { labels: string[]; hidden?: boolean };

// A reply of an agent: the text with which it ended a turn, and whether the runtime cut it (truncated).
export type AgentReply = { seq: number; text: string; truncated: boolean };
// A tool call event of an agent: phase start when it starts to call tool toolName, labelled title when the runtime has a label for the
// call, and phase end when the call ended, failed or not. callId pairs the two events of one call.
export type ToolCall = {
  seq: number;
  callId: string;
  phase: 'start' | 'end';
  toolName: string;
  title?: string;
  failed: boolean;
};

export const decisions = ['allow', 'allow_always', 'deny'] as const;
export type Decision = (typeof decisions)[number];
// A question of a request: its text, a short header, the options to choose from, and whether more than one may be chosen.
export type Question = {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect: boolean;
};
// A request that an agent waits on: permission to use tool toolName, with the decisions that it offers, or questions for people.
// description says what for, when the agent said, and inputPreview shows the input of the tool.
export type AgentRequest = { id: number; toolName: string; description?: string; inputPreview: string } & (
  { kind: 'permission'; decisions: Decision[] } | { kind: 'question'; questions: Question[] }
);
export type Queries = {
  list(params?: Timed<{}>): Promise<ListedAgent[]>;
  replies(params: Timed<{ agent: string; after?: number }>): Promise<AgentReply[]>;
  toolCalls(params: Timed<{ agent: string; after?: number }>): Promise<ToolCall[]>;
  requests(params: Timed<{ agent: string }>): Promise<AgentRequest[]>;
  network: AgentNetwork;
};
