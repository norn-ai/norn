import test from 'node:test';
import { AgentSpecs } from './agent-spec.ts';
import { Workspaces } from './workspaces.ts';
import { assert } from '../testing/fixtures.ts';
import type { AgentConfig, Project } from './contracts.ts';

// Agent specs over machine operations that record what they get: f.prepared, f.placed and f.removed. f.fail.prepare and f.fail.place
// make the preparation of the workspace and the placement of skills reject. f.known holds the projects that the specs know, which a test
// may change, and f.whilePreparing runs while a workspace is prepared.
function specFixture() {
  const known = [...projects];
  const during: { whilePreparing?: () => void } = {};
  const prepared: unknown[][] = [];
  const placed: unknown[][] = [];
  const removed: unknown[][] = [];
  const logged: string[] = [];
  const fail: { prepare?: Error; place?: Error } = {};
  const specs = new AgentSpecs({
    workspaces: new Workspaces(':memory:'),
    prepareWorkspace: async (m, params, options) => {
      prepared.push([m.id, params, options?.timeoutMs]);
      await null;
      during.whilePreparing?.();
      if (fail.prepare) throw fail.prepare;
      return { dir: `/ws/${params.project.id}/${params.topicId}` };
    },
    removeWorkspace: async (m, params, options) => {
      removed.push([m.id, params, options?.timeoutMs]);
      await null;
      return { branchKept: false };
    },
    placeSkills: async (m, cwd, kind, skills) => {
      placed.push([m.id, cwd, kind, skills]);
      await null;
      if (fail.place) throw fail.place;
      return [];
    },
    knowledgeForProject: () => [{ name: '团队约定', description: '部署和排障的做法', activeCount: 3 }],
    machine: (id) => ({ id, name: 'machine-b', enabled: true }),
    online: () => true,
    project: (id) => known.find((p) => p.id === id),
    log: (line) => logged.push(line),
  });
  return { specs, prepared, placed, removed, logged, fail, known, during };
}

// The projects that the specs know: one whose runs each get a worktree, one whose runs share its directory, and one that adopted a directory.
const portal: Project = {
  id: 'pr',
  name: 'portal',
  description: '门户后台',
  repos: ['git@github.com:example/portal.git', 'git@github.com:example/portal-web.git'],
  skills: ['deploy'],
  workMode: 'isolated',
};
const shared: Project = { ...portal, id: 'sh', name: 'shared', workMode: 'shared' };
const adopted: Project = { ...portal, id: 'ad', name: 'adopted', adopted: { machineId: 'm', dir: '/home/u/notes' } };
const projects = [portal, shared, adopted];

const config: AgentConfig = {
  id: 'c1',
  name: '分级',
  machineId: 'm',
  kind: 'claude',
  model: 'sonnet',
  permissionMode: 'dontAsk',
  allowedCommands: ['mkdir -p images'],
  apiOnly: true,
};
const emptyProject = { id: 'none', repos: [], workMode: 'isolated' };

test('the spec of a configuration in a workspace without a project: the workspace is prepared empty, the skills are placed, and the start carries what the configuration says', async () => {
  const f = specFixture();
  const spec = await f.specs.agentSpec(config, { workspace: 'api-run-1', title: '分级', group: '接口运行' });
  assert.deepEqual(spec, {
    machine: 'm',
    start: {
      kind: 'claude',
      cwd: '/ws/none/api-run-1',
      title: '分级',
      group: '接口运行',
      model: 'sonnet',
      permissionMode: 'dontAsk',
      allowedCommands: ['mkdir -p images'],
      instructions:
        '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：\n' +
        '- 团队约定（3 条有效条目）：部署和排障的做法',
    },
  });
  assert.deepEqual(f.prepared, [['m', { project: emptyProject, topicId: 'api-run-1' }, 600000]]);
  assert.deepEqual(f.placed, [['m', '/ws/none/api-run-1', 'claude', []]]);
});

