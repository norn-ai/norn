import { skillFiles } from '../capabilities/machine-files.ts';
import { ownerChannel } from '../capabilities/owner-channel.ts';
import http from 'node:http';
import { convertAdopted } from '../capabilities/adopted.ts';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { Store } from './storage.ts';
import { checkMachine } from '../capabilities/storage.ts';
import { saveMachine, operations, setEnabled, removeMachine } from '../machines/operations.ts';
import { publicText, enqueue, isRecord } from '../store/core.ts';
import { stateDir } from '../releases/state-dir.ts';
import { Platforms } from '../feishu/platform.ts';
import { ReceivedMessages } from '../feishu/received-messages.ts';
import { modelFrom } from '../capabilities/model.ts';
import { saveProject, removeProject, fillDescription } from '../capabilities/projects.ts';
import { saveAgentConfig, removeAgentConfig, setDefaultAgentConfig } from '../capabilities/agent-configs.ts';
import { ChatBindings } from '../feishu/chat-bindings.ts';
import { Registrations } from '../feishu/registration.ts';
import { migrateState, workspacesOfState } from './migration.ts';
import { Topics, topicConsumer } from '../topics/topics.ts';
import { TopicViews } from '../topics/topic-views.ts';
import { consoleTopics } from '../topics/console-topics.ts';
import { MachineAgents } from '../capabilities/machine-agents.ts';
import { Skills, requestLimit } from '../skill-platform/skills.ts';
import { Schedules } from '../schedules/schedules.ts';
import { ApiTopics } from '../topics/api-topics.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { ApiRuns } from '../topics/api-runs.ts';
import { Asks } from '../asks/asks.ts';
import { position } from '../machines/agent-runtime.ts';
import { Cutover } from './cutover.ts';
import { Sessions } from '../sessions/sessions.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { MachineFiles } from '../capabilities/machine-files.ts';
import { Commands } from '../capabilities/commands.ts';
import { ApiSetup } from './api-setup.ts';
import { ApiDigests } from '../topics/api-digests.ts';
import { ApiResident } from '../topics/api-resident.ts';
import { TopicDetail } from '../topics/topic-detail.ts';
import { Messages, ownerSink, sinkName, agentPrefixFrom, judgeFrom } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { ApiKnowledge, knowledgeImportLimit } from '../knowledge/api-knowledge.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { ApiDrafts } from '../messages/api-drafts.ts';
import { Outbox } from '../messages/outbox.ts';
import { Tasks } from '../tasks/task-core.ts';
import { threadSink, threadSinkName } from '../topics/thread-sink.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { Waiting } from '../tasks/waiting.ts';
import { ServiceCalls } from '../capabilities/service-calls.ts';
import { staticFile, sendStatic } from './web-assets.ts';
import { Clients } from '../machines/clients.ts';
import { Network } from '../machines/network.ts';
import { machineRuntime } from '../machines/machine-runtime.ts';
import { closeCodes } from '../machines/link.ts';
import { configText, consoleUrl } from '../machines/client.ts';
import { installation, signalUp } from '../releases/release.ts';
import { Updates, releasePath } from '../releases/updates.ts';
import { findRelease, downloadTo, sourceFrom } from '../releases/github.ts';
import type { Call } from '../machines/operations.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Policy } from '../tasks/task-types.ts';
import type { RuntimeStatus, ConsoleState, ConsoleAskDetail } from './console-state.ts';
// A machine that stages a release checks that its control plane loads (see check in release.ts) by starting it with --check: by this line
// every module that the control plane runs has loaded, and it stops before it reads its settings, touches its state directory or listens.
if (process.argv.includes('--check')) process.exit(0);
const bridgeUrl = consoleUrl(process.env.BRIDGE_URL),
  installed = installation(),
  dir = stateDir(process.env, installed);
const cutover = new Cutover(dir);
let running = !cutover.paused;
function available(m: Machine) {
  return running && !cutover.waiting(m.id) && clients.online(m.id);
}
const store = new Store(dir),
  live = new Map<string, RuntimeStatus>(),
  revisions = new Map<string, number>();
migrateState(store);
// auth and attempts are looked up also for a request without a session cookie, or without a remote address once its socket closed.
const keyfile = path.join(dir, 'access-key');
if (!fs.existsSync(keyfile)) fs.writeFileSync(keyfile, crypto.randomBytes(24).toString('base64url'), { mode: 0o600 });
const key = fs.readFileSync(keyfile, 'utf8').trim(),
  auth = new Map<string | undefined, number>(),
  attempts = new Map<string | undefined, { at: number; n: number }>();

// What Bridge does on a machine goes through the client of the machine (see operations and Clients.call).
const askModel = modelFrom(process.env),
  call: Call = (m, ...args) => {
    if (!running || cutover.waiting(m.id))
      return Promise.reject(Object.assign(Error('等待机器导入'), { code: 'client_offline' }));
    return clients.call(m, ...args);
  },
  ops = operations(call),
  runtime = machineRuntime(call),
  skills = new Skills(store.skills, skillFiles(call));
