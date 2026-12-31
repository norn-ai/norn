import type { Store } from './storage.ts';
import { knowledgePreloadLimit } from './knowledge.ts';
import type {
  KnowledgeActor,
  KnowledgeBaseSummary,
  KnowledgeEntry,
  KnowledgeEntrySummary,
  KnowledgeRevision,
  KnowledgeSource,
  KnowledgeStore,
} from './knowledge.ts';
import type { Project } from '../capabilities/contracts.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { Topics } from '../topics/topics.ts';
import type { Schedules } from '../schedules/schedules.ts';
import type { Asks } from '../asks/asks.ts';

// What an agent of a Feishu topic or an active automation task run asks of Bridge with norn knowledge (see knowledge-command.ts).
// The caller is resolved by the machine whose client forwarded the request and the agent's runtime reference. Access is restricted to the
// knowledge bases mounted on the caller's project plus those marked shared (所有项目都用). Every write automatically records only what is
// certain about the caller (for a topic: chat, topic, and opener; for a schedule run: chat, schedule, and run number). Specific messages
// are provided explicitly by the agent via messageIds, using real message timestamps when known and never write time.

export type KnowledgeAgentFields = {};

export type KnowledgeOps = {
  bases: { request: KnowledgeAgentFields; answer: { bases: KnowledgeBaseSummary[]; preloadLimit: number } };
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
      commands?: string[];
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
      commands?: string[];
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

// The plugins whose sessions hold the agents that run norn knowledge, asked in turn where the caller works: the topics for the agent of an
// open topic (see Topics.placeOf), the schedules for that of an active run (see Schedules.runPlaceOf), and the asks for that of a background
// ask (see Asks.placeOf). Each answers for its own sessions only, so that this reads no record of theirs.
type Deps = {
  topics: Pick<Topics, 'placeOf'>;
  runs: Pick<Schedules, 'runPlaceOf'>;
  asks: Pick<Asks, 'placeOf'>;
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

  #project(id: string | undefined): Project | undefined {
    return id ? this.store.data.projects.find((p) => p.id === id) : undefined;
  }

  async #resolveCaller(caller: Caller): Promise<CallerContext> {
    const topic = this.deps.topics.placeOf(caller);
    if (topic) {
      const { chatId, chatName } = topic;
      const opener = topic.opener && !topic.opener.owner ? topic.opener.name || topic.opener.id : '所有者';
      const openerId = topic.opener?.id;
      const source: KnowledgeSource = {
        ...(chatId && { chatId }),
        ...(chatName && { chatName }),
        topicId: topic.topic,
        topicTitle: topic.title,
        opener,
        ...(openerId && { openerId }),
      };
      return {
        project: this.#project(topic.project),
        actor: {
          kind: 'topic',
          topicId: topic.topic,
          title: topic.title,
          ...(chatName && { chatName }),
        },
        autoSources: [source],
        chatId,
        chatName,
        resolveMessageTime: topic.messageTime,
      };
    }

    const run = this.deps.runs.runPlaceOf(caller);
    if (run) {
      const { chatId, chatName } = run;
      const source: KnowledgeSource = {
        ...(chatId && { chatId }),
        ...(chatName && { chatName }),
        scheduleId: run.schedule,
        scheduleRun: run.run,
      };
      return {
        project: this.#project(run.project),
        actor: {
          kind: 'schedule',
          scheduleId: run.schedule,
          run: run.run,
          ...(chatName && { chatName }),
        },
        autoSources: [source],
        chatId,
        chatName,
        resolveMessageTime: run.messageTime,
      };
    }

    // The agent of a background ask works in the project of the ask, and has no chat whose messages it could name as sources.
    const ask = this.deps.asks.placeOf(caller);
    if (ask) {
      return {
        project: this.#project(ask.project),
        actor: { kind: 'ask', session: ask.ask, title: ask.title },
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

  // Registers the operations of norn knowledge, for the agents of sessions.
  register(commands: Commands) {
    for (const op of ops)
      commands.register('knowledge', op, {
        needs: 'session',
        words: 'norn knowledge',
        run: (caller, body) => this.call(caller, op, body),
      });
  }

  // Who the caller is and the knowledge bases that it can use, which every request of an agent goes by.
  async reach(from: Caller) {
    const caller = await this.#resolveCaller(from);
    return { ...caller, bases: this.knowledge.basesForProject(caller.project) };
  }

  // Request op of caller, in the knowledge bases of its project. Resolves to what the agent reads, and rejects with what to tell it.
  async call(
    from: Caller,
    op: keyof KnowledgeOps,
    request: Record<string, unknown>,
  ): Promise<KnowledgeOps[keyof KnowledgeOps]['answer']> {
    const caller = await this.reach(from);
    const accessibleList = caller.bases;
    const accessibleNames = accessibleList.map((b) => b.name);
    const accessible = new Set(accessibleNames);

    switch (op) {
      case 'bases':
        return { bases: accessibleList, preloadLimit: knowledgePreloadLimit };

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
            commands: request.commands,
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
            commands: request.commands,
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
