import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from './knowledge.ts';
import type { KnowledgeActor, KnowledgeBaseSummary } from './knowledge.ts';
import { AgentSpecs, projectLaunchPrompt } from '../capabilities/agent-spec.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { launchArgs } from '../runtimes/herdr/launch.ts';
import { assert, bridgeDir, bridgeServer, clientEnv, freePort, spawned } from '../testing/fixtures.ts';
import type { Project } from '../capabilities/contracts.ts';

// A knowledge base that loads by default (preload): every agent that starts in a project that mounts it gets all its active entries in its
// instructions, and the titles and the bodies of those entries count at most 4000 characters together, which every write keeps to.

const owner: KnowledgeActor = { kind: 'owner' };

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-preload-'));
  return { dir, db: path.join(dir, 'tasks.db'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// An entry of base with title and body, the rest of its fields as any entry has them.
const entry = (base: string, title: string, body: string) => ({
  base,
  title,
  summary: '一句话',
  body,
  kind: 'fact',
  confidence: 'confirmed',
});

// What a test compares of a base: its settings and what its entries count.
const settings = (b: KnowledgeBaseSummary) => ({
  name: b.name,
  description: b.description,
  shared: b.shared,
  preload: b.preload,
  activeCount: b.activeCount,
  preloadChars: b.preloadChars,
});

// The refusal of a write that would take base past the limit, at chars characters.
const overLimit = (base: string, chars: number) =>
  `知识库「${base}」是默认加载的，有效条目的标题和正文合计最多 4000 字，这次改动后是 ${chars} 字：先精简这一条或别的条目，或把不再需要的标记失效。`;
const sharedRefusal = '「所有项目」用的知识库不能默认加载：所有项目的 Agent 都能写它，写进去的内容会进每个会话的说明。';

test('a knowledge base can be set to load by default and reads back so, also after the store opens again; a save without preload keeps it, a new base without it loads on demand, and the bases of a database from before it load on demand', () => {
  const t = tempDir();
  try {
    // The table of a release before preload, with a base in it.
    const old = new DatabaseSync(t.db);
    old.exec(`create table knowledge_bases(
      name text primary key,
      description text not null default '',
      shared integer not null default 0,
      created_at integer not null,
      updated_at integer not null
    )`);
    old.prepare('insert into knowledge_bases values(?,?,?,?,?)').run('旧库', '以前建的', 0, 1, 1);
    old.close();

    const ks = new KnowledgeStore(t.db);
    assert.equal(ks.getBase('旧库').preload, false);
    assert.equal(ks.saveBase({ name: '记忆', description: '长期记忆' }).preload, false);
    assert.equal(ks.saveBase({ oldName: '记忆', name: '记忆', description: '长期记忆', preload: true }).preload, true);
    // A caller written before preload leaves it out, and its saves keep it as it is.
    const renamed = ks.saveBase({ oldName: '记忆', name: '长期记忆', description: '改了说明' });
    assert.deepEqual(settings(renamed), {
      name: '长期记忆',
      description: '改了说明',
      shared: false,
      preload: true,
      activeCount: 0,
      preloadChars: 0,
    });
    assert.equal(ks.saveBase({ name: '一开始就加载', preload: true }).preload, true);
    assert.throws(() => ks.saveBase({ name: '写错的', preload: 'yes' }), /加载方式无效/);
    assert.equal(ks.hasBase('写错的'), false);
    ks.close();

    const again = new KnowledgeStore(t.db);
    assert.deepEqual(
      again.listBases().map((b) => [b.name, b.preload]),
      [
        ['一开始就加载', true],
        ['旧库', false],
        ['长期记忆', true],
      ],
    );
    assert.equal(again.saveBase({ oldName: '长期记忆', name: '长期记忆', preload: false }).preload, false);
    again.close();
  } finally {
    t.cleanup();
  }
});

test('a knowledge base for all projects cannot load by default, and one that loads by default cannot become one for all projects; a refusal changes nothing', () => {
  const t = tempDir();
  try {
    const ks = new KnowledgeStore(t.db);
    ks.saveBase({ name: '团队', description: '所有项目都用', shared: true });
    assert.throws(
      () => ks.saveBase({ oldName: '团队', name: '团队', description: '所有项目都用', shared: true, preload: true }),
      { message: sharedRefusal },
    );
    assert.deepEqual([ks.getBase('团队').shared, ks.getBase('团队').preload], [true, false]);
    assert.throws(() => ks.saveBase({ name: '新库', shared: true, preload: true }), { message: sharedRefusal });
    assert.equal(ks.hasBase('新库'), false);

    ks.saveBase({ name: '记忆', description: '长期记忆', preload: true });
    // preload is left out, so it stays on, and the base cannot be for all projects.
    assert.throws(() => ks.saveBase({ oldName: '记忆', name: '改了名', description: '新说明', shared: true }), {
      message: sharedRefusal,
    });
    assert.equal(ks.hasBase('改了名'), false);
    assert.deepEqual(settings(ks.getBase('记忆')), {
      name: '记忆',
      description: '长期记忆',
      shared: false,
      preload: true,
      activeCount: 0,
      preloadChars: 0,
    });
    // Set back to on demand in the same save, it may be for all projects.
    assert.equal(
      ks.saveBase({ oldName: '记忆', name: '记忆', description: '长期记忆', shared: true, preload: false }).shared,
      true,
    );
    ks.close();
  } finally {
    t.cleanup();
  }
});

test('the titles and the bodies of the active entries of a base that loads by default count at most 4000 characters: an add, an edit, a move into it, an entry made active again and an import that would take it past are refused and change nothing, exactly 4000 is taken, and superseding and removing always work; a base on demand has no such limit, and one past it cannot be set to load by default', () => {
  const t = tempDir();
  try {
    const ks = new KnowledgeStore(t.db);
    ks.saveBase({ name: '记忆', preload: true });
    ks.saveBase({ name: '按需' });
    const about = ks.addEntry(entry('记忆', '关于所有者', 'a'.repeat(1995)), owner);
    assert.equal(ks.getBase('记忆').preloadChars, 2000);

    // An add past the limit.
    assert.throws(() => ks.addEntry(entry('记忆', 'x', 'b'.repeat(2000)), owner), { message: overLimit('记忆', 4001) });
    assert.equal(ks.getBase('记忆').activeCount, 1);
    // Exactly at the limit.
    const line = ks.addEntry(entry('记忆', 'x', 'b'.repeat(1999)), owner);
    assert.equal(ks.getBase('记忆').preloadChars, 4000);

    // Edits of the body or the title past the limit.
    assert.throws(() => ks.updateEntry(line.id, { body: 'b'.repeat(2000) }, owner), {
      message: overLimit('记忆', 4001),
    });
    assert.throws(() => ks.updateEntry(line.id, { title: 'xy' }, owner), { message: overLimit('记忆', 4001) });
    assert.deepEqual([ks.getEntry(line.id).title, ks.getEntry(line.id).body.length], ['x', 1999]);
    // An edit that leaves the count where it is still goes through.
    assert.equal(ks.updateEntry(line.id, { kind: 'convention' }, owner).kind, 'convention');

    // Superseding always works, and an entry made active again counts again.
    ks.supersedeEntry(line.id, { reason: '不再成立' }, owner);
    assert.equal(ks.getBase('记忆').preloadChars, 2000);
    ks.addEntry(entry('记忆', 'z', 'c'), owner);
    assert.throws(() => ks.updateEntry(line.id, { status: 'active' }, owner), { message: overLimit('记忆', 4002) });
    assert.equal(ks.getEntry(line.id).status, 'superseded');

    // A move into the base from another.
    const elsewhere = ks.addEntry(entry('按需', 'm', 'd'.repeat(1998)), owner);
    assert.throws(() => ks.updateEntry(elsewhere.id, { base: '记忆' }, owner), { message: overLimit('记忆', 4001) });
    assert.equal(ks.getEntry(elsewhere.id).base, '按需');

    // A base on demand takes any length, and its count is there all the same.
    ks.addEntry(entry('按需', '长条目', 'e'.repeat(5000)), owner);
    assert.equal(ks.getBase('按需').preloadChars, 1999 + 5003);
    // So it cannot be set to load by default, and stays on demand.
    assert.throws(() => ks.saveBase({ oldName: '按需', name: '按需', preload: true }), /7002 字.*4000 字/);
    assert.equal(ks.getBase('按需').preload, false);

    // An import: the item that would take the base past the limit is skipped with why, the others go in.
    const imported = ks.importEntries(
      [
        { ...entry('记忆', 'i', 'f'.repeat(997)), externalKey: 'k1' },
        { ...entry('记忆', 'j', 'g'.repeat(1000)), externalKey: 'k2' },
        { ...entry('按需', 'k', 'h'.repeat(1000)), externalKey: 'k3' },
      ],
      { kind: 'import' },
    );
    assert.deepEqual([imported.created, imported.skipped], [2, 1]);
    assert.deepEqual(
      imported.entries.map((e) => [e.externalKey, e.action, e.reason]),
      [
        ['k1', 'created', undefined],
        ['k2', 'skipped', overLimit('记忆', 4001)],
        ['k3', 'created', undefined],
      ],
    );
    assert.equal(ks.getBase('记忆').preloadChars, 3000);
    // An import that edits an entry past the limit is skipped too, and leaves it as it was.
    const again = ks.importEntries([{ ...entry('记忆', 'i', 'f'.repeat(1998)), externalKey: 'k1' }], {
      kind: 'import',
    });
    assert.deepEqual(
      again.entries.map((e) => [e.action, e.reason]),
      [['skipped', overLimit('记忆', 4001)]],
    );
    assert.equal(ks.getBase('记忆').preloadChars, 3000);

    // Removing always works.
    ks.removeEntry(about.id, owner);
    assert.equal(ks.getBase('记忆').preloadChars, 1000);
    ks.close();
  } finally {
    t.cleanup();
  }
});

test('the instructions of an agent of a project that mounts a base that loads by default carry, after the project prompt, all its active entries with their titles and ids in the order they were created, and mark it in the list of bases; a base without active entries and a project that does not mount it carry none', () => {
  const t = tempDir();
  let clock = 1000;
  try {
    const ks = new KnowledgeStore(t.db, () => clock++);
    ks.saveBase({ name: '记忆', description: '自己整理的长期记忆', preload: true });
    ks.saveBase({ name: '空记忆', preload: true });
    ks.saveBase({ name: '团队约定', description: '部署和排障的做法' });
    const about = ks.addEntry(entry('记忆', '关于所有者', '先说结论，再说理由。'), owner);
    const line = ks.addEntry(entry('记忆', '主线：迁移', '下周切换。'), owner);
    const gone = ks.addEntry(entry('记忆', '主线：旧事', '已经结束。'), owner);
    ks.supersedeEntry(gone.id, { reason: '结束了' }, owner);
    // An entry edited later keeps its place: the entries go in the order they were created.
    ks.updateEntry(about.id, { body: '先说结论，再说理由，不要列五条。' }, owner);
    ks.addEntry(entry('团队约定', '发布窗口', '周五不发布。'), owner);

    const mounting: Project = {
      id: 'p',
      name: '私聊',
      description: '',
      repos: [],
      skills: [],
      workMode: 'isolated',
      prompt: '你是所有者的助手。',
      knowledgeBases: ['记忆', '空记忆', '团队约定'],
    };
    const prompt = projectLaunchPrompt(mounting, undefined, ks.launchBases(mounting))!;
    const chars =
      '关于所有者'.length + '先说结论，再说理由，不要列五条。'.length + '主线：迁移'.length + '下周切换。'.length;
    const section = [
      `知识库「记忆」是默认加载的，下面是它全部的有效条目（2 条，已用 ${chars}/4000 字），由 Bridge 在启动时写在这里，不用再搜。要改用 norn knowledge update <条目 ID>，不再成立的用 norn knowledge supersede；改动从之后启动的会话起出现在这里。`,
      `### 关于所有者（${about.id}）\n先说结论，再说理由，不要列五条。`,
      `### 主线：迁移（${line.id}）\n下周切换。`,
    ].join('\n\n');
    assert.ok(prompt.endsWith('你是所有者的助手。\n\n' + section), prompt);
    assert.ok(prompt.includes('- 记忆（2 条有效条目，默认加载）：自己整理的长期记忆'), prompt);
    assert.ok(prompt.includes('- 空记忆（0 条有效条目，默认加载）'), prompt);
    assert.ok(prompt.includes('- 团队约定（1 条有效条目）：部署和排障的做法'), prompt);
    assert.equal(prompt.includes('主线：旧事'), false);
    assert.equal(prompt.includes('知识库「空记忆」是默认加载的'), false);
    assert.equal(prompt.includes('发布窗口'), false);

    const other: Project = { ...mounting, id: 'q', knowledgeBases: ['团队约定'] };
    const otherPrompt = projectLaunchPrompt(other, undefined, ks.launchBases(other))!;
    assert.equal(otherPrompt.includes('关于所有者'), false);
    assert.equal(otherPrompt.includes('默认加载'), false);
    ks.close();
  } finally {
    t.cleanup();
  }
});

test('the entries of a base that loads by default, written before an agent starts, reach it through the instructions of each kind of agent: the rule file of Antigravity, the prompt file of Claude and the developer_instructions of Codex', async () => {
  const t = tempDir();
  const home = path.join(t.dir, 'home');
  fs.mkdirSync(home);
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const { CLAUDE_CONFIG_DIR: _claude, CODEX_HOME: _codex, ...env } = process.env;
  try {
    const ks = new KnowledgeStore(t.db);
    ks.saveBase({ name: '记忆', preload: true });
    const project: Project = {
      id: 'p',
      name: '私聊',
      description: '',
      repos: [],
      skills: [],
      workMode: 'isolated',
      knowledgeBases: ['记忆'],
    };
    let workDir = '';
    const specs = new AgentSpecs({
      workspaces: new Workspaces(':memory:'),
      prepareWorkspace: async () => ({ dir: workDir }),
      removeWorkspace: async () => ({ branchKept: false }),
      placeSkills: async () => [],
      knowledgeForProject: (p) => ks.launchBases(p),
      machine: (id) => ({ id, name: 'worker-a', enabled: true }),
      online: () => true,
      project: (id) => (id === project.id ? project : undefined),
    });
    // Starts an agent of kind in a directory of its own, as the client of its machine would, and resolves to that directory and the
    // arguments of the agent.
    const start = async (kind: 'claude' | 'codex' | 'agy') => {
      workDir = path.join(t.dir, 'ws-' + kind);
      fs.mkdirSync(workDir);
      const config = { id: 'c-' + kind, name: kind, machineId: 'm', kind };
      const spec = await specs.agentSpec(config, {
        project: 'p',
        workspace: 'w-' + kind,
        title: '私聊',
        group: '常驻',
      });
      const { args } = await launchArgs(
        { ...env, HOME: home },
        { kind, dir: spec.start.cwd, prompt: spec.start.instructions, timeoutMs: 60000 },
      );
      return { dir: workDir, args: args as string[] };
    };

    const remembered = ks.addEntry(entry('记忆', '关于所有者', '先说结论，再说理由。'), owner);
    const heading = `### 关于所有者（${remembered.id}）\n先说结论，再说理由。`;

    const agy = await start('agy');
    assert.ok(
      fs.readFileSync(path.join(agy.dir, '.agents', 'rules', 'herdr-bridge-project.md'), 'utf8').includes(heading),
    );
    const claude = await start('claude');
    const promptFile = claude.args[claude.args.indexOf('--append-system-prompt-file') + 1];
    assert.ok(fs.readFileSync(promptFile, 'utf8').includes(heading));
    const codex = await start('codex');
    const toml = fs.readFileSync(path.join(codex.dir, '.codex', 'config.toml'), 'utf8');
    assert.ok(toml.includes(JSON.stringify(heading).slice(1, -1)), toml);
    ks.close();
  } finally {
    process.env.HOME = previousHome;
    t.cleanup();
  }
});

test('with a real Bridge, the switch is usable through the console API and norn knowledge preload with the access key: the list of bases has the limit and each base its loading and characters, a save without preload keeps it, the refusals come back as they are, and the command needs the address and the key', async () => {
  const t = tempDir();
  const state = path.join(t.dir, 'state');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object) => {
      const res = await fetch(`${origin}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
    const norn = (environment: Record<string, string>, ...args: string[]) =>
      spawned(process.execPath, [path.join(bridgeDir, 'bin', 'norn.ts'), 'knowledge', ...args], clientEnv(environment));
    const admin = { BRIDGE_URL: origin, BRIDGE_ACCESS_KEY: key };

    assert.equal((await api('knowledge/bases/save', { name: '记忆', description: '长期记忆' })).status, 200);
    await api('knowledge/entries/save', entry('记忆', '关于所有者', '先说结论。'));
    assert.deepEqual(await norn(admin, 'preload', '记忆', 'on'), {
      status: 0,
      stdout:
        '已把知识库「记忆」设为默认加载，已用 10/4000 字：挂了它的项目之后启动的 Agent 会话都在说明里带上它全部的有效条目。\n',
      stderr: '',
    });
    let bases = (await api('knowledge/bases')).json;
    assert.equal(bases.preloadLimit, 4000);
    assert.deepEqual(
      bases.bases.map((b: KnowledgeBaseSummary) => [b.name, b.description, b.shared, b.preload, b.preloadChars]),
      [['记忆', '长期记忆', false, true, 10]],
    );

    // The console's save of a release before preload leaves it out, and keeps it on.
    assert.equal(
      (await api('knowledge/bases/save', { oldName: '记忆', name: '记忆', description: '改了' })).status,
      200,
    );
    bases = (await api('knowledge/bases')).json;
    assert.deepEqual(
      bases.bases.map((b: KnowledgeBaseSummary) => [b.description, b.preload]),
      [['改了', true]],
    );

    // Refusals come back as they are, through the API and the command.
    const shared = await api('knowledge/bases/save', { oldName: '记忆', name: '记忆', shared: true });
    assert.deepEqual([shared.status, shared.json.error], [400, sharedRefusal]);
    const tooLong = await api('knowledge/entries/save', entry('记忆', '主线', 'x'.repeat(3989)));
    assert.deepEqual([tooLong.status, tooLong.json.error], [400, overLimit('记忆', 4001)]);
    assert.deepEqual(await norn(admin, 'preload', '没有', 'on'), {
      status: 1,
      stdout: '',
      stderr: 'norn knowledge: 知识库不存在：没有\n',
    });

    assert.deepEqual(await norn(admin, 'preload', '记忆', 'off'), {
      status: 0,
      stdout:
        '已把知识库「记忆」设为按需读取：之后启动的 Agent 会话不再在说明里带上它的条目，需要时用 norn knowledge search 查阅。\n',
      stderr: '',
    });
    bases = (await api('knowledge/bases')).json;
    assert.deepEqual(
      bases.bases.map((b: KnowledgeBaseSummary) => [b.description, b.shared, b.preload]),
      [['改了', false, false]],
    );

    assert.deepEqual(await norn({ BRIDGE_URL: origin }, 'preload', '记忆', 'on'), {
      status: 1,
      stdout: '',
      stderr:
        'norn knowledge: norn knowledge preload 要设置 BRIDGE_URL（管理台的地址，例如 http://<控制面>:8080）和 BRIDGE_ACCESS_KEY（管理台的访问密钥）\n',
    });
    const wrongKey = await norn({ ...admin, BRIDGE_ACCESS_KEY: 'wrong' }, 'preload', '记忆', 'on');
    assert.equal(wrongKey.status, 1);
    assert.equal((await api('knowledge/bases')).json.bases[0].preload, false);
  } finally {
    await server.stop();
    t.cleanup();
  }
});
