import fs from 'node:fs';
import path from 'node:path';
import { uuid, publicText } from './core.ts';
import { configName } from '../capabilities/agent-configs.ts';
import { permissionMode } from '../capabilities/agent-spec.ts';
import { repoKey, repoName, repoUrl, uniqueName } from '../capabilities/projects.ts';
import { boundConclusion, runIdOf } from '../schedules/schedules.ts';
import { consumerOf as askConsumerOf } from '../asks/asks.ts';
import { consumerOf as apiRunConsumerOf } from '../topics/api-runs.ts';
import { topicConsumer, topicLabels } from '../topics/topics.ts';
import { idleExitMs } from '../topics/lifecycle.ts';
import { groupLabel } from '../topics/agent-start.ts';
import { hasResident, rotationAt } from '../topics/resident.ts';
import { mayRead, openerTypes } from '../topics/opened-topics.ts';
import { digestLead } from '../topics/api-digests.ts';
import type { ApiRunRecords } from '../topics/api-run-records.ts';
import type { Message } from '../topics/inbound.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { SessionSpec } from '../sessions/session-types.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';
import type { WorkspaceEntry } from '../capabilities/workspaces.ts';
import type { Store } from './core.ts';
import type { Consumer } from '../sessions/session-types.ts';
import type {
  ActiveRun,
  AgentConfig,
  Ask,
  Binding,
  Carried,
  Given,
  Kind,
  Machine,
  Pending,
  PermissionMode,
  Project,
  ResidentInbox,
  State,
  Subscriber,
  Topic,
  TopicCot,
} from './state.ts';
// The migrations of the state file, each from the shape that an earlier version wrote. The control plane runs those of the load in order
// (see server.ts), each on what the one before left: the migration of a file from before projects and agent configurations (see Binding,
// Project and AgentConfig in state.ts) runs in two steps, migrateBindings when the control plane loads the state, and convertAdopted for each
// machine once its client is connected, since only the client can tell what a directory is; migrateBindingConfigs then takes the agent
// configurations off the bindings.

// A binding as the state files of before routed configurations have it: each named the agent configuration that ran its topics, which
// migrateBindings still gives the bindings it makes, and migrateBindingConfigs takes away.
type ConfiguredBinding = Binding & { defaultAgentConfigId?: string };