// What the control plane reads and writes on the machine of an agent besides its workspace: images, attachments and transcripts.
const machineFiles = new MachineFiles(ops);
function machine(id: unknown) {
  const m = store.data.machines.find((x) => x.id === id);
  if (!m) throw Error('机器连接不存在');
  return m;
}
function binding(id: unknown) {
  const b = store.data.bindings.find((x) => x.id === id);
  if (!b) throw Error('会话绑定不存在');
  return b;
}
// Only snapshots from the current client generation can update the console.
function runtimeStatus(m: Machine): RuntimeStatus {
  if (!m.enabled) return { state: 'disabled', agents: [] };
  if (!clients.online(m.id)) return { state: 'offline', agents: [] };
  const snapshot = live.get(m.id) || { state: 'connecting', agents: [] };
  const name = clients.runtimeName(m.id);
  return name ? { ...snapshot, runtime: name } : snapshot;
}
function ready(m: Machine, kind?: string) {
  const state = live.get(m.id);
  return m.enabled && clients.online(m.id) && state?.state === 'connected' && (!kind || !state.unavailable?.[kind]);
}
function offline(id: string) {
  revisions.set(id, (revisions.get(id) ?? 0) + 1);
  live.delete(id);
  if (!running) return;
  const pending = cutover.waiting(id);
  if (pending && clients.online(id)) {
    const message = String(pending.error ?? '机器「' + machine(id).name + '」正在迁移，完成后会自动继续，无需重发。');
    live.set(id, { state: 'error', agents: [], checkedAt: Date.now(), error: message });
    sessions.unavailable(id, 'runtime_unreachable', message, 0, true);
  } else sessions.unavailable(id, 'machine_offline', '客户端离线或机器已停用');
}
function status(m: Machine, update: import('../machines/link.ts').ControlApi['runtimeStatus']['params']) {
  if (clients.live.get(m.id)?.generation !== update.generation) return {};
  if (cutover.waiting(m.id)) {
    if ('error' in update) {
      cutover.reject(m.id, '机器「' + m.name + '」还未完成迁移，' + update.error);
      if (running) offline(m.id);
      return {};
    }
    try {
      if (!update.receipt || position(update.head).stream !== position(update.receipt.cursor).stream)
        throw Error('缺少匹配的迁移凭证');
      cutover.confirm(m.id, update.receipt);
    } catch (e) {
      cutover.reject(m.id, '机器「' + m.name + '」还未完成迁移，' + e.message);
      throw e;
    }
    if (running) align(m);
  }
  if (!running || !m.enabled) return {};
  revisions.set(m.id, (revisions.get(m.id) ?? 0) + 1);
  const error = (message: string, elapsed?: number) => {
    sessions.unavailable(m.id, 'runtime_unreachable', message, elapsed);
  };
  if ('error' in update) error(update.error, update.unavailableMs);
  else {
    const snapshot = { agents: update.agents, unavailable: update.unavailable, checkedAt: Date.now() };
    if (ready(m)) live.set(m.id, { state: 'connected', ...snapshot });
    else {
      live.set(m.id, { state: 'connecting', ...snapshot });
      try {
        sessions.reconnect(m.id, update.head, () => {
          if (m.enabled && clients.live.get(m.id)?.generation === update.generation) {
            live.set(m.id, { ...snapshot, ...live.get(m.id), state: 'connected' });
            void network.flush(m);
          }
        });
      } catch (e) {
        error(e.message);
      }
    }
  }
  return {};
}
async function refresh(m: Machine) {
  if (cutover.waiting(m.id)) return;
  const generation = clients.live.get(m.id)?.generation;
  if (!generation) return;
  const revision = revisions.get(m.id);
  try {
    const snapshot = await runtime.processes(m);
    if (revision === revisions.get(m.id)) status(m, { generation, ...snapshot });
  } catch (e) {
    if (revision === revisions.get(m.id)) status(m, { generation, error: e.message });
  }
}
const owner = () => clients.owner(),
  channel = () => clients.channelName();
// The images and files of drafts, in outbox of the state directory, until the owner sent them or did not (see outbox.ts).
const outbox = new Outbox(path.join(dir, 'outbox'));
// Whether what goes out as the owner starts with 【Agent 消息】 (see agentPrefixFrom); a bad value stops Bridge from starting.
const prefix = agentPrefixFrom(process.env);
// Whether drafts wait for a judge's judgment before they go to the owner, and how long (see judgeFrom); a bad value stops Bridge from starting.
const judge = judgeFrom(process.env);
// The task core, in tasks.db of the state directory. Its only sink sends as the owner, and what goes there needs the owner's approval; every
// other delivery and every end goes ahead.
const taskPolicy: Policy = {
  deliver: (_task, _output, target) => ('sink' in target && target.sink === sinkName ? 'approve' : 'allow'),
  end: () => 'allow',
};
const tasks = new Tasks(path.join(dir, 'tasks.db'), {
  sinks: {
    [sinkName]: ownerSink({ owner, channelOps: ownerChannel(call), outbox, prefix }),
    [threadSinkName]: threadSink({
      store: store.topics,
      app: (id) => platforms.app(id),
      post: (...args) => topics.post(...args),
      members: (...args) => platforms.members(...args),
      readImage: (t, path) => machineFiles.readImage(topics.machineOf(t), path),
      uploadImage: (...args) => platforms.uploadImage(...args),
    }),
  },
  policy: taskPolicy,
  now: Date.now,
});
// What Bridge knows of the judgment of each draft, in the database of the task core.
const judgments = new Judgments(path.join(dir, 'tasks.db'));
// Knowledge bases, entries, and revision history, in tables of their own inside tasks.db.
const knowledge = new KnowledgeStore(path.join(dir, 'tasks.db'));
const apiKnowledge = new ApiKnowledge(store.knowledge, knowledge);
const knowledgeForProject = (project: Parameters<KnowledgeStore['basesForProject']>[0]) =>
  knowledge.basesForProject(project).map(({ name, description, activeCount }) => ({ name, description, activeCount }));
