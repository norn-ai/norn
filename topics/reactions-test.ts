import test from 'node:test';
import { Store } from '../server/storage.ts';
import { agentNameOf } from './agent-name.ts';
import { assert, bash, coded, cotLog, later, notice, readyTopic, topicFixture } from '../testing/fixtures.ts';
const onDisk = (f: { dir: string }) => new Store(f.dir).data.topics[0].reactions;
const messagesReacted = (f: { dir: string }) => onDisk(f).map((r) => r.messageId);
test('every message a topic accepts gets a OneSecond reaction at once, even while an earlier message is still starting the agent; the first one prompted trades it for its COT; no start notice is sent', async () => {
  const f = topicFixture();
  try {
    let during;
    f.rt.on.start = async (params, run) => {
      await later(20);
      during = f.reacted.map((r) => r[1]);
      return run(params);
    };
    await Promise.all([
      f.send({ messageId: 'om_1', content: 'one' }),
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' }),
    ]);
    await f.settle();
    assert.deepEqual(during, ['om_1', 'om_2']);
    assert.deepEqual(f.reacted, [
      ['a', 'om_1', 'OneSecond'],
      ['a', 'om_2', 'OneSecond'],
    ]);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.deepEqual(messagesReacted(f), ['om_2']);
    assert.deepEqual(
      cotLog(f).filter((c) => c[0] === 'create'),
      [['create', 'om_1']],
    );
    // A message that the topic saw already gets no second reaction.
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.equal(f.reacted.length, 2);
  } finally {
    f.close();
  }
});
test('a reaction is recorded on disk with the message and the reaction that Feishu gave, before the message reaches the agent', async () => {
  const f = topicFixture({ cot: false });
  try {
    let before;
    f.rt.on.prompt = (params, run) => {
      before = onDisk(f);
      return run(params);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.deepEqual(before, [{ messageId: 'om_1', reactionId: 'r_om_1' }]);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_1', reactionId: 'r_om_1' }]);
    assert.deepEqual(f.unreacted, []);
  } finally {
    f.close();
  }
});
test('the reactions of a turn go when the turn ends, not while the agent still works; a message that waits for the agent keeps its reaction', async () => {
  const f = await readyTopic({ cot: false });
  try {
    // A message typed into the turn under way ends with that turn.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    f.says('a1', '在做了');
    await f.commit();
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(messagesReacted(f), ['om_1', 'om_2']);
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.deepEqual(f.unreacted.map((r) => r[1]).sort(), ['om_1', 'om_2']);
    assert.deepEqual(onDisk(f), []);
    // A message that waits because the agent is blocked in its terminal keeps its reaction until the agent is free for it.
    Object.assign(f.agentOf('a1'), { status: 'blocked', stateSeq: 20 });
    await f.commit();
    await f.commit();
    f.unreacted.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.settle();
    await f.commit();
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(messagesReacted(f), ['om_3']);
  } finally {
    f.close();
  }
});
test('a prompted message keeps its reaction while its agent reports idle but still waits for the answer to a request, and loses it once the agent is idle with no request left', async () => {
  const f = await readyTopic({ cot: false });
  try {
    const agent = f.agentOf('a1');
    f.rt.requests['a1'] = [bash];
    Object.assign(agent, { status: 'idle', requestIds: [1], stateSeq: agent.stateSeq + 1 });
    await f.commit();
    await f.commit();
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(messagesReacted(f), ['om_1']);
    f.rt.requests['a1'] = [];
    Object.assign(agent, { requestIds: [], stateSeq: agent.stateSeq + 1 });
    await f.commit();
    await f.commit();
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a message that is not delivered loses its reaction: failed start, prompt that failed, or a topic that cannot start again', async () => {
  const f = topicFixture();
  try {
    f.rt.on.start = () => {
      throw coded('agent_pane_unavailable', 'no live terminal');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    f.rt.on.start = undefined;
    f.rt.on.prompt = () => {
      throw coded('agent_prompt_failed', 'pty closed');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(f.unreacted.map((r) => r[1]).sort(), ['om_1', 'om_2']);
    assert.deepEqual(onDisk(f), []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [
        notice('启动失败，请在 Bridge 管理台查看原因'),
        notice(
          `Agent ${agentNameOf(f.store.data.topics[0])} 没有开始处理这条消息，可能没有收到。它一直没有回复的话，请重发这条消息`,
        ),
      ],
    );
    const t = f.store.data.topics[0];
    t.state = 'closed';
    delete t.routed;
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: 'four' });
    await f.settle();
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(f.unreacted.at(-1), ['a', 'om_4', 'r_om_4']);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a topic whose session closed loses every reaction', async () => {
  const f = await readyTopic({ cot: false });
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.unreacted.map((r) => r[1]).sort(), ['om_1', 'om_2']);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a reaction Feishu refuses leaves no record, and the message still reaches the agent', async () => {
  const f = topicFixture();
  try {
    f.topics.deps.react = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['one']);
    assert.deepEqual(onDisk(f), []);
    assert.deepEqual(f.unreacted, []);
  } finally {
    f.close();
  }
});
test('a removal Feishu refuses drops the record all the same and is not tried again', async () => {
  const f = await readyTopic({ cot: false });
  try {
    let calls = 0;
    f.topics.deps.unreact = async () => {
      calls++;
      throw Error('飞书未连接');
    };
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    await f.commit();
    assert.equal(calls, 1);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
