import fs from 'node:fs';
import path from 'node:path';
import { uuid, publicText } from './core.ts';
import { configName } from '../topics/agent-configs.ts';
import { permissionMode } from '../capabilities/agent-spec.ts';
import { repoKey, repoName, repoUrl, uniqueName } from '../topics/projects.ts';
import { boundConclusion, runIdOf } from '../schedules/schedules.ts';
import { consumerOf as askConsumerOf } from '../asks/asks.ts';
import { consumerOf as apiRunConsumerOf } from '../topics/api-runs.ts';
import type { ApiRunRecords } from '../topics/api-run-records.ts';
import type { Store } from './core.ts';
import type {
  ActiveRun,
  AgentConfig,
  Ask,
  Asker,
  Binding,
  Kind,
  Machine,
  PermissionMode,
  Project,
  Topic,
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
  const topics = store.data.topics.filter(beforeRuntime) as (Topic & TopicBeforeRuntime)[];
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
      ? store.data.topics.find(
          (t) => t.machineId === machineId && t.agent === agent && ['starting', 'ready'].includes(t.state),
        )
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
// thread, and its replies went to the topic that asked it (askedBy), itself possibly another such topic.
type TopicBeforeAsks = Topic & { background?: true };
// Migrates the topics in the background that a version before background asks wrote into background asks (see asks/asks.ts), when the
// control plane starts, before the topics load, in one save with a log line; the state file as that version wrote it is kept once as
// state.json.before-asks. Each becomes an ask under its id, which is also the id of its workspace, with what it was routed to and the
// conversation of its agent, for the console's transcript; its asker is the topic that asked it, or the session of the ask that a topic in
// the background that asked it becomes. A topic whose agent was busy or starting cannot go on, since the session layer cannot take over an
// agent in the middle of its work: it becomes an ask that starts without a session, which Asks.start fails as interrupted, telling its
// asker. Any other becomes a closed ask, which cannot be continued; its workspace is removed unless the topic never had one or it was
// removed already. The agent that a ready topic still had goes to abandon(machine, ref), which has the runtime close it (see
// PolledRuntimes.abandon). The topic goes from the topics; what other topics hold of it, such as an askedBy that names it, is left, and
// finds no topic. Run again, it finds nothing to do.
export function migrateBackgroundTopics(store: Store, abandon: (machine: string, ref: string) => void, now = Date.now) {
  const old = (store.data.topics as TopicBeforeAsks[]).filter((t) => t.background);
  if (!old.length) return;
  keepCopy(store, '.before-asks');
  const backgroundIds = new Set(old.map((t) => t.id));
  let interrupted = 0;
  for (const t of old) {
    const asker: Asker | undefined = t.askedBy
      ? backgroundIds.has(t.askedBy)
        ? { session: t.askedBy }
        : { topic: t.askedBy }
      : undefined;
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
