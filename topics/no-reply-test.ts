import test from 'node:test';
import {
  assert,
  coded,
  direct,
  notice,
  readyTopic,
  replyOf,
  taskView,
  topicFixture,
  wholeReads,
} from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof topicFixture>;
const reminder = notice('这一轮没有最终回复。你可以在话题里追问处理结果。');
const cards = (f: Fixture) => f.replies.map((r) => r[3]);

async function finish(f: Fixture, ref = 'a1') {
  f.endTurn(ref);
  await f.commit();
  await f.commit();
}

async function draft(f: Fixture) {
  const output = f.tasks.addOutput(taskView(f).id, { text: '请确认', mentions: [] });
  return f.tasks.deliver(output.id, { sink: 'as-owner', to: { chatId: 'oc_review', chatType: 'group' } });
}

test('an unanswered turn with a new draft awaiting approval needs no reminder', async () => {
  const f = await readyTopic();
  try {
    await draft(f);
    await finish(f);
    assert.deepEqual(cards(f), []);
  } finally {
    f.close();
  }
});

test('whether a turn without a reply drafted something is told without reading the task whole', async () => {
  const f = await readyTopic();
  try {
    await draft(f);
    const read = wholeReads(f.tasks);
    await finish(f);
    assert.deepEqual(cards(f), []);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有别的结果吗？' });
    await f.settle();
    await finish(f);
    assert.deepEqual(cards(f), [reminder]);
    assert.deepEqual(read, []);
  } finally {
    f.close();
  }
});

for (const state of ['awaiting', 'failed']) {
  test(`an unanswered turn gets a reminder despite a previous ${state} draft`, async () => {
    const f = await readyTopic({ now: () => 1000 });
    try {
      const d = await draft(f);
      if (state === 'failed') {
        f.fake.fail.ownerSend = Error('发送失败');
        await f.tasks.decide(d.id, true);
      }
      f.endTurn('a1', '已起草');
      await f.commit();
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有别的结果吗？' });
      await f.settle();
      await finish(f);
      assert.deepEqual(cards(f), [replyOf('已起草'), reminder]);
    } finally {
      f.close();
    }
  });
}

test('a failed draft does not replace a reply to the message of this turn', async () => {
  const f = await readyTopic();
  try {
    const d = await draft(f);
    f.fake.fail.ownerSend = Error('发送失败');
    await f.tasks.decide(d.id, true);
    await finish(f);
    assert.deepEqual(cards(f), [reminder]);
  } finally {
    f.close();
  }
});

for (const joined of [false, true]) {
  test(`a silent group turn opened by a bot ${joined ? 'reminds the person who joined' : 'gets no reminder on its own'}`, async () => {
    const f = topicFixture({ config: { openToMembers: true }, binding: { access: 'members' } });
    try {
      await f.send({
        senderType: 'bot',
        senderId: 'ou_bot',
        mentionedBot: true,
        messageId: 'om_1',
        content: '检查代码',
      });
      await f.settle();
      if (joined) {
        await f.send({ messageId: 'om_2', rootId: 'om_1', content: '结果如何？' });
        await f.settle();
      }
      await finish(f);
      assert.deepEqual(cards(f), joined ? [reminder] : []);
    } finally {
      f.close();
    }
  });
}

// The runtime cannot take the second message yet, even though no request is open.
async function queueMessage(f: Fixture) {
  // Hooks are consumed on each attempt. Keep refusing the prompt until the test makes the agent available.
  f.rt.on.prompt = function blocked() {
    f.rt.on.prompt = blocked;
    throw coded('agent_blocked', '等待确认');
  };
  await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再查一次' });
  await f.settle();
}

test('an unanswered turn gets no reminder while another input waits in the inbox of the idle session', async () => {
  const f = await readyTopic();
  try {
    await queueMessage(f);
    await finish(f);
    delete f.rt.on.prompt;
    await f.tick();
    f.endTurn('a1', '检查通过');
    await f.commit();
    assert.deepEqual(cards(f), [replyOf('检查通过')]);
  } finally {
    f.close();
  }
});

