import test from 'node:test';
import path from 'node:path';
import { Store } from '../store/core.ts';
import { idleExitMs } from './lifecycle.ts';
import { ApiDigests } from './api-digests.ts';
import { Messages } from '../messages/messages.ts';
import { Outbox } from '../messages/outbox.ts';
import {
  coded,
  later,
  listed,
  loose,
  noJudgments,
  topicFixture,
  withProjects,
  webapp,
  assert,
} from '../testing/fixtures.ts';
import type { TopicOptions } from '../testing/fixtures.ts';
import type { ListedAgent } from '../machines/runtime.ts';
import type { Call } from '../store/core.ts';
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
    // A prompt starts the 2 hours again by itself, while the runtime still lists the agent idle as it was before.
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

// A topic that waits on another, which it asked or opened, need not stay to get what comes back: it exits idle like any other, and what
// comes back is kept on it and starts its agent again in its session (see Lifecycle.wake).

test('a topic that asked another exits idle while the other works, and is started again on its session and given the reply once free', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.send({ messageId: 'om_2', content: '评审一下' });
    const asked = f.store.data.topics[1];
    asked.askedBy = t.id;
    Object.assign(f.rt.agents[1], { status: 'working', stateSeq: 2 });
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), t.state, asked.state], [['a1'], 'closed', 'ready']);
    f.rt.calls.length = 0;
    f.launched.length = 0;
    // The turn of the other ends with a reply: it is kept on the topic that asked, whose agent starts again in its session.
    f.rt.replies.a2 = [{ seq: 1, text: '可以合并' }];
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 3, replySeq: 1 });
    await f.sync();
    assert.deepEqual([t.state, t.agent, resumes(f)], ['ready', 'a3', ['s-1']]);
    await f.sync();
    assert.deepEqual(
      prompts(f).map(([agent, text]) => [agent, text.includes('可以合并')]),
      [['a3', true]],
    );
  } finally {
    f.close();
  }
});

test('a topic that asked another exits idle while the other works, and is started again on its session and given the notice that the turn of the other ended without a reply', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.send({ messageId: 'om_2', content: '请评审' });
    const asked = f.store.data.topics[1];
    asked.askedBy = t.id;
    await f.send({ messageId: 'om_3', rootId: 'om_2', content: '请评审 MR !12' });
    Object.assign(f.rt.agents[1], { status: 'working', stateSeq: 3 });
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'closed']);
    f.rt.calls.length = 0;
    f.launched.length = 0;
    // The turn of the other ends without a reply, which two lists confirm.
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 4 });
    await f.sync();
    await f.sync();
    assert.deepEqual([t.state, t.agent, resumes(f)], ['ready', 'a3', ['s-1']]);
    await f.sync();
    assert.deepEqual(prompts(f), [
      [
        'a3',
        `[Bridge] 你在「个人助手」问的话题「${asked.title}」（话题 ID ${asked.id}）：Agent 结束了一轮，没有回复。`,
      ],
    ]);
  } finally {
    f.close();
  }
});

test('a topic that opened another exits idle while the other works, and is started again on its session and given the notice of what happened to the other once free', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.send({ messageId: 'om_2', content: '修登录' });
    const opened = f.store.data.topics[1];
    opened.openedBy = t.id;
    Object.assign(f.rt.agents[1], { status: 'working', stateSeq: 2 });
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'closed']);
    f.rt.calls.length = 0;
    f.launched.length = 0;
    // The agent of the other waits in its terminal, which two lists confirm.
    Object.assign(f.rt.agents[0], { status: 'blocked', stateSeq: 3 });
    await f.sync();
    await f.sync();
    assert.deepEqual([t.state, t.agent, resumes(f)], ['ready', 'a3', ['s-1']]);
    await f.sync();
    assert.deepEqual(prompts(f), [
      [
        'a3',
        `[Bridge] 你开的话题「${opened.title}」（话题 ID ${opened.id}）：Agent 正在终端里等待操作，要所有者到终端里处理。`,
      ],
    ]);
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
    asked.askedBy = opener.id;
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

test('a close that fails leaves the topic as it is when no fresh list can be read to tell whether the agent went', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.rt.on.close = async () => {
      f.rt.on.list = () => {
        throw coded('timed_out', '连接超时');
      };
      throw coded('runtime_refused', '关不掉');
    };
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), t.state], [['a1'], 'ready']);
    await f.idleFor(2 * hour - 1);
    assert.deepEqual(f.closed(), ['a1']);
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

