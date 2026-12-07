import { isRecord, oneOf } from './core.ts';
import type { Store } from './core.ts';
import type {
  KnowledgeActor,
  KnowledgeBaseSummary,
  KnowledgeEntry,
  KnowledgeEntrySummary,
  KnowledgeRevision,
  KnowledgeSource,
  KnowledgeStore,
} from './knowledge.ts';
import type { Binding, Machine, Project, Schedule, Topic } from './state.ts';

// What an agent of a Feishu topic or an active automation task run asks of Bridge with bridge-knowledge (see knowledge-command.ts).
// The caller is resolved by the machine whose client forwarded the request and the agent's runtime reference. Access is restricted to the
// knowledge bases mounted on the caller's project plus those marked shared (所有项目都用). Every write automatically records the caller's
// chat, triggering message, and speaker as a source; the agent may also pass extra message IDs.

export type KnowledgeAgentFields = { agent?: string };

export type KnowledgeOps = {
  bases: { request: KnowledgeAgentFields; answer: { bases: KnowledgeBaseSummary[] } };
  search: {
    request: KnowledgeAgentFields & {
      query: string;
      base?: string;
      kind?: string;
      includeSuperseded?: boolean;
      limit?: number;
    };
    answer: { entries: KnowledgeEntrySummary[] };
  };
  read: { request: KnowledgeAgentFields & { id: string }; answer: { entry: KnowledgeEntry } };
  add: {
    request: KnowledgeAgentFields & {
      base: string;
      title: string;
      summary: string;
      body: string;
      kind: string;
      confidence?: string;
      messageIds?: string[];
      note?: string;
    };
    answer: { entry: KnowledgeEntry };
  };
  update: {
    request: KnowledgeAgentFields & {
      id: string;
      title?: string;
      summary?: string;
      body?: string;
      kind?: string;
      confidence?: string;
      messageIds?: string[];
      note?: string;
    };
    answer: { entry: KnowledgeEntry };
  };
  supersede: {
    request: KnowledgeAgentFields & { id: string; supersededBy?: string; reason: string };
    answer: { entry: KnowledgeEntry };
  };
  history: {
    request: KnowledgeAgentFields & { id: string; limit?: number };
    answer: { entry: { id: string; base: string; title: string }; revisions: KnowledgeRevision[] };
  };
};

const ops = ['bases', 'search', 'read', 'add', 'update', 'supersede', 'history'] as const;

type CallerContext = {
  project: Project | undefined;
  actor: KnowledgeActor;
  autoSources: KnowledgeSource[];
  chatId?: string;
  chatName?: string;
};

type Deps = {
  callerAgent: (m: Machine, request: { agent?: unknown }, command: string) => string;
  resolveTopic: (m: Machine, agent: string) => Promise<Topic | undefined>;
  resolveSchedule: (m: Machine, agent: string) => Schedule | undefined;
  now?: () => number;
};

function extraMessageSources(
  raw: unknown,
  chatId: string | undefined,
  chatName: string | undefined,
  at: number,
): KnowledgeSource[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw Error('messageIds 必须是字符串列表');
  const out: KnowledgeSource[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw Error('消息 ID 无效');
    out.push({
      ...(chatId && { chatId }),
      ...(chatName && { chatName }),
      messageId: item.trim(),
      at,
    });
  }
  return out;
}

export class AgentKnowledge {
  declare store: Store;
  declare knowledge: KnowledgeStore;
  declare deps: Deps;
  declare now: () => number;

  constructor(store: Store, knowledge: KnowledgeStore, deps: Deps) {
    this.store = store;
    this.knowledge = knowledge;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  #binding(id: string): Binding | undefined {
    return this.store.data.bindings.find((b) => b.id === id);
  }

