import test from 'node:test';
import { Store } from '../server/storage.ts';
import { assert, coded, cotLog, notice, readyTopic, until } from '../testing/fixtures.ts';
// COT. The events of the run of the ready topic om_1 that its first message started, as cotLog shows them: a step per tool call that
// opens with its title or tool name and an icon and closes as done or failed, and a line of text for the status.
const run = { threadId: 'om_1', runId: 'om_1' };
// The agents that were interrupted, in order.
const interrupted = (f: { rt: { calls: [string, Record<string, any>][] } }) =>
  f.rt.calls.filter((c) => c[0] === 'interrupt').map((c) => c[1].agent);
test('/stop in an open topic sends Esc to its working or blocked agent and shows the open COT interrupted; without a COT a notice says so; the command is not prompted and gets no reaction', async () => {
  const f = await readyTopic();
  try {
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: ' /stop ' });
    await f.settle();
    assert.deepEqual(interrupted(f), ['a1']);
    assert.deepEqual(f.prompts('a1'), []);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.reacted, []);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'interrupted' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
    assert.deepEqual(f.t.messageIds, ['om_1', 'om_2']);
    // The agent now waits blocked in its terminal, which counts as running too.
    const agent = f.agentOf('a1');
    f.rt.stream(agent.ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    f.rt.calls.length = 0;
    f.api.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.deepEqual(interrupted(f), ['a1']);
    assert.deepEqual(f.api, []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('已停止 Agent 当前的工作')],
    );
  } finally {
    f.close();
  }
});
test('/stop without a running turn sends no key and replies a notice; a /stop that cannot reach the agent gets a notice and leaves the COT open', async () => {
  const f = await readyTopic();
  try {
    // The turn of the first message ends, so that the agent sits at its prompt.
    f.endTurn('a1', 'done');
    await f.commit();
    f.rt.calls.length = 0;
    f.api.length = 0;
    f.replies.length = 0;
    for (const id of ['om_2', 'om_3', 'om_4']) {
      await f.send({ messageId: id, rootId: 'om_1', content: '/stop' });
      await f.settle();
    }
    assert.deepEqual(interrupted(f), []);
    assert.deepEqual(f.api, []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      Array(3).fill(notice('Agent 当前空闲，无需停止')),
    );
    // A new message starts a turn, and then the agent cannot be interrupted.
    await f.send({ messageId: 'om_5', rootId: 'om_1', content: 'more' });
    await f.settle();
    f.replies.length = 0;
    f.rt.on.interrupt = () => {
      throw coded('agent_not_ready', 'agent a1 is not ready');
    };
    await f.send({ messageId: 'om_6', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('未能停止 Agent，请稍后重试')],
    );
    assert.equal(f.t.cot!.origin, 'om_5');
  } finally {
    f.close();
  }
});
test('in a binding that requires the mention, /stop in a topic thread needs it too: without it no key is sent and nothing is recorded or replied', async () => {
  const f = await readyTopic({ binding: { requireMention: true } });
  try {
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.deepEqual([f.rt.calls, f.replies, f.reacted, f.api, f.t.messageIds], [[], [], [], [], ['om_1']]);
    assert.equal(f.t.cot!.cotId, 'c1');
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop', mentionedBot: true });
    await f.settle();
    assert.deepEqual(interrupted(f), ['a1']);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'interrupted' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.deepEqual([f.t.messageIds, f.reacted], [['om_1', 'om_3'], []]);
  } finally {
    f.close();
  }
});
test('a root /stop, such as the stop button of a COT sends in a direct chat, stops the one topic of the chat whose COT is open; with none or several it asks for /stop in the topic; it never opens a topic', async () => {
  const f = await readyTopic();
  try {
    await f.send({ messageId: 'om_2', content: 'two' });
    await f.settle();
    const [one, two] = f.store.data.topics;
    // A topic of another binding with an open COT does not count.
    f.store.data.topics.push({ ...structuredClone(two), id: 'other', bindingId: 'other', rootId: 'om_other' });
    f.rt.calls.length = 0;
    f.api.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_stop1', content: ' /stop ' });
    await f.settle();
    const ask = ['a', 'oc_1', 'om_stop1', notice('请在要停止的话题里发送 /stop')];
    assert.deepEqual(f.replies, [ask]);
    assert.deepEqual([f.rt.calls, f.api], [[], []]);
    delete one.cot;
    await f.send({ messageId: 'om_stop2', content: '/stop', mentionedBot: true });
    await f.settle();
    assert.deepEqual(interrupted(f), ['a2']);
    assert.deepEqual(cotLog(f), [
      ['update', 'c2', ['RUN_FINISHED', { threadId: 'om_2', runId: 'om_2', status: 'interrupted' }]],
      ['complete', 'c2', 'error'],
    ]);
    assert.equal(f.replies.length, 1);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_stop3', content: '/stop' });
    await f.settle();
    assert.deepEqual(f.replies.at(-1), ['a', 'oc_1', 'om_stop3', notice('请在要停止的话题里发送 /stop')]);
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(
      f.store.data.topics.map((t) => t.rootId),
      ['om_1', 'om_2', 'om_other'],
    );
    assert.deepEqual(
      f.reacted.map((r) => r[1]).filter((id) => id.startsWith('om_stop')),
      [],
    );
  } finally {
    f.close();
  }
});

test('/stop without a session record tells the owner that there is nothing to stop', async () => {
  const f = await readyTopic();
  try {
    f.t.session = 'missing';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.deepEqual(interrupted(f), []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('Agent 当前空闲，无需停止')],
    );
  } finally {
    f.close();
  }
});

test('a pending stop leaves the topic queue open and a late stop cannot close the next COT', async (t) => {
  const f = await readyTopic();
  t.after(() => f.close());
  const ack = Promise.withResolvers<void>();
  f.rt.on.interrupt = () => ack.promise;
  const stop = f.send({ messageId: 'om_stop', rootId: 'om_1', content: '/stop' });
  try {
    await until(() => interrupted(f).length > 0, 'interrupt started', 5000);
    const log = f.rt.log(f.m.id);
    log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'quota', category: 'quota' } });
    await until(async () => (await f.sessions.get(f.t.session!)).status === 'idle', 'first turn ended', 5000);
    const next = f.send({ messageId: 'om_next', rootId: 'om_1', content: '继续' });
    await until(() => f.prompts('a1').some((x) => x.includes('继续')), 'next input sent', 5000);
    await next;
    await until(() => f.t.cot?.origin === 'om_next', 'next COT opened', 5000);
  } finally {
    ack.resolve();
    await stop;
    await f.settle();
  }
  assert.equal(f.t.cot?.origin, 'om_next');
  assert.deepEqual(f.replies, []);
});
