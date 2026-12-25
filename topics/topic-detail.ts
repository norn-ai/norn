import { publicText } from '../store/core.ts';
import type { Store } from './storage.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import { isAgentKind } from '../capabilities/agent-configs.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { FeishuMessage } from '../feishu/thread-messages.ts';
import type { Kind, Machine } from '../capabilities/contracts.ts';
import type { Topic } from './contracts.ts';
import type { TranscriptEntry } from '../capabilities/machine-files.ts';
import type { Tasks } from '../tasks/task-core.ts';
import type { Topics } from './topics.ts';
import type { Sessions } from '../sessions/sessions.ts';
import { topicLabels } from './topics.ts';
import { agentNameOf } from './agent-name.ts';
import { consoleState } from './console-topics.ts';
import type { ConsoleTopicState } from './console-topics.ts';

// Builds the read-only detail payload for GET /api/topics/detail?id=<topicId>: task goal/state from tasks.db,
// where the session runs, a Feishu/Lark link to the thread (falling back to the chat), the sessions of the topic that
// the session layer keeps, whose events the console reads (see Sessions.events), and, only once the session layer
// deleted them all, the recent transcript read from the topic's machine client. Failures in external lookups degrade
// their own section only.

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
  chatId: string;
  // The ID that Feishu gives the app of the topic (cli_…), as WorkChat has it, and not the one that Bridge gives it, which ConsoleTopic has: a
  // group may be bound to several apps, and a client that @s the bot in the thread must know which one the topic belongs to. Absent once the
  // app is gone.
  appId?: string;
  // True on the topic of a resident agent, which is the whole direct chat, and absent on every other.
  resident?: true;
  // Where the root message of the topic stands in its chat, and when it was sent, in ms, as Feishu says it: a client that knows the chat but
  // not the ids that Feishu gives an app finds the thread by them. Absent when the message cannot be read or does not say, and on the topic
  // of a resident agent, which has no root message.
  rootPosition?: number;
  rootAt?: number;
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
  // The ids of the sessions of the topic that the session layer still keeps, the oldest first, those that ended among them.
  sessions: string[];
  // The latest of the conversation on the machine, there only when sessions is empty: the console shows the events of the sessions
  // while the session layer keeps them, and the transcript only once it deleted them 7 days after they ended.
  transcript?: TopicTranscript;
};

const TRANSCRIPT_LIMIT = 100;
const TRANSCRIPT_TIMEOUT_MS = 15000;

export type TopicDetailDeps = {
  tasks: Pick<Tasks, 'get'>;
  getMessage: (app: App, messageId: string) => Promise<FeishuMessage | undefined>;
  readTranscript: MachineFiles['readTranscript'];
  topics: Pick<Topics, 'conversationOf'>;
  sessions: Pick<Sessions, 'list'>;
};

export type TopicDetailAnswer =
  { status: 200; body: ConsoleTopicDetail } | { status: 400 | 404; body: { error: string } };

const notFound: TopicDetailAnswer = { status: 404, body: { error: '会话不存在' } };

function applinkHost(domain: App['domain']): string | undefined {
  if (domain === 'feishu') return 'https://applink.feishu.cn';
  if (domain === 'lark') return 'https://applink.larksuite.com';
  return undefined;
}

// The number that Feishu gives as the digits text, or nothing for anything else.
const wholeNumber = (text: unknown) =>
  typeof text === 'string' && /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;

// The kind of the agent of topic and the conversation whose transcript the detail shows: the kind that it adopted, or that of its agent
// configuration, and conversation, the conversation of its agent (see Topics.conversationOf).
export function sessionOf(
  topic: Topic,
  conversation: string | undefined,
  configKind?: Kind,
): { kind?: Kind; sessionId?: string } {
  const adoptedKind = isAgentKind(topic.adopted?.kind) ? (topic.adopted!.kind as Kind) : undefined;
  return { kind: adoptedKind ?? configKind, sessionId: conversation };
}

// The link to thread threadId of topic, or to its chat when the thread is not known.
function feishuLink(
  app: App | undefined,
  topic: Topic,
  threadId: string | undefined,
): { url: string; kind: 'thread' | 'chat' } | undefined {
  if (!app || !topic.chatId) return undefined;
  const host = applinkHost(app.domain);
  if (!host) return undefined;
  const chat = encodeURIComponent(topic.chatId);
  if (!threadId) return { url: `${host}/client/chat/open?openChatId=${chat}`, kind: 'chat' };
  // Format observed from thread links generated by the Feishu desktop client (not listed in the official AppLink docs);
  // verify in a real Feishu client after deployment. Both underscore and compact parameter names are passed, and
  // thread_position=-1 points to the root message so threads without replies still open.
  const thread = encodeURIComponent(threadId);
  return {
    url: `${host}/client/thread/open?open_chat_id=${chat}&open_thread_id=${thread}&openchatid=${chat}&openthreadid=${thread}&thread_position=-1`,
    kind: 'thread',
  };
}

