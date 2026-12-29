import type { Kind, PermissionMode } from './contracts.ts';

// The runtime layer as the session layer sees it: the agent processes of one machine, started, given inputs and closed, and one stream of
// what happens to them. Its shape is the one of the layered design (the runtime layer, section 一); this file holds the part of it that the
// session layer uses so far. Nothing above the runtime layer reads stateSeq, replySeq, request ids, claims or agent references: those stay
// behind this interface.

// The id of an agent process that norn started or took over, given by the runtime. It is void once the process exited.
export type ProcessId = string;
// A position in the stream of events, given by the runtime and passed back as it is.
export type Cursor = string;
// An agent that runs and that norn did not start, as the runtime names it (see attach). The layers above keep it as it is.
export type AgentRef = string;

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
// An uncertain write reserves its original ID and process until a journal event settles it.
// Only an inquiry with that exact ID is safe. Never type it again or switch processes.
export type DeliverResult =
  { delivered: true } | { delivered: false; reason: 'busy' | 'waiting' | 'gone' | 'uncertain' };

// What a request for a permission can be answered with, as far as Bridge knows.
export const decisions = ['allow', 'allow_always', 'deny'] as const;
export type Decision = (typeof decisions)[number];
// A question of a request: its text, the short header that a card shows above it, the options to choose from with what each means, and
// whether more than one may be chosen.
export type RequestQuestion = {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiple: boolean;
};
// A request that an agent waits on: permission to use tool toolName, with the decisions that it offers, or questions with their options.
export type AgentRequest = {
  id: string;
  kind: 'permission' | 'question';
  toolName: string;
  description?: string;
  inputPreview: string;
  decisions?: Decision[];
  questions?: RequestQuestion[];
};
// The answer to a request: a decision on a permission, with message, what to tell the agent about it; or the options chosen (or the text
// written) for each question, by the text of the question.
export type Answer = { decision: Decision; message?: string } | { answers: Record<string, string[]> };

// A tool call of an agent that starts or ends, named name and labelled title when the runtime has a label for it; failed tells whether a
// call that ended failed. A phase of start or end describes the observation the runtime actually has. Some agents report
// only the end. result distinguishes cancellation and failure from an unknown outcome, so an end alone cannot establish
// success. evidence names the integration or hook that observed the call. startedAt and endedAt are the times of the
// action in Unix milliseconds when available. A reader cannot infer them from the time it received the event.
export type ToolEvent = {
  type: 'tool';
  call: string;
  phase: 'start' | 'end';
  name: string;
  title?: string;
  failed?: boolean;
  result?: 'success' | 'failed' | 'cancelled' | 'unknown';
  startedAt?: number;
  endedAt?: number;
  evidence?: string;
};

// A sourceId identifies a reply across reads of the same conversation. Keep all components, including nulls and block
// indexes. One message can contain several replies with identical text, and a cursor identifies a delivery of an event
// in this runtime's stream, so neither the text nor the cursor can stand in for this key.
export type SourceId = readonly (string | number | null)[];
// A process listing is a snapshot of the agents visible on one machine. displayRef is the terminal reference shown
// to the user. A later agent can reuse it. An attached row has a process ID for operations on the managed instance.
// An unattached row has only the ref that attach can take. The kind, title, working directory, status, labels and
// visibility describe the agent at the time of the snapshot. resume identifies its native conversation when known.
export type ProcessInfo = {
  displayRef: string;
  kind?: string;
  title?: string;
  cwd?: string;
  status: string;
  labels: string[];
  hidden: boolean;
  resume?: string;
} & ({ attached: true; process: ProcessId } | { attached: false; instance?: string; ref: AgentRef });

export type UpstreamError = { message: string; category: string };

// A journal event carries three Unix times in milliseconds. sourceAt is when the agent says the event happened,
// observedAt is when the reader saw it and committedAt is when the journal committed it. A missing measurement is
// null. Locally generated events may omit these fields. The clocks can disagree, so the cursor orders
// events and the source identity detects repeats. The local event time at is independent of these measurements.
export type EventTimes = { sourceAt?: number | null; observedAt?: number | null; committedAt?: number | null };

