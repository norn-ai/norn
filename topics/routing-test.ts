import test from 'node:test';
import { Store } from '../store/core.ts';
import { nameTask } from './routing.ts';
import type { AskModel } from './model.ts';
import { namingPrompt } from './worktree-branch.mjs';
import type { AgentConfig, Project } from '../store/state.ts';
import {
  assert,
  configsFixture,
  direct,
  notes,
  notice,
  type Sent,
  topicFixture,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
const portal: Project = {
  id: 'pr',
  name: 'portal',
  description: '门户后台',
  repos: ['git@github.com:example/portal.git'],
  skills: [],
  workMode: 'isolated',
};
// The configurations that a routing prompt lists, by name.
const listedConfigs = (prompt: string) =>
  [
    ...prompt
      .split('Agent configurations:\n')[1]
      .split('\n\nRequirement:')[0]
      .matchAll(/^- (.+?): machine /gm),
  ].map((x) => x[1]);
const startLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === 'Agent 会话').map((l) => [l.level, l.message]);
const routable_: Project[] = [
  { id: 'p1', name: 'webapp', description: '示例应用', repos: [], skills: [], workMode: 'isolated' },
  { id: 'p2', name: 'portal', description: '门户\n后台', repos: [], skills: [], workMode: 'isolated' },
];
// The question of a fixed project that only needs a branch, and of a direct chat that picks one of projects, without configurations to pick.
const branchOnly = { projects: null, branch: true, configs: null };
const among = (projects: Project[]) => ({ projects, branch: true, configs: null });
// Two configurations to pick from, the first of them the default, on the machines that machineNames names.
const machineNames = [
  { id: 'm', name: 'machine-a' },
  { id: 'n', name: 'machine-b' },
];
const pickable: AgentConfig[] = [
  {
    id: 'c1',
    name: '日常',
    machineId: 'm',
    kind: 'claude',
    model: 'sonnet',
    permissionMode: 'auto',
    description: '写代码和\n改需求',
  },
  { id: 'c2', name: 'machine-b · Codex', machineId: 'n', kind: 'codex' },
];
const configChoice = { candidates: pickable, machines: machineNames, defaultId: 'c1' };
test('when the cheap model fails, says nothing usable or the task has no text, a group topic still starts, on a random branch, and the log says why', async () => {
  for (const [model, content, why] of [
    [Error('模型服务 20 秒内没有返回'), '做点事', '模型服务 20 秒内没有返回'],
    [Error('没有配置模型服务（缺 BRIDGE_MODEL_NAME）'), '做点事', '没有配置模型服务（缺 BRIDGE_MODEL_NAME）'],
    [() => '好的', '做点事', '输出里没有可用的 BRANCH= 行：好的'],
    [() => 'BRANCH=feat/x', ' ![image](img_a)', '任务描述里没有文字'],
  ] as [Error | (() => string), string, string][]) {
    const f = topicFixture();
    withProjects(f, webapp);
    f.b.defaultProjectId = 'g';
    f.fake.model = model instanceof Error ? () => model : model;
    try {
      await f.send({ messageId: 'om_1', content, resources: [{ type: 'image', fileKey: 'img_a' }] });
      const [t] = f.store.data.topics;
      assert.equal(t.state, 'ready', why);
      assert.match(t.branch!, /^topic\/[a-z]+-[a-z]+-[0-9a-f]{4}$/);
      assert.equal((f.prepared[0][1] as Sent).branch, t.branch);
      assert.deepEqual(
        f.store.data.logs.find((l) => l.kind === 'Agent 会话' && l.message.includes('起名'))?.message,
        `个人助手：起名失败（${why}），改用随机分支名`,
      );
    } finally {
      f.close();
    }
  }
});
test('two topics of one project never share a branch: a name that another topic has, also one whose workspace was swept and whose branch is kept, gets a number, also when the topics start at once', async () => {
  const f = topicFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    // Both are named before either records its branch.
    await Promise.all([
      f.send({ messageId: 'om_1', content: 'fix login bug' }),
      f.send({ messageId: 'om_2', content: 'fix login bug' }),
    ]);
    const [a, b] = f.store.data.topics;
    assert.deepEqual([a.state, b.state, a.branch, b.branch], ['ready', 'ready', 'feat/add-login', 'feat/add-login-2']);
    assert.deepEqual(
      f.prepared.map((p) => (p[1] as Sent).branch),
      ['feat/add-login', 'feat/add-login-2'],
    );
    await f.send({ messageId: 'om_3', content: 'fix login bug' });
    assert.equal(f.store.data.topics[2].branch, 'feat/add-login-3');
    // A topic that is started again, or a reply, keeps its own branch, and a swept topic still holds its name.
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '继续' });
    assert.equal(a.branch, 'feat/add-login');
    a.swept = true;
    await f.send({ messageId: 'om_5', content: 'fix login bug' });
    assert.equal(f.store.data.topics[3].branch, 'feat/add-login-4');
  } finally {
    f.close();
  }
});
test('a direct chat has no project: one call of the cheap model picks one of all projects by name and names the branch, and the topic works in it', async () => {
  const f = topicFixture({ binding: direct });
  withProjects(f, webapp, notes, portal);
  f.fake.model = () => 'PROJECT=portal\nBRANCH=fix/login-page\n';
  try {
    await f.send({ messageId: 'om_1', content: '修复门户后台的登录页' });
    const [t] = f.store.data.topics;
    assert.equal(f.naming.length, 1);
    assert.match(
      f.naming[0].prompt,
      /Projects:\n- work\n- webapp: 示例应用\n- notes: 随手记\n- portal: 门户后台\n\nRequirement:\n修复门户后台的登录页$/,
    );
    assert.deepEqual([t.state, t.projectId, t.branch, t.cwd], ['ready', 'pr', 'fix/login-page', `/ws/pr/${t.id}`]);
    assert.deepEqual(f.prepared[0][1], {
      project: { id: 'pr', repos: portal.repos, workMode: 'isolated' },
      topicId: t.id,
      branch: 'fix/login-page',
    });
    // A picked project that needs no branch leaves none.
    f.fake.model = () => 'PROJECT=notes\nBRANCH=fix/whatever\n';
    await f.send({ messageId: 'om_2', content: '记一下' });
    const second = f.store.data.topics[1];
    assert.deepEqual(
      [second.projectId, second.branch, 'branch' in (f.prepared[1][1] as Sent)],
      ['n1', undefined, false],
    );
  } finally {
    f.close();
  }
});
test('a direct chat topic whose task fits no project, or whose model call fails, works in an empty directory of its own; with no project at all the model is not asked', async () => {
  for (const [model, projects, why] of [
    [() => 'PROJECT=NONE\nBRANCH=chore/misc', [webapp], undefined],
    [() => 'PROJECT=ghost\nBRANCH=chore/misc', [webapp], undefined],
    [Error('boom'), [webapp], 'boom'],
    [() => 'BRANCH=chore/misc', [], undefined],
  ] as [Error | (() => string), Project[], string | undefined][]) {
    const f = topicFixture({ binding: direct });
    f.store.data.projects = [];
    withProjects(f, ...projects);
    f.fake.model = model instanceof Error ? () => model : model;
    try {
      await f.send({ messageId: 'om_1', content: '随便聊聊' });
      const [t] = f.store.data.topics;
      assert.equal(f.naming.length, projects.length ? 1 : 0);
      assert.deepEqual(
        [t.state, t.projectId, t.branch, t.routed, t.cwd],
        ['ready', undefined, undefined, true, `/ws/none/${t.id}`],
      );
      assert.deepEqual(f.prepared[0][1], { project: { id: 'none', repos: [], workMode: 'isolated' }, topicId: t.id });
      assert.deepEqual(f.replies, []);
      if (why) assert.ok(f.store.data.logs.some((l) => l.message.includes(why)));
    } finally {
      f.close();
    }
  }
});
test('a new topic gets its agent configuration from the routing call: the model picks one of the configurations whose machine is enabled and whose client is online, by its exact name, the topic starts on that machine, and the start log line says that the model picked it', async () => {
  const f = configsFixture();
  f.fake.model = () => 'AGENT=machine-c · Codex\n';
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.equal(f.naming.length, 1);
    assert.deepEqual(listedConfigs(f.naming[0].prompt), [
      'machine-b · Claude',
      'machine-c · Codex',
      'machine-c · Claude',
    ]);
    assert.match(f.naming[0].prompt, /- machine-c · Codex: machine machine-c, Codex\. 写代码和改需求\n/);
    assert.match(
      f.naming[0].prompt,
      /- machine-b · Claude: machine machine-b, Claude, permission mode default \[default\]\n/,
    );
    assert.deepEqual([t.state, t.agentConfigId, t.machineId, t.routed], ['ready', 'c2', 'n', true]);
    assert.deepEqual(
      f.launched.map(([machine, params]) => [machine, (params as Sent).kind]),
      [['n', 'codex']],
    );
    assert.deepEqual(new Store(f.dir).data.topics[0].agentConfigId, 'c2');
    assert.deepEqual(startLogs(f), [
      ['info', `个人助手：已在 machine-c 启动 ${t.agentName}，模型按任务选了 Agent 配置「machine-c · Codex」`],
    ]);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('the routing prompt of a group topic names the project of the group, so that a configuration described for a project can be picked for its tasks; that of a direct chat lists the projects to choose from instead', async () => {
  const group = configsFixture({ project: { name: 'alerts', description: '告警值班的巡检' } });
  const direct = configsFixture({
    project: { name: 'alerts', description: '告警值班的巡检' },
    binding: { chatType: 'p2p', defaultProjectId: undefined },
  });
  try {
    await group.send({ messageId: 'om_1', content: '看看昨晚的告警' });
    await direct.send({ messageId: 'om_1', content: '看看昨晚的告警' });
    assert.match(
      group.naming[0].prompt,
      /\n\nThe requirement belongs to this project:\n- alerts: 告警值班的巡检\n\nAgent configurations:\n/,
    );
    assert.doesNotMatch(group.naming[0].prompt, /Projects:/);
    assert.match(direct.naming[0].prompt, /\n\nProjects:\n- alerts: 告警值班的巡检\n\nAgent configurations:\n/);
    assert.doesNotMatch(direct.naming[0].prompt, /belongs to this project/);
  } finally {
    group.close();
    direct.close();
  }
});
test('a task that says which agent to use gets it: the routing prompt carries the task and tells the model to follow such a wish among the configurations it lists', async () => {
  const f = configsFixture();
  f.fake.model = (prompt) =>
    prompt.includes('Requirement:\n用 Codex 修一下登录页') ? 'AGENT=machine-c · Codex' : 'AGENT=machine-b · Claude';
  try {
    await f.send({ messageId: 'om_1', content: '用 Codex 修一下登录页' });
    await f.send({ messageId: 'om_2', content: '修一下登录页' });
    assert.deepEqual(
      f.store.data.topics.map((t) => [t.agentConfigId, t.machineId]),
      [
        ['c2', 'n'],
        ['c', 'm'],
      ],
    );
    assert.match(f.naming[0].prompt, /If the requirement says which agent, model or machine to run it with/);
  } finally {
    f.close();
  }
});
test('when the model picks no configuration, the topic runs as the default one, or as the first that can run it when the default cannot; the log says why and which', async () => {
  for (const [answer, defaultId, config, how] of [
    [Error('boom'), 'c', 'c', '用默认的 Agent 配置「machine-b · Claude」'],
    [() => 'AGENT=machine-z · Codex', 'c5', 'c5', '用默认的 Agent 配置「machine-c · Claude」'],
    [Error('boom'), 'c4', 'c', '默认的 Agent 配置不可用，用了第一个可用的「machine-b · Claude」'],
    [Error('boom'), 'c3', 'c', '默认的 Agent 配置不可用，用了第一个可用的「machine-b · Claude」'],
    [Error('boom'), 'gone', 'c', '默认的 Agent 配置不可用，用了第一个可用的「machine-b · Claude」'],
  ] as [Error | (() => string), string, string, string][]) {
    const f = configsFixture();
    f.store.data.defaultAgentConfigId = defaultId;
    f.fake.model = answer instanceof Error ? () => answer : answer;
    try {
      await f.send({ messageId: 'om_1', content: '修一下登录页' });
      const [t] = f.store.data.topics;
      assert.deepEqual([t.state, t.agentConfigId], ['ready', config], defaultId);
      const logs = startLogs(f);
      assert.match(logs[0][1], /^个人助手：模型没有选出 Agent 配置（.+）/, defaultId);
      assert.ok(logs[0][1].includes(answer instanceof Error ? 'boom' : 'machine-z · Codex'), defaultId);
      assert.equal(
        logs.at(-1)![1],
        `个人助手：已在 ${t.machineId === 'm' ? 'machine-b' : 'machine-c'} 启动 ${t.agentName}，${how}`,
      );
    } finally {
      f.close();
    }
  }
});
test('when no configuration can run a topic, since the machines of all of them are disconnected or their clients offline, the topic does not start and says so, without asking the model; the next message tries again', async () => {
  const f = configsFixture();
  for (const id of ['m', 'n']) f.offline(id);
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.state, t.error, t.routed, f.naming.length, f.rt.calls, f.prepared],
      ['failed', '能用的 Agent 配置所在的机器都不在线', undefined, 0, [], []],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。')],
    );
    // Back online, its two configurations are asked about; the model names neither, and the default is still offline: the first one runs it.
    delete f.rt.hosts.n;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再试一次' });
    assert.deepEqual([t.state, t.agentConfigId, f.naming.length], ['ready', 'c2', 1]);
  } finally {
    f.close();
  }
});
test('a topic that a member opens only runs as a configuration open to members, which the model picks among those alone; with none open to members it does not start and says so; an owner in the same chat has them all', async () => {
  const f = configsFixture({ binding: { access: 'members' } });
  f.fake.model = (prompt) => 'AGENT=' + listedConfigs(prompt).at(-1);
  const member = { senderId: 'ou_member', senderName: '赵六' };
  try {
    await f.send({ messageId: 'om_1', content: '查一下报错', ...member });
    const [refused] = f.store.data.topics;
    assert.deepEqual(
      [refused.state, refused.error, f.naming.length],
      ['failed', '所有者还没有开放给成员使用的 Agent 配置', 0],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('所有者还没有开放给成员使用的 Agent 配置，话题没有启动。')],
    );
    // One open to members is the only one there is: nothing to ask.
    f.store.data.agentConfigs.find((c) => c.id === 'c2')!.openToMembers = true;
    f.store.data.agentConfigs.find((c) => c.id === 'c4')!.openToMembers = true;
    await f.send({ messageId: 'om_2', content: '查一下报错', ...member });
    assert.deepEqual([f.store.data.topics[1].agentConfigId, f.naming.length], ['c2', 0]);
    f.store.data.agentConfigs.find((c) => c.id === 'c5')!.openToMembers = true;
    await f.send({ messageId: 'om_3', content: '查一下报错', ...member });
    assert.deepEqual(listedConfigs(f.naming[0].prompt), ['machine-c · Codex', 'machine-c · Claude']);
    assert.equal(f.store.data.topics[2].agentConfigId, 'c5');
    await f.send({ messageId: 'om_4', content: '查一下报错' });
    assert.deepEqual(listedConfigs(f.naming[1].prompt), [
      'machine-b · Claude',
      'machine-c · Codex',
      'machine-c · Claude',
    ]);
  } finally {
    f.close();
  }
});
test('the model is not asked when the only configuration that can run a topic is left and the project needs no branch: the start log line says it was the only one', async () => {
  const f = configsFixture();
  f.offline('n');
  try {
    await f.send({ messageId: 'om_1', content: '修一下登录页' });
    const [t] = f.store.data.topics;
    assert.deepEqual([t.state, t.agentConfigId, f.naming.length], ['ready', 'c', 0]);
    assert.deepEqual(startLogs(f), [
      ['info', `个人助手：已在 machine-b 启动 ${t.agentName}，只有 Agent 配置「machine-b · Claude」可用`],
    ]);
  } finally {
    f.close();
  }
});
test('with agent configurations to choose from, the model reads the name, machine, kind, model, permission mode and description of each, follows a wish that the task states, and names one in an AGENT= line in the same call that picks the project and names the branch', async () => {
  const prompts: string[] = [];
  const ask =
    (answer: string | Error): AskModel =>
    async (prompt) => {
      prompts.push(prompt);
      if (answer instanceof Error) throw answer;
      return answer;
    };
  assert.deepEqual(
    await nameTask(ask('PROJECT=portal\nBRANCH=fix/login-page\nAGENT=machine-b · Codex\n'), '用 Codex 修复登录页', {
      projects: routable_,
      branch: true,
      configs: configChoice,
    }),
    { project: routable_[1], branch: 'fix/login-page', config: pickable[1] },
  );
  const [all] = prompts;
  assert.match(
    all,
    /^Output EXACTLY three lines in this format, nothing else:\nPROJECT=<exact project name[^\n]*\nBRANCH=type\/short-kebab-name\nAGENT=<exact agent configuration name from the list>\n/m,
  );
  assert.match(all, /- NO explanation, NO markdown, ONLY the PROJECT=, BRANCH= and AGENT= lines\n/);
  assert.match(all, /Pick AGENT only from the agent configurations listed below/);
  assert.match(all, /If the requirement says which agent, model or machine to run it with/);
  assert.match(all, /the one marked \[default\] when none fits better than the others/);
  assert.match(
    all,
    /Projects:\n- webapp: 示例应用\n- portal: 门户 后台\n\nAgent configurations:\n- 日常: machine machine-a, Claude, model sonnet, permission mode auto\. 写代码和 改需求 \[default\]\n- machine-b · Codex: machine machine-b, Codex\n\nRequirement:\n用 Codex 修复登录页$/,
  );
  // With the project fixed, the configuration is asked alone, or with the branch when the project's topics have worktrees.
  prompts.length = 0;
  assert.deepEqual(await nameTask(ask('AGENT= 日常 '), 'x', { projects: null, branch: false, configs: configChoice }), {
    config: pickable[0],
  });
  assert.match(prompts[0], /^Output EXACTLY one line in this format, nothing else:\nAGENT=<[^\n]*>\n\nNO explanation/m);
  assert.doesNotMatch(prompts[0], /PROJECT=|BRANCH=|Projects:/);
  assert.deepEqual(
    await nameTask(ask('BRANCH=feat/x\nAGENT=machine-b · Codex'), 'x', {
      projects: null,
      branch: true,
      configs: configChoice,
    }),
    { branch: 'feat/x', config: pickable[1] },
  );
  assert.match(prompts[1], /^BRANCH=type\/short-kebab-name\nAGENT=/m);
  // Without the default among them, no configuration is marked.
  await nameTask(ask('AGENT=日常'), 'x', {
    projects: null,
    branch: false,
    configs: { ...configChoice, defaultId: 'gone' },
  });
  assert.doesNotMatch(prompts[2], /\[default\]/);
  // A name that is not listed, a line that is missing and a failed call pick none and say why.
  for (const [answer, why] of [
    ['AGENT=machine-c · Codex', { configReason: '输出里没有可用的 AGENT= 行：AGENT=machine-c · Codex' }],
    ['AGENT=日常 [default]', { configReason: '输出里没有可用的 AGENT= 行：AGENT=日常 [default]' }],
    ['日常', { configReason: '输出里没有可用的 AGENT= 行：日常' }],
    [Error('模型服务 20 秒内没有返回'), { reason: '模型服务 20 秒内没有返回' }],
  ] as [string | Error, object][])
    assert.deepEqual(
      await nameTask(ask(answer), 'x', { projects: null, branch: false, configs: configChoice }),
      why,
      String(answer),
    );
});
test('when the project is fixed and a configuration is asked, the routing prompt names the project of the task, whose description the descriptions of the configurations may refer to; the branch alone is still asked with the prompt of the worktree-task plugin', async () => {
  const prompts: string[] = [];
  const ask: AskModel = async (prompt) => {
    prompts.push(prompt);
    return 'BRANCH=feat/x\nAGENT=日常';
  };
  const alerts: Project = { ...routable_[0], name: '告警值班', description: '告警值班的\n巡检' };
  await nameTask(ask, '看看昨晚的告警', { projects: null, fixedProject: alerts, branch: false, configs: configChoice });
  await nameTask(ask, '看看昨晚的告警', { projects: null, fixedProject: alerts, branch: true, configs: configChoice });
  await nameTask(ask, 'x', {
    projects: null,
    fixedProject: { ...alerts, name: 'notes', description: '' },
    branch: false,
    configs: configChoice,
  });
  await nameTask(ask, '看看昨晚的告警', { projects: null, fixedProject: alerts, branch: true, configs: null });
  for (const prompt of prompts.slice(0, 2))
    assert.match(
      prompt,
      /\n\nThe requirement belongs to this project:\n- 告警值班: 告警值班的 巡检\n\nAgent configurations:\n/,
    );
  assert.match(prompts[2], /\n\nThe requirement belongs to this project:\n- notes\n\nAgent configurations:\n/);
  assert.equal(prompts[3], namingPrompt('看看昨晚的告警'));
});
test('a configuration that may only run some commands says so in its line of the routing prompt, so that the model does not pick it for other work', async () => {
  const prompts: string[] = [];
  const ask: AskModel = async (prompt) => {
    prompts.push(prompt);
    return 'AGENT=日常';
  };
  const restricted = (allowedCommands: string[]): AgentConfig => ({
    id: 'c3',
    name: '管家',
    machineId: 'm',
    kind: 'claude',
    permissionMode: 'auto',
    allowedCommands,
  });
  for (const commands of [['butler'], ['butler', 'git', 'ol']])
    await nameTask(ask, 'x', {
      projects: null,
      branch: false,
      configs: { ...configChoice, candidates: [...pickable, restricted(commands)] },
    });
  assert.match(prompts[0], /\n- 管家: machine machine-a, Claude, permission mode auto, only runs the command butler\n/);
  assert.match(
    prompts[1],
    /\n- 管家: machine machine-a, Claude, permission mode auto, only runs the commands butler, git and ol\n/,
  );
  // A configuration without commands to run is not restricted, and its line says nothing of commands.
  assert.doesNotMatch(prompts[0], /- 日常:[^\n]*command/);
});
test('the model names the branch of a task alone when the project is fixed, with the prompt of the worktree-task plugin; a task without text, a failed call or an unusable answer leave no branch and say why', async () => {
  const asked: { prompt: string }[] = [];
  const ask =
    (answer: string | Error): AskModel =>
    async (prompt) => {
      asked.push({ prompt });
      if (answer instanceof Error) throw answer;
      return answer;
    };
  assert.deepEqual(await nameTask(ask('BRANCH=feat/add-login\n'), '加验证码 ![image](img_a)', branchOnly), {
    branch: 'feat/add-login',
  });
  assert.deepEqual(asked, [{ prompt: namingPrompt('加验证码') }]);
  asked.length = 0;
  assert.deepEqual(await nameTask(ask(''), ' ![image](img_a) ', branchOnly), { reason: '任务描述里没有文字' });
  assert.deepEqual(asked, []);
  assert.deepEqual(await nameTask(ask('BRANCH=Feature/X'), 'x', branchOnly), {
    reason: '输出里没有可用的 BRANCH= 行：BRANCH=Feature/X',
  });
  assert.deepEqual(await nameTask(ask(Error('模型服务 20 秒内没有返回')), 'x', branchOnly), {
    reason: '模型服务 20 秒内没有返回',
  });
  assert.deepEqual(await nameTask(ask(Error('没有配置模型服务（缺 BRIDGE_MODEL_NAME）')), 'x', branchOnly), {
    reason: '没有配置模型服务（缺 BRIDGE_MODEL_NAME）',
  });
});
test('with the projects to choose from, one call picks the project by its exact name and names the branch; none, an unknown name or a failed call pick no project, and the branch is kept when its line is usable', async () => {
  const prompts: string[] = [];
  const ask =
    (answer: string | Error): AskModel =>
    async (prompt) => {
      prompts.push(prompt);
      if (answer instanceof Error) throw answer;
      return answer;
    };
  assert.deepEqual(await nameTask(ask('PROJECT=portal\nBRANCH=fix/login-page\n'), '修复登录页', among(routable_)), {
    project: routable_[1],
    branch: 'fix/login-page',
  });
  assert.match(prompts[0], /PROJECT=<exact project name[^\n]*\nBRANCH=type\/short-kebab-name/);
  assert.match(prompts[0], /Projects:\n- webapp: 示例应用\n- portal: 门户 后台\n\nRequirement:\n修复登录页$/);
  assert.deepEqual(await nameTask(ask('PROJECT=NONE\nBRANCH=chore/tidy'), 'x', among(routable_)), {
    branch: 'chore/tidy',
  });
  assert.deepEqual(await nameTask(ask('PROJECT=Webapp\nBRANCH=chore/tidy'), 'x', among(routable_)), {
    branch: 'chore/tidy',
  });
  assert.deepEqual(await nameTask(ask('PROJECT= webapp \nBRANCH=nonsense'), 'x', among(routable_)), {
    project: routable_[0],
    reason: '输出里没有可用的 BRANCH= 行：PROJECT= webapp \nBRANCH=nonsense',
  });
  assert.deepEqual(await nameTask(ask(Error('模型服务返回 HTTP 500：boom')), 'x', among(routable_)), {
    reason: '模型服务返回 HTTP 500：boom',
  });
  prompts.length = 0;
  assert.deepEqual(await nameTask(ask('PROJECT=webapp'), '![image](img_a)', among(routable_)), {
    reason: '任务描述里没有文字',
  });
  assert.deepEqual(prompts, []);
});
