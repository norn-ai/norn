// The topics that the resident agent of the owner's direct chat opened with norn task open: the session of the resident follows how they
// go (ended, stuck, failed, closed), and what it hears waits until its agent is free, like anything Bridge tells the resident.
import test from 'node:test';
import {
  assert,
  localTime,
  promptsTo,
  replyOf,
  refOf,
  residentOpener,
  route,
  topicViewsOf,
} from '../testing/fixtures.ts';

type Opener = ReturnType<typeof residentOpener>;

// What the resident reads of the topic 修登录 when its agent reports the end of the task.
const endedLogin = (id: string, outcome: string, summary: string) =>
  `[Bridge] 会话「修登录」（ID ${id}）报告了结果：${outcome}。${summary}`;
const stuckLogin = (id: string) => `[Bridge] 会话「修登录」（ID ${id}）停在终端里的确认上，在等人到终端里处理。`;

// The resident agent opens a topic titled title with the prompt, and the topic is started: it is the latest of the records.
async function open(f: Opener, request: object = {}) {
  await f.api.run(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉', ...request });
  await f.settle();
  return f.store.data.topics.at(-1)!;
}

// The agent of the resident answers the owner's first message and is free again, with what it was given until then forgotten.
async function residentFree(f: Opener) {
  await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
  await f.settle();
  await endTurnWithoutReply(f, 'a1');
  f.rt.calls.length = 0;
}

// The agent ref ends its turn without a reply, which the machine event source only takes for the end once a second commit sees the same state.
async function endTurnWithoutReply(f: Opener, ref: string) {
  f.endTurn(ref);
  await f.commit();
  await f.commit();
}

// The agent ref of topic t reports the end of its task, as norn task end does.
async function endTask(f: Opener, ref: string, outcome: 'achieved' | 'dropped', reason: string) {
  await f.api.run(f.m, 'end', { agent: ref, outcome, reason });
  await f.commit();
}

test('what happens to a topic that the resident agent opened waits for the resident while its agent works, and goes to it in one turn once it is free', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.settle();
    const t = await open(f);
    assert.equal(t.openedBy && 'topic' in t.openedBy ? t.openedBy.topic : undefined, f.store.data.topics[0].id);
    // The agent of the resident is still working on the message of the owner.
    f.rt.calls.length = 0;
    Object.assign(f.agentOf('a2'), { status: 'blocked', stateSeq: 5 });
    await f.commit();
    await endTask(f, 'a2', 'achieved', '登录页已修好');
    assert.deepEqual(promptsTo(f, 'a1'), [], 'the resident is not interrupted while it works');
    await endTurnWithoutReply(f, 'a1');
    const [prompt] = promptsTo(f, 'a1');
    assert.ok(prompt.includes(stuckLogin(t.id)));
    assert.ok(prompt.includes(endedLogin(t.id, '已完成', '登录页已修好')));
  } finally {
    f.close();
  }
});

test('what happens to a topic that the resident agent opened reaches the resident after its agent exited, which starts again for it', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    const t = await open(f);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.commit();
    await endTask(f, 'a2', 'dropped', '所有者说不用了');
    await f.commit();
    assert.deepEqual(promptsTo(f, 'a3'), [endedLogin(t.id, '已放弃', '所有者说不用了')]);
  } finally {
    f.close();
  }
});

test('a topic that the resident agent opened in a group tells the resident in full, since only the owner reads the direct chat: how its task ended with why, and why a start failed', async () => {
  const f = residentOpener();
  try {
    f.store.data.bindings.push({ ...route, id: 'product', name: '产品群', chatId: 'oc_product' });
    await residentFree(f);
    const t = await open(f, { chat: '产品群' });
    assert.equal(t.chatId, 'oc_product');
    await endTask(f, 'a2', 'achieved', '登录页已修好');
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await open(f, { chat: '产品群', title: '起不来', prompt: '整理周报' });
    await f.commit();
    await endTurnWithoutReply(f, 'a1');
    assert.deepEqual(promptsTo(f, 'a1'), [
      endedLogin(t.id, '已完成', '登录页已修好'),
      `[Bridge] 会话「起不来」（ID ${failed.id}）没能处理交给它的输入：Agent 没能启动（启动失败，请在 Bridge 管理台查看原因）。`,
    ]);
  } finally {
    f.close();
  }
});

