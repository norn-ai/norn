import test from 'node:test';
import { convertAdopted } from '../capabilities/adopted.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './storage.ts';
import { workspacesOfState, refuseOlderState, dropCutoverRecords } from './migration.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import type { Ask } from '../asks/contracts.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Project } from '../capabilities/contracts.ts';
import type { Schedule } from '../schedules/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import { assert, route, routeConfig, webapp } from '../testing/fixtures.ts';

// A store in a temporary directory with the projects that the releases before projects made of the directories of bindings, each adopting
// its directory on the machine machine-a (m1) or machine-b (m2) and not asked about yet, the bindings that use them by default, and a topic
// that started in one of them.
function adoptedStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
  const store = new Store(dir);
  store.data.machines = [
    { id: 'm1', name: 'machine-a', enabled: true },
    { id: 'm2', name: 'machine-b', enabled: true },
  ];
  const adopting = (id: string, name: string, machineId: string, dir: string): Project => ({
    id,
    name,
    description: '',
    repos: [],
    skills: [],
    workMode: 'shared',
    adopted: { machineId, dir },
  });
  store.data.projects = [
    adopting('p-test', 'test', 'm1', '~/code/test'),
    adopting('p-codex', 'codex-test', 'm1', '~/code/codex-test'),
    adopting('p-herdr', 'herdr', 'm2', '~/code/learning/herdr'),
    adopting('p-webapp', 'webapp', 'm2', '/data/work/webapp'),
    adopting('p-webapp-2', 'webapp 2', 'm2', '~/code/webapp'),
    adopting('p-helper', 'helper-desk', 'm1', '~/helper-desk'),
  ];
  const binding = (id: string, defaultProjectId?: string): Binding => ({
    id,
    name: '飞书群聊',
    appId: 'a',
    chatId: 'oc_' + id,
    chatType: defaultProjectId ? 'group' : 'p2p',
    requireMention: Boolean(defaultProjectId),
    enabled: true,
    ...(defaultProjectId && { defaultProjectId }),
  });
  store.data.bindings = [
    binding('b1'),
    binding('b2', 'p-test'),
    binding('b3', 'p-codex'),
    binding('b4', 'p-herdr'),
    binding('b5', 'p-webapp'),
    binding('b6', 'p-webapp-2'),
    binding('b7', 'p-webapp-2'),
    binding('b8', 'p-helper'),
  ];
  store.data.topics = [
    {
      id: 't6',
      bindingId: 'b7',
      appId: 'a',
      chatId: 'oc_b7',
      rootId: 'om_6',
      title: 't',
      state: 'failed',
      error: '',
      messageIds: [],
      reactions: [],
      cards: [],
      createdAt: 1,
      machineId: 'm2',
      projectId: 'p-webapp-2',
      cwd: '~/code/webapp/',
    },
  ];
  store.save();
  return {
    dir,
    store,
    close() {
      fs.rmSync(dir, { recursive: true });
    },
  };
}
// The inspectDirectory of a machine that has the origins in origins by '<machine id> <directory>', null for any other directory, or the
// error there; calls records the directories asked as the same keys.
function fakeInspect(origins: Record<string, string | Error | null>) {
  const calls: string[] = [];
  return {
    calls,
    inspect: async (m: Machine, dir: string) => {
      const key = m.id + ' ' + dir;
      calls.push(key);
      await null;
      const o = origins[key] ?? null;
      if (o instanceof Error) throw o;
      return { origin: o };
    },
  };
}
test('once the client of a machine is connected, a migrated project whose directory is the root of a repository with an origin becomes an isolated project of that repository, which loses the directory and is named after it; projects of one origin merge and take over bindings and topics; the others are asked only once', async () => {
  const f = adoptedStore();
  try {
    const p = (name: string) => f.store.data.projects.find((x) => x.name === name)!,
      ids = Object.fromEntries(f.store.data.projects.map((x) => [x.name, x.id])),
      [m1, m2] = f.store.data.machines;
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': 'git@github.com:bezhai/herdr-self.git',
      'm2 /data/work/webapp': 'git@github.com:example/webapp.git',
      'm2 ~/code/webapp': 'https://github.com/example/webapp.git',
    });
    await convertAdopted(f.store.capabilities, m2, fake.inspect);
    assert.deepEqual(fake.calls, ['m2 ~/code/learning/herdr', 'm2 /data/work/webapp', 'm2 ~/code/webapp']);
    const repo = (name: string, url: string) => ({
      name,
      description: '',
      repos: [url],
      skills: [],
      workMode: 'isolated',
    });
    assert.deepEqual(f.store.data.projects.map(({ id, ...x }) => x).slice(2), [
      repo('herdr-self', 'git@github.com:bezhai/herdr-self.git'),
      repo('webapp', 'git@github.com:example/webapp.git'),
      {
        name: 'helper-desk',
        description: '',
        repos: [],
        skills: [],
        workMode: 'shared',
        adopted: { machineId: 'm1', dir: '~/helper-desk' },
      },
    ]);
    // The project that merged is gone: its bindings and topics are the other one's now, and the topic keeps the directory it started in.
    assert.deepEqual(
      f.store.data.bindings.filter((b) => ['b4', 'b5', 'b6', 'b7'].includes(b.id)).map((b) => b.defaultProjectId),
      [ids.herdr, ids.webapp, ids.webapp, ids.webapp],
    );
    assert.deepEqual(
      f.store.data.topics.filter((t) => t.id === 't6').map((t) => [t.projectId, t.cwd]),
      [[ids.webapp, '~/code/webapp/']],
    );
    assert.equal(
      f.store.data.projects.some((x) => x.id === ids['webapp 2']),
      false,
    );
    assert.deepEqual(new Store(f.dir).data.projects, f.store.data.projects);
    assert.deepEqual(
      f.store.data.logs.map((l) => l.message),
      [
        '项目「herdr」改为仓库 git@github.com:bezhai/herdr-self.git 的项目，改名为「herdr-self」',
        '项目「webapp」改为仓库 git@github.com:example/webapp.git 的项目',
        '项目「webapp 2」的仓库与项目「webapp」相同，已合并到它',
      ],
    );
    // The projects of the other machine are not asked, and the machine of a project that is not a repository is asked once.
    const other = fakeInspect({});
    await convertAdopted(f.store.capabilities, m1, other.inspect);
    assert.deepEqual(other.calls, ['m1 ~/code/test', 'm1 ~/code/codex-test', 'm1 ~/helper-desk']);
    assert.deepEqual(p('test').adopted, { machineId: 'm1', dir: '~/code/test', inspected: true });
    await convertAdopted(f.store.capabilities, m1, other.inspect);
    await convertAdopted(f.store.capabilities, m2, fake.inspect);
    assert.equal(other.calls.length, 3);
    assert.equal(fake.calls.length, 3);
  } finally {
    f.close();
  }
});
test('a project whose name was changed since the migration keeps it when it becomes a repository project, and one that joins a repository project that exists goes into it; a directory that cannot be asked about is asked again next time', async () => {
  const f = adoptedStore();
  try {
    const [, m2] = f.store.data.machines,
      herdr = f.store.data.projects.find((x) => x.name === 'herdr')!,
      existing = f.store.data.projects.find((x) => x.name === 'webapp')!;
    herdr.name = '我的 herdr';
    const known: Project = {
      id: 'known',
      name: '示例',
      description: '投放',
      repos: ['git@github.com:example/webapp'],
      skills: ['helper'],
      workMode: 'isolated',
    };
    f.store.data.projects.push(known);
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': 'git@github.com:bezhai/herdr-self.git',
      'm2 /data/work/webapp': 'ssh://git@github.com/example/webapp.git',
      'm2 ~/code/webapp': Error('机器 machine-b 离线：它的 Bridge 客户端没有连上'),
    });
    await convertAdopted(f.store.capabilities, m2, fake.inspect);
    assert.deepEqual(
      [herdr.name, herdr.repos, herdr.adopted],
      ['我的 herdr', ['git@github.com:bezhai/herdr-self.git'], undefined],
    );
    // The existing project of that repository takes over, with its own name, description and skills.
    assert.equal(f.store.data.projects.includes(existing), false);
    assert.deepEqual([known.name, known.description, known.skills], ['示例', '投放', ['helper']]);
    assert.deepEqual(f.store.data.bindings.find((b) => b.id === 'b5')!.defaultProjectId, 'known');
    const failed = f.store.data.projects.find((x) => x.name === 'webapp 2')!;
    assert.deepEqual(failed.adopted, { machineId: 'm2', dir: '~/code/webapp' });
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
      ['项目「webapp 2」的目录没能检查：机器 machine-b 离线：它的 Bridge 客户端没有连上'],
    );
    const retry = fakeInspect({});
    await convertAdopted(f.store.capabilities, m2, retry.inspect);
    assert.deepEqual(retry.calls, ['m2 ~/code/webapp']);
    assert.equal(failed.adopted!.inspected, true);
  } finally {
    f.close();
  }
});
test('a directory whose origin is a local path or no address Bridge can clone stays a shared directory project, asked once and logged, and does not keep the projects after it from being converted', async () => {
  const f = adoptedStore();
  try {
    const [, m2] = f.store.data.machines,
      local = f.store.data.projects.find((x) => x.name === 'herdr')!;
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': '/srv/git/herdr.git',
      'm2 /data/work/webapp': 'file:///srv/git/webapp.git',
      'm2 ~/code/webapp': 'git@github.com:example/webapp.git',
    });
    await convertAdopted(f.store.capabilities, m2, fake.inspect);
    assert.deepEqual(fake.calls, ['m2 ~/code/learning/herdr', 'm2 /data/work/webapp', 'm2 ~/code/webapp']);
    assert.deepEqual(
      [local.repos, local.workMode, local.adopted],
      [[], 'shared', { machineId: 'm2', dir: '~/code/learning/herdr', inspected: true }],
    );
    assert.deepEqual(
      f.store.data.projects.find((x) => x.name === 'webapp 2')?.repos ??
        f.store.data.projects.find((x) => x.name === 'webapp')?.repos,
      ['git@github.com:example/webapp.git'],
    );
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
      [
        '项目「herdr」的目录是仓库，但它的 origin（/srv/git/herdr.git）不是可以 clone 的远程地址，仍是共用目录的项目',
        '项目「webapp」的目录是仓库，但它的 origin（file:///srv/git/webapp.git）不是可以 clone 的远程地址，仍是共用目录的项目',
      ],
    );
    await convertAdopted(f.store.capabilities, m2, fake.inspect);
    assert.equal(fake.calls.length, 3);
  } finally {
    f.close();
  }
});
test('a project that was removed or changed while its directory was being asked about is left as it is', async () => {
  const f = adoptedStore();
  try {
    const [, m2] = f.store.data.machines,
      [gone, changed] = f.store.data.projects.filter((x) => x.adopted?.machineId === 'm2');
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': 'git@github.com:bezhai/herdr-self.git',
      'm2 /data/work/webapp': 'git@github.com:example/webapp.git',
    });
    const inspect = async (m: Machine, dir: string) => {
      const r = await fake.inspect(m, dir);
      if (dir.endsWith('herdr')) f.store.data.projects = f.store.data.projects.filter((x) => x !== gone);
      else delete changed.adopted;
      return r;
    };
    await convertAdopted(f.store.capabilities, m2, inspect);
    assert.equal(f.store.data.projects.includes(gone), false);
    assert.deepEqual([changed.repos, changed.adopted], [[], undefined]);
  } finally {
    f.close();
  }
});

