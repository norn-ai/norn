import test from 'node:test';
import { Store } from '../store/core.ts';
import { idleExitMs } from './lifecycle.ts';
import { coded, later, topicFixture, withProjects, webapp, assert } from '../testing/fixtures.ts';
import type { TopicOptions } from '../testing/fixtures.ts';
import type { ListedAgent } from '../machines/runtime.ts';
import type { Topic } from '../store/state.ts';

// The agent of a topic that Bridge started exits once it has been idle for 2 hours with nothing happening in its topic, and the next
// message brings it back in the session it recorded (see Lifecycle.exitIdle).

const hour = 3600000;
const exitLine = (t: Topic) => `${t.agentName}：空闲 2 小时，Agent 已退出，下一条消息会恢复会话`;

// A topic of project webapp whose agent finished the turn of its first message at the fixture's clock, which the test moves on: the agent
// reports done and session s-1, which its machine can resume, and a list showed Bridge so, which started the idle time. f.sync() hands the
// topics the agents as they are now, f.closed() names the agents that Bridge closed, and f.idleFor(ms) moves the clock and syncs.
async function idleFixture(options: TopicOptions = {}) {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') },
    f = topicFixture({ ...options, now: () => clock.at });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  f.fake.sessions.push('s-1');
  await f.send({ messageId: 'om_1', content: '修复登录页' });
  const t = f.store.data.topics[0];
  Object.assign(f.rt.agents[0], { session: 's-1', status: 'done', stateSeq: 2 });
  const sync = () => f.topics.sync(f.m, f.rt.agents);
  await sync();
  for (const sent of [f.rt.calls, f.replies, f.api, f.reacted, f.unreacted, f.removed, f.launched, f.prepared])
    sent.length = 0;
  return {
    ...f,
    t,
    clock,
    sync,
    closed: () => f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent),
    async idleFor(ms: number) {
      clock.at += ms;
      await sync();
    },
  };
}

test('an agent that has been idle for 2 hours, with nothing happening in its topic, is closed and the topic ends quietly: no notice, its task open and its attachments kept, one line in the log; the next message resumes its session', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    assert.equal(idleExitMs, 2 * hour);
    t.attachmentDir = '/ws/g/' + t.id + '/.herdr-bridge/' + t.id;
    await f.idleFor(2 * hour - 1);
    assert.deepEqual([t.state, f.closed()], ['ready', []]);
    await f.idleFor(1);
    assert.deepEqual(f.closed(), ['a1']);
    assert.deepEqual([t.state, t.endedAt, new Store(f.dir).data.topics[0].state], ['closed', f.clock.at, 'closed']);
    assert.equal(f.tasks.get(t.taskId!).state, 'open');
    // Nothing goes to Feishu, and the directory of its attachments stays for the session that comes back.
    assert.deepEqual([f.replies, f.api, f.removed, t.attachmentDir], [[], [], [], t.attachmentDir]);
    const { at, ...log } = f.store.data.logs.at(-1)!;
    assert.deepEqual(log, { kind: 'Agent 会话', message: exitLine(t), level: 'info' });
    // A later list without the agent finds the topic ended already, so the agent does not count as gone unexpectedly.
    await f.topics.sync(f.m, []);
    assert.deepEqual([f.replies, f.store.data.logs.at(-1)!.message], [[], exitLine(t)]);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    assert.deepEqual(
      [t.state, f.launched.map((l) => (l[1] as { resume?: string }).resume), f.replies],
      ['ready', ['s-1'], []],
    );
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'a2', text: '接着做' }]],
    );
  } finally {
    f.close();
  }
});

test('the 2 hours start again with every change of the agent and with every prompt that Bridge gives it, also while a list still shows the agent as it was, and they go on across a restart', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    // The agent changes, as it does when someone types into its terminal.
    await f.idleFor(hour);
    Object.assign(f.rt.agents[0], { status: 'working', stateSeq: 3 });
    await f.sync();
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 4 });
    await f.idleFor(hour);
    await f.idleFor(2 * hour - 1);
    assert.deepEqual(f.closed(), []);
    // A topic in the background has no COT and no reaction that would show a turn: a prompt starts the 2 hours again by itself, while the
    // runtime still lists the agent idle as it was before.
    t.background = true;
    t.rootId = '';
    await f.topics.deliver(f.deps.app('a'), f.b, t, { messageId: '', content: '再看一下', fromAsker: true });
    await f.idleFor(1);
    await f.idleFor(2 * hour - 1);
    assert.deepEqual([f.closed(), t.state], [[], 'ready']);
    // Bridge restarted: what the lists showed is on disk.
    const restarted = f.restart();
    const again = restarted.store.data.topics[0];
    f.clock.at += 1;
    await restarted.topics.sync(f.m, f.rt.agents);
    assert.deepEqual([f.closed(), again.state], [['a1'], 'closed']);
  } finally {
    f.close();
  }
});