test('the end of an opened topic is told to the resident once, also after a restart of the control plane', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    const t = await open(f);
    await endTask(f, 'a2', 'achieved', '登录页已修好');
    assert.deepEqual(promptsTo(f, 'a1'), [endedLogin(t.id, '已完成', '登录页已修好')]);
    await f.restart();
    await f.commit();
    assert.deepEqual(promptsTo(f, 'a1'), [endedLogin(t.id, '已完成', '登录页已修好')]);
  } finally {
    f.close();
  }
});

test('a turn of a topic that the resident agent opened that ends without a reply tells the resident nothing, since it asked for no answer', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    await open(f);
    await endTurnWithoutReply(f, 'a2');
    assert.deepEqual(promptsTo(f, 'a1'), []);
  } finally {
    f.close();
  }
});

test('a reply to what the resident agent asked reaches the resident after its agent exited, and starts it again', async () => {
  const f = residentOpener();
  try {
    f.store.data.bindings.push({ ...route, id: 'review', name: '评审群', chatId: 'oc_review' });
    await residentFree(f);
    await f.api.run(f.m, 'ask', { agent: 'a1', chat: '评审群', title: '评审 MR', text: '请评审 MR !12' });
    await f.settle();
    const asked = f.store.data.topics.at(-1)!;
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.commit();
    f.endTurn('a2', '结论：通过');
    await f.commit();
    assert.deepEqual(promptsTo(f, 'a3'), [`[Bridge] 会话「评审 MR」（ID ${asked.id}）回复了：\n结论：通过`]);
  } finally {
    f.close();
  }
});

test('norn task list of the resident agent shows what it opened', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    const first = await open(f);
    const second = await open(f, { title: '整理周报', prompt: '把这周的周报整理出来' });
    const list = await f.api.run(f.m, 'list', { agent: refOf(f, f.store.data.topics[0]) });
    assert.deepEqual(
      (list as { topics: { title: string; topicId: string }[] }).topics.map((x) => [x.title, x.topicId]),
      [
        ['修登录', first.id],
        ['整理周报', second.id],
      ],
    );
  } finally {
    f.close();
  }
});

test('norn task list leaves out the opened topics whose task ended more than 7 days ago and counts them; those whose task is open stay however old, and the owner waits only on those', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    const longOpen = await open(f, { title: '一直开着', prompt: '一直开着' });
    const old = await open(f, { title: '早就做完了', prompt: '早就做完了' });
    const recent = await open(f, { title: '刚做完', prompt: '刚做完' });
    f.tasks.end(f.store.links.idFor(old.id)!, 'achieved', '好了');
    f.clock.now = localTime(15, 9);
    f.tasks.end(f.store.links.idFor(recent.id)!, 'dropped', '不用了');
    await f.tasks.settled();
    const list = (await f.api.run(f.m, 'list', { agent: 'a1' })) as { topics: { title: string }[]; earlier: number };
    assert.deepEqual(
      list.topics.map((x) => x.title),
      ['一直开着', '刚做完'],
    );
    assert.equal(list.earlier, 1);
    assert.equal(longOpen.title, '一直开着');
    const waitedOn = await topicViewsOf(f).openInDirectChats();
    assert.deepEqual(
      waitedOn.map((x) => x.topic.title),
      ['一直开着'],
    );
  } finally {
    f.close();
  }
});

test('norn task end refuses the resident session, whose day ends by itself', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    await assert.rejects(
      f.api.run(f.m, 'end', { agent: 'a1', outcome: 'achieved', reason: '做完了' }),
      /^Error: 常驻 Agent 的会话不用结束任务：每天 04:00 会自动换新会话。这一件事做完了，直接回复所有者就行。$/,
    );
    assert.equal(f.tasks.get(f.store.links.idFor(f.store.data.topics[0].id)!).state, 'open');
  } finally {
    f.close();
  }
});

// The task of the resident is not ended by norn task end, so only something else ends it; the resident's replies are outputs of the task,
// which an ended task refuses, so what it says in answer to what Bridge hands it would never go out.
test('a resident whose task ended anyway has its reply go out when it is told of an opened topic', async () => {
  const f = residentOpener();
  try {
    await residentFree(f);
    const session = f.store.data.topics[0];
    const t = await open(f);
    f.tasks.end(f.store.links.idFor(session.id)!, 'achieved', '不知怎么结束了');
    await endTask(f, 'a2', 'achieved', '修好了');
    assert.deepEqual(promptsTo(f, 'a1'), [endedLogin(t.id, '已完成', '修好了')]);
    f.says('a1', '登录页修好了。');
    await f.commit();
    assert.deepEqual(f.posted, [['a', 'oc_1', replyOf('登录页修好了。')]]);
  } finally {
    f.close();
  }
});
