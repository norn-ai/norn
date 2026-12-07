import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KnowledgeStore } from './knowledge.ts';
import type { KnowledgeActor } from './knowledge.ts';
import { ApiKnowledge } from './api-knowledge.ts';
import { AgentKnowledge } from './agent-knowledge.ts';
import { Store } from './core.ts';
import { normalizeProject, saveProject } from './projects.ts';
import { projectLaunchPrompt } from './agent-start.ts';
import type { App, Binding, Machine, Schedule, Topic } from './state.ts';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-knowledge-'));
  return {
    dir,
    path: path.join(dir, 'tasks.db'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const ownerActor: KnowledgeActor = { kind: 'owner' };
const topicActor: KnowledgeActor = { kind: 'topic', topicId: 't-1', title: '告警排查', chatName: '运维值班群' };
const importActor: KnowledgeActor = { kind: 'import', source: 'feishu-backfill' };

test('KnowledgeStore manages knowledge bases: create, list with counts, update, rename, and remove', () => {
  const db = tempDb();
  try {
    const ks = new KnowledgeStore(db.path);
    const created = ks.saveBase({ name: '产品研发', description: '产品与研发事实和约定', shared: false });
    assert.equal(created.name, '产品研发');
    assert.equal(created.description, '产品与研发事实和约定');
    assert.equal(created.shared, false);
    assert.equal(created.activeCount, 0);
    assert.equal(created.totalCount, 0);

    ks.saveBase({ name: '团队通用', description: '所有项目共用', shared: true });
    assert.throws(() => ks.saveBase({ name: '产品研发', description: '重复' }), /已有同名的知识库/);

    const entry = ks.addEntry(
      {
        base: '产品研发',
        title: '发布冻结窗口',
        summary: '每周五 18:00 后禁止常规上线',
        body: '周五晚间只允许紧急回滚和故障修复。',
        kind: 'convention',
        confidence: 'confirmed',
      },
      ownerActor,
    );

    const bases = ks.listBases();
    assert.deepEqual(
      bases.map((b) => [b.name, b.shared, b.activeCount, b.totalCount]),
      [
        ['产品研发', false, 1, 1],
        ['团队通用', true, 0, 0],
      ],
    );

    // Rename knowledge base and ensure entries and revisions follow.
    const renamed = ks.saveBase({ oldName: '产品研发', name: '研发知识库', description: '新说明', shared: true });
    assert.equal(renamed.name, '研发知识库');
    assert.equal(renamed.description, '新说明');
    assert.equal(renamed.shared, true);
    assert.equal(renamed.activeCount, 1);

    const readAfterRename = ks.getEntry(entry.id);
    assert.equal(readAfterRename.base, '研发知识库');
    const revs = ks.listRevisions({ entryId: entry.id });
    assert.equal(revs.length, 1);
    assert.equal(revs[0].base, '研发知识库');

    // Remove knowledge base removes its entries as well.
    ks.removeBase('研发知识库');
    assert.throws(() => ks.getEntry(entry.id), /条目不存在/);
    assert.deepEqual(
      ks.listBases().map((b) => b.name),
      ['团队通用'],
    );
    ks.close();
  } finally {
    db.cleanup();
  }
});

test('KnowledgeStore supports Chinese substring search (1, 2, and N chars), multi-word matching, and ranking', () => {
  const db = tempDb();
  try {
    const ks = new KnowledgeStore(db.path);
    ks.saveBase({ name: '服务运维', description: '运维和排障' });
    ks.saveBase({ name: '其他库', description: '无关' });

    const e1 = ks.addEntry(
      {
        base: '服务运维',
        title: '批量任务超时巡检流程',
        summary: '任务超过 30 分钟未结束时触发告警',
        body: '排查时先看队列积压，再检查下游数据库连接池。',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    const e2 = ks.addEntry(
      {
        base: '服务运维',
        title: '数据库连接池参数',
        summary: '连接池上限为 64',
        body: '如果出现批量任务超时，往往是因为连接池打满。',
        kind: 'constraint',
        confidence: 'single_source',
      },
      ownerActor,
    );
    ks.addEntry(
      {
        base: '其他库',
        title: '超时设置说明',
        summary: 'HTTP 默认超时 10 秒',
        body: '仅用于其他库测试范围过滤。',
        kind: 'fact',
      },
      ownerActor,
    );

    // 2-character Chinese substring search (trigram FTS5 would miss 2-char queries).
    const r2 = ks.searchEntries({ query: '超时', bases: ['服务运维'] });
    assert.deepEqual(
      r2.map((e) => e.id),
      [e1.id, e2.id],
    );

    // Title match ranks above body match.
    const rConn = ks.searchEntries({ query: '连接池', bases: ['服务运维'] });
    assert.deepEqual(
      rConn.map((e) => e.id),
      [e2.id, e1.id],
    );

    // Multi-word query requires all tokens.
    const rMulti = ks.searchEntries({ query: '超时 积压', bases: ['服务运维'] });
    assert.deepEqual(
      rMulti.map((e) => e.id),
      [e1.id],
    );

    // Case-insensitive ASCII substring search.
    const rAscii = ks.searchEntries({ query: 'http', bases: ['其他库'] });
    assert.equal(rAscii.length, 1);

    // Filter by kind.
    const rKind = ks.searchEntries({ query: '超时', bases: ['服务运维'], kind: 'constraint' });
    assert.deepEqual(
      rKind.map((e) => e.id),
      [e2.id],
    );

    ks.close();
  } finally {
    db.cleanup();
  }
});

test('KnowledgeStore hides superseded entries from search by default and records full revision history', () => {
  const db = tempDb();
  try {
    let clock = 1_700_000_000_000;
    const ks = new KnowledgeStore(db.path, () => (clock += 1000));
    ks.saveBase({ name: '研发', description: '' });

    const oldEntry = ks.addEntry(
      {
        base: '研发',
        title: '默认分支名称',
        summary: '仓库默认分支是 master',
        body: '所有脚本按 master 分支编写。',
        kind: 'fact',
        confidence: 'single_source',
        sources: [{ chatId: 'oc_1', chatName: '研发群', messageId: 'om_1', speaker: '张三' }],
      },
      topicActor,
    );

    const updated = ks.updateEntry(
      oldEntry.id,
      {
        confidence: 'confirmed',
        summary: '仓库默认分支是 master（已确认）',
        appendSources: [{ chatId: 'oc_1', chatName: '研发群', messageId: 'om_2', speaker: '李四' }],
        note: '李四确认了分支名',
      },
      topicActor,
    );
    assert.equal(updated.confidence, 'confirmed');
    assert.equal(updated.sources.length, 2);

    const newEntry = ks.addEntry(
      {
        base: '研发',
        title: '默认分支已迁至 main',
        summary: '仓库默认分支已改为 main',
        body: '2026 年起全部仓库统一使用 main 作为默认分支。',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );

    const superseded = ks.supersedeEntry(
      oldEntry.id,
      { supersededBy: newEntry.id, reason: '已迁移到 main 分支' },
      topicActor,
    );
    assert.equal(superseded.status, 'superseded');
    assert.equal(superseded.supersededBy, newEntry.id);
    assert.equal(superseded.supersededReason, '已迁移到 main 分支');

    // Default search excludes superseded entries.
    const defaultSearch = ks.searchEntries({ query: '默认分支', bases: ['研发'] });
    assert.deepEqual(
      defaultSearch.map((e) => e.id),
      [newEntry.id],
    );

    // Explicit includeSuperseded includes both.
    const allSearch = ks.searchEntries({ query: '默认分支', bases: ['研发'], includeSuperseded: true });
    assert.equal(allSearch.length, 2);

    // Active count only counts active entries.
    const [base] = ks.listBases();
    assert.equal(base.activeCount, 1);
    assert.equal(base.totalCount, 2);

    // Revision history records create, update, supersede in reverse chronological order.
    const revs = ks.listRevisions({ entryId: oldEntry.id });
    assert.deepEqual(
      revs.map((r) => r.action),
      ['supersede', 'update', 'create'],
    );
    assert.equal(revs[0].note, '已迁移到 main 分支');
    assert.equal(revs[1].note, '李四确认了分支名');
    assert.deepEqual(revs[2].actor, topicActor);

    ks.close();
  } finally {
    db.cleanup();
  }
});

test('KnowledgeStore batch import deduplicates by (base, externalKey) and updates instead of duplicating', () => {
  const db = tempDb();
  try {
    let clock = 1_700_000_000_000;
    const ks = new KnowledgeStore(db.path, () => (clock += 1000));
    ks.saveBase({ name: '知识库A', description: '' });
    ks.saveBase({ name: '知识库B', description: '' });

    const first = ks.importEntries(
      [
        {
          base: '知识库A',
          externalKey: 'pilot:001',
          title: '值班交接时间',
          summary: '每周一 10:00 交接',
          body: '值班同学在群里发交接单。',
          kind: 'convention',
          confidence: 'confirmed',
          sources: [{ chatName: '值班群', messageId: 'om_100', speaker: '王五' }],
        },
        {
          base: '知识库B',
          externalKey: 'pilot:001',
          title: '同键不同库',
          summary: '不同知识库可以用相同的外部键',
          body: '去重按知识库加外部键共同决定。',
          kind: 'fact',
        },
      ],
      importActor,
    );
    assert.equal(first.created, 2);
    assert.equal(first.updated, 0);
    assert.equal(first.unchanged, 0);

    // Re-importing identical content is unchanged; modified content updates existing ID.
    const second = ks.importEntries(
      [
        {
          base: '知识库A',
          externalKey: 'pilot:001',
          title: '值班交接时间',
          summary: '每周一 10:30 交接',
          body: '值班同学在群里发交接单，10:30 前完成。',
          kind: 'convention',
          confidence: 'confirmed',
          sources: [{ chatName: '值班群', messageId: 'om_100', speaker: '王五' }],
        },
        {
          base: '知识库B',
          externalKey: 'pilot:001',
          title: '同键不同库',
          summary: '不同知识库可以用相同的外部键',
          body: '去重按知识库加外部键共同决定。',
          kind: 'fact',
        },
      ],
      importActor,
    );
    assert.equal(second.created, 0);
    assert.equal(second.updated, 1);
    assert.equal(second.unchanged, 1);
    assert.equal(second.entries[0].id, first.entries[0].id);
    assert.equal(second.entries[0].action, 'updated');
    assert.equal(second.entries[1].action, 'unchanged');

    // Total entries did not grow.
    const listed = ks.listEntries({});
    assert.equal(listed.total, 2);
    const updatedEntry = ks.getEntry(first.entries[0].id);
    assert.equal(updatedEntry.summary, '每周一 10:30 交接');

    // Revision history shows import_create and import_update.
    const revs = ks.listRevisions({ entryId: first.entries[0].id });
    assert.deepEqual(
      revs.map((r) => r.action),
      ['import_update', 'import_create'],
    );

    ks.close();
  } finally {
    db.cleanup();
  }
});

test('normalizeProject validates knowledgeBases against known names and omits empty list', () => {
  const empty = normalizeProject({ name: 'demo', repos: [] }, { projects: [], skills: [] }, undefined, [
    '产品',
    '团队',
  ]);
  assert.equal(empty.knowledgeBases, undefined);

  const mounted = normalizeProject(
    { name: 'demo', repos: [], knowledgeBases: ['产品', '产品', '团队'] },
    { projects: [], skills: [] },
    undefined,
    ['产品', '团队'],
  );
  assert.deepEqual(mounted.knowledgeBases, ['产品', '团队']);

  assert.throws(
    () =>
      normalizeProject(
        { name: 'demo', repos: [], knowledgeBases: ['不存在'] },
        { projects: [], skills: [] },
        undefined,
        ['产品'],
      ),
    /知识库不存在：不存在/,
  );
});

test('projectLaunchPrompt includes accessible knowledge bases with active counts and omits section when none', () => {
  const project = {
    id: 'p1',
    name: 'demo',
    description: '',
    prompt: '补充规则。',
    repos: [],
    skills: [],
    workMode: 'isolated' as const,
  };

  assert.equal(projectLaunchPrompt(project, undefined, []), '补充规则。');
  assert.equal(projectLaunchPrompt(undefined, undefined, []), undefined);

  const withKb = projectLaunchPrompt(project, undefined, [
    { name: '产品研发', description: '产品与研发约定', activeCount: 12 },
    { name: '团队通用', description: '', activeCount: 3 },
  ]);
  assert.ok(withKb);
  assert.match(withKb, /bridge-knowledge search/);
  assert.match(withKb, /产品研发（12 条有效条目）：产品与研发约定/);
  assert.match(withKb, /团队通用（3 条有效条目）/);
  assert.ok(withKb.endsWith('补充规则。'));

  // Works even when no project matched (e.g., direct chat with shared knowledge bases).
  const sharedOnly = projectLaunchPrompt(undefined, undefined, [
    { name: '团队通用', description: '所有项目共用', activeCount: 5 },
  ]);
  assert.ok(sharedOnly);
  assert.match(sharedOnly, /团队通用（5 条有效条目）：所有项目共用/);
});

test('ApiKnowledge blocks removing a mounted knowledge base and updates project references on rename', () => {
  const db = tempDb();
  try {
    const store = new Store(db.dir);
    const ks = new KnowledgeStore(db.path);
    const api = new ApiKnowledge(store, ks);

    api.saveBase({ name: '产品知识', description: '说明', shared: false });
    const project = saveProject(store, { name: '主项目', repos: [], knowledgeBases: ['产品知识'] }, ks.baseNames());

    assert.throws(() => api.removeBase({ name: '产品知识' }), /请先从项目「主项目」移除这个知识库/);

    // Renaming updates the project's mounted list automatically.
    api.saveBase({ oldName: '产品知识', name: '产品研发库', description: '新说明', shared: false });
    assert.deepEqual(store.data.projects.find((p) => p.id === project.id)?.knowledgeBases, ['产品研发库']);

    // Unmount from project, then removal succeeds.
    saveProject(store, { id: project.id, name: '主项目', repos: [], knowledgeBases: [] }, ks.baseNames());
    assert.deepEqual(api.removeBase({ name: '产品研发库' }), { ok: true });
    assert.deepEqual(api.listBases().bases, []);

    ks.close();
  } finally {
    db.cleanup();
  }
});

test('ApiKnowledge supports entry CRUD, supersede, revisions, and batch import', () => {
  const db = tempDb();
  try {
    const store = new Store(db.dir);
    const ks = new KnowledgeStore(db.path);
    const api = new ApiKnowledge(store, ks);

    api.saveBase({ name: '运维', description: '告警与排障', shared: false });
    const { entry } = api.saveEntry({
      base: '运维',
      title: '告警静默规则',
      summary: '维护窗口期间需要提前配置静默',
      body: '在告警平台里按服务名配置 30 分钟静默。',
      kind: 'convention',
    });

    const listed = api.listEntries(new URLSearchParams('base=运维&kind=convention&status=active'));
    assert.equal(listed.total, 1);
    assert.equal(listed.entries[0].id, entry.id);

    const read = api.readEntry(entry.id);
    assert.equal(read.entry.body, '在告警平台里按服务名配置 30 分钟静默。');
    assert.equal(read.revisions.length, 1);

    const { entry: replacement } = api.saveEntry({
      base: '运维',
      title: '新版告警静默规则',
      summary: '改由脚本自动配置静默',
      body: '发布脚本会自动设置和取消静默。',
      kind: 'convention',
    });

    const { entry: superseded } = api.supersedeEntry({
      id: entry.id,
      supersededBy: replacement.id,
      reason: '已改为自动静默',
    });
    assert.equal(superseded.status, 'superseded');
    assert.equal(superseded.supersededBy, replacement.id);

    const imported = api.importEntries({
      source: 'pilot-v1',
      entries: [
        {
          base: '运维',
          externalKey: 'k-1',
          title: '负责人清单',
          summary: '数据库连接池由张三负责',
          body: '紧急问题优先联系张三。',
          kind: 'owner',
        },
      ],
    });
    assert.equal(imported.created, 1);

    const revisions = api.listRevisions(new URLSearchParams('base=运维'));
    assert.ok(revisions.revisions.length >= 4);

    assert.deepEqual(api.removeEntry({ id: replacement.id }), { ok: true });
    assert.throws(() => api.readEntry(replacement.id), /条目不存在/);

    ks.close();
  } finally {
    db.cleanup();
  }
});

function agentFixture() {
  const db = tempDb();
  const store = new Store(db.dir);
  const ks = new KnowledgeStore(db.path);
  const machine: Machine = { id: 'm1', name: 'worker-a', enabled: true };
  const app: App = {
    id: 'a1',
    name: '助手',
    appId: 'cli_a',
    appSecret: 'sec',
    domain: 'feishu',
    allowedUsers: ['ou_owner'],
    enabled: true,
    verifiedAt: 1,
  };
  const project = saveProject(store, { name: '研发项目', repos: [], knowledgeBases: ['产品库'] }, [
    '产品库',
    '私密库',
    '公共库',
  ]);
  const binding: Binding = {
    id: 'b1',
    name: '研发群',
    appId: app.id,
    chatId: 'oc_group1',
    chatType: 'group',
    requireMention: true,
    enabled: true,
    defaultProjectId: project.id,
  };
  store.data.machines.push(machine);
  store.data.apps.push(app);
  store.data.bindings.push(binding);

  ks.saveBase({ name: '产品库', description: '项目挂载的库', shared: false });
  ks.saveBase({ name: '私密库', description: '其他项目的库', shared: false });
  ks.saveBase({ name: '公共库', description: '所有项目共用', shared: true });

  const topic: Topic = {
    id: 't1',
    bindingId: binding.id,
    appId: app.id,
    chatId: binding.chatId,
    rootId: 'om_root',
    machineId: machine.id,
    agent: 'pane-topic',
    agentName: 'agent-1',
    title: '排查发布问题',
    state: 'ready',
    error: '',
    messageIds: ['om_root', 'om_latest'],
    replySeq: 0,
    reactions: [],
    cards: [],
    createdAt: 1000,
    projectId: project.id,
    task: { messageId: 'om_root', content: '查一下发布问题' },
    opener: { id: 'ou_zhang', name: '张三', owner: false },
  };
  store.data.topics.push(topic);

  const schedule: Schedule = {
    id: 's1',
    bindingId: binding.id,
    mode: 'run',
    trigger: 'message',
    task: '巡检告警',
    paused: false,
    createdBy: { api: true },
    createdAt: 1000,
    handledUntil: 1000,
    count: 1,
    runs: [{ due: 1000, at: 1000, outcome: 'running', n: 1 }],
    active: {
      n: 1,
      due: 1000,
      at: 1000,
      startedAt: 1000,
      state: 'running',
      machineId: machine.id,
      agent: 'pane-schedule',
      agentName: 'schedule-s1-1',
      agentConfigId: 'c1',
      projectId: project.id,
      triggerMessages: [{ messageId: 'om_alert_1', senderId: 'bot_1', senderName: '告警机器人' }],
    },
  };
  store.data.schedules.push(schedule);

  const handler = new AgentKnowledge(store, ks, {
    callerAgent: (m, req, command) => {
      if (typeof req.agent !== 'string' || !req.agent)
        throw Error(`缺少 Agent 的引用：${command} 要由运行时里的 Agent 运行`);
      if (!m.enabled) throw Error(`Bridge 已断开机器 ${m.name} 的桥接`);
      return req.agent;
    },
    resolveTopic: async (m, agent) =>
      store.data.topics.find((t) => t.machineId === m.id && t.agent === agent && t.state === 'ready'),
    resolveSchedule: (m, agent) =>
      store.data.schedules.find((s) => s.active?.machineId === m.id && s.active.agent === agent),
  });

  return { db, store, ks, machine, project, binding, topic, schedule, handler };
}

test('AgentKnowledge restricts access to mounted and shared bases and rejects non-topic/non-schedule callers', async () => {
  const f = agentFixture();
  try {
    // Non-topic / non-schedule caller is rejected.
    await assert.rejects(
      () => f.handler.call(f.machine, 'bases', { agent: 'pane-unknown' }),
      /不属于任何进行中的飞书话题或自动化任务运行/,
    );

    // Topic caller sees mounted + shared bases, not unmounted base.
    const { bases } = (await f.handler.call(f.machine, 'bases', { agent: 'pane-topic' })) as {
      bases: { name: string }[];
    };
    assert.deepEqual(
      bases.map((b) => b.name),
      ['产品库', '公共库'],
    );

    // Cannot write to unmounted base.
    await assert.rejects(
      () =>
        f.handler.call(f.machine, 'add', {
          agent: 'pane-topic',
          base: '私密库',
          title: '越权',
          summary: '不能写入',
          body: '正文',
          kind: 'fact',
        }),
      /当前项目不能访问知识库「私密库」/,
    );

    // Cannot read an entry in an unmounted base.
    const secret = f.ks.addEntry(
      { base: '私密库', title: '机密', summary: '仅私密库可见', body: '内容', kind: 'fact' },
      ownerActor,
    );
    await assert.rejects(
      () => f.handler.call(f.machine, 'read', { agent: 'pane-topic', id: secret.id }),
      /当前项目不能访问知识库「私密库」/,
    );
  } finally {
    f.ks.close();
    f.db.cleanup();
  }
});

test('AgentKnowledge attaches automatic source for topic and schedule run writes plus extra messageIds', async () => {
  const f = agentFixture();
  try {
    const topicRes = (await f.handler.call(f.machine, 'add', {
      agent: 'pane-topic',
      base: '产品库',
      title: '发布前检查项',
      summary: '发布前必须确认配置已同步',
      body: '在群里确认过每次发布前都要核对配置表。',
      kind: 'convention',
      messageIds: ['om_extra_9'],
    })) as {
      entry: {
        id: string;
        sources: { chatId?: string; chatName?: string; messageId?: string; speaker?: string }[];
        createdBy: KnowledgeActor;
      };
    };

    assert.equal(topicRes.entry.createdBy.kind, 'topic');
    assert.equal(topicRes.entry.sources.length, 2);
    assert.equal(topicRes.entry.sources[0].chatId, 'oc_group1');
    assert.equal(topicRes.entry.sources[0].chatName, '研发群');
    assert.equal(topicRes.entry.sources[0].messageId, 'om_latest');
    assert.equal(topicRes.entry.sources[0].speaker, '张三');
    assert.equal(topicRes.entry.sources[1].messageId, 'om_extra_9');

    const scheduleRes = (await f.handler.call(f.machine, 'add', {
      agent: 'pane-schedule',
      base: '公共库',
      title: '告警阈值说明',
      summary: '错误率超过 1% 会触发告警',
      body: '巡检任务在群里收到告警机器人消息时确认。',
      kind: 'fact',
    })) as {
      entry: {
        id: string;
        sources: { chatId?: string; chatName?: string; messageId?: string; speaker?: string }[];
        createdBy: KnowledgeActor;
      };
    };

    assert.equal(scheduleRes.entry.createdBy.kind, 'schedule');
    assert.equal(scheduleRes.entry.sources[0].chatId, 'oc_group1');
    assert.equal(scheduleRes.entry.sources[0].chatName, '研发群');
    assert.equal(scheduleRes.entry.sources[0].messageId, 'om_alert_1');
    assert.equal(scheduleRes.entry.sources[0].speaker, '告警机器人');

    // Supersede works across accessible bases and hides old entry from default search.
    await f.handler.call(f.machine, 'supersede', {
      agent: 'pane-topic',
      id: topicRes.entry.id,
      supersededBy: scheduleRes.entry.id,
      reason: '改为自动化检查',
    });
    const searched = (await f.handler.call(f.machine, 'search', {
      agent: 'pane-topic',
      query: '发布前',
    })) as { entries: { id: string }[] };
    assert.equal(searched.entries.length, 0);

    const history = (await f.handler.call(f.machine, 'history', {
      agent: 'pane-topic',
      id: topicRes.entry.id,
    })) as { revisions: { action: string }[] };
    assert.deepEqual(
      history.revisions.map((r) => r.action),
      ['supersede', 'create'],
    );
  } finally {
    f.ks.close();
    f.db.cleanup();
  }
});
