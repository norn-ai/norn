import test from 'node:test';
import { wallTime } from '../feishu/outbound-cards.ts';
import { assert, coded, notice, readyTopic, replyOf, topicFixture } from '../testing/fixtures.ts';

const offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
const noMachineNotice = notice('能用的 Agent 配置所在的机器都不在线，话题没有启动，请稍后重发消息。');

type ReadyTopic = Awaited<ReturnType<typeof readyTopic>>;

// A topic whose agent finished the turn of its first message, so that it is idle, with what the first message caused cleared.
async function idleTopic() {
  const f = await readyTopic();
  f.endTurn('a1');
  await f.commit();
  f.rt.calls.length = 0;
  f.replies.length = 0;
  return f;
}

// The messages that one prompt of the agent holds, in order: the session layer hands the agent what waited for it as one prompt, one
// message to a paragraph.
const textsIn = (prompt: string) => prompt.split('\n\n');

// The machine of the topic is reachable again, and the next tick of the control plane gives the agent what waited for it.
async function machineBack(f: ReadyTopic) {
  delete f.rt.down;
  await f.tick();
}

test('a message of a person while the agent works is typed into the running turn at once, and what the agent replies to it goes to the thread', async () => {
  const f = await readyTopic();
  try {
    assert.equal((await f.sessions.get(f.t.session!)).status, 'working');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有一件事' });
    await f.settle();
    // The prompt went into the turn under way: the agent did not have to finish it first.
    assert.deepEqual(f.prompts('a1'), ['还有一件事']);
    f.says('a1', '一起看了');
    f.endTurn('a1');
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => [r[2], r[3]]),
      [['om_1', replyOf('一起看了')]],
    );
    // Both messages are answered by that turn: nothing is prompted again.
    assert.deepEqual(f.prompts('a1'), ['还有一件事']);
  } finally {
    f.close();
  }
});

test('messages of a person for an idle agent whose machine just went offline are kept in order without a word in the thread, the owner is told once in person, and they go to the agent once the machine is back', async () => {
  const f = await idleTopic();
  try {
    f.posted.length = 0;
    f.updated.length = 0;
    f.rt.down = offline;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.settle();
    await f.waitForNotice();
    await f.tick();
    await f.tick();
    assert.deepEqual(f.replies, []);
    // The owner's direct chat says which machine lost which connection (see OutageNotices for the words).
    assert.deepEqual(
      f.posted.map(([app, chat, content]) => [app, chat, JSON.stringify(content).includes('machine-b 的 norn 客户端')]),
      [['a', 'ou_user', true]],
    );
    await machineBack(f);
    await f.tick();
    assert.deepEqual(textsIn(f.prompts('a1').at(-1)!), ['two', 'three']);
    assert.deepEqual(f.replies, [], 'nothing was said in the thread');
    assert.equal(f.posted.length, 1);
    assert.equal(f.updated.length, 1, 'the message to the owner says that the machine is back');
  } finally {
    f.close();
  }
});

test('a message that comes once the machine is back, while older ones still wait, goes after them', async () => {
  const f = await idleTopic();
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    delete f.rt.down;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.tick();
    assert.deepEqual(textsIn(f.prompts('a1').at(-1)!), ['two', 'three']);
  } finally {
    f.close();
  }
});

test('messages that wait for an offline machine survive a restart of the control plane: they go to the agent once the machine is back', async () => {
  const f = await idleTopic();
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    await f.restart();
    await machineBack(f);
    assert.deepEqual(textsIn(f.prompts('a1').at(-1)!), ['two']);
  } finally {
    f.close();
  }
});

test('the first message of a new topic, whose machine drops while the topic starts, is kept without a word in the thread, the owner hears of the machine once in person, and the topic starts once the machine is back', async () => {
  const f = topicFixture();
  try {
    // A machine that is reachable for the choice of an agent configuration, and gone when the workspace is prepared; the control plane
    // pauses it as its client drops (see offline in server.ts).
    f.rt.down = coded('machine_offline', '机器 machine-b 离线');
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'starting');
    await f.waitForNotice();
    await f.tick();
    await f.tick();
    assert.equal(t.state, 'starting', 'a tick does not start it while the machine is away');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.posted.map(([app, chat, content]) => [app, chat, JSON.stringify(content).includes('起与控制面断开连接')]),
      [['a', 'ou_user', true]],
    );
    delete f.rt.down;
    await f.tick();
    await f.tick();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a1'), ['one']);
    assert.equal(f.posted.length, 1);
  } finally {
    f.close();
  }
});

