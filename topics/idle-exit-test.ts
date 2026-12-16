import test from 'node:test';
import { Store } from '../store/core.ts';
import { idleExitMs } from './lifecycle.ts';
import { assert, coded, topicFixture, withProjects, webapp } from '../testing/fixtures.ts';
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
  f.agentOf('a1').session = 's-1';
  f.says('a1', '好了');
  f.endTurn('a1');
  await f.poll();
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
    assert.equal(f.tasks.get(t.taskId!).state, 'open');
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

test('the agent of a topic that Bridge started is closed for idleness only when nothing happens in 2 hours: what the agent does starts the time again', async () => {
  const f = await idleFixture();
  try {
    await f.idleFor(hour);
    // The agent does something, as when someone types into its terminal.
    f.says('a1', '又想到一点');
    f.endTurn('a1');
    await f.poll();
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
    await f.poll();
    await f.idleFor(3 * hour);
    assert.deepEqual(f.closed(), []);
    f.endTurn('a1');
    await f.poll();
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
      [t.state, t.conversation, t.swept, f.replies, f.tasks.get(t.taskId!).state],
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

test('a topic with activity in the last 7 days is not aged out, however old it is', async () => {
  const f = await idleFixture();
  const { t } = f;
  try {
    f.clock.at += 6 * day;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还在做' });
    await f.settle();
    f.says('a1', '收到');
    f.endTurn('a1');
    await f.poll();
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
