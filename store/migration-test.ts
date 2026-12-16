import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './core.ts';
import {
  migrateBindings,
  convertAdopted,
  migrateAgentReferences,
  migrateSchedules,
  migrateBindingConfigs,
  migrateConsumerCursors,
  migrateTopics,
  workspacesOfState,
} from './migration.ts';
import { Workspaces } from '../capabilities/workspaces.ts';
import { routeTask } from '../capabilities/task-routing.ts';
import { Sessions } from '../sessions/sessions.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { FakeAgentRuntime } from '../testing/fake-agent-runtime.ts';
import { topicConsumer } from '../topics/topics.ts';
import type { Ask, Binding, Machine, AgentConfig, Project, Schedule, Topic } from './state.ts';
import type { Consumer, SessionEvent } from '../sessions/session-types.ts';
import {
  askFixture,
  assert,
  notice,
  oldBinding,
  route,
  routeConfig,
  topicFixture,
  webapp,
} from '../testing/fixtures.ts';
import type { TopicOptions } from '../testing/fixtures.ts';
const oldBindings = () => [
  oldBinding('b1', {
    name: '飞书私聊',
    machineId: 'm1',
    cwd: '~/code/test',
    kind: 'claude',
    requireMention: false,
    workspaceId: 'wD',
  }),
  oldBinding('b2', { machineId: 'm1', cwd: '~/code/test', kind: 'claude', permissionMode: 'auto', workspaceId: 'wA' }),
  oldBinding('b3', { machineId: 'm1', cwd: '~/code/codex-test', kind: 'codex' }),
  oldBinding('b4', { machineId: 'm2', cwd: '~/code/learning/herdr', kind: 'codex' }),
  oldBinding('b5', { machineId: 'm2', cwd: '/data/work/webapp', kind: 'claude', permissionMode: 'auto' }),
  oldBinding('b6', { machineId: 'm2', cwd: '~/code/webapp', kind: 'claude', permissionMode: 'auto' }),
  oldBinding('b7', { machineId: 'm2', cwd: '~/code/webapp/', kind: 'codex' }),
  oldBinding('b8', {
    machineId: 'm1',
    cwd: '~/helper-desk',
    kind: 'claude',
    permissionMode: 'default',
    requireMention: false,
  }),
];
// A store in a temporary directory whose state file is an old one: the machines machine-a (m1) and machine-b (m2), oldBindings and some topics.
function oldStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-')),
    topic = {
      appId: 'a',
      chatId: 'oc',
      rootId: 'om',
      machineId: 'm1',
      workspaceId: '',
      tabId: '',
      paneId: '',
      agentName: 'x',
      title: 't',
      error: '',
      messageIds: [],
      replySeq: 0,
      reactions: [],
      cards: [],
      createdAt: 1,
    };
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      machines: [
        { id: 'm1', name: 'machine-a', enabled: true },
        { id: 'm2', name: 'machine-b', enabled: true },
      ],
      apps: [],
      bindings: oldBindings(),
      topics: [
        { ...topic, id: 't1', bindingId: 'b1', state: 'closed' },
        { ...topic, id: 't2', bindingId: 'b2', state: 'ready', worktree: { branch: 'x', path: '/w/x', root: '/w' } },
        { ...topic, id: 't3', bindingId: 'b2', state: 'choosing', machineId: '', adopted: { picker: 'om_card' } },
        { ...topic, id: 't4', bindingId: 'b3', state: 'ready', adopted: { kind: 'claude' } },
        { ...topic, id: 't5', bindingId: 'gone', state: 'closed' },
        { ...topic, id: 't6', bindingId: 'b7', state: 'failed', machineId: 'm2' },
      ],
      schedules: [
        {
          id: 's1',
          bindingId: 'b2',
          mode: 'new',
          cron: '0 9 * * *',
          timeZone: 'UTC',
          task: 'x',
          paused: false,
          createdBy: {},
          createdAt: 1,
          handledUntil: 1,
          count: 0,
          runs: [],
        },
      ],
    }),
  );
  return {
    dir,
    store: new Store(dir),
    close() {
      fs.rmSync(dir, { recursive: true });
    },
  };
}
// A state file as the control plane wrote it before the runtime interface: topics named their agent by herdr's pane and kept its workspace
// and tab, and a binding kept the herdr workspace of its topics on each machine.
function stateBeforeRuntime() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-runtime-'));
  const topic = {
    bindingId: 'b',
    appId: 'a',
    chatId: 'oc_1',
    machineId: 'm',
    agentName: 'feishu-1',
    title: 't',
    error: '',
    messageIds: ['om_1'],
    replySeq: 0,
    reactions: [],
    cards: [],
    createdAt: 1,
  };
  const ready = {
    ...topic,
    id: 'ready',
    rootId: 'om_1',
    workspaceId: 'w1',
    tabId: 'w1:t1',
    paneId: 'w1:p1',
    state: 'ready',
    replySeq: 12,
    blockedSeq: 30,
    reactions: [{ messageId: 'om_2', reactionId: 'r_2', stateSeq: 31 }],
    cards: [{ requestId: 4, messageId: 'om_card', title: '权限确认 · Bash' }],
    cot: { cotId: 'c1', messageId: 'om_cot', origin: 'om_2', stateSeq: 31, toolSeq: 77, waiting: true },
    endRequest: { outcome: 'achieved', reason: 'done', stateSeq: 32 },
    session: { agent: 'claude', id: 's-1' },
    routed: true,
    cwd: '/ws/p',
  };
  const adopted = {
    ...topic,
    id: 'adopted',
    rootId: 'om_3',
    workspaceId: 'w2',
    tabId: 'w2:t5',
    paneId: 'w2:p9',
    agentName: 'reviewer',
    state: 'ready',
    replySeq: 5,
    adopted: { picker: 'om_picker', kind: 'codex', session: 's-2' },
  };
  const closed = {
    ...topic,
    id: 'closed',
    rootId: 'om_4',
    workspaceId: 'w1',
    tabId: 'w1:t2',
    paneId: 'w1:p2',
    state: 'closed',
    replySeq: 3,
    endedAt: 9,
  };
  const choosing = {
    ...topic,
    id: 'choosing',
    rootId: 'om_5',
    machineId: '',
    workspaceId: '',
    tabId: '',
    paneId: '',
    state: 'choosing',
    adopted: { picker: 'om_p2' },
  };
  const failed = {
    ...topic,
    id: 'failed',
    rootId: 'om_6',
    workspaceId: '',
    tabId: '',
    paneId: '',
    state: 'failed',
    error: 'x',
  };
  const binding = {
    id: 'b',
    name: '群',
    appId: 'a',
    chatId: 'oc_1',
    chatType: 'group',
    requireMention: false,
    enabled: true,
    defaultAgentConfigId: 'c',
  };
  const machine = { id: 'm', name: 'machine-b', enabled: true };
  const state = {
    machines: [
      { ...machine, session: 'default' },
      { id: 'm2', name: 'machine-a', session: 'work', enabled: false },
    ],
    bindings: [
      { ...binding, workspaces: { m: 'w1' } },
      { ...binding, id: 'b2', chatId: 'oc_2' },
    ],
    topics: [ready, adopted, closed, choosing, failed],
  };
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  return { dir, state, binding, machine, close: () => fs.rmSync(dir, { recursive: true }) };
}
// A state file as the control plane wrote it while each binding had its agent configuration: the owner's direct chat runs as c3, a group
// open to its members as c1, another group as c2, and the latest binding was made with last.
const configuredState = (last?: string) => ({
  machines: [
    { id: 'm1', name: 'machine-a', enabled: true, tokenHash: 'h1' },
    { id: 'm2', name: 'machine-b', enabled: true, tokenHash: 'h2' },
  ],
  apps: [{ id: 'a', name: 'bot', appId: 'cli_bot', allowedUsers: ['ou_owner'], enabled: true }],
  projects: [{ id: 'p', name: 'webapp', description: '示例应用', repos: [], skills: [], workMode: 'shared' }],
  agentConfigs: [
    { id: 'c1', name: 'machine-a · Claude · auto', machineId: 'm1', kind: 'claude', permissionMode: 'auto' },
    { id: 'c2', name: 'machine-b · Codex', machineId: 'm2', kind: 'codex' },
    { id: 'c3', name: 'machine-a · Claude', machineId: 'm1', kind: 'claude', permissionMode: 'bypassPermissions' },
  ],
  bindings: [
    { id: 'g1', name: '需求群', appId: 'a', chatId: 'oc_g1', chatType: 'group', requireMention: true, enabled: true },
    { id: 'dm', name: '私聊', appId: 'a', chatId: 'oc_dm', chatType: 'p2p', requireMention: false, enabled: true },
    { id: 'g2', name: '告警群', appId: 'a', chatId: 'oc_g2', chatType: 'group', requireMention: true, enabled: true },
  ].map((b, i) => ({
    ...b,
    ...(b.chatType === 'group' && { defaultProjectId: 'p' }),
    ...(b.id === 'g1' && { access: 'members' }),
    defaultAgentConfigId: ['c1', 'c3', 'c2'][i],
  })),
  topics: [{ id: 't', bindingId: 'g1', machineId: 'm1', agentConfigId: 'c1', state: 'ready', routed: true }],
  schedules: [],
  skills: [],
  logs: [],
  notices: [],
  ...(last && { lastAgentConfigId: last }),
});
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
test('every old binding becomes a binding of the same id with a default agent configuration and, for a group, a default project that adopts its old directory as a shared project; bindings of one machine and directory share a project, bindings of one machine, kind and permission mode a configuration', () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
    const { projects, agentConfigs, bindings } = f.store.data,
      by = (name: string) => projects.find((p) => p.name === name)!,
      config = (name: string) => agentConfigs.find((c) => c.name === name)!;
    const adopt = (machineId: string, dir: string) => ({
      workMode: 'shared',
      description: '',
      repos: [],
      skills: [],
      adopted: { machineId, dir },
    });
    assert.deepEqual(
      projects.map(({ id, ...p }) => p),
      [
        { name: 'test', ...adopt('m1', '~/code/test') },
        { name: 'codex-test', ...adopt('m1', '~/code/codex-test') },
        { name: 'herdr', ...adopt('m2', '~/code/learning/herdr') },
        { name: 'webapp', ...adopt('m2', '/data/work/webapp') },
        { name: 'webapp 2', ...adopt('m2', '~/code/webapp') },
        { name: 'helper-desk', ...adopt('m1', '~/helper-desk') },
      ],
    );
    assert.deepEqual(
      agentConfigs.map(({ id, ...c }) => c),
      [
        { name: 'machine-a · Claude · default', machineId: 'm1', kind: 'claude', permissionMode: 'default' },
        { name: 'machine-a · Claude · auto', machineId: 'm1', kind: 'claude', permissionMode: 'auto' },
        { name: 'machine-a · Codex', machineId: 'm1', kind: 'codex' },
        { name: 'machine-b · Codex', machineId: 'm2', kind: 'codex' },
        { name: 'machine-b · Claude', machineId: 'm2', kind: 'claude', permissionMode: 'auto' },
      ],
    );
    const group = (id: string, project: string, cfg: string, fields: object = {}) => ({
      id,
      name: '飞书群聊',
      appId: 'a',
      chatId: 'oc_' + id,
      chatType: 'group',
      requireMention: true,
      enabled: true,
      defaultProjectId: by(project).id,
      defaultAgentConfigId: config(cfg).id,
      ...fields,
    });
    assert.deepEqual(bindings, [
      {
        id: 'b1',
        name: '飞书私聊',
        appId: 'a',
        chatId: 'oc_b1',
        chatType: 'p2p',
        requireMention: false,
        enabled: true,
        defaultAgentConfigId: config('machine-a · Claude · default').id,
      },
      group('b2', 'test', 'machine-a · Claude · auto'),
      group('b3', 'codex-test', 'machine-a · Codex'),
      group('b4', 'herdr', 'machine-b · Codex'),
      group('b5', 'webapp', 'machine-b · Claude'),
      group('b6', 'webapp 2', 'machine-b · Claude'),
      group('b7', 'webapp 2', 'machine-b · Codex'),
      group('b8', 'helper-desk', 'machine-a · Claude · default', { requireMention: false }),
    ]);
    // Topics keep the directory they started in, and what they started with; those that adopted an agent, and the ones of no binding, are left alone.
    const topic = (id: string) => f.store.data.topics.find((t) => t.id === id)!;
    assert.deepEqual(
      [topic('t1').projectId, topic('t1').agentConfigId, topic('t1').cwd],
      [by('test').id, config('machine-a · Claude · default').id, '~/code/test'],
    );
    assert.deepEqual(
      [topic('t2').projectId, topic('t2').agentConfigId, topic('t2').cwd],
      [by('test').id, config('machine-a · Claude · auto').id, '~/code/test'],
    );
    assert.deepEqual(
      [topic('t6').projectId, topic('t6').agentConfigId, topic('t6').cwd],
      [by('webapp 2').id, config('machine-b · Codex').id, '~/code/webapp/'],
    );
    for (const id of ['t3', 't4', 't5'])
      for (const k of ['projectId', 'agentConfigId', 'cwd']) assert.equal(k in topic(id), false, id + ' ' + k);
    assert.deepEqual(
      f.store.data.schedules.map((s) => [s.id, s.bindingId]),
      [['s1', 'b2']],
    );
    // It is saved, and logged once for the whole state with a line per project that tells where its directory is.
    assert.deepEqual(new Store(f.dir).data.bindings, bindings);
    assert.deepEqual(
      f.store.data.logs.map((l) => [l.kind, l.level]),
      Array(7).fill(['数据迁移', 'info']),
    );
    assert.equal(f.store.data.logs[0].message, '8 个会话绑定已迁移为 6 个项目和 5 个 Agent 配置');
    assert.equal(f.store.data.logs[1].message, '项目「test」沿用 machine-a 上的 ~/code/test，被 2 个会话绑定使用');
  } finally {
    f.close();
  }
});
test('the state file as the old version wrote it is copied beside it before the first migration, once, so that an old Bridge can be put back', () => {
  const f = oldStore();
  try {
    const before = fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'),
      copy = path.join(f.dir, 'state.json.before-projects');
    migrateBindings(f.store);
    assert.equal(fs.readFileSync(copy, 'utf8'), before);
    assert.ok('cwd' in JSON.parse(before).bindings[0]);
    assert.equal('cwd' in JSON.parse(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8')).bindings[0], false);
    // A later migration of an old binding that something wrote again does not replace the copy.
    f.store.data.bindings.push(
      oldBinding('late', { machineId: 'm1', cwd: '~/late', kind: 'claude' }) as unknown as Binding,
    );
    f.store.save();
    migrateBindings(f.store);
    assert.equal(fs.readFileSync(copy, 'utf8'), before);
  } finally {
    f.close();
  }
});
test('a state that is migrated already is left alone, without a save or a log line', () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
    const saved = fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'),
      save = f.store.save.bind(f.store);
    let saves = 0;
    f.store.save = () => {
      saves++;
      save();
    };
    migrateBindings(f.store);
    migrateBindings(new Store(f.dir));
    assert.equal(saves, 0);
    assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'), saved);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
    try {
      const store = new Store(empty);
      migrateBindings(store);
      assert.equal(fs.existsSync(path.join(empty, 'state.json')), false);
    } finally {
      fs.rmSync(empty, { recursive: true });
    }
  } finally {
    f.close();
  }
});
test('a project of a migrated binding is named after its directory, never after the chat: a number tells equal names apart, and a binding that no longer names a machine still migrates', () => {
  const f = oldStore();
  try {
    f.store.data.bindings = [
      oldBinding('x1', { machineId: 'm1', cwd: '/srv/app/', kind: 'claude' }),
      oldBinding('x2', { machineId: 'm2', cwd: '~/work/app', kind: 'claude' }),
      oldBinding('x3', { machineId: 'm2', cwd: '/other/app', kind: 'claude' }),
      oldBinding('x4', { machineId: 'm1', cwd: '/', kind: 'claude' }),
      oldBinding('x5', { machineId: 'gone', cwd: '~/a-b_c.d', kind: 'agy' }),
    ] as unknown as Binding[];
    f.store.data.projects = [
      { id: 'taken', name: 'app 3', description: '', repos: [], skills: [], workMode: 'isolated' },
    ];
    migrateBindings(f.store);
    assert.deepEqual(
      f.store.data.projects.map((p) => p.name),
      ['app 3', 'app', 'app 2', 'app 4', 'machine-a', 'a-b_c.d'],
    );
    assert.deepEqual(
      f.store.data.agentConfigs.map((c) => c.name),
      ['machine-a · Claude', 'machine-b · Claude', '已删除的机器 · Antigravity'],
    );
    assert.deepEqual(
      f.store.data.bindings.map(
        (b) => b.defaultProjectId && f.store.data.projects.find((p) => p.id === b.defaultProjectId)!.name,
      ),
      ['app', 'app 2', 'app 4', 'machine-a', 'a-b_c.d'],
    );
  } finally {
    f.close();
  }
});
test("a state file of before the runtime interface loads with every topic naming its agent by the reference that was its pane, without herdr's workspace and tab and with its cursors as they were; bindings lose their herdr workspaces and machines their Herdr session, which the log names where it was not the default; the file as it was is kept beside it once", () => {
  const f = stateBeforeRuntime();
  try {
    const store = new Store(f.dir);
    migrateAgentReferences(store);
    const { workspaceId, tabId, paneId, ...ready } = f.state.topics[0];
    const expected = f.state.topics.map(({ workspaceId, tabId, paneId, ...rest }) => ({ ...rest, agent: paneId }));
    assert.deepEqual(store.data.topics, expected);
    assert.deepEqual(store.data.topics[0], { ...ready, agent: 'w1:p1' });
    assert.deepEqual(
      store.data.topics.map((t) => (t as unknown as { agent: string }).agent),
      ['w1:p1', 'w2:p9', 'w1:p2', '', ''],
    );
    assert.deepEqual(store.data.bindings, [f.binding, { ...f.binding, id: 'b2', chatId: 'oc_2' }]);
    assert.deepEqual(store.data.machines, [f.machine, { id: 'm2', name: 'machine-a', enabled: false }]);
    assert.deepEqual(new Store(f.dir).data.topics, expected);
    const kept = JSON.parse(fs.readFileSync(path.join(f.dir, 'state.json.before-runtime'), 'utf8'));
    assert.deepEqual([kept.topics, kept.bindings, kept.machines], [f.state.topics, f.state.bindings, f.state.machines]);
    assert.deepEqual(
      store.data.logs.map((l) => [l.kind, l.message]),
      [
        [
          '数据迁移',
          '5 个话题改为用运行时给的引用指明 Agent，1 个会话绑定不再记录各机器上的工作区，' +
            '2 台机器的 Herdr session 改为写在机器客户端配置的 runtime.settings.session（machine-a 的是 work）',
        ],
      ],
    );
    // Loaded again, nothing changes and nothing is logged.
    const again = new Store(f.dir);
    migrateAgentReferences(again);
    assert.deepEqual([again.data.topics, again.data.logs.length], [expected, 1]);
  } finally {
    f.close();
  }
});
test('migrateSchedules turns mode new schedules and pending proposals into run, backs up state once, keeps history, and is idempotent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-sched-mig-'));
  try {
    const oldState = {
      schedules: [
        {
          id: 's1',
          bindingId: 'b1',
          mode: 'new',
          cron: '0 * * * *',
          timeZone: 'Asia/Shanghai',
          task: '巡检告警',
          paused: false,
          createdBy: { openId: 'ou_1' },
          createdAt: 100,
          handledUntil: 200,
          count: 5,
          runs: [{ due: 200, at: 201, outcome: 'started', n: 5, topicId: 't_old' }],
        },
        {
          id: 's2',
          bindingId: 'b1',
          mode: 'into',
          topicId: 't1',
          cron: '0 9 * * *',
          timeZone: 'Asia/Shanghai',
          task: '汇总',
          paused: false,
          createdBy: {},
          createdAt: 100,
          handledUntil: 200,
          count: 1,
          runs: [],
        },
      ],
      topics: [
        {
          id: 't1',
          bindingId: 'b1',
          appId: 'a1',
          chatId: 'oc_1',
          rootId: 'om_1',
          machineId: 'm1',
          agent: 'a1',
          agentName: 'feishu-1',
          title: 't',
          state: 'ready',
          error: '',
          messageIds: [],
          replySeq: 0,
          reactions: [],
          cards: [],
          createdAt: 100,
          proposal: {
            id: 'p1',
            kind: 'add',
            messageId: 'om_p1',
            expiresAt: 999999,
            fields: { mode: 'new', cron: '0 8 * * *', timeZone: 'UTC', task: '日报' },
          },
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(oldState));
    const store = new Store(dir);
    migrateSchedules(store);
    assert.equal(store.data.schedules[0].mode, 'run');
    assert.equal(store.data.schedules[0].count, 5);
    assert.equal(store.data.schedules[0].handledUntil, 200);
    assert.deepEqual(store.data.schedules[0].runs, oldState.schedules[0].runs);
    assert.equal(store.data.schedules[1].mode, 'into');
    assert.equal(store.data.topics[0].proposal?.fields.mode, 'run');
    assert.equal(fs.existsSync(path.join(dir, 'state.json.before-schedule-runs')), true);
    assert.equal(store.data.logs.length, 1);
    assert.equal(store.data.logs[0].kind, '数据迁移');
    // Idempotent on second load
    const again = new Store(dir);
    migrateSchedules(again);
    assert.equal(again.data.schedules[0].mode, 'run');
    assert.equal(again.data.logs.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('a state file of bindings with agent configurations is migrated once when it loads: the configuration of the latest binding becomes the default, else that of the direct chat, else the first; those of bindings open to members become open to members; the bindings lose theirs, the topics keep theirs, and the file as it was is kept beside it', () => {
  for (const [last, chosen] of [
    ['c2', 'c2'],
    [undefined, 'c3'],
    ['gone', 'c3'],
  ] as [string | undefined, string][]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
    try {
      const file = path.join(dir, 'state.json'),
        before = JSON.stringify(configuredState(last));
      fs.writeFileSync(file, before);
      const store = new Store(dir);
      migrateBindingConfigs(store);
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(saved.defaultAgentConfigId, chosen, String(last));
      assert.equal('lastAgentConfigId' in saved, false);
      assert.deepEqual(
        saved.agentConfigs.map((c: AgentConfig) => [c.id, c.openToMembers]),
        [
          ['c1', true],
          ['c2', undefined],
          ['c3', undefined],
        ],
      );
      assert.deepEqual(
        saved.bindings.map((b: object) => Object.hasOwn(b, 'defaultAgentConfigId')),
        [false, false, false],
      );
      assert.deepEqual(
        [saved.bindings[0].access, saved.bindings[0].defaultProjectId, saved.topics[0].agentConfigId],
        ['members', 'p', 'c1'],
      );
      assert.equal(fs.readFileSync(file + '.before-routed-configs', 'utf8'), before);
      const names = { c1: 'machine-a · Claude · auto', c2: 'machine-b · Codex', c3: 'machine-a · Claude' };
      assert.deepEqual(
        store.data.logs.map((l) => [l.kind, l.message]),
        [
          [
            '数据迁移',
            `3 个会话绑定不再固定 Agent 配置，默认的 Agent 配置是「${names[chosen as keyof typeof names]}」，1 个配置对成员开的话题开放`,
          ],
        ],
      );
      // A migrated file is left as it is.
      const again = new Store(dir);
      migrateBindingConfigs(again);
      assert.deepEqual([again.data.logs.length, again.data.defaultAgentConfigId], [1, chosen]);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  }
  // Without a direct chat and the configuration of the latest binding, the first configuration is the default.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-migrate-'));
  try {
    const state = configuredState();
    state.bindings = state.bindings.filter((b) => b.chatType === 'group');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    const store = new Store(dir);
    migrateBindingConfigs(store);
    assert.equal(store.data.defaultAgentConfigId, 'c1');
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('a state file from before projects goes through both migrations: the agent configurations that the bindings became leave the bindings, and that of the direct chat is the default', () => {
  const { dir, store } = oldStore();
  try {
    migrateBindings(store);
    migrateBindingConfigs(store);
    const direct = store.data.bindings.find((b) => b.chatType === 'p2p')!;
    assert.equal(
      store.data.bindings.some((b) => Object.hasOwn(b, 'defaultAgentConfigId')),
      false,
    );
    assert.equal(
      store.data.agentConfigs.find((c) => c.id === store.data.defaultAgentConfigId)?.name,
      'machine-a · Claude · default',
      direct.name,
    );
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
test('once the client of a machine is connected, a migrated project whose directory is the root of a repository with an origin becomes an isolated project of that repository, which loses the directory and is named after it; projects of one origin merge and take over bindings and topics; the others are asked only once', async () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
    const p = (name: string) => f.store.data.projects.find((x) => x.name === name)!,
      ids = Object.fromEntries(f.store.data.projects.map((x) => [x.name, x.id])),
      [m1, m2] = f.store.data.machines;
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': 'git@github.com:bezhai/herdr-self.git',
      'm2 /data/work/webapp': 'git@github.com:example/webapp.git',
      'm2 ~/code/webapp': 'https://github.com/example/webapp.git',
    });
    await convertAdopted(f.store, m2, fake.inspect);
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
      f.store.data.logs.slice(7).map((l) => l.message),
      [
        '项目「herdr」改为仓库 git@github.com:bezhai/herdr-self.git 的项目，改名为「herdr-self」',
        '项目「webapp」改为仓库 git@github.com:example/webapp.git 的项目',
        '项目「webapp 2」的仓库与项目「webapp」相同，已合并到它',
      ],
    );
    // The projects of the other machine are not asked, and the machine of a project that is not a repository is asked once.
    const other = fakeInspect({});
    await convertAdopted(f.store, m1, other.inspect);
    assert.deepEqual(other.calls, ['m1 ~/code/test', 'm1 ~/code/codex-test', 'm1 ~/helper-desk']);
    assert.deepEqual(p('test').adopted, { machineId: 'm1', dir: '~/code/test', inspected: true });
    await convertAdopted(f.store, m1, other.inspect);
    await convertAdopted(f.store, m2, fake.inspect);
    assert.equal(other.calls.length, 3);
    assert.equal(fake.calls.length, 3);
  } finally {
    f.close();
  }
});
test('a project whose name was changed since the migration keeps it when it becomes a repository project, and one that joins a repository project that exists goes into it; a directory that cannot be asked about is asked again next time', async () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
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
    await convertAdopted(f.store, m2, fake.inspect);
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
    await convertAdopted(f.store, m2, retry.inspect);
    assert.deepEqual(retry.calls, ['m2 ~/code/webapp']);
    assert.equal(failed.adopted!.inspected, true);
  } finally {
    f.close();
  }
});
test('a directory whose origin is a local path or no address Bridge can clone stays a shared directory project, asked once and logged, and does not keep the projects after it from being converted', async () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
    const [, m2] = f.store.data.machines,
      local = f.store.data.projects.find((x) => x.name === 'herdr')!;
    const fake = fakeInspect({
      'm2 ~/code/learning/herdr': '/srv/git/herdr.git',
      'm2 /data/work/webapp': 'file:///srv/git/webapp.git',
      'm2 ~/code/webapp': 'git@github.com:example/webapp.git',
    });
    await convertAdopted(f.store, m2, fake.inspect);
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
    await convertAdopted(f.store, m2, fake.inspect);
    assert.equal(fake.calls.length, 3);
  } finally {
    f.close();
  }
});
test('a project that was removed or changed while its directory was being asked about is left as it is', async () => {
  const f = oldStore();
  try {
    migrateBindings(f.store);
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
    await convertAdopted(f.store, m2, inspect);
    assert.equal(f.store.data.projects.includes(gone), false);
    assert.deepEqual([changed.repos, changed.adopted], [[], undefined]);
  } finally {
    f.close();
  }
});

// What consumer reads now with consume (see Sessions.consume), by the types of the events.
async function consumed(sessions: Sessions, consumer: string) {
  const events: SessionEvent[] = [];
  const stop = sessions.consume(consumer, (event) => {
    events.push(event);
  });
  await sessions.settled();
  stop();
  return events.map((event) => event.type);
}

test('at every start, how far the active runs of schedules, the open background asks and the runs through the interface that are not over read their sessions in their own records goes to the session layer where it is further on: each reads on from there, no event twice; the records keep their cursors for the release before', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-migrate-cursors-'));
  try {
    const database = path.join(dir, 'tasks.db');
    const runtime = new FakeAgentRuntime();
    const sessions = new Sessions({ runtime: () => runtime, database });
    sessions.start();
    const agent = { machine: 'm', start: { kind: 'claude' as const, cwd: '/w/run', title: '运行' } };
    const { session } = await sessions.open({ title: '运行', agent });
    const types = ['turn.started' as const, 'reply' as const, 'turn.ended' as const];
    const consumers = ['probe', 'schedule-s1-3', 'ask-a1', 'api-run:r1', 'ask-a2', 'api-run:r2'];
    for (const consumer of consumers) await sessions.subscribe(session, { external: consumer }, types);
    // A turn of the agent, whose events the probe reads to know their cursors.
    const probed: SessionEvent[] = [];
    const turn = async (id: string) => {
      await sessions.send(session, { id, text: id });
      await sessions.settled();
      runtime.endTurn('p1', runtime.turnInput('p1'), `${id} 好了`);
      await sessions.settled();
      const stop = sessions.consume('probe', (event) => {
        probed.push(event);
      });
      await sessions.settled();
      stop();
    };
    await turn('i1');
    const [started1, reply1] = probed.map((event) => event.cursor);

    // The records as the release before the session layer read for them left them: a run of a schedule, an open ask and a run through the
    // interface that are not over, and an ask, a run of a schedule without a session and a run through the interface that are over.
    const store = new Store(dir);
    store.data.schedules.push(
      { id: 's1', active: { n: 3, session, cursor: started1 } } as unknown as Schedule,
      { id: 's2', active: { n: 1, cursor: '1' } } as unknown as Schedule,
    );
    store.data.asks.push(
      { id: 'a1', state: 'open', cursor: reply1 } as unknown as Ask,
      { id: 'a2', state: 'closed', cursor: reply1 } as unknown as Ask,
    );
    store.save();
    const records = new ApiRunRecords(database);
    const runOf = (id: string, state: 'running' | 'done') => ({
      id,
      configId: 'c1',
      configName: '分级',
      machineId: 'm',
      kind: 'claude' as const,
      state,
      startedAt: 1000,
      timeoutMs: 900000,
      workspaceId: `api-run-${id}`,
      session,
    });
    records.save(runOf('r1', 'running'));
    records.save(runOf('r2', 'done'));
    const old = new DatabaseSync(database);
    old.prepare('update api_runs set cursor = ?').run(started1);
    const recordsOf = () => {
      const { schedules, asks } = JSON.parse(fs.readFileSync(store.file, 'utf8'));
      return { schedules, asks };
    };
    const before = recordsOf();

    const start = () => migrateConsumerCursors(store, records, (cursors) => sessions.importCursors(cursors));
    start();
    assert.deepEqual(await consumed(sessions, 'schedule-s1-3'), ['reply', 'turn.ended']);
    assert.deepEqual(await consumed(sessions, 'ask-a1'), ['turn.ended']);
    assert.deepEqual(await consumed(sessions, 'api-run:r1'), ['reply', 'turn.ended']);
    assert.deepEqual(recordsOf(), before);
    const oldCursors = () =>
      old
        .prepare('select id, cursor from api_runs order by id')
        .all()
        .map((row) => [row.id, row.cursor]);
    assert.deepEqual(oldCursors(), [
      ['r1', started1],
      ['r2', started1],
    ]);

    // A rollback to the release before, which reads on in its own records: the run of the schedule and the run through the interface get
    // further than this release did, the ask less far. The next start goes on from the further of the two for each.
    await turn('i2');
    const [, , , started2, reply2, ended2] = probed.map((event) => event.cursor);
    assert.ok(started2 && reply2 && ended2);
    (store.data.schedules[0].active as unknown as { cursor: string }).cursor = reply2;
    (store.data.asks[0] as unknown as { cursor: string }).cursor = started1;
    store.save();
    old.prepare("update api_runs set cursor = ? where id = 'r1'").run(ended2);
    start();
    assert.deepEqual(await consumed(sessions, 'schedule-s1-3'), ['turn.ended']);
    assert.deepEqual(await consumed(sessions, 'ask-a1'), ['turn.started', 'reply', 'turn.ended']);
    assert.deepEqual(await consumed(sessions, 'api-run:r1'), []);
    // The records that are over get no cursor: consumers that no run reads for keep nothing.
    assert.deepEqual(await consumed(sessions, 'ask-a2'), [
      'turn.started',
      'reply',
      'turn.ended',
      'turn.started',
      'reply',
      'turn.ended',
    ]);
    old.close();
    await sessions.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// A state file as the release before topics ran on sessions wrote it: a group chat, another group, the direct chat of the owner with a
// resident agent, one agent configuration and one project, with the topics that a test gives. The sessions are a real Sessions over a
// temporary database and a fake runtime, and abandon records the agents that the migration gave to the runtime to close.
const migrationNow = 1_800_000_000_000;
function stateBeforeTopicSessions(topics: object[], extra: object = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-migrate-topics-'));
  const binding = { appId: 'app', requireMention: false, enabled: true };
  fs.writeFileSync(
    path.join(dir, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-a', enabled: true }],
      projects: [{ id: 'p1', name: 'work', description: '', repos: [], skills: [], workMode: 'isolated' }],
      agentConfigs: [{ id: 'c1', name: 'machine-a · Claude', machineId: 'm', kind: 'claude' }],
      bindings: [
        { ...binding, id: 'bg', name: '群', chatId: 'oc_g', chatType: 'group' },
        { ...binding, id: 'bo', name: '别的群', chatId: 'oc_o', chatType: 'group' },
        {
          ...binding,
          id: 'bd',
          name: '私聊',
          chatId: 'oc_d',
          chatType: 'p2p',
          resident: { projectId: 'p1', agentConfigId: 'c1' },
        },
      ],
      topics,
      ...extra,
    }),
  );
  const sessions = new Sessions({ runtime: () => new FakeAgentRuntime(), database: path.join(dir, 'tasks.db') });
  const abandoned: [string, string][] = [];
  const deps = {
    abandon: (machine: string, ref: string) => abandoned.push([machine, ref]),
    sessions,
    now: () => migrationNow,
    startSpecOf: (config: AgentConfig, place: { cwd: string; title: string }) => ({
      machine: config.machineId,
      start: { kind: config.kind, cwd: place.cwd, title: place.title },
    }),
  };
  return {
    dir,
    sessions,
    abandoned,
    state: () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')),
    // The migration over the state file as it is on disk, as a start of the control plane does it.
    async migrate() {
      const store = new Store(dir);
      await migrateTopics(store, deps);
      return store;
    },
    // The session that the session layer holds under id, or nothing.
    async sessionOf(id: string) {
      return sessions.get(id).catch((e) => (e.code === 'session_not_found' ? undefined : Promise.reject(e)));
    },
    async close() {
      await sessions.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
// A topic as the release before topics ran on sessions wrote it, in the group chat; what a test gives overrides it.
const topicBefore = (id: string, extra: object = {}) => ({
  id,
  bindingId: 'bg',
  appId: 'app',
  chatId: 'oc_g',
  rootId: 'om_' + id,
  machineId: 'm',
  agent: '',
  agentName: 'feishu-' + id,
  title: '话题 ' + id,
  state: 'closed',
  error: '',
  messageIds: ['om_' + id],
  replySeq: 0,
  reactions: [],
  cards: [],
  createdAt: 1,
  ...extra,
});
// A topic whose agent was there, in the directory of its project, on a conversation.
const readyBefore = (id: string, extra: object = {}) =>
  topicBefore(id, {
    state: 'ready',
    agent: 'a-' + id,
    projectId: 'p1',
    agentConfigId: 'c1',
    cwd: '/w/' + id,
    routed: true,
    session: { agent: 'claude', id: 'conv-' + id },
    ...extra,
  });

test('a topic whose agent was there with a project and an agent configuration is open with a session under its id, on the conversation of its agent, that closes when idle; its agent goes to the runtime to be closed', async () => {
  const f = stateBeforeTopicSessions([readyBefore('t1')]);
  try {
    const store = await f.migrate();
    const [topic] = store.data.topics;
    assert.equal(topic.state, 'open');
    assert.equal(topic.session, 't1');
    assert.equal(topic.conversation, 'conv-t1');
    assert.equal(topic.cwd, '/w/t1');
    for (const gone of ['agent', 'agentName', 'replySeq']) assert.equal(gone in topic, false, gone);
    assert.deepEqual(f.abandoned, [['m', 'a-t1']]);
    const session = await f.sessionOf('t1');
    if (!session) assert.fail('the session of the topic is missing');
    assert.equal(session.conversation, 'conv-t1');
    assert.equal(session.status, 'suspended');
    assert.ok((session.spec.idleExitAfter ?? 0) > 0);
    assert.equal('start' in session.spec.agent && session.spec.agent.start.cwd, '/w/t1');
    assert.deepEqual(new Store(f.dir).data.topics, store.data.topics);
  } finally {
    await f.close();
  }
});

test('a topic whose agent was there but whose configuration or directory is gone is ended without a session', async () => {
  const f = stateBeforeTopicSessions([
    readyBefore('no-config', { agentConfigId: 'gone' }),
    readyBefore('no-directory', { cwd: undefined }),
  ]);
  try {
    const store = await f.migrate();
    assert.deepEqual(
      store.data.topics.map((t) => [t.id, t.state, t.endedAt]),
      [
        ['no-config', 'closed', migrationNow],
        ['no-directory', 'closed', migrationNow],
      ],
    );
    assert.equal(await f.sessionOf('no-config'), undefined);
    assert.equal(await f.sessionOf('no-directory'), undefined);
    assert.deepEqual(f.abandoned, [
      ['m', 'a-no-config'],
      ['m', 'a-no-directory'],
    ]);
  } finally {
    await f.close();
  }
});

test('a topic of Antigravity whose conversation the release before recorded without the directory where it ran, or with another directory, ends without a session and without its conversation, so that the next message starts it on a new one rather than going on with the conversation in a directory where it never ran; one that ran in the directory of the topic goes on with it, and so does one of Claude, whose directory the client checks', async () => {
  const configs = [
    { id: 'c1', name: 'machine-a · Claude', machineId: 'm', kind: 'claude' },
    { id: 'c-agy', name: 'machine-a · Antigravity', machineId: 'm', kind: 'agy' },
  ];
  const agy = (id: string, dir?: string) =>
    readyBefore(id, { agentConfigId: 'c-agy', session: { agent: 'agy', id: 'conv-' + id, ...(dir && { dir }) } });
  const f = stateBeforeTopicSessions(
    [
      agy('agy-undated'),
      agy('agy-elsewhere', '/w/somewhere-else'),
      agy('agy-here', '/w/agy-here'),
      readyBefore('claude-undated'),
    ],
    { agentConfigs: configs },
  );
  try {
    const store = await f.migrate();
    assert.deepEqual(
      store.data.topics.map((t) => [t.id, t.state, t.conversation, t.endedAt]),
      [
        ['agy-undated', 'closed', undefined, migrationNow],
        ['agy-elsewhere', 'closed', undefined, migrationNow],
        ['agy-here', 'open', 'conv-agy-here', undefined],
        ['claude-undated', 'open', 'conv-claude-undated', undefined],
      ],
    );
    assert.equal(await f.sessionOf('agy-undated'), undefined);
    assert.equal(await f.sessionOf('agy-elsewhere'), undefined);
    assert.equal((await f.sessionOf('agy-here'))?.conversation, 'conv-agy-here');
    assert.equal((await f.sessionOf('claude-undated'))?.conversation, 'conv-claude-undated');
    // The topics that end can start again, as after a week without activity (see Lifecycle.restarts).
    for (const t of store.data.topics) assert.equal(t.routed, true, t.id);
    assert.equal(f.abandoned.length, 4);
  } finally {
    await f.close();
  }
});

test('the latest day of the resident of a direct chat is its topic, open with a session on its conversation that is renewed at the next renew time and does not close when idle; earlier days stay ended without a session', async () => {
  const day = (id: string, createdAt: number, extra: object = {}) =>
    readyBefore(id, { bindingId: 'bd', chatId: 'oc_d', createdAt, resident: { posted: ['om_p' + id] }, ...extra });
  const f = stateBeforeTopicSessions([
    day('day1', 100, { state: 'closed', endedAt: 150 }),
    day('day3', 300),
    day('day2', 200, { state: 'closed' }),
  ]);
  try {
    const store = await f.migrate();
    const [day1, day3, day2] = store.data.topics;
    assert.equal(day3.state, 'open');
    assert.equal(day3.session, 'day3');
    assert.equal(day3.conversation, 'conv-day3');
    assert.deepEqual(day3.resident?.posted, ['om_pday3']);
    const renewAt = day3.resident?.renewAt;
    if (!renewAt) assert.fail('the resident has no renew time');
    assert.ok(renewAt > migrationNow);
    assert.ok(renewAt - migrationNow <= 25 * 3600000);
    const session = await f.sessionOf('day3');
    assert.equal(session?.conversation, 'conv-day3');
    assert.equal(session?.spec.idleExitAfter, undefined);
    for (const earlier of [day1, day2]) {
      assert.equal(earlier.state, 'closed', earlier.id);
      assert.equal(earlier.session, undefined, earlier.id);
      assert.equal(earlier.resident?.renewAt, undefined, earlier.id);
      assert.equal(await f.sessionOf(earlier.id), undefined, earlier.id);
    }
    assert.equal(day1.endedAt, 150);
    assert.equal(day2.endedAt, migrationNow);
  } finally {
    await f.close();
  }
});

test('what waited in the inbox of a resident goes to its topic: the owner messages with their reactions wait for its session, and what Bridge had to tell it is carried into its next session once', async () => {
  const inbox = {
    bindingId: 'bd',
    seen: ['om_wait', 'handoff:day0', 'digest:k1'],
    items: [
      {
        kind: 'message',
        id: 'om_wait',
        at: 5,
        message: { messageId: 'om_wait', content: '帮我看一下周报' },
        reaction: { messageId: 'om_wait', reactionId: 'r_wait' },
      },
      { kind: 'handoff', id: 'handoff:day0', at: 6, text: '王五在等周报的数据。' },
      { kind: 'digest', id: 'digest:k1', at: 7, text: '摘要一条' },
    ],
  };
  const f = stateBeforeTopicSessions(
    [readyBefore('day', { bindingId: 'bd', chatId: 'oc_d', resident: { posted: [] } })],
    { residentInboxes: [inbox] },
  );
  try {
    const store = await f.migrate();
    const [topic] = store.data.topics;
    assert.equal(topic.state, 'open');
    assert.deepEqual(topic.pending, [{ messageId: 'om_wait', content: '帮我看一下周报' }]);
    assert.deepEqual(topic.reactions, [{ messageId: 'om_wait', reactionId: 'r_wait' }]);
    assert.deepEqual(topic.carry, [
      { id: 'handoff:day0', text: '王五在等周报的数据。' },
      { id: 'digest:k1', text: '摘要一条' },
    ]);
    assert.deepEqual(store.data.residentInboxes, []);
  } finally {
    await f.close();
  }
});

test('an adopted topic whose agent was there keeps its reference to take the agent over again, is not given a session, and its agent is not closed', async () => {
  const f = stateBeforeTopicSessions([
    readyBefore('t1', { agent: 'w1:p1', adopted: { picker: 'om_card', kind: 'claude' }, projectId: undefined }),
  ]);
  try {
    const store = await f.migrate();
    const [topic] = store.data.topics;
    assert.equal(topic.state, 'starting');
    assert.equal(topic.adoptRef, 'w1:p1');
    assert.deepEqual(topic.adopted, { picker: 'om_card', kind: 'claude' });
    assert.equal(topic.session, undefined);
    assert.equal(await f.sessionOf('t1'), undefined);
    assert.deepEqual(f.abandoned, []);
  } finally {
    await f.close();
  }
});

test('a topic that was starting starts again with its route and the messages that it held, and the agent that its start had made is closed', async () => {
  const held = [{ messageId: 'om_held', content: '等着的消息' }];
  const f = stateBeforeTopicSessions([
    topicBefore('t1', { state: 'starting', agent: 'a-started', projectId: 'p1', agentConfigId: 'c1', held }),
  ]);
  try {
    const store = await f.migrate();
    const [topic] = store.data.topics;
    assert.equal(topic.state, 'starting');
    assert.equal(topic.projectId, 'p1');
    assert.equal(topic.agentConfigId, 'c1');
    assert.deepEqual(topic.pending, held);
    assert.equal(await f.sessionOf('t1'), undefined);
    assert.deepEqual(f.abandoned, [['m', 'a-started']]);
  } finally {
    await f.close();
  }
});

test('a topic that waits for the choice of an agent to adopt is left choosing, with its picker, and nothing is closed or restored for it', async () => {
  const f = stateBeforeTopicSessions([
    topicBefore('t1', { state: 'choosing', machineId: '', adopted: { picker: 'om_card' } }),
  ]);
  try {
    const store = await f.migrate();
    const [topic] = store.data.topics;
    assert.equal(topic.state, 'choosing');
    assert.deepEqual(topic.adopted, { picker: 'om_card' });
    assert.equal(await f.sessionOf('t1'), undefined);
    assert.deepEqual(f.abandoned, []);
  } finally {
    await f.close();
  }
});

test('closed and failed topics stay ended with an end time, the one they had or the time of the migration, and with no session', async () => {
  const f = stateBeforeTopicSessions([
    topicBefore('closed-old', { state: 'closed', endedAt: 42, session: { agent: 'claude', id: 'conv-1' } }),
    topicBefore('closed-undated', { state: 'closed' }),
    topicBefore('failed', { state: 'failed', error: '启动失败', endedAt: 43 }),
    topicBefore('failed-undated', { state: 'failed', error: '启动失败' }),
  ]);
  try {
    const store = await f.migrate();
    assert.deepEqual(
      store.data.topics.map((t) => [t.id, t.state, t.endedAt, t.session]),
      [
        ['closed-old', 'closed', 42, undefined],
        ['closed-undated', 'closed', migrationNow, undefined],
        ['failed', 'failed', 43, undefined],
        ['failed-undated', 'failed', migrationNow, undefined],
      ],
    );
    assert.equal(store.data.topics[0].conversation, 'conv-1');
    assert.equal(store.data.topics[2].error, '启动失败');
    assert.deepEqual(f.abandoned, []);
    for (const t of store.data.topics) assert.equal(await f.sessionOf(t.id), undefined, t.id);
  } finally {
    await f.close();
  }
});

test('a closed topic whose agent exited and whose workspace was not swept is open again with a session on its conversation, and one that was swept or not routed stays closed', async () => {
  const exited = (id: string, extra: object = {}) => readyBefore(id, { state: 'closed', endedAt: 9, ...extra });
  const f = stateBeforeTopicSessions([
    exited('kept'),
    exited('swept', { swept: true }),
    exited('shared', { routed: undefined }),
  ]);
  try {
    const store = await f.migrate();
    assert.deepEqual(
      store.data.topics.map((t) => [t.id, t.state]),
      [
        ['kept', 'open'],
        ['swept', 'closed'],
        ['shared', 'closed'],
      ],
    );
    assert.equal((await f.sessionOf('kept'))?.conversation, 'conv-kept');
    assert.equal(await f.sessionOf('swept'), undefined);
    assert.equal(await f.sessionOf('shared'), undefined);
  } finally {
    await f.close();
  }
});

test('a topic that the migration leaves open or starting has no end time, which the console would show for it: one whose agent exited and that is open again, and a resident that starts for what waits in its inbox; those that stay ended keep theirs', async () => {
  const exited = (id: string, extra: object = {}) => readyBefore(id, { state: 'closed', endedAt: 9, ...extra });
  const inbox = {
    bindingId: 'bd',
    seen: ['om_wait'],
    items: [{ kind: 'message', id: 'om_wait', at: 5, message: { messageId: 'om_wait', content: '帮我看一下周报' } }],
  };
  const f = stateBeforeTopicSessions(
    [
      exited('kept'),
      exited('swept', { swept: true }),
      // The latest day of the resident ended without a conversation to go on with, and the owner wrote since.
      exited('day', { bindingId: 'bd', chatId: 'oc_d', resident: { posted: [] }, session: undefined }),
    ],
    { residentInboxes: [inbox] },
  );
  try {
    const store = await f.migrate();
    assert.deepEqual(
      store.data.topics.map((t) => [t.id, t.state, t.endedAt]),
      [
        ['kept', 'open', undefined],
        ['swept', 'closed', 9],
        ['day', 'starting', undefined],
      ],
    );
    assert.equal('endedAt' in store.data.topics[0], false);
  } finally {
    await f.close();
  }
});

test('what waited for the agent of an open or starting topic becomes messages that wait for its session and inputs that are carried into it, with the ids that the migration gives them and the line that the thread shows once a turn takes each, as the release before showed it, and is dropped for a topic that is over', async () => {
  // What the thread of the release before said when it gave them: the line of a reply that another topic gave back, the line of Bridge's
  // own notice, and the digests counted.
  const handedBackLine = '已把「群」话题「评审」的回复交给 Agent';
  const draftLine = '已把草稿的处理结果交给 Agent';
  const waiting = {
    held: [{ messageId: 'om_held', content: '离线时发的' }],
    handbacks: [{ id: 'h1', text: '另一个话题交回的结果', notice: handedBackLine, at: 3 }],
    digests: {
      pending: [
        { key: 'k1', text: '一条摘要', at: 4 },
        { key: 'draft-judge:d1', text: 'Bridge 自己的通知', at: 5, notice: draftLine },
      ],
      dropped: 0,
      keys: ['k1', 'draft-judge:d1'],
    },
  };
  const f = stateBeforeTopicSessions([
    readyBefore('open', waiting),
    topicBefore('starting', { state: 'starting', ...waiting }),
    topicBefore('closed', { state: 'closed', ...waiting }),
  ]);
  try {
    const store = await f.migrate();
    const [open, starting, closed] = store.data.topics;
    for (const t of [open, starting]) {
      assert.deepEqual(t.pending, waiting.held, t.id);
      assert.equal(t.carry?.length, 3, t.id);
      assert.deepEqual(t.carry?.[0], { id: 'handback:h1', text: '另一个话题交回的结果' }, t.id);
      assert.equal(t.carry?.[1].id, 'digest:k1', t.id);
      assert.ok(t.carry?.[1].text.includes('一条摘要'), t.id);
      assert.deepEqual(t.carry?.[2], { id: 'draft-judge:d1', text: 'Bridge 自己的通知' }, t.id);
      assert.deepEqual(
        t.given,
        {
          'handback:h1': { line: handedBackLine },
          'digest:k1': { digest: true },
          'draft-judge:d1': { line: draftLine },
        },
        t.id,
      );
    }
    assert.equal(closed.pending, undefined);
    assert.equal(closed.carry, undefined);
    assert.equal(closed.given, undefined);
    for (const t of store.data.topics) assert.equal('held' in t || 'handbacks' in t || 'digests' in t, false, t.id);
  } finally {
    await f.close();
  }
});

test('the topic that asked a topic follows its replies and the one that opened it follows how it goes, under the consumer of the topic, which outlives its sessions, briefly when the opener sits in a chat that others may not read; a resident day names the resident topic, an adopted topic that waits to take its agent over again is named as any other, and an ask follows with its session', async () => {
  const f = stateBeforeTopicSessions(
    [
      readyBefore('asker'),
      readyBefore('opener-elsewhere', { bindingId: 'bo', chatId: 'oc_o' }),
      readyBefore('opener-direct', { bindingId: 'bd', chatId: 'oc_d', createdAt: 5, resident: { posted: [] } }),
      readyBefore('opener-day', {
        bindingId: 'bd',
        chatId: 'oc_d',
        createdAt: 0,
        state: 'closed',
        endedAt: 1,
        resident: { posted: [] },
      }),
      readyBefore('adopted', { agent: 'w1:p1', adopted: { picker: 'om_card', kind: 'claude' }, projectId: undefined }),
      readyBefore('asked', { askedBy: 'asker' }),
      readyBefore('asked-by-adopted', { askedBy: 'adopted' }),
      readyBefore('asked-by-ask', { askedBy: 'ask1' }),
      readyBefore('opened-by-group', { openedBy: 'opener-elsewhere' }),
      readyBefore('opened-by-direct', { openedBy: 'opener-direct' }),
      readyBefore('opened-by-day', { openedBy: 'opener-day' }),
      readyBefore('opened-by-same-chat', { openedBy: 'asker' }),
      readyBefore('opened-by-adopted', { openedBy: 'adopted' }),
      readyBefore('opened-by-ask', { openedBy: 'ask1' }),
    ],
    { asks: [{ id: 'ask1', askers: {}, state: 'closed' }] },
  );
  try {
    const store = await f.migrate();
    const topic = (id: string) => store.data.topics.find((t) => t.id === id);
    const opening = ['ended', 'stuck', 'failed', 'closed'];
    const ofTopic = (id: string) => ({ external: topicConsumer(id) });
    assert.deepEqual(topic('asked')?.subscribers, [{ consumer: ofTopic('asker'), types: ['reply'] }]);
    assert.deepEqual(topic('asked-by-adopted')?.subscribers, [{ consumer: ofTopic('adopted'), types: ['reply'] }]);
    assert.deepEqual(topic('asked-by-ask')?.subscribers, [{ consumer: { session: 'ask1' }, types: ['reply'] }]);
    assert.deepEqual(topic('opened-by-group')?.subscribers, [
      { consumer: ofTopic('opener-elsewhere'), types: opening, brief: true },
    ]);
    assert.deepEqual(topic('opened-by-direct')?.subscribers, [{ consumer: ofTopic('opener-direct'), types: opening }]);
    assert.deepEqual(topic('opened-by-day')?.subscribers, [{ consumer: ofTopic('opener-direct'), types: opening }]);
    assert.deepEqual(topic('opened-by-same-chat')?.subscribers, [{ consumer: ofTopic('asker'), types: opening }]);
    assert.deepEqual(topic('opened-by-adopted')?.subscribers, [{ consumer: ofTopic('adopted'), types: opening }]);
    assert.deepEqual(topic('opened-by-ask')?.subscribers, [
      { consumer: { session: 'ask1' }, types: opening, brief: true },
    ]);
    assert.deepEqual(topic('opened-by-ask')?.openedBy, { ask: 'ask1' });
    assert.deepEqual(topic('opened-by-group')?.openedBy, { topic: 'opener-elsewhere' });
    // The adopted topic that its followers name waits to take its agent over again, and keeps the id that its consumer names.
    assert.deepEqual([topic('adopted')?.state, topic('adopted')?.adoptRef], ['starting', 'w1:p1']);
    assert.equal(topic('asker')?.subscribers, undefined);
    for (const t of store.data.topics) assert.equal('askedBy' in t, false, t.id);
  } finally {
    await f.close();
  }
});

test('the askers of background asks that were topics become the consumers of those topics, which outlive their sessions, a resident day that of the resident topic, and askers that were sessions already stay', async () => {
  const f = stateBeforeTopicSessions(
    [
      readyBefore('asker'),
      readyBefore('day1', { bindingId: 'bd', chatId: 'oc_d', createdAt: 1, resident: { posted: [] } }),
      readyBefore('day2', { bindingId: 'bd', chatId: 'oc_d', createdAt: 2, resident: { posted: [] } }),
    ],
    {
      asks: [
        {
          id: 'a1',
          asker: { topic: 'asker' },
          askers: { i1: { topic: 'asker' }, i2: { topic: 'day1' } },
          state: 'closed',
        },
        { id: 'a2', asker: { session: 'some-session', continues: ['i0'] }, askers: {}, state: 'closed' },
      ],
    },
  );
  try {
    const store = await f.migrate();
    const [a1, a2] = store.data.asks;
    assert.deepEqual(a1.asker, { external: topicConsumer('asker') });
    assert.deepEqual(a1.askers, { i1: { external: topicConsumer('asker') }, i2: { external: topicConsumer('day2') } });
    assert.deepEqual(a2.asker, { session: 'some-session', continues: ['i0'] });
  } finally {
    await f.close();
  }
});

test('each input of a background ask that waits for an outcome and that a topic gave it names that topic as its consumer, also in an ask that starts and whose session opened before the update; an input of another ask stays named as it is', async () => {
  const f = stateBeforeTopicSessions([readyBefore('asker'), readyBefore('other-asker')], {
    asks: [
      {
        id: 'a-open',
        state: 'open',
        asker: { topic: 'asker' },
        askers: { 'a-open': { topic: 'asker' }, later: { topic: 'other-asker' }, nested: { session: 'a-starting' } },
      },
      { id: 'a-starting', state: 'starting', asker: { topic: 'asker' }, askers: { 'a-starting': { topic: 'asker' } } },
    ],
  });
  try {
    // The sessions of the asks as the release before left them: it named the ask's own consumer for what a topic gave it.
    const agent = { machine: 'm', start: { kind: 'claude' as const, cwd: '/w/ask', title: '评审' } };
    for (const id of ['a-open', 'a-starting']) await f.sessions.restore({ title: '评审', agent }, { id });
    const own = (id: string) => ({ replyTo: { external: `ask-${id}` } });
    await f.sessions.send('a-open', { id: 'a-open', text: '请评审' }, own('a-open'));
    await f.sessions.send('a-open', { id: 'later', text: '再看看' }, own('a-open'));
    await f.sessions.send('a-open', { id: 'nested', text: '帮忙看看' }, { replyTo: { session: 'a-starting' } });
    await f.sessions.send('a-starting', { id: 'a-starting', text: '请评审' }, own('a-starting'));
    await f.migrate();
    assert.deepEqual((await f.sessions.get('a-open')).replyTo, {
      'a-open': { external: topicConsumer('asker') },
      later: { external: topicConsumer('other-asker') },
      nested: { session: 'a-starting' },
    });
    assert.deepEqual((await f.sessions.get('a-starting')).replyTo, {
      'a-starting': { external: topicConsumer('asker') },
    });
  } finally {
    await f.close();
  }
});

test('a topic of an older record without reactions or cards migrates with empty lists, and the reactions, cards and COT it had lose the cursors of the agent that no topic reads any more', async () => {
  const bare: Record<string, unknown> = readyBefore('bare');
  delete bare.reactions;
  delete bare.cards;
  const full = readyBefore('full', {
    reactions: [{ messageId: 'om_1', reactionId: 'r_1', stateSeq: 7 }],
    cards: [{ requestId: 3, messageId: 'om_card', title: '权限确认 · Bash' }],
    cot: { cotId: 'c1', messageId: 'om_cot', origin: 'om_1', stateSeq: 4, toolSeq: 2, waiting: false },
    blockedSeq: 5,
  });
  const f = stateBeforeTopicSessions([bare, full]);
  try {
    const store = await f.migrate();
    const [migratedBare, migratedFull] = store.data.topics;
    assert.deepEqual([migratedBare.reactions, migratedBare.cards], [[], []]);
    assert.deepEqual(migratedFull.reactions, [{ messageId: 'om_1', reactionId: 'r_1' }]);
    assert.deepEqual(migratedFull.cards, [{ request: '3', messageId: 'om_card', title: '权限确认 · Bash' }]);
    assert.deepEqual(migratedFull.cot, { cotId: 'c1', messageId: 'om_cot', origin: 'om_1', waiting: false });
    assert.equal('blockedSeq' in migratedFull, false);
  } finally {
    await f.close();
  }
});

test('the state file as the older release wrote it is kept beside it as .before-topic-sessions, once, and a state without such topics is left alone', async () => {
  const f = stateBeforeTopicSessions([readyBefore('t1')]);
  const copy = path.join(f.dir, 'state.json.before-topic-sessions');
  try {
    const before = fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8');
    await f.migrate();
    assert.equal(fs.readFileSync(copy, 'utf8'), before);
    // A later migration of a topic that something wrote in the old form again does not replace the copy.
    const written = f.state();
    written.topics.push(topicBefore('late'));
    fs.writeFileSync(path.join(f.dir, 'state.json'), JSON.stringify(written));
    await f.migrate();
    assert.equal(fs.readFileSync(copy, 'utf8'), before);
  } finally {
    await f.close();
  }
  const clean = stateBeforeTopicSessions([]);
  try {
    await clean.migrate();
    assert.equal(fs.existsSync(path.join(clean.dir, 'state.json.before-topic-sessions')), false);
  } finally {
    await clean.close();
  }
});

test('the migration run again over its own result changes nothing: no record, no session, no agent given to the runtime', async () => {
  const f = stateBeforeTopicSessions(
    [
      readyBefore('t1', { held: [{ messageId: 'om_held', content: '等着' }], askedBy: 't2' }),
      readyBefore('t2', {
        handbacks: [{ id: 'h1', text: '交回的结果', notice: '已把「群」话题「评审」的回复交给 Agent', at: 3 }],
      }),
      topicBefore('t3', { state: 'starting', agent: 'a-3' }),
      topicBefore('t4', { state: 'closed' }),
      // A conversation of Antigravity recorded without its directory, which the topic loses.
      readyBefore('t5', { session: { agent: 'agy', id: 'conv-t5' } }),
    ],
    {
      asks: [
        { id: 'a1', asker: { topic: 't2' }, askers: {}, state: 'closed' },
        { id: 'a2', asker: { topic: 't1' }, askers: { a2: { topic: 't1' } }, state: 'open' },
      ],
    },
  );
  try {
    const agent = { machine: 'm', start: { kind: 'claude' as const, cwd: '/w/a2', title: '评审' } };
    await f.sessions.restore({ title: '评审', agent }, { id: 'a2' });
    await f.sessions.send('a2', { id: 'a2', text: '请评审' }, { replyTo: { external: 'ask-a2' } });
    await f.migrate();
    const afterFirst = f.state();
    const sessionsFirst = await f.sessions.list();
    const abandonedFirst = [...f.abandoned];
    await f.migrate();
    assert.deepEqual(f.state().topics, afterFirst.topics);
    assert.deepEqual(f.state().asks, afterFirst.asks);
    assert.deepEqual(await f.sessions.list(), sessionsFirst);
    assert.deepEqual(f.abandoned, abandonedFirst);
  } finally {
    await f.close();
  }
});

test('a background ask that a topic asked before the update, and whose agent still works on the request as the update comes, answers that topic after it: the inputs that the release before named for its own reading go to the consumer of the asking topic', async () => {
  const f = await askFixture();
  f.topics.deps.ownerOf = f.deps.ownerOf;
  try {
    const asking = f.store.data.topics[0];
    const { topicId: id } = await f.ask({ chat: undefined });
    await f.settle();
    // The records as the release before wrote them: the asker is the topic by its id, and the request names the consumer of the ask itself,
    // which that release read to hand what came of the request on to the topic.
    const ask = f.store.data.asks.find((a) => a.id === id)!;
    const asker = { topic: asking.id } as object as Consumer;
    Object.assign(ask, { asker, askers: { [id]: asker } });
    f.store.save();
    const database = path.join(f.dir, 'tasks.db');
    const db = new DatabaseSync(database);
    db.prepare('update session_inputs set reply_to = ? where session = ? and id = ?').run(
      JSON.stringify({ external: `ask-${id}` }),
      id,
      id,
    );
    db.close();
    // The update: the control plane stops, the migration runs over its records with the session layer, and the control plane starts again.
    f.asks.stop();
    f.topics.stop();
    await f.sessions.stop();
    const sessions = new Sessions({ runtime: () => new FakeAgentRuntime(), database });
    await migrateTopics(new Store(f.dir), {
      abandon: () => {},
      sessions,
      startSpecOf: () => assert.fail('no topic of before the session layer is restored'),
    });
    await sessions.stop();
    await f.restartAsks();
    f.endTurn('a2', '结论：通过');
    await f.poll();
    // The agent of the asking topic ends the turn it was on, without a reply, which takes two lists to tell; then it gets what came.
    f.endTurn('a1');
    await f.poll();
    await f.poll();
    assert.deepEqual(f.prompts('a1'), [`[Bridge] 会话「评审 MR」（ID ${id}）回复了：\n结论：通过`]);
    assert.ok(
      f.replies.some(
        (r) => r[2] === asking.rootId && JSON.stringify(r[3]).includes('已把后台话题「评审 MR」的回复交给 Agent'),
      ),
    );
  } finally {
    f.close();
  }
});

// The topics of a topic fixture (see topicFixture) after the update to topics on sessions: the records that the release before wrote, given
// as topics of the fixture's binding, go through the migration as a start of the control plane runs it, with the session layer over the
// fixture's database, and the control plane starts again over what the migration wrote.
async function afterUpdate(options: TopicOptions, topics: object[]) {
  const f = topicFixture(options);
  f.store.data.topics = topics as Topic[];
  f.store.save();
  f.topics.stop();
  await f.sessions.stop();
  const sessions = new Sessions({ runtime: () => new FakeAgentRuntime(), database: path.join(f.dir, 'tasks.db') });
  await migrateTopics(new Store(f.dir), {
    abandon: () => {},
    sessions,
    startSpecOf: (config, place) => f.agentSpecs.startSpecOf(config, place),
  });
  await sessions.stop();
  await f.restart();
  return f;
}
// A topic of the fixture's binding as the release before wrote it, whose agent was there on conversation conv-1, in the directory of the
// fixture's project; what a test gives overrides it.
const fixtureTopicBefore = (id: string, extra: object = {}) => ({
  id,
  bindingId: 'b',
  appId: 'a',
  chatId: 'oc_1',
  rootId: 'om_' + id,
  machineId: 'm',
  agent: 'w1:old',
  agentName: 'feishu-' + id,
  title: '话题 ' + id,
  state: 'ready',
  error: '',
  messageIds: ['om_' + id],
  replySeq: 0,
  reactions: [],
  cards: [],
  createdAt: 1,
  projectId: 'p',
  agentConfigId: 'c',
  cwd: '~/work',
  routed: true,
  session: { agent: 'claude', id: 'conv-1' },
  ...extra,
});
const resumeFailedNotice = notice('未能恢复之前的 Agent 会话，已启动新的会话');

test('digests that waited for a topic whose binding lets every member of its chat @ the bot never reach its agent after the update, while what other topics gave back still does', async () => {
  const f = await afterUpdate({ binding: { access: 'members' } }, [
    fixtureTopicBefore('t1', {
      handbacks: [{ id: 'h1', text: '另一个话题交回的结果', notice: '已把「群」话题「评审」的回复交给 Agent', at: 3 }],
      digests: { pending: [{ key: 'k1', text: '张三在私聊里说的事', at: 4 }], dropped: 0, keys: ['k1'] },
    }),
  ]);
  try {
    await f.settle();
    const prompts = f.prompts('a1').join('\n');
    assert.ok(prompts.includes('另一个话题交回的结果'), 'what another topic gave back reaches the agent');
    assert.ok(!prompts.includes('张三在私聊里说的事'), 'the digest does not');
    assert.ok(!JSON.stringify(f.replies).includes('摘要'), 'the thread says nothing of digests');
  } finally {
    f.close();
  }
});

test('a topic of Antigravity that lost its conversation in the update tells its thread so once, at the first start after it, as the release before did when it could not go on with such a conversation; later starts say nothing of it', async () => {
  const f = await afterUpdate({ config: { kind: 'agy' } }, [
    fixtureTopicBefore('t1', { session: { agent: 'agy', id: 'conv-1' } }),
  ]);
  try {
    assert.deepEqual(f.replies, [], 'the update itself says nothing');
    await f.send({ messageId: 'om_2', rootId: 'om_t1', content: '接着做' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['接着做']);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [resumeFailedNotice],
    );
    // The topic ends, and the next message opens it again on the conversation that its new agent has, without a word of the old one.
    f.agentOf('a1').session = 'conv-2';
    f.fake.sessions.push('conv-2');
    f.endTurn('a1', '好了');
    await f.poll();
    await f.sessions.close(f.store.data.topics[0].session!);
    await f.settle();
    await f.send({ messageId: 'om_3', rootId: 'om_t1', content: '再看看' });
    await f.settle();
    assert.deepEqual(f.prompts('a2'), ['再看看']);
    assert.equal(
      f.replies.filter((r) => JSON.stringify(r[3]) === JSON.stringify(resumeFailedNotice)).length,
      1,
      'the thread is told once',
    );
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
    const first = new Workspaces(database, { initial: () => workspacesOfState(store.data) });
    const routed = [];
    for (const name of ['feat/topic', 'feat/run', 'feat/released', 'feat/ask']) {
      const { branch } = await routeTask({
        store,
        askModel: async () => `BRANCH=${name}`,
        binding: { ...route, defaultProjectId: 'g' },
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
    const again = new Workspaces(database, { initial: () => workspacesOfState(store.data) });
    const { branch } = await routeTask({
      store,
      askModel: async () => 'BRANCH=feat/later',
      binding: { ...route, defaultProjectId: 'g' },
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
