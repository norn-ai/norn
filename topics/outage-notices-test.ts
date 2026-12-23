import test from 'node:test';
import { allowed, assert, coded, fixtureApp, notice, readyTopic } from '../testing/fixtures.ts';
import { wallTime } from '../feishu/outbound-cards.ts';
import { OutageNotices, type OutageNotice } from './outage-notices.ts';
import type { MachineWait } from '../sessions/session-types.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Sessions } from '../sessions/sessions.ts';

// On 2026-12-23 a disk that a test run saturated made the runtime of a machine look unreachable, and every topic of the machine, every agent
// that asked one of them and the resident heard of it. The owner decided that what the machine does is told to the owner in person, once
// for a machine until it is back, and never in the threads; the messages wait as before and go to the agents once the machine is back.

const start = Date.parse('2026-12-23T11:31:00+08:00');

// An open topic whose agent a1 works on the first message, and a second topic whose agent a2 works on its first message, both on machine
// machine-b, on a clock that the test moves; what went to Feishu until then is cleared.
async function twoTopics() {
  const clock = { now: start };
  const f = await readyTopic({ now: () => clock.now });
  await f.send({ messageId: 'om_9', content: 'two' });
  await f.settle();
  f.replies.length = 0;
  f.posted.length = 0;
  f.updated.length = 0;
  // The ids of the messages that the bot posted outside the threads from now on, in order.
  const sent: string[] = [];
  const send = f.deps.send;
  f.deps.send = async (...args) => {
    const id = await send(...args);
    sent.push(id);
    return id;
  };
  return Object.assign(f, { clock, sent });
}

const lost = (since: number, now: number) =>
  `machine-b 的 norn 客户端 ${wallTime(since, now)} 起与 herdr 断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
const back = (since: number, now: number) =>
  `machine-b 的 norn 客户端与 herdr 的连接 ${wallTime(since, now)} 断开、${wallTime(now, now)} 恢复，排队的消息已开始投递。`;

test('an agent in a turn whose runtime stays unreachable for 30 seconds: the thread hears nothing, the owner gets one message for the machine, and it says when the machine is back', async () => {
  const f = await twoTopics();
  try {
    f.rt.down = coded('runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.sessions.unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.clock.now += 29000;
    await f.tick();
    assert.deepEqual(f.posted, []);
    f.clock.now += 1000;
    await f.tick();
    await f.tick();
    assert.deepEqual(f.replies, [], 'no thread hears of it');
    assert.deepEqual(f.posted, [['a', 'ou_user', notice(lost(start, f.clock.now))]]);

    // A message that comes meanwhile waits, and says nothing either.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有一件事' });
    f.clock.now += 60000;
    await f.tick();
    assert.deepEqual(f.replies, []);
    assert.equal(f.posted.length, 1, 'one message for the machine, whatever waits on it');

    delete f.rt.down;
    await f.tick();
    await f.tick();
    assert.deepEqual(f.updated, [['a', f.sent[0], notice(back(start, f.clock.now)).card]]);
    assert.equal(f.posted.length, 1, 'the message changes in place');
    assert.deepEqual(f.prompts('a1'), ['还有一件事']);
  } finally {
    f.close();
  }
});

test('an outage that ends within 30 seconds, as while the clients restart for an update, tells nobody', async () => {
  const f = await twoTopics();
  try {
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 20000;
    await f.tick();
    delete f.rt.down;
    await f.tick();
    f.clock.now += 60000;
    await f.tick();
    assert.deepEqual([f.replies, f.posted, f.updated], [[], [], []]);
  } finally {
    f.close();
  }
});

test('a restart of the control plane during an outage sends no second message, and the first one says when the machine is back', async () => {
  const f = await twoTopics();
  try {
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 30000;
    await f.tick();
    await f.tick();
    const offline = `machine-b 的 norn 客户端 ${wallTime(start, f.clock.now)} 起与控制面断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
    assert.deepEqual(f.posted, [['a', 'ou_user', notice(offline)]]);
    await f.restart();
    // The control plane counts every machine offline as it starts, until its client connects again.
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 60000;
    await f.tick();
    assert.equal(f.posted.length, 1);
    delete f.rt.down;
    await f.tick();
    await f.tick();
    const recovered = `machine-b 的 norn 客户端与控制面的连接 ${wallTime(start, f.clock.now)} 断开、${wallTime(f.clock.now, f.clock.now)} 恢复，排队的消息已开始投递。`;
    assert.deepEqual(f.updated, [['a', f.sent[0], notice(recovered).card]]);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

