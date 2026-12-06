import { oneOf, publicText } from './core.ts';
import type { Store } from './core.ts';
import type { ConsoleTopicDetail, TopicTaskInfo, TopicTranscript } from './console-state.ts';
import type { ClientApi, TranscriptResult } from './link.ts';
import type { App, Kind, Machine, Topic } from './state.ts';
import type { Tasks } from './task-core.ts';

// Builds the read-only detail payload for GET /api/topics/detail?id=<topicId>: task goal/state from tasks.db,
// where the session runs, a Feishu/Lark link to the thread (falling back to the chat), and the recent transcript
// read from the topic's machine client. Failures in external lookups degrade their own section only.

const KINDS: readonly Kind[] = ['claude', 'codex', 'agy'];
const TRANSCRIPT_LIMIT = 100;
const TRANSCRIPT_TIMEOUT_MS = 15000;

export type TopicDetailDeps = {
  tasks: Pick<Tasks, 'get'>;
  getMessage: (app: App, messageId: string) => Promise<{ thread_id?: string } | undefined>;
  readTranscript: (
    m: Machine,
    params: ClientApi['readTranscript']['params'],
    options?: { timeoutMs?: number },
  ) => Promise<TranscriptResult>;
};

export type TopicDetailAnswer =
  { status: 200; body: ConsoleTopicDetail } | { status: 400 | 404; body: { error: string } };

function applinkHost(domain: App['domain']): string | undefined {
  if (domain === 'feishu') return 'https://applink.feishu.cn';
  if (domain === 'lark') return 'https://applink.larksuite.com';
  return undefined;
}

function sessionOf(topic: Topic, configKind?: Kind): { kind?: Kind; sessionId?: string } {
  if (topic.adopted) {
    const kind = oneOf(KINDS, topic.adopted.kind) ? topic.adopted.kind : undefined;
    return { kind, sessionId: topic.adopted.session };
  }
  const kind = oneOf(KINDS, topic.session?.agent) ? topic.session.agent : configKind;
  return { kind, sessionId: topic.session?.id };
}

export class TopicDetail {
  store: Store;
  deps: TopicDetailDeps;

  constructor(store: Store, deps: TopicDetailDeps) {
    this.store = store;
    this.deps = deps;
  }

  async get(topicId: string | null): Promise<TopicDetailAnswer> {
    if (!topicId) return { status: 400, body: { error: '缺少会话 ID' } };
    const topic = this.store.data.topics.find((candidate) => candidate.id === topicId);
    if (!topic) return { status: 404, body: { error: '会话不存在' } };

    const binding = this.store.data.bindings.find((candidate) => candidate.id === topic.bindingId);
    const project = this.store.data.projects.find((candidate) => candidate.id === topic.projectId);
    const agentConfig = this.store.data.agentConfigs.find((candidate) => candidate.id === topic.agentConfigId);
    const machine = this.store.data.machines.find((candidate) => candidate.id === topic.machineId);
    const app = this.store.data.apps.find((candidate) => candidate.id === topic.appId);

    let task: TopicTaskInfo | undefined;
    if (topic.taskId) {
      try {
        const taskRow = this.deps.tasks.get(topic.taskId);
        task = { goal: taskRow.goal, state: taskRow.state };
      } catch {}
    }
    const { kind, sessionId } = sessionOf(topic, agentConfig?.kind);

    const [feishu, transcript] = await Promise.all([
      this.feishuLink(app, topic),
      this.readTranscript(machine, kind, sessionId, topic.cwd),
    ]);

    return {
      status: 200,
      body: {
        id: topic.id,
        title: topic.title,
        state: topic.state,
        error: topic.error,
        createdAt: topic.createdAt,
        ...(topic.endedAt !== undefined && { endedAt: topic.endedAt }),
        chatName: binding?.name ?? '',
        ...(binding && { chatType: binding.chatType }),
        ...(project && { projectName: project.name }),
        ...(agentConfig && { agentConfigName: agentConfig.name }),
        ...(machine && { machineName: machine.name }),
        agentName: topic.agentName,
        agent: topic.agent,
        ...(kind && { kind }),
        ...(topic.branch && { branch: topic.branch }),
        adopted: Boolean(topic.adopted),
        ...(task && { task }),
        ...(feishu && { feishuUrl: feishu.url, feishuUrlKind: feishu.kind }),
        transcript,
      },
    };
  }

  async feishuLink(app: App | undefined, topic: Topic): Promise<{ url: string; kind: 'thread' | 'chat' } | undefined> {
    if (!app || !topic.chatId) return undefined;
    const host = applinkHost(app.domain);
    if (!host) return undefined;
    if (topic.rootId) {
      const threadId = await this.deps
        .getMessage(app, topic.rootId)
        .then((message) => message?.thread_id)
        .catch(() => undefined);
      if (threadId) {
        return {
          url: `${host}/client/thread/open?open_chat_id=${encodeURIComponent(topic.chatId)}&open_thread_id=${encodeURIComponent(threadId)}`,
          kind: 'thread',
        };
      }
    }
    return {
      url: `${host}/client/chat/open?openChatId=${encodeURIComponent(topic.chatId)}`,
      kind: 'chat',
    };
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
