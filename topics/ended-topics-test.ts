import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../store/core.ts';
import type { Topic } from '../store/state.ts';
import {
  assert,
  type Card,
  coded,
  list,
  listed,
  notice,
  readyTopic,
  type Sent,
  startCommands,
  topicFixture,
  type TopicOptions,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
const cardText = (c: Card) => c.body.elements[0].text.content;
const day = 24 * 3600000;
// A topic of the group of webapp whose agent has gone and that ended at the time of the fixture's clock, which the test moves on.
// A topic of project webapp whose agent exited; with session, its agent reported that agent session to its runtime before, which a list
// showed Bridge.
// The other options are those of topicFixture.
async function endedTopic({ session, ...options }: TopicOptions & { session?: string } = {}) {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') },
    f = topicFixture({ ...options, now: () => clock.at });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  await f.send({ messageId: 'om_1', content: '修复登录页' });
  const t = f.store.data.topics[0];
  if (session) {
    f.rt.agents[0].session = session;
    await f.topics.sync(f.m, f.rt.agents);
  }
  f.rt.agents = [];
  await f.topics.sync(f.m, []);
  for (const l of [f.rt.calls, f.prepared, f.naming, f.launched, f.replies]) l.length = 0;
  return { ...f, t, clock };
}
const notResumed = notice('未能恢复之前的 Agent 会话，已启动新的会话'),
  heldElsewhere = notice(
    '该话题的 Agent 会话正在 Bridge 之外的终端里运行，没有再启动一个。要在飞书里继续，请在聊天里发送 /adopt 接管它',
  );
// The sessions that the launches of fixture f asked the client to resume, one entry per launch (undefined for none).
const resumes = (f: { launched: unknown[][] }) => f.launched.map((l) => (l[1] as { resume?: string }).resume);
test('a reply in a topic that ended starts it again in its project, on its branch and with its agent configuration; nothing asks the cheap model', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    assert.deepEqual([t.state, t.endedAt], ['closed', f.clock.at]);
    const cwd = t.cwd;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(f.prepared, [
      [
        'm',
        { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: 'feat/add-login' },
        600000,
      ],
    ]);
    assert.deepEqual(f.naming, []);
    assert.deepEqual([t.state, t.cwd, t.endedAt, t.swept, t.agent], ['ready', cwd, undefined, undefined, 'a2']);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'a2', text: '接着做' }]],
    );
  } finally {
    f.close();
  }
});
test('a reply in a topic that ended in a project that was deleted since fails the start, with the branch kept, instead of starting the agent in an empty directory', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    f.store.data.projects = f.store.data.projects.filter((p) => p.id !== 'g');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      [t.state, t.error, t.branch, t.projectId, f.prepared, f.rt.calls.filter((c) => c[0] === 'start')],
      ['failed', '项目不存在', 'feat/add-login', 'g', [], []],
    );
    assert.equal(cardText(f.replies.at(-1)![3].card), '启动失败，请在 Bridge 管理台查看原因');
  } finally {
    f.close();
  }
});
test('a topic is not started again by a message that is no reply to a person: /stop and /release in a topic that ended are dropped, and so is any message in an adopted topic or one of before the projects that ended', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/release' });
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
    delete t.routed;
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: 'hi' });
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
    t.routed = true;
    t.adopted = {};
    await f.send({ messageId: 'om_5', rootId: 'om_1', content: 'hi' });
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
  } finally {
    f.close();
  }
});
test('a topic that Bridge started records the agent session that its agent reports in an agent list, with the directory that its agent started in, on disk, and follows it when the agent gets another one; an adopted topic keeps its own record', async () => {
  const f = await readyTopic();
  try {
    assert.deepEqual([f.t.session, f.t.cwd], [undefined, '~/work']);
    f.rt.agents[0].session = 's-1';
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(
      [f.t.session, new Store(f.dir).data.topics[0].session, f.rt.calls],
      [{ agent: 'claude', id: 's-1', dir: '~/work' }, { agent: 'claude', id: 's-1', dir: '~/work' }, []],
    );
    // Claude's /clear starts a new session in the same agent; a list in which the agent reports none leaves the record.
    f.rt.agents[0].session = 's-2';
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(f.t.session, { agent: 'claude', id: 's-2', dir: '~/work' });
    await f.topics.sync(f.m, list(f, { session: undefined }));
    assert.deepEqual(f.t.session, { agent: 'claude', id: 's-2', dir: '~/work' });
    delete f.t.session;
    f.t.adopted = { kind: 'claude', session: 's-0' };
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual([f.t.session, f.t.adopted], [undefined, { kind: 'claude', session: 's-0' }]);
  } finally {
    f.close();
  }
});
test('the directory of a recorded session never changes: a later report of the same session keeps it, whatever directory the topic has by then, and a new session gets the directory of the topic', async () => {
  const f = await readyTopic();
  try {
    f.rt.agents[0].session = 's-1';
    await f.topics.sync(f.m, f.rt.agents);
    // Only a later start gives a topic another directory; whatever the topic says by then is not where session s-1 ran.
    f.t.cwd = '/ws/elsewhere';
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(
      [f.t.session, new Store(f.dir).data.topics[0].session],
      [
        { agent: 'claude', id: 's-1', dir: '~/work' },
        { agent: 'claude', id: 's-1', dir: '~/work' },
      ],
    );
    f.rt.agents[0].session = 's-2';
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(f.t.session, { agent: 'claude', id: 's-2', dir: '/ws/elsewhere' });
  } finally {
    f.close();
  }
});
test('a reply in a finished topic resumes the agent session it recorded, with its agent configuration as it is now, and gives the agent just the reply; the machine is asked first whether a live agent holds the session', async () => {
  const f = await endedTopic({ session: 's-1' }),
    { t } = f;
  try {
    f.fake.sessions = ['s-1'];
    f.config.permissionMode = 'bypassPermissions';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'start', 'claim', 'prompt'],
    );
    assert.deepEqual(
      [resumes(f), startCommands(f)],
      [['s-1'], [['--permission-mode', 'bypassPermissions', '--resume', 's-1']]],
    );
    assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
    assert.deepEqual(
      [t.state, t.session, f.replies],
      ['ready', { agent: 'claude', id: 's-1', dir: `/ws/g/${t.id}` }, []],
    );
  } finally {
    f.close();
  }
});
test('a reply in a finished topic without a recorded session starts a new one as before, without asking the machine for its agents and without a notice', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    f.fake.sessions = ['s-1'];
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim', 'prompt'],
    );
    assert.deepEqual(
      [resumes(f), startCommands(f), t.state, f.replies],
      [[undefined], [['--permission-mode', 'default']], 'ready', []],
    );
  } finally {
    f.close();
  }
});
test("a session that cannot be resumed gives way to a new one, which the topic says in one line: the client finds no session to resume, the configuration is now of another kind, or the start that resumes fails; the record goes, and the new agent's session is recorded", async () => {
  {
    const f = await endedTopic({ session: 's-1' }),
      { t } = f;
    try {
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        [resumes(f), startCommands(f), t.state, t.session],
        [['s-1'], [['--permission-mode', 'default']], 'ready', undefined],
      );
      assert.deepEqual(
        f.replies.map((r) => r[3]),
        [notResumed],
      );
      assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
      f.rt.agents[0].session = 's-new';
      await f.topics.sync(f.m, f.rt.agents);
      assert.deepEqual(t.session, { agent: 'claude', id: 's-new', dir: `/ws/g/${t.id}` });
    } finally {
      f.close();
    }
  }
  {
    const f = await endedTopic({ session: 's-1' }),
      { t } = f;
    try {
      f.fake.sessions = ['s-1'];
      Object.assign(f.config, { kind: 'codex' });
      delete f.config.permissionMode;
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        [resumes(f), f.rt.calls.find((c) => c[0] === 'start')![1].kind, t.state, t.session, f.replies.map((r) => r[3])],
        [[undefined], 'codex', 'ready', undefined, [notResumed]],
      );
      assert.equal(
        f.rt.calls.some((c) => c[0] === 'list'),
        false,
      );
    } finally {
      f.close();
    }
  }
  {
    const f = await endedTopic({ session: 's-1' }),
      { t } = f;
    try {
      f.fake.sessions = ['s-1'];
      f.rt.on.start = () => {
        throw coded('timed_out', 'timed out waiting for agent startup');
      };
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(resumes(f), ['s-1', undefined]);
      assert.deepEqual(startCommands(f), [
        ['--permission-mode', 'default', '--resume', 's-1'],
        ['--permission-mode', 'default'],
      ]);
      assert.deepEqual(
        [t.state, t.session, f.replies.map((r) => r[3]), f.rt.calls.at(-1)],
        ['ready', undefined, [notResumed], ['prompt', { agent: 'a2', text: '接着做' }]],
      );
      assert.match(
        f.store.data.logs.map((l) => l.message).join('\n'),
        /未能恢复 Agent 会话 s-1，改为启动新的会话，timed out waiting for agent startup/,
      );
    } finally {
      f.close();
    }
  }
});
test('a reply in a finished topic of Antigravity resumes the conversation it recorded, as one of Claude does: the machine is asked first whether a live agent holds it, and a client that cannot resume it starts a new one, which the topic says, and the record goes', async () => {
  const agy = { kind: 'agy', permissionMode: undefined } as const;
  {
    const f = await endedTopic({ session: 's-1', config: agy }),
      { t } = f;
    try {
      assert.deepEqual(t.session, { agent: 'agy', id: 's-1', dir: `/ws/g/${t.id}` });
      f.fake.sessions = ['s-1'];
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        f.rt.calls.map((c) => c[0]),
        ['list', 'start', 'claim', 'prompt'],
      );
      assert.deepEqual(
        [resumes(f), startCommands(f)[0].slice(-2), t.state, t.session, f.replies],
        [['s-1'], ['--conversation', 's-1'], 'ready', { agent: 'agy', id: 's-1', dir: `/ws/g/${t.id}` }, []],
      );
      assert.match(f.store.data.logs.map((l) => l.message).join('\n'), /启动 .*，恢复了之前的 Agent 会话/);
      assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
    } finally {
      f.close();
    }
  }
  {
    const f = await endedTopic({ session: 's-1', config: agy }),
      { t } = f;
    try {
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        [resumes(f), startCommands(f)[0].includes('--conversation'), t.state, t.session, f.replies.map((r) => r[3])],
        [['s-1'], false, 'ready', undefined, [notResumed]],
      );
    } finally {
      f.close();
    }
  }
});
// The agent configurations of the kinds whose sessions a topic resumes, each of which a live agent elsewhere may hold.
const resumingConfigs = [
  { kind: 'claude' },
  { kind: 'codex', permissionMode: undefined },
  { kind: 'agy', permissionMode: undefined },
] as const;
for (const config of resumingConfigs)
  test(`a session of ${config.kind} that a live agent on the machine holds, such as one that the owner resumed in a terminal, is not launched again: the topic says where it runs and how to adopt it, and stays as it was until that agent is gone`, async () => {
    const f = await endedTopic({ session: 's-1', config }),
      { t } = f;
    try {
      // The record has the directory of the session, which this check does not wait for.
      assert.equal(t.session?.dir, `/ws/g/${t.id}`);
      f.fake.sessions = ['s-1'];
      // The owner resumed the session by hand where the topic's agent ran: the runtime reports it, unclaimed.
      f.rt.agents = [listed('a1', { kind: config.kind, stateSeq: 3, session: 's-1' })];
      f.unreacted.length = 0;
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        [f.rt.calls, f.prepared, f.launched, t.state, f.replies.map((r) => r[3])],
        [[['list', {}]], [], [], 'closed', [heldElsewhere]],
      );
      assert.deepEqual(
        f.unreacted.map((u) => u[1]),
        ['om_2'],
      );
      // The same id of an agent of another kind holds nothing; once the owner's agent is gone the next reply resumes the session.
      const otherKind = config.kind === 'codex' ? 'claude' : 'codex';
      f.rt.agents = [listed('a1', { kind: otherKind, stateSeq: 3, session: 's-1' })];
      f.rt.calls.length = 0;
      f.replies.length = 0;
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: '再试一次' });
      assert.deepEqual(
        [t.state, resumes(f), f.replies, f.rt.calls.at(-1)],
        ['ready', ['s-1'], [], ['prompt', { agent: 'a2', text: '再试一次' }]],
      );
    } finally {
      f.close();
    }
  });
