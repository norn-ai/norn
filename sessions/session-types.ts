export type { Decision, RequestQuestion, ToolEvent } from '../machines/agent-runtime.ts';
import type {
  AgentRef,
  AgentRequest,
  Answer,
  Cursor,
  Input,
  StartSpec,
  ToolEvent,
  UpstreamError,
} from '../machines/agent-runtime.ts';

// The session layer's types: the shapes of the layered design (the session layer, section 二), the part of them that is used so far.

export type SessionId = string;

// An input that a session is given (see Sessions.send): text is what its agent reads. full, when the layer above gives it, is what the agent
// reads in place of text when it may (see readsFull of Sessions), for an input that holds what not every agent may read, or pass on, such as
// what an event from outside says; text must then be fit for any agent. The session layer asks that as the input goes to the agent, so that
// a right that changes while the input waits counts as it stands then, and the input has one id whichever of the two the agent gets.
//
// note is what the agent reads behind the text, whichever of the two it gets, and what nobody said: the input event does not have it, nor does
// a conversation that is read back from the machine (see withNote). It stays with the input until the agent has it, so that a delivery that
// is tried again says the same.
export type SessionInput = Input & { full?: string; note?: string };
export type { AgentRef, AgentRequest, Answer, Cursor, Input, StartSpec };

// Replaced together on a restart. An omitted setting clears the one from the previous start.
export type RestartSettings = Pick<StartSpec, 'model' | 'permissionMode' | 'allowedCommands'>;

// What a session is for and where it runs: its title, the labels that the layers above give it (kept and filtered on, never read here), and
// the machine and its agent: the start of an agent, kept from its last successful start, or adopt, an agent
// that runs and that the session takes over (see Sessions.open). An adopted agent has no start to go on with, so the session closes when it
// exits, unless the runtime restarted under it and brings it back, when the session takes it over again (see Sessions.reattach).
// idleExitAfter (ms), when it is given, closes the agent once it has sat idle that long, and the next input starts it again on its
// conversation (see Sessions.tick); an adopted session has none. startRetryAfter (ms), when it is given, keeps the inputs that wait when the
// agent cannot be started again, and tries again after that long or at the next input (see Sessions.send); without it they fail as
// start_failed. An adopted session has none either.
export type SessionSpec = {
  title: string;
  labels?: Record<string, string>;
  agent: { machine: string; start: StartSpec } | { machine: string; adopt: AgentRef };
  idleExitAfter?: number;
  startRetryAfter?: number;
};

// Who gets what a session does: another session, which gets it as inputs into its inbox, or an external consumer, which reads it with
// Sessions.consume under its name.
//
// A brief consumer session is handed facts without content: the id of the session and what kind of thing happened, but no title, reply,
// request, report or failure detail (see handoffText). The layer above decides who may read what; the session layer only keeps the mark.
export type SessionConsumer = { session: SessionId; brief?: boolean };
export type ExternalConsumer = { external: string };
export type Consumer = SessionConsumer | ExternalConsumer;

// Who runs a command (see Sessions.caller): the session that holds the agent, with the labels by which the plugin of the session knows it,
// or, when no session holds it, the agent alone, by its machine and the reference that the runtime of that machine gives it.
export type SessionCaller = { session: SessionId; labels: Record<string, string> };

// What a session reports of what it is for: done or not (achieved), and the result or why not in a sentence or two (summary).
export type SessionReport = { achieved: boolean; summary: string };

// How a session ends: close closes its agent, release lets the agent go on in its terminal.
export type CloseHow = 'close' | 'release';

