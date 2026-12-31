import { ownerChannel } from '../capabilities/owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Messages } from './messages.ts';
import { Outbox } from './outbox.ts';
import type { Call } from '../machines/operations.ts';
import type { Topic } from '../topics/contracts.ts';
import {
  assert,
  commandsOf,
  cotLog,
  loose,
  promptsTo,
  readyTopic,
  refOf,
  residentFixture,
  taskView,
  type TopicFixture,
  noLogins,
} from '../testing/fixtures.ts';
test('what the agent attaches and drafts through norn message lands in the same task as the conversation', async () => {
  const f = await readyTopic();
  try {
    const owner = f.m,
      call = loose<Call>(async (_m, method) =>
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
    const messages = new Messages(f.store.messages, {
      tasks: f.tasks,
      topics: f.topics,
      app: f.deps.app,
      owner: () => owner,
      channel: () => 'fake-chat',
      channelOps: ownerChannel(call),
      send: async () => 'om_unused',
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      agentPrefix: () => false,
      routes: noLogins.routes,
    });
    await commandsOf(f, [messages]).run(f.m, 'messages', 'attach', { agent: 'a1', messageId: 'om_x' });
    assert.equal(f.tasks.list().length, 1);
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1', 'fake-chat:om_x'],
    );
  } finally {
    f.close();
  }
});
// Messages as the composition root makes them, over the topics of fixture f.
function messagesFor(f: TopicFixture) {
  return new Messages(f.store.messages, {
    tasks: f.tasks,
    topics: f.topics,
    app: f.deps.app,
    owner: () => f.m,
    channel: () => 'fake-chat',
    channelOps: ownerChannel(loose<Call>(async () => ({}))),
    send: async () => 'om_unused',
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
    key: randomUUID(),
    body: { text: '正文', mentions: [] },
    target: { sink: 'as-owner', to: { chatId: 'oc_prod', chatName: '产品讨论', chatType: 'group' } },
    error: null,
  }) as Parameters<Messages['tell']>[1];
const told = (how: string) => `[Bridge] 你起草发到「产品讨论」的消息：${how}`;
// The agent ref is in a turn, as its runtime lists it.
async function startTurn(f: TopicFixture, ref: string) {
  const agent = f.agentOf(ref);
  f.rt.stream(agent.ref).terminalTurn();
  await f.commit();
}
// The agent ref ends its turn without a reply, which is over once two polls in a row list it so.
async function endTurnWithoutReply(f: TopicFixture, ref: string) {
  f.endTurn(ref);
  await f.commit();
  await f.commit();
}
// A topic of fixture f whose first message was answered, so that its agent is free for what Bridge tells it.
async function freeTopic(f: TopicFixture, content: string): Promise<[Topic, string]> {
  await f.send({ messageId: 'om_1', content });
  await f.settle();
  const [topic] = f.store.data.topics;
  const ref = refOf(f, topic);
  await startTurn(f, ref);
  await endTurnWithoutReply(f, ref);
  return [topic, ref];
}
test('draft results reach both a normal topic and a resident session without digest framing', async () => {
  // Normal work topic: the draft result is delivered when the agent is free, with no digest lead. That Bridge handed it over tells the
  // owner nothing to do, so the thread says nothing of it, and the turn, which answers no message of the thread, has no COT.
  const work = residentFixture({});
  try {
    const [topic, ref] = await freeTopic(work, '起草一条回复');
    work.replies.length = 0;
    work.api.length = 0;
    await messagesFor(work).tell(topic.id, deliveryOf('del-work-1'), 'confirmed');
    await work.commit();
    const prompt = promptsTo(work, ref).at(-1)!;
    assert.equal(prompt, told('所有者确认后发出了'));
    assert.ok(!prompt.includes('以下是助手整理的飞书消息摘要'));
    await startTurn(work, ref);
    assert.deepEqual(work.replies, []);
    assert.deepEqual(cotLog(work), []);
  } finally {
    work.close();
  }
  // Resident session: the draft result is an input of the resident's session, delivered without digest framing.
  const resident = residentFixture();
  try {
    const [session, ref] = await freeTopic(resident, '起草一条回复');
    await messagesFor(resident).tell(session.id, deliveryOf('del-resident-1'), 'edited');
    await resident.commit();
    const prompt = promptsTo(resident, ref).at(-1)!;
    assert.equal(prompt, told('所有者改过后发出了'));
    assert.ok(!prompt.includes('以下是助手整理的飞书消息摘要'));
  } finally {
    resident.close();
  }
});
test('draft results still reach an open topic after its task ended, dedupe after delivery, and skip digest framing', async () => {
  const work = residentFixture({});
  try {
    const [topic, ref] = await freeTopic(work, '起草一条回复');
    const taskId = work.topics.task(topic);
    work.tasks.end(taskId, 'achieved', '已完成');
    assert.equal(work.tasks.get(taskId).state, 'achieved');
    const messages = messagesFor(work);
    const delivery = deliveryOf('del-ended-1');
    await messages.tell(topic.id, delivery, 'confirmed');
    await work.commit();
    assert.equal(promptsTo(work, ref).length, 2);
    assert.equal(promptsTo(work, ref)[1], told('所有者确认后发出了'));
    assert.ok(!promptsTo(work, ref)[1].includes('以下是助手整理的飞书消息摘要'));
    assert.equal(work.tasks.get(taskId).state, 'achieved', 'ended task is not reopened');
    work.replies.length = 0;
    await startTurn(work, ref);
    assert.deepEqual(work.replies, [], 'the thread says nothing of the hand-over');
    // Telling the exact same draft outcome again after delivery is deduped and not queued again.
    await endTurnWithoutReply(work, ref);
    await messages.tell(topic.id, delivery, 'confirmed');
    await work.commit();
    assert.equal(promptsTo(work, ref).length, 2);
  } finally {
    work.close();
  }
});
test('a topic whose session closed is not started again for a draft result', async () => {
  const work = residentFixture({});
  try {
    const [topic] = await freeTopic(work, '起草一条回复');
    const messages = messagesFor(work);
    await work.sessions.close(topic.session!);
    await work.settle();
    assert.equal(topic.state, 'closed');
    work.rt.calls.length = 0;
    await messages.tell(topic.id, deliveryOf('del-closed-1'), 'confirmed');
    await work.commit();
    assert.deepEqual(
      work.rt.calls.filter((c) => ['start', 'prompt'].includes(c[0])),
      [],
    );
    assert.equal(topic.state, 'closed');
  } finally {
    work.close();
  }
});
test('draft results and other things for a busy agent each reach it at once, in arrival order, none of them dropped or given twice', async () => {
  const work = residentFixture({});
  try {
    const [topic, ref] = await freeTopic(work, '跟进需求');
    const messages = messagesFor(work);
    await startTurn(work, ref);
    const before = promptsTo(work, ref).length;
    // A draft result, two digests and another draft result come while the agent works, then twelve more draft results, more than the
    // ten that the queue of before the session layer kept.
    await messages.tell(topic.id, deliveryOf('d1'), 'confirmed');
    await work.topics.tell(topic, { id: 'digest:1', text: '张三：收到，我们按这个改' }, { digest: true });
    await work.topics.tell(topic, { id: 'digest:2', text: '李四：补充一下接口字段' }, { digest: true });
    await messages.tell(topic.id, deliveryOf('d2'), 'dropped');
    for (let i = 1; i <= 12; i++) await messages.tell(topic.id, deliveryOf(`ov-${i}`), 'edited');
    await work.commit();
    const expected = [
      told('所有者确认后发出了'),
      '张三：收到，我们按这个改',
      '李四：补充一下接口字段',
      told('所有者没有发'),
      ...Array.from({ length: 12 }, () => told('所有者改过后发出了')),
    ];
    assert.deepEqual(promptsTo(work, ref).slice(before), expected);
    await endTurnWithoutReply(work, ref);
    assert.deepEqual(promptsTo(work, ref).slice(before), expected);
  } finally {
    work.close();
  }
});