test("the spec of a configuration in the workspace of a project: the project's workspace is prepared under the workspace's name on the branch, the project's skills are placed, and the instructions carry the layout of its repositories and the knowledge bases; a project that is gone rejects and prepares nothing", async () => {
  const f = specFixture();
  const placement = { workspace: 'schedule-s-1', title: '定时任务', group: '飞书 · 个人助手' };
  const spec = await f.specs.agentSpec(config, { ...placement, project: 'pr', branch: 'feat/report' });
  assert.deepEqual(f.prepared, [
    [
      'm',
      {
        project: { id: 'pr', repos: portal.repos, workMode: 'isolated' },
        topicId: 'schedule-s-1',
        branch: 'feat/report',
      },
      600000,
    ],
  ]);
  assert.deepEqual(f.placed, [['m', '/ws/pr/schedule-s-1', 'claude', ['deploy']]]);
  assert.deepEqual(
    [spec.start.cwd, spec.start.instructions],
    [
      '/ws/pr/schedule-s-1',
      '当前目录下有这些仓库：portal/、portal-web/，都在分支 feat/report 上。\n' +
        '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：\n' +
        '- 团队约定（3 条有效条目）：部署和排障的做法',
    ],
  );
  f.prepared.length = 0;
  await assert.rejects(f.specs.agentSpec(config, { ...placement, project: 'gone' }), { code: 'project_not_found' });
  assert.deepEqual(f.prepared, []);
});