// What keeps the inputs of a session waiting while it is stuck. Either the session's own agent: a confirmation in its terminal (terminal), a
// start that failed and is tried again (start_failed, see SessionSpec.startRetryAfter), or a terminal that refuses what is typed into it, as
// one whose composer holds a draft (journal_paused with journalReason agent_busy); or the machine under it (see MachineWaitReason).
export type StuckReason = 'terminal' | 'start_failed' | Exclude<MachineWaitReason, 'delivery_failed'>;
// Why the sessions of a machine wait on the whole machine, which is paused (see Sessions.unavailable): its client is not connected
// (machine_offline), its client says that its runtime cannot reach herdr (runtime_unreachable), or the control plane could not read the
// events of the machine or reconcile its sessions with them (sync_failed), which it tries again. Only the client of a machine says that its
// runtime is out of reach: a request of the control plane that fails or times out says nothing of it.
export type PauseReason = 'machine_offline' | 'runtime_unreachable' | 'sync_failed';
// What keeps the inputs of the sessions of a machine waiting when the fault is the machine's, not any one agent's: a pause of the whole
// machine (see PauseReason), the journal of an agent that paused or has a gap (journal_paused, journal_gap), a kind of agent that the
// runtime cannot run for now (kind_unavailable), or a delivery, a start or a takeover that the machine keeps failing with a failure of its
// own, which the session layer tries again at every tick (delivery_failed, see SessionRecord.deliveryFailure). The owner decided on
// 2026-12-23 that these are told to the owner in person, by the machine (see Sessions.machineWaits), never to the consumers of the sessions.
export type MachineWaitReason = PauseReason | 'journal_gap' | 'journal_paused' | 'kind_unavailable' | 'delivery_failed';
// The waits that a stuck event tells (see StuckReason): those of the session's own agent. journal_paused is one only with journalReason
// agent_busy.
export type AgentWaitReason = 'terminal' | 'start_failed' | 'journal_paused';
// A wait of the sessions of a machine on reason (see MachineWaitReason) that went on long enough to be told: since when it holds them, the
// failure that the machine answers with for delivery_failed (detail), and the sessions whose work waited on
// it, the oldest first, each with its labels, its title and the kind of its agent (none for an adopted one), by which the layers above know
// whose work it is (see Sessions.machineWaits).
export type MachineWait = {
  machine: string;
  reason: MachineWaitReason;
  since: number;
  detail?: string;
  sessions: { session: SessionId; labels: Record<string, string>; title: string; kind?: string }[];
};

// Why inputs will not be answered: the process exited in their turn (exited), the session closed before their answer (closed), the agent
// could not be started for them (start_failed), it is not known whether they reached the agent, which never gets them twice
// (not_delivered), or the layer above took them back before they reached the agent (withdrawn, see Sessions.withdraw).
export type FailureReason = 'kind_unsupported' | 'exited' | 'closed' | 'start_failed' | 'not_delivered' | 'withdrawn';

// Consecutive turns ending in the same error share a notification ID. Each consumer's inbox accepts it once.
export type TurnError = UpstreamError & { id: string };

// What happens in a session:
// - input: the session took an input into its inbox (see Sessions.send): input is its id and text all of it, which the inbox keeps only while
//   the input waits; of an input with a full text (see SessionInput), the one that the agent might read as the input came, though a right
//   that changes while it waits gives the agent the other. It is what the console shows of what the session was given (see Sessions.events);
//   it is the outcome of no input, and a consumer session that subscribed to it gets nothing for it (see handoffText).
// - turn.started: a turn of the agent started; inputs are those that it took as it started, the first among them first.
// - reply: what the agent said. Only the readers of the session's own events get it: it is the outcome of no input, and a consumer session
//   that subscribed to it gets nothing for it (see handoffText). The consumers of the inputs get the final reply with the end of the turn.
// - reply.confirmed: the end of the turn named a segment that was told as progress the final reply. Only the readers of the session's own
//   events get it, as they read the segment as progress when it came.
// - tool: a tool call of the agent starts or ends; call pairs the two events of one call.
// - request.opened / request.closed: a request that the agent waits on, and its end, each with when the request opened (see
//   RequestIdentity). A request closes as withdrawn when the process of the agent goes, before anything else that its going brings.
// - journal.rebound: the machine reads the records of the agent through a new stream, after the old one broke for reason; some of them may be
//   missing. unreadable: the new stream met the same fault, so nothing that the agent says arrives until its records are readable again.
//   Then what it said meanwhile comes too.
// - stuck: the inputs wait on the session's own agent (see AgentWaitReason); what they wait on of the machine is no event of the session.
// - turn.ended: the turn of inputs ended; replied and interrupted tell whether the turn had a final reply, final its seq, and whether the turn
//   received an interrupt request or ended unconfirmed. Its inputs are those that the machine counted with the turn (see AgentRuntime.deliver); a turn that has a final reply
//   wrote it after each of them was typed. The consumers of the inputs get the end with the text of the final reply (see handoffText); a
//   consumer that only subscribed gets the ends of the turns that have one.
// - failed: inputs that will not be answered (see FailureReason).
// - ended: the session reported whether what it is for was done (see Sessions.end); it goes on all the same.
// - suspended: the session closed its agent after it sat idle for idleExitAfter; the next input starts it again. An exit that the session
//   did not ask for says no suspended.
// - resume.failed: a start of the agent that was to go on with conversation did not: it started on a new conversation, which the session
//   follows once the agent reports it.
// - renewed: a renew finished: the agent was replaced, and carried says whether what the old one handed over goes to the new one (see
//   Sessions.renew).
// - closed: the session ended, closed or released (see Sessions.close), or its adopted agent is gone (exited); nothing comes after it. No
//   event tells that a session waits for an adopted agent that a restart of the runtime ended, or that it has it back.
export type SessionEventBody =
  | { type: 'input'; input: string; text: string }
  | { type: 'turn.started'; inputs: string[]; turnId?: string; continuesTurnId?: string }
  | {
      type: 'reply';
      text: string;
      truncated?: true;
      phase: 'progress' | 'final';
      progress?: number;
      continuesTurnId?: string;
    }
  | { type: 'reply.confirmed'; progress: number; continuesTurnId?: string }
  | ToolEvent
  | { type: 'request.opened'; request: WaitingRequest }
  | { type: 'request.closed'; request: string; openedAt?: number; how: 'answered' | 'withdrawn' }
  | { type: 'journal.rebound'; reason: string; unreadable?: true }
  | { type: 'stuck'; reason: AgentWaitReason; journalReason?: string }
  | {
      type: 'turn.ended';
      inputs: string[];
      replied: boolean;
      error?: TurnError;
      interrupted: boolean;
      unconfirmed?: true;
      reason: 'completed' | 'cancelled' | 'unconfirmed';
      turnId?: string;
      continuesTurnId?: string;
      backgroundPending?: boolean;
      final?: string;
    }
  | { type: 'failed'; inputs: string[]; reason: FailureReason }
  | ({ type: 'ended' } & SessionReport)
  | { type: 'suspended' }
  | { type: 'resume.failed'; conversation: string }
  | { type: 'renewed'; carried: boolean }
  | { type: 'closed'; reason: string };
