import type { Ask } from '../asks/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Binding, PermissionGrant, OwnerLoginFlow } from '../feishu/contracts.ts';
import type { Project, AgentConfig } from '../capabilities/contracts.ts';
import type { Skill } from '../skill-platform/contracts.ts';
import type { Log } from '../store/core.ts';
import type { Run } from '../schedules/contracts.ts';
import type { SessionId, SessionReport, SessionStatus } from '../sessions/session-types.ts';
import type { ProcessInfo } from '../machines/agent-runtime.ts';
import type { ClientStatus } from '../machines/clients.ts';
import type { Platforms } from '../feishu/platform.ts';
import type { Registrations } from '../feishu/registration.ts';
import type { UpdateRecord } from '../releases/updates.ts';
import type { ConsoleTopic } from '../topics/console-topics.ts';
import type { SessionRef } from '../topics/contracts.ts';
import type { TopicTranscript } from '../topics/topic-detail.ts';
import type { ConsoleSchedule } from '../schedules/schedules.ts';
// What the console reads from /api/state (see state in server.ts, and web/src). Types only: the server builds it and the console reads it,
// both with these types.

// The runtime status of a machine (see runtimeStatus in server.ts): the name of the runtime that its client announced while the client is
// in (see Clients.runtimeName), and the display snapshot for this generation.
export type RuntimeStatus = {
  state: 'disabled' | 'offline' | 'connecting' | 'connected' | 'error';
  runtime?: string;
  unavailable?: Record<string, string>;
  checkedAt?: number;
  error?: string;
  agents: ProcessInfo[];
};
// A machine without the hash of its token, with whether it has one, and the status of its client and of its runtime.
export type ConsoleMachine = Omit<Machine, 'tokenHash'> & { hasToken: boolean; client: ClientStatus } & RuntimeStatus;
// A background ask (see asks/asks.ts) as the console lists it: its title, who asked it and the title of that, while it is there, whether it
// was delegated, how it stands (state, and while it is open the status of its session), the latest report of its session, and when it began
// and last did something.
export type ConsoleAsk = {
  id: string;
  title: string;
  asker?: SessionRef;
  askerTitle?: string;
  delegated?: true;
  bindingId: string;
  state: Ask['state'];
  error?: string;
  status?: SessionStatus;
  report?: SessionReport;
  createdAt: number;
  lastActiveAt: number;
  closedAt?: number;
};
// Full detail of a background ask returned by GET /api/asks/detail?id=<ask id>: what the list shows of it, its session while the session
// layer keeps it, whose events the console reads (see Sessions.events), and only once that session is gone the latest of its conversation,
// read from its machine.
export type ConsoleAskDetail = ConsoleAsk & { sessions: SessionId[]; transcript?: TopicTranscript };
// A project tells whether it adopted a directory (a migrated project), never which: the machines decide where a project's files are.
export type ConsoleProject = Omit<Project, 'adopted'> & { adopted: boolean };
export type ConsoleRun = Run;
export type ConsoleState = {
  host: string;
  version: string;
  // The release that the control plane runs, null when it runs from a checkout (see release.ts); the release of each machine is in the
  // status of its client.
  release: { id: string; commit: string } | null;
  // The latest update to a release and how it went, null before the first (see updates.ts).
  update: UpdateRecord | null;
  runtimeUpdate?: import('../releases/runtime-updates.ts').RuntimePlan;
  registration: ReturnType<Registrations['status']>;
  permissionGrant?: PermissionGrant | null;
  ownerLoginFlow?: OwnerLoginFlow | null;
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
