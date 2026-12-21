import { ownerChannel } from '../capabilities/owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { Messages } from './messages.ts';
import { Judgments } from './draft-judgments.ts';
import { Outbox } from './outbox.ts';
import type { Call } from '../machines/operations.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  assert,
  commandsOf,
  cotLog,
  loose,
  noJudgments,
  promptsTo,
  readyTopic,
  refOf,
  residentFixture,
  route,
  taskView,
  type TopicFixture,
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
      judgments: noJudgments,
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      prefix: false,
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
test('the record of a draft that the judgment sent from a group topic goes to the owner direct chat, not the thread, and a reply to it there, bound or not, goes to that topic', async () => {
  const f = await readyTopic();
  try {
    const chat = { chatId: 'oc_prod', chatName: '产品讨论', chatType: 'group' };
    const messages = new Messages(f.store.messages, {
      tasks: f.tasks,
      topics: f.topics,
      app: f.deps.app,
      owner: () => f.m,
      channel: () => 'fake-chat',
      channelOps: ownerChannel(loose<Call>(async (_m, method) => (method === 'ownerChat' ? chat : {}))),
      send: f.deps.send,
      judgments: new Judgments(':memory:'),
      judge: { timeoutMs: 60000 },
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      prefix: false,
    });
    const commands = commandsOf(f, [messages]);
    // The agent of the topic drafts text, the judgment sends it, and the message id of the record card is returned.
    const sendDirectly = async (text: string) => {
      const answer = await commands.run(f.m, 'messages', 'send', { agent: 'a1', chatId: 'oc_prod', text });
      const id = (answer as { delivery: { id: string } }).delivery.id;
      await messages.judge(id, { send: true, reason: '这类通知所有者一直原样发出', dryRun: false });
      for (let i = 0; i < 4; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await f.tasks.settled();
      }
      return f.store.messages.cards.primary(f.t.id, id)!;
    };
    const reply = (messageId: string, card: string, content: string, chatId = 'oc_owner') =>
      ({
        senderType: 'user',
        senderId: 'ou_user',
        chatId,
        chatType: 'p2p',
        rawContentType: 'text',
        messageId,
        rootId: card,
        replyToMessageId: card,
        content,
      }) as NormalizedMessage;
    const inThread = () => JSON.stringify(f.replies);

    // The app has no binding of a direct chat: the record goes to its owner by open_id.
    const unboundCard = await sendDirectly('周报已更新');
    assert.deepEqual(
      f.posted.map(([appId, chatId]) => [appId, chatId]),
      [['a', 'ou_user']],
    );
    assert.ok(JSON.stringify(f.posted[0][2]).includes('已直接发给 产品讨论'));
    assert.equal(inThread().includes('周报已更新'), false);
    assert.equal(inThread().includes('已直接发给'), false);
    assert.equal(f.topics.handleUnbound(allowed, reply('om_2', unboundCard, '这条以后先问我')), true);
    await f.settle();
    assert.ok(f.t.messageIds.includes('om_2'));

    // With a bound direct chat of the app, the record goes there, and a reply in it goes to the topic rather than opening one.
    const dm: Binding = { ...route, id: 'dm', chatId: 'oc_dm', chatType: 'p2p' };
    f.store.data.bindings.push(dm);
    const boundCard = await sendDirectly('周报已发出');
    assert.deepEqual(f.posted.at(-1)!.slice(0, 2), ['a', 'oc_dm']);
    assert.equal(inThread().includes('周报已发出'), false);
    await f.topics.handle(allowed, dm, reply('om_3', boundCard, '这条也该先问我', 'oc_dm'));
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    assert.ok(f.t.messageIds.includes('om_3'));
  } finally {
    f.close();
  }
});
// Messages as the composition root makes them with the judgment on, over the topics of fixture f.
function judgingMessages(f: TopicFixture) {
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
    prefix: false,
  });
}
// A delivery of a draft to the group 产品讨论, as far as Messages.tell reads one.
const deliveryOf = (id: string) =>
  ({
    id,
    target: { sink: 'as-owner', to: { chatId: 'oc_prod', chatName: '产品讨论', chatType: 'group' } },
  }) as Parameters<Messages['tell']>[1];
