import test from 'node:test';
import { ownerLookup } from '../sessions/owners.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  agentHistoryOf,
  agentTasksOf,
  askFixture,
  assert,
  notice,
  promptsTo,
  refOf,
} from '../testing/fixtures.ts';
// norn task ask --topic, widened so that an agent of the owner's direct chat may send one message into a topic it did not ask (see
// AgentTasks.messagingTopic): who may send, which targets, how the target reads it, and how the one reply or failure that answers it comes
// back. askFixture gives f.t a topic of a group chat and an asked topic b in another group chat; the tests below also open a topic of the
// fixture's p2p chat ('dm'), which is the only chat this widened form may send from.
// The topics read who holds an agent from their own copy of the dependencies, to which the fixture of the asks does not give the agents of
// the background asks (it changes f.deps), so that no agent of a background ask is known as one. This gives the topics the lookup that
// knows them.
function holdAsksToo(f: Awaited<ReturnType<typeof askFixture>>) {
  f.topics.deps.ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => f.asks.holding(machineId, ref),
  ]);
}
// The agent ref works through the turn that it is in and ends it without a reply, so that what waited for it is handed to it.
async function finishTurn(f: Awaited<ReturnType<typeof askFixture>>, ref: string) {
  const agent = f.agentOf(ref);
  Object.assign(agent, { status: 'working', stateSeq: agent.stateSeq + 1 });
  await f.poll();
  f.endTurn(ref);
  await f.poll();
  await f.poll();
}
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
  await f.settle();
  return sender;
}
test("an agent of the p2p chat may send one message into a live topic it did not ask: the target gets it tagged with the sender topic's title, the bot posts it in the thread, and the one reply that answers it is handed back once, not later ones", async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const sender = await p2pSender(f);
    await finishTurn(f, refOf(f, b));
    f.replies.length = 0;
    const answer = await f.api.call(f.m, 'continue', {
      agent: refOf(f, sender),
      topic: b.id,
      text: '先看一下登录的测试',
    });
    await f.settle();
    assert.deepEqual([answer.topicId, 'chat' in answer && answer.chat, answer.title], [b.id, '评审群', '评审 MR']);
    assert.deepEqual(
      f.replies.map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', notice('Agent：先看一下登录的测试')]],
    );
    assert.equal(promptsTo(f, refOf(f, b)).at(-1), `[来自话题「${sender.title}」的 Agent] 先看一下登录的测试`);
    f.says(refOf(f, b), '看完了，没问题');
    await f.poll();
    await finishTurn(f, refOf(f, b));
    // The sender is working on its own first message, and gets the reply once that turn is over.
    await finishTurn(f, refOf(f, sender));
    const handedBack = `[Bridge] 会话「评审 MR」（ID ${b.session}）回复了：\n看完了，没问题`;
    assert.deepEqual(
      promptsTo(f, refOf(f, sender)).filter((p) => p.includes('回复了')),
      [handedBack],
    );
    // A second reply of b, in a turn of its own, which answers nothing of sender's, is not handed back: sender gets only what came of its
    // message.
    f.says(refOf(f, b), '又看了一遍，还是没问题');
    await f.poll();
    await finishTurn(f, refOf(f, b));
    assert.deepEqual(
      promptsTo(f, refOf(f, sender)).filter((p) => p.includes('回复了')),
      [handedBack],
    );
  } finally {
    f.close();
  }
});
test('a message of the p2p chat that the bot cannot post into the thread of the target is refused, and neither reaches the target nor comes back to the sender', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const sender = await p2pSender(f);
    f.topics.deps.reply = async () => {
      throw Error('机器人不在群里');
    };
    f.rt.calls.length = 0;
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: refOf(f, sender), topic: b.id, text: '继续' }),
      /机器人未能在这个话题里发消息：机器人不在群里/,
    );
    await f.settle();
    assert.deepEqual(promptsTo(f, refOf(f, b)), [], 'nothing was posted, so nothing was sent to the target either');
    assert.deepEqual(promptsTo(f, refOf(f, sender)), []);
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
      f.api.call(f.m, 'continue', { agent: refOf(f, sender), topic: sender.id, text: '自己问自己' }),
      /不能把消息发给自己所在的话题/,
    );
    b.resident = { posted: [] };
    await assert.rejects(
      f.api.call(f.m, 'continue', { agent: refOf(f, sender), topic: b.id, text: '找常驻的' }),
      /常驻 Agent 的会话不能作为目标/,
    );
  } finally {
    f.close();
  }
});
test('norn task ask --topic refuses an agent of a background ask or of an automation run that did not ask, with the risk worded for sending rather than for agents and history; the agent of a background ask may not message a topic that it did not ask either', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    // Two asks in the background: the agent of the first, a3, did not ask the second.
    holdAsksToo(f);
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
      /后台会话里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
    // An agent that no topic holds, but that a schedule run occupies, is refused the same way, under the same gate that agents and
    // history use (see AgentHistory.allowCaller), wired here with an owner lookup of its own so that no real run has to be set up.
    const api2 = agentTasksOf(f, async () => 'om', {
      history: agentHistoryOf(f, {
        ownerOf: (machineId, ref) =>
          ref === 'sched-ref'
            ? { kind: 'schedule-run', scheduleId: 's', run: 1 }
            : f.topics.deps.ownerOf(machineId, ref),
      }),
    });
    await assert.rejects(
      api2.call(f.m, 'continue', { agent: 'sched-ref', topic: b.id, text: '转手' }),
      /自动化任务运行里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
  } finally {
    f.close();
  }
});