test('a message queued at /stop and then joined to the stopped turn does not prompt a reminder', async () => {
  const f = await readyTopic();
  try {
    await queueMessage(f);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
    await f.settle();
    delete f.rt.on.prompt;
    await f.tick();
    await finish(f);
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '继续' });
    await f.settle();
    await finish(f);
    assert.deepEqual(cards(f), [reminder]);
  } finally {
    f.close();
  }
});

for (const previous of [false, true]) {
  test(`/stop suppresses the reminder while the topic has yet to read ${previous ? 'the previous turn and ' : ''}turn.started`, async () => {
    const f = topicFixture();
    try {
      // Let the session run while the topic's subscribed events wait for its reader.
      const follow = f.topics.follow.bind(f.topics);
      f.topics.follow = () => {};
      await f.send({ messageId: 'om_1', content: '检查代码', mentionedBot: true });
      await f.settle();
      if (previous) {
        f.endTurn('a1', '完成');
        await f.commit();
        await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
        await f.settle();
      }
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
      await f.settle();
      f.topics.follow = follow;
      follow(f.store.data.topics[0]);
      await f.settle();
      await finish(f);
      assert.deepEqual(cards(f), [notice('已停止 Agent 当前的工作'), ...(previous ? [replyOf('完成')] : [])]);
    } finally {
      f.close();
    }
  });
}

test('an unanswered turn gets a reminder after the stopped agent exited mid-turn', async () => {
  const f = await readyTopic();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.settle();
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '继续' });
    await f.settle();
    await finish(f, f.rt.agents[0].ref);
    assert.deepEqual(cards(f), [notice('消息没有发给 Agent：Agent 在这一轮中途退出了'), reminder]);
  } finally {
    f.close();
  }
});

test('stopping a terminal turn that exits without any inputs does not silence the next message', async () => {
  const f = await readyTopic();
  try {
    f.endTurn('a1', '完成');
    await f.commit();
    f.rt.stream(f.agent.ref).emit({ type: 'turn.started' });
    await f.commit();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.settle();
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '继续' });
    await f.settle();
    await finish(f, f.rt.agents[0].ref);
    assert.deepEqual(cards(f), [replyOf('完成'), notice('已停止 Agent 当前的工作'), reminder]);
  } finally {
    f.close();
  }
});

test('an upstream error explains the missing reply to the owner once', async (t) => {
  const f = await readyTopic({ binding: direct });
  t.after(() => f.close());
  const log = f.rt.log(f.m.id);
  log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'Quota exhausted', category: 'quota' } });
  await f.commit();
  await f.commit();
  assert.deepEqual(cards(f), [notice('这一轮因上游服务报错结束，没有回复：Quota exhausted。可以在话题里重发。')]);
});

test('group diagnostics use fixed categories even in owner-only groups', async () => {
  for (const [category, label] of [
    ['rate_limit', '额度用完'],
    ['model_unavailable', '模型不可用'],
    ['cyber_policy', '请求被服务方拒绝'],
    ['http_connection_failed', '网络错误'],
    ['unknown_private', '上游服务报错'],
  ]) {
    const f = await readyTopic();
    try {
      const log = f.rt.log(f.m.id);
      log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'private', category } });
      await f.commit();
      assert.deepEqual(cards(f), [notice(`这一轮因${label}结束，没有回复。可以在话题里重发。`)]);
    } finally {
      f.close();
    }
  }
});

test('a silent progress segment before an upstream error does not replace or duplicate its notice', async (t) => {
  const f = await readyTopic({ binding: direct });
  t.after(() => f.close());
  const log = f.rt.log(f.m.id);
  log.emit('a1', { type: 'reply', phase: 'progress', text: '[[NORN_SILENT]]' });
  log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'Quota exhausted', category: 'quota' } });
  await f.commit();
  assert.equal(cards(f).length, 1);
  assert.ok(JSON.stringify(cards(f)).includes('Quota exhausted'));
});