// The session layer commits each event and its position together in tasks.db.
const sessionLog = (line: string, level?: 'info' | 'error') => store.log('Agent 会话', line, level);
const sessions = new Sessions({
  migrationObserver: (session) => {
    const t = store.data.topics.find((t) => t.session === session);
    return t && topicConsumer(t.id);
  },
  runtime: (machineId) => runtime.of(machine(machineId)),
  failed: (id, message) => {
    const state = { state: 'error' as const, error: publicText(message), agents: [], checkedAt: Date.now() };
    live.set(id, state);
    // Retry a failed reader independently of display snapshots, only while this failure is current.
    setTimeout(() => {
      if (live.get(id) === state && clients.online(id)) void refresh(machine(id));
    }, 10000).unref();
  },
  database: path.join(dir, 'tasks.db'),
  log: sessionLog,
});
// The records of the runs through the interface, in a table of tasks.db (see ApiRunRecords).
const apiRunRecords = new ApiRunRecords(path.join(dir, 'tasks.db'));
// The workspaces that the capability layer prepares, with their branches, in tasks.db; the release that brings the record fills it once with
// what the plugins held, the runs through the interface among them (see workspacesOfState).
const workspaces = new Workspaces(path.join(dir, 'tasks.db'), {
  initial: () => workspacesOfState(store.data, apiRunRecords.unfinished()),
});
const agentSpecs = new AgentSpecs({
  workspaces,
  prepareWorkspace: ops.prepareWorkspace,
  removeWorkspace: ops.removeWorkspace,
  placeSkills: (...args) => skills.place(...args),
  knowledgeForProject,
  machine: (id) => store.data.machines.find((m) => m.id === id),
  online: available,
  project: (id) => store.data.projects.find((p) => p.id === id),
  log: sessionLog,
});
const platforms = new Platforms(store.feishu, {
    onMessage: (...args) => topics.handle(...args),
    // A reply in an owner's direct chat without a binding to a card or a notice of a topic goes to that topic (see Topics.handleUnbound);
    // anything else asks for a binding.
    onUnbound: (a, msg) => {
      if (!topics.handleUnbound(a, msg)) void chatBindings.open(a, msg);
    },
    onBotMessage: (_a, b, msg) => void schedules.receiveMessage(b.id, msg),
    // Cards of drafts that wait for the owner move to the owner's direct chat once the app can post there, after a retry as well.
    onConnected: (a) => void messages.moveCards(a),
    // The ids of the messages taken, in a table of tasks.db, so that a message that Feishu pushes again after a restart is not taken twice.
    received: new ReceivedMessages(path.join(dir, 'tasks.db')),
    onCardAction: (a, evt) =>
      (evt.action?.value?.bind
        ? chatBindings
        : evt.action?.value?.schedule
          ? agentSchedules
          : evt.action?.value?.draft
            ? messages
            : topics
      ).click(a, evt),
  }),
  registrations = new Registrations(store.feishu, {
    connect: async (a) => {
      if (!a.allowedUsers.length) return false;
      if (!a.enabled || platforms.status(a).connection !== 'connected') {
        await platforms.setEnabled(a, true);
      }
      for (let i = 0; i < 20; i++) {
        if (platforms.status(a).connection === 'connected') return true;
        await new Promise((r) => setTimeout(r, 750));
      }
      throw Error('connection_timeout');
    },
  });
const topics = new Topics(store.topics, {
    sessions,
    agentSpecs,
    workspaces,
    files: machineFiles,
    agents: new MachineAgents(runtime, ready),
    tasks,
    askModel,
    download: (...args) => platforms.download(...args),
    machine,
    online: ready,
    clientOnline: (m) => clients.online(m.id),
    app: (id) => platforms.app(id),
    reply: (...args) => platforms.reply(...args),
    quote: (...args) => platforms.quote(...args),
    send: (...args) => platforms.send(...args),
    updateCard: (...args) => platforms.updateCard(...args),
    react: (...args) => platforms.react(...args),
    unreact: (...args) => platforms.unreact(...args),
    request: (...args) => platforms.request(...args),
    threadMessages: (...args) => platforms.threadMessages(...args),
    replyChain: (...args) => platforms.replyChain(...args),
    message: (...args) => platforms.message(...args),
    members: (...args) => platforms.members(...args),
    waiting: () => waiting.view(),
    handOffLine: (source, replied) => asks.handOffLine(source, replied),
    findScheduleMessage: (bindingId, messageIds) => schedules.findSentMessage(bindingId, messageIds),
  }),
  chatBindings = new ChatBindings(store.feishu, {
    reply: (...args) => platforms.reply(...args),
    updateCard: (...args) => platforms.updateCard(...args),
    chatName: (...args) => platforms.chatName(...args),
    askModel,
    handle: (...args) => topics.handle(...args),
  });
// What the topics tell the views of what waits on the owner and what the owner waits on, and norn task list (see TopicViews). The asks are
// made below, and read only once something asks the views.
const topicViews = new TopicViews({ store: store.topics, topics, asks: { find: (id) => asks.find(id) } });
// Its first check comes one interval after the start, once the apps have had time to connect. Each run of mode run is a session of its own.
const schedules = new Schedules(store.schedules, {
  topics,
  sessions,
  agents: agentSpecs,
  workspaces,
  askModel,
  machine,
  online: ready,
  app: (id) => platforms.app(id),
  send: (...args) => platforms.send(...args),
  members: (...args) => platforms.members(...args),
});
// The runs that services ask for through the interface, each a session of its own.
const apiRuns = new ApiRuns(store.topics, {
  records: apiRunRecords,
  sessions,
  agentSpecs,
  machine,
  online: ready,
  readTranscript: (m, params, options) => machineFiles.readTranscript(m, params, options),
});
// The requests that agents make of one another with norn task ask without a chat, each a session of its own.
const asks = new Asks(store.asks, {
  sessions,
  agents: agentSpecs,
  workspaces,
  topics,
  askModel,
  online: ready,
});
const apiTopics = new ApiTopics(store.topics, {
    topics,
    send: (...args) => platforms.send(...args),
    chatName: (...args) => platforms.chatName(...args),
  }),
  apiSetup = new ApiSetup(store.feishu, { schedules, chatName: (...args) => platforms.chatName(...args) }),
  apiDigests = new ApiDigests(store.topics, { topics, tasks, judgments, channel }),
  apiResident = new ApiResident(store.topics, { residentSessions: topics.residentSessions }),
  topicDetail = new TopicDetail(store.topics, {
    tasks,
    topics,
    getMessage: (app, messageId) => platforms.getMessage(app, messageId),
    readTranscript: (m, params, options) => machineFiles.readTranscript(m, params, options),
  });
