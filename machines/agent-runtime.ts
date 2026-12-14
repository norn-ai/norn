import type { Kind, PermissionMode } from '../store/state.ts';

// The runtime layer as the session layer sees it: the agent processes of one machine, started, given inputs and closed, and one stream of
// what happens to them. Its shape is the one of the layered design (the runtime layer, section 一); this file holds the part of it that the
// session layer uses so far. Nothing above the runtime layer reads stateSeq, replySeq, request ids, claims or agent references: those stay
// behind this interface. The implementation today is the polled runtime (polled-runtime.ts), which derives the events from the control
// plane's polls of the current Runtime; the machines will implement this interface themselves later, and only that implementation changes.

// The id of an agent process that norn started, given by the runtime. It is void once the process exited.
export type ProcessId = string;
// A position in the stream of events, given by the runtime and passed back as it is.
export type Cursor = string;

// What starts an agent. kind, cwd (absolute), title and the rest are the agent's; the runtime builds the command line of that kind of
// agent from them.
// - group: the name that people see the agent under in the runtime, with title, such as 接口运行 · <title>.
// - instructions: the standing prompt, which the agent gets in the channel of its kind.
// - resume: the conversation to go on with, as the runtime reported it (see the resume event). The runtime resumes it when it can, and
//   starts a new conversation otherwise.
// - allowedCommands: the commands that run without a confirmation, for the kinds that support it.
// - permissionMode: the permission mode of Claude.
export type StartSpec = {
  kind: Kind;
  cwd: string;
  title: string;
  group?: string;
  model?: string;
  instructions?: string;
  resume?: string;
  allowedCommands?: string[];
  permissionMode?: PermissionMode;
};

// An input of a process: id is the caller's, unique within the process, and makes deliver happen at most once for it.
export type Input = { id: string; text: string };

// What deliver did. busy: the agent works on a turn; waiting: it waits for an answer or a confirmation; gone: the process has exited.
// None of these keeps the input, so the caller may deliver it again with the same id later.
export type DeliverResult = { delivered: true } | { delivered: false; reason: 'busy' | 'waiting' | 'gone' };

export type Decision = 'allow' | 'allow_always' | 'deny';
// A request that an agent waits on: permission to use tool toolName, with the decisions that it offers, or questions with their options.
export type AgentRequest = {
  id: string;
  kind: 'permission' | 'question';
  toolName: string;
  description?: string;
  inputPreview: string;
  decisions?: Decision[];
  questions?: { question: string; options: string[]; multiple: boolean }[];
};

// What happens to a process, in the order it happens:
// - started: the process is ready for inputs; resume is the conversation it went on with, when it resumed one.
// - resume: the id of the agent's conversation, which a later start passes back to go on with it. The runtime reports it when it learns of
//   it, which for Claude and Codex is after the process is ready, and again when it changes.
// - turn.started / turn.ended: a turn of the agent, for the input with id input; a turn that someone typed in the terminal has none.
//   Every reply of a turn comes before its turn.ended. A process that exits during a turn ends with exited alone.
// - reply: what the agent said.
// - request.opened / request.closed: a request that the agent waits on, and its end: answered, or withdrawn when the agent went on
//   without an answer from norn.
// - stuck: the agent waits on a confirmation in its terminal that no request stands for, such as the trust of a directory. The runtime
//   confirmed it; it is not a flicker of the state.
// - exited: the process ended: closed by norn, let go of (detached), or gone.
export type RuntimeEventBody =
  | { type: 'started'; kind: string; cwd: string; resume?: string }
  | { type: 'resume'; resume: string }
  | { type: 'turn.started'; input?: string }
  | { type: 'reply'; text: string }
  | { type: 'request.opened'; request: AgentRequest }
  | { type: 'request.closed'; request: string; how: 'answered' | 'withdrawn' }
  | { type: 'stuck' }
  | { type: 'turn.ended'; input?: string }
  | { type: 'exited'; reason: string };
export type RuntimeEvent = { process: ProcessId; at: number; cursor: Cursor } & RuntimeEventBody;

// A call of the runtime rejects with an error whose code is one of these:
// - process_not_found: the runtime has no such process.
// - start_failed: the agent did not start; the message says why.
// - machine_offline: the client of the machine is not connected.
// - timed_out: the call did not finish; for deliver, the text may or may not have reached the agent, and it is never typed again.
export const runtimeErrorCodes = ['process_not_found', 'start_failed', 'machine_offline', 'timed_out'] as const;
export type RuntimeErrorCode = (typeof runtimeErrorCodes)[number];

export type AgentRuntime = {
  // Starts an agent and resolves once it is ready for inputs. A start that fails leaves no process and no agent behind.
  start(spec: StartSpec): Promise<{ process: ProcessId }>;
  // Gives the agent an input when it is free for it; a busy or waiting agent does not get it, and the caller decides whether to try again.
  // An input id that was delivered before answers as it did then, and nothing is typed again.
  // The layered design adds a way to give an input into the running turn when the topics move onto the session layer; until then a busy
  // agent never gets an input.
  deliver(process: ProcessId, input: Input): Promise<DeliverResult>;
  // The events of every process of this machine after cursor after, or from the earliest kept without it, oldest first. When there are no
  // more it waits for the next one, and ends only when signal aborts. A caller that handled an event saves its cursor afterwards and passes
  // it back after a restart: the event is given again when the caller stopped before it saved, so handling must bear a repeat.
  events(after?: Cursor, options?: { signal?: AbortSignal }): AsyncIterable<RuntimeEvent>;
  // Ends the agent; the process exits.
  close(process: ProcessId): Promise<void>;
  // Lets the process go: the agent keeps running in its terminal, the runtime no longer follows it, and the process exits (exited with reason
  // detached). The layered design also gives the agent's requests back to its terminal; the polled runtime leaves its claim as it is, since
  // the one caller so far hands the agent to a Feishu topic that has claimed it already (see Sessions.close with release).
  detach(process: ProcessId): Promise<void>;
  // The process of the agent that the runtime calls ref, or nothing when it is not one of the runtime's processes. The control plane learns
  // which agent runs a command by its reference (see sessions/owners.ts); until the machines tell the process themselves, this maps it.
  processOf(ref: string): ProcessId | undefined;
};