test('a project that is deleted while its workspace is prepared still gives the spec of that workspace, so that whoever asked knows the workspace to remove', async () => {
  const f = specFixture();
  f.during.whilePreparing = () => f.known.splice(f.known.indexOf(portal), 1);
  const spec = await f.specs.agentSpec(config, {
    workspace: 'ask-1',
    title: '评审',
    group: '后台调用',
    project: 'pr',
    branch: 'ask-1',
  });
  assert.equal(spec.start.cwd, '/ws/pr/ask-1');
  assert.match(spec.start.instructions!, /portal\/、portal-web\//);
});

test('a configuration without a model, a permission mode or allowed commands leaves them out, and only Claude gets a permission mode', async () => {
  const f = specFixture();
  const codex: AgentConfig = { id: 'c2', name: 'Codex', machineId: 'm', kind: 'codex', permissionMode: 'dontAsk' };
  const { start } = await f.specs.agentSpec(codex, { workspace: 'api-run-2', title: 'Codex', group: '接口运行' });
  assert.equal('permissionMode' in start, false);
  assert.equal('model' in start, false);
  assert.equal('allowedCommands' in start, false);
  const plain: AgentConfig = { id: 'c3', name: 'Claude', machineId: 'm', kind: 'claude' };
  const claude = await f.specs.agentSpec(plain, { workspace: 'api-run-3', title: 'Claude', group: '接口运行' });
  assert.equal(claude.start.permissionMode, 'default');
});

test('a placement of skills that fails still gives the spec; a workspace that cannot be prepared rejects', async () => {
  const f = specFixture();
  f.fail.place = Error('skill 目录不可写');
  const spec = await f.specs.agentSpec(config, { workspace: 'api-run-1', title: '分级', group: '接口运行' });
  assert.equal(spec.start.cwd, '/ws/none/api-run-1');
  assert.equal(f.logged.length, 1);
  f.fail.prepare = Object.assign(Error('机器 machine-b 的客户端不在线'), { code: 'client_offline' });
  await assert.rejects(f.specs.agentSpec(config, { workspace: 'api-run-4', title: '分级', group: '接口运行' }), {
    message: '机器 machine-b 的客户端不在线',
  });
});

test('a temporary workspace is removed from its machine once it is released', async () => {
  const f = specFixture();
  await f.specs.agentSpec(config, { workspace: 'api-run-1', title: '分级', group: '接口运行' });
  await f.specs.releaseWorkspace('api-run-1');
  assert.deepEqual(f.removed, [['m', { project: emptyProject, topicId: 'api-run-1' }, 600000]]);
});

test("the workspace of a run in a project is removed with its branch once it is released; a project whose runs share its directory, one that adopted a directory and one that is gone have none of the run's to remove", async () => {
  const f = specFixture();
  const prepare = (project: string, workspace: string, branch?: string) =>
    f.specs.agentSpec(config, { project, workspace, branch, title: '周报', group: '定时任务' });
  await prepare('pr', 'schedule-s-1', 'feat/report');
  await f.specs.releaseWorkspace('schedule-s-1');
  assert.deepEqual(f.removed, [
    [
      'm',
      {
        project: { id: 'pr', repos: portal.repos, workMode: 'isolated' },
        topicId: 'schedule-s-1',
        branch: 'feat/report',
      },
      600000,
    ],
  ]);
  f.removed.length = 0;
  await prepare('sh', 'schedule-s-2');
  await prepare('ad', 'schedule-s-3');
  await prepare('pr', 'schedule-s-4', 'feat/old');
  f.known.splice(f.known.indexOf(portal), 1);
  for (const workspace of ['schedule-s-2', 'schedule-s-3', 'schedule-s-4']) await f.specs.releaseWorkspace(workspace);
  assert.deepEqual(f.removed, []);
});

test("the start of a configuration in a directory that exists prepares nothing and places nothing: it carries what the configuration says and the project's standing prompt, as the spec of a prepared workspace does; a project that is gone throws", async () => {
  const f = specFixture();
  const place = {
    cwd: '/ws/pr/topic-7',
    title: '修复登录',
    group: '飞书 · 个人助手',
    project: 'pr',
    branch: 'feat/login',
  };
  const spec = f.specs.startSpecOf(config, place);
  assert.deepEqual(spec, {
    machine: 'm',
    start: {
      kind: 'claude',
      cwd: '/ws/pr/topic-7',
      title: '修复登录',
      group: '飞书 · 个人助手',
      model: 'sonnet',
      permissionMode: 'dontAsk',
      allowedCommands: ['mkdir -p images'],
      instructions:
        '当前目录下有这些仓库：portal/、portal-web/，都在分支 feat/login 上。\n' +
        '当前可用的知识库（做事前先用 norn knowledge search 查阅，具体用法见 norn knowledge --help）：\n' +
        '- 团队约定（3 条有效条目）：部署和排障的做法',
    },
  });
  assert.deepEqual([f.prepared, f.placed], [[], []]);

  const prepared = await f.specs.agentSpec(config, {
    workspace: 'topic-7',
    title: '修复登录',
    group: '飞书 · 个人助手',
    project: 'pr',
    branch: 'feat/login',
  });
  assert.deepEqual(prepared, spec);
  assert.throws(() => f.specs.startSpecOf(config, { ...place, project: 'gone' }), { code: 'project_not_found' });
});

test('an Antigravity configuration whose instructions are longer than the 24,000 bytes of a rule file that Antigravity reads is logged once for each start, and starts all the same; shorter instructions and the other kinds of agent are not logged', async () => {
  const f = specFixture();
  // 8,100 characters of three bytes each, with the lines that the spec adds: more than 24,000 bytes.
  const long: Project = { ...portal, id: 'long', name: 'long', repos: [], prompt: '说'.repeat(8100) };
  f.known.push(long);
  const agy: AgentConfig = { id: 'a', name: 'Antigravity', machineId: 'm', kind: 'agy' };
  const codex: AgentConfig = { id: 'x', name: 'Codex', machineId: 'm', kind: 'codex' };
  const place = { cwd: '/ws/long/t', title: '私聊', group: '常驻', project: 'long' };
  const bytesLogged = (bytes: number) => f.logged.filter((line) => line.includes(String(bytes)));

  const { start } = f.specs.startSpecOf(agy, place);
  const bytes = Buffer.byteLength(start.instructions!);
  assert.ok(bytes > 24000);
  assert.equal(bytesLogged(bytes).length, 1);
  assert.match(bytesLogged(bytes)[0], /^私聊：/);
  const prepared = await f.specs.agentSpec(agy, { project: 'long', workspace: 't', title: '私聊', group: '常驻' });
  assert.equal(prepared.start.instructions, start.instructions);
  assert.equal(bytesLogged(bytes).length, 2);

  f.logged.length = 0;
  f.specs.startSpecOf(config, place);
  f.specs.startSpecOf(codex, place);
  f.specs.startSpecOf(agy, { ...place, project: 'pr' });
  assert.deepEqual(f.logged, []);
});