// What Bridge hands to a topic whose agent exited idle reaches it as if the agent had stayed: it is kept on the topic, and the agent starts
// again in its session and gets it once free (see Lifecycle.wake).

// The prompts that the agents of fixture f got, as [agent, text], and the sessions that its launches resumed.
const prompts = (f: { rt: { calls: [string, Record<string, any>][] } }) =>
  f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => [c[1].agent, String(c[1].text)]);
const resumes = (f: { launched: unknown[][] }) => f.launched.map((l) => (l[1] as { resume?: string }).resume);

test('the assistant still sees a topic whose agent exited idle and hands it digests: the digest is kept, the agent starts again in its session and gets it once free; a topic that ended any other way is neither listed nor takes one', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    const api = new ApiDigests(f.store, {
      handovers: f.topics.handovers,
      tasks: f.tasks,
      judgments: noJudgments,
      channel: () => null,
    });
    await f.idleFor(2 * hour);
    assert.equal(t.state, 'closed');
    assert.deepEqual(
      api.context().topics.map((c) => [c.id, c.running]),
      [[t.id, false]],
    );
    const one = api.topic(t.id);
    assert.deepEqual([one.status, (one.body as { topic: { running: boolean } }).topic.running], [200, false]);
    assert.deepEqual(api.answer({ topicId: t.id, key: 'k1', text: '群里有人问登录页什么时候好' }), {
      status: 200,
      body: { topicId: t.id, key: 'k1', created: true, pending: 1 },
    });
    // The next list starts the agent again, which resumes the session; nothing is said in the thread.
    await f.sync();
    assert.deepEqual([t.state, t.agent, resumes(f), f.replies], ['ready', 'a2', ['s-1'], []]);
    assert.deepEqual([t.idleExited, api.context().topics[0].running], [undefined, true]);
    // Once free, it gets the digest, like any agent.
    await f.sync();
    assert.deepEqual(
      prompts(f).map(([agent, text]) => [agent, text.includes('群里有人问登录页什么时候好')]),
      [['a2', true]],
    );
    // Its agent goes unexpectedly now: the topic ended like any other, which the assistant no longer sees nor hands digests to.
    f.rt.agents = [];
    await f.topics.sync(f.m, []);
    assert.deepEqual([t.state, api.context().topics], ['closed', []]);
    assert.deepEqual(api.answer({ topicId: t.id, key: 'k2', text: '又有人问' }), {
      status: 409,
      body: { error: '话题当前没有运行中的 Agent 会话', code: 'topic_not_live' },
    });
  } finally {
    f.close();
  }
});

test('a topic that asked another and whose agent exited idle gets the reply of a later turn of the other: the owner continues the asked topic in its thread, its reply is kept on the asking topic, and that agent starts again to get it', async () => {
  const f = await idleFixture();
  try {
    const asker = f.t;
    await f.send({ messageId: 'om_2', content: '请评审 MR' });
    const asked = f.store.data.topics[1];
    asked.askedBy = asker.id;
    f.fake.sessions.push('s-2');
    Object.assign(f.rt.agents[1], { session: 's-2', status: 'done', stateSeq: 2 });
    await f.sync();
    await f.idleFor(2 * hour);
    assert.deepEqual([f.closed(), asker.state, asked.state], [['a1', 'a2'], 'closed', 'closed']);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_2', content: '再看一眼' });
    assert.deepEqual([asked.state, asked.agent], ['ready', 'a3']);
    f.rt.replies.a3 = [{ seq: 1, text: '看过了，可以合并' }];
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 2, replySeq: 1 });
    await f.sync();
    assert.equal(asker.handbacks?.length, 1);
    await f.sync();
    assert.deepEqual([asker.state, asker.agent], ['ready', 'a4']);
    await f.sync();
    assert.deepEqual(
      prompts(f).map(([agent, text]) => [agent, text.includes('看过了，可以合并')]),
      [
        ['a3', false],
        ['a4', true],
      ],
    );
  } finally {
    f.close();
  }
});