// Makes the topic of fixture f start in another directory than before, as when the owner turns the isolated project webapp into a shared
// one: the topic then works in the directory of the project instead of its own (see the fake prepareWorkspace of topicFixture). The state
// gets a changed copy, since the project in it is the webapp that other tests share.
const shareProject = (f: { store: Store }) => {
  const { projects } = f.store.data,
    i = projects.findIndex((p) => p.id === 'g');
  projects[i] = { ...projects[i], workMode: 'shared' };
};
for (const config of resumingConfigs)
  test(`a session of ${config.kind} is resumed only in the directory that it ran in: when the topic starts in another one, it starts a new session without asking the client to resume, says so in the topic, forgets the record and logs why`, async () => {
    {
      const f = await endedTopic({ session: 's-1', config }),
        { t } = f;
      try {
        f.fake.sessions = ['s-1'];
        shareProject(f);
        await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
        // The machine is still asked first whether a live agent holds the session: that check comes before the directory is known.
        assert.deepEqual(
          f.rt.calls.map((c) => c[0]),
          ['list', 'start', 'claim', 'prompt'],
        );
        assert.deepEqual(
          [resumes(f), t.cwd, t.state, t.session, f.replies.map((r) => r[3])],
          [[undefined], '/ws/g', 'ready', undefined, [notResumed]],
        );
        assert.ok(
          f.store.data.logs.some(
            (l) =>
              l.message ===
              `${t.agentName}：Agent 会话 s-1 是在 /ws/g/${t.id} 运行的，这次的工作目录是 /ws/g，改为启动新的会话`,
          ),
          f.store.data.logs.map((l) => l.message).join('\n'),
        );
        assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
      } finally {
        f.close();
      }
    }
    // In the directory that it ran in, the session is resumed and its record stays.
    {
      const f = await endedTopic({ session: 's-1', config }),
        { t } = f;
      try {
        f.fake.sessions = ['s-1'];
        await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
        assert.deepEqual(
          [resumes(f), t.cwd, t.state, t.session, f.replies],
          [['s-1'], `/ws/g/${t.id}`, 'ready', { agent: config.kind, id: 's-1', dir: `/ws/g/${t.id}` }, []],
        );
      } finally {
        f.close();
      }
    }
  });
