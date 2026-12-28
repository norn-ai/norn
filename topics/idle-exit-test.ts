import test from 'node:test';
import { Store } from '../server/storage.ts';
import { idleExitMs } from './lifecycle.ts';
import { topicConsumer } from './topics.ts';
import { assert, coded, notice, replyOf, topicFixture, until, withProjects, webapp } from '../testing/fixtures.ts';
import type { SessionEvent } from '../sessions/session-types.ts';
import type { TopicOptions } from '../testing/fixtures.ts';

// The agent of a topic that Bridge started exits once it has been idle for 2 hours, which the session layer sees to (see
// SessionSpec.idleExitAfter); the topic stays open, and the next message brings the agent back on its conversation. A topic whose session
// shows no activity for 7 days is closed by the sweep, and a later message opens a new session on the conversation it kept.

const hour = 3600000;
const day = 24 * hour;

// A topic of project webapp whose agent finished the turn of its first message at the fixture's clock, which the test moves on: the agent
// reports the conversation s-1, which its machine can resume. f.idleFor(ms) moves the clock and runs the tick of the control plane,
// f.closed() names the agents that were closed.
async function idleFixture(options: TopicOptions = {}) {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') };
  const f = topicFixture({ ...options, now: () => clock.at });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  f.fake.sessions.push('s-1');
  await f.send({ messageId: 'om_1', content: '修复登录页' });
  await f.settle();
  const t = f.store.data.topics[0];
  f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
  f.says('a1', '好了');
  f.endTurn('a1');
  await f.commit();
  for (const sent of [f.rt.calls, f.replies, f.api, f.reacted, f.unreacted, f.removed, f.launched, f.prepared])
    sent.length = 0;
  return {
    ...f,
    t,
    clock,
    closed: () => f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent),
    async idleFor(ms: number) {
      clock.at += ms;
      await f.tick();
    },
  };
}

type IdleFixture = Awaited<ReturnType<typeof idleFixture>>;

const resumes = (f: { launched: unknown[][] }) => f.launched.map((l) => (l[1] as { resume?: string }).resume);

test('an agent that has been idle for 2 hours is closed and the topic stays open without a word in the thread, its task open and its attachments kept; the next message starts the agent again on its conversation', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    assert.equal(idleExitMs, 2 * hour);
    t.attachmentDir = '/ws/g/' + t.id + '/.herdr-bridge/' + t.id;
    await f.idleFor(2 * hour - 1);
    assert.deepEqual([t.state, f.closed()], ['open', []]);
    await f.idleFor(1);
    assert.deepEqual([t.state, f.closed()], ['open', ['a1']]);
    assert.equal(new Store(f.dir).data.topics[0].state, 'open');
    assert.equal(f.tasks.get(f.store.links.idFor(t.id)!).state, 'open');
    // Nothing goes to Feishu, and the directory of its attachments stays for the agent that comes back.
    assert.deepEqual([f.replies, f.api, f.removed, t.attachmentDir], [[], [], [], t.attachmentDir]);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual([t.state, resumes(f), f.replies], ['open', ['s-1'], []]);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'a2', text: '接着做' }]],
    );
  } finally {
    f.close();
  }
});

test('a missing reply sequence does not hold a resumed turn open and a later reply still reaches the thread once', async () => {
  const f = await idleFixture();
  try {
    await f.idleFor(2 * hour);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    const session = f.t.session!;
    await f.sessions.subscribe(session, { external: 'outcomes' }, ['turn.ended', 'failed']);
    const agent = f.agentOf('a2');
    delete agent.replySeq;
    f.endTurn('a2');
    await f.commit();
    await f.commit();
    f.clock.at += 7 * 60000;
    f.rt.stream('a2').emit({ type: 'resume', resume: 's-1' });
    f.rt.stream('a2').emit({ type: 'turn.started' });
    f.rt.stream('a2').reply('已修复');
    await f.commit();
    await f.commit();
    const outcomes: SessionEvent[] = [];
    const stop = f.sessions.consume('outcomes', (event) => outcomes.push(event));
    await f.settle();
    stop();
    assert.deepEqual(
      outcomes.map(({ cursor, at, ...outcome }) => outcome),
      [
        {
          session,
          type: 'turn.ended',
          reason: 'completed',
          turnId: 'turn-7',
          inputs: ['msg:om_2'],
          replied: false,
          interrupted: false,
        },
      ],
    );
    assert.deepEqual(f.replies, [
      ['a', 'oc_1', 'om_1', notice('这一轮没有最终回复。你可以在话题里追问处理结果。')],
      ['a', 'oc_1', 'om_1', replyOf('已修复')],
    ]);
  } finally {
    f.close();
  }
});