// What happens to a process, in the order it happens:
// - turnId identifies the native turn once the runtime has observed it. The runtime can accept an input before the
//   agent assigns this ID. deliveries lists the caller's input IDs associated with the event at that point, in order,
//   including inputs joined to the turn. For replies, an empty list means no managed input owns the text.
//   A durable event fits in 1 MiB of UTF-8 JSON including its process, timestamp and cursor. When the runtime
//   shortens content to fit, truncated and displayTruncated are true. This can affect tool labels and request
//   previews as well as replies. A truncated request may be incomplete and should be reviewed in the terminal.
//   metadataTruncated means the identifiers or their lists alone exceeded the budget. References in such
//   an event may be prefixes and must not be used for matching. Local delivery IDs always remain complete.
//   The local journal retains its original keys.
// - started: the process is ready for inputs; resume is the conversation it went on with, when it resumed one.
//   operationId links the event to the caller's start or attach even when the event reaches the caller before the answer.
// - resume: the id of the agent's conversation, which a later start passes back to go on with it. The runtime reports it when it learns of
//   it, sometimes only after the first input, and again when it changes.
// - turn.started / turn.ended: a turn of the agent, for the input with id input; a turn that someone typed in the terminal has none.
//   Every reply and tool call of a turn comes before its turn.ended. A process that exits during a turn ends with exited alone. The
//   turn.started of a turn lists in deliveries every input that it took when it started, input first. The inputs that joined the turn
//   while it was under way (see deliver) have no turn.started of their own: joined lists them on the turn.ended of the turn, which ends
//   them too.
//   A system continuation has its own turnId. Both boundaries carry continuesTurnId so a consumer can follow the
//   parent across intervening turns and restarts. Both can also carry deliveries. A continuation never inherits
//   the parent's inputs and takes none when it starts: only an input typed after it started joins it, including on unconfirmed.
//   backgroundPending records evidence of background work at the boundary. A later continuation is possible even
//   though this turn has ended. unconfirmed is terminal when the source can prove neither completion nor cancellation.
//   It has no final reply and leaves no input waiting for a second end.
//   A local unconfirmed outcome without a native turnId ends only the indicated deliveries. Evidence is
//   command when the input was a command (text that starts with /) and the journal of the agent reports no root turn starts, or
//   unmatched after an idle verification window. Neither assigns the text of a later terminal turn to the delivery.
//   reason records the outcome the source can establish. evidence records how the source established the boundary.
//   final is the full sourceId of the earlier reply that concludes this turn, or null when there is no conclusion.
//   A producer without settlement evidence can omit these fields. A consumer can use the reference without publishing
//   the same text twice, even if the reply first appeared as progress on an earlier page.
// - reply: what the agent said; truncated when the runtime cut the text, so that a view can say that the rest is in the terminal.
//   phase tells whether the source published progress or explicitly marked this reply as final. Even a final reply
//   leaves the turn open until its end event. sourceTruncated records that the source omitted text. displayTruncated
//   records a cut made for display. Keeping both lets a reader tell whether a longer rendering could recover the text.
// - tool: a tool call of the agent starts or ends; call pairs the two events of one call, which is how a view of the progress matches them.
// - request.opened / request.closed: a request that the agent waits on, and its end: answered, or withdrawn when the agent went on
//   without an answer from norn. The end of a turn does not close a request: that of a background subagent can wait on after it.
// - stuck: the agent waits on a confirmation in its terminal that no request stands for, such as the trust of a directory. The runtime
//   confirmed it; it is not a flicker of the state.
// - journal: a pause prevents further delivery until the reader can verify continuity. A resumed reader continues
//   from its committed cursor. A gap means some source data may be missing, starting at gapFromByte when known.
//   reason is a diagnostic code. A gap can precede an exit or isolate a turn without ending the process.
//   recovery says how a pause can end. unreadable: a new reader met the same fault, so the runtime can do no more than watch
//   until the records of the agent are readable again. It says so once for each fault; then it resumes, with what the agent
//   said meanwhile.
// - exited: the process ended: closed by norn, let go of (detached), or gone. An observed exit can lack
//   a reason. It still closes outstanding requests and the process, even if the last turn never settled.
//   restarted: the runtime under the agents started anew, as after a reboot of the machine, and an agent that norn had taken over (see
//   attach) went with it. The runtime may bring an agent back on the same conversation by itself; restored is what attach takes to go on
//   with that one. Only this exit has it: an agent that ended in any other way, or of which the runtime cannot tell, is gone for good, and
//   the agents that norn started are started again on their conversation.
//   An exit ends all unsettled deliveries of this process exactly once, even when no turnId is available.
//   The list is for attribution only. Never wait for another turn.ended or end a settled delivery again.
export type RuntimeEventBody = EventTimes & {
  turnId?: string;
  deliveries?: string[];
  metadataTruncated?: true;
  truncated?: true;
  displayTruncated?: boolean;
} & (
    | { type: 'started'; operationId?: string; kind: string; cwd: string; resume?: string }
    | { type: 'resume'; resume: string }
    | { type: 'turn.started'; input?: string; continuesTurnId?: string }
    | {
        type: 'reply';
        text: string;
        phase?: 'progress' | 'final';
        sourceId?: SourceId;
        sourceTruncated?: boolean;
      }
    | ToolEvent
    | { type: 'request.opened'; request: AgentRequest }
    | { type: 'request.closed'; request: string; how: 'answered' | 'withdrawn' }
    | { type: 'stuck' }
    | { type: 'journal'; status: 'paused' | 'resumed' | 'gap'; recovery?: string; reason: string; gapFromByte?: number }
    | {
        type: 'turn.ended';
        input?: string;
        joined?: string[];
        reason?: 'completed' | 'cancelled' | 'unconfirmed';
        continuesTurnId?: string;
        backgroundPending?: boolean;
        evidence?: string;
        final?: SourceId | null;
        // A terminal service error, only when the turn ended without a final reply.
        error?: UpstreamError;
      }
    | { type: 'exited'; reason?: string; restored?: AgentRef }
  );
