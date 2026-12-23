import test from 'node:test';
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

test('the first message of a new topic that no agent configuration can run, as no machine is online, fails the topic with a notice, and a later message in the thread starts it once a machine is back', async () => {
  const f = topicFixture();
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'failed');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [noMachineNotice],
    );
    delete f.rt.down;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a1'), ['two']);
  } finally {
    f.close();
  }
});
