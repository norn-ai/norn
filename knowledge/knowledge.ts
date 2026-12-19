import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { isRecord, oneOf, text, uuid } from '../store/core.ts';
import type { Project } from '../capabilities/contracts.ts';

// The knowledge base store of Bridge, living in tables of its own inside tasks.db (alongside the task core and draft judgments).
// Knowledge entries and revision history stay out of state.json because state.json is rewritten whole on almost every event and polled
// every few seconds by the console.

export const knowledgeKinds = ['fact', 'convention', 'constraint', 'qa', 'owner'] as const;
export type KnowledgeKind = (typeof knowledgeKinds)[number];

export const knowledgeConfidences = ['confirmed', 'single_source'] as const;
export type KnowledgeConfidence = (typeof knowledgeConfidences)[number];

export const knowledgeStatuses = ['active', 'superseded'] as const;
export type KnowledgeStatus = (typeof knowledgeStatuses)[number];

export type KnowledgeSource = {
  chatId?: string;
  chatName?: string;
  topicId?: string;
  topicTitle?: string;
  opener?: string;
  openerId?: string;
  scheduleId?: string;
  scheduleRun?: number;
  messageId?: string;
  speaker?: string;
  speakerId?: string;
  at?: number;
  note?: string;
};

export type KnowledgeActor =
  | { kind: 'owner' }
  | { kind: 'topic'; topicId: string; title?: string; chatName?: string }
  | { kind: 'schedule'; scheduleId: string; run?: number; chatName?: string }
  | { kind: 'ask'; session: string; title: string }
  | { kind: 'import'; source?: string };

export type KnowledgeBaseSummary = {
  name: string;
  description: string;
  shared: boolean;
  activeCount: number;
  totalCount: number;
  createdAt: number;
  updatedAt: number;
};

export type KnowledgeEntry = {
  id: string;
  base: string;
  title: string;
  summary: string;
  body: string;
  kind: KnowledgeKind;
  confidence: KnowledgeConfidence;
  status: KnowledgeStatus;
  supersededBy: string | null;
  supersededReason: string | null;
  sources: KnowledgeSource[];
  externalKey: string | null;
  createdAt: number;
  createdBy: KnowledgeActor;
  updatedAt: number;
  updatedBy: KnowledgeActor;
};

// A list of entries never carries the full body (it can be large and is not needed to decide which entry to read next), but
// callers still need to know how long the body is, e.g. to judge how much reading a `read` will cost.
export type KnowledgeEntrySummary = Omit<KnowledgeEntry, 'body'> & { bodyLength: number };

export type KnowledgeRevisionAction = 'create' | 'update' | 'supersede' | 'import_create' | 'import_update' | 'delete';

export type KnowledgeEntrySnapshot = {
  base: string;
  title: string;
  summary: string;
  body: string;
  kind: KnowledgeKind;
  confidence: KnowledgeConfidence;
  status: KnowledgeStatus;
  supersededBy: string | null;
  supersededReason: string | null;
  sources: KnowledgeSource[];
  externalKey: string | null;
};

export type KnowledgeRevision = {
  id: number;
  entryId: string;
  base: string;
  action: KnowledgeRevisionAction;
  at: number;
  actor: KnowledgeActor;
  note: string | null;
  before: KnowledgeEntrySnapshot | null;
  after: KnowledgeEntrySnapshot | null;
};

export type SaveBaseInput = {
  oldName?: unknown;
  name?: unknown;
  description?: unknown;
  shared?: unknown;
};

export type AddEntryInput = {
  base?: unknown;
  title?: unknown;
  summary?: unknown;
  body?: unknown;
  kind?: unknown;
  confidence?: unknown;
  sources?: unknown;
  externalKey?: unknown;
  note?: unknown;
};

export type UpdateEntryInput = {
  base?: unknown;
  title?: unknown;
  summary?: unknown;
  body?: unknown;
  kind?: unknown;
  confidence?: unknown;
  status?: unknown;
  supersededBy?: unknown;
  supersededReason?: unknown;
  sources?: unknown;
  appendSources?: KnowledgeSource[];
  note?: unknown;
};

export type SupersedeEntryInput = {
  supersededBy?: unknown;
  reason?: unknown;
};

export type ImportEntryInput = {
  base?: unknown;
  externalKey?: unknown;
  title?: unknown;
  summary?: unknown;
  body?: unknown;
  kind?: unknown;
  confidence?: unknown;
  status?: unknown;
  supersededBy?: unknown;
  supersededReason?: unknown;
  sources?: unknown;
};

export type ImportResult = {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  entries: {
    id: string;
    base: string;
    externalKey: string;
    action: 'created' | 'updated' | 'unchanged' | 'skipped';
    reason?: string;
  }[];
};

const baseNameLimit = 60;
const descriptionLimit = 500;
const titleLimit = 200;
const summaryLimit = 500;
const bodyLimit = 50000;
const reasonLimit = 500;
const noteLimit = 500;
const externalKeyLimit = 200;
const sourceLimit = 100;
const maxListLimit = 200;