export type RuntimeEvent = { process: ProcessId; at: number; cursor: Cursor } & RuntimeEventBody;

// A call of the runtime rejects with an error whose code is one of these:
// - process_not_found: the runtime has no such process.
// - request_not_found: the agent no longer waits on the request that answer answers.
// - kind_unsupported: this Herdr version or platform lacks a required capability. Waiting cannot fix it.
// - kind_unavailable: the supported integration cannot currently accept starts. Existing sessions wait.
// - start_failed: the agent did not start, or could not be taken over; the message says why.
// - machine_offline: the client of the machine is not connected.
// - runtime_unreachable: the machine cannot safely serve the operation because its local runtime or durable state is unavailable.
// - timed_out: the call did not finish; for deliver, the text may or may not have reached the agent, and it is never typed again.
// - invalid_params: the call cannot be made as it is, such as an attach of an agent that a process of the runtime holds already.
export const runtimeErrorCodes = [
  'process_not_found',
  'request_not_found',
  'kind_unsupported',
  'kind_unavailable',
  'start_failed',
  'machine_offline',
  'runtime_unreachable',
  'timed_out',
  'invalid_params',
] as const;
export type RuntimeErrorCode = (typeof runtimeErrorCodes)[number];
// The message of the start_failed with which attach refuses an agent that has not reported its native conversation, the one that resume in
// ProcessInfo names: without it the runtime cannot tell which records are the agent's. Clients of earlier releases send the same text.
export const conversationRequired = 'session_required';
// The message of the start_failed with which attach refuses an agent whose records cannot be read, also not by a new reader: nothing that
// the agent says would reach norn.
export const conversationUnreadable = 'session_unreadable';

