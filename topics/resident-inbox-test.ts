import { ownerChannel } from '../capabilities/owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { changeBinding } from '../feishu/platform.ts';
import { Messages } from '../messages/messages.ts';
import { Outbox } from '../messages/outbox.ts';
import { ApiDigests, digestLead } from './api-digests.ts';
import { ApiResident } from './api-resident.ts';
import { automationNoticeLead, handoffPrompt } from './resident.ts';
import {
  assert,
  bash,
  channel,
  coded,
  localTime,
  loose,
  noJudgments,
  notice,
  promptsOf,
  promptsTo,
  refOf,
  residentFixture,
  residentSetting,
  noLogins,
} from '../testing/fixtures.ts';

import type { Call } from '../machines/operations.ts';

type Fixture = ReturnType<typeof residentFixture>;

// What waits for the resident of a direct chat, and what the chat is told when it cannot start: the resident is one session per chat, so
// what Bridge or the owner gives it waits in that session (or, before it is first open, in the topic), and the chat hears once per run of
// failures that the messages stay.

// What the agent of a context reads first when nothing waits on the owner and the owner waits on nothing.
const opening = '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。';
const down = (reason: string) => notice(`管家没能启动：${reason}。你的消息在排队，管家启动后投递，不用重发。`);
const startFailure = '启动失败，请在 Bridge 管理台查看原因';
// What the owner hears in person of the machine of the resident, which says that it lost the control plane (see OutageNotices).
const machineNoticesOf = (f: Fixture) =>
  f.posted.map((p) => p[2]).filter((content) => JSON.stringify(content).includes('machine-b 的 norn 客户端'));

// The record of the resident of fixture f.
const residentOf = (f: Fixture) => f.store.data.topics.find((t) => f.store.residents.has(t.id))!;

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second commit sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.commit();
  await f.commit();
}

// The owner says text in the direct chat, and the resident answers it with reply: the turn ends, so the agent is free again.
async function talk(f: Fixture, messageId: string, text: string, reply: string) {
  await f.send({ messageId, content: text });
  await f.settle();
  await finishTurn(f, refOf(f, residentOf(f)), reply);
}

// The notices that the direct chat got in the main flow because the resident cannot take what waits for it.
const downNoticesOf = (f: Fixture) =>
  f.posted.map((p) => p[2]).filter((content) => JSON.stringify(content).includes('管家没能启动'));

