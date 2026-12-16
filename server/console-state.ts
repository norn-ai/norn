import type {
  Ask,
  Machine,
  Binding,
  Project,
  AgentConfig,
  Topic,
  Skill,
  Log,
  Schedule,
  Run,
  Kind,
  TriggerKind,
} from '../store/state.ts';
import type { TranscriptEntry } from '../machines/link.ts';
import type { SessionReport, SessionStatus } from '../sessions/session-types.ts';
import type { ListedAgent } from '../machines/runtime.ts';
import type { ClientStatus } from '../machines/clients.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Registrations } from '../feishu/registration.ts';
import type { UpdateRecord } from '../releases/updates.ts';
// What the console reads from /api/state (see state in server.ts, and web/src). Types only: the server builds it and the console reads it,
// both with these types.

// The runtime status of a machine (see runtimeStatus in server.ts): the name of the runtime that its client announced while the client is
// in (see Clients.runtimeName), and the agents that the latest poll through the client found. Every status has the list, empty where no poll
// has found any yet (while connecting) or where there is nothing to poll (disabled, offline).
export type RuntimeStatus = {
  state: 'disabled' | 'offline' | 'connecting' | 'connected' | 'error';
  runtime?: string;
  checkedAt?: number;
  error?: string;
  agents: ListedAgent[];
};
// A machine without the hash of its token, with whether it has one, and the status of its client and of its runtime.
export type ConsoleMachine = Omit<Machine, 'tokenHash'> & { hasToken: boolean; client: ClientStatus } & RuntimeStatus;
// A topic without what only Bridge reads: the messages, reactions, cards, COT and proposal, the message that opened it, the sources and
// drafts of messages sent as the owner, which name the owner's chats and hold what the owner would send, and the digests that wait for its
// agent, which hold what others wrote in them, and the replies of the topics that it asked, which wait for it the same way.
// The state of a topic as the console shows it: ready for a topic with an open session, as the console named it before the session layer.
export type ConsoleTopicState = Exclude<Topic['state'], 'open'> | 'ready';
// A topic as the console lists it (see topics/console-topics.ts): what its record says, with the status of its session while it is open and
// the name of its agent. resident marks the topic of the resident agent of a direct chat.
export type ConsoleTopic = Pick<
  Topic,
  | 'id'
  | 'bindingId'
  | 'appId'
  | 'chatId'
  | 'rootId'
  | 'title'
  | 'error'
  | 'createdAt'
  | 'endedAt'
  | 'machineId'
  | 'session'
  | 'conversation'
  | 'adopted'
  | 'opener'
  | 'projectId'
  | 'agentConfigId'
  | 'branch'
  | 'cwd'
  | 'routed'
  | 'openKey'
> & { state: ConsoleTopicState; status?: SessionStatus; agentName: string; resident?: true };
// Task summary returned in /api/topics/detail when the topic has a record in tasks.db.
export type TopicTaskInfo = {
  goal: string;
  state: 'open' | 'achieved' | 'dropped';
};
// Conversation transcript part of /api/topics/detail, or why it could not be read.
export type TopicTranscript =
  | { status: 'ok'; entries: TranscriptEntry[]; incomplete: boolean }
  | { status: 'no_session' }
  | { status: 'offline'; machineName: string }
  | { status: 'not_found' }
  | { status: 'error'; message: string };
// Full detail of a single topic returned by GET /api/topics/detail?id=<topicId>.
export type ConsoleTopicDetail = {
  id: string;
  title: string;
  state: ConsoleTopicState;
  error: string;
  createdAt: number;
  endedAt?: number;
  chatName: string;
  chatType?: Binding['chatType'];
  projectName?: string;
  agentConfigName?: string;
  machineName?: string;
  agentName: string;
  agent: string;
  kind?: Kind;
  branch?: string;
  adopted: boolean;
  task?: TopicTaskInfo;
  feishuUrl?: string;
  feishuUrlKind?: 'thread' | 'chat';
  transcript: TopicTranscript;
};
// A background ask (see asks/asks.ts) as the console lists it: its title and the title of who asked it, while that is there, how it stands
// (state, and while it is open the status of its session), the latest report of its session, and when it began and last did something.
export type ConsoleAsk = {
  id: string;
  title: string;
  askerTitle?: string;
  bindingId: string;
  state: Ask['state'];
  error?: string;
  status?: SessionStatus;
  report?: SessionReport;
  createdAt: number;
  lastActiveAt: number;
  closedAt?: number;
};
// Full detail of a background ask returned by GET /api/asks/detail?id=<ask id>: what the list shows of it, and the latest of its
// conversation, read from its machine.
export type ConsoleAskDetail = ConsoleAsk & { transcript: TopicTranscript };
// A project tells whether it adopted a directory (a migrated project), never which: the machines decide where a project's files are.
export type ConsoleProject = Omit<Project, 'adopted'> & { adopted: boolean };
export type ConsoleRun = Run;
export type ConsoleSchedule = Omit<Schedule, 'active' | 'releasing' | 'sent' | 'pendingMessages' | 'seenMessageIds'> & {
  trigger: TriggerKind;
  phrase: string;
  next: number | null;
  active: boolean;
  pendingCount?: number;
  topicTitle?: string | null;
};
export type ConsoleState = {
  host: string;
  version: string;
  // The release that the control plane runs, null when it runs from a checkout (see release.ts); the release of each machine is in the
  // status of its client.
  release: { id: string; commit: string } | null;
  // The latest update to a release and how it went, null before the first (see updates.ts).
  update: UpdateRecord | null;
  registration: ReturnType<Registrations['status']>;
  machines: ConsoleMachine[];
  apps: ReturnType<Platforms['status']>[];
  projects: ConsoleProject[];
  agentConfigs: AgentConfig[];
  // The configuration that a start falls back to when routing picks none; absent while there is no configuration.
  defaultAgentConfigId?: string;
  bindings: Binding[];
  skills: Skill[];
  topics: ConsoleTopic[];
  asks: ConsoleAsk[];
  schedules: ConsoleSchedule[];
  logs: Log[];
};
