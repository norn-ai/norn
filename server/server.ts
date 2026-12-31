import { notice } from '../feishu/message-cards.ts';
import { pluginHost } from '../plugin-host/host.ts';
import type { PluginRequest, PluginResponse } from '../plugin-host/api.ts';
import { activityPage, topicPlaces } from './api-activity.ts';
import { privateOutput, repliesPrivately } from '../tasks/upstream.ts';
import { GoalMonitor } from '../goals/monitor.ts';
import { ApiGoals } from './api-goals.ts';
import { GoalStore, TodoChanged } from '../goals/store.ts';
import { AgentGoals } from '../goals/agent-goals.ts';
import { waitingNote } from '../goals/waiting-note.ts';
import { RuntimeUpdates } from '../releases/runtime-updates.ts';
import { runtimeReleases } from '../runtimes/index.ts';
import { skillFiles } from '../capabilities/machine-files.ts';
import { ownerChannel } from '../capabilities/owner-channel.ts';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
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
import { refuseOlderState, dropCutoverRecords, migrateState, workspacesOfState } from './migration.ts';
import { askRetryHint, Topics } from '../topics/topics.ts';
import { TopicViews } from '../topics/topic-views.ts';
import { consoleTopics } from '../topics/console-topics.ts';
import { MachineAgents } from '../capabilities/machine-agents.ts';
import { Skills, requestLimit } from '../skill-platform/skills.ts';
import { Schedules, hookPrefix } from '../schedules/schedules.ts';
import { ScheduleEvents, eventBodyLimit, tooLarge, type HookAnswer } from '../schedules/events.ts';
import { ApiTopics } from '../topics/api-topics.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { ApiRuns } from '../topics/api-runs.ts';
import { Asks } from '../asks/asks.ts';
import { Sessions } from '../sessions/sessions.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { MachineFiles } from '../capabilities/machine-files.ts';
import { Commands } from '../capabilities/commands.ts';
import { ApiSetup } from './api-setup.ts';
import { ApiDigests } from '../topics/api-digests.ts';
import { ApiResident } from '../topics/api-resident.ts';
import { TopicDetail } from '../topics/topic-detail.ts';
import { FeishuLinks } from '../topics/feishu-links.ts';
import { Messages, sinkName } from '../messages/messages.ts';
import { ownerSink } from '../messages/owner-sink.ts';
import { Routes } from '../messages/routes.ts';
import { OfficialIds } from '../messages/official-ids.ts';
import { OfficialLookup } from '../messages/official-lookup.ts';
import { OwnerMessages } from '../feishu/owner-messages.ts';
import { KnowledgeStore } from '../knowledge/knowledge.ts';
import { ApiKnowledge, knowledgeImportLimit } from '../knowledge/api-knowledge.ts';
import { AgentKnowledge } from '../knowledge/agent-knowledge.ts';
import { BeforeCommand } from '../knowledge/before-command.ts';
import { CommandStops } from '../knowledge/command-stops.ts';
import { Outbox } from '../messages/outbox.ts';
import { Settings } from '../settings/settings.ts';
import { ownSettings } from '../settings/own-settings.ts';
import { AgentSettings } from '../settings/agent-settings.ts';
import { Tasks } from '../tasks/task-core.ts';
import { threadSink, threadSinkName } from '../topics/thread-sink.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import { AgentRefs } from '../tasks/agent-refs.ts';
import { AgentHistory } from '../tasks/agent-history.ts';
import { SessionGraph } from '../tasks/session-graph.ts';
import { OwnerWaits } from '../tasks/owner-waits.ts';
import { Waiting } from '../tasks/waiting.ts';
import { ApiPending } from './api-pending.ts';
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
import type { App } from '../feishu/contracts.ts';
import type { Policy } from '../tasks/task-types.ts';
import type { RuntimeStatus, ConsoleState, ConsoleAskDetail } from './console-state.ts';
import type { SessionEventType } from '../sessions/session-types.ts';
// A machine that stages a release checks that its control plane loads (see check in release.ts) by starting it with --check: by this line
// every module that the control plane runs has loaded, and it stops before it reads its settings, touches its state directory or listens.
if (process.argv.includes('--check')) process.exit(0);
const bridgeUrl = consoleUrl(process.env.BRIDGE_URL),
  installed = installation(),
  dir = stateDir(process.env, installed);