// A binding as an old state file has it: the chat, and with it the machine, the directory, the kind of agent and, for Claude, the permission
// mode that its topics start with, and the workspace of its topics, which the runtime keeps now (see migrateAgentReferences).
type OldBinding = {
  id: string;
  name: string;
  appId: string;
  machineId: string;
  chatId: string;
  cwd: string;
  kind: Kind;
  permissionMode?: PermissionMode;
  requireMention: boolean;
  enabled: boolean;
  workspaceId?: string;
};
const isOld = (b: object): b is OldBinding => 'cwd' in b || 'kind' in b || 'machineId' in b;
// The old file does not say whether a chat is a direct chat. A mention is required only in groups, so a binding that requires it is a group;
// one that does not is a group too, unless it was named a private chat, which is what the console called the binding of a direct chat.
const chatTypeOf = (b: OldBinding) => (b.requireMention || !b.name.includes('私聊') ? 'group' : 'p2p');
// A directory without the slashes at its end, which two bindings may or may not have written.
const trimmed = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, '') || '/' : dir);
// Migrates the bindings of store that have the old fields, in one save and with a log line for the whole state and one for each project:
// - A directory of a machine becomes a shared project that adopts it, named after the last part of the directory (the machine's name for
//   a root directory); equal names get a number. Bindings of one machine and directory share a project. A direct chat gets no default
//   project, but its directory is in the pool like the others.
// - A machine, kind and permission mode (Claude only, default for a binding without one) become an agent configuration, named after the
//   machine and the kind, with the permission mode added where configurations would otherwise have the same name.
// - The binding keeps its id, its name and its chat; the topics and schedules that refer to it keep working. Its topics get the project and
//   the configuration of their binding and the directory the binding had, which they keep until they end; topics that adopted an agent
//   and those that wait for one to adopt have none.
// The state file as it was goes to state.json.before-projects first, unless that exists. A state without such bindings is left as it is.
export function migrateBindings(store: Store) {
  const { data } = store,
    old = data.bindings.filter(isOld);
  if (!old.length) return;
  keepCopy(store, '.before-projects');
  const machineName = (id: string) => data.machines.find((m) => m.id === id)?.name ?? '已删除的机器';
  const projects = new Map<string, Project>(),
    configs = new Map<string, AgentConfig>(),
    uses = new Map<Project, number>(),
    modes = new Map<AgentConfig, PermissionMode | undefined>();
  const projectOf = (b: OldBinding) => {
    const dir = trimmed(b.cwd),
      key = b.machineId + ' ' + dir;
    let p = projects.get(key);
    if (!p) {
      const name = uniqueName(
        path.posix.basename(dir) || machineName(b.machineId),
        data.projects.map((x) => x.name),
      );
      p = {
        id: uuid(),
        name,
        description: '',
        repos: [],
        skills: [],
        workMode: 'shared',
        adopted: { machineId: b.machineId, dir },
      };
      projects.set(key, p);
      data.projects.push(p);
    }
    uses.set(p, (uses.get(p) ?? 0) + 1);
    return p;
  };
  const configOf = (b: OldBinding) => {
    const mode = b.kind === 'claude' ? permissionMode(b) : undefined,
      key = [b.machineId, b.kind, mode].join(' ');
    let c = configs.get(key);
    if (!c) {
      c = { id: uuid(), name: '', machineId: b.machineId, kind: b.kind, ...(mode && { permissionMode: mode }) };
      configs.set(key, c);
      modes.set(c, mode);
    }
    return c;
  };
  const migrated = new Map<string, { project: Project; config: AgentConfig; cwd: string }>();
  data.bindings = data.bindings.map((b) => {
    if (!isOld(b)) return b;
    const project = projectOf(b),
      config = configOf(b),
      chatType = chatTypeOf(b);
    migrated.set(b.id, { project, config, cwd: b.cwd });
    return {
      id: b.id,
      name: b.name,
      appId: b.appId,
      chatId: b.chatId,
      chatType,
      requireMention: b.requireMention,
      enabled: b.enabled,
      ...(chatType === 'group' && { defaultProjectId: project.id }),
      defaultAgentConfigId: config.id,
    } satisfies ConfiguredBinding;
  });
  // Configurations of one machine and kind differ in the permission mode alone, which then tells their names apart.
  for (const c of configs.values()) {
    const base = configName({ name: machineName(c.machineId) }, c.kind),
      same = [...configs.values()].filter((x) => x.machineId === c.machineId && x.kind === c.kind).length > 1;
    c.name = uniqueName(same ? `${base} · ${modes.get(c)}` : base, [
      ...data.agentConfigs.map((x) => x.name),
      ...[...configs.values()].map((x) => x.name),
    ]);
  }
  data.agentConfigs.push(...configs.values());
  for (const t of data.topics) {
    const m = migrated.get(t.bindingId);
    if (!m || t.adopted || t.state === 'choosing') continue;
    Object.assign(t, { projectId: m.project.id, agentConfigId: m.config.id, cwd: t.cwd ?? m.cwd });
  }
  store.log('数据迁移', `${old.length} 个会话绑定已迁移为 ${projects.size} 个项目和 ${configs.size} 个 Agent 配置`);
  for (const p of projects.values())
    store.log(
      '数据迁移',
      `项目「${p.name}」沿用 ${machineName(p.adopted!.machineId)} 上的 ${p.adopted!.dir}，被 ${uses.get(p)} 个会话绑定使用`,
    );
}
// The fields of a topic, a binding and a machine of a state file from before the runtime interface (see runtime.ts): a topic named its
// agent by the pane of herdr in which it ran, and kept the workspace and the tab of that pane; a binding kept, per machine id, the herdr
// workspace of its topics; a machine named the herdr session its agents ran in.
type TopicBeforeRuntime = { paneId?: string; workspaceId?: string; tabId?: string };
type BindingBeforeRuntime = { workspaces?: Record<string, string> };
type MachineBeforeRuntime = { session?: string };
const beforeRuntime = (t: object) => 'paneId' in t || 'workspaceId' in t || 'tabId' in t;
// Migrates the topics, bindings and machines of store that have those fields, when the control plane loads the state, in one save with a
// log line: a topic names its agent by the reference that the runtime gives, which for herdr is the id of the pane, so paneId becomes
// agent as it is ('' for a topic that has no agent); the workspace and the tab go, and so do the workspaces of a binding, which the herdr
// module finds by their label now, and the session of a machine, which belongs to the settings of its client's runtime. Every other field
// of a topic, its cursors among them, stays as it is. The state file as it was goes to state.json.before-runtime first, unless that
// exists. A state without such fields is left as it is.
export function migrateAgentReferences(store: Store) {
  const topics = (store.data.topics as object[]).filter(beforeRuntime) as (TopicBeforeSessions & TopicBeforeRuntime)[];
  const bindings = store.data.bindings.filter((b) => 'workspaces' in b) as (Binding & BindingBeforeRuntime)[];
  const machines = store.data.machines.filter((m) => 'session' in m) as (Machine & MachineBeforeRuntime)[];
  if (!topics.length && !bindings.length && !machines.length) return;
  keepCopy(store, '.before-runtime');
  for (const t of topics) {
    t.agent = t.paneId ?? '';
    delete t.paneId;
    delete t.workspaceId;
    delete t.tabId;
  }
  for (const b of bindings) delete b.workspaces;
  const sessions = machines
    .filter((m) => m.session && m.session !== 'default')
    .map((m) => `${m.name} 的是 ${m.session}`);
  for (const m of machines) delete m.session;
  store.log(
    '数据迁移',
    `${topics.length} 个话题改为用运行时给的引用指明 Agent，${bindings.length} 个会话绑定不再记录各机器上的工作区，` +
      `${machines.length} 台机器的 Herdr session 改为写在机器客户端配置的 runtime.settings.session` +
      (sessions.length ? `（${sessions.join('，')}）` : ''),
  );
}
// Migrates a state file whose bindings name their agent configurations, when the control plane loads the state, in one save with a log
// line: each topic and each run of a schedule now gets its configuration from routing (see routeTask in capabilities/task-routing.ts), which falls back to
// one default. The default is the configuration that the latest binding was made with (lastAgentConfigId at the top of the file, which the
// store does not load, so it is read from the file), else that of the owner's direct chat, else the first; the configurations of the
// bindings that are open to the members of their groups become open to members, so that members' topics run as before; and the bindings
// lose theirs. Topics keep theirs, and so do the runs of schedules. The state file as it was goes to state.json.before-routed-configs first,
// unless that exists. The migrations before it in the load (migrateMachines and migrateBindings) only save files older than
// lastAgentConfigId, but those after it may save a file that still has it, so it runs right after migrateBindings. A state without such
// bindings and without lastAgentConfigId is left as it is.
export function migrateBindingConfigs(store: Store) {
  const { data } = store;
  const bindings: ConfiguredBinding[] = data.bindings;
  const configured = bindings.filter((b) => Object.hasOwn(b, 'defaultAgentConfigId'));
  const latest = latestBindingConfig(store);
  if (!configured.length && latest === undefined) return;
  keepCopy(store, '.before-routed-configs');
  const configOf = (id: unknown) => data.agentConfigs.find((c) => c.id === id);
  const direct = configured.find((b) => b.chatType === 'p2p');
  const fallback = configOf(latest) ?? configOf(direct?.defaultAgentConfigId) ?? data.agentConfigs[0];
  if (!data.defaultAgentConfigId && fallback) data.defaultAgentConfigId = fallback.id;
  const opened = new Set<AgentConfig>();
  for (const b of configured) {
    const config = configOf(b.defaultAgentConfigId);
    if (config && b.access === 'members') opened.add(config);
    delete b.defaultAgentConfigId;
  }
  for (const config of opened) config.openToMembers = true;
  const chosen = configOf(data.defaultAgentConfigId);
  store.log(
    '数据迁移',
    `${configured.length} 个会话绑定不再固定 Agent 配置，` +
      (chosen ? `默认的 Agent 配置是「${chosen.name}」，` : '') +
      `${opened.size} 个配置对成员开的话题开放`,
  );
}
// The lastAgentConfigId at the top of the state file of store, or undefined when it has none or cannot be read.
function latestBindingConfig(store: Store): unknown {
  try {
    return JSON.parse(fs.readFileSync(store.file, 'utf8')).lastAgentConfigId;
  } catch {
    return undefined;
  }
}
// Migrates schedules and pending proposals whose mode is 'new' (replaced by topic-less 'run') when the control plane loads the state.
// Keeps a backup of the state file once as state.json.before-schedule-runs.
export function migrateSchedules(store: Store) {
  const schedules = store.data.schedules.filter((s) => (s.mode as string) === 'new');
  const proposals = store.data.topics.filter((t) => (t.proposal?.fields.mode as string) === 'new');
  if (!schedules.length && !proposals.length) return;
  keepCopy(store, '.before-schedule-runs');
  for (const s of schedules) {
    s.mode = 'run';
  }
  for (const t of proposals) {
    if (t.proposal) t.proposal.fields.mode = 'run';
  }
  const parts: string[] = [];
  if (schedules.length) parts.push(`${schedules.length} 个定时任务`);
  if (proposals.length) parts.push(`${proposals.length} 个待确认定时任务提案`);
  store.log('数据迁移', `${parts.join('、')}的模式已由 new 迁移为 run（独立运行）`);
}
// The active run of a schedule as the versions before the session layer wrote it: they followed the agent of the run themselves, named it in
// the run (agent, '' until it started), and kept the state of the start and the sequences of the agent's state and replies they had read.
type RunBeforeSessions = ActiveRun & {
  state?: string;
  agent?: string;
  agentName?: string;
  stateSeq?: number;
  replySeq?: number;
};
// Migrates the active runs of schedules that a version before the session layer wrote (every such run has agentName), when the control plane
// starts, before the schedules do, in one save with a log line; the state file as that version wrote it is kept once as
// state.json.before-session-runs. That version followed the agent of the run itself, which no process of the session layer holds, so the run
// cannot go on. A run whose agent a topic holds now, which happens when norn task bind linked it and the version stopped before the run let
// it go, is done in that topic, as the bind would have left it (see Schedules.handOver): the topic keeps the agent and the workspace it works
// in. Any other run's agent goes to abandon(machine, ref), which has the runtime close it (see PolledRuntimes.abandon); the fields of that
// version go, and the run is left without a session, so Schedules.start fails it as interrupted, tells the owners and removes its workspace
// (see Schedules.interrupt). The time of the run, the history and the messages that wait stay as they are, so no time runs twice and no
// message is lost. Run again, it finds nothing to do.
export function migrateScheduleRuns(store: Store, abandon: (machine: string, ref: string) => void, now = Date.now) {
  const schedules = store.data.schedules.filter(
    (s) => (s.active as RunBeforeSessions | undefined)?.agentName !== undefined,
  );
  if (!schedules.length) return;
  keepCopy(store, '.before-session-runs');
  let handedOver = 0;
  for (const s of schedules) {
    const active: RunBeforeSessions = s.active!;
    const { machineId, agent } = active;
    const topic = agent
      ? (store.data.topics as object[])
          .filter(beforeSessions)
          .find((t) => t.machineId === machineId && t.agent === agent && ['starting', 'ready'].includes(t.state))
      : undefined;
    if (topic) {
      const run = s.runs.findLast((r) => r.n === active.n && r.due === active.due);
      if (run) {
        Object.assign(run, {
          outcome: 'done',
          endedAt: now(),
          topicId: topic.id,
          conclusion: boundConclusion(topic.title),
        });
      }
      delete s.active;
      handedOver += 1;
      continue;
    }
    if (agent) abandon(machineId, agent);
    delete active.state;
    delete active.agent;
    delete active.agentName;
    delete active.stateSeq;
    delete active.replySeq;
  }
  store.save();
  const interrupted = schedules.length - handedOver;
  const parts = [];
  if (interrupted) parts.push(`${interrupted} 个没法接着跟进，会记为中断`);
  if (handedOver) parts.push(`${handedOver} 个的 Agent 已经绑定到话题，记为完成`);
  store.log('数据迁移', `定时任务正在进行的独立运行有 ${schedules.length} 个来自会话层之前的版本：${parts.join('，')}`);
}
// An active run of a schedule and a background ask as the versions before the session layer read the events of their sessions for them kept
// them: with how far they read, in cursor.
type ReadingBeforeConsume = { cursor?: string };
// Hands how far the active runs of schedules, the open background asks and the runs through the interface that are not over read the events
// of their sessions, which the versions before the session layer read for them kept in their own records, to the session layer, which reads
// for them since (see Sessions.consume). It runs at every start of the control plane, after the session layer opened its records and before
// the plugins start, and the session layer moves a consumer on only where the record is further on (see Sessions.importCursors): the first
// start of this version hands it where the release before got, and a start after a rollback to the release before, which read on in the
// records, hands it where that release got, so no event is handled twice. The records keep their cursors as they are, for such a rollback;
// this version writes none, and records that are over hand none.
export function migrateConsumerCursors(
  store: Store,
  apiRuns: Pick<ApiRunRecords, 'oldCursors'>,
  importCursors: (cursors: { consumer: string; cursor: string }[]) => void,
) {
  const cursors = apiRuns.oldCursors().map(({ run, cursor }) => ({ consumer: apiRunConsumerOf(run), cursor }));
  for (const s of store.data.schedules) {
    const active = s.active as (ActiveRun & ReadingBeforeConsume) | undefined;
    if (active?.session && active.cursor !== undefined) {
      cursors.push({ consumer: runIdOf(s, active.n), cursor: active.cursor });
    }
  }
  for (const ask of store.data.asks as (Ask & ReadingBeforeConsume)[]) {
    if (ask.state === 'open' && ask.cursor !== undefined) {
      cursors.push({ consumer: askConsumerOf(ask.id), cursor: ask.cursor });
    }
  }
  if (cursors.length) importCursors(cursors);
}
// A topic as the versions before background asks wrote one that norn task ask opened without a chat: it ran in the background, without a
// thread, and its replies went to the topic that asked it (askedBy), itself possibly another such topic (see TopicBeforeSessions).
// Migrates the topics in the background that a version before background asks wrote into background asks (see asks/asks.ts), when the
// control plane starts, before the topics load, in one save with a log line; the state file as that version wrote it is kept once as
// state.json.before-asks. Each becomes an ask under its id, which is also the id of its workspace, with what it was routed to and the
// conversation of its agent, for the console's transcript; its asker is the topic that asked it, under the consumer of the topic, which
// outlives its sessions (see Topics.consumerOf), or the session of the ask that a topic in the background that asked it becomes. A topic
// whose agent was busy or starting cannot go on, since the session layer cannot take over an agent in the middle of its work: it becomes
// an ask that starts without a session, which Asks.start fails as interrupted, telling its asker. Any other becomes a closed ask, which
// cannot be continued; its workspace is removed unless the topic never had one or it was removed already. The agent that a ready topic
// still had goes to abandon(machine, ref), which has the runtime close it (see PolledRuntimes.abandon). The topic goes from the topics;
// what other topics hold of it, such as an askedBy that names it, is left, and names the ask (see migrateTopics). Run again, it finds
// nothing to do.
export function migrateBackgroundTopics(store: Store, abandon: (machine: string, ref: string) => void, now = Date.now) {
  const old = (store.data.topics as object[]).filter(beforeSessions).filter((t) => t.background);
  if (!old.length) return;
  keepCopy(store, '.before-asks');
  const backgroundIds = new Set(old.map((t) => t.id));
  const askerOf = (id: string): Consumer => (backgroundIds.has(id) ? { session: id } : { external: topicConsumer(id) });
  let interrupted = 0;
  for (const t of old) {
    const asker = t.askedBy ? askerOf(t.askedBy) : undefined;
    const working = t.state === 'starting' || Boolean(t.held?.length) || (t.state === 'ready' && !t.idleSince);
    const config = store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
    const kind = (t.adopted?.kind ?? config?.kind) as Kind | undefined;
    const ask: Ask = {
      id: t.id,
      title: t.title,
      ...(asker && { asker }),
      bindingId: t.bindingId,
      appId: t.appId,
      ...(t.opener && { opener: t.opener }),
      ...(t.projectId && { projectId: t.projectId }),
      ...(t.agentConfigId && { agentConfigId: t.agentConfigId }),
      ...(t.machineId && { machineId: t.machineId }),
      ...(t.branch && { branch: t.branch }),
      ...(t.cwd && { cwd: t.cwd }),
      state: working ? 'starting' : 'closed',
      askers: working && asker ? { [t.id]: asker } : {},
      unanswered: working && asker ? [t.id] : [],
      ...(kind && { kind }),
      ...(t.session?.id && { conversation: t.session.id }),
      createdAt: t.createdAt,
      lastInputAt: t.createdAt,
    };
    if (working) {
      interrupted += 1;
    } else {
      ask.closedAt = t.endedAt ?? now();
      if (t.routed && !t.swept && t.cwd) ask.releasing = true;
    }
    if (['starting', 'ready'].includes(t.state) && t.agent) abandon(t.machineId, t.agent);
    store.data.asks.push(ask);
  }
  store.data.topics = store.data.topics.filter((t) => !backgroundIds.has(t.id));
  store.save();
  store.log(
    '数据迁移',
    `后台话题有 ${old.length} 个来自后台调用之前的版本，已改为后台调用：${interrupted} 个正在进行，会记为中断并告诉提请求的 Agent，其余记为已结束`,
  );
}
// A topic as the versions before topics ran on sessions wrote it (see migrateTopics): the topic followed its agent itself, by the reference
// of the runtime (agent, '' while it had none) on its machine, with the sequences of the agent's state and replies that it had read; ready
// meant that the agent was there. What waited for the agent was kept on the topic: messages for a machine that was offline (held), what
// other topics gave back (handbacks) and the digests of a trusted caller; who asked it (askedBy) and who opened it (openedBy) were topic
// ids. session was the agent's conversation. A topic of the resident agent of a direct chat was one day of it, and what waited for the
// resident was in the inbox of its chat (see ResidentInbox).
type TopicBeforeSessions = Omit<
  Topic,
  'state' | 'session' | 'resident' | 'reactions' | 'cards' | 'cot' | 'openedBy' | 'adopted'