// The owner messages over the machine waits that a test sets, which name sessions of app a, the starts of topics of app a that wait on
// machines (starts), and the pauses of the machines that lasted 30 seconds (pauses), on a clock that the test moves; what went to Feishu is
// in posted and updated.
function overWaits() {
  const clock = { now: start };
  const waits: MachineWait[] = [];
  const starts: NonNullable<Topic['startWait']>[] = [];
  const pauses: Record<string, ReturnType<Sessions['pause']>> = {};
  const posted: [string, string, object][] = [];
  const updated: [string, string, object][] = [];
  const store = {
    dir: '',
    data: { outageNotices: [] as OutageNotice[], machines: [{ id: 'm', name: 'machine-b', enabled: true } as Machine] },
    save() {},
    log() {},
    ownerChats: () => [...allowed.allowedUsers],
  };
  // What the next send does instead of posting, when a test sets it: fail with an error, or wait for a promise.
  const sending: { fails?: Error; held?: Promise<void> } = {};
  const notices = new OutageNotices(store, {
    sessions: { machineWaits: () => structuredClone(waits), pause: (machine) => pauses[machine] },
    starts: () => starts.map((wait) => ({ appId: 'a', wait })),
    appOf: () => 'a',
    app: fixtureApp,
    send: async (a, chatId, content) => {
      if (sending.fails) throw sending.fails;
      if (sending.held) await sending.held;
      posted.push([a.id, chatId, content]);
      return 'om_dm_' + posted.length;
    },
    updateCard: async (a, id, card) => {
      updated.push([a.id, id, card]);
    },
    now: () => clock.now,
  });
  return { clock, store, waits, starts, pauses, posted, updated, notices, sending };
}

test('a paused journal and an integration that is unavailable on one machine are each told once and apart, each says when it is over, and the connection of the machine gets a message of its own', async () => {
  const f = overWaits();
  const session = (id: string, kind: string) => ({
    session: id,
    labels: { plugin: 'topic', topic: id },
    title: id,
    kind,
  });
  f.waits.push(
    { machine: 'm', reason: 'journal_paused', since: start, sessions: [session('s1', 'claude')] },
    {
      machine: 'm',
      reason: 'kind_unavailable',
      since: start,
      sessions: [session('s2', 'codex'), session('s3', 'codex')],
    },
  );
  f.clock.now += 30000;
  await f.notices.tick();
  await f.notices.tick();
  const at = wallTime(start, f.clock.now);
  assert.deepEqual(f.posted, [
    [
      'a',
      'ou_user',
      notice(`machine-b 上 herdr 的事件流 ${at} 起暂停。发往受影响 Agent 的消息在排队，事件流恢复后投递，不用重发。`),
    ],
    [
      'a',
      'ou_user',
      notice(
        `machine-b 上 codex 的 Agent 集成 ${at} 起不可用。发往 machine-b 上 codex Agent 的消息在排队，集成恢复后投递，不用重发。`,
      ),
    ],
  ]);

  f.waits.splice(0, 1);
  f.clock.now += 60000;
  await f.notices.tick();
  const over = wallTime(f.clock.now, f.clock.now);
  assert.deepEqual(f.updated, [
    ['a', 'om_dm_1', notice(`machine-b 上 herdr 的事件流暂停 ${at} 开始、${over} 结束。`).card],
  ]);

  f.waits.push({
    machine: 'm',
    reason: 'runtime_unreachable',
    since: f.clock.now,
    sessions: [session('s4', 'claude')],
  });
  await f.notices.tick();
  assert.equal(f.posted.length, 3);
  assert.equal(f.updated.length, 1, 'the message of the integration that still waits stays as it is');
});

