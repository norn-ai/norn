import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { wallTime } from '../feishu/outbound-cards.ts';
import { agentNameOf } from './agent-name.ts';
import { namingPrompt } from '../capabilities/worktree-branch.mjs';
import type { FakeHook } from '../testing/fake-runtime.ts';
import type { Topic } from './contracts.ts';
import type { Kind } from '../machines/contracts.ts';
import type { AgentConfig, Project } from '../capabilities/contracts.ts';
import type { Click } from '../feishu/request-cards.ts';
import {
  allowed,
  assert,
  coded,
  configsFixture,
  listed,
  notes,
  notice,
  readyTopic,
  refOf,
  type Sent,
  startCommands,
  startOf,
  starts,
  topicFixture,
  type TopicOptions,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
test('a start failure with a local path and an English Herdr error keeps them out of the Feishu notice', async () => {
  const f = topicFixture(),
    raw = 'no herdr server is running at /home/someone/.config/herdr/herdr.sock; run `herdr server`';
  try {
    f.rt.on.start = () => {
      throw Error(raw);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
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
    await f.settle();
    const [t] = f.store.data.topics,
      { id, createdAt, ...rest } = t;
    assert.equal(f.tasks.get(f.store.links.idFor(t.id)!).goal, text);
    assert.ok(createdAt > 0);
    assert.deepEqual(starts(f), [{ ...startOf(t), title }]);
    assert.deepEqual(f.prompts('a1'), [text]);
    assert.deepEqual(f.rt.timeouts[0], 90000);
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
      session: id,
      title,
      state: 'open',
      error: '',
      messageIds: ['om_1'],
      awaitingReply: ['msg:om_1'],
      reactions: [],
      cards: [],
      cot: { cotId: 'c1', messageId: 'om_cot_1', origin: 'om_1', waiting: false },
    });
    assert.equal(new Store(f.dir).data.topics[0].state, 'open');
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('another topic starts an agent of its own under the same group with its own title; replies in a topic prompt its agent without a new start', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '第一个话题' });
    await f.settle();
    await f.send({ messageId: 'om_2', content: '第二个\n  话题' });
    await f.settle();
    const second = f.store.data.topics[1];
    assert.deepEqual(starts(f).slice(1), [startOf(second)]);
    assert.deepEqual(f.prompts('a2'), ['第二个\n  话题']);
    assert.deepEqual([second.rootId, refOf(f, second), second.title], ['om_2', 'a2', '第二个 话题']);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '继续第一个' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['第一个话题', '继续第一个']);
    assert.equal(starts(f).length, 2);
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
      await f.settle();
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
    await f.settle();
    f.config.permissionMode = 'auto';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'more' });
    await f.settle();
    await f.send({ messageId: 'om_3', content: 'two' });
    await f.settle();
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
    await f.settle();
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
    // The start waits until the three messages are in, as a start that takes a while does.
    let startNow!: () => void;
    const gate = new Promise<void>((resolve) => (startNow = resolve));
    f.rt.on.start = async (params, run) => {
      await gate;
      return run(params);
    };
    await Promise.all([
      f.send({ messageId: 'om_1', content: 'first' }),
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'second' }),
      f.send({ messageId: 'om_3', rootId: 'om_1', content: 'third' }),
    ]);
    startNow();
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    assert.equal(starts(f).length, 1);
    assert.deepEqual(f.prompts('a1'), ['first', 'second', 'third']);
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
    await f.settle();
    f.rt.on.start = before;
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.settle();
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
    await f.settle();
    assert.equal(f.prepared.length, 2);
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
    await f.settle();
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
    await f.settle();
    assert.deepEqual([t.state, f.prepared.length], ['open', 2]);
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
      await f.settle();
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
    await f.settle();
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
      ['open', 'g', 'feat/add-login', `/ws/g/${t.id}`, true, 'm'],
    );
    assert.deepEqual(starts(f), [startOf(t, `/ws/g/${t.id}`)]);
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
    await f.settle();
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
      await f.settle();
      const [t] = f.store.data.topics;
      assert.deepEqual([f.naming, t.branch, t.state], [[], undefined, 'open'], project.name);
      assert.equal('branch' in (f.prepared[0][1] as Sent), false);
    } finally {
      f.close();
    }
  }
});
test('a binding that fixes an agent configuration starts every new topic of its chat as that configuration, without asking the model and whatever the default is', async () => {
  const f = configsFixture({ binding: { agentConfigId: 'c2' } });
  f.fake.model = () => Error('the model must not be asked');
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    await f.settle();
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, t.agentConfigId, t.machineId, f.naming.length], ['open', 'c2', 'n', 0]);
  } finally {
    f.close();
  }
});
test('a topic of a binding that fixes an agent configuration waits without a word in the thread while the client of its machine is offline, and never runs as another configuration; it starts by itself once the machine is back', async () => {
  const f = configsFixture({ binding: { agentConfigId: 'c2' } });
  try {
    f.offline('n');
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    await f.settle();
    await f.tick();
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.state, t.routed, t.startWait?.machines, f.naming.length, f.rt.calls, f.prepared, f.replies],
      ['starting', undefined, ['n'], 0, [], [], []],
    );
    delete f.rt.hosts.n;
    await f.tick();
    assert.deepEqual([t.state, t.agentConfigId, f.naming.length, f.replies], ['open', 'c2', 0, []]);
  } finally {
    f.close();
  }
});
test('a topic of a binding that fixes an agent configuration fails, naming it, when its machine is disabled, and never runs as another configuration; the next message starts it once the machine is enabled', async () => {
  const f = configsFixture({ binding: { agentConfigId: 'c2' } });
  const named = '这个群固定的 Agent 配置「machine-c · Codex」所在的机器不在线';
  try {
    f.store.data.machines.find((m) => m.id === 'n')!.enabled = false;
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    await f.settle();
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.state, t.error, t.routed, f.naming.length, f.rt.calls, f.prepared],
      ['failed', named, undefined, 0, [], []],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent 启动失败：${named}`)],
    );
    f.store.data.machines.find((m) => m.id === 'n')!.enabled = true;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再试一次' });
    await f.settle();
    assert.deepEqual([t.state, t.agentConfigId, f.naming.length], ['open', 'c2', 0]);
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
    await f.settle();
    const [refused] = f.store.data.topics;
    const named = '这个群固定的 Agent 配置「machine-c · Codex」没有对群成员开放';
    assert.deepEqual([refused.state, refused.error, f.naming.length], ['failed', named, 0]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent 启动失败：${named}`)],
    );
    await f.send({ messageId: 'om_2', content: '查一下报错' });
    await f.settle();
    assert.deepEqual([f.store.data.topics[1].state, f.store.data.topics[1].agentConfigId], ['open', 'c2']);
    f.store.data.agentConfigs.find((c) => c.id === 'c2')!.openToMembers = true;
    await f.send({ messageId: 'om_3', content: '查一下报错', ...member });
    await f.settle();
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
    await f.settle();
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, t.agentConfigId], ['open', 'c2']);
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    f.fake.model = () => 'AGENT=machine-b · Claude';
    f.store.data.defaultAgentConfigId = 'c5';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
    await f.settle();
    assert.deepEqual([t.state, t.agentConfigId, t.machineId, f.naming.length], ['open', 'c2', 'n', 1]);
    assert.deepEqual(
      f.launched.map(([machine, params]) => [machine, (params as Sent).kind]),
      [
        ['n', 'codex'],
        ['n', 'codex'],
      ],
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
    await f.settle();
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, f.replies, f.updated], ['open', [], []]);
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
      await f.settle();
      assert.deepEqual(f.launched, [['m', { ...params, dir: '~/work' }]], JSON.stringify(config));
      const t = f.store.data.topics[0];
      assert.deepEqual(starts(f), [{ ...startOf(t, '~/work', command), kind: params.kind }], JSON.stringify(config));
    } finally {
      f.close();
    }
  }
});
test('a topic passes its project prompt into the local launch arguments when present, and omits it when the project has none', async () => {
  const f = topicFixture();
  try {
    f.store.data.projects[0].prompt = '只读，不改代码';
    await f.send({ messageId: 'om_1', content: '查一下状态' });
    await f.settle();
    assert.deepEqual(f.launched, [
      ['m', { kind: 'claude', permissionMode: 'default', dir: '~/work', prompt: '只读，不改代码' }],
    ]);
  } finally {
    f.close();
  }
});
test('a multi-repository project prepends a generated layout line to the local launch arguments prompt for isolated and shared modes, uses workspace directory names, and omits it for zero or one repository', async () => {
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
    await isoWithPrompt.settle();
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
    await isoNoPrompt.settle();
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
    await sharedWithPrompt.settle();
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
    await sharedNoPrompt.settle();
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
      await f.settle();
      assert.equal('prompt' in (f.launched[0][1] as object), false, JSON.stringify(repos));
    } finally {
      f.close();
    }
    const fWithPrompt = topicFixture({
      project: { workMode: 'isolated', repos, prompt: '只读' },
    });
    try {
      await fWithPrompt.send({ messageId: 'om_1', content: '二' });
      await fWithPrompt.settle();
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
    await f.settle();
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
    await f.settle();
    assert.deepEqual(startCommands(f), [['--permission-mode', 'auto']]);
  } finally {
    f.close();
  }
});
test("the topics of a binding of an older version keep the directory they started in: a failed one is started again there, without the project's workspace or the cheap model", async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const [t] = f.store.data.topics;
    // A topic that failed has no open session.
    await f.sessions.close(t.session!);
    await f.settle();
    delete t.routed;
    t.cwd = '~/old';
    t.state = 'failed';
    f.prepared.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'again' });
    await f.settle();
    assert.deepEqual([t.state, t.cwd, f.prepared, f.naming], ['open', '~/old', [], []]);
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
      await f.settle();
      await f.send({ messageId: 'om_2', content: 'two' });
      await f.settle();
      await f.topics.begin(allowed, f.b, 'om_root', { title: '报告', msg: { messageId: 'om_root', content: '写报告' } })
        .delivered;
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
      await f.settle();
      const startIndexes = f.rt.calls.flatMap((c, i) => (c[0] === 'start' ? [i] : []));
      assert.equal(startIndexes.length, 3);
      assert.deepEqual(
        f.placed,
        startIndexes.map((i) => ['m', '~/work', kind, [], i]),
        kind,
      );
    } finally {
      f.close();
    }
  }
});
test("a placement of skills that fails, or that leaves same-name skills that are not Bridge's alone, does not keep the topic from starting and prompting its agent, and the thread hears nothing of it", async () => {
  const f = topicFixture(),
    raw = "mkdir: cannot create directory '/home/u/work/.claude': Permission denied";
  try {
    f.fake.placing = Error(raw);
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.equal(f.store.data.topics[0].state, 'open');
    assert.deepEqual(f.prompts('a1'), ['one']);
    assert.deepEqual(f.replies, []);
    f.fake.placing = ['/home/u/work/.claude/skills/bridge-schedule'];
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.settle();
    assert.equal(f.store.data.topics[1].state, 'open');
    assert.deepEqual(f.prompts('a2'), ['two']);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('a topic whose agent was replaced by another one under its reference loses the turn it was on with one notice, and the messages that follow start a new agent, which they are prompted to', async () => {
  const f = await readyTopic();
  try {
    const t = f.t;
    // Another agent took the reference, which the topic does not hold: it reports no claim.
    f.rt.stream('a1').exit();
    f.rt.agents.splice(0, 1, listed('a1', { name: 'someone-else' }));
    await f.commit();
    assert.equal(f.replies.length, 1);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.settle();
    assert.equal(starts(f).length, 1);
    // The messages that wait while the agent starts go to it in order, together when both waited.
    assert.equal(f.prompts('a2').join('\n\n'), 'two\n\nthree');
    assert.deepEqual([t.state, t.endedAt, f.replies.length], ['open', undefined, 1]);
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
    await f.settle();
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
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(starts(f).slice(1), [startOf(t)]);
    assert.deepEqual(f.prompts('a1'), ['two']);
    assert.deepEqual([t.state, t.error, refOf(f, t), f.store.data.topics.length], ['open', '', 'a1', 1]);
  } finally {
    f.close();
  }
});
test('a topic whose only configuration is on a disconnected machine fails without calling its runtime, and says that no configuration can run it', async () => {
  const f = topicFixture({ machine: { enabled: false } });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.deepEqual(
      [f.rt.calls, f.store.data.topics[0].state, f.store.data.topics[0].error, f.replies.map((r) => r[3])],
      [
        [],
        'failed',
        '能用的 Agent 配置所在的机器都不在线',
        [notice('能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。')],
      ],
    );
  } finally {
    f.close();
  }
});
test('while the client of its machine is offline, a new topic that only that machine can run keeps its message without a word in the thread and starts by itself once the machine is back, as does a topic whose start meets the offline client; a message to an open topic waits for the machine without a word in the thread, and it goes to the agent when the machine is back', async () => {
  const f = topicFixture(),
    offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    assert.deepEqual([t.state, t.routed, t.startWait?.machines, f.replies], ['starting', undefined, ['m'], []]);
    delete f.rt.down;
    f.fake.fail.prepare = offline;
    await f.tick();
    assert.deepEqual([t.state, t.routed, t.error, t.startWait?.machines], ['starting', true, offline.message, ['m']]);
    await f.waitForNotice();
    await f.tick();
    await f.tick();
    assert.deepEqual(f.replies, []);
    delete f.fake.fail.prepare;
    await f.tick();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a1'), ['one']);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['one', 'two']);
    f.rt.down = offline;
    f.replies.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.settle();
    await f.waitForNotice();
    assert.deepEqual(f.replies, []);
    assert.equal(t.state, 'open');
    assert.deepEqual((await f.sessions.get(t.session!)).queued, ['msg:om_3']);
    delete f.rt.down;
    await f.tick();
    assert.deepEqual((await f.sessions.get(t.session!)).queued, []);
    assert.equal(f.prompts('a1').at(-1), 'three');
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('a topic whose agent waits for a confirmation once it started, such as a trust prompt, is open and claimed: the message waits, and once two polls see the agent blocked the thread says to open its terminal; a prompt that fails otherwise gets the thread a notice that the message did not go to the agent', async () => {
  const f = topicFixture();
  try {
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'agent a1 is blocked and requires interactive input');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.equal(f.rt.agents[0].claimed, true);
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'open');
    assert.deepEqual(f.replies, []);
    const agent = f.agentOf('a1');
    f.rt.stream(agent.ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${agentNameOf(t)} 正在终端里等待操作，请到终端里打开它处理`)],
    );
  } finally {
    f.close();
  }
});
test('a prompt that the runtime refuses for a reason of its own gets the thread a notice that the message did not go to the agent, and the topic stays open', async () => {
  const f = await readyTopic();
  try {
    f.rt.on.prompt = () => {
      throw coded('runtime_refused', 'pty closed');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice(`Agent ${agentNameOf(f.t)} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`)],
    );
    assert.equal(f.t.state, 'open');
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
    await f.settle();
    assert.deepEqual(during, ['starting', ['a1']]);
    assert.equal(f.store.data.topics[0].state, 'open');
    f.rt.on.claim = () => {
      throw coded('agent_not_found', 'no agent a2');
    };
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.settle();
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

test('a workspace preparation that does not reach the runtime keeps the message and tries again at each tick, and nobody hears of it while the machine is not paused', async () => {
  const f = topicFixture();
  try {
    f.fake.fail.prepare = coded('runtime_unreachable', 'down');
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    await f.tick();
    assert.equal(f.store.data.topics[0].state, 'starting');
    await f.waitForNotice();
    await f.tick();
    assert.deepEqual([f.replies, f.posted], [[], []]);
    delete f.fake.fail.prepare;
    await f.tick();
    assert.deepEqual(f.prompts('a1'), ['one']);
  } finally {
    f.close();
  }
});

test('an integration that the machine cannot run during workspace preparation keeps the message, tells the thread nothing, and tells the owner once in person after 30 seconds, and again that it is back', async () => {
  const clock = { now: Date.parse('2026-12-23T11:31:00+08:00') };
  const f = topicFixture({ now: () => clock.now });
  try {
    f.fake.fail.prepare = coded('kind_unavailable', 'claude is not available');
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const since = clock.now;
    f.replies.length = 0;
    clock.now += 29000;
    await f.tick();
    assert.equal(f.store.data.topics[0].state, 'starting');
    assert.deepEqual(f.posted, []);
    clock.now += 1000;
    await f.tick();
    await f.tick();
    const at = wallTime(since, clock.now);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.posted, [
      [
        'a',
        'ou_user',
        notice(
          `machine-b 上 claude 的 Agent 集成 ${at} 起不可用。发往 machine-b 上 claude Agent 的消息在排队，集成恢复后投递，不用重发。`,
        ),
      ],
    ]);
    delete f.fake.fail.prepare;
    await f.tick();
    await f.tick();
    assert.deepEqual(f.prompts('a1'), ['one']);
    assert.deepEqual(
      f.updated.map((u) => u[2]),
      [
        notice(
          `machine-b 上 claude 的 Agent 集成 ${at} 不可用、${wallTime(clock.now, clock.now)} 恢复，排队的消息已开始投递。`,
        ).card,
      ],
    );
  } finally {
    f.close();
  }
});

for (const fixed of [true, false])
  test(
    'a start that waits for herdr before it is routed says nothing in the thread, the owner hears of the machine once it was out of reach for 30 seconds after a restart of the control plane, and the topic starts once herdr is back, with fixed=' +
      fixed,
    async (t) => {
      let now = Date.parse('2026-12-23T11:31:00+08:00');
      const f = topicFixture({ now: () => now, binding: fixed ? { agentConfigId: 'c' } : {} });
      t.after(f.close);
      const lost = coded('runtime_unreachable', 'norn 客户端与 herdr 断开连接');
      f.rt.down = lost;
      f.sessions.unavailable('m', 'runtime_unreachable', lost.message);
      await f.send({ messageId: 'om_1', content: 'first' });
      await f.settle();
      const topic = () => f.store.data.topics[0];
      assert.deepEqual(
        [topic().state, topic().pending?.map((m) => m.messageId), topic().startWait?.machines],
        ['starting', ['om_1'], ['m']],
      );
      now += 29999;
      await f.restart();
      // The control plane counts the machine offline as it starts, until its client says again that herdr is out of reach.
      const boot = now;
      f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
      now += 1;
      f.sessions.unavailable('m', 'runtime_unreachable', lost.message);
      await f.tick();
      now = boot + 29999;
      await f.tick();
      assert.deepEqual(f.posted, [], 'the restart gives the machine 30 seconds again');
      now = boot + 30000;
      await f.tick();
      const waiting = `machine-b 的 norn 客户端 ${wallTime(boot, now)} 起与 herdr 断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
      assert.deepEqual(f.posted, [['a', 'ou_user', notice(waiting)]]);
      delete f.rt.down;
      await f.tick();
      await f.tick();
      assert.equal(topic().state, 'open');
      assert.equal(topic().agentConfigId, 'c');
      assert.deepEqual(f.prompts('a1'), ['first']);
      assert.deepEqual([f.replies, f.posted.length, f.updated.length], [[], 1, 1]);
    },
  );
