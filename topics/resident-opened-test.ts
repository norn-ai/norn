import test from 'node:test';
import { Store } from '../store/core.ts';
import type { Topic } from '../store/state.ts';
import {
  assert,
  localTime,
  openedExited,
  openedHeading,
  openerFixture,
  promptsOf,
  replyOf,
  residentOpener,
  route,
  turnEndedList,
  waitingFor,
} from '../testing/fixtures.ts';
const askedPrompt = (chat: string, title: string, id: string, reply: string) =>
  `[Bridge] 你在「${chat}」问的话题「${title}」（话题 ID ${id}）回复了：\n${reply}`;
const openedBlocked = (title: string, id: string) =>
  `${openedHeading(title, id)}：Agent 正在终端里等待操作，要所有者到终端里处理。`;
// What the opening of a new session says of the topic 修登录 with id, of the chat 个人助手, whose agent waits in the terminal.
const stuckLogin = (id: string) =>
  `在等所有者处理的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。\n\n` +
  `所有者在等的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${id}）：等待操作，最近活动 10:00。`;
test('what happens to a topic that the resident agent opened goes to the session that takes its messages now, and with none, to a new session whose first prompt carries it; a later notice of the same topic takes the place of one that still waits', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    const session = f.store.data.topics[0];
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    assert.equal(t.openedBy, session.id);
    // The session is busy: what happened waits for it.
    f.rt.agents[0].status = 'working';
    Object.assign(f.rt.agents[1], { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(waitingFor(f), [openedBlocked('修登录', t.id)]);
    // The agent of the opened topic exits. That it exited is what the resident needs to know now; that it waited in the terminal no
    // longer is.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a2');
    await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(waitingFor(f), [openedExited('修登录', t.id)]);
    // The agent of the session exits: a new session begins to hear of it.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    const next = await f.settled(f.store.data.topics.at(-1)!);
    assert.ok(next.resident && next !== session);
    assert.equal(
      promptsOf(f).at(-1),
      `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${t.id}）：Agent 已退出，最近活动 10:00。\n\n${openedExited('修登录', t.id)}`,
    );
    assert.deepEqual(waitingFor(f), []);
    // The new session takes what comes next, once it is free.
    f.rt.agents.find((x) => x.ref === next.agent)!.status = 'working';
    f.tasks.end(t.taskId!, 'dropped', '所有者说不用了');
    await f.tasks.settled();
    assert.deepEqual(waitingFor(f), [`${openedHeading('修登录', t.id)}：任务已放弃。所有者说不用了`]);
    assert.equal(f.store.data.topics.filter((x) => x.resident).length, 2);
  } finally {
    f.close();
  }
});
test('a topic that the resident agent opened in a group tells the resident in full, since only the owner reads the direct chat: the title, how and why its task ended with its last reply, and why a start failed', async () => {
  const f = residentOpener();
  try {
    f.store.data.bindings.push({ ...route, id: 'product', name: '产品群', chatId: 'oc_product' });
    await f.send({ messageId: 'om_1', content: '在产品群开两个话题' });
    const session = f.store.data.topics[0];
    f.rt.agents[0].status = 'working';
    await f.api.call(f.m, 'open', { agent: 'a1', chat: '产品群', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    assert.equal(t.chatId, 'oc_product');
    f.rt.replies[t.agent] = [{ seq: 1, text: '改好了：登录页不再报错。' }];
    await f.topics.sync(
      f.m,
      f.rt.agents.map((x) => (x.ref === t.agent ? { ...x, replySeq: 1 } : x)),
    );
    f.tasks.end(t.taskId!, 'achieved', '登录页已修好');
    await f.tasks.settled();
    f.fake.fail.launch = Error('启动参数错误');
    await f.api.call(f.m, 'open', { agent: 'a1', chat: '产品群', title: '起不来', prompt: '整理周报' });
    const failed = await f.settled(f.store.data.topics.at(-1)!);
    assert.deepEqual(waitingFor(f), [
      `${openedHeading('修登录', t.id)}：任务已完成。登录页已修好\n\n最后一条回复的开头：\n改好了：登录页不再报错。`,
      `${openedHeading('起不来', failed.id)}：Agent 没能启动。启动失败，请在 Bridge 管理台查看原因`,
    ]);
    assert.equal(session.state, 'ready');
  } finally {
    f.close();
  }
});
test('a notice that begins a session of the resident agent is on disk before the session starts and leaves it only once the runtime took the first prompt: a session that cannot start leaves it to the next one', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    // The agent of the session exits. Then the opened topic waits in the terminal, and the session that begins to hear of it cannot start.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    f.fake.fail.launch = Error('启动参数错误');
    Object.assign(f.rt.agents[0], { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    const failed = await f.settled(f.store.data.topics.at(-1)!);
    assert.deepEqual([Boolean(failed.resident), failed.state], [true, 'failed']);
    assert.deepEqual(waitingFor({ store: new Store(f.dir) }), [openedBlocked('修登录', t.id)]);
    // The owner writes: the next session starts, and its first prompt carries the notice, after the opening of the day and before the
    // message.
    delete f.fake.fail.launch;
    await f.send({ messageId: 'om_2', content: '在吗' });
    const next = f.store.data.topics.at(-1)!;
    assert.equal(
      promptsOf(f).at(-1),
      `[Bridge] 这是今天新的会话。\n\n${stuckLogin(t.id)}\n\n${openedBlocked('修登录', t.id)}\n\n[所有者] 在吗`,
    );
    assert.deepEqual([next.state, waitingFor(f)], ['ready', []]);
  } finally {
    f.close();
  }
});
test('the first prompt of a new session of the resident agent carries what waited for the resident in the order it happened, with only the latest notice of each opened topic', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开两个话题' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const login = await f.settled(f.store.data.topics[1]);
    await f.api.call(f.m, 'open', { agent: 'a1', title: '整理周报', prompt: '把这周的周报整理出来' });
    const report = await f.settled(f.store.data.topics[2]);
    const agentOf = (t: Topic) => f.rt.agents.find((x) => x.ref === t.agent)!;
    // The session is busy while both topics wait in the terminal, one after the other.
    f.rt.agents[0].status = 'working';
    Object.assign(agentOf(login), { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    f.clock.now += 60000;
    Object.assign(agentOf(report), { status: 'blocked', stateSeq: 6 });
    await f.topics.sync(f.m, f.rt.agents);
    await f.topics.sync(f.m, f.rt.agents);
    // The agent of 修登录 exits while the session is still busy, and then the agent of the session: a new session begins to hear of what
    // waited.
    f.clock.now += 60000;
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== login.agent);
    await f.topics.sync(f.m, f.rt.agents);
    f.clock.now += 60000;
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    const next = await f.settled(f.store.data.topics.at(-1)!);
    assert.equal(
      promptsOf(f).at(-1),
      [
        '[Bridge] 这是今天新的会话。',
        `在等所有者处理的事：\n- 话题「整理周报」（在「个人助手」，话题 ID ${report.id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。`,
        `所有者在等的事：\n- 话题「修登录」（在「个人助手」，话题 ID ${login.id}）：Agent 已退出，最近活动 10:00。\n- 话题「整理周报」（在「个人助手」，话题 ID ${report.id}）：等待操作，最近活动 10:00。`,
        openedBlocked('整理周报', report.id),
        openedExited('修登录', login.id),
      ].join('\n\n'),
    );
    assert.deepEqual(waitingFor(f), []);
  } finally {
    f.close();
  }
});
test('the end of an opened topic that the observer of the task core reads again, as after a restart that came before its cursor moved on, is told once', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    f.agent.status = 'working';
    f.tasks.end(t.taskId!, 'achieved', '登录页已修好');
    await f.tasks.settled();
    assert.equal(f.notices().length, 1);
    // Bridge stopped after the notice was on disk and before the task core moved the cursor of the observer on, so that it reads the end
    // again after the restart.
    const ended = f.tasks.journal(t.taskId!).findLast((r) => r.type === 'task.ended')!;
    const restarted = f.restart();
    restarted.topics.handovers.observeTask(ended);
    assert.deepEqual(
      restarted.store.data.topics[0].handbacks?.map((h) => h.text),
      [`${openedHeading('修登录', t.id)}：任务已完成。登录页已修好`],
    );
  } finally {
    f.close();
  }
});
test('a turn of a topic that the resident agent opened that ends without a reply tells the resident once, with the command that shows the conversation of the topic, which an agent of the direct chat may run', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    f.rt.agents[0].status = 'working';
    Object.assign(f.rt.agents[1], { status: 'idle', stateSeq: f.rt.agents[1].stateSeq + 1 });
    for (let i = 0; i < 3; i++) await f.topics.sync(f.m, f.rt.agents);
    assert.deepEqual(waitingFor(f), [
      `${openedHeading('修登录', t.id)}：Agent 结束了一轮，没有回复。用 norn task history ${t.id} 查看它的对话。`,
    ]);
  } finally {
    f.close();
  }
});
test('a reply to what the resident agent asked reaches the resident after the session that asked ended, in a new session', async () => {
  const f = residentOpener();
  try {
    f.store.data.bindings.push({ ...route, id: 'review', name: '评审群', chatId: 'oc_review' });
    await f.send({ messageId: 'om_1', content: '请评审群看看 MR !12' });
    await f.api.call(f.m, 'ask', { agent: 'a1', chat: '评审群', title: '评审 MR', text: '请评审 MR !12' });
    const asked = await f.settled(f.store.data.topics[1]);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    f.rt.replies['a2'] = [{ seq: 1, text: '结论：通过' }];
    await f.topics.sync(
      f.m,
      f.rt.agents.map((x) => ({ ...x, replySeq: 1 })),
    );
    const next = await f.settled(f.store.data.topics.at(-1)!);
    assert.ok(next.resident);
    assert.equal(
      promptsOf(f).at(-1),
      `[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。\n\n${askedPrompt('评审群', '评审 MR', asked.id, '结论：通过')}`,
    );
  } finally {
    f.close();
  }
});
test('norn task list of a resident session shows what every session of its chat opened, as the first prompt of a session does', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const first = await f.settled(f.store.data.topics[1]);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.rt.agents);
    await f.send({ messageId: 'om_2', content: '再开一个整理周报' });
    const session = f.store.data.topics.at(-1)!;
    await f.api.call(f.m, 'open', { agent: session.agent, title: '整理周报', prompt: '把这周的周报整理出来' });
    const second = await f.settled(f.store.data.topics.at(-1)!);
    assert.deepEqual(await f.api.call(f.m, 'list', { agent: session.agent }), {
      topics: [
        { title: '修登录', topicId: first.id, chat: '个人助手', status: '运行中', task: '进行中' },
        { title: '整理周报', topicId: second.id, chat: '个人助手', status: '运行中', task: '进行中' },
      ],
      earlier: 0,
    });
  } finally {
    f.close();
  }
});
test('norn task list leaves out the opened topics whose task ended more than 7 days ago and counts them; those whose task is open stay however old, and the owner waits only on those', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开几个话题' });
    const open = async (title: string) => {
      await f.api.call(f.m, 'open', { agent: 'a1', title, prompt: title });
      return f.settled(f.store.data.topics.at(-1)!);
    };
    const longOpen = await open('一直开着');
    const old = await open('早就做完了');
    const recent = await open('刚做完');
    f.tasks.end(old.taskId!, 'achieved', '好了');
    f.clock.now = localTime(15, 9);
    f.tasks.end(recent.taskId!, 'dropped', '不用了');
    await f.tasks.settled();
    assert.deepEqual(await f.api.call(f.m, 'list', { agent: 'a1' }), {
      topics: [
        { title: '一直开着', topicId: longOpen.id, chat: '个人助手', status: '运行中', task: '进行中' },
        { title: '刚做完', topicId: recent.id, chat: '个人助手', status: '运行中', task: '已放弃' },
      ],
      earlier: 1,
    });
    assert.deepEqual(
      f.topics.handovers.openInDirectChats().map((t) => t.topic.title),
      ['一直开着'],
    );
  } finally {
    f.close();
  }
});
test('norn task end refuses a resident session, whose day ends by itself; a session whose task ended anyway opens it again when it is handed what waited for it, so that its reply goes out', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    const session = f.store.data.topics[0];
    await assert.rejects(
      f.api.call(f.m, 'end', { agent: 'a1', outcome: 'achieved', reason: '做完了' }),
      /^Error: 常驻 Agent 的会话不用结束任务：每天 04:00 会自动换新会话。这一件事做完了，直接回复所有者就行。$/,
    );
    assert.equal(session.endRequest, undefined);
    await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    const t = await f.settled(f.store.data.topics[1]);
    await f.topics.sync(f.m, turnEndedList(f, 2));
    f.tasks.end(session.taskId!, 'achieved', '不知怎么结束了');
    f.tasks.end(t.taskId!, 'achieved', '修好了');
    await f.tasks.settled();
    f.rt.calls.length = 0;
    await f.topics.sync(f.m, turnEndedList(f, 3));
    assert.deepEqual(promptsOf(f), [`${openedHeading('修登录', t.id)}：任务已完成。修好了`]);
    assert.equal(f.tasks.get(session.taskId!).state, 'open');
    f.rt.replies['a1'] = [{ seq: 1, text: '登录页修好了。' }];
    await f.topics.sync(f.m, turnEndedList(f, 4, 1));
    assert.deepEqual(f.posted, [['a', 'oc_1', replyOf('登录页修好了。')]]);
  } finally {
    f.close();
  }
});
