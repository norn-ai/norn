import test from 'node:test';
import { handoffPrompt } from './resident.ts';
import path from 'node:path';
import { Store } from '../store/core.ts';
import { normalizeBinding, changeBinding } from '../feishu/platform.ts';
import { Messages } from '../messages/messages.ts';
import { Outbox } from '../messages/outbox.ts';
import { removeAgentConfig } from './agent-configs.ts';
import { removeProject } from './projects.ts';
import { ApiSetup } from '../server/api-setup.ts';
import { ApiDigests } from './api-digests.ts';
import { agentKinds } from '../store/state.ts';
import type { Binding, Topic, Schedule, AgentConfig } from '../store/state.ts';
import type { Call } from '../store/core.ts';
import {
  agentFixture,
  assert,
  channel,
  cotPath,
  daily,
  direct,
  later,
  list,
  localTime,
  loose,
  noJudgments,
  openedExited,
  openedHeading,
  promptsOf,
  promptsTo,
  replyOf,
  residentFixture,
  residentOpener,
  residentSetting,
  routeProject,
  scheduleLogs,
  type Thrown,
  turnEndedList,
  until,
} from '../testing/fixtures.ts';
const bindingData = (bindings: Binding[] = [], agentConfigs: AgentConfig[] = []) => ({
  bindings,
  projects: [routeProject],
  agentConfigs,
});
const stopped = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '话题停止').map((l) => [l.level, l.message]);
const weekdays930 = { cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交', mode: 'run' };
// The first prompt of a session that an owner message began, when nothing waits and the resident opened no topic.
const firstOfDay = (message: string) =>
  `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] ${message}`;
const handoffRequest = handoffPrompt;
// What Bridge says of a schedule into a session of the resident agent.
const residentIntoText = '常驻 Agent 每天换新会话，不能把定时任务投进它的会话；请用独立运行（run）模式';
const residentInto = new RegExp(residentIntoText);
const openedBlocked = (title: string, id: string) =>
  `${openedHeading(title, id)}：Agent 正在终端里等待操作，要所有者到终端里处理。`;
test('a direct chat with the resident agent on gives its top-level messages to one resident session, which runs in the project and with the configuration of the binding without asking the model; its first prompt opens the day', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '帮我看看今天的日程' });
    await f.send({ messageId: 'om_2', content: '再问一件事' });
    assert.equal(f.store.data.topics.length, 1);
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.resident?.posted, t.projectId, t.agentConfigId, t.machineId, t.routed, t.state, t.messageIds, t.title],
      [['om_cot_1'], 'p', 'c', 'm', true, 'ready', ['om_1', 'om_2'], '常驻 Agent · 2026-12-07'],
    );
    assert.deepEqual(f.naming, []);
    assert.deepEqual(promptsOf(f), [
      '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] 帮我看看今天的日程',
      '再问一件事',
    ]);
    assert.equal(f.tasks.get(t.taskId!).goal, '常驻 Agent · 2026-12-07');
  } finally {
    f.close();
  }
});
test('the replies and the COT of the resident agent go to the main flow of the direct chat, quoting the owner message of the turn; a reply to its message reaches it, and a reply in the thread of a work topic stays there', async () => {
  const f = residentFixture({});
  try {
    // A work topic of before the resident was on.
    await f.send({ messageId: 'om_work', content: '修一下登录页' });
    f.b.resident = residentSetting;
    await f.send({ messageId: 'om_1', content: '你好' });
    const [work, resident] = f.store.data.topics;
    assert.deepEqual(
      f.api.filter((o) => o.method === 'POST' && o.url === cotPath).map((o) => o.data),
      [
        { receive_id: 'oc_1', origin_message_id: 'om_work', reply_in_thread: true },
        { receive_id: 'oc_1', origin_message_id: 'om_1', reply_in_thread: false },
      ],
    );
    f.rt.replies['a2'] = [{ seq: 1, text: '你好，有什么事？' }];
    await f.topics.sync(f.m, turnEndedList(f, 2, 1));
    assert.deepEqual(f.quotes, [['a', 'oc_1', 'om_1', replyOf('你好，有什么事？')]]);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(resident.resident?.posted, ['om_cot_2', 'om_bot_1']);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', replyToMessageId: 'om_bot_1', content: '帮我订个会议室' });
    await f.send({ messageId: 'om_3', rootId: 'om_work', content: '登录页还有个问题' });
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [
        ['prompt', { agent: 'a2', text: '帮我订个会议室' }],
        ['prompt', { agent: 'a1', text: '登录页还有个问题' }],
      ],
    );
    assert.deepEqual(
      [work.messageIds, resident.messageIds],
      [
        ['om_work', 'om_3'],
        ['om_1', 'om_2'],
      ],
    );
    assert.equal(f.store.data.topics.length, 2);
  } finally {
    f.close();
  }
});
test('a top-level /stop stops the turn of the resident agent; a top-level /adopt still offers the agents to adopt', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '查一下' });
    f.rt.agents[0].status = 'working';
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', content: '/stop' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['interrupt', { agent: 'a1' }],
    ]);
    assert.deepEqual(stopped(f), [['info', `${f.store.data.topics[0].agentName}：已发送停止`]]);
    await f.send({ messageId: 'om_3', content: '/adopt' });
    assert.deepEqual(
      f.store.data.topics.map((t) => [t.state, Boolean(t.resident)]),
      [
        ['ready', true],
        ['choosing', false],
      ],
    );
  } finally {
    f.close();
  }
});
test('at 04:00 the resident session is asked for a handoff once its agent is free; the reply is kept, not posted, the session ends quietly, and the next session of the day gets the handoff in its first prompt', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    f.clock.now = localTime(8, 3, 59);
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, turnEndedList(f, 2));
    assert.deepEqual(f.rt.calls, []);
    f.clock.now = localTime(8, 4);
    await f.topics.sync(f.m, turnEndedList(f, 2));
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['prompt', { agent: 'a1', text: handoffRequest }],
    ]);
    f.rt.replies['a1'] = [{ seq: 1, text: '王五在等周报的数据。' }];
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, turnEndedList(f, 3, 1));
    assert.deepEqual(f.rt.calls, [
      ['replies', { agent: 'a1', after: 0 }],
      ['close', { agent: 'a1' }],
    ]);
    assert.deepEqual([f.quotes, f.posted, f.replies], [[], [], []]);
    assert.deepEqual([old.state, old.resident?.handoff], ['closed', '王五在等周报的数据。']);
    f.clock.now = localTime(8, 9);
    await f.send({ messageId: 'om_2', content: '今天有什么安排' });
    const next = f.store.data.topics[1];
    assert.deepEqual([next.resident?.handoff, next.state, next.title], [undefined, 'ready', '常驻 Agent · 2026-12-08']);
    assert.equal(
      promptsOf(f).at(-1),
      '[Bridge] 这是今天新的会话。\n\n昨天的交接：\n王五在等周报的数据。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] 今天有什么安排',
    );
  } finally {
    f.close();
  }
});
test('a resident session whose agent is not free by 06:00 ends without a handoff; until it is asked, it still takes the messages of the owner', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '整理一下这周的事' });
    f.rt.agents[0].status = 'working';
    f.clock.now = localTime(8, 4, 30);
    await f.topics.sync(f.m, f.rt.agents);
    await f.send({ messageId: 'om_2', content: '顺便看看邮件' });
    f.clock.now = localTime(8, 5, 59);
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(f.store.data.topics.length, 1);
    assert.ok(!promptsOf(f).includes(handoffRequest));
    f.clock.now = localTime(8, 6);
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(f.rt.calls, [['close', { agent: 'a1' }]]);
    const [old] = f.store.data.topics;
    assert.deepEqual([old.state, old.resident?.handoff, old.messageIds], ['closed', undefined, ['om_1', 'om_2']]);
    await f.send({ messageId: 'om_3', content: '早' });
    assert.equal(
      promptsOf(f).at(-1),
      '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] 早',
    );
  } finally {
    f.close();
  }
});
test('the first prompt of a new session of the resident agent opens with what waits on the owner and what the owner waits on, in place of a list of the open topics of its chat', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    // A work topic of the chat, whose agent runs on another machine and waits on a card that nobody answered.
    f.store.data.topics.push({
      ...old,
      id: 't-login',
      rootId: 'om_root_login',
      title: '修登录',
      resident: undefined,
      idleSince: undefined,
      machineId: 'elsewhere',
      taskId: f.tasks.create('修登录').id,
      cards: [{ requestId: 1, messageId: 'om_card', title: '权限确认 · Bash' }],
    });
    // The agent of the session exits, and the next message of the owner begins a new session.
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    await f.send({ messageId: 'om_2', content: '早' });
    assert.equal(
      promptsOf(f).at(-1),
      [
        '[Bridge] 这是今天新的会话。',
        '',
        '在等所有者处理的事：',
        '- 话题「修登录」（在「个人助手」，话题 ID t-login）有一张「权限确认 · Bash」卡片在等所有者点。',
        '',
        '所有者在等的事：',
        '- 话题「修登录」（在「个人助手」，话题 ID t-login）：等待操作，最近活动 10:00。',
        '',
        '[所有者] 早',
      ].join('\n'),
    );
  } finally {
    f.close();
  }
});
test('a resident agent that exits ends its session quietly; what waits for it goes to the next session, whose first prompt says what the owner waits on, and has no handoff', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    const opened = (id: string, title: string, state: Topic['state']): Topic => ({
      ...old,
      id,
      rootId: 'om_root_' + id,
      title,
      state,
      resident: undefined,
      openedBy: old.id,
      taskId: f.tasks.create(title).id,
    });
    const running = opened('t-running', '修复登录页', 'ready'),
      gone = opened('t-gone', '整理周报', 'closed'),
      done = opened('t-done', '已经做完的事', 'closed');
    // The task of one ended before the topics are in the state, so that the resident is not told of that end here.
    f.tasks.end(done.taskId!, 'achieved', '做完了');
    await f.tasks.settled();
    f.store.data.topics.push(running, gone, done);
    // The opened topics run on another machine. Something waits for the resident while its agent is busy, and then the agent exits.
    running.machineId = 'elsewhere';
    f.rt.agents[0].status = 'working';
    f.topics.handovers.handOver(
      old,
      { id: 'h1', text: '[Bridge] 你开的话题有结果了', notice: '' },
      { kind: '话题进展', notGiven: (why) => why },
    );
    await f.topics.residentSessions.drainInbox(f.b);
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    // The session ends quietly, and what waited begins the next session, whose first prompt carries it.
    const next = f.store.data.topics.at(-1)!;
    assert.deepEqual([old.state, next.state, Boolean(next.resident)], ['closed', 'ready', true]);
    assert.deepEqual([f.replies, f.quotes, f.posted], [[], [], []]);
    assert.equal(
      promptsOf(f).at(-1),
      '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：\n- 话题「修复登录页」（在「个人助手」，话题 ID t-running）：空闲，最近活动 10:00。\n- 话题「整理周报」（在「个人助手」，话题 ID t-gone）：Agent 已退出，最近活动 10:00。\n\n[Bridge] 你开的话题有结果了',
    );
    // The message of the owner goes to that session.
    await f.send({ messageId: 'om_2', content: '在吗' });
    assert.equal(promptsOf(f).at(-1), '在吗');
    f.rt.replies['a2'] = [{ seq: 1, text: '在的，登录页的话题有结果了。' }];
    await f.topics.sync(f.m, turnEndedList(f, 2, 1));
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('在的，登录页的话题有结果了。')]);
    // What comes later is handed over once the agent is free, as a turn that no owner message started: nothing in the chat says so, and the
    // reply is a plain message.
    f.topics.handovers.tellProgress(running, { kind: 'blocked' }, 5);
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, turnEndedList(f, 3, 1));
    assert.deepEqual(promptsOf(f), [
      '[Bridge] 你开的话题「修复登录页」（话题 ID t-running）：Agent 正在终端里等待操作，要所有者到终端里处理。',
    ]);
    f.rt.replies['a2'].push({ seq: 2, text: '登录页的话题在等你到终端里处理。' });
    await f.topics.sync(f.m, turnEndedList(f, 4, 2));
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.posted, [['a', 'oc_1', replyOf('登录页的话题在等你到终端里处理。')]]);
  } finally {
    f.close();
  }
});
// Each session of the resident agent is a topic of its own that records no agent session when it begins (see newResident), so a session
// never resumes the agent session of the one before it, whatever the kind of the agent: also not for a kind whose sessions a topic resumes.
for (const kind of agentKinds)
  test(`every session of a resident agent of ${kind} starts a new agent session: neither the session after an agent that exited during the day nor the first one of the next day resumes the agent session of the session before`, async () => {
    const f = residentFixture();
    try {
      Object.assign(f.config, { kind, permissionMode: kind === 'claude' ? 'default' : undefined });
      // The client would resume these sessions if it were asked to.
      f.fake.sessions = ['s-1', 's-2'];
      await f.send({ messageId: 'om_1', content: '早' });
      await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 2, session: 's-1' }));
      const [first] = f.store.data.topics;
      assert.deepEqual(first.session, { agent: kind, id: 's-1', dir: '~/work' });
      // The agent exits during the day, and the next message begins another session.
      f.rt.agents = [];
      await f.topics.sync(f.m, []);
      await f.send({ messageId: 'om_2', content: '在吗' });
      const second = f.store.data.topics.at(-1)!;
      await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 2, session: 's-2' }));
      assert.deepEqual(
        [first.state, second.state, second.session],
        ['closed', 'ready', { agent: kind, id: 's-2', dir: '~/work' }],
      );
      // At 04:00 that session writes its handoff and ends, and the first message of the day begins another.
      f.clock.now = localTime(8, 4);
      await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 2, session: 's-2' }));
      f.rt.replies[second.agent] = [{ seq: 1, text: '没有要交接的事。' }];
      await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 3, replySeq: 1, session: 's-2' }));
      assert.deepEqual([second.state, second.resident?.handoff], ['closed', '没有要交接的事。']);
      f.clock.now = localTime(8, 9);
      await f.send({ messageId: 'om_3', content: '今天有什么安排' });
      const sessions = f.store.data.topics.filter((t) => t.resident);
      assert.deepEqual(
        sessions.map((t) => t.state),
        ['closed', 'closed', 'ready'],
      );
      assert.deepEqual(
        f.launched.map((l) => (l[1] as { kind: string; resume?: string }).kind),
        [kind, kind, kind],
      );
      assert.deepEqual(
        f.launched.map((l) => (l[1] as { resume?: string }).resume),
        [undefined, undefined, undefined],
      );
    } finally {
      f.close();
    }
  });
