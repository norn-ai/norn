import test from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { AgentTasks } from './agent-tasks.ts';
import {
  allowed,
  agentHistoryOf,
  askFixture,
  assert,
  noRuns,
  noSessions,
  noAsks,
  notice,
  waitingOf,
} from '../testing/fixtures.ts';
// norn task ask --topic, widened so that an agent of the owner's direct chat may send one message into a topic it did not ask (see
// AgentTasks.messagingTopic): who may send, which targets, how the target reads it, and how the one reply or failure that answers it comes
// back. askFixture gives f.t a topic of a group chat and an asked topic b in another group chat; the tests below also open a topic of the
// fixture's p2p chat ('dm'), which is the only chat this widened form may send from.
async function p2pSender(f: Awaited<ReturnType<typeof askFixture>>) {
  const dm = f.store.data.bindings.find((x) => x.id === 'dm')!;
  await f.topics.handle(allowed, dm, {
    senderType: 'user',
    senderId: 'ou_user',
    chatId: 'oc_dm',
    rawContentType: 'text',
    messageId: 'om_dm1',
    content: '帮我跟一下评审的事',
  } as NormalizedMessage);
  const sender = f.store.data.topics.find((t) => t.bindingId === 'dm')!;
  await f.topics.queue(sender, async () => {});
  return sender;
}
test("an agent of the p2p chat may send one message into a live topic it did not ask: the target gets it tagged with the sender topic's title, the bot posts it in the thread, and the one reply that answers it is handed back once, not later ones", async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const sender = await p2pSender(f);
    f.replies.length = 0;
    const answer = await f.api.call(f.m, 'continue', { agent: sender.agent, topic: b.id, text: '先看一下登录的测试' });
    await f.topics.queue(b, async () => {});
    assert.deepEqual([answer.topicId, 'chat' in answer && answer.chat, answer.title], [b.id, '评审群', '评审 MR']);
    assert.deepEqual(
      f.replies.map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', notice('Agent：先看一下登录的测试')]],
    );
    assert.equal(f.prompts(b.agent).at(-1), `[来自话题「${sender.title}」的 Agent] 先看一下登录的测试`);
    await f.says(b, 1, '看完了，没问题');
    assert.deepEqual(
      sender.handbacks!.map((x) => x.text),
      [`[Bridge] 你在「评审群」问的话题「评审 MR」（话题 ID ${b.id}）回复了：\n看完了，没问题`],
    );
    // A second reply of b, which answers nothing of sender's, is not handed back a second time: sender is owed only the one reply.
    sender.handbacks = [];
    await f.says(b, 2, '又看了一遍，还是没问题');
    assert.deepEqual(sender.handbacks, []);
  } finally {
    f.close();
  }
});
test('a failure that keeps the message of the p2p chat from the target is handed back to the sender, once', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const sender = await p2pSender(f);
    f.topics.reply = async () => {
      throw Error('机器人不在群里');
    };
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: sender.agent, topic: b.id, text: '继续' }),
      /机器人未能在这个话题里发消息：机器人不在群里/,
    );
    assert.deepEqual(sender.handbacks, undefined, 'nothing was posted, so nothing was sent to the target either');
  } finally {
    f.close();
  }
});
test('norn task ask --topic refuses a target that is the caller itself and a resident session, even from the p2p chat', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const sender = await p2pSender(f);
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: sender.agent, topic: sender.id, text: '自己问自己' }),
      /不能把消息发给自己所在的话题/,
    );
    b.resident = { posted: [] };
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: sender.agent, topic: b.id, text: '找常驻的' }),
      /常驻 Agent 的会话不能作为目标/,
    );
  } finally {
    f.close();
  }
});
test('norn task ask --topic refuses an agent of a background ask or of an automation run that did not ask, with the risk worded for sending rather than for agents and history; the agent of a background ask messages no topic yet', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    // Two asks in the background: the agent of the first, a3, did not ask the second.
    const first = await f.ask({ chat: undefined, title: '后台的事' });
    const second = await f.ask({ chat: undefined, title: '另一件后台的事' });
    await f.settle();
    assert.deepEqual(
      [(await f.sessions.get(first.topicId)).status, (await f.sessions.get(second.topicId)).status],
      ['working', 'working'],
    );
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: 'a3', topic: second.topicId, text: '转手' }),
      /后台会话里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: 'a3', topic: b.id, text: '转手' }),
      /后台会话里的 Agent 现在不能开飞书话题，也不能在聊天里提请求/,
    );
    // An agent that no topic holds, but that a schedule run occupies, is refused the same way, under the same gate that agents and
    // history use (see AgentHistory.allowCaller), wired here with an owner lookup of its own so that no real run has to be set up.
    const api2 = new AgentTasks(f.store, {
      topics: f.topics,
      lifecycle: f.topics.lifecycle,
      adoption: f.topics.adoption,
      handovers: f.topics.handovers,
      tasks: f.tasks,
      history: agentHistoryOf(f, {
        ownerOf: (machineId, ref) =>
          ref === 'sched-ref' ? { kind: 'schedule-run', scheduleId: 's', run: 1 } : f.topics.ownerOf(machineId, ref),
      }),
      waiting: waitingOf(f),
      runs: noRuns,
      sessions: noSessions,
      asks: noAsks,
      ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
      app: (id) => f.topics.app(id),
      online: f.deps.online,
      send: async () => 'om',
    });
    await assert.rejects(
      api2.call(f.m, 'continue', { agent: 'sched-ref', topic: b.id, text: '转手' }),
      /自动化任务运行里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
  } finally {
    f.close();
  }
});
