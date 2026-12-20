import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { KnowledgeStore } from './knowledge.ts';
import type { KnowledgeActor } from './knowledge.ts';
import { ApiKnowledge } from './api-knowledge.ts';
import { AgentKnowledge } from './agent-knowledge.ts';
import { Store } from '../server/storage.ts';
import { normalizeProject, saveProject } from '../capabilities/projects.ts';
import { AgentSpecs, projectLaunchPrompt } from '../capabilities/agent-spec.ts';
import { launchMethods } from '../runtimes/herdr/launch.ts';
import { PolledRuntimes } from '../machines/polled-runtime.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { Commands, identify } from '../capabilities/commands.ts';
import { fakeRuntimes } from '../testing/fake-runtime.ts';
import { machineRuntime } from '../machines/machine-runtime.ts';
import { agentTasksOf, commandsOf, daily, refOf, scheduleFixture } from '../testing/fixtures.ts';
import type { App, Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Schedule } from '../schedules/contracts.ts';
import type { Topic } from '../topics/contracts.ts';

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
        confidence: 'confirmed',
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

test("KnowledgeStore.listEntries reports each entry's body length so callers can judge length without reading the body", () => {
  const db = tempDb();
  try {
    const ks = new KnowledgeStore(db.path);
    ks.saveBase({ name: '研发', description: '' });
    const entry = ks.addEntry(
      {
        base: '研发',
        title: '发布流程',
        summary: '发布前确认配置',
        body: '发布前需要核对配置表，确认无误后再执行发布脚本。',
        kind: 'convention',
        confidence: 'confirmed',
      },
      ownerActor,
    );

    const { entries } = ks.listEntries({});
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, entry.id);
    assert.equal(entries[0].bodyLength, entry.body.length);
    assert.equal('body' in entries[0], false);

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

test('KnowledgeStore batch import deduplicates globally by externalKey, moves across bases, skips edited entries, merges sources, preserves status, and validates supersededBy', () => {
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
          base: '知识库A',
          externalKey: 'pilot:002',
          title: '待迁移条目',
          summary: '初始放在 A',
          body: '后续会移到 B。',
          kind: 'fact',
          confidence: 'single_source',
        },
      ],
      importActor,
    );
    assert.equal(first.created, 2);
    assert.equal(first.updated, 0);
    assert.equal(first.unchanged, 0);
    assert.equal(first.skipped, 0);

    // Moving pilot:002 to 知识库B moves the existing entry instead of creating a duplicate, and merges sources.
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
          sources: [{ chatName: '值班群', messageId: 'om_101', speaker: '赵六' }],
        },
        {
          base: '知识库B',
          externalKey: 'pilot:002',
          title: '待迁移条目',
          summary: '已移到 B',
          body: '现在属于知识库B。',
          kind: 'fact',
          confidence: 'confirmed',
        },
      ],
      importActor,
    );
    assert.equal(second.created, 0);
    assert.equal(second.updated, 2);
    assert.equal(second.skipped, 0);
    assert.equal(second.entries[0].id, first.entries[0].id);
    assert.equal(second.entries[1].id, first.entries[1].id);
    assert.equal(ks.listEntries({}).total, 2);
    // Sources were merged, not replaced.
    const movedOrUpdated = ks.getEntry(first.entries[0].id);
    assert.equal(movedOrUpdated.sources.length, 2);
    assert.equal(ks.getEntry(first.entries[1].id).base, '知识库B');

    // Import explicitly marks pilot:002 superseded; subsequent import without status must NOT reactivate it.
    const sup = ks.importEntries(
      [
        {
          base: '知识库B',
          externalKey: 'pilot:002',
          title: '待迁移条目',
          summary: '已移到 B',
          body: '现在属于知识库B。',
          kind: 'fact',
          confidence: 'confirmed',
          status: 'superseded',
          supersededBy: first.entries[0].id,
          supersededReason: '由 pilot:001 替代',
        },
      ],
      importActor,
    );
    assert.equal(sup.updated, 1);
    assert.equal(ks.getEntry(first.entries[1].id).status, 'superseded');

    const keepStatus = ks.importEntries(
      [
        {
          base: '知识库B',
          externalKey: 'pilot:002',
          title: '待迁移条目',
          summary: '更新摘要但未传 status',
          body: '现在属于知识库B。',
          kind: 'fact',
          confidence: 'confirmed',
        },
      ],
      importActor,
    );
    assert.equal(keepStatus.updated, 1);
    assert.equal(ks.getEntry(first.entries[1].id).status, 'superseded');
    assert.equal(ks.getEntry(first.entries[1].id).supersededBy, first.entries[0].id);

    // Once modified by an agent or owner, re-import skips it with an explicit reason.
    ks.updateEntry(first.entries[0].id, { summary: 'Agent 修正后的摘要' }, topicActor);
    const skippedRes = ks.importEntries(
      [
        {
          base: '知识库A',
          externalKey: 'pilot:001',
          title: '值班交接时间',
          summary: '回灌旧摘要',
          body: '不应覆盖 Agent 的改动。',
          kind: 'convention',
          confidence: 'confirmed',
        },
      ],
      importActor,
    );
    assert.equal(skippedRes.skipped, 1);
    assert.equal(skippedRes.updated, 0);
    assert.equal(skippedRes.entries[0].action, 'skipped');
    assert.match(skippedRes.entries[0].reason ?? '', /导入后被改过，已跳过/);
    assert.equal(ks.getEntry(first.entries[0].id).summary, 'Agent 修正后的摘要');

    // Invalid supersededBy (missing target or self-reference) is rejected.
    assert.throws(
      () =>
        ks.importEntries(
          [
            {
              base: '知识库B',
              externalKey: 'pilot:003',
              title: '坏引用',
              summary: '指向不存在条目',
              body: '正文',
              kind: 'fact',
              confidence: 'confirmed',
              status: 'superseded',
              supersededBy: 'non-existent-id',
              supersededReason: '测试',
            },
          ],
          importActor,
        ),
      /条目不存在/,
    );
    assert.throws(
      () =>
        ks.importEntries(
          [
            {
              base: '知识库B',
              externalKey: 'pilot:002',
              title: '自指',
              summary: '不能指向自己',
              body: '正文',
              kind: 'fact',
              confidence: 'confirmed',
              status: 'superseded',
              supersededBy: first.entries[1].id,
              supersededReason: '测试',
            },
          ],
          importActor,
        ),
      /取代条目不能指向自己/,
    );

    // Over 2000 entries rejected.
    const tooMany = Array.from({ length: 2001 }, (_, i) => ({
      base: '知识库A',
      externalKey: `bulk:${i}`,
      title: 't',
      summary: 's',
      body: 'b',
      kind: 'fact',
      confidence: 'single_source',
    }));
    assert.throws(() => ks.importEntries(tooMany, importActor), /单次最多导入 2000 条/);

    ks.close();
  } finally {
    db.cleanup();
  }
});