> & {
  state: 'starting' | 'ready' | 'failed' | 'closed' | 'choosing';
  machineId: string;
  agent: string;
  agentName: string;
  replySeq?: number;
  // Older records may lack the lists of reactions and cards.
  reactions?: { messageId: string; reactionId: string; stateSeq?: number | null }[];
  cards?: { requestId: number; messageId: string; title: string }[];
  cot?: TopicCot & { stateSeq?: number; toolSeq?: number };
  adopted?: { picker?: string; kind?: string; session?: string };
  session?: { agent: string; id: string; dir?: string };
  resident?: { posted: string[] } & Record<string, unknown>;
  openedBy?: string;
  askedBy?: string;
  pendingHandbacks?: string[];
  handbacks?: { id: string; text: string; notice: string; at: number; opened?: string }[];
  digests?: { pending: { key: string; text: string; at: number; notice?: string }[]; dropped: number; keys: string[] };
  held?: Message[];
  awaitedTurns?: unknown[];
  endRequest?: unknown;
  blockedSeq?: number;
  idleSince?: unknown;
  idleExited?: true;
  background?: true;
};
// The fields of a topic of before the session layer that no topic has any more.
const fieldsBeforeSessions = [
  'agent',
  'agentName',
  'replySeq',
  'held',
  'handbacks',
  'askedBy',
  'pendingHandbacks',
  'digests',
  'awaitedTurns',
  'endRequest',
  'blockedSeq',
  'idleSince',
  'idleExited',
] as const;
const beforeSessions = (t: object): t is TopicBeforeSessions => 'agentName' in t;

