import test from 'node:test';
import { wallTime } from '../feishu/outbound-cards.ts';
import { assert, coded, configsFixture, notice, topicFixture, type TopicFixture } from '../testing/fixtures.ts';

// Every wait on a machine that the owner hears of ends by itself once its cause is gone: within a few ticks of the control plane the
// machine or the session goes on, the input that waited reaches the agent, and the message to the owner says that the wait ended. None
// needs the client to restart, or an agent to start first: a journal that the client reported stalled could be cleared only by a reader,
// which a paused machine whose agents had all exited never got, and it stayed paused until its client restarted.
type Case = {
  // Makes the machine or the session of the open topic wait on the cause.
  induce: (f: TopicFixture) => void;
  // Takes the cause away.
  remove: (f: TopicFixture) => void;
  // What the owner hears while it waits, and once it is over, with since and now as the message shows them.
  waiting: (since: string) => string;
  ended: (since: string, now: string) => string;
  // The agent that gets the input once the cause is gone: the agent of the topic, or the one that starts in its place.
  agent?: string;
};
const offline = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
const lost = coded('runtime_unreachable', 'norn 客户端与 herdr 断开连接');
const journal = (status: 'paused' | 'gap'): Case => ({
  induce: (f) => {
    // herdr's journal of the agent stops, and every retry of it fails until the cause is gone.
    const log = f.rt.log('m');
    for (let i = 0; i < 50; i++) log.retryFailures.push(coded('runtime_unreachable', 'journal_failed'));
    log.emit('a1', { type: 'journal', status, reason: 'journal_failed' });
  },
  remove: (f) => {
    f.rt.log('m').retryFailures.length = 0;
  },
  waiting: (since) =>
    `machine-b 上 herdr 的事件流 ${since} 起${status === 'gap' ? '有缺口' : '暂停'}。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`,
  ended: (since, now) =>
    `machine-b 上 herdr 的事件流${status === 'gap' ? '有缺口' : '暂停'} ${since} 开始、${now} 结束。`,
});
const cases: Record<string, Case> = {
  machine_offline: {
    induce: (f) => {
      f.rt.down = offline;
      f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    },
    remove: (f) => {
      delete f.rt.down;
    },
    waiting: (since) =>
      `machine-b 的 norn 客户端 ${since} 起与控制面断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`,
    ended: (since, now) => `machine-b 的 norn 客户端与控制面的连接 ${since} 断开、${now} 恢复，排队的消息已开始投递。`,
  },
  runtime_unreachable: {
    induce: (f) => {
      f.rt.down = lost;
      f.sessions.unavailable('m', 'runtime_unreachable', lost.message);
    },
    remove: (f) => {
      delete f.rt.down;
    },
    waiting: (since) =>
      `machine-b 的 norn 客户端 ${since} 起与 herdr 断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`,
    ended: (since, now) => `machine-b 的 norn 客户端与 herdr 的连接 ${since} 断开、${now} 恢复，排队的消息已开始投递。`,
  },
  sync_failed: {
    induce: (f) => {
      f.rt.log('m').failReads(Error('runtime events timed out'));
    },
    remove: (f) => {
      f.rt.log('m').failReads();
    },
    waiting: (since) =>
      `控制面 ${since} 起没能同步 machine-b 上 Agent 的事件，在重试。发往 machine-b 上 Agent 的消息在排队，同步恢复后投递，不用重发。`,
    ended: (since, now) => `控制面同步 machine-b 上 Agent 的事件 ${since} 失败、${now} 恢复，排队的消息已开始投递。`,
  },
  journal_paused: journal('paused'),
  journal_gap: journal('gap'),
  kind_unavailable: {
    induce: (f) => {
      // The agent of the topic is gone, as one that sat idle too long, and the one that the next message starts cannot run.
      f.rt.launch = async () => {
        throw coded('kind_unavailable', 'claude missing hooks');
      };
      f.rt.log('m').exit('a1', 'closed');
    },
    remove: (f) => {
      f.rt.launch = async () => ({ args: [], resumed: false });
    },
    waiting: (since) =>
      `machine-b 上 claude 的 Agent 集成 ${since} 起不可用。发往 machine-b 上 claude Agent 的消息在排队，集成恢复后投递，不用重发。`,
    ended: (since, now) => `machine-b 上 claude 的 Agent 集成不可用 ${since} 开始、${now} 结束。`,
    agent: 'a2',
  },
  delivery_failed: {
    induce: (f) => {
      // The machine stays connected, while herdr answers every prompt with a failure of its own.
      f.rt.down = coded('runtime_unreachable', 'server_unavailable');
    },
    remove: (f) => {
      delete f.rt.down;
    },
    waiting: (since) =>
      `machine-b 上 Agent「first」的输入 ${since} 起投递失败（server_unavailable），控制面在重试。输入在排队，投递成功后不用重发。`,
    ended: (since, now) => `machine-b 上 Agent「first」的输入投递失败 ${since} 开始、${now} 结束。`,
  },
};

