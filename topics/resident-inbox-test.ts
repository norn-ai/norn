import test from 'node:test';
import { changeBinding } from '../feishu/platform.ts';
import { ApiDigests, digestLead } from './api-digests.ts';
import { handoffPrompt } from './resident.ts';
import {
  assert,
  channel,
  coded,
  localTime,
  noJudgments,
  notice,
  promptsTo,
  refOf,
  residentFixture,
  residentSetting,
} from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentFixture>;

// What waits for the resident of a direct chat, and what the chat is told when it cannot start: the resident is one session per chat, so
// what Bridge or the owner gives it waits in that session (or, before it is first open, in the topic), and the chat hears once per run of
// failures that the messages stay.

// What the agent of a context reads first when nothing waits on the owner and the owner waits on nothing.
const opening = '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。';
const down = (reason: string) => notice(`管家暂时起不来：${reason}。你的消息先留着，它起来后会自动交给它，不用重发。`);
const startFailure = '启动失败，请在 Bridge 管理台查看原因';
const offline = '它所在的机器不在线';

// The record of the resident of fixture f.
const residentOf = (f: Fixture) => f.store.data.topics.find((t) => t.resident)!;

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second poll sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.poll();
  await f.poll();
}

// The owner says text in the direct chat, and the resident answers it with reply: the turn ends, so the agent is free again.
async function talk(f: Fixture, messageId: string, text: string, reply: string) {
  await f.send({ messageId, content: text });
  await f.settle();
  await finishTurn(f, refOf(f, residentOf(f)), reply);
}

// The notices that the direct chat got in the main flow because the resident cannot take what waits for it.
const downNoticesOf = (f: Fixture) =>
  f.posted.map((p) => p[2]).filter((content) => JSON.stringify(content).includes('管家暂时起不来'));

test('a digest for the resident waits until its agent is free and reaches it with the frame of digests; the same key again changes nothing', async () => {
  const f = residentFixture();
  try {
    const digests = new ApiDigests(f.store, { channel, judgments: noJudgments, topics: f.topics, tasks: f.tasks });
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    const t = residentOf(f);
    const ref = refOf(f, t);
    const digest = { topicId: t.id, key: 'k1', text: '群里有人问周报' };
    assert.deepEqual(await digests.give(digest), { topicId: t.id, key: 'k1', created: true, pending: 1 });
    assert.deepEqual(await digests.give(digest), { topicId: t.id, key: 'k1', created: false, pending: 1 });
    await f.settle();
    assert.ok(!promptsTo(f, ref).join('\n').includes('群里有人问周报'), 'the turn of the owner message is under way');
    await finishTurn(f, ref, '早上好');
    assert.equal(promptsTo(f, ref).at(-1), `${digestLead}\n\n群里有人问周报`);
    assert.deepEqual(await digests.give(digest), { topicId: t.id, key: 'k1', created: false, pending: 0 });
  } finally {
    f.close();
  }
});
test('when the resident cannot start or its machine goes offline, the direct chat hears once per run of failures that the messages stay and need not be sent again; a restart does not repeat it', async () => {
  const f = residentFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_1', content: '早' });
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    assert.deepEqual(downNoticesOf(f), [down(startFailure)]);
    assert.deepEqual(f.quotes, [], 'nothing asks the owner to send the message again');
    // Ten minutes later the start works, and the messages that waited reach the agent.
    delete f.fake.fail.launch;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    const ref = refOf(f, residentOf(f));
    assert.equal(promptsTo(f, ref).join('\n\n'), [opening, '早', '在吗'].join('\n\n'));
    await finishTurn(f, ref, '在');
    // The session runs, and then the client of its machine goes offline: the chat hears that once more, and not again for the next message.
    f.rt.down = Object.assign(Error('机器 machine-b 离线：它的 Bridge 客户端没有连上'), { code: 'client_offline' });
    await f.send({ messageId: 'om_4', content: '今天有什么安排' });
    await f.send({ messageId: 'om_5', content: '还有呢' });
    await f.settle();
    assert.deepEqual(downNoticesOf(f), [down(startFailure), down(offline)]);
    const told = downNoticesOf(f).length;
    const restarted = await f.restart();
    await f.send({ messageId: 'om_6', content: '在线了吗' });
    await f.settle();
    assert.equal(restarted.store.data.topics.length, 1);
    assert.equal(downNoticesOf(f).length, told, 'Bridge told the owner before it restarted');
  } finally {
    f.close();
  }
});
test('when Feishu refuses the message that tells the direct chat that the resident cannot start, the next failure tells it again; after a send that timed out, which may have gone out, it does not', async () => {
  const f = residentFixture();
  try {
    // The topics keep a copy of the dependencies of the fixture, which this test changes.
    const deps = f.topics.deps;
    const send = deps.send;
    f.fake.fail.launch = Error('启动参数错误');
    deps.send = async () => {
      throw coded('permission_denied', '机器人没有在这个聊天里发消息的权限');
    };
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    assert.equal(residentOf(f).resident?.ownerTold, undefined, 'Feishu refused it, so nothing was told');
    deps.send = send;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    assert.deepEqual(downNoticesOf(f), [down(startFailure)]);
    // The start works, and then the machine goes offline; the message that says so times out.
    delete f.fake.fail.launch;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    deps.send = async () => {
      throw coded('send_timeout', '发送消息超时');
    };
    await f.send({ messageId: 'om_2', content: '今天有什么安排' });
    await f.settle();
    assert.equal(residentOf(f).resident?.ownerTold, true);
    deps.send = send;
    await f.send({ messageId: 'om_3', content: '还有呢' });
    await f.settle();
    assert.equal(downNoticesOf(f).length, 1, 'a message that may have gone out is not sent again');
  } finally {
    f.close();
  }
});
test('a restart while the resident writes its handoff does not lose it: the turn that ends after the restart renews the context, whose agent reads the handoff', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    f.clock.now = localTime(8, 4);
    await f.tick();
    await f.poll();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    f.says(old, '王五在等周报的数据。');
    await f.poll();
    await f.restart();
    await finishTurn(f, old);
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    const [first] = promptsTo(f, next);
    assert.ok(first.includes('王五在等周报的数据。'));
    assert.ok(first.includes(opening));
    assert.deepEqual(
      f.quotes.map((q) => q[2]).filter((id) => id !== 'om_1'),
      [],
      'the handoff is not for the chat',
    );
  } finally {
    f.close();
  }
});
test('turning the resident agent of a direct chat off drops what waits for it at once, so that turning it on again gives none of it to the new session', async () => {
  const f = residentFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_1', content: '早' });
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    assert.deepEqual(
      residentOf(f).pending?.map((m) => m.messageId),
      ['om_1', 'om_2'],
    );
    changeBinding(f.b, { resident: null }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    await f.settle();
    assert.equal(residentOf(f).pending, undefined);
    assert.equal(residentOf(f).state, 'closed');
    assert.deepEqual(
      f.unreacted.map((u) => u[1]),
      ['om_1', 'om_2'],
    );
    changeBinding(f.b, { resident: residentSetting }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    delete f.fake.fail.launch;
    await f.send({ messageId: 'om_3', content: '今天有什么安排' });
    await f.settle();
    const t = f.store.data.topics.at(-1)!;
    assert.notEqual(t, f.store.data.topics[0]);
    assert.equal(promptsTo(f, refOf(f, t)).join('\n\n'), [opening, '今天有什么安排'].join('\n\n'));
  } finally {
    f.close();
  }
});
