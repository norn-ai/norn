// The runtime: what runs the coding agents of a machine. norn starts agents through it, prompts them, reads their replies, tool calls and
// requests, answers the requests, interrupts and closes them, and knows no implementation. The client of a machine loads one as a module
// (the herdr module in runtimes/herdr when its config names none), and the control plane reaches it through that client. This file is
// all that a module needs to know of norn.
//
// A module is a file whose default export is a function from the settings of its config entry and what the client gives every runtime
// (RuntimeContext) to a Runtime.
//
// An agent is named by its reference: an opaque string that the runtime gives when it starts or lists the agent. norn stores references,
// compares them and passes them back, and never reads inside one. A runtime may give the reference of an agent that ended to another agent
// later, which is why norn acts only on an agent that it claimed and that still reports the claim (see claim).
//
// A call rejects with an error whose code is one of runtimeErrorCodes, and anything else is an unexpected failure that norn reports as
// it is:
// - agent_not_found: no agent has the reference.
// - agent_blocked: the agent waits for a confirmation in its terminal, and takes no prompt until someone gives it there.
// - agent_not_ready: the agent cannot take a prompt now: it is still starting, or something else runs in its place.
// - prompt_not_started: the agent showed no sign of starting on a prompt within the runtime's wait. The text may be in its terminal or
//   not, so typing it in again could give it to the agent twice.
// - request_not_found: the agent no longer waits on the request.
// - runtime_unreachable: the runtime does not run on this machine or could not be reached.
// - runtime_invalid_response: what the runtime answered could not be read.
// - runtime_refused: the runtime refused for another reason; the message is its explanation.
// - timed_out: the call did not finish within its timeoutMs.
// - invalid_params: the params are not as described here.

import type { Kind } from '../store/state.ts';
import type { Timed } from '../messages/owner-channel.ts';
import type { CallNotice, ControlApi, Peer } from './link.ts';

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
//   and norn reads on from there (see readNew in sessions/agent-state.ts).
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
// of the agent CLI (see prepareLaunch in link.ts). group and title are what people see of it in the runtime: group, the label of its
// binding, and title, the label of this agent. herdr gives each agent a hidden workspace of its own labelled "<group> · <title>".
export type StartParams = {
  kind: Kind;
  name: string;
  cwd: string;
  group: string;
  title: string;
  command: string[];
};

// The control plane as the agent network reaches it: the link of the client to it (see ControlApi in link.ts).
export type NetworkCenter = Peer<Pick<ControlApi, 'forward' | 'listAgents' | 'notice'>>;
// The agent network, through which the agents of this runtime reach the agents on other machines; the control plane routes between the
// machines by name (see network.ts).
// - join: takes part in the network as machine machine, which each hello of the control plane names. What the agents here ask of other
//   machines goes to center(), the control plane while the client is connected to it, else null. Joining again under the same name does
//   nothing, and under another name moves the runtime to that name.
// - leave: no longer takes part.
// - run: runs request, which an agent on another machine sent, and resolves to the runtime's response as it is, success or error.
// - deliver: hands notice to the calling agent here, and resolves to the runtime's response.
// - agents: the agents of this runtime as the network lists them to the agents of other machines, each in the runtime's own shape; the
//   control plane adds the machine of each (see Network.listAgents).
// run, deliver and agents reject with runtime_unreachable, runtime_invalid_response, timed_out or invalid_params.
export type AgentNetwork = {
  join(machine: string, center: () => NetworkCenter | null): void;
  leave(): void;
  run(params: Timed<{ request: object }>): Promise<object>;
  deliver(params: Timed<{ notice: CallNotice }>): Promise<object>;
  agents(params?: Timed<{}>): Promise<object[]>;
};

// Each call carries timeoutMs, the most that it may take, in ms.
export type Runtime = {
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
  // the prompt: the turn of the prompt has ended once the agent is idle or done with a greater stateSeq and waits for no answer (see
  // turnEnded in sessions/agent-state.ts).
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

// What the client gives every runtime: env, the environment in which it runs programs (the environment of the user's login shell, see
// loginEnvironment in machine.ts), and log, which writes a line to the client's log.
export type RuntimeContext = { env: NodeJS.ProcessEnv; log: (line: string) => void };
export type RuntimeFactory = (settings: unknown, context: RuntimeContext) => Runtime;