test('what other topics gave back starts the 2 hours again once it is handed to the agent, also for a topic in the background, whose agent a list may still show idle as before', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    t.background = true;
    t.rootId = '';
    t.handbacks = [
      { id: 'h', text: '[Bridge] 你在后台问的话题「评审」（话题 ID x）回复了：\n可以合并', notice: '已交给', at: 0 },
    ];
    await f.idleFor(3 * hour);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].agent),
      ['a1'],
    );
    // The time starts with the next list.
    await f.idleFor(1);
    await f.idleFor(2 * hour - 1);
    assert.deepEqual([f.closed(), t.state], [[], 'ready']);
    await f.idleFor(1);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'closed']);
  } finally {
    f.close();
  }
});

test('only a topic that the next message brings back with its context exits: one that Bridge started, not adopted, not a session of the resident agent, whose recorded session a start resumes', async () => {
  const cases: [string, (f: Awaited<ReturnType<typeof idleFixture>>) => void][] = [
    ['adopted', (f) => (f.t.adopted = { kind: 'claude', session: 's-1' })],
    ['of before the projects', (f) => delete f.t.routed],
    ['a session of the resident agent', (f) => (f.t.resident = { posted: [] })],
    [
      'without a recorded session',
      (f) => {
        delete f.t.session;
        delete f.rt.agents[0].session;
      },
    ],
    ['whose configuration is now of another kind', (f) => (f.config.kind = 'codex')],
    [
      'of an Antigravity conversation recorded without its directory',
      (f) => {
        f.config.kind = 'agy';
        f.rt.agents[0].kind = 'agy';
        f.t.session = { agent: 'agy', id: 's-1' };
      },
    ],
  ];
  for (const [name, change] of cases) {
    const f = await idleFixture();
    try {
      change(f);
      await f.idleFor(3 * hour);
      assert.deepEqual([f.closed(), f.t.state], [[], 'ready'], name);
    } finally {
      f.close();
    }
  }
});

test('nothing is closed while something waits on the agent: a turn, a confirmation, a COT or a marked message, a request card, digests or replies of other topics, an end that it asked for, a reply not relayed yet, a schedule that it submitted, or a draft that the owner still decides on', async () => {
  const draft = async (f: Awaited<ReturnType<typeof idleFixture>>) => {
    const output = f.tasks.addOutput(f.t.taskId!, { text: '发给群里' });
    return f.tasks.deliver(output.id, { sink: 'as-owner', to: { chatId: 'oc_x', chatName: '群', chatType: 'group' } });
  };
  const cases: [string, (f: Awaited<ReturnType<typeof idleFixture>>, agent: ListedAgent) => unknown][] = [
    ['the agent works', (_f, agent) => (agent.status = 'working')],
    ['the agent waits for a confirmation', (_f, agent) => (agent.status = 'blocked')],
    ['the agent waits on a request', (_f, agent) => (agent.requestIds = [3])],
    ['a COT is open', (f) => (f.t.cot = { origin: 'om_1', stateSeq: 2, toolSeq: 0, waiting: false } as Topic['cot'])],
    ['a message is marked', (f) => (f.t.reactions = [{ messageId: 'om_2', reactionId: 'r_om_2', stateSeq: 2 }])],
    ['a request card is open', (f) => (f.t.cards = [{ requestId: 3, messageId: 'om_card', title: 'Bash' }])],
    [
      'a digest waits',
      (f) => (f.t.digests = { pending: [{ key: 'k', text: '摘要', at: 0 }], dropped: 0, keys: ['k'] }),
    ],
    ['a reply of another topic waits', (f) => (f.t.handbacks = [{ id: 'h', text: '回复', notice: '已交给', at: 0 }])],
    ['an end that it asked for', (f) => (f.t.endRequest = { outcome: 'achieved', reason: '做完了', stateSeq: null })],
    ['a reply that is not relayed yet', (_f, agent) => (agent.replySeq = 1)],
    [
      'a schedule that it submitted waits for its card',
      (f) => (f.t.proposal = { id: 'p', messageId: 'om_p', expiresAt: f.clock.at + 1 } as Topic['proposal']),
    ],
    ['a draft waits for the owner', (f) => draft(f)],
    [
      'a draft that failed to go out waits for the owner',
      async (f) => {
        f.fake.fail.ownerSend = Error('飞书拒绝了');
        await f.tasks.decide((await draft(f)).id, true);
      },
    ],
  ];
  for (const [name, change] of cases) {
    const f = await idleFixture();
    try {
      f.clock.at += 3 * hour;
      const agent = { ...f.rt.agents[0] };
      assert.equal(f.topics.lifecycle.idleExitDue(f.t, agent), true, name);
      await change(f, agent);
      assert.equal(f.topics.lifecycle.idleExitDue(f.t, agent), false, name);
    } finally {
      f.close();
    }
  }
  // A draft that the owner decided on waits for nothing.
  const f = await idleFixture();
  try {
    f.clock.at += 3 * hour;
    await f.tasks.decide((await draft(f)).id, true);
    assert.equal(f.topics.lifecycle.idleExitDue(f.t, f.rt.agents[0]), true);
  } finally {
    f.close();
  }
});

