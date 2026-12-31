import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeMachine, saveMachine } from '../machines/operations.ts';
import { Store } from '../server/storage.ts';
import { publicText } from './core.ts';
import type { State } from '../server/storage.ts';
import type { Schedule } from '../schedules/contracts.ts';
import type { Skill } from '../skill-platform/contracts.ts';
import { assert } from '../testing/fixtures.ts';
test('what the logs and the errors of topics show hides the password of a repository URL, and leaves a user without one and the rest of the text as it is', () => {
  assert.equal(
    publicText(
      'git clone https://deploy:ghp_ABC123@github.com/o/r.git 失败：fatal: unable to access https://deploy:ghp_ABC123@github.com/o/r.git/',
    ),
    'git clone https://deploy:[已隐藏]@github.com/o/r.git 失败：fatal: unable to access https://deploy:[已隐藏]@github.com/o/r.git/',
  );
  for (const same of [
    'ssh://git@github.com/example/webapp.git',
    'git@github.com:o/r.git',
    'https://github.com:443/o/r.git',
    'mail me@a.com: now',
    'http://a:b',
  ])
    assert.equal(publicText(same), same);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-log-'));
  try {
    const store = new Store(dir);
    store.log('数据迁移', '项目「x」改为仓库 https://u:secrettoken@h.com/a/b.git 的项目');
    assert.equal(store.data.logs.at(-1)!.message, '项目「x」改为仓库 https://u:[已隐藏]@h.com/a/b.git 的项目');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('a machine has a name and whether Bridge uses it; whatever else a request sends, the Herdr session of before the runtimes included, is dropped', () => {
  const m = normalizeMachine({
    name: ' machine-b ',
    session: 'work',
    enabled: 1,
    type: 'ssh',
    host: 'machine-b',
    port: 22,
    binary: '~/.local/bin/herdr',
    tokenHash: 'x',
  });
  assert.deepEqual(Object.keys(m).sort(), ['enabled', 'id', 'name']);
  assert.deepEqual([m.name, m.enabled], ['machine-b', true]);
  assert.match(m.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(normalizeMachine({ id: 'm', name: 'x' }), { id: 'm', name: 'x', enabled: false });
  assert.throws(() => normalizeMachine({ name: ' ' }), /字段为空或过长/);
});
test('a machine name is one that Herdr takes for the machine of its relay: 1 to 64 ASCII letters, digits, -, _ or .', () => {
  for (const name of ['machine-a', 'gpu-2', 'build_box.lan', 'A'.repeat(64)])
    assert.equal(normalizeMachine({ name }).name, name, name);
  for (const name of ['my laptop', '本机', 'machine-a@home', 'a/b', 'A'.repeat(65)])
    assert.throws(() => normalizeMachine({ name }), /机器名称只能由 1 到 64 个英文字母、数字、-、_ 或 \. 组成/, name);
});
test('saving a machine adds it or changes a disconnected one, refuses a name that another machine has, and tells whether the name changed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-machines-'));
  try {
    const store = new Store(dir);
    const added = saveMachine(store.machines, { name: 'machine-a', enabled: true });
    assert.deepEqual(added.changed, false);
    assert.deepEqual(
      store.data.machines.map((m) => [m.name, m.enabled]),
      [['machine-a', true]],
    );
    const machineB = saveMachine(store.machines, { name: 'machine-b', enabled: true }).machine;
    assert.throws(
      () => saveMachine(store.machines, { name: 'machine-a', enabled: true }),
      /已经有一台叫 machine-a 的机器/,
    );
    assert.throws(
      () => saveMachine(store.machines, { id: machineB.id, name: 'cpu3', enabled: true }),
      /请先断开机器再编辑/,
    );
    machineB.enabled = false;
    assert.throws(
      () => saveMachine(store.machines, { id: machineB.id, name: 'machine-a', enabled: true }),
      /已经有一台叫 machine-a 的机器/,
    );
    assert.equal(saveMachine(store.machines, { id: machineB.id, name: 'machine-b', enabled: true }).changed, false);
    machineB.enabled = false;
    const renamed = saveMachine(store.machines, { id: machineB.id, name: 'cpu3', enabled: true });
    assert.equal(renamed.changed, true);
    assert.equal(renamed.machine, machineB);
    assert.throws(() => saveMachine(store.machines, { id: 'gone', name: 'cpu4', enabled: false }), /机器连接不存在/);
    const saved: State = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.deepEqual(
      saved.machines.map((m) => [m.name, m.enabled]),
      [
        ['machine-a', true],
        ['cpu3', true],
      ],
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('the store keeps projects and agent configurations beside the other collections, and the default configuration; a state file from before has none of them, and the configuration of the latest binding that an older one has is not kept', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-store-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({ machines: [{ id: 'm' }], bindings: [], lastAgentConfigId: 'c' }),
    );
    const old = new Store(dir);
    assert.deepEqual([old.data.projects, old.data.agentConfigs, 'lastAgentConfigId' in old.data], [[], [], false]);
    assert.equal('defaultAgentConfigId' in old.data, false);
    old.data.projects.push({ id: 'p', name: 'webapp', description: '', repos: [], skills: [], workMode: 'isolated' });
    old.data.agentConfigs.push({
      id: 'c',
      name: 'machine-a · Claude',
      machineId: 'm',
      kind: 'claude',
      permissionMode: 'default',
    });
    old.data.defaultAgentConfigId = 'c';
    old.save();
    const saved = new Store(dir);
    assert.deepEqual(
      [saved.data.projects.map((p) => p.id), saved.data.agentConfigs.map((c) => c.id), saved.data.defaultAgentConfigId],
      [['p'], ['c'], 'c'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('a state file with legacy message queues loads only the collections of the state; one from before schedules, skills, projects, agent configurations and kept notices loads none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-store-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({
        machines: [{ id: 'm' }],
        apps: [{ id: 'a' }],
        bindings: [{ id: 'b' }],
        inbox: [{ text: 'old prompt' }],
        outbox: [{ key: 'k' }],
        logs: [{ kind: 'x' }],
      }),
    );
    const store = new Store(dir);
    assert.deepEqual(store.data, {
      machines: [{ id: 'm' }],
      apps: [{ id: 'a' }],
      projects: [],
      agentConfigs: [],
      bindings: [{ id: 'b' }],
      messageCards: [],
      scheduleProposals: [],
      scheduleNotices: [],
      residentSessions: [],
      outageNotices: [],
      topicTasks: [],
      taskRefs: [],
      pluginEvents: [],
      topics: [],
      schedules: [],
      scheduleSecrets: [],
      asks: [],
      skills: [],
      logs: [{ kind: 'x' }],
      notices: [],
    });
    store.data.schedules.push({ id: 's' } as Schedule);
    store.data.skills.push({ name: 'k' } as Skill);
    store.save();
    assert.deepEqual(new Store(dir).data.schedules, [{ id: 's' }]);
    assert.deepEqual(new Store(dir).data.skills, [{ name: 'k' }]);
    store.save();
    assert.ok(!fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes('old prompt'));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