const messages = new Messages(store.messages, {
  tasks,
  topics,
  app: (id) => platforms.app(id),
  owner,
  channel,
  channelOps: ownerChannel(call),
  send: (...args) => platforms.send(...args),
  updateCard: (...args) => platforms.updateCard(...args),
  outbox,
  prefix,
  judgments,
  ...(judge && { judge }),
});
const apiDrafts = new ApiDrafts(store.messages, { tasks, judgments, messages });
const agentHistory = new AgentHistory(store.tasks, {
  topics,
  runs: schedules,
  asks,
  sessions,
  agentsOf: async (m) => {
    const state = live.get(m.id);
    if (!state?.checkedAt || Date.now() - state.checkedAt > 30000) return (await runtime.processes(m)).agents;
    return state.agents;
  },
  online: available,
  readTranscript: (m, params, options) => machineFiles.readTranscript(m, params, options),
});
// What waits on the owner and what the owner waits on (see tasks/waiting.ts), from the records of the modules that keep them: the agents
// of topics and of background asks that wait in their terminal, the unanswered request cards of the topics, the drafts that wait for the
// owner's confirmation, the schedules whose card waits for a click; the open topics of the owner's direct chats and the requests of norn task
// ask, in a chat or in the background, whose answer has not come back.
const waiting = new Waiting({
  onOwner: [
    () => topicViews.stuckAgents(),
    () => topics.requestCards.waitingCards(),
    () => messages.waitingDrafts(),
    () => agentSchedules.waitingProposals(),
    () => asks.stuckAgents(),
  ],
  ownerOn: [() => topicViews.openInDirectChats(), () => topicViews.unansweredAsks(), () => asks.unanswered()],
  topics,
  runs: schedules,
  apiRuns,
  asks,
});
const agentTasks = new AgentTasks(store.tasks, {
  topics,
  adoption: topics.adoption,
  views: topicViews,
  tasks,
  history: agentHistory,
  runs: schedules,
  sessions,
  asks,
  app: (id) => platforms.app(id),
  online: ready,
  send: (...args) => platforms.send(...args),
});
const agentSchedules = new AgentSchedules(store.schedules, {
  topics,
  schedules,
  app: (id) => platforms.app(id),
  updateCard: (...args) => platforms.updateCard(...args),
});
async function state(): Promise<ConsoleState> {
  return {
    host: os.hostname(),
    version: '0.1.0',
    release: installed && { id: installed.release, commit: installed.commit },
    update: updates.status(),
    registration: registrations.status(),
    machines: store.data.machines.map(({ tokenHash, ...m }) => ({
      ...m,
      hasToken: Boolean(tokenHash),
      client: clients.status(m.id),
      ...runtimeStatus(m),
    })),
    apps: store.data.apps.map((a) => platforms.status(a)),
    projects: store.data.projects.map(({ adopted, ...p }) => ({ ...p, adopted: Boolean(adopted) })),
    agentConfigs: store.data.agentConfigs,
    ...(store.data.defaultAgentConfigId && { defaultAgentConfigId: store.data.defaultAgentConfigId }),
    bindings: store.data.bindings,
    skills: skills.list(),
    topics: await consoleTopics(topics),
    asks: await asks.view(),
    schedules: schedules.consoleList(),
    logs: store.data.logs.slice(-60),
  };
}
// The detail of the background ask with id id for the console (see ConsoleAskDetail), read as the detail of a topic is.
async function askDetail(id: string | null): Promise<{ status: number; body: ConsoleAskDetail | { error: string } }> {
  const view = (await asks.view()).find((a) => a.id === id);
  if (!id || !view) return { status: 404, body: { error: '没有这个后台会话' } };
  const where = (await asks.transcriptOf(id))!;
  const m = store.data.machines.find((x) => x.id === where.machineId);
  const transcript = await topicDetail.readTranscript(m, where.kind, where.conversation, where.cwd);
  return { status: 200, body: { ...view, transcript } };
}
// Whether the Host of a request is one the console answers to; the clients' WebSocket checks it too (see Clients). A client passes on the
// requests of norn schedule and norn skill on its machine (see client.ts), which are answered for the machine of its connection: the
// schedules of its agents, and reads of the skills of the platform alone (see Commands and Skills.answer). What the agent reads of a refusal goes through
// publicText, like the console's errors.
const allowedHost = (req: http.IncomingMessage) =>
  ['localhost', '127.0.0.1', os.hostname(), ...(process.env.BRIDGE_HOSTS || '').split(',')].includes(
    req.headers.host?.split(':')[0],
  );
const refusal = (e: Error) => {
  throw Error(publicText(e.message).slice(0, 1200));
};
// The requests of the norn commands of one kind, which the link carries as a method of its own (see ControlApi): the registry answers them.
const command =
  (kind: string) =>
  (m: Machine, { op, body, caller }: import('../machines/link.ts').CommandEnvelope) =>
    available(m)
      ? commands.run(m, kind, op, body, caller).catch(refusal)
      : Promise.reject(Error('正在迁移，请稍后再试'));