test('KnowledgeStore clears dangling supersededBy on delete, keeps revisions on removeBase, requires explicit confidence, and handles non-ASCII search', () => {
  const db = tempDb();
  try {
    const ks = new KnowledgeStore(db.path);
    ks.saveBase({ name: '研发', description: '' });

    // addEntry requires explicit confidence (no default).
    assert.throws(
      () => ks.addEntry({ base: '研发', title: '无置信度', summary: '应报错', body: '正文', kind: 'fact' }, ownerActor),
      /可信度/,
    );

    // Non-ASCII uppercase characters (e.g. Émile) match themselves instead of being broken by JS lowercasing.
    const accent = ks.addEntry(
      {
        base: '研发',
        title: 'Émile 接口规范',
        summary: '含重音字符',
        body: '用于验证搜索',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    assert.deepEqual(
      ks.searchEntries({ query: 'Émile', bases: ['研发'] }).map((e) => e.id),
      [accent.id],
    );

    // Deleting an entry clears supersededBy on referencing entries while keeping status/reason and recording revisions.
    const oldE = ks.addEntry(
      { base: '研发', title: '旧规则', summary: '旧', body: '旧正文', kind: 'convention', confidence: 'confirmed' },
      ownerActor,
    );
    const newE = ks.addEntry(
      { base: '研发', title: '新规则', summary: '新', body: '新正文', kind: 'convention', confidence: 'confirmed' },
      ownerActor,
    );
    ks.supersedeEntry(oldE.id, { supersededBy: newE.id, reason: '规则升级' }, ownerActor);
    ks.removeEntry(newE.id, ownerActor);

    const oldAfter = ks.getEntry(oldE.id);
    assert.equal(oldAfter.status, 'superseded');
    assert.equal(oldAfter.supersededReason, '规则升级');
    assert.equal(oldAfter.supersededBy, null);
    const oldRevs = ks.listRevisions({ entryId: oldE.id });
    assert.equal(oldRevs[0].action, 'update');
    assert.match(oldRevs[0].note ?? '', new RegExp(newE.id));
    const delRevs = ks.listRevisions({ entryId: newE.id });
    assert.equal(delRevs[0].action, 'delete');
    assert.match(delRevs[0].note ?? '', new RegExp(oldE.id));

    // removeBase preserves existing revisions and records a delete revision for the base.
    ks.removeBase('研发', ownerActor);
    const remainingRevs = ks.listRevisions({ base: '研发' });
    assert.ok(remainingRevs.length >= 2);
    assert.equal(remainingRevs[0].action, 'delete');
    assert.equal(remainingRevs[0].entryId, 'base:研发');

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
  assert.match(withKb, /norn knowledge search/);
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
    const api = new ApiKnowledge(store.knowledge, ks);

    api.saveBase({ name: '产品知识', description: '说明', shared: false });
    const project = saveProject(
      store.capabilities,
      { name: '主项目', repos: [], knowledgeBases: ['产品知识'] },
      ks.baseNames(),
    );

    assert.throws(() => api.removeBase({ name: '产品知识' }), /请先从项目「主项目」移除这个知识库/);

    // Renaming updates the project's mounted list automatically.
    api.saveBase({ oldName: '产品知识', name: '产品研发库', description: '新说明', shared: false });
    assert.deepEqual(store.data.projects.find((p) => p.id === project.id)?.knowledgeBases, ['产品研发库']);

    // If store.save fails during rename, SQLite and in-memory project state both roll back atomically.
    const originalSave = store.save.bind(store);
    store.save = () => {
      throw Error('磁盘已满');
    };
    assert.throws(
      () => api.saveBase({ oldName: '产品研发库', name: '不会落盘的名', description: '失败测试', shared: false }),
      /磁盘已满/,
    );
    store.save = originalSave;
    assert.equal(ks.hasBase('产品研发库'), true);
    assert.equal(ks.hasBase('不会落盘的名'), false);
    assert.deepEqual(store.data.projects.find((p) => p.id === project.id)?.knowledgeBases, ['产品研发库']);

    // Unmount from project, then removal succeeds.
    saveProject(store.capabilities, { id: project.id, name: '主项目', repos: [], knowledgeBases: [] }, ks.baseNames());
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
    const api = new ApiKnowledge(store.knowledge, ks);

    api.saveBase({ name: '运维', description: '告警与排障', shared: false });
    const { entry } = api.saveEntry({
      base: '运维',
      title: '告警静默规则',
      summary: '维护窗口期间需要提前配置静默',
      body: '在告警平台里按服务名配置 30 分钟静默。',
      kind: 'convention',
      confidence: 'confirmed',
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
      confidence: 'confirmed',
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
  const project = saveProject(store.capabilities, { name: '研发项目', repos: [], knowledgeBases: ['产品库'] }, [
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
    title: '排查发布问题',
    state: 'open',
    session: 't1',
    error: '',
    messageIds: ['om_root', 'om_latest'],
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
      machineId: machine.id,
      agentConfigId: 'c1',
      projectId: project.id,
      session: 'session-s1-1',
      triggerMessages: [
        { messageId: 'om_alert_1', senderId: 'bot_1', senderName: '告警机器人', createTime: 1700000123000 },
      ],
    },
  };
  store.data.schedules.push(schedule);

  // The session of the topic holds the agent pane-topic, and the session of the run of s1 the agent pane-schedule, made up here as the
  // topics and the schedules would find them; no session holds any other agent.
  const topicSession = { session: 't1', labels: { madeUp: 'topic' } },
    runSession = { session: 'session-s1-1', labels: { madeUp: 'run' } };
  const sessions = {
    caller: (machineId: string, ref: string) => {
      if (machineId === machine.id && ref === 'pane-topic') return topicSession;
      if (machineId === machine.id && ref === 'pane-schedule') return runSession;
      return { agent: { machine: machineId, ref } };
    },
  };
  // Where those agents work, as the topics and the schedules give it for the records here (see Topics.placeOf and Schedules.runPlaceOf),
  // read at each call, so that a test that changes a record changes what the agent is.
  const handler = new AgentKnowledge(store.knowledge, ks, {
    topics: {
      placeOf: (caller) =>
        caller.labels === topicSession.labels
          ? {
              topic: topic.id,
              title: topic.title,
              ...(topic.projectId && { project: topic.projectId }),
              chatId: binding.chatId,
              chatName: binding.name,
              ...(topic.opener && { opener: topic.opener }),
              messageTime: (messageId) => (messageId === 'om_known_msg' ? 1700000555000 : undefined),
            }
          : undefined,
    },
    runs: {
      runPlaceOf: (caller) =>
        caller.labels === runSession.labels
          ? {
              schedule: schedule.id,
              run: schedule.active!.n,
              project: schedule.active!.projectId!,
              chatId: binding.chatId,
              chatName: binding.name,
              messageTime: (messageId) =>
                schedule.active!.triggerMessages?.find((m) => m.messageId === messageId)?.createTime,
            }
          : undefined,
    },
    asks: { placeOf: () => undefined },
  });
  // Registered as server.ts registers it: run(op, body) is a request of norn knowledge that the client of the machine passed on.
  const commands = new Commands({ sessions });
  handler.register(commands);
  const run = (op: string, body: unknown) => commands.run(machine, 'knowledge', op, body);

  return { db, store, ks, machine, project, binding, topic, schedule, run };
}

test('AgentKnowledge enforces access control without leaking base names or cross-base history', async () => {
  const f = agentFixture();
  try {
    // A caller that no session holds is rejected.
    await assert.rejects(() => f.run('bases', { agent: 'pane-unknown' }), /这个 Agent 不属于 Bridge 的任何会话/);

    // Topic caller sees mounted + shared bases, not unmounted base.
    const { bases } = (await f.run('bases', { agent: 'pane-topic' })) as {
      bases: { name: string }[];
    };
    assert.deepEqual(
      bases.map((b) => b.name),
      ['产品库', '公共库'],
    );

    // Cannot write or search unmounted or nonexistent base (same error, no enumeration).
    await assert.rejects(
      () =>
        f.run('add', {
          agent: 'pane-topic',
          base: '私密库',
          title: '越权',
          summary: '不能写入',
          body: '正文',
          kind: 'fact',
          confidence: 'single_source',
        }),
      /当前项目不能访问知识库「私密库」/,
    );
    await assert.rejects(
      () => f.run('search', { agent: 'pane-topic', query: '机密', base: '私密库' }),
      /当前项目不能访问知识库「私密库」/,
    );
    await assert.rejects(
      () => f.run('search', { agent: 'pane-topic', query: '机密', base: '不存在的库' }),
      /当前项目不能访问知识库「不存在的库」/,
    );

    // Entry in unmounted base: read, update, supersede, history all refuse WITHOUT leaking base name.
    const secret = f.ks.addEntry(
      {
        base: '私密库',
        title: '机密',
        summary: '仅私密库可见',
        body: '私密正文',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    for (const [op, body] of [
      ['read', { agent: 'pane-topic', id: secret.id }],
      ['update', { agent: 'pane-topic', id: secret.id, summary: '改' }],
      ['supersede', { agent: 'pane-topic', id: secret.id, reason: '改' }],
      ['history', { agent: 'pane-topic', id: secret.id }],
    ] as const) {
      await assert.rejects(
        () => f.run(op, body),
        (e: Error) => e.message === '当前项目不能访问这个条目' && !e.message.includes('私密库'),
      );
    }

    // supersede --by pointing to an unmounted base entry refuses without leaking base name.
    const visible = f.ks.addEntry(
      { base: '产品库', title: '公开条目', summary: '公开', body: '公开正文', kind: 'fact', confidence: 'confirmed' },
      ownerActor,
    );
    await assert.rejects(
      () =>
        f.run('supersede', {
          agent: 'pane-topic',
          id: visible.id,
          supersededBy: secret.id,
          reason: '尝试跨库引用',
        }),
      (e: Error) => e.message === '当前项目不能访问这个条目' && !e.message.includes('私密库'),
    );

    // Entry moved from unmounted base to mounted base: history redacts snapshots from the unmounted base.
    f.ks.updateEntry(secret.id, { base: '产品库', body: '脱敏后公开正文' }, ownerActor);
    const movedHist = (await f.run('history', { agent: 'pane-topic', id: secret.id })) as {
      revisions: { base: string; before: { body?: string } | null; after: { body?: string } | null }[];
    };
    assert.equal(movedHist.revisions.length, 2);
    // Latest revision (move from 私密库 -> 产品库): before snapshot was in 私密库 so it must be redacted, after is visible.
    assert.equal(movedHist.revisions[0].before, null);
    assert.equal(movedHist.revisions[0].after?.body, '脱敏后公开正文');
    // Earlier create revision in 私密库: both snapshots redacted and base name hidden.
    assert.equal(movedHist.revisions[1].after, null);
    assert.equal(movedHist.revisions[1].base, '');

    // Topic with no project or deleted project only sees shared bases.
    f.topic.projectId = undefined;
    const noProj = (await f.run('bases', { agent: 'pane-topic' })) as { bases: { name: string }[] };
    assert.deepEqual(
      noProj.bases.map((b) => b.name),
      ['公共库'],
    );
    f.topic.projectId = 'deleted-project-id';
    const delProj = (await f.run('bases', { agent: 'pane-topic' })) as {
      bases: { name: string }[];
    };
    assert.deepEqual(
      delProj.bases.map((b) => b.name),
      ['公共库'],
    );
  } finally {
    f.ks.close();
    f.db.cleanup();
  }
});

test('AgentKnowledge list enumerates entries without a query, restricted to the same bases as search', async () => {
  const f = agentFixture();
  try {
    // One entry in each of the three bases; 私密库 is not mounted on f.project and is not shared,
    // so it must never appear in a topic agent's list, exactly like it cannot be searched or read.
    const inMounted = f.ks.addEntry(
      {
        base: '产品库',
        title: '发布流程',
        summary: '发布前确认配置',
        body: '核对配置表。',
        kind: 'convention',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    const inShared = f.ks.addEntry(
      {
        base: '公共库',
        title: '通用命名规范',
        summary: '变量用小驼峰',
        body: '变量名用小驼峰，常量全大写。',
        kind: 'convention',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    f.ks.addEntry(
      {
        base: '私密库',
        title: '机密条目',
        summary: '仅私密库可见',
        body: '私密正文。',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );

    const { entries, total } = (await f.run('list', { agent: 'pane-topic' })) as {
      entries: { id: string; base: string; bodyLength: number }[];
      total: number;
    };
    assert.equal(total, 2);
    assert.deepEqual(entries.map((e) => e.id).sort(), [inMounted.id, inShared.id].sort());
    const mountedEntry = entries.find((e) => e.id === inMounted.id)!;
    assert.equal(mountedEntry.bodyLength, '核对配置表。'.length);

    // --base restricted to an unmounted base refuses with the same message as search, without enumerating it.
    await assert.rejects(
      () => f.run('list', { agent: 'pane-topic', base: '私密库' }),
      /当前项目不能访问知识库「私密库」/,
    );

    // --kind filters, same as search.
    const factOnly = (await f.run('list', { agent: 'pane-topic', kind: 'fact' })) as {
      entries: { id: string }[];
    };
    assert.deepEqual(factOnly.entries, []);
  } finally {
    f.ks.close();
    f.db.cleanup();
  }
});

test('AgentKnowledge records accurate topic/schedule sources and message timestamps without write-time spoofing', async () => {
  const f = agentFixture();
  try {
    const topicRes = (await f.run('add', {
      agent: 'pane-topic',
      base: '产品库',
      title: '发布前检查项',
      summary: '发布前必须确认配置已同步',
      body: '在群里确认过每次发布前都要核对配置表。',
      kind: 'convention',
      confidence: 'single_source',
      messageIds: ['om_known_msg', 'om_unknown_msg'],
    })) as {
      entry: {
        id: string;
        sources: {
          chatId?: string;
          chatName?: string;
          topicId?: string;
          topicTitle?: string;
          opener?: string;
          openerId?: string;
          messageId?: string;
          speaker?: string;
          at?: number;
        }[];
        createdBy: KnowledgeActor;
      };
    };

    assert.equal(topicRes.entry.createdBy.kind, 'topic');
    assert.equal(topicRes.entry.sources.length, 3);
    // Automatic topic source: chat + topic + opener (NOT speaker, NOT messageId, NOT write-time at).
    assert.equal(topicRes.entry.sources[0].chatId, 'oc_group1');
    assert.equal(topicRes.entry.sources[0].chatName, '研发群');
    assert.equal(topicRes.entry.sources[0].topicId, 't1');
    assert.equal(topicRes.entry.sources[0].topicTitle, '排查发布问题');
    assert.equal(topicRes.entry.sources[0].opener, '张三');
    assert.equal(topicRes.entry.sources[0].openerId, 'ou_zhang');
    assert.equal(topicRes.entry.sources[0].speaker, undefined);
    assert.equal(topicRes.entry.sources[0].messageId, undefined);
    assert.equal(topicRes.entry.sources[0].at, undefined);
    // Explicit message with resolvable timestamp gets real message time; unknown message omits at.
    assert.equal(topicRes.entry.sources[1].messageId, 'om_known_msg');
    assert.equal(topicRes.entry.sources[1].at, 1700000555000);
    assert.equal(topicRes.entry.sources[2].messageId, 'om_unknown_msg');
    assert.equal(topicRes.entry.sources[2].at, undefined);

    // Schedule run: auto source records schedule + run + chat ONLY (does not dump all triggerMessages).
    const scheduleRes = (await f.run('add', {
      agent: 'pane-schedule',
      base: '公共库',
      title: '告警阈值说明',
      summary: '错误率超过 1% 会触发告警',
      body: '巡检任务确认。',
      kind: 'fact',
      confidence: 'confirmed',
      messageIds: ['om_alert_1'],
    })) as {
      entry: {
        id: string;
        sources: {
          chatId?: string;
          chatName?: string;
          scheduleId?: string;
          scheduleRun?: number;
          messageId?: string;
          at?: number;
        }[];
        createdBy: KnowledgeActor;
      };
    };

    assert.equal(scheduleRes.entry.createdBy.kind, 'schedule');
    assert.equal(scheduleRes.entry.sources.length, 2);
    assert.equal(scheduleRes.entry.sources[0].chatId, 'oc_group1');
    assert.equal(scheduleRes.entry.sources[0].chatName, '研发群');
    assert.equal(scheduleRes.entry.sources[0].scheduleId, 's1');
    assert.equal(scheduleRes.entry.sources[0].scheduleRun, 1);
    assert.equal(scheduleRes.entry.sources[0].messageId, undefined);
    assert.equal(scheduleRes.entry.sources[0].at, undefined);
    // Explicitly referenced trigger message resolves its actual createTime.
    assert.equal(scheduleRes.entry.sources[1].messageId, 'om_alert_1');
    assert.equal(scheduleRes.entry.sources[1].at, 1700000123000);

    // Supersede works across accessible bases and hides old entry from default search.
    await f.run('supersede', {
      agent: 'pane-topic',
      id: topicRes.entry.id,
      supersededBy: scheduleRes.entry.id,
      reason: '改为自动化检查',
    });
    const searched = (await f.run('search', {
      agent: 'pane-topic',
      query: '发布前',
    })) as { entries: { id: string }[] };
    assert.equal(searched.entries.length, 0);

    const history = (await f.run('history', {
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

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

test('server.ts enforces HTTP auth on console and import knowledge APIs and body size limit on import', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-kb-http-'));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server/server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, BRIDGE_STATE: dir, PORT: String(port), BIND: '127.0.0.1', BRIDGE_URL: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    server.stdout.on('data', (d) => {
      if (String(d).includes('listening')) resolve();
    });
    server.on('exit', () => reject(Error('server exited')));
  });

  try {
    const key = fs.readFileSync(path.join(dir, 'access-key'), 'utf8').trim();

    // Unauthenticated request gets 401.
    const unauth = await fetch(`${origin}/api/knowledge/bases`);
    assert.equal(unauth.status, 401);

    // Login to get session cookie.
    const login = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ key }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    assert.match(cookie, /^bridge_session=/);

    // Session cookie works for console write/read endpoints.
    const saveBase = await fetch(`${origin}/api/knowledge/bases/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify({ name: '服务端库', description: '真实接口测试', shared: false }),
    });
    assert.equal(saveBase.status, 200);
    const listBases = await fetch(`${origin}/api/knowledge/bases`, { headers: { cookie } });
    assert.equal(listBases.status, 200);
    const listJson = (await listBases.json()) as { bases: { name: string }[] };
    assert.deepEqual(
      listJson.bases.map((b) => b.name),
      ['服务端库'],
    );

    // Session cookie is rejected on /api/knowledge/import (access key only).
    const sessionImport = await fetch(`${origin}/api/knowledge/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, cookie },
      body: JSON.stringify({
        entries: [
          {
            base: '服务端库',
            externalKey: 'http:1',
            title: '测试',
            summary: '摘要',
            body: '正文',
            kind: 'fact',
            confidence: 'confirmed',
          },
        ],
      }),
    });
    assert.equal(sessionImport.status, 401);
    assert.match(((await sessionImport.json()) as { error: string }).error, /访问密钥/);

    // Access key succeeds on /api/knowledge/import and on console endpoints.
    const bearerImport = await fetch(`${origin}/api/knowledge/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        source: 'http-test',
        entries: [
          {
            base: '服务端库',
            externalKey: 'http:1',
            title: '测试',
            summary: '摘要',
            body: '正文',
            kind: 'fact',
            confidence: 'confirmed',
          },
        ],
      }),
    });
    assert.equal(bearerImport.status, 200);
    const importJson = (await bearerImport.json()) as { created: number };
    assert.equal(importJson.created, 1);

    const bearerEntries = await fetch(`${origin}/api/knowledge/entries?base=${encodeURIComponent('服务端库')}`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(bearerEntries.status, 200);
    assert.equal(((await bearerEntries.json()) as { total: number }).total, 1);

    // Oversized import request body (> 10 MiB) is rejected with 400.
    const hugeBody = JSON.stringify({
      entries: [
        {
          base: '服务端库',
          externalKey: 'http:huge',
          title: '大请求体',
          summary: '超过 10 MiB',
          body: 'a'.repeat(10 * 1024 * 1024 + 1024),
          kind: 'fact',
          confidence: 'confirmed',
        },
      ],
    });
    const overLimit = await fetch(`${origin}/api/knowledge/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: hugeBody,
    });
    assert.equal(overLimit.status, 400);
    assert.match(((await overLimit.json()) as { error: string }).error, /请求内容过大/);
  } finally {
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await new Promise((r) => server.once('exit', r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the agent specs deliver the knowledge base launch prompt through real prepareLaunch for claude, codex, and agy (including resume, empty, and near-4000-char owner prompt)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-kb-launch-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  const { CLAUDE_CONFIG_DIR: _claude, CODEX_HOME: _codex, ...cleanEnv } = process.env;
  try {
    const store = new Store(path.join(dir, 'state'));
    const ks = new KnowledgeStore(path.join(dir, 'state', 'tasks.db'));
    ks.saveBase({ name: '研发库', description: '团队事实和约定', shared: false });
    ks.addEntry(
      {
        base: '研发库',
        title: '测试条目',
        summary: '摘要',
        body: '正文',
        kind: 'fact',
        confidence: 'confirmed',
      },
      ownerActor,
    );
    const longOwnerPrompt = '规'.repeat(3990);
    const project = saveProject(
      store.capabilities,
      { name: '长说明项目', prompt: longOwnerPrompt, repos: [], knowledgeBases: ['研发库'] },
      ks.baseNames(),
    );
    const emptyProject = saveProject(store.capabilities, { name: '无库项目', repos: [] }, ks.baseNames());

    const machine: Machine = { id: 'm1', name: 'worker-a', enabled: true };
    // The runtime is the in-memory one of the tests, which records the command line of each start; the launch is the real one of the client,
    // which writes the files that carry the prompt into the home and the working directory of the test.
    const fake = fakeRuntimes();
    const runtime = machineRuntime(((m, method, params) =>
      (fake.client(m.id) as Record<string, (p: unknown) => Promise<unknown>>)[method](params)) as Parameters<
      typeof machineRuntime
    >[0]);
    let receivedPrompt: string | undefined;
    let workDir = dir;
    const runtimes = new PolledRuntimes({
      runtime,
      prepareLaunch: async (_m, params) => {
        receivedPrompt = params.prompt;
        return launchMethods({ ...cleanEnv, HOME: home }).prepareLaunch({ ...params, timeoutMs: 60000 });
      },
      machine: () => machine,
      database: path.join(dir, 'state', 'runtimes.db'),
    });
    const agentSpecs = new AgentSpecs({
      workspaces: new Workspaces(':memory:'),
      prepareWorkspace: async () => ({ dir: workDir }),
      removeWorkspace: async () => ({ branchKept: false }),
      placeSkills: async () => [],
      knowledgeForProject: (p) =>
        ks.basesForProject(p).map(({ name, description, activeCount }) => ({ name, description, activeCount })),
      machine: () => machine,
      online: () => true,
      project: (id) => store.data.projects.find((x) => x.id === id),
    });

    const runOne = async (kind: 'claude' | 'codex' | 'agy', proj: typeof project, opts: { resume?: string } = {}) => {
      workDir = path.join(dir, `ws-${kind}-${proj.name}-${opts.resume ? 'resume' : 'new'}`);
      fs.mkdirSync(workDir, { recursive: true });
      receivedPrompt = undefined;
      const config = {
        id: `c-${kind}`,
        name: kind,
        machineId: machine.id,
        kind,
        ...(kind === 'claude' && { permissionMode: 'default' as const }),
      };
      const { start } = await agentSpecs.agentSpec(config, {
        project: proj.id,
        workspace: `t-${kind}`,
        title: '启动测试',
        group: '飞书 · 研发群',
      });
      const before = fake.calls.filter((c) => c[0] === 'start').length;
      await runtimes.of(machine.id).start({ ...start, ...(opts.resume && { resume: opts.resume }) });
      const startedCommands = fake.calls.filter((c) => c[0] === 'start').map((c) => c[1].command as string[]);
      assert.equal(startedCommands.length, before + 1);
      return {
        workDir,
        startedCommands: [startedCommands.at(-1)!],
        receivedPrompt: receivedPrompt as string | undefined,
      };
    };

    // 1. Claude (with near-4000-char owner prompt): writes prompt file and passes --append-system-prompt-file.
    const claude = await runOne('claude', project);
    assert.ok(claude.receivedPrompt);
    assert.match(claude.receivedPrompt, /研发库（1 条有效条目）：团队事实和约定/);
    assert.ok(claude.receivedPrompt.includes(longOwnerPrompt));
    const promptFlagIdx = claude.startedCommands[0].indexOf('--append-system-prompt-file');
    assert.ok(promptFlagIdx >= 0);
    const promptFile = claude.startedCommands[0][promptFlagIdx + 1];
    assert.match(fs.readFileSync(promptFile, 'utf8'), /norn knowledge search/);

    // 2. Claude resume also delivers the knowledge prompt.
    const claudeResume = await runOne('claude', project, { resume: '11111111-1111-1111-1111-111111111111' });
    assert.match(claudeResume.receivedPrompt ?? '', /研发库（1 条有效条目）/);
    assert.ok(claudeResume.startedCommands[0].includes('--append-system-prompt-file'));

    // 3. Codex writes .codex/config.toml with developer_instructions containing the knowledge section.
    const codex = await runOne('codex', project);
    const codexToml = fs.readFileSync(path.join(codex.workDir, '.codex', 'config.toml'), 'utf8');
    assert.match(codexToml, /norn knowledge search/);
    assert.match(codexToml, /研发库（1 条有效条目）/);

    // 4. Antigravity writes .agents/rules/herdr-bridge-project.md containing the knowledge section.
    const agy = await runOne('agy', project);
    const agyRule = fs.readFileSync(path.join(agy.workDir, '.agents', 'rules', 'herdr-bridge-project.md'), 'utf8');
    assert.match(agyRule, /norn knowledge search/);
    assert.match(agyRule, /研发库（1 条有效条目）/);

    // 5. Project with no accessible knowledge bases and no owner prompt passes no prompt at all.
    const none = await runOne('claude', emptyProject);
    assert.equal(none.receivedPrompt, undefined);
    assert.equal(none.startedCommands[0].includes('--append-system-prompt-file'), false);

    ks.close();
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('AgentKnowledge over the real topics and schedules and the owner lookup of the composition root handles a closed topic, a schedule run bound to a topic, and a cron run without triggerMessages', async () => {
  const db = tempDb();
  const f = scheduleFixture();
  try {
    const ks = new KnowledgeStore(db.path);
    ks.saveBase({ name: '研发库', description: '项目库', shared: false });
    f.project.knowledgeBases = ['研发库'];
    // The topics and the runs of the schedules find the caller, as in the composition root (see server.ts).
    const handler = new AgentKnowledge(f.store.knowledge, ks, {
      topics: f.topics,
      runs: f.schedules,
      asks: { placeOf: () => undefined },
    });
    const commands = commandsOf(f, [handler]);
    const knowledge = (op: string, body: object) => commands.run(f.m, 'knowledge', op, body);
    const add = (agent: string, title: string) =>
      knowledge('add', {
        agent,
        base: '研发库',
        title,
        summary: '摘要',
        body: '正文',
        kind: 'fact',
        confidence: 'confirmed',
      }) as Promise<{
        entry: {
          createdBy: KnowledgeActor;
          sources: { chatName?: string; scheduleId?: string; scheduleRun?: number; messageId?: string }[];
        };
      }>;

    // 1. A topic whose session closed is no caller any more: its agent is not in any live topic or run.
    await f.send({ messageId: 'om_closed', content: '查一下', mentionedBot: true });
    await f.settle();
    const [closedTopic] = f.store.data.topics;
    const closedRef = refOf(f, closedTopic);
    await knowledge('bases', { agent: closedRef });
    await f.sessions.close(closedTopic.session!);
    await f.settle();
    await assert.rejects(() => knowledge('bases', { agent: closedRef }), /这个 Agent 不属于 Bridge 的任何会话/);
    assert.equal(closedTopic.state, 'closed');

    // 2. Two runs of schedules start together, one of cron and one more.
    f.at('2026-11-06T08:58:00+08:00');
    const bound = f.schedules.add({ ...daily, task: '巡检' });
    const cron = f.schedules.add({ ...daily, task: '每日巡检' });
    f.at('2026-11-06T09:00:05+08:00');
    await Promise.all([f.schedules.tick(), f.schedules.tick()]);
    await f.tick();
    const agentOfRun = (scheduleId: string) => {
      const ref = f.rt.agents
        .map((a) => a.ref)
        .find((r) => f.schedules.runOf(identify(f.sessions, f.m, r))?.scheduleId === scheduleId);
      assert.ok(ref, `no agent does a run of ${scheduleId}`);
      return ref;
    };
    const boundRef = agentOfRun(bound.id);
    const cronRef = agentOfRun(cron.id);

    // 3. A run whose agent bound itself to a topic resolves as the topic (not as the schedule).
    const tasks = agentTasksOf(f, async () => 'om_root', { runs: f.schedules });
    await tasks.run(f.m, 'bind', { agent: boundRef, chat: '个人助手', title: '已绑定话题的定时运行' });
    await f.settle();
    const boundAdd = await add(boundRef, '绑定话题写入');
    assert.equal(boundAdd.entry.createdBy.kind, 'topic');

    // 4. A cron run without triggerMessages: the auto source has chat + schedule + run, no messageId.
    const cronAdd = await add(cronRef, '定时巡检结论');
    assert.equal(cronAdd.entry.createdBy.kind, 'schedule');
    assert.equal(cronAdd.entry.sources.length, 1);
    assert.equal(cronAdd.entry.sources[0].chatName, '个人助手');
    assert.equal(cronAdd.entry.sources[0].scheduleId, cron.id);
    assert.equal(cronAdd.entry.sources[0].scheduleRun, 1);
    assert.equal(cronAdd.entry.sources[0].messageId, undefined);

    ks.close();
  } finally {
    f.close();
    db.cleanup();
  }
});