export type SessionEventType = SessionEventBody['type'];
// The final reply of a turn, as a consumer reads it: its text, and whether the runtime cut it.
export type FinalReply = { text: string; truncated?: true };

// for: in the stream of an external consumer that inputs named as their consumer (see Sessions.send), the ids of those inputs that the event
// answers.
export type SessionEvent = { session: SessionId; at: number; cursor: Cursor; for?: string[] } & SessionEventBody;

// starting: the agent starts or starts again, or the session waits for an adopted one that a restart of the runtime ended; working: it works
// on a turn; idle: it runs and has nothing to do; waiting: it waits on a request; stuck: its inputs wait (see StuckReason); suspended: its
// process exited, and the next input starts it again; closed: the session ended.
export type SessionStatus = 'starting' | 'working' | 'idle' | 'waiting' | 'stuck' | 'suspended' | 'closed';

// A request that the agent of a session waits on, and when it opened; without a time one that opened before the session layer kept it.
// unsure says that somebody answered it and nobody knows whether the agent got that (see mayHaveTakenEffect).
export type WaitingRequest = AgentRequest & { openedAt?: number; unsure?: true };
// What tells a request from every other one of its session: the id that the runtime gave it, and when it opened. A runtime may count its ids
// from 1 again after a restart, as herdr does, so by the time that somebody answers a request its id alone can name another one, which may
// ask the same. One without a time is never the same as one with a time.
export type RequestIdentity = Pick<WaitingRequest, 'id' | 'openedAt'>;

// A session as it is now, for showing and looking up; what happens in it is told by its events.
// - current: delivered inputs awaiting settlement. Only turn.confirmed is known to belong to this turn.
// - queued: those that wait to be given; replyTo: the consumers that the inputs among them name,
//   by the id of the input (see Sessions.send).
// - turn: while a turn of the agent is under way, as far as the session layer has heard of it; continues is the id of the earlier turn that
//   it goes on with, when the agent started it on its own once background work of that turn was done (see the turn.started event).
// - requests: the requests that the agent waits on and that can be answered now, with when each opened.
// - answering: the other requests of the agent, those that an answer is on its way to and those whose answer the runtime took and
//   whose request.closed event is still to come: nobody can answer them (see Sessions.answer), but they are not over yet either.
// - stuck: while status is stuck, what it waits on (see StuckReason); terminalSince: since when, for an agent that waits in its terminal.
// - report: the latest report of the session (see Sessions.end).
// - conversation: the id of the agent's conversation, with which the agent starts again and its transcript is read.
// - lastActiveAt: the latest input, event or change of its agent.
export type SessionState = {
  repliesIncomplete?: true;
  session: SessionId;
  spec: SessionSpec;
  status: SessionStatus;
  current: string[];
  queued: string[];
  turn?: { continues?: string; confirmed: string[] };
  replyTo: Record<string, Consumer>;
  requests: WaitingRequest[];
  answering?: RequestIdentity[];
  stuck?: StuckReason;
  terminalSince?: number;
  journalReason?: string;
  report?: SessionReport;
  consumers: { consumer: Consumer; types: SessionEventType[] }[];
  conversation?: string;
  createdAt: number;
  lastActiveAt: number;
};

// How a session stands (see SessionState), which is all that a view of many sessions shows of each (see Sessions.standings).
export type SessionStanding = Pick<SessionState, 'status' | 'report' | 'lastActiveAt'>;