for (const config of resumingConfigs.filter((c) => c.kind !== 'agy'))
  test(`a session of ${config.kind} recorded without its directory, as every one before the directory was recorded, is still resumed, which the client allows only for a session that ran in the directory; a live agent that holds it still keeps the topic from starting, and the record does not take the directory of a later start`, async () => {
    const f = await endedTopic({ session: 's-1', config }),
      { t } = f;
    try {
      delete t.session!.dir;
      f.fake.sessions = ['s-1'];
      f.rt.agents = [listed('a1', { kind: config.kind, stateSeq: 3, session: 's-1' })];
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      assert.deepEqual(
        [f.rt.calls, f.prepared, t.state, f.replies.map((r) => r[3])],
        [[['list', {}]], [], 'closed', [heldElsewhere]],
      );
      f.rt.agents = [];
      f.rt.calls.length = 0;
      f.replies.length = 0;
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: '再试一次' });
      assert.deepEqual(
        [f.rt.calls.map((c) => c[0]), resumes(f), t.state, t.session, f.replies],
        [['list', 'start', 'claim', 'prompt'], ['s-1'], 'ready', { agent: config.kind, id: 's-1' }, []],
      );
      // The resumed agent reports the session again: where it first ran is still unknown, whatever directory this start had.
      await f.topics.sync(f.m, list(f, { session: 's-1' }));
      assert.deepEqual(t.session, { agent: config.kind, id: 's-1' });
    } finally {
      f.close();
    }
  });
