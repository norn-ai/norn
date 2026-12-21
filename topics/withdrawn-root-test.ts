import test from 'node:test';
import { assert, cotPath, readyTopic, starts, topicFixture } from '../testing/fixtures.ts';
import { topicConsumer } from './topics.ts';
import type { ApiRequest } from '../testing/fixtures.ts';
// A root message that Feishu already withdrew by the time Bridge tries to use it: creating a COT under it, or replying under it, is
// refused. These two tests cover the two places Bridge learns of the withdrawal (see docs/topics.md, "话题什么时候结束"): while opening
// the COT of the first message, and later, while posting the agent's final reply, which is the path @larksuite/channel would otherwise
// answer by falling back to a plain top-level message in the chat.
const withdrawnCotError = () =>
  Object.assign(
    Error(
      '飞书接口错误 10011：The message was withdrawn, ext=origin_message_id cannot be a recalled message when reply_in_thread=true',
    ),
    { code: 10011 },
  );
const withdrawnReplyError = () =>
  Object.assign(Error('飞书接口错误 230011：The message was withdrawn.'), { code: 230011 });
test('a root message withdrawn before its COT can be created ends the topic as abandoned, closes its agent and posts nothing', async () => {
  const f = topicFixture();
  try {
    const request = f.topics.deps.request;
    f.topics.deps.request = async (a, o: ApiRequest) => {
      if (o.method === 'POST' && o.url === cotPath) throw withdrawnCotError();
      return request(a, o);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    assert.equal(t.state, 'closed');
    assert.equal(t.error, '发起的消息已撤回');
    // The agent that was started for the topic is closed, not left running on a task nobody can see the answer to.
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [['close', { agent: 'a1' }]],
    );
    // Nothing went out: no reply into a thread, no quote or plain message in the chat's main flow.
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.quotes, []);
    assert.deepEqual(f.posted, []);
  } finally {
    f.close();
  }
});
test("a root message withdrawn only discovered while posting the agent's final reply still ends the topic as abandoned, closes its agent and does not fall back to a plain message in the chat", async () => {
  const f = await readyTopic();
  try {
    f.topics.deps.reply = async () => {
      throw withdrawnReplyError();
    };
    f.endTurn('a1', '改好了');
    await f.commit();
    assert.equal(f.t.state, 'closed');
    assert.equal(f.t.error, '发起的消息已撤回');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [['close', { agent: 'a1' }]],
    );
    // The failed reply never falls back to a plain top-level message, and no other reply or quote went out either.
    assert.deepEqual(f.posted, []);
    assert.deepEqual(f.quotes, []);
  } finally {
    f.close();
  }
});
test('a topic whose root message was withdrawn never starts again: what another session hands it is dropped, and so is a message in its thread', async () => {
  const f = await readyTopic();
  try {
    f.topics.deps.reply = async () => {
      throw withdrawnReplyError();
    };
    f.endTurn('a1', '改好了');
    await f.commit();
    // How a topic that the agent opened went, which reaches the topic as what another session hands it (see Topics.handOff).
    const handed = await f.topics.handOff(
      { external: topicConsumer(f.t.id) },
      {
        input: { id: 'relay:9', text: '[Bridge] 会话「修登录」（ID t2）结束了' },
        line: '已把话题「修登录」的进展交给 Agent',
      },
    );
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还在吗' });
    await f.settle();
    assert.equal(handed, false, 'the agent of the topic gets nothing');
    assert.deepEqual(starts(f), [], 'no agent starts for the topic');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [],
    );
  } finally {
    f.close();
  }
});
test('a normal final reply, with nothing withdrawn, still goes into the topic thread as a card and leaves the topic open', async () => {
  const f = await readyTopic();
  try {
    f.endTurn('a1', '改好了');
    await f.commit();
    // The topic keeps working: only the turn's COT ends, the agent's reply went into the thread, and nobody closed the agent.
    assert.equal(f.t.state, 'open');
    assert.equal(f.t.error, '');
    assert.equal(f.replies.length, 1);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [],
    );
  } finally {
    f.close();
  }
});