const runtimeWait = (since: number): MachineWait => ({
  machine: 'm',
  reason: 'runtime_unreachable',
  since,
  sessions: [{ session: 's1', labels: { plugin: 'topic', topic: 's1' }, title: '修登录', kind: 'claude' }],
});

test('a message that Feishu refused to send goes out at the next tick, and says when the machine is back', async () => {
  const f = overWaits();
  f.waits.push(runtimeWait(start));
  f.clock.now += 30000;
  f.sending.fails = coded('permission_denied', '机器人没有在这个聊天里发消息的权限');
  await f.notices.tick();
  assert.deepEqual(f.posted, []);
  delete f.sending.fails;
  await f.notices.tick();
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(lost(start, f.clock.now))]]);
  f.waits.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated, [['a', 'om_dm_1', notice(back(start, f.clock.now)).card]]);
});

test('a tick that comes while a send still waits for Feishu does nothing, so that the message that goes out says that the machine is back once it is', async () => {
  const f = overWaits();
  f.waits.push(runtimeWait(start));
  f.clock.now += 30000;
  const held = Promise.withResolvers<void>();
  f.sending.held = held.promise;
  const first = f.notices.tick();
  await new Promise((resolve) => setImmediate(resolve));
  // The machine is back while the message is on its way.
  f.waits.length = 0;
  await f.notices.tick();
  held.resolve();
  await first;
  await f.notices.tick();
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(lost(start, f.clock.now))]]);
  assert.deepEqual(f.updated, [['a', 'om_dm_1', notice(back(start, f.clock.now)).card]]);
});

test('a pause whose cause changes, as from the control plane that cannot follow the machine to herdr out of reach, changes the same message to the new cause', async () => {
  const f = overWaits();
  const session = { session: 's1', labels: { plugin: 'topic', topic: 's1' }, title: '修登录', kind: 'claude' };
  f.waits.push({ machine: 'm', reason: 'sync_failed', since: start, sessions: [session] });
  f.clock.now += 30000;
  await f.notices.tick();
  const at = wallTime(start, f.clock.now);
  assert.deepEqual(f.posted, [
    [
      'a',
      'ou_user',
      notice(
        `控制面 ${at} 起没能同步 machine-b 上 Agent 的事件，在重试。发往 machine-b 上 Agent 的消息在排队，同步恢复后投递，不用重发。`,
      ),
    ],
  ]);
  f.waits[0] = { machine: 'm', reason: 'runtime_unreachable', since: start, sessions: [session] };
  await f.notices.tick();
  assert.equal(f.posted.length, 1);
  assert.deepEqual(f.updated, [['a', 'om_dm_1', notice(lost(start, f.clock.now)).card]]);
  f.waits.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated.at(-1), ['a', 'om_dm_1', notice(back(start, f.clock.now)).card]);
});

test('a control plane that cannot follow the events of a machine says that it is its own failure and that it tries again, not that the machine is out of reach', async () => {
  const f = overWaits();
  f.waits.push({ ...runtimeWait(start), reason: 'sync_failed' });
  f.clock.now += 30000;
  await f.notices.tick();
  const at = wallTime(start, f.clock.now);
  assert.deepEqual(f.posted, [
    [
      'a',
      'ou_user',
      notice(
        `控制面 ${at} 起没能同步 machine-b 上 Agent 的事件，在重试。发往 machine-b 上 Agent 的消息在排队，同步恢复后投递，不用重发。`,
      ),
    ],
  ]);
  f.waits.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated, [
    [
      'a',
      'om_dm_1',
      notice(
        `控制面同步 machine-b 上 Agent 的事件 ${at} 失败、${wallTime(f.clock.now, f.clock.now)} 恢复，排队的消息已开始投递。`,
      ).card,
    ],
  ]);
});