test('a topic that opened another and whose agent exited idle hears what happens to the other, and the outcome of a draft reaches a topic whose agent exited idle too: each is kept and starts the agent again', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    await f.send({ messageId: 'om_2', content: '另一件事' });
    const opened = f.store.data.topics[1];
    opened.openedBy = t.id;
    f.topics.handovers.tellProgress(opened, { kind: 'blocked' }, 5);
    const messages = new Messages(f.store, {
      tasks: f.tasks,
      topics: f.topics,
      handovers: f.topics.handovers,
      ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
      app: f.deps.app,
      owner: () => f.m,
      channel: () => 'fake-chat',
      call: loose<Call>(async () => ({})),
      send: async () => 'om_unused',
      judgments: noJudgments,
      judge: { timeoutMs: 60000 },
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      prefix: false,
    });
    const delivery = {
      id: 'del-1',
      target: { sink: 'as-owner', to: { chatId: 'oc_prod', chatName: '产品讨论', chatType: 'group' } },
    } as Parameters<Messages['tell']>[1];
    messages.tell(t, delivery, 'confirmed');
    assert.deepEqual([t.state, t.handbacks?.length, t.digests?.pending.length], ['closed', 1, 1]);
    f.rt.calls.length = 0;
    await f.sync();
    assert.equal(t.state, 'ready');
    await f.sync();
    const given = prompts(f)
      .filter(([agent]) => agent === t.agent)
      .map(([, text]) => text);
    assert.equal(given.length, 1);
    assert.ok(given[0].includes('你起草发到「产品讨论」的消息：所有者确认后发出了'));
    assert.ok(given[0].includes(`你开的话题「另一件事」（话题 ID ${opened.id}）`));
  } finally {
    f.close();
  }
});

test('a topic whose agent exited idle is not started for what came while its session runs in another terminal of the machine, which the start would refuse with every list; a start that fails says nothing in the thread and keeps what came for the next start', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    f.topics.handovers.hold(t, { key: 'k1', text: '摘要一' });
    // The owner resumed the session by hand in a pane of the machine.
    f.rt.agents.push(listed('w9:p1', { kind: 'claude', session: 's-1' }));
    f.rt.calls.length = 0;
    await f.sync();
    await f.sync();
    assert.deepEqual([t.state, f.rt.calls, f.replies], ['closed', [], []]);
    f.rt.agents = [];
    f.fake.fail.launch = Error('准备启动失败');
    await f.sync();
    assert.deepEqual([t.state, t.digests?.pending.length, f.replies], ['failed', 1, []]);
    // Failed, it waits for a message like any topic whose start failed, and its agent then gets what came.
    delete f.fake.fail.launch;
    await f.sync();
    assert.equal(t.state, 'failed');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    // Both the start that failed and this one resume the session.
    assert.deepEqual([t.state, t.agent, resumes(f)], ['ready', 'a2', ['s-1', 's-1']]);
    // Once the turn of that message ends, the agent gets the digest.
    Object.assign(f.rt.agents[0], { status: 'done', stateSeq: 2 });
    await f.sync();
    assert.deepEqual(
      prompts(f).map(([agent, text]) => [agent, text.includes('摘要一')]),
      [
        ['a2', false],
        ['a2', true],
      ],
    );
  } finally {
    f.close();
  }
});

test('what comes back while a topic that exited idle starts again for something earlier is kept, and given once its agent is ready', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    assert.deepEqual([t.state, t.idleExited], ['closed', true]);
    f.topics.handBackFromBackground(t.id, { id: 'ask-1:1:t', text: '第一条', title: '评审', kind: 'progress' });
    // The start that the first one causes is held, so that the second comes while the topic starts.
    let release = () => {};
    f.rt.on.start = (params, run) =>
      new Promise((resolve) => {
        release = () => resolve(run(params));
      });
    const waking = f.sync();
    for (let round = 0; round < 200 && t.state !== 'starting'; round++) await new Promise((r) => setImmediate(r));
    assert.equal(t.state, 'starting');
    f.topics.handBackFromBackground(t.id, { id: 'ask-1:2:t', text: '第二条', title: '评审', kind: 'reply' });
    release();
    await waking;
    await f.sync();
    await f.sync();
    const prompts = f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => String(c[1].text));
    assert.ok(
      prompts.some((p) => p.includes('第二条')),
      'the hand-back that came while the topic started reached its agent',
    );
  } finally {
    f.close();
  }
});