const told = (how: string) => `[Bridge] 你起草发到「产品讨论」的消息：${how}`;
// The agent ref is in a turn, as its runtime lists it.
async function startTurn(f: TopicFixture, ref: string) {
  const agent = f.agentOf(ref);
  Object.assign(agent, { status: 'working', stateSeq: agent.stateSeq + 1 });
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
  // Normal work topic: draft result is delivered when the agent is free, with no digest lead and with a draft-result thread notice.
  const work = residentFixture({});
  try {
    const [topic, ref] = await freeTopic(work, '起草一条回复');
    // What the bot posts in the thread from now on, as [message id, content], to tell which message the COT of the turn opens under.
    const posted: [string, string][] = [];
    const reply = work.topics.deps.reply;
    work.topics.deps.reply = async (...args) => {
      const id = await reply(...args);
      posted.push([id, JSON.stringify(args[3])]);
      return id;
    };
    await judgingMessages(work).tell(topic.id, deliveryOf('del-work-1'), 'confirmed');
    await work.commit();
    const prompt = promptsTo(work, ref).at(-1)!;
    assert.equal(prompt, told('所有者确认后发出了'));
    assert.ok(!prompt.includes('以下是助手整理的飞书消息摘要'));
    await startTurn(work, ref);
    const lastReplyCard = JSON.stringify(work.replies.at(-1)?.[3]);
    assert.ok(lastReplyCard.includes('已把草稿的处理结果交给 Agent'));
    assert.ok(!lastReplyCard.includes('新消息摘要'));
    const [line] = posted.find(([, content]) => content.includes('已把草稿的处理结果交给 Agent'))!;
    assert.deepEqual(
      cotLog(work)
        .filter((c) => c[0] === 'create')
        .at(-1),
      ['create', line],
    );
  } finally {
    work.close();
  }
  // Resident session: the draft result is an input of the resident's session, delivered without digest framing.
  const resident = residentFixture();
  try {
    const [session, ref] = await freeTopic(resident, '起草一条回复');
    await judgingMessages(resident).tell(session.id, deliveryOf('del-resident-1'), 'judge');
    await resident.commit();
    const prompt = promptsTo(resident, ref).at(-1)!;
    assert.equal(prompt, told('助手判断后直接发出了'));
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
    const messages = judgingMessages(work);
    const delivery = deliveryOf('del-ended-1');
    await messages.tell(topic.id, delivery, 'confirmed');
    await work.commit();
    assert.equal(promptsTo(work, ref).length, 2);
    assert.equal(promptsTo(work, ref)[1], told('所有者确认后发出了'));
    assert.ok(!promptsTo(work, ref)[1].includes('以下是助手整理的飞书消息摘要'));
    assert.equal(work.tasks.get(taskId).state, 'achieved', 'ended task is not reopened');
    await startTurn(work, ref);
    const lastReplyCard = JSON.stringify(work.replies.at(-1)?.[3]);
    assert.ok(lastReplyCard.includes('已把草稿的处理结果交给 Agent'));
    assert.ok(!lastReplyCard.includes('新消息摘要'));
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
    const messages = judgingMessages(work);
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
test('draft results and other things that wait for a busy agent are all given to it once it is free, in arrival order, none of them dropped', async () => {
  const work = residentFixture({});
  try {
    const [topic, ref] = await freeTopic(work, '跟进需求');
    const messages = judgingMessages(work);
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
    assert.equal(promptsTo(work, ref).length, before, 'nothing is given to a busy agent');
    await endTurnWithoutReply(work, ref);
    const given = promptsTo(work, ref).slice(before).join('\n\n');
    const expected = [
      told('所有者确认后发出了'),
      '张三：收到，我们按这个改',
      '李四：补充一下接口字段',
      told('所有者没有发'),
      ...Array.from({ length: 12 }, () => told('所有者改过后发出了')),
    ];
    assert.equal(given, expected.join('\n\n'));
  } finally {
    work.close();
  }
});