// What migrateTopics needs of the layers below the topics: abandon(machine, ref) has the runtime close an agent that no session holds (see
// PolledRuntimes.abandon), sessions restores the sessions of topics (see Sessions.restore) and names who gets the outcomes of the inputs
// that topics gave background asks (see Sessions.retarget), and startSpecOf gives the start of an agent of a configuration in a directory
// that exists (see AgentSpecs.startSpecOf).
export type TopicMigrationDeps = {
  abandon: (machine: string, ref: string) => void;
  sessions: Pick<Sessions, 'get' | 'restore' | 'retarget'>;
  startSpecOf: AgentSpecs['startSpecOf'];
  now?: () => number;
};

// Migrates the topics that a version before topics ran on sessions wrote, when the control plane starts, after the session layer opened its
// records and before the topics load, with a log line; the state file as that version wrote it is kept once as
// state.json.before-topic-sessions. That version followed the agents of topics itself, which no session holds, so every agent that it
// started is given to abandon, which closes it at the next poll of its machine, and the topic gets a session of the session layer instead:
// - A topic whose agent was there (ready), and one whose agent exited but whose workspace is still there, gets a session restored under the
//   topic's id with the topic's conversation (see Sessions.restore), from the start of its agent configuration in its directory, and is
//   open, without an end time: its next message starts the agent again on that conversation, as after an idle exit. One whose
//   configuration, directory or project is gone gets none, and ended; a message opens it again when Bridge can (see Lifecycle.restarts).
//   So does one of Antigravity whose conversation cannot go on in its directory (see conversationOf), which loses the conversation, so that
//   its next start begins a new one and tells the thread so (see lostConversation).
// - A topic that was starting keeps its route and starts again (see Lifecycle.start), with the messages that it held.
// - A topic that adopted an agent that is there keeps its reference in adoptRef, which the topics take over again as they start (see
//   Adoption.reattach).
// - The resident of a direct chat is one topic per chat: the latest day of a chat that has a resident becomes it, with its conversation
//   restored, and the earlier days stay ended; what waited in the inbox of the chat goes to that topic.
// - What waited for an agent goes to the session: messages into pending, which the topic gives the session as messages of the thread, and
//   what Bridge had to tell the agent (what other topics gave back, the digests) into carry, which the topics send once (see
//   Lifecycle.settle), with the line that the thread showed for each before in given (see Topic.given). On a topic that gets no session it
//   is dropped.
// - The topic that asked a topic in a chat follows its replies, and the one that opened a topic follows how it goes, under the consumer of
//   the topic, which outlives its sessions (see Topic.subscribers and Topics.consumerOf); so are the topics that asked background asks
//   named in the asks, and the inputs of those asks that wait for an outcome still name the topic as their consumer (see
//   retargetTopicInputs). What a topic owed another for one message (pendingHandbacks), the turns that a topic waited on (awaitedTurns) and
//   an end that an agent asked for in a turn that the update cut (endRequest) are dropped and counted in the log line.
// A session that a start before cut short is restored is found again, so a second start finishes what the first did not. Run again, it
// finds nothing to do.
export async function migrateTopics(store: Store, deps: TopicMigrationDeps) {
  const old = (store.data.topics as object[]).filter(beforeSessions);
  if (!old.length && !store.data.asks.some(askedByTopic)) return;
  keepCopy(store, '.before-topic-sessions');
  const now = deps.now ?? Date.now;
  const residents = residentTopics(store, old);
  for (const t of old) {
    const adoptedLive = t.adopted && t.state === 'ready';
    if (t.agent && ['starting', 'ready'].includes(t.state) && !adoptedLive) deps.abandon(t.machineId, t.agent);
  }
  const restored = new Set<string>();
  for (const t of old) {
    const spec = restorableSpec(store, deps, t, residents);
    if (!spec) continue;
    const conversation = conversationOf(t);
    try {
      await restoreOnce(deps.sessions, spec, { id: t.id, ...(conversation && { conversation }) });
      restored.add(t.id);
    } catch (e) {
      store.log('数据迁移', `话题「${t.title}」没能恢复会话：${publicText(e.message)}`, 'error');
    }
  }
  const sessionOf = (topicId: string) => residentOf(old, residents, topicId) ?? topicId;
  const counts = { carried: 0, dropped: 0 };
  const inboxes = store.data.residentInboxes;
  store.data.topics = (store.data.topics as object[]).map((x) => {
    if (!beforeSessions(x)) return x as Topic;
    return migratedTopic(store, x, { restored, residents, inboxes, sessionOf, counts, now: now() });
  });
  for (const ask of store.data.asks) {
    migrateAskers(ask, sessionOf);
    await retargetTopicInputs(deps.sessions, ask);
  }
  store.data.residentInboxes = [];
  store.save();
  store.log(
    '数据迁移',
    `${old.length} 个话题改为跑在会话层上：${restored.size} 个恢复了会话，下一条消息接着原来的对话；` +
      `${counts.carried} 条等着交给 Agent 的内容会交给会话，${counts.dropped} 条已经没有地方交，已丢弃`,
  );
}