test('the live topics that a trusted caller reads leave out the resident sessions', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '你好' });
    f.b.resident = undefined;
    await f.send({ messageId: 'om_2', content: '修一下登录页' });
    const digests = new ApiDigests(f.store, {
      channel,
      judgments: noJudgments,
      handovers: f.topics.handovers,
      tasks: f.tasks,
    });
    assert.deepEqual(
      digests.context().topics.map((t) => t.title),
      ['修一下登录页'],
    );
  } finally {
    f.close();
  }
});
test('a direct chat may have a resident agent, with a project and a configuration that exist, both or neither; null turns it off; a group refuses it, and a project or a configuration that it uses cannot be removed', () => {
  const dm = { appId: 'a', chatId: 'oc_dm', chatType: 'p2p' as const },
    group = { appId: 'a', chatId: 'oc_group', chatType: 'group' as const },
    configs: AgentConfig[] = [{ id: 'c', name: 'machine-b · Claude', machineId: 'm', kind: 'claude' }];
  const data = () => bindingData([], configs);
  assert.equal('resident' in normalizeBinding({ name: '私聊' }, dm, data()), false);
  const b = normalizeBinding({ name: '私聊', resident: residentSetting }, dm, data());
  assert.deepEqual(b.resident, residentSetting);
  for (const [resident, error] of [
    [{ projectId: 'p' }, /^Error: 常驻 Agent 要同时选项目和 Agent 配置$/],
    [{ agentConfigId: 'c' }, /^Error: 常驻 Agent 要同时选项目和 Agent 配置$/],
    [{ projectId: 'gone', agentConfigId: 'c' }, /^Error: 项目不存在$/],
    [{ projectId: 'p', agentConfigId: 'gone' }, /^Error: Agent 配置不存在$/],
    ['p', /^Error: 字段无效：resident$/],
  ] as [unknown, RegExp][]) {
    assert.throws(() => normalizeBinding({ name: '私聊', resident }, dm, data()), error, JSON.stringify(resident));
    assert.throws(() => changeBinding(b, { resident }, data()), error, JSON.stringify(resident));
    assert.deepEqual(b.resident, residentSetting);
  }
  assert.throws(
    () => normalizeBinding({ name: '产品群', defaultProjectId: 'p', resident: residentSetting }, group, data()),
    /^Error: 群聊不能设置常驻 Agent$/,
  );
  const g = normalizeBinding({ name: '产品群', defaultProjectId: 'p' }, group, data());
  assert.throws(() => changeBinding(g, { resident: residentSetting }, data()), /^Error: 群聊不能设置常驻 Agent$/);
  assert.equal('resident' in g, false);
  // A change that leaves the field out keeps it, and null or an empty object turns it off.
  changeBinding(b, { requireMention: true }, data());
  assert.deepEqual(b.resident, residentSetting);
  changeBinding(b, { resident: null }, data());
  assert.equal('resident' in b, false);
  changeBinding(b, { resident: residentSetting }, data());
  changeBinding(b, { resident: {} }, data());
  assert.equal('resident' in b, false);
  // The project and the configuration of a resident agent stay while it uses them.
  changeBinding(b, { resident: residentSetting }, data());
  const store = { data: { ...data(), apps: [], bindings: [b], topics: [] }, save() {} } as unknown as Store;
  assert.throws(() => removeProject(store, 'p'), /^Error: 请先修改使用该项目的会话绑定$/);
  assert.throws(() => removeAgentConfig(store, 'c'), /^Error: 私聊的常驻 Agent 用这个配置，不能删除$/);
});
test('a message that comes while the resident session of yesterday writes its handoff begins the next session, which gets the handoff once it is written', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.clock.now = localTime(8, 4);
    await f.topics.sync(f.m, turnEndedList(f, 2));
    await f.send({ messageId: 'om_2', content: '这么早还有事' });
    const [old, next] = f.store.data.topics;
    assert.deepEqual([old.state, next.state, next.agent], ['ready', 'ready', 'a2']);
    assert.equal(
      promptsOf(f).at(-1),
      '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n[所有者] 这么早还有事',
    );
    f.rt.replies['a1'] = [{ seq: 1, text: '王五在等周报的数据。' }];
    await f.topics.sync(f.m, [
      { ...f.rt.agents[0], status: 'idle', stateSeq: 3, replySeq: 1 },
      { ...f.rt.agents[1], status: 'working' },
    ]);
    assert.equal(old.state, 'closed');
    assert.deepEqual(
      promptsTo(f, 'a2'),
      [firstOfDay('这么早还有事')],
      'the handoff waits while the new session is busy',
    );
    await f.topics.sync(f.m, turnEndedList(f, 2));
    assert.equal(promptsTo(f, 'a2').at(-1), '[Bridge] 昨天的交接：\n王五在等周报的数据。');
  } finally {
    f.close();
  }
});
test('a message that comes while the request for the handoff is on its way to the agent goes to a new session: the handoff is only the reply to that request, and the owner gets the answer to the message', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    // The runtime has the request for the handoff, and its answer is still on its way back.
    let reached!: () => void, answer!: () => void;
    const inFlight = new Promise<void>((r) => (reached = r)),
      answered = new Promise<void>((r) => (answer = r));
    f.rt.on.prompt = async (params, run) => {
      reached();
      await answered;
      return run(params);
    };
    f.clock.now = localTime(8, 4);
    const rotating = f.topics.sync(f.m, turnEndedList(f, 2));
    await inFlight;
    const sent = f.send({ messageId: 'om_2', content: '这么早还有事' });
    answer();
    await rotating;
    await sent;
    const next = f.store.data.topics[1];
    assert.deepEqual([old.messageIds, next?.messageIds], [['om_1'], ['om_2']]);
    assert.deepEqual(promptsTo(f, 'a1'), [firstOfDay('早'), handoffRequest]);
    assert.deepEqual(promptsTo(f, 'a2'), [firstOfDay('这么早还有事')]);
    f.rt.replies['a1'] = [{ seq: 1, text: '王五在等周报的数据。' }];
    f.rt.replies['a2'] = [{ seq: 1, text: '没什么，早点休息。' }];
    await f.topics.sync(f.m, turnEndedList(f, 3, 1));
    assert.deepEqual([old.state, old.resident?.handoff], ['closed', '王五在等周报的数据。']);
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('没什么，早点休息。')]);
  } finally {
    f.close();
  }
});
test('a message that a resident session took before its handoff was asked, and that waited in its queue until after, goes to a new session instead of into the turn of the handoff', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    // Feishu refuses the reaction, so that nothing marks the session busy while the message waits in its queue.
    f.topics.react = async () => {
      throw Error('飞书接口错误');
    };
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const held = f.topics.queue(old, () => gate);
    f.clock.now = localTime(8, 4);
    const rotating = f.topics.sync(f.m, turnEndedList(f, 2));
    const sent = f.send({ messageId: 'om_2', content: '这么早还有事' });
    open();
    await held;
    await rotating;
    await sent;
    const next = f.store.data.topics[1];
    assert.deepEqual(promptsTo(f, 'a1'), [firstOfDay('早'), handoffRequest]);
    assert.deepEqual(promptsTo(f, 'a2'), [firstOfDay('这么早还有事')]);
    assert.deepEqual(
      f.tasks.get(old.taskId!).inputs.map((i) => i.ref),
      ['feishu:om_1'],
    );
    assert.deepEqual(next.messageIds, ['om_2']);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', content: '这么早还有事' });
    assert.deepEqual(f.rt.calls, [], 'a message that Feishu delivers again is not given twice');
  } finally {
    f.close();
  }
});
test('the handoff is asked only once the replies of the turns before it went out, so that none of them is taken for the handoff', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '今天有什么安排' });
    Object.assign(f.rt.agents[0], { status: 'idle', stateSeq: 3, replySeq: 1 });
    f.rt.replies['a1'] = [{ seq: 1, text: '十点有个评审会。' }];
    f.rt.on.replies = () => {
      throw Error('读取超时');
    };
    f.clock.now = localTime(8, 4);
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(promptsTo(f, 'a1'), [firstOfDay('今天有什么安排')]);
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_1', replyOf('十点有个评审会。')]);
    assert.deepEqual(promptsTo(f, 'a1'), [firstOfDay('今天有什么安排'), handoffRequest]);
    assert.equal(f.store.data.topics[0].resident?.handoff, undefined);
  } finally {
    f.close();
  }
});
test('a message to a resident session whose agent exited before a list showed it begins a new session with it, which answers it', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    f.rt.agents.length = 0;
    await f.send({ messageId: 'om_2', content: '在吗' });
    const next = f.store.data.topics[1];
    assert.deepEqual([old.state, next?.state, Boolean(next?.resident)], ['closed', 'ready', true]);
    assert.deepEqual(promptsTo(f, 'a2'), [firstOfDay('在吗')]);
    assert.deepEqual([old.reactions, next.messageIds], [[], ['om_2']]);
    assert.deepEqual(
      f.tasks.get(old.taskId!).inputs.map((i) => i.ref),
      ['feishu:om_1'],
    );
    f.rt.replies['a2'] = [{ seq: 1, text: '在。' }];
    await f.topics.sync(f.m, turnEndedList(f, 2, 1));
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('在。')]);
  } finally {
    f.close();
  }
});
test('what a resident session brings in through norn message shows in the main flow of the direct chat, quoting the owner message of the turn, like its replies', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '把群里那条消息带进来' });
    const call = loose<Call>(async (_m, method) =>
      method === 'ownerMessage'
        ? {
            chatId: 'oc_x',
            chatName: '群',
            chatType: 'group',
            messageId: 'om_x',
            sender: { id: 'u', name: '某人' },
            at: 1,
            text: '原文',
            link: 'l',
          }
        : {},
    );
    const messages = new Messages(f.store, {
      tasks: f.tasks,
      topics: f.topics,
      handovers: f.topics.handovers,
      ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
      app: f.deps.app,
      owner: () => f.m,
      channel: () => 'fake-chat',
      call,
      send: async () => 'om_unused',
      judgments: noJudgments,
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      prefix: false,
    });
    await messages.call(f.m, 'attach', { agent: 'a1', messageId: 'om_x' });
    await later(20);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.quotes.map((q) => q[2]),
      ['om_1'],
    );
    assert.ok(f.store.data.topics[0].resident?.posted.includes('om_bot_1'));
  } finally {
    f.close();
  }
});
test('the confirmation card of a schedule goes where a resident session talks, also in a session that a notice began, which has no message of the chat as its root; a schedule into the session is refused on every path, and one that exists is paused when it runs', async () => {
  const f = agentFixture({ binding: { ...direct, resident: residentSetting } });
  try {
    // Feishu refuses a reply to a message that does not exist, such as the root of a session that a notice began.
    const reply = f.topics.reply;
    f.topics.reply = async (a, chatId, rootId, content) => {
      if (rootId.startsWith('bridge:')) throw Error('飞书接口错误 230011：消息不存在');
      return reply(a, chatId, rootId, content);
    };
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    const first = f.store.data.topics[0];
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    // A topic that the first session opened waits in the terminal; with no session to hear of it, a new one begins.
    const opened: Topic = {
      ...first,
      id: 't-opened',
      rootId: 'om_root',
      title: '修登录',
      resident: undefined,
      openedBy: first.id,
      taskId: undefined,
    };
    f.store.data.topics.push(opened);
    f.topics.handovers.tellProgress(opened, { kind: 'blocked' }, 5);
    await f.topics.residentSessions.drainInbox(f.b);
    const session = f.store.data.topics.at(-1)!;
    await f.topics.queue(session, async () => {});
    assert.deepEqual(
      [Boolean(session.resident), session.state, session.rootId.startsWith('bridge:')],
      [true, 'ready', true],
    );
    await f.call('add', weekdays930, session);
    const card = session.proposal?.messageId;
    assert.ok(card && session.resident!.posted.includes(card), 'the confirmation card is in the main flow');
    assert.deepEqual(
      f.replies.filter((r) => r[2].startsWith('bridge:')),
      [],
    );
    // The resident begins a new session every day, which a schedule into a session would not follow: norn schedule add refuses it, and
    // so do Schedules.add, which a click on a card from before goes through, and the API.
    const intoSession = { ...daily, mode: 'into', topicId: session.id, cron: '*/5 * * * *', task: '回复当前时间' };
    await assert.rejects(f.call('add', { ...weekdays930, mode: 'into' }, session), residentInto);
    assert.throws(() => f.schedules.add(intoSession), residentInto);
    const setup = new ApiSetup(f.store, { schedules: f.schedules, chatName: async () => '私聊' });
    assert.throws(
      () => setup.createSchedule(intoSession),
      (e: Thrown) => e.code === 'invalid_request' && residentInto.test(e.message),
    );
    assert.deepEqual(f.store.data.schedules, []);
    // A schedule into the session that Bridge took before it refused them is paused when it runs, without a prompt to the session.
    const before = {
      ...intoSession,
      id: 's-into',
      paused: false,
      createdBy: { api: true as const },
      createdAt: f.clock.now,
      handledUntil: f.clock.now,
      count: 0,
      runs: [],
    } as Schedule;
    f.store.data.schedules.push(before);
    const prompts = promptsOf(f).length;
    f.at('2026-11-06T08:05:00+08:00');
    await f.schedules.tick();
    await f.topics.queue(session, async () => {});
    const stored = f.store.data.schedules[0];
    assert.deepEqual(
      [stored.paused, stored.runs.map((r) => [r.outcome, r.reason])],
      [true, [['skipped', residentIntoText]]],
    );
    assert.equal(promptsOf(f).length, prompts);
    assert.deepEqual(scheduleLogs(f).at(-1), [
      'info',
      `个人助手：定时任务 s-into 投进的是常驻 Agent 的会话，已暂停：${residentIntoText}`,
    ]);
  } finally {
    f.close();
  }
});
// The resident agent's inbox: what waits for the resident is kept per direct chat, in the order it came, and one loop per chat picks the
// session that gets it (see ResidentSessions.drainInbox). These follow the switches between sessions: an agent that exited, a session that writes its
// handoff and a first prompt that the agent refused.
test('a message that comes while the resident session whose agent exited is being ended waits behind the message that found it gone, so that the next session gets both in the order the owner sent them', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    // The agent exits before a list shows it, and Feishu is slow to take a reaction away, so that ending the session takes a while.
    f.rt.agents.length = 0;
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const unreact = f.topics.unreact;
    f.topics.unreact = async (...args) => {
      await slow;
      return unreact(...args);
    };
    const first = f.send({ messageId: 'om_2', content: '帮我订明天下午的会议室' });
    await until(() => old.state === 'closed', 'the session whose agent exited ended');
    const second = f.send({ messageId: 'om_3', content: '改成后天下午' });
    await later(20);
    release();
    await Promise.all([first, second]);
    const next = f.store.data.topics.filter((t) => t.resident && t !== old);
    assert.equal(next.length, 1);
    assert.deepEqual(promptsTo(f, next[0].agent), [firstOfDay('帮我订明天下午的会议室'), '改成后天下午']);
  } finally {
    f.close();
  }
});
test('a notice about an opened topic that waited while the resident session of yesterday was asked for its handoff never reaches the next session after a later notice about the same topic', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    const [old] = f.store.data.topics;
    // The session is busy while the opened topic waits in the terminal.
    f.rt.agents[0].status = 'working';
    Object.assign(f.rt.agents[1], { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    // The day ends and the session becomes free: Bridge asks it for its handoff.
    f.clock.now = localTime(8, 4);
    Object.assign(f.rt.agents[0], { status: 'idle', stateSeq: 2 });
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(promptsTo(f, 'a1').at(-1), handoffRequest);
    // While the handoff is being written, the agent of the opened topic exits; then the handoff comes in.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== t.agent);
    await f.topics.sync(f.m, f.rt.agents);
    const next = f.store.data.topics.filter((x) => x.resident && x !== old);
    assert.equal(next.length, 1);
    await f.settled(next[0]);
    f.rt.replies['a1'] = [{ seq: 1, text: '王五在等周报的数据。' }];
    await f.topics.sync(
      f.m,
      f.rt.agents.map((x) => (x.ref === 'a1' ? { ...x, stateSeq: 3, replySeq: 1 } : x)),
    );
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(old.state, 'closed');
    const told = promptsTo(f, next[0].agent);
    const at = (text: string) => told.findIndex((prompt) => prompt.includes(text));
    assert.ok(at(openedExited('修登录', t.id)) >= 0, 'the next session hears that the topic exited');
    assert.ok(
      at(openedBlocked('修登录', t.id)) < at(openedExited('修登录', t.id)),
      'that the topic waited in the terminal never comes after it exited',
    );
    assert.equal(told.at(-1), '[Bridge] 昨天的交接：\n王五在等周报的数据。');
  } finally {
    f.close();
  }
});
test('a notice for the resident whose agent exited before a list showed it begins a new session that gets it, instead of waiting on the session that is gone', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    const [old] = f.store.data.topics;
    // The agent of the session exits, and before a list shows it, the task of the opened topic ends.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    f.tasks.end(t.taskId!, 'achieved', '修好了');
    await f.tasks.settled();
    await f.topics.sync(f.m, f.rt.agents);
    assert.equal(old.state, 'closed');
    const sessions = f.store.data.topics.filter((x) => x.resident);
    assert.equal(sessions.length, 2);
    const next = await f.settled(sessions[1]);
    assert.deepEqual(promptsTo(f, next.agent), [
      `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n${openedHeading('修登录', t.id)}：任务已完成。修好了`,
    ]);
  } finally {
    f.close();
  }
});
test('a message for the resident session whose agent exits after Bridge found it alive goes to a new session, which answers it, instead of being lost', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '早' });
    await f.topics.sync(f.m, turnEndedList(f, 2));
    const [old] = f.store.data.topics;
    // The list that Bridge reads still shows the agent, which exits before the message reaches it.
    f.rt.on.prompt = (params, run) => {
      f.rt.agents.length = 0;
      return run(params);
    };
    await f.send({ messageId: 'om_2', content: '在吗' });
    const next = f.store.data.topics.at(-1)!;
    assert.deepEqual([old.state, next === old, next.state, Boolean(next.resident)], ['closed', false, 'ready', true]);
    assert.deepEqual(promptsTo(f, next.agent), [firstOfDay('在吗')]);
    assert.deepEqual(next.messageIds, ['om_2']);
    assert.deepEqual(
      f.tasks.get(old.taskId!).inputs.map((i) => i.ref),
      ['feishu:om_1'],
    );
    f.rt.replies[next.agent] = [{ seq: 1, text: '在。' }];
    await f.topics.sync(f.m, turnEndedList(f, 2, 1));
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('在。')]);
  } finally {
    f.close();
  }
});
test('a session of the resident agent whose first prompt its agent refused gets the opening of the day again with what waited, once the agent can take it', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    // The opened topic waits in the terminal. The agent of the session that begins to hear of it waits for a confirmation as it starts.
    f.rt.on.prompt = (params) => {
      Object.assign(
        f.rt.agents.find((x) => x.ref === params.agent)!,
        { status: 'blocked', stateSeq: 2 },
      );
      throw Object.assign(Error('等待确认'), { code: 'agent_blocked' });
    };
    Object.assign(f.rt.agents[0], { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    const next = await f.settled(f.store.data.topics.at(-1)!);
    assert.ok(next.resident);
    const first = `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${t.id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。\n\n所有者在等的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${t.id}）：等待操作，最近活动 10:00。\n\n${openedBlocked('修登录', t.id)}`;
    assert.deepEqual(promptsTo(f, next.agent), [first]);
    // The owner confirms in the terminal, and the agent is free.
    Object.assign(
      f.rt.agents.find((x) => x.ref === next.agent)!,
      { status: 'idle', stateSeq: 3 },
    );
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(promptsTo(f, next.agent), [first, first]);
  } finally {
    f.close();
  }
});
test('a session of the resident agent that cannot start is tried again at once by the next item, and without one only once ten minutes passed and without a notice, so that a start that keeps failing does not spin', async () => {
  const f = residentFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_1', content: '早' });
    const sessions = () => f.store.data.topics.filter((t) => t.resident).length;
    assert.equal(sessions(), 1);
    const notices = f.posted.length;
    assert.equal(notices, 1);
    for (let i = 0; i < 3; i++) await f.topics.sync(f.m, f.rt.agents);
    assert.equal(sessions(), 1, 'the lists that follow begin no session');
    f.clock.now += 10 * 60 * 1000;
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(
      [sessions(), f.posted.length],
      [2, notices],
      'ten minutes later one list tries once more, quietly',
    );
    await f.send({ messageId: 'om_2', content: '在吗' });
    assert.equal(sessions(), 3, 'a new message tries again at once');
    delete f.fake.fail.launch;
    await f.send({ messageId: 'om_3', content: '还在吗' });
    const t = f.store.data.topics.at(-1)!;
    assert.equal(t.state, 'ready');
    assert.deepEqual(promptsTo(f, t.agent), [firstOfDay('早'), '在吗', '还在吗']);
    assert.deepEqual(t.messageIds, ['om_1', 'om_2', 'om_3']);
  } finally {
    f.close();
  }
});