// Once the client of a machine is in, the projects that adopted a directory there are asked about it (see convertAdopted), one machine after the other.
const conversions = new Map<string, Promise<unknown>>();
const serviceCalls = new ServiceCalls({ offers: () => clients.offers(), call, log: (...args) => store.log(...args) });
const agentKnowledge = new AgentKnowledge(store.knowledge, knowledge, { topics, runs: schedules, asks });
// The norn commands that agents run (see capabilities/commands.ts): each module registers its own, and the topics, the runs through the
// interface and the background asks add their rules for their own sessions to commands that others register.
const commands = new Commands({ sessions });
for (const module of [
  agentTasks,
  agentHistory,
  waiting,
  messages,
  agentSchedules,
  skills,
  agentKnowledge,
  serviceCalls,
])
  module.register(commands);
for (const plugin of [topics, apiRuns, asks]) plugin.register(commands);
// The agent network (see network.ts).
const network = new Network(store.machines, {
  call,
  online: available,
  now: Date.now,
});
// Updates of the control plane and the machines to a release on GitHub, which the owner asks for (see updates.ts).
const releases = sourceFrom(process.env);
const updates = new Updates({
  installed,
  file: path.join(dir, 'update.json'),
  find: (to) => findRelease(releases, to),
  download: (url, file) => downloadTo(releases, url, file),
  connected: () => clients.connected(),
  prepare: (m, release, timeoutMs) => clients.call(m, 'prepareRelease', { release }, { timeoutMs }),
  restart: () => stop(),
  log: (message, level) => store.log('更新', message, level),
});
function align(m: Machine) {
  if (m.enabled) void network.flush(m);
  void skills.align(m);
  enqueue(conversions, 'adopted', () => convertAdopted(store.capabilities, m, ops.inspectDirectory));
}
const clients = new Clients(store.machines, {
  allowedHost,
  release: () => updates.running(),
  migration: (id) => cutover.pending(id),
  initialize: (id) => !sessions.cursor(id) && (!cutover.waiting(id) || !!cutover.pending(id)?.plan),
  left: offline,
  joined: (m) => {
    offline(m.id);
    if (available(m)) align(m);
  },
  methods: {
    runtimeStatus: status,
    schedules: command('schedules'),
    skills: command('skills'),
    messages: command('messages'),
    tasks: command('tasks'),
    services: command('services'),
    knowledge: command('knowledge'),
    // Their refusals keep their code, which the relay passes on to its runtime, and say nothing secret.
    forward: (m, params) => network.forward(m, params),
    listAgents: (m) => network.listAgents(m),
    notice: (m, params) =>
      running
        ? network.notice(m, params)
        : Promise.reject(Object.assign(Error('迁移暂停期间请稍后重试'), { code: 'offline' })),
  },
});
function equal(a: string | undefined, b: string) {
  const x = Buffer.from(a || ''),
    y = Buffer.from(b || '');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
// Whether a request carries the access key, which a program sends; authorized also takes the session of the console.
const bearer = (req: http.IncomingMessage) => equal(req.headers.authorization?.replace(/^Bearer /, ''), key);
function authorized(req: http.IncomingMessage) {
  if (bearer(req)) return true;
  return (auth.get(req.headers.cookie?.match(/(?:^|; )bridge_session=([^;]+)/)?.[1]) || 0) > Date.now();
}
function json(res: http.ServerResponse, code: number, data: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
// The JSON object that is the body of a request of at most limit characters, read as UTF-8 also when a piece ends inside a character. It is the
// console's, as it arrives: what reads it checks what it needs.
async function body(req: http.IncomingMessage, limit = 100000): Promise<any> {
  let s = '';
  req.setEncoding('utf8');
  // A body over the limit is still read to its end, and what comes past the limit is dropped as it arrives. Leaving the loop early would
  // destroy the request, and Node then stops reading the connection while the rest of the body is still coming: the connection, which
  // the answer keeps alive, stalls until its keep-alive timer closes it with the rest unread, and the client gets a reset instead of an
  // answer for the next request it sends on it.
  for await (const piece of req) {
    if (s.length <= limit) s += piece;
  }
  if (s.length > limit) throw Error('请求内容过大');
  const v = JSON.parse(s || '{}');
  if (!isRecord(v)) throw Error('请求内容无效');
  return v;
}
const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
    );
    // A request that a server received has its url.
    const url = new URL(req.url!, 'http://localhost'),
      p = url.pathname;
    if (!allowedHost(req)) return json(res, 403, { error: '不允许的 Host' });
    const asset = req.method === 'GET' && staticFile(p);
    if (asset) return sendStatic(res, asset);
    if (p === '/health') return json(res, 200, { ok: true, service: 'herdr-bridge' });
    // The release endpoints of the clients take the token of a machine, and nothing else: no client has the access key (see answerRelease).
    if (req.method === 'GET' && (p === releasePath || p.startsWith(releasePath + '/'))) {
      if (!clients.machineOf(req.headers.authorization?.replace(/^Bearer /, '') || ''))
        return json(res, 401, { error: 'token 无效' });
      return updates.answerRelease(p, res);
    }
    if (
      req.method === 'POST' &&
      !req.headers.authorization &&
      req.headers.origin !== 'http://' + req.headers.host &&
      req.headers.origin !== 'https://' + req.headers.host
    )
      return json(res, 403, { error: '跨站请求已拒绝' });
    if (p === '/api/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress,
        now = Date.now();
      let a = attempts.get(ip);
      if (!a || now - a.at > 60000) a = { at: now, n: 0 };
      attempts.set(ip, a);
      if (++a.n > 20) return json(res, 429, { error: '请稍后重试' });
      const b = await body(req);
      if (!equal(b.key, key)) return json(res, 401, { error: '访问密钥不正确' });
      const id = crypto.randomBytes(32).toString('hex');
      auth.set(id, now + 12 * 3600000);
      res.setHeader('Set-Cookie', `bridge_session=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
      return json(res, 200, { ok: true });
    }
    if (!authorized(req)) return json(res, 401, { error: '请先登录' });
    if (p === '/api/migration') {
      if (req.method === 'POST') {
        const { batch } = await body(req);
        if (!batch || batch !== cutover.status().batch) throw Error('迁移批次不匹配');
        if (!running) {
          cutover.activate();
          running = true;
          startBusiness();
          for (const m of store.data.machines)
            if (available(m)) {
              align(m);
              if (m.enabled) void refresh(m);
            }
        }
      }
      const status = cutover.status();
      return json(res, 200, {
        ...status,
        machines: status.machines.map((item) => ({
          ...item,
          name: store.data.machines.find((m) => m.id === item.machine)?.name,
          online: clients.online(String(item.machine)),
        })),
      });
    }
    if (!running) return json(res, 503, { error: '正在迁移，业务尚未开放' });
    // What a trusted caller reads of the live topics and hands to their agents (see ApiDigests), with the access key only: the console never needs it,
    // and the context names the owner's chats and holds what others wrote in them.
    if (p === '/api/topics/context' || p === '/api/topics/digest') {
      if (!bearer(req)) return json(res, 401, { error: '这个接口只接受访问密钥' });
      if (p === '/api/topics/context' && req.method === 'GET') {
        const topicId = url.searchParams.get('topicId');
        if (topicId === null) return json(res, 200, await apiDigests.context());
        const { status, body: answer } = await apiDigests.topic(topicId);
        return json(res, status, answer);
      }
      if (p === '/api/topics/digest' && req.method === 'POST') {
        const { status, body: answer } = await apiDigests.answer(await body(req));
        return json(res, status, answer);
      }
      return json(res, 404, { error: '接口不存在' });
    }
    // Lets a trusted automation program leave a notice for the resident agent of the owner's direct chat (see ApiResident),
    // with the access key only: the console never calls it.
    if (p === '/api/resident/notice') {
      if (!bearer(req)) return json(res, 401, { error: '这个接口只接受访问密钥' });
      if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
      const { status, body: answer } = await apiResident.answer(await body(req));
      return json(res, status, answer);
    }
    // The runs that a service asks for (see ApiRuns), for the access key and the console alike, and never for an agent or a machine: they have
    // neither, and what a run does is whatever its configuration allows.
    if (p === '/api/runs' || p.startsWith('/api/runs/')) {
      const { status, body: answer } = await apiRuns.answer(
        req.method!,
        p.slice('/api/runs'.length),
        url.searchParams,
        () => body(req, 200000),
      );
      return json(res, status, answer);
    }
    // The setup of a group that the owner's scripts do without posting in it (see ApiSetup), with the access key only: a schedule made here
    // skips the owner's confirm card, so only the owner's own key may do it, and the console has no use for it.
    if (p === '/api/bindings/add' || p === '/api/schedules/add') {
      if (!bearer(req)) return json(res, 401, { error: '这个接口只接受访问密钥' });
      if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
      const request = await body(req);
      const { status, body: answer } =
        p === '/api/bindings/add' ? await apiSetup.answerBinding(request) : await apiSetup.answerSchedule(request);
      return json(res, status, answer);
    }
    // What a judge reads of the drafts and its judgment of them (see ApiDrafts), with the access key only, like the topics above.
    if (p === '/api/drafts/judging' || p === '/api/drafts/history' || p === '/api/drafts/judge') {
      if (!bearer(req)) return json(res, 401, { error: '这个接口只接受访问密钥' });
      if (p === '/api/drafts/judging' && req.method === 'GET') return json(res, 200, apiDrafts.judging());
      if (p === '/api/drafts/history' && req.method === 'GET')
        return json(res, 200, apiDrafts.history(url.searchParams.get('chat'), url.searchParams.get('limit')));
      if (p === '/api/drafts/judge' && req.method === 'POST') {
        const { status, body: answer } = await apiDrafts.judge(await body(req));
        return json(res, status, answer);
      }
      return json(res, 404, { error: '接口不存在' });
    }
    // Batch import of knowledge entries, with the access key only: scripts backfill or sync entries by (base, externalKey).
    if (p === '/api/knowledge/import') {
      if (!bearer(req)) return json(res, 401, { error: '这个接口只接受访问密钥' });
      if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
      return json(res, 200, apiKnowledge.importEntries(await body(req, knowledgeImportLimit)));
    }
    if (p === '/api/state' && req.method === 'GET') return json(res, 200, await state());
    if (p === '/api/apps/avatar' && req.method === 'GET') {
      const avatar = await platforms.avatar(url.searchParams.get('id'));
      if (!avatar) return json(res, 404, { error: '没有头像' });
      res.writeHead(200, { 'Content-Type': avatar.type, 'Cache-Control': 'private, max-age=300' });
      return res.end(avatar.body);
    }
    // A skill with its files, which the console edits and norn skill exports; the state has only the index of the skills.
    if (p === '/api/skills/read' && req.method === 'GET')
      return json(res, 200, skills.read(url.searchParams.get('name')));
    // Full detail of a single topic for the console: task, location, Feishu link, and recent transcript read from its machine.
    if (p === '/api/topics/detail' && req.method === 'GET') {
      const { status, body: answer } = await topicDetail.get(url.searchParams.get('id'));
      return json(res, status, answer);
    }
    // Full detail of a background ask for the console: what the list shows of it, and the latest of its conversation.
    if (p === '/api/asks/detail' && req.method === 'GET') {
      const { status, body: answer } = await askDetail(url.searchParams.get('id'));
      return json(res, status, answer);
    }
    if (p === '/api/knowledge/bases' && req.method === 'GET') return json(res, 200, apiKnowledge.listBases());
    if (p === '/api/knowledge/entries' && req.method === 'GET')
      return json(res, 200, apiKnowledge.listEntries(url.searchParams));
    if (p === '/api/knowledge/entries/read' && req.method === 'GET')
      return json(res, 200, apiKnowledge.readEntry(url.searchParams.get('id')));
    if (p === '/api/knowledge/revisions' && req.method === 'GET')
      return json(res, 200, apiKnowledge.listRevisions(url.searchParams));
    if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
    const b = await body(req, p.startsWith('/api/skills/') ? requestLimit : undefined);
    let result: unknown = { ok: true };
    if (p === '/api/logout') {
      auth.delete(req.headers.cookie?.match(/(?:^|; )bridge_session=([^;]+)/)?.[1]);
      res.setHeader('Set-Cookie', 'bridge_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    } else if (p === '/api/machines/save') {
      const { machine: m, changed } = saveMachine(store.machines, b);
      // A client learns its machine's name from its hello, which it says again once dropped; its first list of agents follows.
      if (changed) clients.drop(m.id, '机器的名称已修改', closeCodes.changed);
      else if (!m.enabled) offline(m.id);
      else if (clients.online(m.id)) await refresh(m);
      result = { id: m.id };
    } else if (p === '/api/machines/connect') {
      const m = machine(b.id);
      setEnabled(store.machines, m, true);
      void network.flush(m);
      void skills.align(m);
      if (clients.online(m.id)) await refresh(m);
      result = runtimeStatus(m);
    } else if (p === '/api/machines/disconnect') {
      const m = machine(b.id);
      setEnabled(store.machines, m, false);
      offline(m.id);
    } else if (p === '/api/machines/remove') {
      if (cutover.pending(b.id)) throw Error('请先完成这台机器的导入');
      checkMachine(store.capabilities.data, b.id);
      removeMachine(store.machines, machine(b.id), () => {
        live.delete(b.id);
        clients.remove(b.id);
      });
    }
    // The config of the machine's client with a new token, shown once: for the control plane at BRIDGE_URL, else where the browser reached it.
    else if (p === '/api/machines/token') {
      result = { config: configText(bridgeUrl || 'http://' + req.headers.host, clients.issue(machine(b.id))) };
    }
    // An update to the latest release or to that of commit to, which only the owner asks for: the access key or the console, never the
    // token of a machine or an agent (see updates.ts). It answers once the control plane staged the release; the rest goes on after.
    else if (p === '/api/update') {
      if (b.to != null && typeof b.to !== 'string') throw Error('to 应为提交哈希');
      result = await updates.start(b.to ?? undefined);
    } else if (p === '/api/apps/registration/start') {
      result = registrations.start(b);
    } else if (p === '/api/apps/registration/cancel') {
      result = registrations.cancel(b.id);
    } else if (p === '/api/apps/save') {
      const a = await platforms.saveApp(b);
      result = { id: a.id };
    } else if (p === '/api/apps/test') {
      result = await platforms.verify(platforms.app(b.id));
      store.log('凭证验证', platforms.app(b.id).name + ' 验证通过');
    } else if (p === '/api/apps/toggle') {
      await platforms.setEnabled(platforms.app(b.id), Boolean(b.enabled));
    } else if (p === '/api/apps/remove') {
      await platforms.remove(b.id);
    } else if (p === '/api/apps/unbound-groups') {
      platforms.setUnboundGroups(b.id, b.unboundGroups);
    } else if (p === '/api/projects/save') {
      const x = saveProject(store.capabilities, b, knowledge.baseNames());
      result = { id: x.id };
      // The description is made in the background, from an online machine, and the save does not wait for it.
      fillDescription(
        store.capabilities,
        x,
        () => store.data.machines.filter((m) => m.enabled && clients.online(m.id)),
        async (m, repos) => (await ops.describeRepos(m, { repos }, { timeoutMs: 180000 })).readmes,
        askModel,
      );
      // The resident agents that work in the project go on with it as saved (see ResidentSessions.projectSaved).
      void topics.residentSessions.projectSaved(x.id);
    } else if (p === '/api/projects/remove') {
      removeProject(store.capabilities, b.id);
    } else if (p === '/api/agent-configs/save') {
      const x = saveAgentConfig(store.capabilities, b);
      result = { id: x.id };
      // The resident agents that run as the configuration go on with it as saved (see ResidentSessions.agentConfigSaved).
      void topics.residentSessions.agentConfigSaved(x.id);
    } else if (p === '/api/agent-configs/remove') {
      removeAgentConfig(store.capabilities, b.id);
    } else if (p === '/api/agent-configs/default') {
      setDefaultAgentConfig(store.capabilities, b.id);
    } else if (p === '/api/bindings/save') {
      const x = binding(b.id);
      platforms.saveBinding(x, b);
      void topics.residentSessions.bindingChanged(x);
      void apiDigests.accessChanged(x);
    } else if (p === '/api/bindings/remove') {
      platforms.removeBinding(b.id);
      void topics.lifecycle.unbind(b.id);
    } else if (p === '/api/schedules/save') {
      if (typeof b.id === 'string' && b.id.trim()) {
        const existing = schedules.get(b.id.trim());
        if (b.bindingId != null && b.bindingId !== existing.bindingId) throw Error('来源创建后不能修改');
        if (b.mode != null && b.mode !== existing.mode) throw Error('模式创建后不能修改');
        const updated = schedules.update(existing.id, b);
        result = { id: updated.id };
      } else {
        const target = binding(b.bindingId);
        if (!target.enabled) throw Error('会话绑定已停用');
        if (b.mode != null && b.mode !== 'run') throw Error('控制台只支持新建独立运行模式（run）的自动化任务');
        const added = schedules.add({
          bindingId: target.id,
          mode: 'run',
          trigger: b.trigger,
          cron: b.cron,
          timeZone: b.timeZone,
          senderIds: b.senderIds,
          task: b.task,
          createdBy: { api: true },
        });
        result = { id: added.id };
      }
    } else if (p === '/api/schedules/pause') {
      schedules.pause(String(b.id ?? ''));
    } else if (p === '/api/schedules/resume') {
      schedules.resume(String(b.id ?? ''));
    } else if (p === '/api/schedules/remove') {
      schedules.remove(String(b.id ?? ''));
    } else if (p === '/api/schedules/run') {
      // Validation throws synchronously; the run itself proceeds in the background on the schedule's queue.
      void schedules.triggerNow(String(b.id ?? ''));
    }
    // A topic that a trusted caller opens in a chat (see ApiTopics), whose refusals answer with their own status and code for the caller to react to.
    else if (p === '/api/topics/open') {
      const { status, body: answer } = await apiTopics.answer(b);
      return json(res, status, answer);
    }
    // Writes to skills come only from the console and the access key, never from an agent: a skill goes into every later topic, and an
    // agent can be talked into anything by what it reads.
    else if (p === '/api/skills/save') {
      skills.save(b.name, b.text, { create: Boolean(b.create) });
    } else if (p === '/api/skills/import') {
      skills.put(b.name, b.files);
    } else if (p === '/api/skills/preload') {
      skills.flag(b.name, b.preload);
    } else if (p === '/api/skills/remove') {
      skills.remove(b.name);
    } else if (p === '/api/knowledge/bases/save') {
      result = apiKnowledge.saveBase(b);
    } else if (p === '/api/knowledge/bases/remove') {
      result = apiKnowledge.removeBase(b);
    } else if (p === '/api/knowledge/entries/save') {
      result = apiKnowledge.saveEntry(b);
    } else if (p === '/api/knowledge/entries/supersede') {
      result = apiKnowledge.supersedeEntry(b);
    } else if (p === '/api/knowledge/entries/remove') {
      result = apiKnowledge.removeEntry(b);
    } else return json(res, 404, { error: '接口不存在' });
    return json(res, 200, result);
  } catch (e) {
    json(res, 400, { error: publicText(e.message).slice(0, 1200) });
  }
});

// An update that restarted the control plane is ended by the control plane that starts after it, which writes how it ended into
// update.json (see Updates.status). A switch to this release ends only once the launcher passed its trial, half a minute after the
// control plane listens, so the update is looked at every 5 s until it no longer switches, also when nobody asks for the state.
const settling = setInterval(() => {
  if (updates.status()?.state !== 'switching') clearInterval(settling);
}, 5000);
let judging: NodeJS.Timeout, runTicking: NodeJS.Timeout, sweeping: NodeJS.Timeout, firstSweep: NodeJS.Timeout;
function startBusiness() {
  judging = setInterval(() => void messages.sweep(), 5000);
  // Every 10 seconds: the sessions give inputs that wait to agents that were not reached, close what closed sessions hold and drop the old ones
  // (see Sessions.tick), the runs through the interface that took too long
  // or whose workspace is left are looked at (see ApiRuns.tick), and so are the background asks that saw nothing for long or whose workspace
  // is left (see Asks.tick), and the topics that wait for a machine and the residents whose renew is due (see Topics.tick).
  runTicking = setInterval(() => {
    void sessions.tick();

    void apiRuns.tick();
    void asks.tick();
    void topics.tick();
  }, 10000);
  sweeping = setInterval(() => topics.lifecycle.sweep(), 24 * 3600000);
  firstSweep = setTimeout(() => topics.lifecycle.sweep(), 5 * 60000);
  for (const a of store.data.apps)
    if (a.enabled)
      // A failure is logged here; the app goes on trying by itself (see Platforms.failed).
      platforms.start(a).catch((e) => store.log('平台连接', a.name + '：' + e.message, 'error'));
  // The sessions go on from their records, and then the topics, the runs through the interface, those of the schedules and the background
  // asks read their sessions on from where they read last.
  for (const m of store.data.machines) offline(m.id);
  network.start();
  sessions.start();
  void topics.start();
  apiRuns.start();
  schedules.start();
  asks.start();
  agentSchedules.start();
}
if (running) startBusiness();
server.on('upgrade', (req, socket, head) => clients.upgrade(req, socket, head));
server.listen(Number(process.env.PORT || 8080), process.env.BIND || '0.0.0.0', () => {
  console.log('herdr-bridge listening on ' + (process.env.PORT || 8080));
  // Listening is what the launcher waits for before a release on trial passes (see launcher.mts).
  if (installed) signalUp(installed.release);
});
// Stops the control plane and exits, on SIGTERM and when an update switched the release (see updates.ts): the service starts it again.
function stop() {
  network.stop();
  clearInterval(settling);
  clearInterval(sweeping);
  clearInterval(judging);
  clearInterval(runTicking);
  clearTimeout(firstSweep);
  schedules.stop();
  agentSchedules.stop();
  registrations.stop();
  apiRuns.stop();
  asks.stop();
  topics.stop();
  // The topics, the runs and the asks stop reading their sessions before the sessions stop.
  void sessions.stop();
  for (const a of store.data.apps) platforms.stop(a.id);
  clients.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', stop);