// The resident topic of each binding that has a resident, by binding id: the latest of its days.
function residentTopics(store: Store, old: TopicBeforeSessions[]) {
  const chosen = new Map<string, TopicBeforeSessions>();
  for (const t of old) {
    if (!t.resident) continue;
    const b = store.data.bindings.find((x) => x.id === t.bindingId);
    if (!hasResident(b)) continue;
    const latest = chosen.get(b.id);
    if (!latest || latest.createdAt <= t.createdAt) chosen.set(b.id, t);
  }
  return chosen;
}

// The id of the resident topic that takes the place of topicId, a day of a resident, or nothing for any other topic.
function residentOf(old: TopicBeforeSessions[], residents: Map<string, TopicBeforeSessions>, topicId: string) {
  const t = old.find((x) => x.id === topicId);
  return t?.resident ? residents.get(t.bindingId)?.id : undefined;
}

// The spec of the session that topic t gets restored, or nothing when it gets none (see migrateTopics).
function restorableSpec(
  store: Store,
  deps: TopicMigrationDeps,
  t: TopicBeforeSessions,
  residents: Map<string, TopicBeforeSessions>,
): SessionSpec | undefined {
  if (t.adopted || t.state === 'choosing' || !t.cwd) return undefined;
  if (t.resident && residents.get(t.bindingId) !== t) return undefined;
  // A conversation that cannot go on here gets no session: the topic ends, and its next start begins a new conversation.
  if (t.session?.id && !conversationOf(t)) return undefined;
  if (t.resident && !conversationOf(t)) return undefined;
  const exited = t.state === 'closed' && t.routed && !t.swept;
  if (t.state !== 'ready' && !exited && !t.resident) return undefined;
  const b = store.data.bindings.find((x) => x.id === t.bindingId);
  const config = store.data.agentConfigs.find((c) => c.id === t.agentConfigId);
  if (!b || !config) return undefined;
  let agent;
  try {
    agent = deps.startSpecOf(config, {
      cwd: t.cwd,
      title: t.title,
      group: groupLabel(b),
      ...(t.projectId && { project: t.projectId }),
      ...(t.branch && { branch: t.branch }),
    });
  } catch {
    return undefined;
  }
  return { title: t.title, labels: topicLabels(t.id), agent, ...(!t.resident && { idleExitAfter: idleExitMs }) };
}