// The texts that agent took from the machine: a prompt that herdr refused is not among them.
const given = (f: TopicFixture, agent: string) =>
  f.rt
    .log('m')
    .typed.filter(([process]) => process === agent)
    .map(([, input]) => input.text);

for (const [reason, c] of Object.entries(cases))
  test(`a message that waits on ${reason} reaches the agent within a few ticks once the cause is gone, and the owner hears that the wait ended`, async (t) => {
    const clock = { now: Date.parse('2026-12-23T11:31:00+08:00') };
    const f = topicFixture({ now: () => clock.now });
    t.after(f.close);
    await f.send({ messageId: 'om_1', content: 'first' });
    await f.settle();
    f.endTurn('a1', 'done');
    await f.commit();
    assert.deepEqual(given(f, 'a1'), ['first']);
    const since = wallTime(clock.now, clock.now);
    c.induce(f);
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'second' });
    await f.settle();
    for (let i = 0; i < 4; i++) {
      clock.now += 10000;
      await f.tick();
    }
    const agent = c.agent ?? 'a1';
    assert.deepEqual(given(f, agent), agent === 'a1' ? ['first'] : []);
    assert.deepEqual(f.posted, [['a', 'ou_user', notice(c.waiting(since))]]);
    c.remove(f);
    let ticks = 0;
    let endedAt: number | undefined;
    while ((endedAt === undefined || !given(f, agent).includes('second')) && ticks < 7) {
      clock.now += 10000;
      await f.tick();
      ticks++;
      if (endedAt === undefined && f.updated.length) endedAt = clock.now;
    }
    assert.deepEqual(given(f, agent), agent === 'a1' ? ['first', 'second'] : ['second']);
    assert.notEqual(endedAt, undefined, 'the owner heard within 7 ticks that the wait ended');
    assert.deepEqual(
      f.updated.map(([, , card]) => card),
      [notice(c.ended(since, wallTime(endedAt!, endedAt!))).card],
    );
    // The thread hears the reply of the agent to the first message, and nothing of the wait.
    assert.deepEqual(
      f.replies.map(([, , root]) => root),
      ['om_1'],
    );
  });

// The same holds for a topic that waits on its machine to start, which has no session yet: the owner hears of the machine from the pause
// of the machine (see Sessions.pause), and the topic starts once the machine is back. herdr out of reach and an integration that the machine
// cannot run are in start-test.ts; a machine whose events the control plane cannot read pauses only once a session reads them.
test('a topic whose start meets its machine offline starts within a few ticks once the machine is back, and the owner hears that the wait ended', async (t) => {
  const clock = { now: Date.parse('2026-12-23T11:31:00+08:00') };
  const f = topicFixture({ now: () => clock.now });
  t.after(f.close);
  const c = cases.machine_offline;
  const since = wallTime(clock.now, clock.now);
  // The client goes as the topic prepares its workspace on the machine that it chose.
  f.fake.fail.prepare = offline;
  await f.send({ messageId: 'om_1', content: 'first' });
  await f.settle();
  c.induce(f);
  for (let i = 0; i < 4; i++) {
    clock.now += 10000;
    await f.tick();
  }
  assert.equal(f.store.data.topics[0].state, 'starting');
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(c.waiting(since))]]);
  c.remove(f);
  delete f.fake.fail.prepare;
  let ticks = 0;
  let endedAt: number | undefined;
  while ((endedAt === undefined || !given(f, 'a1').includes('first')) && ticks < 7) {
    clock.now += 10000;
    await f.tick();
    ticks++;
    if (endedAt === undefined && f.updated.length) endedAt = clock.now;
  }
  assert.deepEqual(given(f, 'a1'), ['first']);
  assert.notEqual(endedAt, undefined, 'the owner heard within 7 ticks that the wait ended');
  assert.deepEqual(
    f.updated.map(([, , card]) => card),
    [notice(c.ended(since, wallTime(endedAt!, endedAt!))).card],
  );
  assert.deepEqual(f.replies, []);
});

