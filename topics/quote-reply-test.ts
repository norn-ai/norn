import test from 'node:test';
import { assert, promptsOf, threadMessage, topicFixture, type TopicOptions } from '../testing/fixtures.ts';
// A group chat where people talk in the main flow and answer each other by quoting, without opening Feishu threads. A quote reply has the
// root of its chain as rootId, the message it quotes as replyToMessageId, and no threadId.
function chatFixture(options: TopicOptions = {}) {
  const f = topicFixture({ now: () => 4100, ...options });
  f.thread.members = [
    { openId: 'ou_zhang', name: '张三' },
    { openId: 'ou_li', name: '李四' },
  ];
  return f;
}
const quoteReply = { messageId: 'om_c', rootId: 'om_a', replyToMessageId: 'om_b', createTime: 4000, content: '看看' };
test('a quote reply that is not in a Feishu thread opens a topic at the message itself and not at the root of its chain, so that the replies and the COT go under it', async () => {
  const f = chatFixture();
  try {
    await f.send(quoteReply);
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    assert.equal(f.store.data.topics[0].rootId, 'om_c');
    assert.equal(f.store.data.topics[0].messageIds[0], 'om_c');
    assert.equal(
      f.store.data.topics.some((t) => t.rootId === 'om_a'),
      false,
    );
  } finally {
    f.close();
  }
});
test('a quote reply of the topic’s own root or of a message quoting it, outside the Feishu thread, goes on in that topic; a message in the Feishu thread does too', async () => {
  const f = chatFixture();
  try {
    await f.send({ messageId: 'om_1', content: '先看下登录页' });
    await f.settle();
    // Quoting the root of the topic: the root of the chain is the topic's root.
    await f.send({ messageId: 'om_2', rootId: 'om_1', replyToMessageId: 'om_1', content: '补充一点' });
    await f.settle();
    // Quoting a message of the chain: the quoted message is the root of the topic, while the chain's root is further back.
    await f.send({ messageId: 'om_3', rootId: 'om_zero', replyToMessageId: 'om_1', content: '再补充一点' });
    await f.settle();
    // In the Feishu thread of the topic.
    await f.send({ messageId: 'om_4', rootId: 'om_1', threadId: 'omt_1', content: '线程里的话' });
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    assert.deepEqual(f.store.data.topics[0].messageIds, ['om_1', 'om_2', 'om_3', 'om_4']);
  } finally {
    f.close();
  }
});
test('a message in a Feishu thread keeps the root of the thread and reads the thread, and a message at the top of the chat is a root of its own that reads nothing', async () => {
  const f = chatFixture();
  f.thread.messages = [threadMessage('om_root', 1000, 'zhang', '登录页白屏了')];
  try {
    await f.send({ messageId: 'om_at', rootId: 'om_root', threadId: 'omt_1', content: '看下' });
    await f.settle();
    await f.send({ messageId: 'om_top2', content: '另起一件事' });
    await f.settle();
    assert.deepEqual(
      f.store.data.topics.map((t) => t.rootId),
      ['om_root', 'om_top2'],
    );
    assert.match(promptsOf(f)[0], /\[张三（群成员）\] 登录页白屏了/);
  } finally {
    f.close();
  }
});
test('/stop and /adopt as a quote reply that no topic holds are top-level commands of the chat, and in a topic’s own chain they are messages to its agent', async () => {
  const f = chatFixture();
  try {
    await f.send({ ...quoteReply, content: '/stop' });
    await f.settle();
    assert.equal(f.store.data.topics.length, 0);
    assert.equal(
      f.replies.some(([, , root, card]) => root === 'om_c' && JSON.stringify(card).includes('/stop')),
      true,
    );
    await f.send({ messageId: 'om_1', content: '开始' });
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', replyToMessageId: 'om_1', content: '/compact' });
    await f.settle();
    // The agent works on the first message of the topic: a message that starts with / may be one of its commands, which it gets once the
    // turn is over.
    f.endTurn('a1');
    await f.commit();
    assert.equal(f.store.data.topics.length, 1);
    assert.equal(promptsOf(f).at(-1), '/compact');
  } finally {
    f.close();
  }
});