const webappProject = { ...webapp, id: 'g' };
// The workspace record of the capability layer (see Workspaces) starts, in the release that brings it, from the records of the plugins
// that held workspaces before: so routing avoids the branch of every workspace that was there, and a later start does not fill it again.
test('the workspace record starts from the topics, the runs of schedules and the workspaces they release and the background asks, so that routing avoids their branches; it is filled once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-workspaces-'));
  const database = path.join(dir, 'tasks.db');
  try {
    const store = new Store(dir);
    store.data.projects = [webappProject];
    store.data.topics = [
      { id: 't1', routed: true, machineId: 'm', projectId: 'g', branch: 'feat/topic', state: 'closed' } as Topic,
    ];
    store.data.schedules = [
      {
        id: 's1',
        active: { n: 2, machineId: 'm', agentConfigId: 'c', projectId: 'g', branch: 'feat/run' },
        releasing: [{ n: 1, machineId: 'm', workspace: { projectId: 'g', branch: 'feat/released' } }],
      } as Schedule,
    ];
    store.data.asks = [{ id: 'k1', machineId: 'm', projectId: 'g', branch: 'feat/ask', state: 'closed' } as Ask];
    const first = new Workspaces(database, { initial: () => workspacesOfState(store.data, []) });
    const routed = [];
    for (const name of ['feat/topic', 'feat/run', 'feat/released', 'feat/ask']) {
      const { branch } = await routeTask({
        store,
        askModel: async () => `BRANCH=${name}`,
        label: route.name,
        task: '修复登录页',
        projectId: 'g',
        candidates: [routeConfig],
        workspace: `new-${name}`,
        workspaces: first,
      });
      routed.push(branch);
    }
    assert.deepEqual(routed, ['feat/topic-2', 'feat/run-2', 'feat/released-2', 'feat/ask-2']);
    first.close();
    // A later start finds the record there, and what the plugins hold then is not taken into it again.
    store.data.topics.push({ id: 't2', routed: true, machineId: 'm', projectId: 'g', branch: 'feat/later' } as Topic);
    const again = new Workspaces(database, { initial: () => workspacesOfState(store.data, []) });
    const { branch } = await routeTask({
      store,
      askModel: async () => 'BRANCH=feat/later',
      label: route.name,
      task: '修复登录页',
      projectId: 'g',
      candidates: [routeConfig],
      workspace: 'new-later',
      workspaces: again,
    });
    assert.equal(branch, 'feat/later');
    again.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
// The start check (see refuseOlderState): a state directory that a release before norn-d3558129952d left, which no release since migrates,
// is refused with the release to go through, and the check writes nothing there, so that the release before still starts on it.
const olderRefusal = '状态目录来自更早的发布版：先更新到 norn-d3558129952d，再更新到这个发布版';

// A state directory whose state file holds state and, when database is given, whose database of the task core is made by those
// statements.
function stateDirectory(state: object, database?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-older-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  if (database) {
    const db = new DatabaseSync(path.join(dir, 'tasks.db'));
    db.exec(database);
    db.close();
  }
  return dir;
}

// The tables that the polled runtime of 6A kept its processes, the inputs that it delivered and its events in, and the table of the batch
// of the cutover to the event streams of the machines, as those releases made them.
const polledTables = `create table runtime_processes(process text primary key, machine text, ref text, state text, exited_at integer, data text);
  create table runtime_deliveries(process text, input text, state text);
  create table runtime_events(seq integer primary key, machine text, process text, body text)`;
const cutoverTables = `create table runtime_migration(batch text primary key, snapshot text, paused integer, complete integer);
  create table runtime_imports(machine text primary key, old_cursor text, old_max integer, receipt text, plan text, sessions text,
    confirmed integer default 0, error text)`;
// The database of a state whose cutover is done: the polled records are gone, the position of each machine is one of its stream, and the
// owner opened the business.
const cutOver = `create table api_runs(id text, session text, conversation text, state text);
  create table session_runtime_cursors(machine text primary key, cursor text not null);
  insert into session_runtime_cursors values('m', 'stream-m:12');
  ${cutoverTables};
  insert into runtime_migration values('b1', 'snapshot', 0, 1);
  insert into runtime_imports(machine, old_cursor, old_max, receipt, sessions, confirmed) values('m', '7', 7, '{}', '[]', 1)`;

// The files of dir with what each holds, to tell that the check wrote nothing.
const filesOf = (dir: string) =>
  Object.fromEntries(
    fs
      .readdirSync(dir)
      .sort()
      .map((name) => [name, fs.readFileSync(path.join(dir, name)).toString('base64')]),
  );

// A state as the releases since norn-ebdfd59e95ee write it: a machine, a binding with a resident, an open topic with a session, a schedule
// with an active run, and a background ask that a topic asked, under the consumer of the topic.
const currentState = {
  machines: [{ id: 'm', name: 'machine-a', enabled: true }],
  projects: [{ ...webapp, id: 'g' }],
  agentConfigs: [routeConfig],
  defaultAgentConfigId: routeConfig.id,
  bindings: [{ ...route, resident: { projectId: 'g', agentConfigId: routeConfig.id } }],
  topics: [
    {
      id: 't1',
      bindingId: route.id,
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_1',
      title: '修复登录',
      state: 'open',
      session: 't1',
      machineId: 'm',
      error: '',
      messageIds: ['om_1'],
      reactions: [],
      cards: [],
      createdAt: 1,
      proposal: {
        id: 'p1',
        kind: 'add',
        fields: { mode: 'run', cron: '0 9 * * *', timeZone: 'UTC', task: '看看告警' },
        messageId: 'om_p',
        expiresAt: 2,
      },
    },
  ],
  schedules: [
    {
      id: 's1',
      bindingId: route.id,
      mode: 'run',
      task: '看看告警',
      active: { n: 1, due: 1, at: 1, startedAt: 1, machineId: 'm', agentConfigId: routeConfig.id, session: 's1:1' },
    },
  ],
  asks: [
    {
      id: 'k1',
      asker: { external: 'topic:t1' },
      askers: { i1: { external: 'topic:t1' }, i2: { session: 'k0' } },
      state: 'open',
    },
  ],
  residentInboxes: [],
};

test('the start check refuses a state directory that a release before norn-d3558129952d wrote, with the release to update to first and what it found, and writes nothing there; a state of the releases since passes, and so does a directory without a state', () => {
  const machine = currentState.machines[0];
  const binding = currentState.bindings[0];
  const topic = currentState.topics[0];
  const schedule = currentState.schedules[0];
  // Each shape, the state that has it, what the refusal names, and the statements that make the database of the task core, if any.
  const older: [string, object, string, string?][] = [
    [
      'a machine reached over SSH',
      { machines: [{ ...machine, type: 'ssh', host: 'machine-a.example', port: 22 }] },
      '机器 m 的 type、host、port',
    ],
    [
      'a machine with the path of its herdr',
      { machines: [{ ...machine, binary: '~/.local/bin/herdr' }] },
      '机器 m 的 binary',
    ],
    ['a machine that names its herdr session', { machines: [{ ...machine, session: 'default' }] }, '机器 m 的 session'],
    [
      'a binding with the machine, directory and kind of its topics',
      { bindings: [{ ...binding, machineId: 'm', cwd: '~/code/app', kind: 'claude' }] },
      `会话绑定 ${binding.id} 的 cwd、kind、machineId`,
    ],
    [
      'a binding with the herdr workspaces of its topics',
      { bindings: [{ ...binding, workspaces: { m: 'w1' } }] },
      `会话绑定 ${binding.id} 的 workspaces`,
    ],
    [
      'a binding with its own agent configuration',
      { bindings: [{ ...binding, defaultAgentConfigId: routeConfig.id }] },
      `会话绑定 ${binding.id} 的 defaultAgentConfigId`,
    ],
    [
      'the agent configuration of the latest binding',
      { lastAgentConfigId: routeConfig.id },
      'state.json 的 lastAgentConfigId',
    ],
    [
      'a topic that names the herdr pane of its agent',
      { topics: [{ ...topic, paneId: 'w1:p1', tabId: 'w1:t1' }] },
      '话题 t1 的 paneId、tabId',
    ],
    [
      'a topic that follows its agent itself',
      { topics: [{ ...topic, agent: 'w1:p1', agentName: 'feishu-t1' }] },
      '话题 t1 的 agentName',
    ],
    [
      'an adopted topic whose agent waits to be taken over again',
      { topics: [{ ...topic, adoptRef: 'w1:p1' }] },
      '话题 t1 的 adoptRef',
    ],
    ['a schedule of mode new', { schedules: [{ ...schedule, mode: 'new' }] }, '定时任务 s1 的 mode new'],
    [
      'a proposal of a schedule of mode new',
      { topics: [{ ...topic, proposal: { ...topic.proposal, fields: { ...topic.proposal.fields, mode: 'new' } } }] },
      '话题 t1 的定时任务提议的 mode new',
    ],
    [
      'an active run that follows its agent itself',
      { schedules: [{ ...schedule, active: { ...schedule.active, agent: 'w1:p2', agentName: 'schedule-s1' } }] },
      '定时任务 s1 的 active 的 agent、agentName',
    ],
    [
      'a run that went to a topic before topics ran on sessions, whose session is still to be let go of',
      { schedules: [{ ...schedule, releasing: [{ n: 1, machineId: 'm', session: 's1:1', release: true }] }] },
      '定时任务 s1 的 releasing 里第 1 次运行的 release',
    ],
    [
      'a background ask that a topic asked by its id',
      { asks: [{ ...currentState.asks[0], asker: { topic: 't1' } }] },
      '后台会话 k1 按话题 ID 记下的提请求方',
    ],
    [
      'what waited for a resident in the inbox of its chat',
      {
        residentInboxes: [
          { bindingId: route.id, items: [{ kind: 'notice', id: 'n1', at: 1, text: '周报' }], seen: [] },
        ],
      },
      'residentInboxes 里的 1 个收件箱',
    ],
    [
      'runs through the interface that follow their agents themselves',
      {},
      'tasks.db 的 api_runs 表的 agent_name 列',
      'create table api_runs(id text, agent text, agent_name text, state text)',
    ],
    ...['runtime_processes', 'runtime_deliveries', 'runtime_events'].map((table): [string, object, string, string] => [
      `what the polled runtime of 6A kept in ${table}`,
      {},
      `tasks.db 的 ${table} 表里的运行记录`,
      `${polledTables}; insert into ${table}(${table === 'runtime_events' ? 'seq' : 'process'}) values(1)`,
    ]),
    [
      'the position of a machine in the events of the polled runtime of 6A',
      {},
      'tasks.db 里机器 m 的运行时游标 12',
      `${polledTables}; create table session_runtime_cursors(machine text primary key, cursor text not null);
        insert into session_runtime_cursors values('m', '12')`,
    ],
    [
      'a cutover whose machines still import their processes',
      {},
      'tasks.db 里没有完成的切换批次 b1',
      `${cutOver}; update runtime_migration set paused = 0, complete = 0; update runtime_imports set confirmed = 0`,
    ],
    [
      'a cutover whose business the owner has not opened yet',
      {},
      'tasks.db 里没有完成的切换批次 b1',
      `${cutOver}; update runtime_migration set paused = 1`,
    ],
    [
      'several shapes at once',
      {
        topics: [
          { ...topic, adoptRef: 'w1:p1' },
          { ...topic, id: 't2', adoptRef: 'w1:p3' },
        ],
        lastAgentConfigId: 'c',
      },
      'state.json 的 lastAgentConfigId；话题 t1 的 adoptRef；话题 t2 的 adoptRef',
    ],
    [
      'more shapes than the refusal names, of which it names the first five and counts all',
      { topics: Array.from({ length: 8 }, (_, i) => ({ ...topic, id: `t${i + 1}`, adoptRef: `w1:p${i + 1}` })) },
      '话题 t1 的 adoptRef；话题 t2 的 adoptRef；话题 t3 的 adoptRef；话题 t4 的 adoptRef；话题 t5 的 adoptRef 等 8 处',
    ],
  ];
  const dirs: string[] = [];
  try {
    for (const [shape, change, found, database] of older) {
      const dir = stateDirectory({ ...currentState, ...change }, database);
      dirs.push(dir);
      const before = filesOf(dir);
      assert.throws(() => refuseOlderState(dir), { message: `${olderRefusal}。找到：${found}` }, shape);
      assert.deepEqual(filesOf(dir), before, shape);
    }
    // A state whose cutover is done, the empty tables that a fresh installation of 6A left, and a fresh installation since.
    const current = stateDirectory(currentState, `${cutOver}; ${polledTables}`);
    const fresh = stateDirectory(
      currentState,
      'create table api_runs(id text, session text, conversation text, state text)',
    );
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-older-'));
    dirs.push(current, fresh, empty);
    const before = filesOf(current);
    refuseOlderState(current);
    refuseOlderState(fresh);
    refuseOlderState(empty);
    refuseOlderState(path.join(empty, 'not-there'));
    assert.deepEqual(filesOf(current), before);
    assert.deepEqual(fs.readdirSync(empty), []);
  } finally {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// What the cutover to the event streams of the machines left and no release since reads (see dropCutoverRecords): the seal of its batch in
// the state directory, and its batch and the imports of the machines in the database of the task core. The records of the sessions stay as
// they are, and so does what the cutover left beside the state directory.
test('the start takes away the batch, the imports and the seal of a cutover that is done, and keeps the positions of the machines', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cutover-'));
  const dir = path.join(parent, 'state');
  const empty = path.join(parent, 'empty');
  try {
    fs.mkdirSync(dir);
    fs.mkdirSync(empty);
    const db = new DatabaseSync(path.join(dir, 'tasks.db'));
    db.exec(cutOver);
    db.close();
    fs.writeFileSync(path.join(dir, 'runtime-seal.json'), JSON.stringify({ batch: 'b1' }));
    fs.writeFileSync(path.join(parent, '.norn-cancelled-b0'), JSON.stringify({ cancelled: 'b0' }));
    const tables = () => {
      const db = new DatabaseSync(path.join(dir, 'tasks.db'), { readOnly: true });
      try {
        const names = db.prepare("select name from sqlite_schema where type = 'table' order by name").all();
        const cursors = db.prepare('select * from session_runtime_cursors').all();
        return { names: names.map((row) => row.name), cursors: cursors.map((row) => ({ ...row })) };
      } finally {
        db.close();
      }
    };
    for (let start = 0; start < 2; start++) {
      dropCutoverRecords(dir);
      assert.deepEqual(tables(), {
        names: ['api_runs', 'session_runtime_cursors'],
        cursors: [{ machine: 'm', cursor: 'stream-m:12' }],
      });
      assert.deepEqual(fs.readdirSync(dir), ['tasks.db']);
    }
    assert.ok(fs.existsSync(path.join(parent, '.norn-cancelled-b0')));
    dropCutoverRecords(empty);
    dropCutoverRecords(path.join(parent, 'not-there'));
    assert.deepEqual(fs.readdirSync(empty), []);
    assert.ok(!fs.existsSync(path.join(parent, 'not-there')));
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
