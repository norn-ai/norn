import test from 'node:test';
import { AgentSpecs } from './agent-spec.ts';
import { assert } from '../testing/fixtures.ts';
import type { AgentConfig } from '../store/state.ts';

// Agent specs over machine operations that record what they get: f.prepared, f.placed and f.removed. f.fail.prepare and f.fail.place
// make the preparation of the workspace and the placement of skills reject.
function specFixture() {
  const prepared: unknown[][] = [];
  const placed: unknown[][] = [];
  const removed: unknown[][] = [];
  const logged: string[] = [];
  const fail: { prepare?: Error; place?: Error } = {};
  const specs = new AgentSpecs({
    prepareWorkspace: async (m, params, options) => {
      prepared.push([m.id, params, options?.timeoutMs]);
      await null;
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
    log: (line) => logged.push(line),
  });
  return { specs, prepared, placed, removed, logged, fail };
}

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

test('the spec of a configuration in a temporary workspace: the workspace is prepared without a project, the skills are placed, and the start carries what the configuration says', async () => {
  const f = specFixture();
  const spec = await f.specs.agentSpec(config, { temporary: 'api-run-1', title: '分级', group: '接口运行' });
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

test('a configuration without a model, a permission mode or allowed commands leaves them out, and only Claude gets a permission mode', async () => {
  const f = specFixture();
  const codex: AgentConfig = { id: 'c2', name: 'Codex', machineId: 'm', kind: 'codex', permissionMode: 'dontAsk' };
  const { start } = await f.specs.agentSpec(codex, { temporary: 'api-run-2', title: 'Codex', group: '接口运行' });
  assert.equal('permissionMode' in start, false);
  assert.equal('model' in start, false);
  assert.equal('allowedCommands' in start, false);
  const plain: AgentConfig = { id: 'c3', name: 'Claude', machineId: 'm', kind: 'claude' };
  const claude = await f.specs.agentSpec(plain, { temporary: 'api-run-3', title: 'Claude', group: '接口运行' });
  assert.equal(claude.start.permissionMode, 'default');
});

test('a placement of skills that fails still gives the spec; a workspace that cannot be prepared rejects', async () => {
  const f = specFixture();
  f.fail.place = Error('skill 目录不可写');
  const spec = await f.specs.agentSpec(config, { temporary: 'api-run-1', title: '分级', group: '接口运行' });
  assert.equal(spec.start.cwd, '/ws/none/api-run-1');
  assert.equal(f.logged.length, 1);
  f.fail.prepare = Object.assign(Error('机器 machine-b 的客户端不在线'), { code: 'client_offline' });
  await assert.rejects(f.specs.agentSpec(config, { temporary: 'api-run-4', title: '分级', group: '接口运行' }), {
    message: '机器 machine-b 的客户端不在线',
  });
});

test('a temporary workspace is removed from its machine', async () => {
  const f = specFixture();
  await f.specs.removeTemporary('m', 'api-run-1');
  assert.deepEqual(f.removed, [['m', { project: emptyProject, topicId: 'api-run-1' }, 600000]]);
});