type Row = Record<string, any>;

const schema = `
create table if not exists knowledge_bases(
  name text primary key,
  description text not null default '',
  shared integer not null default 0,
  created_at integer not null,
  updated_at integer not null
);
create table if not exists knowledge_entries(
  id text primary key,
  base text not null,
  title text not null,
  summary text not null,
  body text not null,
  kind text not null,
  confidence text not null,
  status text not null,
  superseded_by text,
  superseded_reason text,
  sources text not null,
  external_key text,
  created_at integer not null,
  created_by text not null,
  updated_at integer not null,
  updated_by text not null
);
create index if not exists knowledge_entries_base_updated on knowledge_entries(base, updated_at desc);
create index if not exists knowledge_entries_updated on knowledge_entries(updated_at desc);
drop index if exists knowledge_entries_base_ext;
create unique index if not exists knowledge_entries_ext on knowledge_entries(external_key) where external_key is not null;
create table if not exists knowledge_revisions(
  id integer primary key autoincrement,
  entry_id text not null,
  base text not null,
  action text not null,
  at integer not null,
  actor text not null,
  note text,
  before_data text,
  after_data text
);
create index if not exists knowledge_revisions_entry on knowledge_revisions(entry_id, id desc);
create index if not exists knowledge_revisions_base on knowledge_revisions(base, at desc, id desc);
`;

function optionalLine(v: unknown, limit: number, label: string): string {
  if (v == null || v === '') return '';
  if (typeof v !== 'string') throw Error(`${label}无效`);
  const s = v.trim();
  if (s.length > limit) throw Error(`${label}过长（最多 ${limit} 个字符）`);
  return s;
}

function requiredText(v: unknown, limit: number, label: string): string {
  if (typeof v !== 'string' || !v.trim()) throw Error(`缺少${label}`);
  const s = v.trim();
  if (s.length > limit) throw Error(`${label}过长（最多 ${limit} 个字符）`);
  return s;
}

function optionalKey(v: unknown): string | null {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || !v.trim()) throw Error('外部键无效');
  const s = v.trim();
  if (s.length > externalKeyLimit) throw Error(`外部键过长（最多 ${externalKeyLimit} 个字符）`);
  return s;
}

function normalizeSource(v: unknown): KnowledgeSource {
  if (!isRecord(v)) throw Error('来源格式无效');
  const source: KnowledgeSource = {};
  if (v.chatId != null && v.chatId !== '') source.chatId = requiredText(v.chatId, 200, '来源聊天 ID');
  if (v.chatName != null && v.chatName !== '') source.chatName = requiredText(v.chatName, 200, '来源聊天名称');
  if (v.topicId != null && v.topicId !== '') source.topicId = requiredText(v.topicId, 200, '来源话题 ID');
  if (v.topicTitle != null && v.topicTitle !== '') source.topicTitle = requiredText(v.topicTitle, 200, '来源话题标题');
  if (v.opener != null && v.opener !== '') source.opener = requiredText(v.opener, 100, '来源话题发起人');
  if (v.openerId != null && v.openerId !== '') source.openerId = requiredText(v.openerId, 200, '来源话题发起人 ID');
  if (v.scheduleId != null && v.scheduleId !== '')
    source.scheduleId = requiredText(v.scheduleId, 200, '来源定时任务 ID');
  if (v.scheduleRun != null) {
    if (typeof v.scheduleRun !== 'number' || !Number.isInteger(v.scheduleRun) || v.scheduleRun < 1) {
      throw Error('来源定时任务运行次数无效');
    }
    source.scheduleRun = v.scheduleRun;
  }
  if (v.messageId != null && v.messageId !== '') source.messageId = requiredText(v.messageId, 200, '来源消息 ID');
  if (v.speaker != null && v.speaker !== '') source.speaker = requiredText(v.speaker, 100, '来源说话人');
  if (v.speakerId != null && v.speakerId !== '') source.speakerId = requiredText(v.speakerId, 200, '来源说话人 ID');
  if (v.at != null) {
    if (typeof v.at !== 'number' || !Number.isFinite(v.at)) throw Error('来源时间无效');
    source.at = v.at;
  }
  if (v.note != null && v.note !== '') source.note = requiredText(v.note, 500, '来源备注');
  if (!Object.keys(source).length) throw Error('来源不能为空');
  return source;
}

function sourceKey(s: KnowledgeSource): string {
  return [
    s.chatId ?? '',
    s.chatName ?? '',
    s.topicId ?? '',
    s.topicTitle ?? '',
    s.opener ?? '',
    s.openerId ?? '',
    s.scheduleId ?? '',
    s.scheduleRun ?? '',
    s.messageId ?? '',
    s.speaker ?? '',
    s.speakerId ?? '',
    s.note ?? '',
  ].join('\0');
}