// Before anything is written to the state directory: a state that an older release wrote is refused (see refuseOlderState), and what the
// cutover to the event streams of the machines left goes.
refuseOlderState(dir);
dropCutoverRecords(dir);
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
  call: Call = (...args) => clients.call(...args),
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
// The machines whose client said that its runtime is out of reach, and has not yet said that it is back. Only the client ends such a fault:
// a listing of the agents that the control plane makes itself may get through while the runtime still fails what the client asks of it,
// and the owner would hear that the machine is back while it is not.
const faults = new Set<string>();
// Machine id has no client that the control plane follows: the session layer pauses it. Every machine whose client is not connected is
// paused this way, which is what tells the owner of work that waits on it (see OutageNotices): every machine as the control plane starts,
// one whose client drops, and one that the owner adds, saves, disables or enables while its client is not connected.
function offline(id: string) {
  revisions.set(id, (revisions.get(id) ?? 0) + 1);
  live.delete(id);
  faults.delete(id);
  sessions.unavailable(id, 'machine_offline', '客户端离线或机器已停用');
}
// What the client of machine m says of its runtime (update), or, when the control plane asked itself (fromClient false, see refresh), what
// the runtime listed; the latter changes nothing while a fault that the client reported stands.
function status(
  m: Machine,
  update: import('../machines/link.ts').ControlApi['runtimeStatus']['params'],
  fromClient = true,
) {
  if (!m.enabled || clients.live.get(m.id)?.generation !== update.generation) return {};
  if (!fromClient && faults.has(m.id)) return {};
  revisions.set(m.id, (revisions.get(m.id) ?? 0) + 1);
  if ('error' in update) {
    faults.add(m.id);
    live.set(m.id, { state: 'error', error: publicText(update.error), agents: [], checkedAt: Date.now() });
    sessions.unavailable(m.id, 'runtime_unreachable', update.error, update.unavailableMs);
  } else {
    faults.delete(m.id);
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
        // The events of the machine do not continue those that the control plane took, which is its own fault, not the runtime's.
        sessions.unavailable(m.id, 'sync_failed', e.message);
      }
    }
  }
  return {};
}
// The control plane asks a machine for its agents itself when the owner saves or connects it. A listing that fails says nothing of the
// runtime of the machine, which only its client says (see runtimeStatus): it is logged once and asked again every 10 seconds, one listing
// at a time, until the client says something newer or reconnects.
const listings = new Map<string, ReturnType<typeof setTimeout>>();
async function refresh(m: Machine, again = false) {
  const generation = clients.live.get(m.id)?.generation;
  if (!generation) return;
  const revision = revisions.get(m.id);
  try {
    const snapshot = await runtime.processes(m);
    if (revision === revisions.get(m.id)) status(m, { generation, ...snapshot }, false);
  } catch (e) {
    if (!again) store.log('机器连接', m.name + ' 没能列出 Agent，10 秒后再试：' + e.message, 'error');
    clearTimeout(listings.get(m.id));
    const retry = setTimeout(() => {
      listings.delete(m.id);
      const current = store.data.machines.find((x) => x.id === m.id);
      if (current && revision === revisions.get(m.id) && clients.live.get(m.id)?.generation === generation)
        void refresh(current, true);
    }, 10000);
    retry.unref();
    listings.set(m.id, retry);
  }
}
// The settings that the owner changes while the control plane runs, of norn and of the programs that work with it (see docs/setup.md).
const settings = new Settings(path.join(dir, 'tasks.db'), {
  own: ownSettings,
  log: (message) => store.log('设置', message),
});
const owner = () => clients.owner(),
  channel = () => clients.channelName();