test('a topic does not exit while a topic that it asked or opened still works on something that it will tell it of: one that starts, or one whose agent the latest list did not find idle', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.send({ messageId: 'om_2', content: '评审一下' });
    const asked = f.store.data.topics[1];
    asked.askedBy = t.id;
    asked.background = true;
    Object.assign(f.rt.agents[1], { status: 'working', stateSeq: 2 });
    await f.idleFor(3 * hour);
    assert.deepEqual([f.closed(), t.state], [[], 'ready']);
    asked.state = 'starting';
    await f.idleFor(hour);
    assert.deepEqual(f.closed(), []);
    // An opened topic counts like an asked one.
    Object.assign(asked, { state: 'ready', askedBy: undefined, background: undefined, openedBy: t.id });
    await f.idleFor(hour);
    assert.deepEqual(f.closed(), []);
    // Once its agent is idle, the topic that it opened has nothing more on the way: what it says from then on comes from a turn that
    // someone else starts. The list that finds it idle comes first, and the next one closes the agent of the topic that opened it.
    f.rt.agents[1].status = 'idle';
    await f.idleFor(1);
    await f.idleFor(1);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'closed']);
  } finally {
    f.close();
  }
});

test('a topic that asked another stays until the reply of the turn that the other just finished is handed back, however long it waited', async () => {
  const f = await idleFixture();
  try {
    // The asked topic is the older one, so that each list looks at it first.
    const asked = f.t;
    await f.send({ messageId: 'om_2', content: '请评审' });
    const asker = f.store.data.topics[1];
    Object.assign(asked, { askedBy: asker.id, background: true });
    Object.assign(f.rt.agents[0], { status: 'working', stateSeq: 3 });
    Object.assign(f.rt.agents[1], { session: 's-1', status: 'done', stateSeq: 2 });
    await f.sync();
    await f.idleFor(3 * hour);
    assert.deepEqual(f.closed(), []);
    f.rt.calls.length = 0;
    // Its turn ends with a reply, which takes a while to read.
    f.rt.replies.a1 = [{ seq: 1, text: '可以合并' }];
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 4, replySeq: 1 });
    f.rt.on.replies = async (params, run) => {
      await later(20);
      return run(params);
    };
    await f.sync();
    assert.deepEqual([f.closed(), asker.state], [[], 'ready']);
    await f.sync();
    assert.deepEqual([f.closed(), f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].agent)], [[], ['a2']]);
  } finally {
    f.close();
  }
});

test('the topic that opened or asked a topic whose agent exits idle hears nothing of it: the agent did not go unexpectedly, and the task goes on', async () => {
  const f = await idleFixture();
  try {
    await f.send({ messageId: 'om_2', content: '修登录' });
    await f.send({ messageId: 'om_3', content: '评审' });
    const [opener, opened, asked] = f.store.data.topics;
    opened.openedBy = opener.id;
    Object.assign(asked, { askedBy: opener.id, background: true });
    // The opener works, so that it stays while the others exit.
    Object.assign(f.rt.agents[0], { status: 'working', stateSeq: 3 });
    for (const agent of f.rt.agents.slice(1)) Object.assign(agent, { session: 's-1', status: 'done', stateSeq: 2 });
    await f.sync();
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), opened.state, asked.state], [['a2', 'a3'], 'closed', 'closed']);
    assert.deepEqual([opener.state, opener.handbacks, f.replies], ['ready', undefined, []]);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '话题进展' || l.kind === '话题通知'),
      [],
    );
  } finally {
    f.close();
  }
});

