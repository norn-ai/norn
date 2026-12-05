import type { Machine, Binding, Project, AgentConfig, Topic, Skill, Log, Schedule, Run } from './state.ts';
import type { ListedAgent } from './runtime.ts';
import type { ClientStatus } from './clients.ts';
import type { Platforms } from './platform.ts';
import type { Registrations } from './registration.ts';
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
export type ConsoleTopic = Omit<
  Topic,
  'messageIds' | 'reactions' | 'cards' | 'cot' | 'proposal' | 'task' | 'sources' | 'drafts' | 'digests' | 'handbacks'
>;
// A project tells whether it adopted a directory (a migrated project), never which: the machines decide where a project's files are.
export type ConsoleProject = Omit<Project, 'adopted'> & { adopted: boolean };
export type ConsoleRun = Run;
export type ConsoleSchedule = Omit<Schedule, 'active' | 'sent'> & {
  phrase: string;
  next: number | null;
  active: boolean;
  topicTitle?: string | null;
};
export type ConsoleState = {
  host: string;
  version: string;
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
  schedules: ConsoleSchedule[];
  logs: Log[];
};