test('a digest for the resident reaches its agent at once, with the frame of digests, or once the agent no longer waits on a request; the same key again changes nothing', async () => {
  const f = residentFixture();
  try {
    const digests = new ApiDigests(f.store.topics, {
      channel,
      judgments: noJudgments,
      topics: f.topics,
      tasks: f.tasks,
    });
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    const t = residentOf(f);
    const ref = refOf(f, t);
    const given = (text: string) => promptsTo(f, ref).filter((prompt) => prompt.includes(text));
    // The turn of the owner message is under way.
    const digest = { topicId: t.id, key: 'k1', text: '群里有人问周报' };
    assert.equal((await digests.give(digest)).created, true);
    await f.settle();
    assert.deepEqual(given('群里有人问周报'), [`${digestLead}\n\n群里有人问周报`]);
    assert.deepEqual(await digests.give(digest), { topicId: t.id, key: 'k1', created: false, pending: 0 });
    // While the agent waits on a request, a digest waits, and its key still counts once.
    f.rt.requests[ref] = [bash];
    f.rt.stream(ref).open(bash.id);
    await f.commit();
    const later = { topicId: t.id, key: 'k2', text: '群里有人催周报' };
    assert.equal((await digests.give(later)).created, true);
    await f.settle();
    assert.deepEqual(await digests.give(later), { topicId: t.id, key: 'k2', created: false, pending: 1 });
    assert.deepEqual(given('群里有人催周报'), []);
    f.rt.requests[ref] = [];
    f.rt.stream(ref).withdraw(bash.id);
    await f.commit();
    await finishTurn(f, ref, '早上好');
    assert.deepEqual(given('群里有人催周报'), [`${digestLead}\n\n群里有人催周报`]);
    assert.equal(given('群里有人问周报').length, 1);
  } finally {
    f.close();
  }
});
test('when the resident cannot start, the direct chat hears once per run of failures that the messages are queued and need not be sent again, and once of a machine that goes offline under it; a restart repeats neither', async () => {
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
    // The session runs, and then the client of its machine goes offline: the chat hears that once, from the machine and not from the
    // resident, and not again for the next message.
    f.rt.down = Object.assign(Error('机器 machine-b 离线：它的 Bridge 客户端没有连上'), { code: 'client_offline' });
    await f.send({ messageId: 'om_4', content: '今天有什么安排' });
    await f.send({ messageId: 'om_5', content: '还有呢' });
    await f.settle();
    await f.waitForNotice();
    await f.tick();
    assert.deepEqual(downNoticesOf(f), [down(startFailure)]);
    assert.equal(machineNoticesOf(f).length, 1);
    const restarted = await f.restart();
    await f.send({ messageId: 'om_6', content: '在线了吗' });
    await f.settle();
    await f.tick();
    assert.equal(restarted.store.data.topics.length, 1);
    assert.deepEqual(
      [downNoticesOf(f).length, machineNoticesOf(f).length],
      [1, 1],
      'Bridge told the owner before it restarted',
    );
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
    // Feishu refused it, so the next failure tells it.
    deps.send = send;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    assert.deepEqual(downNoticesOf(f), [down(startFailure)]);
  } finally {
    f.close();
  }
  // The message that says that the resident cannot start times out, and the next try fails too: the same run of failures, whose notice may
  // have gone out.
  const g = residentFixture();
  try {
    const deps = g.topics.deps;
    const send = deps.send;
    g.fake.fail.launch = Error('启动参数错误');
    deps.send = async () => {
      throw coded('send_timeout', '发送消息超时');
    };
    await g.send({ messageId: 'om_1', content: '早' });
    await g.settle();
    deps.send = send;
    g.clock.now += 10 * 60 * 1000;
    await g.tick();
    assert.deepEqual(downNoticesOf(g), [], 'a message that may have gone out is not sent again');
  } finally {
    g.close();
  }
});
test('a restart while the resident writes its handoff does not lose it: the turn that ends after the restart renews the context, whose agent reads the handoff', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    f.clock.now = localTime(8, 4);
    await f.tick();
    await f.commit();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    f.says(old, '王五在等周报的数据。');
    await f.commit();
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
    changeBinding(f.b, { resident: null }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    await f.settle();
    // The messages that waited lose the reactions that marked them.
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
test('a renew whose new agent cannot start keeps everything that waits for it: once a start works, the new agent reads the handoff, the opening, the notices and the messages of the owner, and the owner was told once', async () => {
  const f = residentFixture();
  try {
    const api = new ApiResident(f.store.topics, { residentSessions: f.topics.residentSessions });
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    f.clock.now = localTime(8, 4);
    await f.tick();
    await f.commit();
    assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
    // The agent writes its handoff, and the agent after it cannot start; a notice and a message of the owner come meanwhile, and each tries
    // the start again.
    f.fake.fail.launch = Error('启动参数错误');
    await finishTurn(f, old, '王五在等周报的数据。');
    await api.answer({ key: 'proposal:1', text: '新需求群「计费改造」建议接手' });
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    for (let i = 0; i < 3; i++) await f.tick();
    // Ten minutes later the start works.
    delete f.fake.fail.launch;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    const read = promptsTo(f, refOf(f, residentOf(f))).join('\n\n');
    const order = ['王五在等周报的数据。', opening, automationNoticeLead, '在吗'].map((text) => read.indexOf(text));
    assert.ok(
      order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
      'the new agent reads the handoff, the opening, the notice and the message, in that order',
    );
    assert.deepEqual(downNoticesOf(f), [down(startFailure)], 'the owner is told once');
    assert.deepEqual(
      f.quotes.filter((q) => q[2] === 'om_2'),
      [],
      'nothing asks the owner to send the message again',
    );
  } finally {
    f.close();
  }
});
test('two runs of failures of one resident session are each told once: a start that works again lets the next run be told', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    // The agent exits and cannot start again, and the owner writes twice.
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_2', content: '今天有什么安排' });
    await f.send({ messageId: 'om_3', content: '还有呢' });
    await f.settle();
    assert.deepEqual(downNoticesOf(f), [down(startFailure)]);
    // Ten minutes later the start works, and the agent answers.
    delete f.fake.fail.launch;
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    await finishTurn(f, refOf(f, residentOf(f)), '下午有会');
    // Later the agent exits and cannot start again; the owner writes twice.
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_4', content: '在吗' });
    await f.send({ messageId: 'om_5', content: '还在吗' });
    await f.settle();
    assert.deepEqual(downNoticesOf(f), [down(startFailure), down(startFailure)]);
  } finally {
    f.close();
  }
});
// Messages as the composition root makes them with the judgment on, over the topics of fixture f, whose tell gives the agent of a topic how
// a draft of it ended.
function judgingMessages(f: Fixture) {
  return new Messages(f.store.messages, {
    tasks: f.tasks,
    topics: f.topics,
    app: f.deps.app,
    owner: () => f.m,
    channel: () => 'fake-chat',
    channelOps: ownerChannel(loose<Call>(async () => ({}))),
    send: async () => 'om_unused',
    judgments: noJudgments,
    judge: { timeoutMs: 60000 },
    updateCard: f.deps.updateCard,
    outbox: new Outbox(path.join(f.store.dir, 'outbox')),
    agentPrefix: () => false,
    routes: noLogins.routes,
  });
}
// A delivery of a draft to the group 产品讨论, as far as Messages.tell reads one.
const deliveryOf = (id: string) =>
  ({
    id,
    target: { sink: 'as-owner', to: { chatId: 'oc_prod', chatName: '产品讨论', chatType: 'group' } },
  }) as Parameters<Messages['tell']>[1];