test('the agent of a topic that Bridge started is closed for idleness only when nothing happens in 2 hours: what the agent does starts the time again', async () => {
  const f = await idleFixture();
  try {
    await f.idleFor(hour);
    // The agent does something, as when someone types into its terminal.
    f.says('a1', '又想到一点');
    f.endTurn('a1');
    await f.commit();
    await f.idleFor(2 * hour - 1);
    assert.deepEqual(f.closed(), []);
    await f.idleFor(1);
    assert.deepEqual(f.closed(), ['a1']);
  } finally {
    f.close();
  }
});

test('an agent that is working on a turn is not closed for idleness however long the turn takes', async () => {
  const f = await idleFixture();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再看一下' });
    await f.settle();
    f.says('a1', '在看');
    await f.commit();
    await f.idleFor(3 * hour);
    assert.deepEqual(f.closed(), []);
    f.endTurn('a1');
    await f.commit();
    await f.idleFor(2 * hour);
    assert.deepEqual(f.closed(), ['a1']);
  } finally {
    f.close();
  }
});

test('a message that comes while the agent is being closed for idleness waits for the close and then reaches the agent started again on its conversation, keeping its reaction', async () => {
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
    await f.settle();
    assert.deepEqual([t.state, resumes(f)], ['open', ['s-1']]);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'a2', text: '接着做' }]],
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

test('a close for idleness that fails leaves the topic as it was and says nothing in the thread: a later tick closes the agent, and the next message resumes it', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.rt.on.close = async () => {
      throw coded('runtime_refused', '关不掉');
    };
    await f.idleFor(2 * hour);
    assert.deepEqual([t.state, f.replies], ['open', []]);
    await f.idleFor(10000);
    assert.deepEqual(f.closed(), ['a1', 'a1']);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual([resumes(f), f.rt.calls.filter((c) => c[0] === 'prompt').length], [['s-1'], 1]);
  } finally {
    f.close();
  }
});

// The topic of an agent that was idle for a week: the sweep (once a day) ends its session.

// Puts a file in the attachment directory of the topic, as an image that a person sent would.
function withAttachments(f: IdleFixture) {
  f.t.attachmentDir = '/ws/g/' + f.t.id + '/.herdr-bridge/' + f.t.id;
  return f.t.attachmentDir;
}

test('a topic reopens with resume after age-out: its session closes after 7 days without activity, keeping its conversation and removing its workspace and attachments, and the next message in the thread starts the agent again on that conversation and reaches it', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    const attachments = withAttachments(f);
    const first = t.session;
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    // The session closed and the topic ended without a word in the chat; its conversation and its task are kept.
    assert.equal((await f.sessions.get(first!)).status, 'closed');
    assert.deepEqual(
      [t.state, t.conversation, t.swept, f.replies, f.tasks.get(f.store.links.idFor(t.id)!).state],
      ['closed', 's-1', true, [], 'open'],
    );
    assert.deepEqual(
      [f.dropped.length, f.removed, t.attachmentDir],
      [1, [['m', attachments]], undefined],
      'the workspace and the attachments are removed',
    );
    // The next message in the thread opens a new session on the conversation, in the same workspace and branch.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '一周后接着做' });
    await f.settle();
    assert.deepEqual(
      f.prepared.map((p) => [
        (p[1] as { topicId: string; branch?: string }).topicId,
        (p[1] as { branch?: string }).branch,
      ]),
      [[t.id, 'feat/add-login']],
    );
    assert.deepEqual([t.state, t.swept, resumes(f)], ['open', undefined, ['s-1']]);
    assert.notEqual(t.session, first, 'the closed session keeps its id');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'a2', text: '一周后接着做' }]],
    );
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

test('a topic whose agent exited for idleness and that stayed quiet for a week is aged out as well, and reopens with resume', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    assert.deepEqual([t.state, f.closed()], ['open', ['a1']]);
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([t.state, t.conversation], ['closed', 's-1']);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual([t.state, resumes(f).at(-1)], ['open', 's-1']);
    assert.deepEqual(f.rt.calls.filter((c) => c[0] === 'prompt').at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
  } finally {
    f.close();
  }
});

// Lets what does not wait for an answer that a test holds back go as far as it can.
async function drain() {
  for (let round = 0; round < 100; round++) await new Promise((resolve) => setImmediate(resolve));
}

test('a topic that opens again while the workspace of its age-out is being removed works in a workspace that is there: the start waits for the removal and prepares the workspace again', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    let finishRemoval!: () => void;
    f.fake.removing = new Promise<void>((resolve) => (finishRemoval = resolve));
    f.clock.at += 7 * day + 1;
    const sweeping = f.topics.lifecycle.sweep();
    await until(() => f.dropped.length === 1, 'the removal of the workspace started');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await drain();
    finishRemoval();
    await sweeping;
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a2'), ['接着做']);
    assert.deepEqual(f.workspaces(), [['m', `/ws/g/${t.id}`]], 'the workspace of the open topic is on its machine');
  } finally {
    f.close();
  }
});