test('a topic whose start waits on a machine that is paused is told with the machine once it waited 30 seconds, in the one message that the sessions on the machine share, which says when the machine is back', async () => {
  const f = overWaits();
  f.starts.push({ since: start + 5000, machines: ['m'] });
  f.pauses.m = { reason: 'runtime_unreachable', since: start };
  f.clock.now += 34999;
  await f.notices.tick();
  assert.deepEqual(f.posted, [], 'the topic waited less than 30 seconds');
  f.clock.now += 1;
  await f.notices.tick();
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(lost(start, f.clock.now))]]);
  f.waits.push(runtimeWait(start));
  await f.notices.tick();
  assert.deepEqual([f.posted.length, f.updated], [1, []]);
  f.waits.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated, [], 'the topic still waits on the machine');
  delete f.pauses.m;
  await f.notices.tick();
  assert.deepEqual(f.updated, [['a', 'om_dm_1', notice(back(start, f.clock.now)).card]]);
});

test('a topic whose start waits on a machine that is not paused tells nothing, unless the machine cannot run the kind of its agent', async () => {
  const f = overWaits();
  f.starts.push({ since: start, machines: ['m'] });
  f.clock.now += 60000;
  await f.notices.tick();
  assert.deepEqual(f.posted, []);
  f.starts[0] = { since: start, machines: ['m'], kind: 'codex' };
  await f.notices.tick();
  const at = wallTime(start, f.clock.now);
  assert.deepEqual(f.posted, [
    [
      'a',
      'ou_user',
      notice(
        `machine-b 上 codex 的 Agent 集成 ${at} 起不可用。发往 machine-b 上 codex Agent 的消息在排队，集成恢复后投递，不用重发。`,
      ),
    ],
  ]);
  f.starts.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated, [
    [
      'a',
      'om_dm_1',
      notice(`machine-b 上 codex 的 Agent 集成不可用 ${at} 开始、${wallTime(f.clock.now, f.clock.now)} 结束。`).card,
    ],
  ]);
});

// A failed delivery ends when one goes, and also when its inputs failed or its session closed (see Sessions.machineWaits): the message
// that says it ended cannot say that the inputs go.
test('an input whose delivery keeps failing is told with the agents and the failure, and once it is over only that the failing ended', async () => {
  const f = overWaits();
  f.waits.push({
    machine: 'm',
    reason: 'delivery_failed',
    since: start,
    detail: 'server_unavailable',
    sessions: [
      { session: 's1', labels: { plugin: 'topic', topic: 's1' }, kind: 'claude', title: '修登录' },
      { session: 's2', labels: { plugin: 'topic', topic: 's2' }, kind: 'codex', title: '评审改动' },
    ],
  });
  f.clock.now += 30000;
  await f.notices.tick();
  const at = wallTime(start, f.clock.now);
  assert.deepEqual(f.posted, [
    [
      'a',
      'ou_user',
      notice(
        `machine-b 上 Agent「修登录」「评审改动」的输入 ${at} 起投递失败（server_unavailable），控制面在重试。输入在排队，投递成功后不用重发。`,
      ),
    ],
  ]);
  f.waits.length = 0;
  await f.notices.tick();
  assert.deepEqual(f.updated, [
    [
      'a',
      'om_dm_1',
      notice(
        `machine-b 上 Agent「修登录」「评审改动」的输入投递失败 ${at} 开始、${wallTime(f.clock.now, f.clock.now)} 结束。`,
      ).card,
    ],
  ]);
});