test('a message that comes while the agent is being closed waits for the close and then resumes the session, keeping its reaction', async () => {
  // Without a COT, which would take the place of its reaction, the message keeps its reaction until its turn ends.
  const f = await idleFixture({ cot: false });
  const { t } = f;
  try {
    let sent: Promise<unknown> | undefined;
    f.rt.on.close = async (params, run) => {
      sent = f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      await null;
      return run(params);
    };
    await f.idleFor(2 * hour);
    await sent;
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'close', 'list', 'start', 'claim', 'prompt'],
    );
    assert.deepEqual(
      [t.state, t.agent, f.launched.map((l) => (l[1] as { resume?: string }).resume)],
      ['ready', 'a2', ['s-1']],
    );
    assert.deepEqual(
      [f.reacted.map((r) => r[1]), f.unreacted, t.reactions.map((r) => r.messageId)],
      [['om_2'], [], ['om_2']],
    );
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

test('a close that fails ends the topic quietly when the agent went all the same, and otherwise leaves it, says so in the log and tries again after another 2 hours instead of with every list', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.rt.on.close = async () => {
      throw coded('runtime_refused', '关不掉');
    };
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'ready']);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
      [`${t.agentName}：空闲 2 小时，未能关闭 Agent，关不掉`],
    );
    await f.idleFor(2 * hour - 1);
    assert.deepEqual(f.closed(), ['a1']);
    // The close timed out, but the agent went: no other list counts it as gone unexpectedly.
    f.rt.on.close = async (params, run) => {
      await run(params);
      throw coded('timed_out', '超时');
    };
    await f.idleFor(1);
    assert.deepEqual([f.closed(), t.state, f.replies], [['a1', 'a1'], 'closed', []]);
    assert.equal(f.store.data.logs.at(-1)!.message, exitLine(t));
    assert.equal(f.tasks.get(t.taskId!).state, 'open');
  } finally {
    f.close();
  }
});

test('an agent that is gone by the time Bridge would close it went unexpectedly, which the topic that opened its topic hears as before', async () => {
  const f = await idleFixture();
  try {
    await f.send({ messageId: 'om_2', content: '修登录' });
    const [opener, opened] = f.store.data.topics;
    opened.openedBy = opener.id;
    Object.assign(f.rt.agents[0], { status: 'working', stateSeq: 3 });
    Object.assign(f.rt.agents[1], { session: 's-1', status: 'done', stateSeq: 2 });
    await f.sync();
    // The list that the sync got still has the agent; the one read in the queue of its topic no longer does.
    f.clock.at += 2 * hour;
    f.rt.on.list = async () => [f.rt.agents[0]];
    await f.sync();
    assert.deepEqual([f.closed(), opened.state], [[], 'closed']);
    assert.deepEqual(
      (opener.handbacks ?? []).map((h) => h.id),
      [`opened:${opened.id}:exited:${f.clock.at}`],
    );
    assert.equal(
      f.store.data.logs.some((l) => l.message === exitLine(opened)),
      false,
    );
  } finally {
    f.close();
  }
});

test('the sweep removes the attachments that a topic kept when its agent exited idle, with its workspace', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    t.attachmentDir = '/ws/g/' + t.id + '/.herdr-bridge/' + t.id;
    await f.idleFor(2 * hour);
    assert.deepEqual([t.state, f.removed], ['closed', []]);
    f.clock.at += 7 * 24 * hour + 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual(
      [t.swept, f.removed, t.attachmentDir],
      [true, [['m', '/ws/g/' + t.id + '/.herdr-bridge/' + t.id]], undefined],
    );
  } finally {
    f.close();
  }
});

test('a topic that comes back counts its 2 hours from its new agent, also when no prompt reached that agent yet', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    assert.equal(t.state, 'closed');
    f.rt.on.prompt = async () => {
      throw coded('timed_out', '超时');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    // The new agent lists the stateSeq that the one before had.
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 2 });
    await f.idleFor(1);
    await f.idleFor(2 * hour - 1);
    assert.deepEqual([t.state, f.closed()], ['ready', ['a1']]);
    await f.idleFor(1);
    assert.deepEqual([t.state, f.closed()], ['closed', ['a1', 'a2']]);
  } finally {
    f.close();
  }
});