// The conversation of the agent of topic t that its sessions go on with, or nothing. agy goes on with a conversation in the directory where
// the conversation first ran, whatever directory it starts in, and the client cannot tell where that was (see docs/topics.md, 恢复会话), so a
// conversation of Antigravity goes on only when the release before recorded that it ran in the directory of the topic; some it recorded
// without a directory. The client checks the directory of a conversation of Claude or Codex itself.
function conversationOf(t: TopicBeforeSessions) {
  const s = t.session;
  if (!s?.id) return undefined;
  if (s.agent === 'agy' && s.dir !== t.cwd) return undefined;
  return s.id;
}

// Whether the agent of work topic t had a conversation that the migration drops (see conversationOf), which the release before told the
// thread of at the next start of the topic, when it started the agent on a new conversation: the topic is marked, so that its first start
// after the update tells it the same (see Topic.conversationLost). An adopted topic never starts an agent of its own, and the resident
// starts a new conversation every day.
const lostConversation = (t: TopicBeforeSessions) =>
  Boolean(t.session?.id) && !conversationOf(t) && !t.adopted && !t.resident;

// Restores the session of spec under options.id, unless a start before already did.
async function restoreOnce(
  sessions: TopicMigrationDeps['sessions'],
  spec: SessionSpec,
  options: { id: string; conversation?: string },
) {
  try {
    await sessions.get(options.id);
    return;
  } catch (e) {
    if (e.code !== 'session_not_found') throw e;
  }
  await sessions.restore(spec, options);
}

type Migration = {
  restored: Set<string>;
  residents: Map<string, TopicBeforeSessions>;
  inboxes: ResidentInbox[];
  sessionOf: (topicId: string) => string;
  counts: { carried: number; dropped: number };
  now: number;
};

// Topic t of before the session layer as a topic of the session layer (see migrateTopics).
function migratedTopic(store: Store, t: TopicBeforeSessions, m: Migration): Topic {
  const { state, resident, reactions, cards, cot, openedBy, adopted, askedBy, held, handbacks, digests } = t;
  const rest: Record<string, unknown> = { ...t };
  for (const field of [
    ...fieldsBeforeSessions,
    'state',
    'session',
    'resident',
    'reactions',
    'cards',
    'cot',
    'openedBy',
    'adopted',
  ])
    delete rest[field];
  const topic = rest as Topic;
  const chosenResident = resident && m.residents.get(t.bindingId) === t;
  const inbox = chosenResident ? m.inboxes.find((x) => x.bindingId === t.bindingId) : undefined;
  const pending: Pending[] = [...(held ?? []), ...inboxMessages(inbox)];
  const carried = [...handedBack(handbacks), ...heldDigests(digests), ...inboxNotices(inbox)];
  const carry = carried.map(({ id, text }) => ({ id, text }));
  topic.state = stateOf(t, m, pending.length + carry.length > 0);
  if (topic.state === 'open') topic.session = t.id;
  if (topic.state === 'starting' && adopted && state === 'ready') topic.adoptRef = t.agent;
  // A topic that is open or starting has not ended, whatever its agent of before did; one that stays ended has an end time.
  if (topic.state === 'open' || topic.state === 'starting') delete topic.endedAt;
  else if (['closed', 'failed'].includes(topic.state) && topic.endedAt === undefined) topic.endedAt = m.now;
  const conversation = conversationOf(t);
  if (conversation) topic.conversation = conversation;
  if (lostConversation(t)) topic.conversationLost = true;
  if (adopted)
    topic.adopted = { ...(adopted.picker && { picker: adopted.picker }), ...(adopted.kind && { kind: adopted.kind }) };
  if (resident) topic.resident = { posted: resident.posted, ...(chosenResident && { renewAt: rotationAt(m.now) }) };
  topic.reactions = [...(reactions ?? []), ...inboxReactions(inbox)].map(({ messageId, reactionId }) => ({
    messageId,
    reactionId,
  }));
  topic.cards = (cards ?? []).map(({ requestId, messageId, title }) => ({
    request: String(requestId),
    messageId,
    title,
  }));
  if (cot) {
    const { stateSeq, toolSeq, ...shown } = cot;
    topic.cot = shown;
  }
  const takes = topic.state === 'open' || topic.state === 'starting';
  if (takes && pending.length) topic.pending = pending;
  if (takes && carry.length) topic.carry = carry;
  const given = givenOf(carried);
  if (takes && !resident && given) topic.given = given;
  m.counts[takes ? 'carried' : 'dropped'] += pending.length + carry.length;
  m.counts.dropped += (t.pendingHandbacks?.length ?? 0) + (t.awaitedTurns?.length ?? 0) + (t.endRequest ? 1 : 0);
  if (openedBy)
    topic.openedBy = store.data.asks.some((a) => a.id === openedBy) ? { ask: openedBy } : { topic: openedBy };
  const subscribers = subscribersOf(store, t, m);
  if (subscribers.length) topic.subscribers = subscribers;
  return topic;
}

