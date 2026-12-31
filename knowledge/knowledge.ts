import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { isRecord, oneOf, text, uuid } from '../store/core.ts';
import type { Project } from '../capabilities/contracts.ts';
import type { LaunchKnowledgeBase } from '../capabilities/agent-spec.ts';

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

// The most characters that the titles and the bodies of the active entries of a knowledge base that loads by default may count together.
// Every agent that starts in a project that mounts such a base gets all of them in its instructions, and Antigravity reads only the first
// 24,000 bytes of the rule file that carries those (see docs/knowledge.md), so every write keeps to the limit, rather than a start cutting
// what is over it without the agent knowing.
export const knowledgePreloadLimit = 4000;

// A knowledge base: shared, whether every project uses it; preload, whether it loads by default, that is, whether the instructions of every
// agent of a project that mounts it carry all its active entries (see launchBases); preloadChars, how many characters the titles and the
// bodies of its active entries count together, which is what the limit of a base that loads by default counts, for any base.
export type KnowledgeBaseSummary = {
  name: string;
  description: string;
  shared: boolean;
  preload: boolean;
  activeCount: number;
  totalCount: number;
  preloadChars: number;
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
  // The commands before which an agent must have read the entry (see commandsOf), none for most entries.
  commands: string[];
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
  commands: string[];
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

// What a save of a knowledge base gives. A save without preload keeps what the base has, and a new base loads on demand: callers written
// before preload leave it out, and their saves must not turn it off. A save without shared makes the base one for the projects that mount
// it, as it always did.
export type SaveBaseInput = {
  oldName?: unknown;
  name?: unknown;
  description?: unknown;
  shared?: unknown;
  preload?: unknown;
};

export type AddEntryInput = {
  base?: unknown;
  title?: unknown;
  summary?: unknown;
  body?: unknown;
  kind?: unknown;
  confidence?: unknown;
  commands?: unknown;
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
  commands?: unknown;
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
  commands?: unknown;
  status?: unknown;
  supersededBy?: unknown;
  supersededReason?: unknown;
  sources?: unknown;
};

// What an import did with each entry, by its externalKey. A skipped entry that the import would have created has no id.
export type ImportResult = {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  entries: {
    id?: string;
    base: string;
    externalKey: string;
    action: 'created' | 'updated' | 'unchanged' | 'skipped';
    reason?: string;
  }[];
};

// An entry of an import once importEntries checked it: has* tell whether the import gave the field at all, since an import that leaves it out
// keeps what an entry it updates has; so does one without commands or status.
type ImportItem = {
  base: string;
  externalKey: string;
  title: string;
  summary: string;
  body: string;
  kind: KnowledgeKind;
  confidence: KnowledgeConfidence;
  commands: string[] | undefined;
  status: KnowledgeStatus | undefined;
  hasSupersededBy: boolean;
  supersededBy: string | null;
  hasSupersededReason: boolean;
  supersededReason: string | null;
  sources: KnowledgeSource[];
};
type ImportOutcome = ImportResult['entries'][number];

const baseNameLimit = 60;
const descriptionLimit = 500;
const titleLimit = 200;
const summaryLimit = 500;
const bodyLimit = 50000;
const reasonLimit = 500;
const noteLimit = 500;
const externalKeyLimit = 200;
const sourceLimit = 100;
const commandsLimit = 20;
const commandLimit = 200;
const maxListLimit = 200;

type Row = Record<string, any>;

const schema = `
create table if not exists knowledge_bases(
  name text primary key,
  description text not null default '',
  shared integer not null default 0,
  preload integer not null default 0,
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
  commands text not null default '[]',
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

// The commands of an entry that a write gives as v. Each is a few words that stand next to each other in a shell command, such as deployctl
// release, and is kept single-spaced, as the words are compared. A character that ends a command is refused, since no single command has
// one inside it: whoever writes two commands in one line would otherwise wait for a match that never comes.
function commandsOf(v: unknown): string[] {
  if (!Array.isArray(v)) throw Error('运行前要看的命令必须是列表');
  const commands = v.map((command) => {
    if (typeof command !== 'string') throw Error('运行前要看的命令必须是文字');
    const words = command.trim().split(/\s+/).join(' ');
    if (!words) throw Error('运行前要看的命令不能为空');
    if (words.length > commandLimit) throw Error(`运行前要看的命令过长（最多 ${commandLimit} 个字符）`);
    if (/[;|&]/.test(words))
      throw Error(`运行前要看的命令「${words}」里不能有 ;、| 和 &：每条命令分开写，只写命令里连续出现的几个词`);
    return words;
  });
  const each = [...new Set(commands)];
  if (each.length > commandsLimit) throw Error(`运行前要看的命令过多（最多 ${commandsLimit} 条）`);
  return each;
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
    commands: e.commands,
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
    commands: JSON.parse(r.commands),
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

// A snapshot as the history keeps it. One that a release before commands recorded has none.
const recordedSnapshot = (data: string | null): KnowledgeEntrySnapshot | null =>
  data ? { commands: [], ...JSON.parse(data) } : null;

function revisionOf(r: Row): KnowledgeRevision {
  return {
    id: Number(r.id),
    entryId: r.entry_id,
    base: r.base,
    action: r.action,
    at: r.at,
    actor: JSON.parse(r.actor),
    note: r.note,
    before: recordedSnapshot(r.before_data),
    after: recordedSnapshot(r.after_data),
  };
}

// What an entry of the alias e counts toward the limit of a base that loads by default: the characters of its title and its body while it is
// active. SQLite's length counts the characters of a text.
const preloadCharsSql = `case when e.status = 'active' then length(e.title) + length(e.body) else 0 end`;

const sharedPreloadRefusal =
  '「所有项目」用的知识库不能默认加载：所有项目的 Agent 都能写它，写进去的内容会进每个会话的说明。';

function baseOf(r: Row): KnowledgeBaseSummary {
  return {
    name: r.name,
    description: r.description,
    shared: r.shared === 1,
    preload: r.preload === 1,
    activeCount: Number(r.active_count),
    totalCount: Number(r.total_count),
    preloadChars: Number(r.preload_chars),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// The most rows that a request for v of them gets: v up to maxListLimit, or fallback when it names none.
export function clampLimit(v: unknown, fallback: number): number {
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
    this.#db = openDatabase(dbPath);
    this.#now = now;
    this.#db.exec(schema);
    // A database of a release before preload has no column for it, and its bases all load on demand; the entries of one before commands
    // have none.
    this.#addColumn('knowledge_bases', 'preload', 'integer not null default 0');
    this.#addColumn('knowledge_entries', 'commands', "text not null default '[]'");
  }

  #addColumn(table: string, column: string, type: string) {
    const columns = this.#all(`pragma table_info(${table})`).map((c) => c.name);
    if (!columns.includes(column)) this.#db.exec(`alter table ${table} add column ${column} ${type}`);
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

  // The knowledge bases with name, or all of them without one, by name, with what their entries count.
  #bases(name?: string): KnowledgeBaseSummary[] {
    const rows = this.#all(
      `select b.name, b.description, b.shared, b.preload, b.created_at, b.updated_at,
              coalesce(sum(case when e.status = 'active' then 1 else 0 end), 0) as active_count,
              count(e.id) as total_count,
              coalesce(sum(${preloadCharsSql}), 0) as preload_chars
       from knowledge_bases b
       left join knowledge_entries e on e.base = b.name
       ${name === undefined ? '' : 'where b.name = ?'}
       group by b.name
       order by b.name`,
      ...(name === undefined ? [] : [name]),
    );
    return rows.map(baseOf);
  }

  listBases(): KnowledgeBaseSummary[] {
    return this.#bases();
  }

  getBase(name: unknown): KnowledgeBaseSummary {
    if (typeof name !== 'string' || !name.trim()) throw Error('知识库不存在');
    const [base] = this.#bases(name.trim());
    if (!base) throw Error('知识库不存在：' + name);
    return base;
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

  // The knowledge bases of project as the instructions of an agent that starts in it show them (see projectLaunchPrompt): each base that
  // the project can use, and for one that loads by default, all its active entries, in the order they were created, with what they count.
  launchBases(project: Pick<Project, 'knowledgeBases'> | undefined): LaunchKnowledgeBase[] {
    return this.basesForProject(project).map((b) => ({
      name: b.name,
      description: b.description,
      activeCount: b.activeCount,
      ...(b.preload && {
        preload: { entries: this.#preloadEntries(b.name), chars: b.preloadChars, limit: knowledgePreloadLimit },
      }),
    }));
  }

  // The active entries of base, in the order they were created, with what an agent reads of them.
  #preloadEntries(base: string) {
    return this.#all(
      `select id, title, body from knowledge_entries where base = ? and status = 'active' order by created_at, rowid`,
      base,
    ).map((r) => ({ id: String(r.id), title: String(r.title), body: String(r.body) }));
  }

  // Why the active entries of base are too long now, when it loads by default and their titles and bodies count more than the limit;
  // nothing otherwise. A write checks it inside its transaction, after it changed the entries, so that a refusal rolls it back.
  #preloadExcess(base: string): string | undefined {
    const { preload, preloadChars } = this.getBase(base);
    if (!preload || preloadChars <= knowledgePreloadLimit) return undefined;
    return `知识库「${base}」是默认加载的，有效条目的标题和正文合计最多 ${knowledgePreloadLimit} 字，这次改动后是 ${preloadChars} 字：先精简这一条或别的条目，或把不再需要的标记失效。`;
  }

  // Refuses the write that made the active entries of base too long (see preloadExcess).
  #keepPreloadLimit(base: string) {
    const excess = this.#preloadExcess(base);
    if (excess) throw Error(excess);
  }

  saveBase(
    input: SaveBaseInput,
    options: { onBeforeCommit?: (oldName: string | undefined, newName: string) => void } = {},
  ): KnowledgeBaseSummary {
    const name = text(input.name, baseNameLimit);
    const description = optionalLine(input.description, descriptionLimit, '知识库说明');
    const shared = Boolean(input.shared);
    if (input.preload != null && typeof input.preload !== 'boolean') throw Error('加载方式无效，应为 true 或 false');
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
        const preload = input.preload === true;
        if (shared && preload) throw Error(sharedPreloadRefusal);
        this.#run(
          'insert into knowledge_bases(name,description,shared,preload,created_at,updated_at) values(?,?,?,?,?,?)',
          name,
          description,
          shared ? 1 : 0,
          preload ? 1 : 0,
          now,
          now,
        );
        options.onBeforeCommit?.(undefined, name);
        return;
      }
      if (!this.hasBase(oldName)) throw Error('知识库不存在：' + oldName);
      if (oldName !== name && this.hasBase(name)) throw Error('已有同名的知识库：' + name);
      const preload = typeof input.preload === 'boolean' ? input.preload : this.getBase(oldName).preload;
      if (shared && preload) throw Error(sharedPreloadRefusal);
      this.#run(
        'update knowledge_bases set name=?, description=?, shared=?, preload=?, updated_at=? where name=?',
        name,
        description,
        shared ? 1 : 0,
        preload ? 1 : 0,
        now,
        oldName,
      );
      if (oldName !== name) {
        this.#run('update knowledge_entries set base=? where base=?', name, oldName);
        this.#run('update knowledge_revisions set base=? where base=?', name, oldName);
      }
      if (preload) {
        const { preloadChars } = this.getBase(name);
        if (preloadChars > knowledgePreloadLimit) {
          throw Error(
            `知识库「${name}」的有效条目的标题和正文合计 ${preloadChars} 字，超过默认加载的上限 ${knowledgePreloadLimit} 字：先精简条目或把不再需要的标记失效，再设为默认加载。`,
          );
        }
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
    const commands = input.commands === undefined ? [] : commandsOf(input.commands);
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
      commands,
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
          id,base,title,summary,body,kind,confidence,commands,status,superseded_by,superseded_reason,
          sources,external_key,created_at,created_by,updated_at,updated_by
        ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        entry.id,
        entry.base,
        entry.title,
        entry.summary,
        entry.body,
        entry.kind,
        entry.confidence,
        JSON.stringify(entry.commands),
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
      this.#keepPreloadLimit(entry.base);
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

    const commands = input.commands === undefined ? existing.commands : commandsOf(input.commands);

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
      commands,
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
         set base=?, title=?, summary=?, body=?, kind=?, confidence=?, commands=?, status=?,
             superseded_by=?, superseded_reason=?, sources=?, updated_at=?, updated_by=?
         where id=?`,
        updated.base,
        updated.title,
        updated.summary,
        updated.body,
        updated.kind,
        updated.confidence,
        JSON.stringify(updated.commands),
        updated.status,
        updated.supersededBy,
        updated.supersededReason,
        JSON.stringify(updated.sources),
        updated.updatedAt,
        JSON.stringify(updated.updatedBy),
        updated.id,
      );
      this.#recordRevision(updated.id, updated.base, 'update', now, actor, note, before, after);
      this.#keepPreloadLimit(updated.base);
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

  // The commands of the active entries, each as its words with the ID of its entry: what the machines watch for (see before-command.ts).
  watchedCommands(): { id: string; words: string[] }[] {
    return this.#all(
      `select id, commands from knowledge_entries where status = 'active' and commands <> '[]' order by created_at, rowid`,
    ).flatMap((r) =>
      (JSON.parse(r.commands) as string[]).map((command) => ({ id: String(r.id), words: command.split(' ') })),
    );
  }

  // Those of the entries ids that are active, have commands and are in one of bases.
  commandEntries(ids: string[], bases: string[]): KnowledgeEntry[] {
    const marks = (list: string[]) => list.map(() => '?').join(',');
    return this.#all(
      `select * from knowledge_entries
       where status = 'active' and commands <> '[]' and id in (${marks(ids)}) and base in (${marks(bases)})
       order by created_at, rowid`,
      ...ids,
      ...bases,
    ).map(entryOf);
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

    const prepared = rawEntries.map((raw, index): ImportItem => {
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
      const commands = raw.commands === undefined ? undefined : commandsOf(raw.commands);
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
        commands,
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
        // Each entry goes in under a savepoint of its own, so that one that would take a base that loads by default past its limit is
        // skipped alone, with why, as one that was edited since its import is.
        this.#db.exec('savepoint import_entry');
        let outcome = this.#importOne(item, actor);
        const written = outcome.action === 'created' || outcome.action === 'updated';
        const excess = written ? this.#preloadExcess(item.base) : undefined;
        if (excess) {
          this.#db.exec('rollback to import_entry');
          outcome =
            outcome.action === 'updated'
              ? { ...outcome, base: this.getEntry(outcome.id).base, action: 'skipped', reason: excess }
              : { base: item.base, externalKey: item.externalKey, action: 'skipped', reason: excess };
        }
        this.#db.exec('release import_entry');
        result[outcome.action]++;
        result.entries.push(outcome);
      }
    });

    return result;
  }

  // Imports item, which importEntries checked, as actor (see importEntries), and returns what it did with it.
  #importOne(item: ImportItem, actor: KnowledgeActor): ImportOutcome {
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
        commands: item.commands ?? [],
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
          id,base,title,summary,body,kind,confidence,commands,status,superseded_by,superseded_reason,
          sources,external_key,created_at,created_by,updated_at,updated_by
        ) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        entry.id,
        entry.base,
        entry.title,
        entry.summary,
        entry.body,
        entry.kind,
        entry.confidence,
        JSON.stringify(entry.commands),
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
      return { id: entry.id, base: entry.base, externalKey: item.externalKey, action: 'created' };
    }

    const existing = entryOf(row);
    if (existing.updatedBy.kind !== 'import') {
      return {
        id: existing.id,
        base: existing.base,
        externalKey: item.externalKey,
        action: 'skipped',
        reason: '导入后被改过，已跳过',
      };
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
      commands: item.commands ?? existing.commands,
      status: nextStatus,
      supersededBy: nextSupersededBy,
      supersededReason: nextSupersededReason,
      sources: mergedSources,
      updatedAt: now,
      updatedBy: actor,
    };
    const after = snapshotOf(updated);
    if (JSON.stringify(before) === JSON.stringify(after)) {
      return { id: existing.id, base: existing.base, externalKey: item.externalKey, action: 'unchanged' };
    }

    this.#run(
      `update knowledge_entries
       set base=?, title=?, summary=?, body=?, kind=?, confidence=?, commands=?, status=?,
           superseded_by=?, superseded_reason=?, sources=?, updated_at=?, updated_by=?
       where id=?`,
      updated.base,
      updated.title,
      updated.summary,
      updated.body,
      updated.kind,
      updated.confidence,
      JSON.stringify(updated.commands),
      updated.status,
      updated.supersededBy,
      updated.supersededReason,
      JSON.stringify(updated.sources),
      updated.updatedAt,
      JSON.stringify(updated.updatedBy),
      updated.id,
    );
    this.#recordRevision(updated.id, updated.base, 'import_update', now, actor, null, before, after);
    return { id: updated.id, base: updated.base, externalKey: item.externalKey, action: 'updated' };
  }
}