test('a conversation of Antigravity recorded without its directory, as every one before the directory was recorded, is not resumed, since agy would resume it where it first ran and nothing can tell where that was: the machine is not asked for its agents, even though a live agy holds the conversation, and the topic starts a new one and says so', async () => {
  const f = await endedTopic({ session: 's-1', config: { kind: 'agy', permissionMode: undefined } }),
    { t } = f;
  try {
    delete t.session!.dir;
    f.fake.sessions = ['s-1'];
    f.rt.agents = [listed('a1', { kind: 'agy', stateSeq: 3, session: 's-1' })];
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      [f.rt.calls.map((c) => c[0]), resumes(f), startCommands(f).map((c) => c.includes('--conversation'))],
      [['start', 'claim', 'prompt'], [undefined], [false]],
    );
    assert.deepEqual(
      [t.state, t.session, f.replies.map((r) => r[3]), f.rt.calls.at(-1)],
      ['ready', undefined, [notResumed], ['prompt', { agent: 'a2', text: '接着做' }]],
    );
  } finally {
    f.close();
  }
});
test('a daily sweep removes the workspace of a topic that ended or failed more than 7 days ago, once, and a reply after that restores it from the branch', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    f.clock.at += 7 * day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped, t.swept], [[], undefined]);
    f.clock.at += 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual(f.dropped, [
      [
        'm',
        { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: 'feat/add-login' },
        600000,
      ],
    ]);
    assert.deepEqual([t.swept, t.state], [true, 'closed']);
    {
      const { at, ...log } = f.store.data.logs.at(-1)!;
      assert.deepEqual(log, { kind: '话题清理', message: `${t.agentName}：已删除工作目录`, level: 'info' });
    }
    assert.equal(new Store(f.dir).data.topics[0].swept, true);
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      [f.prepared.length, t.state, t.swept, t.endedAt, (f.prepared[0][1] as Sent).branch],
      [1, 'ready', undefined, undefined, 'feat/add-login'],
    );
    // Ended again, it keeps its workspace for another 7 days from then.
    f.rt.agents = [];
    await f.topics.sync(f.m, []);
    f.clock.at += 7 * day;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    f.clock.at += 1;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 2);
  } finally {
    f.close();
  }
});
test('the sweep leaves alone the topics that run, ended 7 days ago or less, are adopted or are of before the projects, and removes that of a failed one; a machine that is offline is tried again by the next sweep, and a project that is gone only logs', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    const make = (fields: Partial<Topic>) => {
      const x: Topic = {
        ...t,
        id: 't' + f.store.data.topics.length,
        agentName: 'agent' + f.store.data.topics.length,
        ...fields,
      };
      f.store.data.topics.push(x);
      return x;
    };
    const running = make({ state: 'ready', endedAt: undefined }),
      adopted = make({ adopted: {} }),
      legacy = make({ routed: undefined }),
      failed = make({ state: 'failed' }),
      gone = make({ projectId: 'ghost' });
    f.clock.at += 8 * day;
    const offline = '机器 machine-b 离线：它的 Bridge 客户端没有连上';
    f.fake.fail.remove = coded('client_offline', offline);
    await f.topics.lifecycle.sweep();
    const tried = () => f.dropped.map((d) => (d[1] as Sent).topicId).sort();
    assert.deepEqual(tried(), [failed.id, t.id].sort());
    assert.deepEqual([t.swept, failed.swept, gone.swept], [undefined, undefined, true]);
    assert.deepEqual(
      f.store.data.logs
        .filter((l) => l.level === 'error')
        .map((l) => l.message)
        .sort(),
      [
        `${t.agentName}：未能删除工作目录，${offline}`,
        `${failed.agentName}：未能删除工作目录，${offline}`,
        `${gone.agentName}：未能删除工作目录，项目已删除`,
      ].sort(),
    );
    delete f.fake.fail.remove;
    f.dropped.length = 0;
    await f.topics.lifecycle.sweep();
    assert.deepEqual(tried(), [failed.id, t.id].sort());
    assert.deepEqual(
      [t.swept, failed.swept, running.swept, adopted.swept, legacy.swept],
      [true, true, undefined, undefined, undefined],
    );
  } finally {
    f.close();
  }
});
test('the sweep keeps the workspace of a topic that has changes that are not committed, says so in the log, and looks at it again with every later sweep until it can remove it', async () => {
  const f = await endedTopic(),
    { t } = f;
  try {
    f.fake.fail.remove = coded('uncommitted_changes', 'webapp 里有未提交的改动');
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept, t.state], [1, undefined, 'closed']);
    {
      const { at, ...log } = f.store.data.logs.at(-1)!;
      assert.deepEqual(log, {
        kind: '话题清理',
        message: `${t.agentName}：保留了工作目录，webapp 里有未提交的改动，下次清理时再看`,
        level: 'info',
      });
    }
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept], [2, undefined]);
    delete f.fake.fail.remove;
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept], [3, true]);
  } finally {
    f.close();
  }
});
test('/wt is a message like any other: a root message that starts with it is the task, and nothing of Bridge still reads it', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '/wt 给登录页加验证码' });
    await f.send({ messageId: 'om_2', content: '/wt' });
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['/wt 给登录页加验证码', '/wt'],
    );
    assert.deepEqual(
      f.store.data.topics.map((t) => t.title),
      ['/wt 给登录页加验证码', '/wt'],
    );
    const moduleDirs = [
      'bin',
      'server',
      'store',
      'feishu',
      'topics',
      'tasks',
      'messages',
      'schedules',
      'knowledge',
      'skill-platform',
      'machines',
      'testing',
    ];
    const sources = moduleDirs.flatMap((d) =>
      fs
        .readdirSync(d)
        .filter((n) => /\.ts$/.test(n) && !/-test\.ts$/.test(n))
        .map((n) => path.join(d, n)),
    );
    for (const n of sources)
      assert.doesNotMatch(fs.readFileSync(n, 'utf8'), /\/wt\b|slash\.wt|wtRequest|createWorktree|removeWorktree/, n);
    assert.equal(fs.existsSync('worktrees.ts'), false);
  } finally {
    f.close();
  }
});