// The images and files of drafts, in outbox of the state directory, until the owner sent them or did not (see outbox.ts).
const outbox = new Outbox(path.join(dir, 'outbox'));
// Whether what goes out through the owner channel starts with 【Agent 消息】 now.
const agentPrefix = () => settings.isOn('agent-prefix');
// Sending as the owner by Feishu's own API, with the login of the owner to the app of a topic (see routes.ts).
const ownerAccount = (a: App) => platforms.ownerLogins.account(a);
const ownerMessages = new OwnerMessages({
  fetch: (...args) => platforms.fetch(...args),
  token: (a) => platforms.ownerLogins.accessToken(a.id),
  uploadImage: (...args) => platforms.uploadImage(...args),
  request: (...args) => platforms.request(...args),
});
const routes = new Routes({
  officialSend: () => settings.isOn('official-send'),
  account: ownerAccount,
  lookup: new OfficialLookup({
    ids: new OfficialIds(path.join(dir, 'tasks.db')),
    channel,
    messages: ownerMessages,
    log: (text) => store.log('消息', text, 'error'),
  }),
  messages: ownerMessages,
  outbox,
  opensDocsAt: () => clients.opensDocsAt(),
});
// The task core, in tasks.db of the state directory. Its only sink sends as the owner, and what goes there needs the owner's approval; every
// other delivery and every end goes ahead.
const taskPolicy: Policy = {
  deliver: (_task, _output, target) => ('sink' in target && target.sink === sinkName ? 'approve' : 'allow'),
  end: () => 'allow',
};
const tasks = new Tasks(path.join(dir, 'tasks.db'), {
  sinks: {
    [sinkName]: ownerSink({
      outbox,
      agentPrefix,
      routes,
      originOf: (id) => messages.originOf(id),
      now: Date.now,
      channel: { owner, channelOps: ownerChannel(call) },
      official: { app: (id) => platforms.app(id), account: ownerAccount, messages: ownerMessages },
    }),
    [threadSinkName]: threadSink({
      store: store.topics,
      app: (id) => platforms.app(id),
      post: (...args) => topics.post(...args),
      members: (...args) => platforms.members(...args),
      directoryOf: (t) => topics.directoryOf(t),
      readImage: (t, path) => machineFiles.readImage(topics.machineOf(t), path),
      uploadImage: (...args) => platforms.uploadImage(...args),
    }),
  },
  policy: taskPolicy,
  now: Date.now,
});
// Knowledge bases, entries, and revision history, in tables of their own inside tasks.db.
const knowledge = new KnowledgeStore(path.join(dir, 'tasks.db'));
const apiKnowledge = new ApiKnowledge(store.knowledge, knowledge);
// Which commands were stopped so that an agent reads an entry first (see before-command.ts), in a table of tasks.db.
const commandStops = new CommandStops(path.join(dir, 'tasks.db'));
// The session layer commits each event and its position together in tasks.db.
const sessionLog = (line: string, level?: 'info' | 'error') => store.log('Agent 会话', line, level);
const sessions = new Sessions({
  runtime: (machineId) => runtime.of(machine(machineId)),
  // The session layer could not follow the events of the machine, and reads them again at its next tick; the console shows why meanwhile,
  // and the machine is ready again once it follows them (resumed), or once the reconnection of its client recovers it.
  failed: (id, message) => {
    live.set(id, { agents: [], ...live.get(id), state: 'error', error: publicText(message), checkedAt: Date.now() });
  },
  resumed: (id) => {
    const state = live.get(id);
    const m = store.data.machines.find((x) => x.id === id);
    if (!m || state?.state !== 'error' || faults.has(id)) return;
    const { error, ...rest } = state;
    live.set(id, { ...rest, state: 'connected' });
    void network.flush(m);
  },
  // Which agents may read what the events on the links of their tasks say (see AgentRefs, made below); it is asked only once the sessions run.
  readsFull: (session) => agentRefs.readsFull(session),
  readsDiagnostic: (session) => repliesPrivately({ topics, asks }, session),
  retryHint: askRetryHint,
  restartSettings: store.restartSettings,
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
  knowledgeForProject: (project) => knowledge.launchBases(project),
  machine: (id) => store.data.machines.find((m) => m.id === id),
  online: (m) => clients.online(m.id),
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
    connect: async (a, signal) => {
      if (!a.allowedUsers.length) return false;
      if (!a.enabled || platforms.status(a).connection !== 'connected') {
        await platforms.setEnabled(a, true);
      }
      for (let i = 0; i < 20; i++) {
        if (platforms.status(a).connection === 'connected') return true;
        await delay(750, undefined, { signal });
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
    findScheduleMessage: (bindingId, messageIds) => schedules.findSentMessage(bindingId, messageIds),
    appOfSession: (session) => schedules.appOf(session.labels) ?? asks.appOf(session),
    turnNote: (topicId, said) => waitingNote(goalStore, topicId, said),
    topicLink: async (t) => (await feishuLinks.threadUrls([t])).get(t.id),
  }),
  chatBindings = new ChatBindings(store.feishu, {
    reply: (...args) => platforms.reply(...args),
    updateCard: (...args) => platforms.updateCard(...args),
    chatName: (...args) => platforms.chatName(...args),
    askModel,
    handle: (...args) => topics.handle(...args),
  });
// The links that open topics in Feishu, one for the console and norn task, so that what was read of a root message is read once.
const feishuLinks = new FeishuLinks(store.topics, {
  getMessage: (app, messageId) => platforms.getMessage(app, messageId),
});
// What the topics tell the views of what waits on the owner and what the owner waits on, and norn task list (see TopicViews). The asks are
// made below, and read only once something asks the views.
const topicViews = new TopicViews({
  store: store.topics,
  topics,
  asks: { find: (id) => asks.find(id) },
  connected: (m) => clients.online(m.id),
});
// Its first check comes one interval after the start, once the apps have had time to connect. Each run of mode run is a session of its own.
// The address of an event schedule begins with BRIDGE_URL, and is only its path without it.
const schedules = new Schedules(store.schedules, {
  url: bridgeUrl,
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
  connected: (m) => clients.online(m.id),
});
// The links that the tasks of topics and background asks hold (see AgentRefs), and the events from outside that find them through those
// links (see ScheduleEvents): the schedules know the links only through the two operations that AgentRefs offers, holdersOf and deliver.
const agentRefs = new AgentRefs(store.taskRefs, {
  topics,
  topicTasks: store.links,
  tasks,
  asks,
  runs: schedules,
  apiRuns,
});
const scheduleEvents = new ScheduleEvents(store.scheduleSecrets, { schedules, holders: agentRefs, topics });
// The root sessions and the tree under each, for the session page of the console.
const sessionGraph = new SessionGraph({ topics: topicViews, chats: topics.chats, asks, schedules, now: Date.now });
const apiTopics = new ApiTopics(store.topics, {
    topics,
    send: (...args) => platforms.send(...args),
    chatName: (...args) => platforms.chatName(...args),
  }),
  apiSetup = new ApiSetup(store.feishu, {
    schedules,
    events: scheduleEvents,
    chatName: (...args) => platforms.chatName(...args),
  }),
  apiDigests = new ApiDigests(store.topics, { topics, tasks, channel }),
  apiResident = new ApiResident(store.topics, { residentSessions: topics.residentSessions }),
  topicDetail = new TopicDetail(store.topics, {
    tasks,
    topics,
    sessions,
    links: feishuLinks,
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
  agentPrefix,
  routes,
});
const agentHistory = new AgentHistory(store.tasks, {
  topics,
  runs: schedules,
  asks,
  sessions,
  links: feishuLinks,
  agentsOf: async (m) => {
    const state = live.get(m.id);
    if (!state?.checkedAt || Date.now() - state.checkedAt > 30000) return (await runtime.processes(m)).agents;
    return state.agents;
  },
  online: (m) => clients.online(m.id),
  readTranscript: (m, params, options) => machineFiles.readTranscript(m, params, options),
});
const agentSchedules = new AgentSchedules(store.schedules, {
  privateOutput: (topic) => privateOutput({ topics, asks }, { topic }),
  topics,
  schedules,
  app: (id) => platforms.app(id),
  updateCard: (...args) => platforms.updateCard(...args),
});
// What waits on the owner and what the owner waits on, for the agents that may read it and for the web page on which the owner decides.
const logWaits = (line: string) => store.log('等所有者处理的事', line, 'error');
const ownerWaits = new OwnerWaits({ topicViews, asks, messages, agentSchedules, log: logWaits });
const waiting = new Waiting({ waits: ownerWaits, topics, runs: schedules, apiRuns, asks });
const goalStore = new GoalStore(
  path.join(dir, 'tasks.db'),
  Date.now,
  (message) => store.log('任务', message, 'error'),
  (session, input) => sessions.inputAcceptedAt(session, input),
);
const goalMonitor = new GoalMonitor(goalStore, {
  topics,
  asks,
  refs: store.taskRefs,
  residents: () => settings.isOn('resident-goals'),
  log: (message) => store.log('负责会话', message, 'error'),
});
const agentGoals = new AgentGoals(goalStore, { topics, views: topicViews, asks, runs: schedules });
const agentTasks = new AgentTasks(store.tasks, {
  hooks: agentGoals,
  topics,
  adoption: topics.adoption,
  views: topicViews,
  links: feishuLinks,
  tasks,
  history: agentHistory,
  runs: schedules,
  sessions,
  asks,
  app: (id) => platforms.app(id),
  online: ready,
  send: (...args) => platforms.send(...args),
});
const apiPending = new ApiPending(store, {
  waits: ownerWaits,
  graph: sessionGraph,
  log: logWaits,
  chats: topics.chats,
  messages,
  requestCards: topics.requestCards,
  agentSchedules,
  asks,
});
const apiGoals = new ApiGoals(goalStore, { views: topicViews, links: feishuLinks, pending: apiPending, asks });
async function state(): Promise<ConsoleState> {
  return {
    host: os.hostname(),
    version: '0.1.0',
    release: installed && { id: installed.release, commit: installed.commit },
    update: updates.status(),
    runtimeUpdate: runtimeUpdates.plan,
    registration: registrations.status(),
    permissionGrant: platforms.permissions.status(),
    ownerLoginFlow: platforms.ownerLogins.status(),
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
// The detail of the background ask with id id for the console (see ConsoleAskDetail), read as the detail of a topic is. The session of an
// ask has the id of the ask (see Ask), until the session layer deletes it 7 days after it ended. While it is there the console reads its
// events, so the conversation on the machine is read only once it is gone.
async function askDetail(id: string | null): Promise<{ status: number; body: ConsoleAskDetail | { error: string } }> {
  const view = (await asks.view()).find((a) => a.id === id);
  if (!id || !view) return { status: 404, body: { error: '没有这个后台会话' } };
  if (await sessionKept(id)) return { status: 200, body: { ...view, sessions: [id] } };
  const where = (await asks.transcriptOf(id))!;
  const m = store.data.machines.find((x) => x.id === where.machineId);
  const transcript = await topicDetail.readTranscript(m, where.kind, where.conversation, where.cwd);
  return { status: 200, body: { ...view, sessions: [], transcript } };
}
// Whether the session layer still keeps the session with id id.
async function sessionKept(id: string) {
  try {
    await sessions.get(id);
    return true;
  } catch (e) {
    if (e.code !== 'session_not_found') throw e;
    return false;
  }
}
// How many sessions and events the console reads of at once (see sessionEvents), and how many characters of events one answer carries at
// most: a few long replies would make the answer large, while one reply is cut at 64 KiB on its machine already.
const eventReads = { sessions: 20, limit: 500, defaultLimit: 200, chars: 2000000 };
// GET /api/sessions/events: the events of the sessions that the request names, a page at a time, as Sessions.events reads them. The page
// is cut to eventReads.chars characters of JSON from the end away from where the reading starts (the oldest when it reads back, the
// newest when it reads on), which then says there is more; it keeps one event, however long.
async function sessionEvents(params: URLSearchParams): Promise<{ status: number; body: unknown }> {
  const ids = params.getAll('session');
  if (ids.length < 1 || ids.length > eventReads.sessions)
    return { status: 400, body: { error: `session 要有 1 到 ${eventReads.sessions} 个` } };
  const limitText = params.get('limit') ?? String(eventReads.defaultLimit);
  const limit = Number(limitText);
  if (!/^\d+$/.test(limitText) || limit < 1 || limit > eventReads.limit)
    return { status: 400, body: { error: `limit 应为 1 到 ${eventReads.limit} 的整数` } };
  const types = params.get('types');
  const before = params.get('before');
  const after = params.get('after');
  let page: Awaited<ReturnType<Sessions['events']>>;
  try {
    page = await sessions.events(ids, {
      ...(types !== null && { types: types.split(',') as SessionEventType[] }),
      ...(before !== null && { before }),
      ...(after !== null && { after }),
      limit,
    });
  } catch (e) {
    if (e.code === 'invalid_params') return { status: 400, body: { error: e.message } };
    if (e.code === 'session_not_found') return { status: 404, body: { error: '没有这个会话' } };
    throw e;
  }
  const forward = after !== null;
  const fromStart = forward ? page.events : [...page.events].reverse();
  let kept = 0;
  let chars = 0;
  for (const event of fromStart) {
    chars += JSON.stringify(event).length;
    if (kept > 0 && chars > eventReads.chars) break;
    kept += 1;
  }
  if (kept === page.events.length) return { status: 200, body: page };
  const taken = fromStart.slice(0, kept);
  return { status: 200, body: { events: forward ? taken : taken.reverse(), more: true } };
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
    commands.run(m, kind, op, body, caller).catch(refusal);
// Once the client of a machine is in, the projects that adopted a directory there are asked about it (see convertAdopted), one machine after the other.
const conversions = new Map<string, Promise<unknown>>();
const serviceCalls = new ServiceCalls({ offers: () => clients.offers(), call, log: (...args) => store.log(...args) });
const agentKnowledge = new AgentKnowledge(store.knowledge, knowledge, { topics, runs: schedules, asks });
const beforeCommand = new BeforeCommand({
  knowledge,
  agents: agentKnowledge,
  stops: commandStops,
  isOn: () => settings.isOn('knowledge-before-command'),
  now: Date.now,
});
// The norn commands that agents run (see capabilities/commands.ts): each module registers its own, and the topics, the runs through the
// interface and the background asks add their rules for their own sessions to commands that others register.
const host = pluginHost({
  store,
  settings,
  sessions,
  topics,
  asks,
  schedules,
  api: localApi,
  alert(message) {
    store.log('插件', message, 'error');
    for (const app of store.data.apps) {
      if (!app.enabled) continue;
      for (const chat of store.topics.ownerChats(app)) {
        void platforms
          .send(app, chat, { card: notice(message) })
          .catch((e) => store.log('插件', '通知所有者失败，' + publicText(e.message), 'error'));
      }
    }
  },
});
const { plugins } = host;
platforms.onReceived = host.received;
const commands = new Commands({ sessions });
host.register(commands);
for (const module of [
  agentTasks,
  agentRefs,
  agentHistory,
  waiting,
  messages,
  agentSchedules,
  skills,
  agentKnowledge,
  beforeCommand,
  agentGoals,
  new AgentSettings(settings, { topics, asks, runs: schedules }),
  serviceCalls,
])
  module.register(commands);
for (const plugin of [topics, apiRuns, asks]) plugin.register(commands);
// The agent network (see network.ts).
const network = new Network(store.machines, {
  call,
  online: (m) => clients.online(m.id),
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
const clients = new Clients(store.machines, {
  allowedHost,
  release: () => updates.running(),
  initialize: (id) => !sessions.cursor(id),
  left: offline,
  joined: (m) => {
    offline(m.id);
    if (m.enabled) void network.flush(m);
    void skills.align(m);
    enqueue(conversions, 'adopted', () => convertAdopted(store.capabilities, m, ops.inspectDirectory));
  },
  methods: {
    runtimeStatus: status,
    schedules: command('schedules'),
    skills: command('skills'),
    messages: command('messages'),
    tasks: command('tasks'),
    services: command('services'),
    knowledge: command('knowledge'),
    goals: command('goals'),
    plugins: command('plugins'),
    settings: command('settings'),
    commandWatch: (m) => ({ watched: m.enabled ? beforeCommand.watched() : null }),
    checkCommand: async (m, { caller, ...body }) =>
      (await command('hooks')(m, { op: 'check', body, caller })) as { stops: boolean },
    stopCommand: async (m, { caller, ...body }) =>
      (await command('hooks')(m, { op: 'stop', body, caller })) as { reason: string | null },
    // Their refusals keep their code, which the relay passes on to its runtime, and say nothing secret.
    forward: (m, params) => network.forward(m, params),
    listAgents: (m) => network.listAgents(m),
    notice: (m, params) => network.notice(m, params),
  },
});
const runtimeUpdates = new RuntimeUpdates({
  dir,
  source: releases,
  sources: runtimeReleases,
  machines: () => store.data.machines,
  release: installed?.release,
  connection: (id) => clients.live.get(id),
  call: (id, runtime, request) => clients.call(machine(id), 'runtimeUpdate', { runtime, request }),
});
const runtimeAssets = '/api/client/runtime-assets/';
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
// The body of a request as it came, at most limit bytes of it. What comes past the limit is read and dropped, for the reason that body
// gives.
async function rawBody(req: http.IncomingMessage, limit: number) {
  const pieces: Buffer[] = [];
  let size = 0;
  for await (const piece of req as AsyncIterable<Buffer>) {
    if (size < limit) pieces.push(piece.subarray(0, limit - size));
    size += piece.length;
  }
  return Buffer.concat(pieces);
}
// A request to the address of an automation task triggered by external events, at path p (see ScheduleEvents). Its head is checked before
// its body is read: a sender without the secret of the task, or whose head says that the body is over the limit, is answered at once, and
// the connection closes. Node would otherwise read the rest of the body to keep the connection alive, and anyone could hold a connection
// with a body that it sends slowly. Once the head passed, the body is read, one byte more than an event may have at most, which makes the
// answer 413 too.
async function answerHook(req: http.IncomingMessage, res: http.ServerResponse, p: string) {
  if (req.method !== 'POST') return json(res, 404, { error: '接口不存在' });
  // An address with a slash after it is the same address.
  const id = p.slice(hookPrefix.length).replace(/\/$/, '');
  const head = scheduleEvents.authorize(id, req.headers.authorization, req.socket.remoteAddress);
  let answer: HookAnswer;
  if ('answer' in head) answer = head.answer;
  else if (Number(req.headers['content-length']) > eventBodyLimit) answer = tooLarge;
  else answer = scheduleEvents.receive(head.schedule, await rawBody(req, eventBodyLimit + 1));
  if (answer.status === 401 || answer.status === 413) res.setHeader('Connection', 'close');
  return json(res, answer.status, answer.body);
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
    if (req.method === 'GET' && p.startsWith(runtimeAssets)) {
      const m = clients.machineOf(req.headers.authorization?.replace(/^Bearer /, '') || '');
      if (!m) return json(res, 401, { error: 'token 无效' });
      const file = runtimeUpdates.asset(m.id, p.slice(runtimeAssets.length));
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: '没有这个运行时文件' });
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': fs.statSync(file).size,
        'cache-control': 'no-store',
      });
      fs.createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
      return;
    }
    // An event for an automation task triggered by external events. The secret of the task is all that lets it in, so it comes before the
    // check of cross-site requests and the login: a sender is no browser, and has neither an Origin of this site nor a session of the
    // console.
    if (p.startsWith(hookPrefix)) return await answerHook(req, res, p);
    if (
      (p === '/api/pending' || p === '/api/pending/decide' || p === '/api/goals' || p.startsWith('/api/goals/')) &&
      !bearer(req)
    )
      return json(res, 401, { error: '这个接口只接受访问密钥' });
    if (
      !['GET', 'HEAD'].includes(req.method!) &&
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
    if (p === '/api/apps/avatar' && req.method === 'GET') {
      const avatar = await platforms.avatar(url.searchParams.get('id'));
      if (!avatar) return json(res, 404, { error: '没有头像' });
      res.writeHead(200, { 'Content-Type': avatar.type, 'Cache-Control': 'private, max-age=300' });
      return res.end(avatar.body);
    }
    if (p === '/api/logout' && req.method === 'POST') {
      auth.delete(req.headers.cookie?.match(/(?:^|; )bridge_session=([^;]+)/)?.[1]);
      res.setHeader('Set-Cookie', 'bridge_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return json(res, 200, { ok: true });
    }
    const result = await dispatch(req.method!, url, bearer(req), (limit) => body(req, limit), req.headers.host);
    return json(res, result.status, result.body);
  } catch (e) {
    const result = apiError(e);
    json(res, result.status, result.body);
  }
});

function apiError(e: Error): PluginResponse {
  return { status: e instanceof TodoChanged ? 409 : 400, body: { error: publicText(e.message).slice(0, 1200) } };
}

// Both transports share the same JSON routes and limits. Login, binary downloads and machine tokens
// for downloading releases belong to the HTTP transport alone.
async function localApi({ method, path, body }: PluginRequest): Promise<PluginResponse> {
  try {
    if (typeof path !== 'string' || !path.startsWith('/api/') || typeof method !== 'string')
      throw Error('需要本地 API 路径和方法');
    const url = new URL(path, 'http://localhost');
    if (!url.pathname.startsWith('/api/')) throw Error('需要本地 API 路径');
    return await dispatch(
      method,
      url,
      true,
      async (limit = 100000) => {
        if (body === undefined) return {};
        if (!isRecord(body) || JSON.stringify(body).length > limit) throw Error('请求内容无效或过大');
        return body;
      },
      'localhost',
    );
  } catch (e) {
    return apiError(e);
  }
}

async function dispatch(
  method: string,
  url: URL,
  withKey: boolean,
  read: (limit?: number) => Promise<any>,
  host?: string,
): Promise<PluginResponse> {
  const p = url.pathname;
  const reply = (status: number, body: unknown) => ({ status, body });
  if (p === '/api/plugins' || p.startsWith('/api/plugins/')) {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method === 'GET' && p === '/api/plugins') return reply(200, { plugins: plugins.list() });
    if (method === 'GET' && p === '/api/plugins/read')
      return reply(200, plugins.read(url.searchParams.get('name') ?? ''));
    if (method === 'POST' && p === '/api/plugins/import')
      return reply(200, await plugins.install(await read(requestLimit)));
    if (method === 'POST' && p === '/api/plugins/remove') {
      await plugins.remove((await read()).name);
      return reply(200, { ok: true });
    }
    return reply(404, { error: '接口不存在' });
  }
  const route = plugins.route(p);
  if (route) {
    if (route.auth === 'bearer' && !withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    return plugins.http({
      method,
      path: p + url.search,
      ...(!['GET', 'HEAD'].includes(method) && { body: await read() }),
    });
  }
  if (p === '/api/pending' || p === '/api/pending/decide' || p === '/api/goals' || p.startsWith('/api/goals/')) {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (p === '/api/goals' && method === 'GET') return reply(200, await apiGoals.list());
    if (method === 'POST' && /^\/api\/goals\/(save|todos\/done|state|move|merge)$/.test(p))
      return reply(200, await apiGoals.change(p.slice('/api/goals/'.length), await read()));
    if (p === '/api/pending' && method === 'GET') return reply(200, await apiPending.list());
    if (p === '/api/pending/decide' && method === 'POST') {
      const { status, body: answer } = await apiPending.decide(await read());
      return reply(status, answer);
    }
    return reply(404, { error: '接口不存在' });
  }
  if (['/api/bindings', '/api/topics/places', '/api/topics/activity'].includes(p)) {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'GET') return reply(404, { error: '接口不存在' });
    if (p === '/api/bindings') {
      const bindings = store.data.bindings.map(({ id, name, appId, chatId, chatType, enabled, resident }) => ({
        id,
        name,
        appId,
        chatId,
        chatType,
        enabled,
        resident: Boolean(resident),
      }));
      return reply(200, { bindings });
    }
    return reply(
      200,
      p === '/api/topics/activity'
        ? activityPage(topicViews, url.searchParams)
        : topicPlaces(topicViews, feishuLinks, store.data.topics, url.searchParams.getAll('topicId')),
    );
  }
  // What a trusted caller reads of the live topics and hands to their agents (see ApiDigests), with the access key only: the console never needs it,
  // and the context names the owner's chats and holds what others wrote in them.
  if (p === '/api/topics/context' || p === '/api/topics/digest') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (p === '/api/topics/context' && method === 'GET') {
      const topicId = url.searchParams.get('topicId');
      if (topicId === null) return reply(200, await apiDigests.context());
      const { status, body: answer } = await apiDigests.topic(topicId);
      return reply(status, answer);
    }
    if (p === '/api/topics/digest' && method === 'POST') {
      const { status, body: answer } = await apiDigests.answer(await read());
      return reply(status, answer);
    }
    return reply(404, { error: '接口不存在' });
  }
  // Lets a trusted automation program leave a notice for the resident agent of the owner's direct chat (see ApiResident),
  // with the access key only: the console never calls it.
  if (p === '/api/resident/notice') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'POST') return reply(404, { error: '接口不存在' });
    const { status, body: answer } = await apiResident.answer(await read());
    return reply(status, answer);
  }
  // The runs that a service asks for (see ApiRuns), for the access key and the console alike, and never for an agent or a machine: they have
  // neither, and what a run does is whatever its configuration allows.
  if (p === '/api/runs' || p.startsWith('/api/runs/')) {
    const { status, body: answer } = await apiRuns.answer(method, p.slice('/api/runs'.length), url.searchParams, () =>
      read(200000),
    );
    return reply(status, answer);
  }
  // The setup of a group that the owner's scripts do without posting in it (see ApiSetup), with the access key only: a schedule made here
  // skips the owner's confirm card, so only the owner's own key may do it, and the console has no use for it.
  if (p === '/api/bindings/add' || p === '/api/schedules/add') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'POST') return reply(404, { error: '接口不存在' });
    const request = await read();
    const { status, body: answer } =
      p === '/api/bindings/add' ? await apiSetup.answerBinding(request) : await apiSetup.answerSchedule(request);
    return reply(status, answer);
  }
  // A new secret for an event schedule (see ApiSetup.renewSecret), with the access key only: the secret lets a sender in, and only the owner
  // may hand one out, as with the schedules that POST /api/schedules/add makes.
  if (p === '/api/schedules/secret') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'POST') return reply(404, { error: '接口不存在' });
    const { status, body: answer } = await apiSetup.answerSecret(await read());
    return reply(status, answer);
  }
  // Batch import of knowledge entries, with the access key only: scripts backfill or sync entries by (base, externalKey).
  if (p === '/api/knowledge/import') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'POST') return reply(404, { error: '接口不存在' });
    return reply(200, apiKnowledge.importEntries(await read(knowledgeImportLimit)));
  }
  // A program outside norn hands in its own settings (see Settings.define), with the access key only: the console has none to hand in.
  if (p === '/api/settings/define') {
    if (!withKey) return reply(401, { error: '这个接口只接受访问密钥' });
    if (method !== 'POST') return reply(404, { error: '接口不存在' });
    const definition = await read();
    if (plugins.owns(definition.source)) throw Error('插件设置由清单声明');
    return reply(200, { settings: settings.define(definition) });
  }
  if (p === '/api/settings' && method === 'GET') return reply(200, { settings: settings.list() });
  if (p === '/api/state' && method === 'GET') return reply(200, await state());
  // The console state has only the skill index. Read the files separately for editing or export.
  if (p === '/api/skills/read' && method === 'GET') return reply(200, skills.read(url.searchParams.get('name')));
  // Full detail of a single topic for the console: task, location, Feishu link, its sessions, and, once they are gone, the recent
  // transcript read from its machine.
  if (p === '/api/topics/detail' && method === 'GET') {
    const { status, body: answer } = await topicDetail.get(url.searchParams.get('id'));
    return reply(status, answer);
  }
  // The root sessions for the console, and the tree that a session is in.
  if (p === '/api/graph/roots' && method === 'GET') return reply(200, await sessionGraph.roots());
  if (p === '/api/graph/tree' && method === 'GET') {
    const { status, body: answer } = await sessionGraph.tree(url.searchParams.get('node'));
    return reply(status, answer);
  }
  // The detail of a schedule, with the topics that its runs led to, and the chats in which the owner can hand out work.
  if (p === '/api/schedules/detail' && method === 'GET') {
    const detail = schedules.consoleDetail(url.searchParams.get('id'));
    return detail ? reply(200, detail) : reply(404, { error: '没有这个自动化任务' });
  }
  if (p === '/api/chats' && method === 'GET') return reply(200, { chats: topics.chats.takingWork() });
  // Full detail of a background ask for the console: what the list shows of it, its session, and, once that is gone, the latest of its
  // conversation.
  if (p === '/api/asks/detail' && method === 'GET') {
    const { status, body: answer } = await askDetail(url.searchParams.get('id'));
    return reply(status, answer);
  }
  // The events of sessions for the console, a page at a time: what a topic or an ask was given and replied.
  if (p === '/api/sessions/events' && method === 'GET') {
    const { status, body: answer } = await sessionEvents(url.searchParams);
    return reply(status, answer);
  }
  if (p === '/api/knowledge/bases' && method === 'GET') return reply(200, apiKnowledge.listBases());
  if (p === '/api/knowledge/entries' && method === 'GET') return reply(200, apiKnowledge.listEntries(url.searchParams));
  if (p === '/api/knowledge/entries/read' && method === 'GET')
    return reply(200, apiKnowledge.readEntry(url.searchParams.get('id')));
  if (p === '/api/knowledge/revisions' && method === 'GET')
    return reply(200, apiKnowledge.listRevisions(url.searchParams));
  if (p === '/api/knowledge/stops' && method === 'GET') return reply(200, beforeCommand.listStops(url.searchParams));
  if (method !== 'POST') return reply(404, { error: '接口不存在' });
  const b = await read(p.startsWith('/api/skills/') ? requestLimit : undefined);
  let result: unknown = { ok: true };
  if (p === '/api/machines/save') {
    const { machine: m, changed } = saveMachine(store.machines, b);
    // A client learns its machine's name from its hello, which it says again once dropped; its first list of agents follows. A machine
    // whose client is not connected, as a new one, is paused like every such machine (see offline), so that what waits on it is told.
    if (changed) clients.drop(m.id, '机器的名称已修改', closeCodes.changed);
    else if (!m.enabled || !clients.online(m.id)) offline(m.id);
    else await refresh(m);
    result = { id: m.id };
  } else if (p === '/api/machines/connect') {
    const m = machine(b.id);
    setEnabled(store.machines, m, true);
    void network.flush(m);
    void skills.align(m);
    if (clients.online(m.id)) await refresh(m);
    else offline(m.id);
    result = runtimeStatus(m);
  } else if (p === '/api/machines/disconnect') {
    const m = machine(b.id);
    setEnabled(store.machines, m, false);
    offline(m.id);
    runtimeUpdates.checkMachine();
  } else if (p === '/api/machines/remove') {
    checkMachine(store.capabilities.data, b.id);
    removeMachine(store.machines, machine(b.id), () => {
      live.delete(b.id);
      clients.remove(b.id);
    });
    runtimeUpdates.checkMachine();
  }
  // The config of the machine's client with a new token, shown once: for the control plane at BRIDGE_URL, else where the browser reached it.
  else if (p === '/api/machines/token') {
    result = { config: configText(bridgeUrl || 'http://' + host, clients.issue(machine(b.id))) };
  }
  // The owner turns something on or off, in the console or with a program that has the access key.
  else if (p === '/api/settings/set') {
    const { setting } = settings.set(b.key, b.value, withKey ? '访问密钥' : '管理台');
    result = { setting };
  }
  // An update to the latest release or to that of commit to, which only the owner asks for: the access key or the console, never the
  // token of a machine or an agent (see updates.ts). It answers once the control plane staged the release; the rest goes on after.
  else if (p === '/api/update') {
    if (b.to != null && typeof b.to !== 'string') throw Error('to 应为提交哈希');
    if (runtimeUpdates.active()) throw Error('正在更新运行时');
    result = await updates.start(b.to ?? undefined);
  } else if (p === '/api/runtime-update') {
    if (updates.busy || updates.status()?.state === 'switching') throw Error('正在更新 norn');
    result = runtimeUpdates.start(b.runtime, b.to);
  } else if (p === '/api/apps/registration/start') {
    result = registrations.start(b);
  } else if (p === '/api/apps/registration/cancel') {
    result = registrations.cancel(b.id);
  } else if (p === '/api/apps/permissions') {
    result = await platforms.permissions.check(platforms.app(b.id));
  } else if (p === '/api/apps/permissions/add') {
    result = platforms.permissions.start(platforms.app(b.id), b.key);
  } else if (p === '/api/apps/permissions/cancel') {
    result = platforms.permissions.cancel(b.id);
  } else if (p === '/api/apps/owner-login/start') {
    result = platforms.ownerLogins.start(platforms.app(b.id));
  } else if (p === '/api/apps/owner-login/cancel') {
    result = platforms.ownerLogins.cancel(b.id);
  } else if (p === '/api/apps/owner-login/remove') {
    result = await platforms.ownerLogins.remove(platforms.app(b.id).id);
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
      // An event schedule gives its secret once, as it is made, and the console has no place to show it: the owner makes one through
      // POST /api/schedules/add, or confirms the card of one that the agent of the owner's direct chat submitted.
      if (b.trigger === 'event')
        throw Error(
          '管理台不能新建收到外部事件时触发的自动化任务：请用 POST /api/schedules/add，或者在私聊里让 Agent 提交',
        );
      const target = binding(b.bindingId);
      if (!target.enabled) throw Error('会话绑定已停用');
      if (b.mode != null && b.mode !== 'run') throw Error('控制台只支持新建独立运行模式（run）的自动化任务');
      const added = schedules.add({
        bindingId: target.id,
        mode: 'run',
        name: b.name,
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
    return reply(status, answer);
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
  } else return reply(404, { error: '接口不存在' });
  return reply(200, result);
}

// Both update timers can write to the same directory as the log. Report a persistent
// failure once and keep retrying even when that directory is full.
function updateTimer(ms: number, work: () => void | Promise<void>) {
  let previous: string | undefined;
  return setInterval(async () => {
    try {
      await work();
      previous = undefined;
    } catch (e) {
      const message = publicText(e?.message ?? e);
      if (message === previous) return;
      previous = message;
      try {
        store.log('更新', message, 'error');
      } catch (logError) {
        console.error('更新失败：' + message + '。写入日志失败：' + publicText(logError?.message ?? logError));
      }
    }
  }, ms);
}

// An update that restarted the control plane is ended by the control plane that starts after it, which writes how it ended into
// update.json (see Updates.status). A switch to this release ends only once the launcher passed its trial, half a minute after the
// control plane listens, so the update is looked at every 5 s until it no longer switches, also when nobody asks for the state.
plugins.start();
const settling = updateTimer(5000, () => {
  if (updates.status()?.state !== 'switching') clearInterval(settling);
});
const updatingRuntime = updateTimer(2000, () => {
  if (runtimeUpdates.plan && !updates.busy && updates.status()?.state !== 'switching') return runtimeUpdates.tick();
});
// Every 10 seconds: the sessions give inputs that wait to agents that were not reached, close what closed sessions hold and drop the old ones
// (see Sessions.tick), the runs through the interface that took too long
// or whose workspace is left are looked at (see ApiRuns.tick), and so are the background asks that saw nothing for long or whose workspace
// is left (see Asks.tick), and the topics that wait for a machine and the residents whose renew is due (see Topics.tick).
const runTicking = setInterval(() => {
  void sessions.tick();

  void apiRuns.tick();
  void asks.tick();
  void topics.tick();
  void goalMonitor.tick();
}, 10000);
const sweeping = setInterval(() => {
    plugins.journal.pruneMessages(Date.now());
    return topics.lifecycle.sweep();
  }, 24 * 3600000),
  firstSweep = setTimeout(() => topics.lifecycle.sweep(), 5 * 60000);
for (const a of store.data.apps)
  if (a.enabled)
    // A failure is logged here; the app goes on trying by itself (see Platforms.failed).
    platforms.start(a).catch((e) => store.log('平台连接', a.name + '：' + e.message, 'error'));
// The sessions go on from their records, and then the topics, the runs through the interface, those of the schedules and the background
// asks read their sessions on from where they read last.
for (const m of store.data.machines) offline(m.id);
platforms.ownerLogins.schedule();
network.start();
sessions.start();
void topics.start();
apiRuns.start();
schedules.start();
scheduleEvents.start();
asks.start();
agentSchedules.start();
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
  clearInterval(updatingRuntime);
  clearInterval(runTicking);
  clearTimeout(firstSweep);
  scheduleEvents.stop();
  schedules.stop();
  agentSchedules.stop();
  registrations.stop();
  platforms.permissions.stop();
  const loginsSaved = platforms.ownerLogins.stop();
  apiRuns.stop();
  asks.stop();
  topics.stop();
  // The topics, the runs and the asks stop reading their sessions before the sessions stop.
  void sessions.stop();
  for (const a of store.data.apps) platforms.stop(a.id);
  clients.close();
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  // Requests that are still open do not hold the exit for long. A renewal of a login that is on its way does, within the limit of
  // OwnerLogins.stop, because its answer cannot be had again.
  void Promise.all([Promise.race([closed, delay(2000)]), loginsSaved, plugins.stop()]).then(() => process.exit(0));
}
process.on('SIGTERM', stop);