test('nothing is told and nothing said to be over in the first 30 seconds after the control plane starts, while the clients connect again', async () => {
  const f = overWaits();
  // A message that a control plane before this one sent, of a wait that has not ended.
  const told = {
    machine: 'm',
    subject: 'machine' as const,
    reason: 'runtime_unreachable' as const,
    since: start - 600000,
  };
  f.store.data.outageNotices.push({
    ...told,
    apps: ['a'],
    messages: [{ appId: 'a', chat: 'ou_user', id: 'om_old' }],
    text: 'x',
  });
  f.waits.push({ ...runtimeWait(start), reason: 'journal_paused' });
  f.clock.now += 29999;
  await f.notices.tick();
  assert.deepEqual([f.posted, f.updated, f.store.data.outageNotices.length], [[], [], 1]);
  f.clock.now += 1;
  await f.notices.tick();
  assert.equal(f.posted.length, 1);
  assert.equal(f.updated.length, 1, 'the wait that is no longer listed is over once the 30 seconds are');
});

test('a start that waits on a machine whose pause is not 30 seconds old tells nothing, not even of the kind of its agent', async () => {
  const f = overWaits();
  f.clock.now += 60000;
  f.starts.push({ since: start, machines: ['m'], kind: 'codex' });
  f.pauses.m = { reason: 'runtime_unreachable', since: f.clock.now - 10000 };
  await f.notices.tick();
  assert.deepEqual(f.posted, []);
  f.clock.now += 20000;
  await f.notices.tick();
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(lost(f.clock.now - 30000, f.clock.now))]]);
});

// A message for a pause of a machine says that the machine is back only once the session layer no longer has it paused: a topic that stops
// waiting on the machine, as one that started on another machine, failed, or lost its binding, is no reason to say so. The message stays
// as it is while the machine is paused, as Sessions.machineWaits keeps the sessions of a paused machine that closed.
test('a start that stops waiting on a machine that is still paused leaves its message as it is, and the message says that the machine is back once its pause ends', async () => {
  const f = overWaits();
  f.starts.push({ since: start, machines: ['m'] });
  f.pauses.m = { reason: 'machine_offline', since: start };
  f.clock.now += 30000;
  await f.notices.tick();
  const waiting = `machine-b 的 norn 客户端 ${wallTime(start, f.clock.now)} 起与控制面断开连接。发往 machine-b 上 Agent 的消息在排队，连接恢复后投递，不用重发。`;
  assert.deepEqual(f.posted, [['a', 'ou_user', notice(waiting)]]);
  f.starts.length = 0;
  for (let i = 0; i < 9; i++) {
    f.clock.now += 10000;
    await f.notices.tick();
  }
  assert.deepEqual([f.posted.length, f.updated], [1, []], 'the machine is still paused');
  delete f.pauses.m;
  await f.notices.tick();
  assert.deepEqual(f.updated, [
    [
      'a',
      'om_dm_1',
      notice(
        `machine-b 的 norn 客户端与控制面的连接 ${wallTime(start, f.clock.now)} 断开、${wallTime(f.clock.now, f.clock.now)} 恢复，排队的消息已开始投递。`,
      ).card,
    ],
  ]);
});

// A machine that the owner disabled or removed comes back as nothing: what its message said ends there, from when to when, without saying
// that the machine is back or that anything goes to its agents.
for (const how of ['disabled', 'removed'])
  test(`the message for a paused machine that the owner ${how} says only from when to when it was told, not that the machine is back`, async () => {
    const f = overWaits();
    f.starts.push({ since: start, machines: ['m'] });
    f.pauses.m = { reason: 'machine_offline', since: start };
    f.clock.now += 30000;
    await f.notices.tick();
    assert.equal(f.posted.length, 1);
    f.clock.now += 10000;
    if (how === 'disabled') f.store.data.machines[0].enabled = false;
    else f.store.data.machines.length = 0;
    await f.notices.tick();
    // The message names the machine as it did while the wait went on, also once the machine is gone.
    const name = 'machine-b';
    assert.deepEqual(f.updated, [
      [
        'a',
        'om_dm_1',
        notice(
          `${name} 的 norn 客户端与控制面断开连接 ${wallTime(start, f.clock.now)} 开始、${wallTime(f.clock.now, f.clock.now)} 结束。`,
        ).card,
      ],
    ]);
    f.clock.now += 10000;
    await f.notices.tick();
    assert.deepEqual([f.posted.length, f.updated.length], [1, 1]);
  });