export type AgentRuntime = {
  // The caller supplies a unique operationId before it knows the process ID. If a start or attach loses its
  // answer, the caller repeats the same operation with that ID. A durable runtime recovers the original process
  // without launching or claiming a second agent.
  // Starts an agent and resolves once it is ready for inputs. A start that fails leaves no process and no agent behind.
  start(spec: StartSpec, operationId: string): Promise<{ process: ProcessId }>;
  // Types an input into the agent's terminal at once, whether the agent is free or works on a turn, as when someone types there: the agent's
  // own queue takes it into the turn or keeps it for later. The agent's records do not say which turn took an input, so the runtime
  // counts it by when it was typed: an input typed while the agent was free, or while it worked before the next turn started, goes with
  // that turn; one typed while a turn was under way goes with that turn when the turn answers after it was typed, and otherwise with the
  // next turn. An input that no turn takes settles as unconfirmed after the agent has been quiet for a while. The turn.ended of the turn
  // that it went with lists it. An input id that was delivered before answers as it did then,
  // and nothing is typed again. An agent that waits on a request or on its terminal does not get it (waiting). Text that starts with / is a
  // command, which an agent takes only between turns: a busy agent does not get it (busy). busy and waiting mean that nothing was typed,
  // and the caller decides whether to try again. A durable Herdr turn admits at most 64 outstanding deliveries whose IDs fit in 256 KiB of
  // JSON. The runtime returns busy before typing when another ID would exceed either bound.
  deliver(process: ProcessId, input: Input): Promise<DeliverResult>;
  // The events of every process of this machine after cursor after, or from the earliest kept without it, oldest first. When there are no
  // more it waits for the next one, and ends only when signal aborts. A caller that handled an event saves its cursor afterwards and passes
  // it back after a restart: the event is given again when the caller stopped before it saved, so handling must bear a repeat.
  events(
    after?: Cursor,
    options?: { signal?: AbortSignal; checkpoint?: (previous: string) => void },
  ): AsyncIterable<RuntimeEvent>;
  // Answers request request of the agent of process; the request closes as answered. A request that the agent no longer waits on rejects with
  // request_not_found.
  answer(process: ProcessId, request: string, answer: Answer): Promise<void>;
  // Interrupts the turn under way, as Esc does in the agent's terminal.
  interrupt(process: ProcessId): Promise<void>;
  // Takes over agent ref, which runs and which norn did not start: its requests wait for norn from then on, and it is followed from where it
  // is. Every final reply after the preview cursor comes once: those that the agent had reported by then are replayed right after started,
  // without a turn, and the turn that runs at the takeover comes with its end and its final reply, also when the agent wrote that reply just
  // before (docs/machines.md has the exceptions). repliesIncomplete is true when the server changed, the cursor moved backwards, the tail is
  // missing or the retention limit was reached. Earlier tool calls are not replayed. Pending requests remain answerable. Delivery stays busy
  // until the journal confirms a clean takeover boundary. A definite agent_busy refusal permits retry with the same
  // input ID after another read. An agent that cannot be taken over rejects with start_failed and is left as it was.
  // With the restored of an exited event as ref it takes over the agent of the same kind that the runtime brought back on the conversation of
  // that process, wherever it runs now, and nothing else: every final reply since the restart comes once, and none from before. While that
  // agent is not there, not ready, or cannot be told from another one on the same conversation, it rejects with runtime_unreachable, and
  // the caller tries the same operation again for as long as it waits. It rejects with start_failed once another process went on with the
  // conversation, also when that one let the agent go: two never hold one agent, and none is taken away.
  attach(ref: AgentRef, operationId: string): Promise<{ process: ProcessId; repliesIncomplete?: true }>;
  // Recheck a paused process or a gap reported by its reader.
  retry(process: ProcessId): Promise<void>;
  // Releases only the process that belongs to an abandoned opening.
  cancel(operation: string): Promise<void>;

  // Ends the agent; the process exits.
  close(process: ProcessId): Promise<void>;
  // Lets the process go: the agent keeps running in its terminal, its requests pop up there again, the runtime no longer follows it, and the
  // process exits (exited with reason detached). Rejects with machine_offline while the machine is offline, and the process stays as it was.
  detach(process: ProcessId): Promise<void>;
};
export type LocalRuntime = AgentRuntime & {
  // A missing integration disables only starts that require that integration.
  unavailable?: Record<string, string>;
  processes(): Promise<ProcessInfo[]>;
  head(): string;
  acknowledge(after: string): void;
  caller(env: NodeJS.ProcessEnv, ref?: string, optional?: boolean): Promise<import('./link.ts').Identity>;
  latestReply(ref: string): Promise<{ text: string; truncated: boolean } | null>;
  stop(): Promise<void>;
};
export function position(cursor: string) {
  const match = /^([^:]+):(0|[1-9][0-9]*)$/.exec(cursor);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw Error('invalid runtime cursor');
  return { stream: match[1], seq: Number(match[2]) };
}