export function mergeSources(existing: KnowledgeSource[], incoming: KnowledgeSource[]): KnowledgeSource[] {
  const seen = new Set<string>();
  const out: KnowledgeSource[] = [];
  for (const s of [...existing, ...incoming]) {
    const key = sourceKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.slice(0, sourceLimit);
}

function normalizeSources(v: unknown): KnowledgeSource[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw Error('来源必须是列表');
  if (v.length > sourceLimit) throw Error(`来源过多（最多 ${sourceLimit} 条）`);
  return mergeSources([], v.map(normalizeSource));
}

function snapshotOf(e: KnowledgeEntry): KnowledgeEntrySnapshot {
  return {
    base: e.base,
    title: e.title,
    summary: e.summary,
    body: e.body,
    kind: e.kind,
    confidence: e.confidence,
    status: e.status,
    supersededBy: e.supersededBy,
    supersededReason: e.supersededReason,
    sources: e.sources,
    externalKey: e.externalKey,
  };
}

function entryOf(r: Row): KnowledgeEntry {
  return {
    id: r.id,
    base: r.base,
    title: r.title,
    summary: r.summary,
    body: r.body,
    kind: r.kind,
    confidence: r.confidence,
    status: r.status,
    supersededBy: r.superseded_by,
    supersededReason: r.superseded_reason,
    sources: JSON.parse(r.sources),
    externalKey: r.external_key,
    createdAt: r.created_at,
    createdBy: JSON.parse(r.created_by),
    updatedAt: r.updated_at,
    updatedBy: JSON.parse(r.updated_by),
  };
}

function summaryOf(e: KnowledgeEntry): KnowledgeEntrySummary {
  const { body, ...rest } = e;
  return { ...rest, bodyLength: body.length };
}

function revisionOf(r: Row): KnowledgeRevision {
  return {
    id: Number(r.id),
    entryId: r.entry_id,
    base: r.base,
    action: r.action,
    at: r.at,
    actor: JSON.parse(r.actor),
    note: r.note,
    before: r.before_data ? JSON.parse(r.before_data) : null,
    after: r.after_data ? JSON.parse(r.after_data) : null,
  };
}

function clampLimit(v: unknown, fallback: number): number {
  if (v == null || v === '') return fallback;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 1) throw Error('数量限制无效');
  return Math.min(n, maxListLimit);
}

function clampOffset(v: unknown): number {
  if (v == null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isInteger(n) || n < 0) throw Error('偏移量无效');
  return n;
}

export class KnowledgeStore {
  #db: DatabaseSync;
  #now: () => number;

  constructor(dbPath: string, now: () => number = Date.now) {
    this.#db = new DatabaseSync(dbPath);
    this.#now = now;
    this.#db.exec(schema);
  }