for (const [change, label] of [
  [(f: Fixture) => (f.b.enabled = false), 'disabled'],
  [(f: Fixture) => changeBinding(f.b, { resident: null }, f.store.data), 'without the resident agent any more'],
] as const)
  test(`the result of a draft of the resident starts no agent once its direct chat is ${label}`, async () => {
    const f = residentFixture();
    try {
      await talk(f, 'om_1', '早', '早上好');
      const resident = residentOf(f);
      change(f);
      await f.topics.residentSessions.bindingChanged(f.b);
      await f.settle();
      f.rt.calls.length = 0;
      await judgingMessages(f).tell(resident.id, deliveryOf('del-1'), 'confirmed');
      await f.tick();
      assert.deepEqual(
        f.rt.calls.filter((c) => c[0] === 'start' || c[0] === 'prompt'),
        [],
        'no agent starts, and none is given the result',
      );
    } finally {
      f.close();
    }
  });

// Holds the start of the resident of fixture f while it places the skills in the workspace that it prepared, until the returned function
// lets it go on.
function holdStart(f: Fixture) {
  let place!: (skills: string[]) => void;
  f.fake.placing = new Promise((resolve) => (place = resolve));
  return () => place([]);
}

// Waits until condition holds, as long as there is work under way for it.
async function until(condition: () => Promise<boolean>) {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw Error('the condition never held');
}

test('a resident whose start opened its session just before Bridge stopped, before the topic recorded it, takes that session after the restart, and its agent gets what waited', async () => {
  const f = residentFixture();
  try {
    // A second message holds the queue of the topic, since Feishu never answers its reaction, so the session that the start opens for the
    // first one is never recorded before Bridge stops.
    const react = f.topics.deps.react;
    f.topics.deps.react = async (a, messageId, emoji) => {
      if (messageId === 'om_2') return new Promise<string>(() => {});
      return react(a, messageId, emoji);
    };
    await f.send({ messageId: 'om_1', content: '早' });
    void f.send({ messageId: 'om_2', content: '在吗' });
    await until(async () => (await f.sessions.list({ open: true })).length > 0);
    f.topics.deps.react = react;
    await f.restart();
    const t = residentOf(f);
    assert.deepEqual(promptsTo(f, refOf(f, t)).join('\n\n'), [opening, '早'].join('\n\n'));
    assert.equal(f.rt.calls.filter((c) => c[0] === 'start').length, 1, 'no other agent starts');
    assert.deepEqual(downNoticesOf(f), []);
  } finally {
    f.close();
  }
});
test('a resident whose chat is disabled while its start runs closes what the start opened, and its agent gets nothing', async () => {
  const f = residentFixture();
  try {
    const go = holdStart(f);
    await f.send({ messageId: 'om_1', content: '早' });
    f.b.enabled = false;
    await f.topics.residentSessions.bindingChanged(f.b);
    go();
    await f.settle();
    assert.deepEqual(promptsOf(f), [], 'the agent that the start opened gets nothing');
    assert.deepEqual(f.rt.agents, [], 'and is closed');
    assert.deepEqual(downNoticesOf(f), []);
  } finally {
    f.close();
  }
});
test('a resident whose binding is removed while its start runs keeps its workspace until the start is over, then closes what the start opened and removes the workspace', async () => {
  const f = residentFixture();
  try {
    // The resident works in a workspace of its own, which goes with it.
    Object.assign(f.project, { workMode: 'isolated', adopted: undefined });
    const go = holdStart(f);
    await f.send({ messageId: 'om_1', content: '早' });
    f.store.data.bindings = f.store.data.bindings.filter((x) => x !== f.b);
    await f.topics.lifecycle.unbind(f.b.id);
    assert.deepEqual(f.dropped, [], 'the workspace that the start prepares stays');
    go();
    await f.settle();
    await f.tick();
    assert.deepEqual(promptsOf(f), [], 'the agent that the start opened gets nothing');
    assert.deepEqual(f.rt.agents, [], 'and is closed');
    assert.equal(f.dropped.length, 1, 'and the workspace goes once the start is over');
  } finally {
    f.close();
  }
});
test('a resident whose configuration changes while its start runs starts again as the new configuration, and only that agent gets what waited', async () => {
  const f = residentFixture();
  try {
    f.store.data.agentConfigs.push({ ...f.config, id: 'c2', name: 'machine-b · Claude Opus', model: 'opus' });
    const go = holdStart(f);
    await f.send({ messageId: 'om_1', content: '早' });
    changeBinding(f.b, { resident: { projectId: 'p', agentConfigId: 'c2' } }, f.store.data);
    await f.topics.residentSessions.bindingChanged(f.b);
    go();
    await f.settle();
    const ref = refOf(f, residentOf(f));
    assert.deepEqual(promptsOf(f).join('\n\n'), [opening, '早'].join('\n\n'), 'one agent gets what waited');
    assert.deepEqual(promptsTo(f, ref).join('\n\n'), [opening, '早'].join('\n\n'));
    assert.equal((f.launched.at(-1)![1] as { model?: string }).model, 'opus', 'and it runs as the new configuration');
    assert.deepEqual(
      f.rt.agents.map((x) => x.ref),
      [ref],
      'the agent of the configuration before is closed',
    );
  } finally {
    f.close();
  }
});