// Hands the agent of topic t what another session hands it (see Topics.handOff): the reply of a topic that it asked.
const handOff = (f: IdleFixture, id: string, text: string) =>
  f.topics.handOff({ external: topicConsumer(f.t.id) }, { id, text });

test('what another session hands a topic whose agent exited idle and then cannot start again is kept: the agent gets it once it started again for the next message, and the thread says nothing of the hand-over', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    await f.idleFor(2 * hour);
    f.fake.fail.launch = coded('launch_failed', '准备启动参数失败');
    await handOff(f, 'relay:7', '[Bridge] 会话「评审」回复了：\n通过');
    await f.settle();
    delete f.fake.fail.launch;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a2'), ['接着做', '[Bridge] 会话「评审」回复了：\n通过']);
    assert.deepEqual(f.replies, []);
    // What was kept joined the turn of the next message: the thread gets that turn's reply, once, and nothing about the hand-over.
    f.endTurn('a2', '做完了');
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('做完了')],
    );
  } finally {
    f.close();
  }
});

test('what is handed to a topic with a full text besides keeps both when it goes back to wait for the next start of the agent, which then gets the one that it may read by then', async () => {
  const f = await idleFixture();
  try {
    let readsFull = true;
    f.fake.readsFull = () => readsFull;
    await f.idleFor(2 * hour);
    f.fake.fail.launch = coded('launch_failed', '准备启动参数失败');
    for (const n of [1, 2])
      await f.topics.handOff(
        { external: topicConsumer(f.t.id) },
        { id: `event:${n}`, text: `第 ${n} 个有变化`, full: `第 ${n} 个检查失败` },
      );
    await f.settle();
    assert.deepEqual(
      f.t.carry?.map((x) => [x.text, x.full]),
      [
        ['第 1 个有变化', '第 1 个检查失败'],
        ['第 2 个有变化', '第 2 个检查失败'],
      ],
    );
    delete f.fake.fail.launch;
    readsFull = false;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(f.prompts('a2').join('\n\n').split('\n\n'), ['接着做', '第 1 个有变化', '第 2 个有变化']);
  } finally {
    f.close();
  }
});

test('a topic that aged out and cannot start again tries once for what other sessions hand it, and its thread hears so once; what they hand it later waits without trying again, and the next message of the thread tries again, whose agent then gets all of it', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    f.fake.fail.prepare = coded('prepare_failed', '准备工作目录失败');
    for (const n of [1, 2, 3]) {
      await handOff(f, `relay:${n}`, `进展 ${n}`);
      await f.settle();
    }
    assert.equal(f.prepared.length, 1, 'one start was tried');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
    delete f.fake.fail.prepare;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    f.endTurn('a2');
    await f.commit();
    await f.commit();
    assert.equal(t.state, 'open');
    assert.equal(f.prompts('a2')[0], '接着做');
    assert.deepEqual(
      ['进展 1', '进展 2', '进展 3'].map((text) => f.prompts('a2').join('\n').split(text).length - 1),
      [1, 1, 1],
      'the agent gets each once',
    );
  } finally {
    f.close();
  }
});

test('a run of a schedule into a topic whose start failed tries to start it again, as a message of its thread does', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    f.fake.fail.prepare = coded('prepare_failed', '准备工作目录失败');
    await handOff(f, 'relay:1', '进展 1');
    await f.settle();
    delete f.fake.fail.prepare;
    await f.topics.promptRun(t, { messageId: 'om_run', content: '写周报' });
    await f.settle();
    f.endTurn('a2');
    await f.commit();
    await f.commit();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a2'), ['进展 1', '写周报']);
  } finally {
    f.close();
  }
});

test('a message that waits in the queue of its topic when the sweep finds a week without activity is answered by the agent, and the topic stays open', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    // Something of the topic runs in its queue, so that the message and then the close of the sweep wait behind it.
    let release!: () => void;
    const holding = f.topics.queue(t, () => new Promise<void>((resolve) => (release = resolve)));
    f.clock.at += 7 * day + 1;
    const sending = f.send({ messageId: 'om_2', rootId: 'om_1', content: '一周后接着做' });
    const sweeping = f.topics.lifecycle.sweep();
    await drain();
    release();
    await Promise.all([holding, sending, sweeping]);
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual([f.closed(), f.dropped.length], [[], 0], 'the agent and its workspace stay');
    assert.deepEqual(f.prompts('a1'), ['一周后接着做']);
    f.endTurn('a1', '接着做好了');
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('接着做好了')],
    );
  } finally {
    f.close();
  }
});

test('a topic with activity in the last 7 days is not aged out, however old it is', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.clock.at += 6 * day;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还在做' });
    await f.settle();
    f.says('a1', '收到');
    f.endTurn('a1');
    await f.commit();
    f.clock.at += 6 * day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([t.state, f.dropped.length], ['open', 0]);
    f.clock.at += 2 * day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([t.state, f.dropped.length], ['closed', 1]);
  } finally {
    f.close();
  }
});