  close() {
    this.#db.close();
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params) as Row[];
  }

  #one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params) as Row | undefined;
  }

  #run(sql: string, ...params: SQLInputValue[]) {
    this.#db.prepare(sql).run(...params);
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec('begin');
    try {
      const result = fn();
      this.#db.exec('commit');
      return result;
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
  }

  #recordRevision(
    entryId: string,
    base: string,
    action: KnowledgeRevisionAction,
    at: number,
    actor: KnowledgeActor,
    note: string | null,
    before: KnowledgeEntrySnapshot | null,
    after: KnowledgeEntrySnapshot | null,
  ) {
    this.#run(
      'insert into knowledge_revisions(entry_id,base,action,at,actor,note,before_data,after_data) values(?,?,?,?,?,?,?,?)',
      entryId,
      base,
      action,
      at,
      JSON.stringify(actor),
      note,
      before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null,
    );
  }

  listBases(): KnowledgeBaseSummary[] {
    const rows = this.#all(
      `select b.name, b.description, b.shared, b.created_at, b.updated_at,
              coalesce(sum(case when e.status = 'active' then 1 else 0 end), 0) as active_count,
              count(e.id) as total_count
       from knowledge_bases b
       left join knowledge_entries e on e.base = b.name
       group by b.name
       order by b.name`,
    );
    return rows.map((r) => ({
      name: r.name,
      description: r.description,
      shared: r.shared === 1,
      activeCount: Number(r.active_count),
      totalCount: Number(r.total_count),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getBase(name: unknown): KnowledgeBaseSummary {
    if (typeof name !== 'string' || !name.trim()) throw Error('知识库不存在');
    const row = this.#one(
      `select b.name, b.description, b.shared, b.created_at, b.updated_at,
              coalesce(sum(case when e.status = 'active' then 1 else 0 end), 0) as active_count,
              count(e.id) as total_count
       from knowledge_bases b
       left join knowledge_entries e on e.base = b.name
       where b.name = ?
       group by b.name`,
      name.trim(),
    );
    if (!row) throw Error('知识库不存在：' + name);
    return {
      name: row.name,
      description: row.description,
      shared: row.shared === 1,
      activeCount: Number(row.active_count),
      totalCount: Number(row.total_count),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  hasBase(name: string): boolean {
    return Boolean(this.#one('select 1 from knowledge_bases where name = ?', name));
  }

  baseNames(): string[] {
    return this.#all('select name from knowledge_bases order by name').map((r) => r.name);
  }

  // Knowledge bases accessible to a project: all shared bases plus those explicitly mounted on the project.
  basesForProject(project: Pick<Project, 'knowledgeBases'> | undefined): KnowledgeBaseSummary[] {
    const mounted = new Set(project?.knowledgeBases ?? []);
    return this.listBases().filter((b) => b.shared || mounted.has(b.name));
  }

  saveBase(
    input: SaveBaseInput,
    options: { onBeforeCommit?: (oldName: string | undefined, newName: string) => void } = {},
  ): KnowledgeBaseSummary {
    const name = text(input.name, baseNameLimit);
    const description = optionalLine(input.description, descriptionLimit, '知识库说明');
    const shared = Boolean(input.shared);
    const now = this.#now();

    const oldName =
      input.oldName == null || input.oldName === ''
        ? undefined
        : typeof input.oldName === 'string'
          ? input.oldName.trim()
          : '';
    if (oldName === '') throw Error('原知识库名称无效');

    this.#tx(() => {
      if (oldName === undefined) {
        if (this.hasBase(name)) throw Error('已有同名的知识库：' + name);
        this.#run(
          'insert into knowledge_bases(name,description,shared,created_at,updated_at) values(?,?,?,?,?)',
          name,
          description,
          shared ? 1 : 0,
          now,
          now,
        );
        options.onBeforeCommit?.(undefined, name);
        return;
      }
      if (!this.hasBase(oldName)) throw Error('知识库不存在：' + oldName);
      if (oldName !== name && this.hasBase(name)) throw Error('已有同名的知识库：' + name);
      this.#run(
        'update knowledge_bases set name=?, description=?, shared=?, updated_at=? where name=?',
        name,
        description,
        shared ? 1 : 0,
        now,
        oldName,
      );
      if (oldName !== name) {
        this.#run('update knowledge_entries set base=? where base=?', name, oldName);
        this.#run('update knowledge_revisions set base=? where base=?', name, oldName);
      }
      options.onBeforeCommit?.(oldName, name);
    });

    return this.getBase(name);
  }

  // Clears superseded_by on any other entries pointing to deletedId, keeping their superseded status and reason and recording a revision.
  #clearSupersededReferences(deletedId: string, now: number, actor: KnowledgeActor): string[] {
    const rows = this.#all('select * from knowledge_entries where superseded_by=?', deletedId);
    const clearedIds: string[] = [];
    for (const row of rows) {
      const ref = entryOf(row);
      const before = snapshotOf(ref);
      const updated: KnowledgeEntry = {
        ...ref,
        supersededBy: null,
        updatedAt: now,
        updatedBy: actor,
      };
      this.#run(
        'update knowledge_entries set superseded_by=null, updated_at=?, updated_by=? where id=?',
        updated.updatedAt,
        JSON.stringify(updated.updatedBy),
        updated.id,
      );
      this.#recordRevision(
        updated.id,
        updated.base,
        'update',
        now,
        actor,
        `原取代条目 ${deletedId} 已删除，已清空取代指向`,
        before,
        snapshotOf(updated),
      );
      clearedIds.push(updated.id);
    }
    return clearedIds;
  }

  removeBase(name: unknown, actor: KnowledgeActor = { kind: 'owner' }) {
    const base = this.getBase(name).name;
    const now = this.#now();
    this.#tx(() => {
      const entries = this.#all('select * from knowledge_entries where base=?', base).map(entryOf);
      for (const entry of entries) {
        const referencing = this.#clearSupersededReferences(entry.id, now, actor);
        this.#run('delete from knowledge_entries where id=?', entry.id);
        this.#recordRevision(
          entry.id,
          entry.base,
          'delete',
          now,
          actor,
          referencing.length ? `随知识库删除；删除前曾取代条目：${referencing.join('、')}` : '随知识库删除',
          snapshotOf(entry),
          null,
        );
      }
      this.#run('delete from knowledge_bases where name=?', base);
      this.#recordRevision(
        `base:${base}`,
        base,
        'delete',
        now,
        actor,
        `删除知识库「${base}」（共删除 ${entries.length} 条条目）`,
        null,
        null,
      );
    });
  }

  getEntry(id: unknown): KnowledgeEntry {
    if (typeof id !== 'string' || !id.trim()) throw Error('条目不存在');
    const row = this.#one('select * from knowledge_entries where id=?', id.trim());
    if (!row) throw Error('条目不存在：' + id);
    return entryOf(row);
  }

  addEntry(input: AddEntryInput, actor: KnowledgeActor): KnowledgeEntry {
    const base = this.getBase(input.base).name;
    const title = requiredText(input.title, titleLimit, '标题');
    const summary = requiredText(input.summary, summaryLimit, '摘要');
    const body = requiredText(input.body, bodyLimit, '正文');
    if (!oneOf(knowledgeKinds, input.kind)) {
      throw Error(`类型无效，应为 ${knowledgeKinds.join('、')}`);
    }
    if (input.confidence == null || input.confidence === '') {
      throw Error('缺少可信度，应为 confirmed（已确认）或 single_source（只有一个人说过）');
    }
    if (!oneOf(knowledgeConfidences, input.confidence)) {
      throw Error(`可信度无效，应为 ${knowledgeConfidences.join('、')}`);
    }
    const confidence = input.confidence;
    const sources = normalizeSources(input.sources);
    const externalKey = optionalKey(input.externalKey);
    const note = optionalLine(input.note, noteLimit, '修改说明') || null;
    const now = this.#now();

    const entry: KnowledgeEntry = {
      id: uuid(),
      base,
      title,
      summary,
      body,
      kind: input.kind,
      confidence,
      status: 'active',
      supersededBy: null,
      supersededReason: null,
      sources,
      externalKey,
      createdAt: now,
      createdBy: actor,
      updatedAt: now,
      updatedBy: actor,
    };

    this.#tx(() => {
      if (externalKey && this.#one('select 1 from knowledge_entries where external_key=?', externalKey)) {
        throw Error(`已存在相同外部键的条目：${externalKey}`);
      }
      this.#run(
        `insert into knowledge_entries(
          id,base,title,summary,body,kind,confidence,status,superseded_by,superseded_reason,
          sources,external_key,created_at,created_by,updated_at,updated_by
        ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        entry.id,
        entry.base,
        entry.title,
        entry.summary,
        entry.body,
        entry.kind,
        entry.confidence,
        entry.status,
        entry.supersededBy,
        entry.supersededReason,
        JSON.stringify(entry.sources),
        entry.externalKey,
        entry.createdAt,
        JSON.stringify(entry.createdBy),
        entry.updatedAt,
        JSON.stringify(entry.updatedBy),
      );
      this.#recordRevision(entry.id, entry.base, 'create', now, actor, note, null, snapshotOf(entry));
    });

    return entry;
  }

  updateEntry(id: unknown, input: UpdateEntryInput, actor: KnowledgeActor): KnowledgeEntry {
    const existing = this.getEntry(id);
    const base = input.base === undefined ? existing.base : this.getBase(input.base).name;
    const title = input.title === undefined ? existing.title : requiredText(input.title, titleLimit, '标题');
    const summary = input.summary === undefined ? existing.summary : requiredText(input.summary, summaryLimit, '摘要');
    const body = input.body === undefined ? existing.body : requiredText(input.body, bodyLimit, '正文');

    let kind = existing.kind;
    if (input.kind !== undefined) {
      if (!oneOf(knowledgeKinds, input.kind)) throw Error(`类型无效，应为 ${knowledgeKinds.join('、')}`);
      kind = input.kind;
    }

    let confidence = existing.confidence;
    if (input.confidence !== undefined) {
      if (!oneOf(knowledgeConfidences, input.confidence)) {
        throw Error(`可信度无效，应为 ${knowledgeConfidences.join('、')}`);
      }
      confidence = input.confidence;
    }

    let status = existing.status;
    if (input.status !== undefined) {
      if (!oneOf(knowledgeStatuses, input.status)) throw Error(`状态无效，应为 ${knowledgeStatuses.join('、')}`);
      status = input.status;
    }

    let supersededBy = existing.supersededBy;
    if (input.supersededBy !== undefined) {
      supersededBy =
        input.supersededBy === null || input.supersededBy === '' ? null : String(input.supersededBy).trim();
    }
    if (supersededBy) {
      if (supersededBy === existing.id) throw Error('取代条目不能指向自己');
      this.getEntry(supersededBy);
    }

    let supersededReason = existing.supersededReason;
    if (input.supersededReason !== undefined) {
      supersededReason =
        input.supersededReason === null || input.supersededReason === ''
          ? null
          : optionalLine(input.supersededReason, reasonLimit, '失效原因') || null;
    }
    if (status === 'active') {
      supersededBy = null;
      supersededReason = null;
    }

    let sources = existing.sources;
    if (input.sources !== undefined) {
      sources = normalizeSources(input.sources);
    }
    if (input.appendSources?.length) {
      sources = mergeSources(sources, input.appendSources.map(normalizeSource));
    }

    const note = optionalLine(input.note, noteLimit, '修改说明') || null;
    const now = this.#now();

    const updated: KnowledgeEntry = {
      ...existing,
      base,
      title,
      summary,
      body,
      kind,
      confidence,
      status,
      supersededBy,
      supersededReason,
      sources,
      updatedAt: now,
      updatedBy: actor,
    };

    const before = snapshotOf(existing);
    const after = snapshotOf(updated);

    this.#tx(() => {
      this.#run(
        `update knowledge_entries
         set base=?, title=?, summary=?, body=?, kind=?, confidence=?, status=?,
             superseded_by=?, superseded_reason=?, sources=?, updated_at=?, updated_by=?
         where id=?`,
        updated.base,
        updated.title,
        updated.summary,
        updated.body,
        updated.kind,
        updated.confidence,
        updated.status,
        updated.supersededBy,
        updated.supersededReason,
        JSON.stringify(updated.sources),
        updated.updatedAt,
        JSON.stringify(updated.updatedBy),
        updated.id,
      );
      this.#recordRevision(updated.id, updated.base, 'update', now, actor, note, before, after);
    });

    return updated;
  }

  supersedeEntry(id: unknown, input: SupersedeEntryInput, actor: KnowledgeActor): KnowledgeEntry {
    const existing = this.getEntry(id);
    const reason = requiredText(input.reason, reasonLimit, '失效原因');
    const supersededBy =
      input.supersededBy == null || input.supersededBy === ''
        ? null
        : requiredText(input.supersededBy, 100, '新条目 ID');
    if (supersededBy) {
      if (supersededBy === existing.id) throw Error('取代条目不能指向自己');
      this.getEntry(supersededBy);
    }
    const now = this.#now();
    const updated: KnowledgeEntry = {
      ...existing,
      status: 'superseded',
      supersededBy,
      supersededReason: reason,
      updatedAt: now,
      updatedBy: actor,
    };
    const before = snapshotOf(existing);
    const after = snapshotOf(updated);

    this.#tx(() => {
      this.#run(
        `update knowledge_entries
         set status=?, superseded_by=?, superseded_reason=?, updated_at=?, updated_by=?
         where id=?`,
        updated.status,
        updated.supersededBy,
        updated.supersededReason,
        updated.updatedAt,
        JSON.stringify(updated.updatedBy),
        updated.id,
      );
      this.#recordRevision(updated.id, updated.base, 'supersede', now, actor, reason, before, after);
    });

    return updated;
  }

  removeEntry(id: unknown, actor: KnowledgeActor) {
    const existing = this.getEntry(id);
    const now = this.#now();
    this.#tx(() => {
      const referencing = this.#clearSupersededReferences(existing.id, now, actor);
      this.#run('delete from knowledge_entries where id=?', existing.id);
      const note = referencing.length ? `删除前曾取代条目：${referencing.join('、')}` : null;
      this.#recordRevision(existing.id, existing.base, 'delete', now, actor, note, snapshotOf(existing), null);
    });
  }

  // Lists entries for the console, filtered by optional base, kind, status and substring query, ordered by most recently modified
  // (or search score then most recently modified when query is given).
  listEntries(options: {
    base?: unknown;
    bases?: string[];
    kind?: unknown;
    status?: unknown;
    query?: unknown;
    limit?: unknown;
    offset?: unknown;
  }): { entries: KnowledgeEntrySummary[]; total: number } {
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (options.bases) {
      if (!options.bases.length) return { entries: [], total: 0 };
      where.push(`base in (${options.bases.map(() => '?').join(',')})`);
      params.push(...options.bases);
    }
    if (options.base != null && options.base !== '') {
      if (typeof options.base !== 'string') throw Error('知识库名称无效');
      where.push('base = ?');
      params.push(options.base.trim());
    }
    if (options.kind != null && options.kind !== '') {
      if (!oneOf(knowledgeKinds, options.kind)) throw Error(`类型无效，应为 ${knowledgeKinds.join('、')}`);
      where.push('kind = ?');
      params.push(options.kind);
    }
    if (options.status != null && options.status !== '') {
      if (!oneOf(knowledgeStatuses, options.status)) throw Error(`状态无效，应为 ${knowledgeStatuses.join('、')}`);
      where.push('status = ?');
      params.push(options.status);
    }

    // SQLite's lower() folds ASCII A-Z only, so fold only ASCII A-Z on query tokens so non-ASCII uppercase (e.g. Émile) still matches.
    const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const tokens =
      typeof options.query === 'string' ? options.query.trim().split(/\s+/).filter(Boolean).map(asciiLower) : [];
    const scoreParts: string[] = [];
    const scoreParams: SQLInputValue[] = [];
    for (const token of tokens) {
      where.push('(instr(lower(title), ?) > 0 or instr(lower(summary), ?) > 0 or instr(lower(body), ?) > 0)');
      params.push(token, token, token);
      scoreParts.push(
        '(case when instr(lower(title), ?) > 0 then 10 else 0 end + case when instr(lower(summary), ?) > 0 then 5 else 0 end + case when instr(lower(body), ?) > 0 then 1 else 0 end)',
      );
      scoreParams.push(token, token, token);
    }

    const whereSql = where.length ? 'where ' + where.join(' and ') : '';
    const countRow = this.#one(`select count(*) as n from knowledge_entries ${whereSql}`, ...params);
    const total = Number(countRow?.n ?? 0);

    const limit = clampLimit(options.limit, 50);
    const offset = clampOffset(options.offset);
    const orderSql = scoreParts.length
      ? `order by (${scoreParts.join(' + ')}) desc, updated_at desc, rowid desc`
      : 'order by updated_at desc, rowid desc';

    const rows = this.#all(
      `select * from knowledge_entries ${whereSql} ${orderSql} limit ? offset ?`,
      ...params,
      ...scoreParams,
      limit,
      offset,
    );
    return { entries: rows.map((r) => summaryOf(entryOf(r))), total };
  }

  // Searches entries by whitespace-separated substrings across title, summary and body (case-insensitive for ASCII, exact substring for
  // Chinese of any length including 1- and 2-character queries). Superseded entries are excluded unless includeSuperseded is true.
  searchEntries(options: {
    query: unknown;
    bases?: string[];
    base?: unknown;
    kind?: unknown;
    includeSuperseded?: boolean;
    limit?: unknown;
  }): KnowledgeEntrySummary[] {
    if (typeof options.query !== 'string' || !options.query.trim()) throw Error('缺少要搜索的词');
    const result = this.listEntries({
      bases: options.bases,
      base: options.base,
      kind: options.kind,
      status: options.includeSuperseded ? undefined : 'active',
      query: options.query,
      limit: options.limit ?? 20,
      offset: 0,
    });
    return result.entries;
  }

  listRevisions(options: { entryId?: unknown; base?: unknown; limit?: unknown } = {}): KnowledgeRevision[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.entryId != null && options.entryId !== '') {
      if (typeof options.entryId !== 'string') throw Error('条目 ID 无效');
      where.push('entry_id = ?');
      params.push(options.entryId.trim());
    }
    if (options.base != null && options.base !== '') {
      if (typeof options.base !== 'string') throw Error('知识库名称无效');
      where.push('base = ?');
      params.push(options.base.trim());
    }
    const whereSql = where.length ? 'where ' + where.join(' and ') : '';
    const limit = clampLimit(options.limit, 50);
    return this.#all(`select * from knowledge_revisions ${whereSql} order by id desc limit ?`, ...params, limit).map(
      revisionOf,
    );
  }

  // Batch-imports entries inside one transaction, deduplicating globally by externalKey across all knowledge bases:
  // - Same key with a different base moves the entry to the new base instead of duplicating it.
  // - If an existing entry was modified or superseded by an agent or the owner since its last import (updatedBy.kind !== 'import'),
  //   re-importing skips it instead of overwriting their work.
  // - Unmodified entries are updated in place with merged/deduplicated sources, and omitting status preserves the existing status.
  // - Any supersededBy is validated to exist and not point to itself.
  importEntries(rawEntries: unknown, actor: KnowledgeActor): ImportResult {
    if (!Array.isArray(rawEntries) || !rawEntries.length) throw Error('缺少要导入的条目');
    if (rawEntries.length > 2000) throw Error('单次最多导入 2000 条');

    const prepared = rawEntries.map((raw, index) => {
      if (!isRecord(raw)) throw Error(`第 ${index + 1} 条格式无效`);
      const base = this.getBase(raw.base).name;
      const externalKey = requiredText(raw.externalKey, externalKeyLimit, `第 ${index + 1} 条的 externalKey`);
      const title = requiredText(raw.title, titleLimit, `第 ${index + 1} 条的标题`);
      const summary = requiredText(raw.summary, summaryLimit, `第 ${index + 1} 条的摘要`);
      const body = requiredText(raw.body, bodyLimit, `第 ${index + 1} 条的正文`);
      if (!oneOf(knowledgeKinds, raw.kind)) {
        throw Error(`第 ${index + 1} 条的类型无效，应为 ${knowledgeKinds.join('、')}`);
      }
      const confidence = raw.confidence == null ? 'single_source' : raw.confidence;
      if (!oneOf(knowledgeConfidences, confidence)) {
        throw Error(`第 ${index + 1} 条的可信度无效，应为 ${knowledgeConfidences.join('、')}`);
      }
      const hasStatus = raw.status != null && raw.status !== '';
      let status: KnowledgeStatus | undefined;
      if (hasStatus) {
        if (!oneOf(knowledgeStatuses, raw.status)) {
          throw Error(`第 ${index + 1} 条的状态无效，应为 ${knowledgeStatuses.join('、')}`);
        }
        status = raw.status;
      }
      const hasSupersededBy = raw.supersededBy !== undefined;
      const supersededBy =
        raw.supersededBy == null || raw.supersededBy === ''
          ? null
          : requiredText(raw.supersededBy, 100, `第 ${index + 1} 条的 supersededBy`);
      const hasSupersededReason = raw.supersededReason !== undefined;
      const supersededReason =
        raw.supersededReason == null || raw.supersededReason === ''
          ? null
          : optionalLine(raw.supersededReason, reasonLimit, `第 ${index + 1} 条的失效原因`) || null;
      const sources = normalizeSources(raw.sources);
      return {
        base,
        externalKey,
        title,
        summary,
        body,
        kind: raw.kind,
        confidence,
        status,
        hasSupersededBy,
        supersededBy,
        hasSupersededReason,
        supersededReason,
        sources,
      };
    });

    const result: ImportResult = { created: 0, updated: 0, unchanged: 0, skipped: 0, entries: [] };

    this.#tx(() => {
      for (const item of prepared) {
        const now = this.#now();
        const row = this.#one('select * from knowledge_entries where external_key=?', item.externalKey);
        if (!row) {
          const status: KnowledgeStatus = item.status ?? 'active';
          const supersededBy = status === 'superseded' ? item.supersededBy : null;
          const supersededReason = status === 'superseded' ? item.supersededReason : null;
          if (supersededBy) this.getEntry(supersededBy);
          const entry: KnowledgeEntry = {
            id: uuid(),
            base: item.base,
            title: item.title,
            summary: item.summary,
            body: item.body,
            kind: item.kind,
            confidence: item.confidence,
            status,
            supersededBy,
            supersededReason,
            sources: item.sources,
            externalKey: item.externalKey,
            createdAt: now,
            createdBy: actor,
            updatedAt: now,
            updatedBy: actor,
          };
          this.#run(
            `insert into knowledge_entries(
              id,base,title,summary,body,kind,confidence,status,superseded_by,superseded_reason,
              sources,external_key,created_at,created_by,updated_at,updated_by
            ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            entry.id,
            entry.base,
            entry.title,
            entry.summary,
            entry.body,
            entry.kind,
            entry.confidence,
            entry.status,
            entry.supersededBy,
            entry.supersededReason,
            JSON.stringify(entry.sources),
            entry.externalKey,
            entry.createdAt,
            JSON.stringify(entry.createdBy),
            entry.updatedAt,
            JSON.stringify(entry.updatedBy),
          );
          this.#recordRevision(entry.id, entry.base, 'import_create', now, actor, null, null, snapshotOf(entry));
          result.created++;
          result.entries.push({ id: entry.id, base: entry.base, externalKey: item.externalKey, action: 'created' });
          continue;
        }

        const existing = entryOf(row);
        if (existing.updatedBy.kind !== 'import') {
          result.skipped++;
          result.entries.push({
            id: existing.id,
            base: existing.base,
            externalKey: item.externalKey,
            action: 'skipped',
            reason: '导入后被改过，已跳过',
          });
          continue;
        }

        const nextStatus: KnowledgeStatus = item.status ?? existing.status;
        let nextSupersededBy = item.hasSupersededBy ? item.supersededBy : existing.supersededBy;
        let nextSupersededReason = item.hasSupersededReason ? item.supersededReason : existing.supersededReason;
        if (nextStatus === 'active') {
          nextSupersededBy = null;
          nextSupersededReason = null;
        } else if (nextSupersededBy) {
          if (nextSupersededBy === existing.id) throw Error('取代条目不能指向自己');
          this.getEntry(nextSupersededBy);
        }

        const mergedSources = mergeSources(existing.sources, item.sources);
        const before = snapshotOf(existing);
        const updated: KnowledgeEntry = {
          ...existing,
          base: item.base,
          title: item.title,
          summary: item.summary,
          body: item.body,
          kind: item.kind,
          confidence: item.confidence,
          status: nextStatus,
          supersededBy: nextSupersededBy,
          supersededReason: nextSupersededReason,
          sources: mergedSources,
          updatedAt: now,
          updatedBy: actor,
        };
        const after = snapshotOf(updated);
        if (JSON.stringify(before) === JSON.stringify(after)) {
          result.unchanged++;
          result.entries.push({
            id: existing.id,
            base: existing.base,
            externalKey: item.externalKey,
            action: 'unchanged',
          });
          continue;
        }

        this.#run(
          `update knowledge_entries
           set base=?, title=?, summary=?, body=?, kind=?, confidence=?, status=?,
               superseded_by=?, superseded_reason=?, sources=?, updated_at=?, updated_by=?
           where id=?`,
          updated.base,
          updated.title,
          updated.summary,
          updated.body,
          updated.kind,
          updated.confidence,
          updated.status,
          updated.supersededBy,
          updated.supersededReason,
          JSON.stringify(updated.sources),
          updated.updatedAt,
          JSON.stringify(updated.updatedBy),
          updated.id,
        );
        this.#recordRevision(updated.id, updated.base, 'import_update', now, actor, null, before, after);
        result.updated++;
        result.entries.push({ id: updated.id, base: updated.base, externalKey: item.externalKey, action: 'updated' });
      }
    });

    return result;
  }
}