// A new topic whose every agent configuration is on a machine whose client is offline, as while the clients restart for an update: in a
// chat whose binding fixes the configuration, and in one that leaves the choice to routing. Before 2026-12-23 such a topic failed at once,
// and the person who wrote had to send the message again.
for (const fixed of [true, false]) {
  test(`the first message of a new topic whose machine's client is offline waits without a word in the thread and keeps its reaction, the owner hears of the machine once in person after 30 seconds, and the topic starts by itself once the machine is back, with fixed=${fixed}`, async (t) => {
    let now = Date.parse('2026-12-23T15:52:00+08:00');
    const f = topicFixture({ now: () => now, binding: fixed ? { agentConfigId: 'c' } : {} });
    t.after(f.close);
    // The control plane has run for a while when the client of the machine drops (see offline in server.ts).
    now += 60000;
    const since = now;
    f.rt.down = offline;
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    const topic = f.store.data.topics[0];
    assert.deepEqual([topic.state, f.store.data.topics.length], ['starting', 1]);
    now += 29999;
    await f.tick();
    assert.deepEqual([f.replies, f.posted, f.unreacted], [[], [], []], 'nothing is told within 30 seconds');
    assert.deepEqual(
      f.reacted.map((r) => r[1]),
      ['om_1', 'om_2'],
    );
    now += 1;
    await f.tick();
    assert.equal(topic.state, 'starting');
    assert.deepEqual(f.posted, [
      [
        'a',
        'ou_user',
        notice(
          `machine-b 的 norn 客户端 ${wallTime(since, now)} 起与控制面断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`,
        ),
      ],
    ]);
    assert.deepEqual([f.replies, f.unreacted], [[], []]);
    delete f.rt.down;
    now += 10000;
    await f.tick();
    await f.tick();
    assert.equal(topic.state, 'open');
    assert.deepEqual(f.prompts('a1').flatMap(textsIn), ['one', 'two']);
    assert.deepEqual([f.replies, f.posted.length], [[], 1], 'the thread hears nothing of the machine');
    assert.deepEqual(
      f.updated.map((u) => u[2]),
      [
        notice(
          `machine-b 的 norn 客户端与控制面的连接 ${wallTime(since, now)} 断开、${wallTime(now, now)} 恢复，排队的消息已开始投递。`,
        ).card,
      ],
    );
  });

  test(`the first message of a new topic that comes right after a restart of the control plane, while the client of its machine reconnects, starts the topic within seconds and nobody hears of the machine, with fixed=${fixed}`, async (t) => {
    let now = Date.parse('2026-12-23T15:52:00+08:00');
    const f = topicFixture({ now: () => now, binding: fixed ? { agentConfigId: 'c' } : {} });
    t.after(f.close);
    now += 60000;
    // The control plane counts every machine offline as it starts, until its client connects again (see offline in server.ts).
    await f.restart();
    f.rt.down = offline;
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    now += 2000;
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.equal(f.store.data.topics[0].state, 'starting');
    now += 7000;
    delete f.rt.down;
    await f.tick();
    assert.equal(f.store.data.topics[0].state, 'open');
    assert.deepEqual(f.prompts('a1'), ['one']);
    for (let i = 0; i < 4; i++) {
      now += 10000;
      await f.tick();
    }
    assert.deepEqual([f.replies, f.posted, f.updated], [[], [], []]);
  });
}

test('the first message of a new topic whose only agent configuration is on a disabled machine fails the topic with a notice, and a later message in the thread starts it once the machine is enabled', async () => {
  const f = topicFixture({ machine: { enabled: false } });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'failed');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [noMachineNotice],
    );
    f.store.data.machines[0].enabled = true;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a1'), ['two']);
  } finally {
    f.close();
  }
});