  #project(id: string | undefined): Project | undefined {
    return id ? this.store.data.projects.find((p) => p.id === id) : undefined;
  }

  async #resolveCaller(m: Machine, request: Record<string, unknown>): Promise<CallerContext> {
    const agent = this.deps.callerAgent(m, request, 'bridge-knowledge');
    const at = this.now();

    const topic = await this.deps.resolveTopic(m, agent);
    if (topic) {
      const binding = this.#binding(topic.bindingId);
      const chatId = topic.chatId || binding?.chatId;
      const chatName = binding?.name;
      const messageId = topic.messageIds.at(-1) ?? topic.task?.messageId ?? topic.rootId;
      const speaker = topic.opener ? (topic.opener.owner ? '所有者' : topic.opener.name || topic.opener.id) : '所有者';
      const speakerId = topic.opener?.id;
      const source: KnowledgeSource = {
        ...(chatId && { chatId }),
        ...(chatName && { chatName }),
        ...(messageId && { messageId }),
        speaker,
        ...(speakerId && { speakerId }),
        at,
      };
      return {
        project: this.#project(topic.projectId),
        actor: {
          kind: 'topic',
          topicId: topic.id,
          title: topic.title,
          ...(chatName && { chatName }),
        },
        autoSources: [source],
        chatId,
        chatName,
      };
    }

    const schedule = this.deps.resolveSchedule(m, agent);
    if (schedule?.active) {
      const binding = this.#binding(schedule.bindingId);
      const chatId = binding?.chatId;
      const chatName = binding?.name;
      const projectId = schedule.active.projectId ?? binding?.defaultProjectId;
      const triggers = schedule.active.triggerMessages ?? [];
      const autoSources: KnowledgeSource[] = triggers.length
        ? triggers.map((msg) => ({
            ...(chatId && { chatId }),
            ...(chatName && { chatName }),
            messageId: msg.messageId,
            ...(msg.senderName ? { speaker: msg.senderName } : msg.senderId ? { speaker: msg.senderId } : {}),
            ...(msg.senderId && { speakerId: msg.senderId }),
            at,
          }))
        : [
            {
              ...(chatId && { chatId }),
              ...(chatName && { chatName }),
              at,
            },
          ];
      return {
        project: this.#project(projectId),
        actor: {
          kind: 'schedule',
          scheduleId: schedule.id,
          run: schedule.active.n,
          ...(chatName && { chatName }),
        },
        autoSources,
        chatId,
        chatName,
      };
    }

    throw Object.assign(
      Error(
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：bridge-knowledge 只能由飞书话题或自动化任务运行里的 Agent 运行',
      ),
      { code: 'no_topic' },
    );
  }

  #assertAccessible(baseName: string, accessibleNames: string[]) {
    if (!this.knowledge.hasBase(baseName)) throw Error('知识库不存在：' + baseName);
    if (!accessibleNames.includes(baseName)) throw Error(`当前项目不能访问知识库「${baseName}」`);
  }

  call<K extends keyof KnowledgeOps>(m: Machine, op: K, request: unknown): Promise<KnowledgeOps[K]['answer']>;
  call(m: Machine, op: string, request: unknown): Promise<KnowledgeOps[keyof KnowledgeOps]['answer']>;
  async call(m: Machine, op: string, request: unknown): Promise<KnowledgeOps[keyof KnowledgeOps]['answer']> {
    if (!oneOf(ops, op)) throw Error('未知的操作：' + op);
    if (!isRecord(request)) throw Error('请求内容无效');
    const caller = await this.#resolveCaller(m, request);
    const accessible = this.knowledge.basesForProject(caller.project);
    const accessibleNames = accessible.map((b) => b.name);

    switch (op) {
      case 'bases':
        return { bases: accessible };

      case 'search': {
        let baseFilter: string | undefined;
        if (request.base != null && request.base !== '') {
          if (typeof request.base !== 'string') throw Error('知识库名称无效');
          baseFilter = request.base.trim();
          this.#assertAccessible(baseFilter, accessibleNames);
        }
        return {
          entries: this.knowledge.searchEntries({
            query: request.query,
            bases: baseFilter ? [baseFilter] : accessibleNames,
            kind: request.kind,
            includeSuperseded: Boolean(request.includeSuperseded),
            limit: request.limit,
          }),
        };
      }

      case 'read': {
        const entry = this.knowledge.getEntry(request.id);
        this.#assertAccessible(entry.base, accessibleNames);
        return { entry };
      }

      case 'add': {
        if (typeof request.base !== 'string' || !request.base.trim()) throw Error('缺少知识库名称');
        const base = request.base.trim();
        this.#assertAccessible(base, accessibleNames);
        const sources = [
          ...caller.autoSources,
          ...extraMessageSources(request.messageIds, caller.chatId, caller.chatName, this.now()),
        ];
        const entry = this.knowledge.addEntry(
          {
            base,
            title: request.title,
            summary: request.summary,
            body: request.body,
            kind: request.kind,
            confidence: request.confidence,
            sources,
            note: request.note,
          },
          caller.actor,
        );
        return { entry };
      }

      case 'update': {
        const existing = this.knowledge.getEntry(request.id);
        this.#assertAccessible(existing.base, accessibleNames);
        const appendSources = [
          ...caller.autoSources,
          ...extraMessageSources(request.messageIds, caller.chatId, caller.chatName, this.now()),
        ];
        const entry = this.knowledge.updateEntry(
          existing.id,
          {
            title: request.title,
            summary: request.summary,
            body: request.body,
            kind: request.kind,
            confidence: request.confidence,
            appendSources,
            note: request.note,
          },
          caller.actor,
        );
        return { entry };
      }

      case 'supersede': {
        const existing = this.knowledge.getEntry(request.id);
        this.#assertAccessible(existing.base, accessibleNames);
        if (request.supersededBy != null && request.supersededBy !== '') {
          const replacement = this.knowledge.getEntry(request.supersededBy);
          this.#assertAccessible(replacement.base, accessibleNames);
        }
        const entry = this.knowledge.supersedeEntry(
          existing.id,
          { supersededBy: request.supersededBy, reason: request.reason },
          caller.actor,
        );
        return { entry };
      }

      case 'history': {
        const existing = this.knowledge.getEntry(request.id);
        this.#assertAccessible(existing.base, accessibleNames);
        const revisions = this.knowledge.listRevisions({ entryId: existing.id, limit: request.limit });
        return { entry: { id: existing.id, base: existing.base, title: existing.title }, revisions };
      }
    }
  }
}
