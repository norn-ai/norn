// Herdr CLI types used by the adapter, independent of the machine link.
import type { AgentNetwork } from '../../machines/runtime.ts';
import type { Kind } from '../../machines/contracts.ts';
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
// The answer to a request: a decision on a permission, with message, what to tell the agent about it; or the answers to the questions,
// the labels chosen (or the text written) for each question, by the text of the question.
export type RequestAnswer = { decision: Decision; message?: string } | { answers: Record<string, string[]> };

// What starts an agent: kind and name, the directory cwd (absolute, or under the home directory with ~/), and command, the command line
// of the agent CLI (see launch.ts). group and title are what people see of it in the runtime: group, the label of its
// binding, and title, the label of this agent. herdr gives each agent a hidden workspace of its own labelled "<group> · <title>".
export type StartParams = {
  kind: Kind;
  name: string;
  cwd: string;
  group: string;
  title: string;
  command: string[];
};

// Each call carries timeoutMs, the most that it may take, in ms.
export type Terminal = {
  // The name of the runtime: lower-case letters, digits and hyphens, starting with a letter, at most 32 characters.
  name: string;
  // Starts an agent and resolves to its reference once it runs, also when it waits for a confirmation, such as a trust prompt, before it
  // takes prompts (they then reject with agent_blocked). A start that fails leaves nothing of the agent behind.
  start(params: Timed<StartParams>): Promise<string>;
  // The agents that run now.
  list(params?: Timed<{}>): Promise<ListedAgent[]>;
  // Types text into agent agent as a prompt and resolves once the agent started on it: working, or blocked on a confirmation that the turn
  // raised. An agent that works already takes the text as its terminal does, and the prompt resolves at once. When the runtime does not
  // see the agent start within its wait, the prompt rejects with prompt_not_started. It resolves to the agent once it started, with a
  // stateSeq lower than that of any later state of the agent and not lower than that of a state in which the agent was idle or done before
  // the prompt: the turn of the prompt has ended once the agent is idle or done with a greater stateSeq and waits for no answer.
  prompt(params: Timed<{ agent: string; text: string }>): Promise<AgentState>;
  // The replies and the tool call events of agent agent after seq after, or all that the runtime keeps without after, oldest first.
  replies(params: Timed<{ agent: string; after?: number }>): Promise<AgentReply[]>;
  toolCalls(params: Timed<{ agent: string; after?: number }>): Promise<ToolCall[]>;
  // The requests that agent agent waits on, and the answer to its request request.
  requests(params: Timed<{ agent: string }>): Promise<AgentRequest[]>;
  answer(params: Timed<{ agent: string; request: number; answer: RequestAnswer }>): Promise<void>;
  // Interrupts the turn of agent agent, as Esc does in its terminal.
  interrupt(params: Timed<{ agent: string }>): Promise<void>;
  // Ends agent agent and closes where it ran.
  close(params: Timed<{ agent: string }>): Promise<void>;
  // claim: the requests of agent agent wait for norn's answer (see answer), and the agent reports claimed, until release, or until the
  // agent exits or another agent takes its place, which drops the claim. That is how norn tells that an agent it holds has ended.
  claim(params: Timed<{ agent: string }>): Promise<void>;
  release(params: Timed<{ agent: string }>): Promise<void>;
  // The agent of this runtime that a process with environment env runs in, or why there is none, for the agent and the owner to read.
  caller(env: NodeJS.ProcessEnv): { agent: string } | { reason: string };
  network?: AgentNetwork;
};