// A topic that waits on its machine tries again every 10 seconds, for as long as the machine stays away, which may be days: a retry that
// changes nothing does not write the state file, which the control plane writes on its only thread.
test('a topic that waits on its machine writes the state file only when what it waits on changes, not at every retry', async (t) => {
  let now = Date.parse('2026-12-23T15:52:00+08:00');
  const f = topicFixture({ now: () => now, binding: { agentConfigId: 'c' } });
  t.after(f.close);
  now += 60000;
  f.rt.down = offline;
  f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
  await f.send({ messageId: 'om_1', content: 'one' });
  await f.settle();
  now += 30000;
  await f.tick();
  assert.equal(f.posted.length, 1);
  let saves = 0;
  const save = f.store.save.bind(f.store);
  f.store.save = (...args) => {
    saves++;
    return save(...args);
  };
  for (let i = 0; i < 6; i++) {
    now += 10000;
    await f.tick();
  }
  assert.deepEqual([saves, f.store.data.topics[0].state], [0, 'starting']);
});

// A binding that the owner disabled while a topic of it waited on its machine takes no more work, as a binding that the owner removed: the
// topic does not start once the machine is back. The thread hears nothing of it, as the resident of a chat whose binding was disabled ends
// without a word: the owner disabled it, and the bot no longer serves the chat. The reason stays on the topic for the console.
test('a topic whose binding is disabled while it waits on its machine fails at the next tick without a word in the thread, keeps the reason, and does not start once the machine is back', async (t) => {
  let now = Date.parse('2026-12-23T15:52:00+08:00');
  const f = topicFixture({ now: () => now, binding: { agentConfigId: 'c' } });
  t.after(f.close);
  f.rt.down = offline;
  f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
  await f.send({ messageId: 'om_1', content: 'one' });
  await f.settle();
  const topic = f.store.data.topics[0];
  assert.equal(topic.state, 'starting');
  f.store.data.bindings[0].enabled = false;
  now += 10000;
  await f.tick();
  assert.deepEqual([topic.state, topic.error, f.replies], ['failed', '会话绑定已停用', []]);
  delete f.rt.down;
  now += 10000;
  await f.tick();
  await f.tick();
  assert.deepEqual([topic.state, f.rt.calls.filter((c) => c[0] === 'start'), f.replies], ['failed', [], []]);
});

// Only a machine that is enabled is waited for: one that the owner disabled does not come back by itself. A topic whose start waits on the
// machine that it was routed to fails at the next tick once the owner disabled that machine, and the thread says so as for any failed
// start; before, it waited unheard, and the message to the owner said that the wait ended.
test('a topic whose start waits on the machine that it was routed to fails at the next tick once the owner disables that machine, and the thread says so', async (t) => {
  let now = Date.parse('2026-12-23T15:52:00+08:00');
  const f = topicFixture({ now: () => now });
  t.after(f.close);
  // The machine is there for the choice of the configuration, and its client drops as the topic prepares its workspace.
  f.fake.fail.prepare = offline;
  await f.send({ messageId: 'om_1', content: 'one' });
  await f.settle();
  f.rt.down = offline;
  f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
  const topic = f.store.data.topics[0];
  assert.deepEqual([topic.state, topic.routed, topic.startWait?.machines], ['starting', true, ['m']]);
  f.store.data.machines[0].enabled = false;
  now += 10000;
  await f.tick();
  assert.deepEqual(
    [topic.state, f.replies.map((r) => r[3])],
    ['failed', [notice('启动失败，请在 Bridge 管理台查看原因')]],
  );
});

// An agent that already runs on a machine that the owner disables keeps its session: the messages for it wait until the machine is enabled
// and its client is back, as disabling is also what the owner does to rename a machine. The owner hears once, in person, that they wait on
// a disabled machine; before, nothing told anyone.
test('messages for an agent whose machine the owner disabled wait for it, and the owner hears once in person that they wait on a disabled machine', async () => {
  const f = await idleTopic();
  try {
    f.posted.length = 0;
    // What the control plane does as the owner disables the machine (see machines/disconnect in server.ts).
    f.store.data.machines[0].enabled = false;
    f.rt.down = offline;
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    await f.waitForNotice();
    await f.tick();
    await f.tick();
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.posted, [
      [
        'a',
        'ou_user',
        notice('machine-b 已停用。发往 machine-b 上 Agent 的消息在排队，机器重新启用、连接恢复后投递，不用重发。'),
      ],
    ]);
    f.store.data.machines[0].enabled = true;
    await machineBack(f);
    await f.tick();
    assert.deepEqual(textsIn(f.prompts('a1').at(-1)!), ['two']);
    assert.equal(f.posted.length, 1);
  } finally {
    f.close();
  }
});