// The state of topic t on the session layer: open with a restored session, starting for a start that the update cut and for an adopted
// agent that is taken over again, the resident of a chat with something waiting for it without a session to restore, which starts, and
// ended for the rest, as it was.
function stateOf(t: TopicBeforeSessions, m: Migration, waits: boolean): Topic['state'] {
  if (m.restored.has(t.id)) return 'open';
  if (t.state === 'choosing') return 'choosing';
  if (t.adopted) return t.state === 'ready' && t.agent ? 'starting' : t.state === 'failed' ? 'failed' : 'closed';
  if (t.resident) return m.residents.get(t.bindingId) === t && waits ? 'starting' : 'closed';
  if (t.state === 'starting') return 'starting';
  if (t.state === 'failed') return 'failed';
  return 'closed';
}

// Who follows topic t (see Topic.subscribers): the topic that asked it in a chat, for its replies, and the topic or the ask that opened it,
// for how it goes, brief when the chat of the opener may not read the chat of t.
function subscribersOf(store: Store, t: TopicBeforeSessions, m: Migration): Subscriber[] {
  const subscribers: Subscriber[] = [];
  if (t.askedBy) subscribers.push({ consumer: followerOf(store, m, t.askedBy), types: ['reply'] });
  if (t.openedBy) {
    const opener =
      store.data.asks.find((a) => a.id === t.openedBy) ?? store.data.topics.find((x) => x.id === t.openedBy);
    const own = store.data.bindings.find((b) => b.id === opener?.bindingId);
    const reader = { chatId: own?.chatId ?? '', direct: own?.chatType === 'p2p' };
    subscribers.push({
      consumer: followerOf(store, m, t.openedBy),
      types: openerTypes,
      ...(!mayRead(t, reader) && { brief: true as const }),
    });
  }
  return subscribers;
}

// The consumer under which the topic or the ask with id id follows another topic. An ask, which a background topic of a release before
// background asks became (see migrateBackgroundTopics), follows with its session. A topic follows under its own consumer (see
// Topics.consumerOf), not under a session of it, since the topic outlives its sessions; a day of a resident follows as the resident topic.
function followerOf(store: Store, m: Migration, id: string): Consumer {
  if (store.data.asks.some((a) => a.id === id)) return { session: id };
  return { external: topicConsumer(m.sessionOf(id)) };
}

// An input that the migration carries into the next session of a topic, with what the thread shows once a turn takes it (see Topic.given),
// when it shows something.
type CarriedBefore = Carried & { given?: Given };

// What other topics gave back to a topic, as inputs that its session takes once, each with the line that the release before posted in the
// thread when it gave it (notice).
const handedBack = (handbacks: TopicBeforeSessions['handbacks']): CarriedBefore[] =>
  (handbacks ?? []).map((h) => ({ id: `handback:${h.id}`, text: h.text, given: { line: h.notice } }));

// The digests that waited for the agent of a topic, as the inputs that a trusted caller's digests are now (see ApiDigests): one of Feishu
// framed with digestLead, which the thread counts with the other digests of the turn, and a notice of Bridge's own as it is, with the line
// that the release before posted for it (notice), such as that of the outcome of a draft.
const heldDigests = (digests: TopicBeforeSessions['digests']): CarriedBefore[] =>
  (digests?.pending ?? []).map((d) =>
    d.notice
      ? { id: d.key, text: d.text, given: { line: d.notice } }
      : { id: 'digest:' + d.key, text: `${digestLead}\n\n${d.text}`, given: { digest: true } },
  );

