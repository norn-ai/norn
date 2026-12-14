import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../store/core.ts';
import { namingPrompt } from './worktree-branch.mjs';
import type { FakeHook } from '../testing/fake-runtime.ts';
import type { Topic, Kind, AgentConfig, Project } from '../store/state.ts';
import type { Click } from '../feishu/request-cards.ts';
import {
  allowed,
  assert,
  coded,
  configsFixture,
  later,
  listed,
  notes,
  notice,
  type Sent,
  startCommands,
  startOf,
  topicFixture,
  type TopicOptions,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
const startLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === 'Agent 会话').map((l) => [l.level, l.message]);
const skillLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === 'skill').map((l) => [l.level, l.message]);
test('a start failure with a local path and an English Herdr error keeps them out of the Feishu notice', async () => {
  const f = topicFixture(),
    raw = 'no herdr server is running at /home/someone/.config/herdr/herdr.sock; run `herdr server`';
  try {
    f.rt.on.start = () => {
      throw Error(raw);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
    assert.ok(
      f.replies.every(
        (r) => !JSON.stringify(r[3]).includes('/home/') && !JSON.stringify(r[3]).includes('herdr server'),
      ),
    );
    assert.equal(f.store.data.topics[0].error, raw);
  } finally {
    f.close();
  }
});
test("a new topic starts its agent through the runtime of its machine, under the binding's group and with the topic's title, the directory and the command line of its configuration, and the long timeout of a start; it claims the agent and prompts it", async () => {
  const f = topicFixture(),
    text = '请帮我修复登录页在移动端点击提交按钮后没有任何反应的问题',
    title = text.slice(0, 24);
  try {
    await f.send({ messageId: 'om_1', content: ' ' + text + '\n' });
    const [t] = f.store.data.topics,
      { id, agentName, createdAt, taskId, ...rest } = t;
    assert.equal(f.tasks.get(taskId!).goal, text);
    assert.equal(agentName, 'feishu-' + id.slice(0, 8));
    assert.match(agentName, /^feishu-[0-9a-f]{8}$/);
    assert.ok(createdAt > 0);
    assert.deepEqual(f.rt.calls, [
      [
        'start',
        {
          kind: 'claude',
          name: agentName,
          cwd: '~/work',
          group: '飞书 · 个人助手',
          title,
          command: ['--permission-mode', 'default'],
        },
      ],
      ['claim', { agent: 'a1' }],
      ['prompt', { agent: 'a1', text }],
    ]);
    assert.deepEqual(f.rt.timeouts, [90000, undefined, undefined]);
    assert.deepEqual([...new Set(f.rt.machines)], ['m']);
    assert.equal(f.rt.agents[0].claimed, true);
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_1',
      machineId: 'm',
      projectId: 'p',
      agentConfigId: 'c',
      routed: true,
      task: { messageId: 'om_1', content: ' ' + text + '\n' },
      opener: { id: 'ou_user', owner: true },
      cwd: '~/work',
      agent: 'a1',
      title,
      state: 'ready',
      error: '',
      messageIds: ['om_1'],
      replySeq: 0,
      reactions: [],
      cards: [],
      cot: { cotId: 'c1', messageId: 'om_cot_1', origin: 'om_1', stateSeq: 1, toolSeq: 0, waiting: false },
    });
    assert.equal(new Store(f.dir).data.topics[0].state, 'ready');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.store.data.logs.map((l) => [l.kind, l.level, l.message]),
      [
        ['Agent 会话', 'info', `个人助手：已在 machine-b 启动 ${agentName}，只有 Agent 配置「machine-b · Claude」可用`],
        ['消息投递', 'info', `bot → 个人助手：已发送到 ${agentName}`],
      ],
    );
  } finally {
    f.close();
  }
});
test('another topic starts an agent of its own under the same group with its own title; replies in a topic prompt its agent without a new start', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '第一个话题' });
    await f.send({ messageId: 'om_2', content: '第二个\n  话题' });
    const second = f.store.data.topics[1];
    assert.deepEqual(f.rt.calls.slice(3), [
      ['start', startOf(second)],
      ['claim', { agent: 'a2' }],
      ['prompt', { agent: 'a2', text: '第二个\n  话题' }],
    ]);
    assert.deepEqual([second.rootId, second.agent, second.title], ['om_2', 'a2', '第二个 话题']);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '继续第一个' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: '继续第一个' }],
    ]);
    assert.equal(f.store.data.topics.length, 2);
    assert.deepEqual(f.store.data.topics[0].messageIds, ['om_1', 'om_3']);
    assert.deepEqual(f.replies, []);
    // The first prompted message of each topic has its COT instead of a reaction.
    assert.deepEqual(
      f.reacted.map((r) => r[1]),
      ['om_1', 'om_2', 'om_3'],
    );
    assert.deepEqual(
      f.store.data.topics.map((t) => [t.cot!.origin, t.reactions.map((r) => r.messageId)]),
      [
        ['om_1', ['om_3']],
        ['om_2', []],
      ],
    );
  } finally {
    f.close();
  }
});
test('a Claude configuration starts each topic agent with --permission-mode and its mode, default when it has none', async () => {
  for (const [config, command] of [
    [{ permissionMode: undefined }, ['--permission-mode', 'default']],
    [{ permissionMode: 'default' }, ['--permission-mode', 'default']],
    [{ permissionMode: 'auto' }, ['--permission-mode', 'auto']],
    [{ permissionMode: 'bypassPermissions' }, ['--permission-mode', 'bypassPermissions']],
  ] satisfies [Partial<AgentConfig>, string[]][]) {
    const f = topicFixture({ config });
    try {
      await f.send({ messageId: 'om_1', content: 'one' });
      assert.deepEqual(startCommands(f), [command], JSON.stringify(config));
    } finally {
      f.close();
    }
  }
});
test('a changed permission mode applies to the topics opened afterwards; a running topic keeps its agent', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    f.config.permissionMode = 'auto';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'more' });
    await f.send({ messageId: 'om_3', content: 'two' });
    assert.deepEqual(startCommands(f), [
      ['--permission-mode', 'default'],
      ['--permission-mode', 'auto'],
    ]);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].agent),
      ['a1', 'a1', 'a2'],
    );
  } finally {
    f.close();
  }
});
test('a message id is persisted before any runtime call and handled at most once; each topic keeps its latest 50 ids', async () => {
  const f = topicFixture();
  try {
    let saved: Topic[] | undefined;
    f.rt.on.start = (params, run) => {
      saved = JSON.parse(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8')).topics;
      return run(params);
    };
    const msg = { messageId: 'om_1', content: 'hi' };
    await Promise.all([f.send(msg), f.send(msg)]);
    await f.send(msg);
    assert.deepEqual(
      saved!.map((t) => [t.state, t.messageIds]),
      [['starting', ['om_1']]],
    );
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 1);
    for (let i = 2; i <= 51; i++) await f.send({ messageId: 'om_' + i, rootId: 'om_1', content: 'm' + i });
    const ids = f.store.data.topics[0].messageIds;
    assert.equal(ids.length, 50);
    assert.deepEqual([ids[0], ids.at(-1)], ['om_2', 'om_51']);
  } finally {
    f.close();
  }
});
test('messages that arrive while a topic is starting share its agent and are prompted in order', async () => {
  const f = topicFixture();
  try {
    f.rt.on.start = async (params, run) => {
      await later(20);
      return run(params);
    };
    await Promise.all([
      f.send({ messageId: 'om_1', content: 'first' }),
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'second' }),
      f.send({ messageId: 'om_3', rootId: 'om_1', content: 'third' }),
    ]);
    assert.equal(f.store.data.topics.length, 1);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'start').length, 1);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['first', 'second', 'third'],
    );
  } finally {
    f.close();
  }
});
test('each new topic has its workspace prepared on the machine of its agent configuration before any runtime call, with the long timeout of a clone; the agent starts in the directory it returns; a message in a ready topic prepares nothing', async () => {
  const f = topicFixture();
  try {
    const seen: number[] = [],
      before: FakeHook = (params, run) => {
        seen.push(f.prepared.length);
        return run(params);
      };
    f.rt.on.start = before;
    await f.send({ messageId: 'om_1', content: 'one' });
    f.rt.on.start = before;
    await f.send({ messageId: 'om_2', content: 'two' });
    assert.deepEqual(seen, [1, 2]);
    const [one, two] = f.store.data.topics;
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'start').map((c) => c[1].cwd),
      ['~/work', '~/work'],
    );
    assert.deepEqual(f.prepared, [
      ['m', { project: { id: 'p', repos: [], workMode: 'shared', adoptedDir: '~/work' }, topicId: one.id }, 600000],
      ['m', { project: { id: 'p', repos: [], workMode: 'shared', adoptedDir: '~/work' }, topicId: two.id }, 600000],
    ]);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.equal(f.prepared.length, 2);
  } finally {
    f.close();
  }
});
test('the workspace of a topic is recorded as soon as it is prepared, while the skills are still being placed', async () => {
  const f = topicFixture();
  try {
    let place: ((kept: string[]) => void) | undefined;
    f.fake.placing = new Promise<string[]>((resolve) => (place = resolve));
    const sent = f.send({ messageId: 'om_1', content: 'one' });
    while (!f.placed.length) await new Promise((resolve) => setImmediate(resolve));
    const t = f.store.data.topics[0];
    assert.equal(t.cwd, '~/work');
    place!([]);
    await sent;
    assert.deepEqual([t.state, t.cwd], ['ready', '~/work']);
  } finally {
    f.close();
  }
});
test('a workspace that cannot be prepared fails the start like any start failure, before any runtime call, and the next message prepares it again', async () => {
  const f = topicFixture(),
    raw = 'fatal: could not read from remote repository /srv/webapp.git';
  try {
    f.fake.fail.prepare = Error(raw);
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual([t.state, t.error, t.cwd], ['failed', raw, undefined]);
    assert.equal(new Store(f.dir).data.topics[0].state, 'failed');
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.match(f.store.data.logs.at(-1)!.message, /启动失败.*could not read/);
    delete f.fake.fail.prepare;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual([t.state, f.prepared.length], ['ready', 2]);
  } finally {
    f.close();
  }
});
test('a topic that cannot start for lack of its project fails with the reason, and its thread gets the notice', async () => {
  for (const [options, reason] of [[{ binding: { defaultProjectId: 'gone' } }, '项目不存在']] satisfies [
    TopicOptions,
    string,
  ][]) {
    const f = topicFixture(options);
    try {
      await f.send({ messageId: 'om_1', content: 'one' });
      assert.deepEqual([f.store.data.topics[0].state, f.store.data.topics[0].error], ['failed', reason]);
      assert.deepEqual([f.rt.calls, f.prepared], [[], []]);
      assert.deepEqual(
        f.replies.map((r) => r[3]),
        [notice('启动失败，请在 Bridge 管理台查看原因')],
        reason,
      );
    } finally {
      f.close();
    }
  }
});
test("a project that adopted a directory on another machine than the agent configuration's is prepared without it; the project of a group works in a worktree of its own, named by the cheap model once, with the repositories, branch and skills of the project", async () => {
  const f = topicFixture({
    machines: [{ id: 'n', name: 'machine-a', enabled: true }],
    project: { adopted: { machineId: 'n', dir: '~/other' } },
  });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    await f.send({
      messageId: 'om_1',
      content: '给登录页加验证码 ![image](img_a)',
      resources: [{ type: 'image', fileKey: 'img_a' }],
    });
    const [t] = f.store.data.topics;
    assert.deepEqual(f.naming, [{ prompt: namingPrompt('给登录页加验证码') }]);
    assert.deepEqual(f.prepared, [
      [
        'm',
        { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: 'feat/add-login' },
        600000,
      ],
    ]);
    assert.deepEqual(
      [t.state, t.projectId, t.branch, t.cwd, t.routed, t.machineId],
      ['ready', 'g', 'feat/add-login', `/ws/g/${t.id}`, true, 'm'],
    );
    assert.deepEqual(f.rt.calls[0], ['start', startOf(t, `/ws/g/${t.id}`)]);
    assert.deepEqual(f.placed, [['m', `/ws/g/${t.id}`, 'claude', ['helper', 'gone'], f.placed[0][4]]]);
    assert.deepEqual(f.launched, [['m', { kind: 'claude', permissionMode: 'default', dir: `/ws/g/${t.id}` }]]);
    assert.deepEqual(new Store(f.dir).data.topics[0].task, {
      messageId: 'om_1',
      content: '给登录页加验证码 ![image](img_a)',
      resources: [{ type: 'image', fileKey: 'img_a' }],
    });
    assert.equal(f.replies.length, 0);
    // The cheap model is asked once per root message: a reply, and a topic that has to start again after a failure, ask nothing.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
    assert.equal(f.naming.length, 1);
  } finally {
    f.close();
  }
});
test('the project of a group that shares a fixed directory or has no repository needs no branch and no call of the cheap model', async () => {
  for (const project of [notes, { ...webapp, workMode: 'shared' }, { ...webapp, repos: [] }] satisfies Project[]) {
    const f = topicFixture();
    withProjects(f, project);
    f.b.defaultProjectId = project.id;
    try {
      await f.send({ messageId: 'om_1', content: '写点东西' });
      const [t] = f.store.data.topics;
      assert.deepEqual([f.naming, t.branch, t.state], [[], undefined, 'ready'], project.name);
      assert.equal('branch' in (f.prepared[0][1] as Sent), false);
    } finally {
      f.close();
    }
  }
});
test('a binding that fixes an agent configuration starts every new topic of its chat as that configuration, without asking the model and whatever the default is; the start log line says the binding fixed it', async () => {
  const f = configsFixture({ binding: { agentConfigId: 'c2' } });
  f.fake.model = () => Error('the model must not be asked');
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, t.agentConfigId, t.machineId, f.naming.length], ['ready', 'c2', 'n', 0]);
    assert.deepEqual(startLogs(f), [
      ['info', `个人助手：已在 machine-c 启动 ${t.agentName}，绑定固定用 Agent 配置「machine-c · Codex」`],
    ]);
  } finally {
    f.close();
  }
});
test('a topic of a binding that fixes an agent configuration fails, naming it, when its machine is disabled or offline, and never runs as another configuration; the next message starts it once the machine is back', async () => {
  const f = configsFixture({ binding: { agentConfigId: 'c2' } });
  const named = '这个群固定的 Agent 配置「machine-c · Codex」所在的机器不在线';
  try {
    f.offline('n');
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.state, t.error, t.routed, f.naming.length, f.rt.calls, f.prepared],
      ['failed', named, undefined, 0, [], []],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent 启动失败：${named}`)],
    );
    delete f.rt.hosts.n;
    f.store.data.machines.find((m) => m.id === 'n')!.enabled = false;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再试一次' });
    assert.deepEqual([t.state, t.error], ['failed', named]);
    f.store.data.machines.find((m) => m.id === 'n')!.enabled = true;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '再试一次' });
    assert.deepEqual([t.state, t.agentConfigId, f.naming.length], ['ready', 'c2', 0]);
  } finally {
    f.close();
  }
});
test('a topic that a member opens in a members chat that fixes a configuration not open to members does not start and says so, without falling back to one that is open; an owner in the same chat gets the fixed configuration', async () => {
  const f = configsFixture({ binding: { access: 'members', agentConfigId: 'c2' } });
  f.store.data.agentConfigs.find((c) => c.id === 'c5')!.openToMembers = true;
  const member = { senderId: 'ou_member', senderName: '赵六' };
  try {
    await f.send({ messageId: 'om_1', content: '查一下报错', ...member });
    const [refused] = f.store.data.topics;
    const named = '这个群固定的 Agent 配置「machine-c · Codex」没有对群成员开放';
    assert.deepEqual([refused.state, refused.error, f.naming.length], ['failed', named, 0]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent 启动失败：${named}`)],
    );
    await f.send({ messageId: 'om_2', content: '查一下报错' });
    assert.deepEqual([f.store.data.topics[1].state, f.store.data.topics[1].agentConfigId], ['ready', 'c2']);
    f.store.data.agentConfigs.find((c) => c.id === 'c2')!.openToMembers = true;
    await f.send({ messageId: 'om_3', content: '查一下报错', ...member });
    assert.deepEqual([f.store.data.topics[2].agentConfigId, f.naming.length], ['c2', 0]);
  } finally {
    f.close();
  }
});
test('a topic keeps the configuration it started with: once its agent is gone, a reply starts it again as that configuration on its machine, without asking the model, whatever the default is now', async () => {
  const f = configsFixture();
  f.fake.model = () => 'AGENT=machine-c · Codex';
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, t.agentConfigId], ['ready', 'c2']);
    f.rt.agents.length = 0;
    f.fake.model = () => 'AGENT=machine-b · Claude';
    f.store.data.defaultAgentConfigId = 'c5';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
    assert.deepEqual([t.state, t.agentConfigId, t.machineId, f.naming.length], ['ready', 'c2', 'n', 1]);
    assert.deepEqual(
      f.launched.map(([machine, params]) => [machine, (params as Sent).kind]),
      [
        ['n', 'codex'],
        ['n', 'codex'],
      ],
    );
    assert.equal(
      startLogs(f).at(-1)![1],
      `个人助手：已在 machine-c 启动 ${t.agentName}，Agent 配置「machine-c · Codex」`,
    );
  } finally {
    f.close();
  }
});
test('a new topic posts no card of its own into the thread, and a click on the dropdown of the start card that older topics have is answered with a toast and changes nothing', async () => {
  const f = topicFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    await f.send({ messageId: 'om_1', content: '做点事' });
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, f.replies, f.updated], ['ready', [], []]);
    assert.equal('startCard' in t, false);
    const calls = f.rt.calls.length,
      before = JSON.stringify(f.store.data.topics);
    const answer = f.topics.click(allowed, {
      messageId: 'om_start_1',
      chatId: 'oc_1',
      operator: { openId: 'ou_user' },
      action: { tag: 'select_static', value: { restart: 'project', render: 1 }, option: 'p' },
    } as unknown as Click);
    assert.deepEqual(answer, { toast: { type: 'info', content: '这个请求已失效' } });
    assert.deepEqual(
      [f.rt.calls.length, JSON.stringify(f.store.data.topics), f.replies, f.updated],
      [calls, before, [], []],
    );
  } finally {
    f.close();
  }
});
test('the configuration of an agent decides how it is launched: its model, its permission mode and its commands go to the client with the directory, and what the client returns, for every kind of agent, is the command line of the start: the topics add nothing of their own', async () => {
  for (const [config, params, command] of [
    [
      { permissionMode: 'auto', model: 'sonnet', allowedCommands: ['helper'] },
      { kind: 'claude', permissionMode: 'auto', model: 'sonnet', allowedCommands: ['helper'] },
      ['--permission-mode', 'auto', '--model', 'sonnet'],
    ],
    [{ permissionMode: undefined }, { kind: 'claude', permissionMode: 'default' }, ['--permission-mode', 'default']],
    [
      { kind: 'codex', model: 'gpt-5' },
      { kind: 'codex', model: 'gpt-5' },
      ['-m', 'gpt-5', '-c', 'projects={"~/work"={trust_level="trusted"}}'],
    ],
    [{ kind: 'codex' }, { kind: 'codex' }, ['-c', 'projects={"~/work"={trust_level="trusted"}}']],
    [
      { kind: 'agy' },
      { kind: 'agy' },
      ['--settings', '{"trustedWorkspaces":["~/work"],"toolPermission":"always-proceed"}'],
    ],
  ] satisfies [Partial<AgentConfig>, Sent, string[]][]) {
    const f = topicFixture({ config });
    try {
      await f.send({ messageId: 'om_1', content: 'one' });
      assert.deepEqual(f.launched, [['m', { ...params, dir: '~/work' }]], JSON.stringify(config));
      const t = f.store.data.topics[0];
      assert.deepEqual(
        f.rt.calls.filter((c) => c[0] === 'start'),
        [['start', { ...startOf(t, '~/work', command), kind: params.kind }]],
        JSON.stringify(config),
      );
    } finally {
      f.close();
    }
  }
});
test('a topic passes its project prompt into prepareLaunch when present, and omits it when the project has none', async () => {
  const f = topicFixture();
  try {
    f.store.data.projects[0].prompt = '只读，不改代码';
    await f.send({ messageId: 'om_1', content: '查一下状态' });
    assert.deepEqual(f.launched, [
      ['m', { kind: 'claude', permissionMode: 'default', dir: '~/work', prompt: '只读，不改代码' }],
    ]);
  } finally {
    f.close();
  }
});
test('a multi-repository project prepends a generated layout line to prepareLaunch prompt for isolated and shared modes, uses workspace directory names, and omits it for zero or one repository', async () => {
  // Isolated multi-repo with owner prompt: generated line comes first on its own line, using the topic branch.
  const isoWithPrompt = topicFixture({
    project: {
      workMode: 'isolated',
      repos: [
        'git@example.com:team/genvi.git',
        'git@example.com:team/promoter.git',
        'git@example.com:team/promoter_idl.git',
      ],
      prompt: '只读，不改代码',
    },
  });
  isoWithPrompt.fake.model = () => 'BRANCH=feat/add-layout\n';
  try {
    await isoWithPrompt.send({ messageId: 'om_1', content: '查一下代码' });
    assert.equal(
      (isoWithPrompt.launched[0][1] as { prompt?: string }).prompt,
      '当前目录下有这些仓库：genvi/、promoter/、promoter_idl/，都在分支 feat/add-layout 上。\n只读，不改代码',
    );
  } finally {
    isoWithPrompt.close();
  }

  // Isolated multi-repo without owner prompt and with duplicate repo basenames: still gets the generated line with deduplicated dir names.
  const isoNoPrompt = topicFixture({
    project: {
      workMode: 'isolated',
      repos: ['git@example.com:team/app.git', 'git@example.com:other/app.git'],
    },
  });
  isoNoPrompt.fake.model = () => 'BRANCH=fix/dup\n';
  try {
    await isoNoPrompt.send({ messageId: 'om_1', content: '修一下' });
    assert.equal(
      (isoNoPrompt.launched[0][1] as { prompt?: string }).prompt,
      '当前目录下有这些仓库：app/、app-2/，都在分支 fix/dup 上。',
    );
  } finally {
    isoNoPrompt.close();
  }

  // Shared multi-repo with and without owner prompt.
  const sharedWithPrompt = topicFixture({
    project: {
      workMode: 'shared',
      repos: ['git@example.com:team/genvi.git', 'git@example.com:team/promoter.git'],
      prompt: '不要改文件',
    },
  });
  try {
    await sharedWithPrompt.send({ messageId: 'om_1', content: '看日志' });
    assert.equal(
      (sharedWithPrompt.launched[0][1] as { prompt?: string }).prompt,
      '当前目录下有这些仓库：genvi/、promoter/，这个目录由项目的所有运行共用。\n不要改文件',
    );
  } finally {
    sharedWithPrompt.close();
  }

  const sharedNoPrompt = topicFixture({
    project: {
      workMode: 'shared',
      repos: ['git@example.com:team/genvi.git', 'git@example.com:team/promoter.git'],
    },
  });
  try {
    await sharedNoPrompt.send({ messageId: 'om_1', content: '看日志' });
    assert.equal(
      (sharedNoPrompt.launched[0][1] as { prompt?: string }).prompt,
      '当前目录下有这些仓库：genvi/、promoter/，这个目录由项目的所有运行共用。',
    );
  } finally {
    sharedNoPrompt.close();
  }

  // Zero or one repository gets no generated line: only the owner prompt when set, else omitted.
  for (const repos of [[], ['git@example.com:team/genvi.git']]) {
    const f = topicFixture({ project: { workMode: 'isolated', repos } });
    try {
      await f.send({ messageId: 'om_1', content: '一' });
      assert.equal('prompt' in (f.launched[0][1] as object), false, JSON.stringify(repos));
    } finally {
      f.close();
    }
    const fWithPrompt = topicFixture({
      project: { workMode: 'isolated', repos, prompt: '只读' },
    });
    try {
      await fWithPrompt.send({ messageId: 'om_1', content: '二' });
      assert.equal((fWithPrompt.launched[0][1] as { prompt?: string }).prompt, '只读', JSON.stringify(repos));
    } finally {
      fWithPrompt.close();
    }
  }
});
test('a launch that cannot be prepared fails the start before the agent is started, but after the workspace exists; a changed permission mode applies to the topics opened afterwards', async () => {
  const f = topicFixture();
  try {
    f.fake.fail.launch = Error('~/.claude.json 写不进去');
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual([t.state, t.error], ['failed', '~/.claude.json 写不进去']);
    assert.deepEqual([f.rt.calls, f.prepared.length], [[], 1]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
    delete f.fake.fail.launch;
    f.config.permissionMode = 'auto';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(startCommands(f), [['--permission-mode', 'auto']]);
  } finally {
    f.close();
  }
});
test("the topics of a binding of an older version keep the directory they started in: a failed one is started again there, without the project's workspace or the cheap model", async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const [t] = f.store.data.topics;
    delete t.routed;
    t.cwd = '~/old';
    t.state = 'failed';
    f.prepared.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'again' });
    assert.deepEqual([t.state, t.cwd, f.prepared, f.naming], ['ready', '~/old', [], []]);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'start').at(-1)?.[1].cwd, '~/old');
  } finally {
    f.close();
  }
});
test("right before a new topic starts its agent, Bridge's skills are placed for the binding's agent kind in its working directory on its machine: for a first topic, another one and a topic that begin opens; a message in a ready topic places nothing", async () => {
  for (const kind of ['claude', 'codex', 'agy'] satisfies Kind[]) {
    const f = topicFixture({ config: { kind } });
    try {
      await f.send({ messageId: 'om_1', content: 'one' });
      await f.send({ messageId: 'om_2', content: 'two' });
      await f.topics.begin(allowed, f.b, 'om_root', { title: '报告', msg: { messageId: 'om_root', content: '写报告' } })
        .delivered;
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
      const starts = f.rt.calls.flatMap((c, i) => (c[0] === 'start' ? [i] : []));
      assert.equal(starts.length, 3);
      assert.deepEqual(
        f.placed,
        starts.map((i) => ['m', '~/work', kind, [], i]),
        kind,
      );
      assert.deepEqual(skillLogs(f), []);
    } finally {
      f.close();
    }
  }
});
test("a placement of skills that fails is only logged, and the topic starts and prompts its agent as usual; same-name skills that are not Bridge's are logged as left alone", async () => {
  const f = topicFixture(),
    raw = "mkdir: cannot create directory '/home/u/work/.claude': Permission denied";
  try {
    f.fake.placing = Error(raw);
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.equal(f.store.data.topics[0].state, 'ready');
    assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a1', text: 'one' }]);
    assert.deepEqual(f.replies, []);
    f.fake.placing = ['/home/u/work/.claude/skills/bridge-schedule'];
    await f.send({ messageId: 'om_2', content: 'two' });
    assert.equal(f.store.data.topics[1].state, 'ready');
    assert.deepEqual(skillLogs(f), [
      ['error', `个人助手：未能在 ~/work 放置 skill，${raw}`],
      ['info', '个人助手：/home/u/work/.claude/skills/bridge-schedule 已存在同名 skill，不是 Bridge 写入的，未改动'],
    ]);
  } finally {
    f.close();
  }
});
test('a topic whose named agent is gone is closed with one notice, and the messages that follow start it again in a new agent, which they are prompted to', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const [t] = f.store.data.topics;
    // Another agent took the reference, which the topic does not hold: it reports no claim.
    f.rt.agents.splice(0, 1, listed('a1', { name: 'someone-else' }));
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(
      f.rt.calls.slice(0, 2).map((c) => c[0]),
      ['list', 'start'],
    );
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1]),
      [
        { agent: 'a2', text: 'two' },
        { agent: 'a2', text: 'three' },
      ],
    );
    assert.deepEqual([t.state, t.endedAt, f.rt.calls.filter((c) => c[0] === 'start').length], ['ready', undefined, 1]);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('a failed start marks the topic failed with a notice that carries no error details; the next message starts it again', async () => {
  const f = topicFixture();
  try {
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'agent target pane w1:p1 has no live terminal');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual([t.state, t.error], ['failed', 'agent target pane w1:p1 has no live terminal']);
    assert.equal(new Store(f.dir).data.topics[0].state, 'failed');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
    assert.match(f.store.data.logs.at(-1)!.message, /agent target pane w1:p1 has no live terminal/);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'prompt'),
      false,
    );
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(f.rt.calls, [
      ['start', startOf(t)],
      ['claim', { agent: 'a1' }],
      ['prompt', { agent: 'a1', text: 'two' }],
    ]);
    assert.deepEqual([t.state, t.error, t.agent, f.store.data.topics.length], ['ready', '', 'a1', 1]);
  } finally {
    f.close();
  }
});
test('a topic whose only configuration is on a disconnected machine fails without calling its runtime, and says that no configuration can run it; a topic that started there before fails the same way as its own machine', async () => {
  const f = topicFixture({ machine: { enabled: false } });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(
      [f.rt.calls, f.store.data.topics[0].state, f.store.data.topics[0].error, f.replies.map((r) => r[3])],
      [
        [],
        'failed',
        '能用的 Agent 配置所在的机器都不在线',
        [notice('能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。')],
      ],
    );
    // A topic that started there and ended keeps its configuration: it does not start again while the machine is disconnected.
    const t = f.store.data.topics[0];
    Object.assign(t, { state: 'closed', routed: true, agentConfigId: 'c', machineId: 'm' });
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(
      [f.rt.calls, t.state, t.error, f.replies.map((r) => r[3])],
      [[], 'failed', '机器连接已停用', [notice('启动失败，请在 Bridge 管理台查看原因')]],
    );
  } finally {
    f.close();
  }
});
test('while the client of its machine is offline, a new topic does not start and says so in its thread, also when the client goes offline while the topic starts, and the next message retries it; a message to a ready topic is not prompted and gets the notice of the machine', async () => {
  const f = topicFixture(),
    offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual([t.state, t.error], ['failed', '能用的 Agent 配置所在的机器都不在线']);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。')],
    );
    delete f.rt.down;
    f.fake.fail.prepare = offline;
    f.replies.length = 0;
    await f.send({ messageId: 'om_1b', rootId: 'om_1', content: 'one again' });
    assert.deepEqual([t.state, t.error], ['failed', offline.message]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('机器 machine-b 离线：它的 Bridge 客户端没有连上。话题没有启动，请稍后重发消息')],
    );
    delete f.fake.fail.prepare;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.equal(t.state, 'ready');
    f.rt.down = offline;
    f.replies.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('机器 machine-b 离线：它的 Bridge 客户端没有连上。这条消息没有发给 Agent，请稍后重发')],
    );
    assert.equal(t.state, 'ready');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['two'],
    );
  } finally {
    f.close();
  }
});
test('a topic whose agent waits for a confirmation once it started, such as a trust prompt, is ready and claimed: the prompt that meets the blocked agent sends a notice; another prompt error is logged and the thread says that the message did not go to the agent', async () => {
  const f = topicFixture();
  try {
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'agent a1 is blocked and requires interactive input');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim', 'prompt', 'list'],
    );
    assert.equal(f.rt.agents[0].claimed, true);
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'ready');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${t.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`)],
    );
    f.rt.on.prompt = () => {
      throw coded('runtime_refused', 'pty closed');
    };
    f.replies.length = 0;
    const logs = f.store.data.logs.length;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('消息没有发给 Agent：pty closed')],
    );
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 2);
    assert.equal(f.store.data.topics[0].state, 'ready');
    const errors = f.store.data.logs.slice(logs);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].level, 'error');
    assert.match(errors[0].message, /pty closed/);
  } finally {
    f.close();
  }
});
test('the agent of a topic is claimed while the topic is still starting, after it started; a topic whose agent cannot be claimed fails to start', async () => {
  const f = topicFixture();
  try {
    let during;
    f.rt.on.claim = (params, run) => {
      during = [f.store.data.topics[0].state, f.rt.agents.map((a) => a.ref)];
      return run(params);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(during, ['starting', ['a1']]);
    assert.equal(f.store.data.topics[0].state, 'ready');
    f.rt.on.claim = () => {
      throw coded('agent_not_found', 'no agent a2');
    };
    await f.send({ messageId: 'om_2', content: 'two' });
    const t = f.store.data.topics[1];
    assert.deepEqual([t.state, t.error], ['failed', 'no agent a2']);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 1);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
  } finally {
    f.close();
  }
});