export class TopicDetail {
  store: Store;
  deps: TopicDetailDeps;

  constructor(store: Store, deps: TopicDetailDeps) {
    this.store = store;
    this.deps = deps;
  }

  // The detail of the topic with id topicId. A topic whose binding was removed is not found, like one that is not there, although its record
  // stays until its cleanup is done (see Lifecycle.unbind): its app may be another bot by then.
  async get(topicId: string | null): Promise<TopicDetailAnswer> {
    if (!topicId) return { status: 400, body: { error: '缺少会话 ID' } };
    const topic = this.store.data.topics.find((candidate) => candidate.id === topicId);
    if (!topic || topic.going) return notFound;

    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    const project = this.store.data.projects.find((candidate) => candidate.id === topic.projectId);
    const agentConfig = this.store.data.agentConfigs.find((candidate) => candidate.id === topic.agentConfigId);
    const machine = this.store.data.machines.find((candidate) => candidate.id === topic.machineId);
    const app = this.store.data.apps.find((candidate) => candidate.id === topic.appId);

    let task: TopicTaskInfo | undefined;
    const taskId = this.store.links.idFor(topic.id);
    if (taskId) {
      try {
        const taskRow = this.deps.tasks.get(taskId);
        task = { goal: taskRow.goal, state: taskRow.state };
      } catch {}
    }
    const { kind, sessionId } = sessionOf(topic, await this.deps.topics.conversationOf(topic), agentConfig?.kind);

    // The session layer knows the sessions of the topic by their labels alone; it deletes each 7 days after it ended.
    const sessions = (await this.deps.sessions.list({ labels: topicLabels(topic.id) })).map((s) => s.session);
    // While it keeps any of them the console reads their events, so the transcript on the machine, which can take up to 15 seconds to
    // read, would go unused: it is read only once the sessions are gone.
    const [root, transcript] = await Promise.all([
      this.#rootMessage(app, topic),
      sessions.length === 0 ? this.readTranscript(machine, kind, sessionId, topic.cwd) : undefined,
    ]);
    // The binding may have been removed while the detail was read.
    if (topic.going) return notFound;
    const feishu = feishuLink(app, topic, root?.thread_id);
    const rootPosition = wholeNumber(root?.message_position);
    const rootAt = wholeNumber(root?.create_time);

    return {
      status: 200,
      body: {
        id: topic.id,
        title: topic.title,
        state: consoleState(topic.state),
        error: topic.error,
        createdAt: topic.createdAt,
        ...(topic.endedAt !== undefined && { endedAt: topic.endedAt }),
        chatId: topic.chatId,
        ...(app && { appId: app.appId }),
        ...(this.store.residents.has(topic.id) && { resident: true as const }),
        ...(rootPosition !== undefined && { rootPosition }),
        ...(rootAt !== undefined && { rootAt }),
        chatName: binding?.name ?? '',
        ...(binding && { chatType: binding.chatType }),
        ...(project && { projectName: project.name }),
        ...(agentConfig && { agentConfigName: agentConfig.name }),
        ...(machine && { machineName: machine.name }),
        agentName: agentNameOf(topic),
        agent: '',
        ...(kind && { kind }),
        ...(topic.branch && { branch: topic.branch }),
        adopted: Boolean(topic.adopted),
        ...(task && { task }),
        ...(feishu && { feishuUrl: feishu.url, feishuUrlKind: feishu.kind }),
        sessions,
        ...(transcript && { transcript }),
      },
    };
  }

  // The root message of topic as Feishu gives it, or nothing when it cannot be read. The topic of a resident agent is the whole chat: its
  // root is an id that Bridge made up (see ResidentSessions), which Feishu knows nothing of.
  async #rootMessage(app: App | undefined, topic: Topic): Promise<FeishuMessage | undefined> {
    if (!app || !topic.rootId || this.store.residents.has(topic.id)) return undefined;
    return this.deps.getMessage(app, topic.rootId).catch(() => undefined);
  }

  async readTranscript(
    machine: Machine | undefined,
    kind: Kind | undefined,
    sessionId: string | undefined,
    cwd: string | undefined,
  ): Promise<TopicTranscript> {
    if (!sessionId || !kind) return { status: 'no_session' };
    if (!machine) return { status: 'error', message: '机器不存在' };
    try {
      const result = await this.deps.readTranscript(
        machine,
        { kind, sessionId, ...(cwd && { cwd }), limit: TRANSCRIPT_LIMIT },
        { timeoutMs: TRANSCRIPT_TIMEOUT_MS },
      );
      if (!result.found) return { status: 'not_found' };
      return { status: 'ok', entries: result.entries, incomplete: result.incomplete };
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'client_offline') {
        return { status: 'offline', machineName: machine.name };
      }
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'error', message: publicText(message).slice(0, 400) };
    }
  }
}
