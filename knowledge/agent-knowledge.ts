import { isRecord, oneOf } from '../store/core.ts';
import { callerRef } from '../sessions/owners.ts';
import type { Store } from '../store/core.ts';
import type {
  KnowledgeActor,
  KnowledgeBaseSummary,
  KnowledgeEntry,
  KnowledgeEntrySummary,
  KnowledgeRevision,
  KnowledgeSource,
  KnowledgeStore,
} from './knowledge.ts';
import type { Ask, Binding, Machine, Project, Schedule, Topic } from '../store/state.ts';
import type { Owner, OwnerLookup } from '../sessions/owners.ts';

// What an agent of a Feishu topic or an active automation task run asks of Bridge with norn knowledge (see knowledge-command.ts).
// The caller is resolved by the machine whose client forwarded the request and the agent's runtime reference. Access is restricted to the
// knowledge bases mounted on the caller's project plus those marked shared (所有项目都用). Every write automatically records only what is
// certain about the caller (for a topic: chat, topic, and opener; for a schedule run: chat, schedule, and run number). Specific messages
// are provided explicitly by the agent via messageIds, using real message timestamps when known and never write time.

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
  list: {
    request: KnowledgeAgentFields & {
      base?: string;
      kind?: string;
      includeSuperseded?: boolean;
      limit?: number;
      offset?: number;
    };
    answer: { entries: KnowledgeEntrySummary[]; total: number };
  };
  read: { request: KnowledgeAgentFields & { id: string }; answer: { entry: KnowledgeEntry } };
  add: {
    request: KnowledgeAgentFields & {
      base: string;
      title: string;
      summary: string;
      body: string;
      kind: string;
      confidence: string;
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

const ops = ['bases', 'search', 'list', 'read', 'add', 'update', 'supersede', 'history'] as const;

type CallerContext = {
  project: Project | undefined;
  actor: KnowledgeActor;
  autoSources: KnowledgeSource[];
  chatId?: string;
  chatName?: string;
  resolveMessageTime: (messageId: string) => number | undefined;
};

// How the caller is found: ownerOf tells who holds the calling agent (see sessions/owners.ts); liveTopic is the topic of such an owner while
// its agent is still there (see Topics.liveTopic), and activeRun the schedule whose active run it is (see Schedules.activeRun).
type Deps = {
  ownerOf: OwnerLookup;
  liveTopic: (owner: Owner | undefined) => Promise<Topic | undefined>;
  activeRun: (owner: Owner | undefined) => Schedule | undefined;
  // The background ask that owner names, if it is one (see asks/asks.ts).
  askOf: (owner: Owner | undefined) => Ask | undefined;
  messageTime?: (topic: Topic, messageId: string) => number | undefined;
};

function extraMessageSources(
  raw: unknown,
  chatId: string | undefined,
  chatName: string | undefined,
  resolveMessageTime: (messageId: string) => number | undefined,
): KnowledgeSource[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw Error('messageIds 必须是字符串列表');
  const out: KnowledgeSource[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) throw Error('消息 ID 无效');
    const messageId = item.trim();
    const at = resolveMessageTime(messageId);
    out.push({
      ...(chatId && { chatId }),
      ...(chatName && { chatName }),
      messageId,
      ...(typeof at === 'number' && Number.isFinite(at) && { at }),
    });
  }
  return out;
}

function redactRevisionForBases(rev: KnowledgeRevision, accessible: Set<string>): KnowledgeRevision {
  const before = rev.before && accessible.has(rev.before.base) ? rev.before : null;
  const after = rev.after && accessible.has(rev.after.base) ? rev.after : null;
  const base = accessible.has(rev.base) ? rev.base : '';
  return { ...rev, base, before, after };
}

export class AgentKnowledge {
  declare store: Store;
  declare knowledge: KnowledgeStore;
  declare deps: Deps;

  constructor(store: Store, knowledge: KnowledgeStore, deps: Deps) {
    this.store = store;
    this.knowledge = knowledge;
    this.deps = deps;
  }

  #binding(id: string): Binding | undefined {
    return this.store.data.bindings.find((b) => b.id === id);
  }

  #project(id: string | undefined): Project | undefined {
    return id ? this.store.data.projects.find((p) => p.id === id) : undefined;
  }

  async #resolveCaller(m: Machine, request: Record<string, unknown>): Promise<CallerContext> {
    const owner = this.deps.ownerOf(m.id, callerRef(m, request, 'norn knowledge'));

    const topic = await this.deps.liveTopic(owner);
    if (topic) {
      const binding = this.#binding(topic.bindingId);
      const chatId = topic.chatId || binding?.chatId;
      const chatName = binding?.name;
      const opener = topic.opener ? (topic.opener.owner ? '所有者' : topic.opener.name || topic.opener.id) : '所有者';
      const openerId = topic.opener?.id;
      const source: KnowledgeSource = {
        ...(chatId && { chatId }),
        ...(chatName && { chatName }),
        topicId: topic.id,
        topicTitle: topic.title,
        opener,
        ...(openerId && { openerId }),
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
        resolveMessageTime: (messageId) => this.deps.messageTime?.(topic, messageId),
      };
    }

    const schedule = this.deps.activeRun(owner);
    if (schedule?.active) {
      const binding = this.#binding(schedule.bindingId);
      const chatId = binding?.chatId;
      const chatName = binding?.name;
      const projectId = schedule.active.projectId ?? binding?.defaultProjectId;
      const triggerMap = new Map<string, number>();
      for (const msg of schedule.active.triggerMessages ?? []) {
        if (typeof msg.createTime === 'number' && Number.isFinite(msg.createTime)) {
          triggerMap.set(msg.messageId, msg.createTime);
        }
      }
      const source: KnowledgeSource = {
        ...(chatId && { chatId }),
        ...(chatName && { chatName }),
        scheduleId: schedule.id,
        scheduleRun: schedule.active.n,
      };
      return {
        project: this.#project(projectId),
        actor: {
          kind: 'schedule',
          scheduleId: schedule.id,
          run: schedule.active.n,
          ...(chatName && { chatName }),
        },
        autoSources: [source],
        chatId,
        chatName,
        resolveMessageTime: (messageId) => triggerMap.get(messageId),
      };
    }

    // The agent of a background ask works in the project of the ask, and has no chat whose messages it could name as sources.
    const ask = this.deps.askOf(owner);
    if (ask) {
      return {
        project: this.#project(ask.projectId),
        actor: { kind: 'ask', session: ask.id, title: ask.title },
        autoSources: [],
        resolveMessageTime: () => undefined,
      };
    }

    throw Object.assign(
      Error(
        '这个 Agent 不属于任何进行中的飞书话题或自动化任务运行：norn knowledge 只能由飞书话题或自动化任务运行里的 Agent 运行',
      ),
      { code: 'no_topic' },
    );
  }

  // Uniform error for any base name outside accessibleNames so callers cannot enumerate whether an unmounted base exists.
  #assertAccessibleBase(baseName: string, accessible: Set<string>) {
    if (!accessible.has(baseName)) throw Error(`当前项目不能访问知识库「${baseName}」`);
  }

  // Uniform error without the entry's base name so inaccessible entry IDs never leak which base they belong to.
  #assertAccessibleEntry(entry: KnowledgeEntry, accessible: Set<string>) {
    if (!accessible.has(entry.base)) throw Error('当前项目不能访问这个条目');
  }

  call<K extends keyof KnowledgeOps>(m: Machine, op: K, request: unknown): Promise<KnowledgeOps[K]['answer']>;
  call(m: Machine, op: string, request: unknown): Promise<KnowledgeOps[keyof KnowledgeOps]['answer']>;
  async call(m: Machine, op: string, request: unknown): Promise<KnowledgeOps[keyof KnowledgeOps]['answer']> {
    if (!oneOf(ops, op)) throw Error('未知的操作：' + op);
    if (!isRecord(request)) throw Error('请求内容无效');
    const caller = await this.#resolveCaller(m, request);
    const accessibleList = this.knowledge.basesForProject(caller.project);
    const accessibleNames = accessibleList.map((b) => b.name);
    const accessible = new Set(accessibleNames);

    switch (op) {
      case 'bases':
        return { bases: accessibleList };

      case 'search': {
        let baseFilter: string | undefined;
        if (request.base != null && request.base !== '') {
          if (typeof request.base !== 'string') throw Error('知识库名称无效');
          baseFilter = request.base.trim();
          this.#assertAccessibleBase(baseFilter, accessible);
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

      // Lets an agent enumerate entries without a query, e.g. a weekly review that walks every entry in turn. The base
      // restriction is the same as search's: a caller never sees entries from a base that is not mounted on its project
      // and not shared, whether it names that base explicitly or leaves it out and gets the accessible set.
      case 'list': {
        let baseFilter: string | undefined;
        if (request.base != null && request.base !== '') {
          if (typeof request.base !== 'string') throw Error('知识库名称无效');
          baseFilter = request.base.trim();
          this.#assertAccessibleBase(baseFilter, accessible);
        }
        return this.knowledge.listEntries({
          bases: baseFilter ? [baseFilter] : accessibleNames,
          kind: request.kind,
          status: request.includeSuperseded ? undefined : 'active',
          limit: request.limit,
          offset: request.offset,
        });
      }

      case 'read': {
        const entry = this.knowledge.getEntry(request.id);
        this.#assertAccessibleEntry(entry, accessible);
        return { entry };
      }

      case 'add': {
        if (typeof request.base !== 'string' || !request.base.trim()) throw Error('缺少知识库名称');
        const base = request.base.trim();
        this.#assertAccessibleBase(base, accessible);
        const sources = [
          ...caller.autoSources,
          ...extraMessageSources(request.messageIds, caller.chatId, caller.chatName, caller.resolveMessageTime),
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
        this.#assertAccessibleEntry(existing, accessible);
        const appendSources = [
          ...caller.autoSources,
          ...extraMessageSources(request.messageIds, caller.chatId, caller.chatName, caller.resolveMessageTime),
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
        this.#assertAccessibleEntry(existing, accessible);
        if (request.supersededBy != null && request.supersededBy !== '') {
          const replacement = this.knowledge.getEntry(request.supersededBy);
          this.#assertAccessibleEntry(replacement, accessible);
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
        this.#assertAccessibleEntry(existing, accessible);
        const revisions = this.knowledge
          .listRevisions({ entryId: existing.id, limit: request.limit })
          .map((rev) => redactRevisionForBases(rev, accessible));
        return { entry: { id: existing.id, base: existing.base, title: existing.title }, revisions };
      }
    }
  }
}
