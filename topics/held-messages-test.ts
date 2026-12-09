import test from 'node:test';
import { assert, coded, notice, topicFixture } from '../testing/fixtures.ts';
import { holdMs } from './topics.ts';
const offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
const heldNotice = notice('机器 machine-b 暂时不在线，这条消息先留着，机器连上后会自动交给 Agent，不用重发。');
const noMachineHeldNotice = notice(
  '能用的 Agent 配置所在的机器都暂时不在线，这条消息先留着，机器连上后会自动交给 Agent，不用重发。',
);
// A fixture whose clock the test moves, whose machine counts as out since lostAt while its runtime is down.
function heldFixture() {
  const clock = { at: Date.parse('2026-12-09T16:00:00Z'), lostAt: Date.parse('2026-12-09T16:00:00Z') },
    f = topicFixture({ now: () => clock.at });
  const offlineSince = () => (f.rt.down ? clock.lostAt : undefined);
  f.topics.offlineSince = offlineSince;
  f.deps.offlineSince = offlineSince;
  return { ...f, clock };
}
const prompts = (f: { rt: { calls: any[][] } }) => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text);

test('messages for a ready topic whose machine just went offline are kept in order, the first says so, and they go to the agent once the machine is back', async () => {
  const f = heldFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    f.rt.down = offline;
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [heldNotice],
    );
    assert.deepEqual(
      t.held?.map((m) => m.content),
      ['two', 'three'],
    );
    assert.deepEqual(prompts(f), ['one']);
    await f.topics.settleHeld();
    assert.equal(t.held?.length, 2, 'still offline: they stay');
    delete f.rt.down;
    await f.topics.settleHeld();
    assert.deepEqual(prompts(f), ['one', 'two', 'three']);
    assert.equal(t.held, undefined);
    assert.equal(f.replies.length, 1, 'nothing more was said');
  } finally {
    f.close();
  }
});

test('a message that comes once the machine is back, while older ones still wait, goes after them', async () => {
  const f = heldFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    f.rt.down = offline;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    delete f.rt.down;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(prompts(f), ['one', 'two', 'three']);
    assert.equal(f.store.data.topics[0].held, undefined);
  } finally {
    f.close();
  }
});

test('a machine that has been out for longer than the hold time is told as before, and held messages that outlast it are given up with a notice', async () => {
  const f = heldFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    f.rt.down = offline;
    f.clock.lostAt = f.clock.at - holdMs - 1;
    f.replies.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('机器 machine-b 离线：它的 Bridge 客户端没有连上。这条消息没有发给 Agent，请稍后重发')],
    );
    assert.equal(t.held, undefined);
    f.clock.lostAt = f.clock.at;
    f.replies.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [heldNotice],
    );
    f.clock.at += holdMs + 1000;
    f.replies.length = 0;
    await f.topics.settleHeld();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('机器 machine-b 离线超过 5 分钟，它的 Bridge 客户端没有连回来。这条消息没有发给 Agent，请稍后重发')],
    );
    assert.equal(t.held, undefined);
    assert.deepEqual(prompts(f), ['one']);
  } finally {
    f.close();
  }
});

test('held messages are on disk: the control plane that starts again still has them and gives them to the agent once the machine is back', async () => {
  const f = heldFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    f.rt.down = offline;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    const restarted = f.restart();
    assert.deepEqual(
      restarted.store.data.topics[0].held?.map((m) => m.content),
      ['two'],
    );
    delete f.rt.down;
    await restarted.topics.settleHeld();
    assert.deepEqual(prompts(f), ['one', 'two']);
    assert.equal(restarted.store.data.topics[0].held, undefined);
  } finally {
    f.close();
  }
});

test('the first message of a new topic, which no machine could take, is kept, and starts the topic once a client joins', async () => {
  const f = heldFixture();
  try {
    f.rt.down = offline;
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [noMachineHeldNotice],
    );
    assert.deepEqual(
      t.held?.map((m) => m.content),
      ['one'],
    );
    await f.topics.settleHeld();
    assert.equal(t.held?.length, 1, 'a tick does not start it');
    delete f.rt.down;
    await f.topics.settleHeld(f.m);
    assert.equal(t.state, 'ready');
    assert.deepEqual(prompts(f), ['one']);
    assert.equal(t.held, undefined);
  } finally {
    f.close();
  }
});