// A wait on the journal or the integration of one agent is a wait of the inputs that it holds. Once none is left, as when a later digest
// takes back the one that waited (see api-digests), nothing that the session layer retries waits on it any more, so nothing would end it:
// the wait is no longer listed, and the owner hears that it ended, also while its cause is still there.
for (const reason of ['journal_paused', 'journal_gap', 'kind_unavailable'])
  test(`a wait on ${reason} ends once its inputs are taken back, and the owner hears that it ended, while its cause is still there`, async (t) => {
    const clock = { now: Date.parse('2026-12-23T11:31:00+08:00') };
    const f = topicFixture({ now: () => clock.now });
    t.after(f.close);
    const c = cases[reason];
    await f.send({ messageId: 'om_1', content: 'first' });
    await f.settle();
    f.endTurn('a1', 'done');
    await f.commit();
    const since = wallTime(clock.now, clock.now);
    c.induce(f);
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'second' });
    await f.settle();
    for (let i = 0; i < 4; i++) {
      clock.now += 10000;
      await f.tick();
    }
    const waiting = notice(c.waiting(since));
    assert.deepEqual(f.posted, [['a', 'ou_user', waiting]]);
    const session = f.store.data.topics[0].session!;
    assert.deepEqual(await f.sessions.withdraw(session, ['msg:om_2']), ['msg:om_2']);
    clock.now += 10000;
    await f.tick();
    const endedAt = wallTime(clock.now, clock.now);
    assert.deepEqual(f.sessions.machineWaits(), []);
    // The message says from when to when, not that the cause recovered or that the queued messages go: neither is so.
    assert.deepEqual(
      f.updated.map(([, , card]) => card),
      [notice(c.ended(since, endedAt)).card],
    );
    for (let i = 0; i < 3; i++) {
      clock.now += 10000;
      await f.tick();
    }
    assert.deepEqual([f.posted.length, f.updated.length, f.sessions.machineWaits()], [1, 1, []]);
  });

// A topic that no configuration can run yet waits on every machine that could run it, and the owner hears of each of them. Once one is back
// the topic starts there: the message for that machine says that it is back, and those of the machines that are still away stay as they are
// until those come back.
test('a topic that waits on three machines starts on the first that is back; the owner hears that this one is back, and the messages for the two that are still away stay as they are', async (t) => {
  const clock = { now: Date.parse('2026-12-23T15:52:00+08:00') };
  const f = configsFixture({ now: () => clock.now });
  t.after(f.close);
  clock.now += 60000;
  const since = clock.now;
  for (const id of ['m', 'n', 'q']) {
    f.offline(id);
    f.sessions.unavailable(id, 'machine_offline', '客户端离线或机器已停用');
  }
  await f.send({ messageId: 'om_1', content: '修一下登录页' });
  await f.settle();
  clock.now += 30000;
  await f.tick();
  const waiting = (name: string) =>
    `${name} 的 norn 客户端 ${wallTime(since, clock.now)} 起与控制面断开连接。发往 ${name} 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
  assert.deepEqual(
    f.posted.map(([, , content]) => content),
    ['machine-b', 'machine-c', 'machine-e'].map((name) => notice(waiting(name))),
  );
  delete f.rt.hosts.n;
  clock.now += 10000;
  await f.tick();
  const topic = f.store.data.topics[0];
  assert.deepEqual([topic.state, topic.machineId], ['open', 'n']);
  for (let i = 0; i < 4; i++) {
    clock.now += 10000;
    await f.tick();
  }
  const back = `machine-c 的 norn 客户端与控制面的连接 ${wallTime(since, clock.now)} 断开、`;
  assert.deepEqual(
    f.updated.map(([, id, card]) => [id, JSON.stringify(card).includes(back)]),
    [['om_bot_2', true]],
    'only the message for machine-c says that it is back',
  );
  assert.deepEqual([f.posted.length, f.replies], [3, []]);
});

// The integration still cannot run the agent when the next message comes, long after the inputs of the last wait were taken back: the
// new message waits its own 30 seconds before the owner hears of it, as any wait does, and the message says since when it waits.
test('a message that meets an integration that is still unavailable, after the last wait on it ended with no input left, is told only once it waited 30 seconds', async (t) => {
  const clock = { now: Date.parse('2026-12-23T11:31:00+08:00') };
  const f = topicFixture({ now: () => clock.now });
  t.after(f.close);
  const c = cases.kind_unavailable;
  await f.send({ messageId: 'om_1', content: 'first' });
  await f.settle();
  f.endTurn('a1', 'done');
  await f.commit();
  c.induce(f);
  await f.settle();
  await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'second' });
  await f.settle();
  for (let i = 0; i < 4; i++) {
    clock.now += 10000;
    await f.tick();
  }
  assert.equal(f.posted.length, 1);
  const session = f.store.data.topics[0].session!;
  await f.sessions.withdraw(session, ['msg:om_2']);
  for (let i = 0; i < 12; i++) {
    clock.now += 10000;
    await f.tick();
  }
  assert.deepEqual([f.posted.length, f.updated.length, f.sessions.machineWaits()], [1, 1, []]);
  const since = clock.now;
  await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'third' });
  await f.settle();
  for (let i = 0; i < 2; i++) {
    clock.now += 10000;
    await f.tick();
  }
  assert.deepEqual([f.posted.length, f.sessions.machineWaits()], [1, []], 'the new message waited 20 seconds');
  clock.now += 10000;
  await f.tick();
  await f.tick();
  assert.deepEqual(f.posted.slice(1), [['a', 'ou_user', notice(c.waiting(wallTime(since, since)))]]);
});