// What the thread shows for each of carried once a turn takes it (see Topic.given), by the id of the input; nothing when none shows anything.
function givenOf(carried: CarriedBefore[]): Topic['given'] {
  const entries = carried.flatMap(({ id, given }) => (given ? [[id, given] as const] : []));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

// The messages of the owner that waited in the inbox of a resident, as messages of its topic.
const inboxMessages = (inbox: ResidentInbox | undefined): Pending[] =>
  (inbox?.items ?? []).flatMap((item) => (item.kind === 'message' ? [item.message] : []));

// The reactions on the messages that waited in the inbox of a resident.
const inboxReactions = (inbox: ResidentInbox | undefined) =>
  (inbox?.items ?? []).flatMap((item) => (item.kind === 'message' && item.reaction ? [item.reaction] : []));

// What Bridge had to tell a resident in the inbox of its chat, as inputs that its session takes once. The resident decides what its chat
// shows of them (see ResidentSessions), so they carry no line.
const inboxNotices = (inbox: ResidentInbox | undefined): CarriedBefore[] =>
  (inbox?.items ?? []).flatMap((item) => (item.kind === 'message' ? [] : [{ id: item.id, text: item.text }]));

// Whether a topic of before the session layer asked ask, which named it by its id.
const askedByTopic = (ask: Ask) => [ask.asker, ...Object.values(ask.askers)].some((asker) => asker && 'topic' in asker);

// The askers of ask that were topics become the consumers of those topics (see Ask.asker), which outlive their sessions.
function migrateAskers(ask: Ask, sessionOf: (topicId: string) => string) {
  const asConsumer = (asker: Consumer | { topic: string }): Consumer =>
    'topic' in asker ? { external: topicConsumer(sessionOf(asker.topic)) } : asker;
  if (ask.asker) ask.asker = asConsumer(ask.asker);
  for (const [input, asker] of Object.entries(ask.askers)) ask.askers[input] = asConsumer(asker);
}

// Names the asker of each input of ask that waits for an outcome still, which a topic gave it, as the consumer of that input (see
// Sessions.retarget), after migrateAskers named the topic by its consumer: the release before named the ask's own consumer for such an
// input (see consumerOf in asks.ts), read its outcomes there and handed them on to the topic, which this release leaves to the topic, which
// reads them under its own consumer. Every other input is left as it is. An ask that starts and whose session opened before the update
// has its request in its session already, and the asks plugin gives it again under the same id, which changes nothing (see Asks.start), so
// it is named too.
async function retargetTopicInputs(sessions: TopicMigrationDeps['sessions'], ask: Ask) {
  if (ask.state !== 'starting' && ask.state !== 'open') return;
  let session;
  try {
    session = await sessions.get(ask.id);
  } catch (e) {
    if (e.code === 'session_not_found') return;
    throw e;
  }
  for (const [input, replyTo] of Object.entries(session.replyTo)) {
    if (!('external' in replyTo) || replyTo.external !== askConsumerOf(ask.id)) continue;
    const asker = ask.askers[input] ?? ask.asker;
    if (asker && 'external' in asker) await sessions.retarget(ask.id, input, asker);
  }
}

// Copies the state file of store, as it is, to the same name with suffix, the first time only: the old version cannot read what a migration
// writes, and the first save follows at once. A copy that fails is logged, and the migration goes on.
function keepCopy(store: Store, suffix: string) {
  const copy = store.file + suffix;
  try {
    fs.copyFileSync(store.file, copy, fs.constants.COPYFILE_EXCL);
  } catch (e) {
    if (e.code !== 'EEXIST' && e.code !== 'ENOENT')
      store.log('数据迁移', `状态文件没能备份到 ${path.basename(copy)}：${e.message}`, 'error');
  }
}
// The name that migrateBindings gave a project, which a person may have changed since: the last part of its directory, with a number.
const given = (p: Project) =>
  new RegExp(`^${path.posix.basename(p.adopted!.dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( \\d+)?$`).test(p.name);
// Asks the client of machine m about the directory that each project adopted there and that nobody asked about yet, one project after the
// other, with inspect(m,dir), which resolves to {origin} (see inspectDirectory in link.ts). A directory that is the root of a repository
// with an origin turns its project into an isolated project of that repository: it loses the directory, is named after the repository if
// it still has the name it was given, and goes into a repository project that has that repository alone already, which then has its
// bindings and topics; a topic keeps the directory it started in. Any other directory, also that of an origin which is no remote address (a
// path), is marked as asked, once. A project that was removed
// or changed while the client answered stays as it is, and a directory the client cannot be asked about is asked again next time. Never
// rejects.
export async function convertAdopted(
  store: Store,
  m: Machine,
  inspect: (m: Machine, dir: string) => Promise<{ origin: string | null }>,
) {
  const { data } = store;
  for (const p of data.projects.filter((x) => x.adopted?.machineId === m.id && !x.adopted.inspected)) {
    const dir = p.adopted!.dir;
    let origin;
    try {
      ({ origin } = await inspect(m, dir));
    } catch (e) {
      store.log('数据迁移', `项目「${p.name}」的目录没能检查：${e.message}`, 'error');
      continue;
    }
    if (!data.projects.includes(p) || p.adopted?.dir !== dir || p.adopted.inspected) continue;
    if (!origin) {
      p.adopted.inspected = true;
      store.save();
      continue;
    }
    // An origin that is a path on the machine, or no address that a clone of Bridge could take, is no repository for a project: the directory stays.
    try {
      origin = repoUrl(origin);
    } catch {
      p.adopted.inspected = true;
      store.log(
        '数据迁移',
        `项目「${p.name}」的目录是仓库，但它的 origin（${publicText(origin)}）不是可以 clone 的远程地址，仍是共用目录的项目`,
        'error',
      );
      store.save();
      continue;
    }
    const same = data.projects.find(
      (q) =>
        q !== p &&
        !q.adopted &&
        q.workMode === 'isolated' &&
        q.repos.length === 1 &&
        repoKey(q.repos[0]) === repoKey(origin),
    );
    if (same) {
      for (const b of data.bindings) if (b.defaultProjectId === p.id) b.defaultProjectId = same.id;
      for (const t of data.topics) if (t.projectId === p.id) t.projectId = same.id;
      same.skills = [...new Set([...same.skills, ...p.skills])];
      data.projects = data.projects.filter((x) => x !== p);
      store.log('数据迁移', `项目「${p.name}」的仓库与项目「${same.name}」相同，已合并到它`);
      store.save();
      continue;
    }
    const renamed = given(p)
        ? uniqueName(
            repoName(origin),
            data.projects.filter((x) => x !== p).map((x) => x.name),
          )
        : p.name,
      was = p.name;
    Object.assign(p, { name: renamed, repos: [origin], workMode: 'isolated' });
    delete p.adopted;
    store.log('数据迁移', `项目「${was}」改为仓库 ${origin} 的项目${renamed !== was ? `，改名为「${renamed}」` : ''}`);
    store.save();
  }
}

// The workspaces that the plugins held before the capability layer recorded them (see Workspaces), which the record starts from once, in
// the release that brings it: every topic that was routed to a machine, apart from those that adopted an agent, which have no workspace of
// their own; the active run of every schedule and the runs whose workspace waits to be removed; and every background ask that was routed.
// A topic and an ask keep their branch for as long as their record is there, as freeBranch read them before, so that a new workspace never
// takes the name of a branch that one of them kept or works on again.
export function workspacesOfState(data: Pick<State, 'topics' | 'schedules' | 'asks'>): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [];
  const add = (workspace: string, machineId: string, project: string | undefined, branch: string | undefined) => {
    entries.push({ workspace, machineId, ...(project && { project }), ...(branch && { branch }) });
  };
  for (const t of data.topics) {
    if (t.routed && t.machineId && !t.adopted) add(t.workspace ?? t.id, t.machineId, t.projectId, t.branch);
  }
  for (const s of data.schedules) {
    const { active } = s;
    if (active?.machineId) add(runIdOf(s, active.n), active.machineId, active.projectId, active.branch);
    for (const r of s.releasing ?? []) {
      if (r.workspace) add(runIdOf(s, r.n), r.machineId, r.workspace.projectId, r.workspace.branch);
    }
  }
  for (const ask of data.asks) {
    if (ask.machineId) add(ask.id, ask.machineId, ask.projectId, ask.branch);
  }
  return entries;
}
