import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  assert,
  type Card,
  coded,
  notice,
  refOf,
  residentFixture,
  startCommands,
  topicFixture,
  type TopicOptions,
  type Sent,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';

const cardText = (c: Card) => c.body.elements[0].text.content;
const day = 24 * 3600000;

// A topic of the group of webapp whose session closed and that ended at the time of the fixture's clock, which the test moves on. With
// conversation, its agent reported that conversation to its runtime before, which the topic kept as it ended. The other options are
// those of topicFixture.
async function endedTopic({ conversation, ...options }: TopicOptions & { conversation?: string } = {}) {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') };
  const f = topicFixture({ ...options, now: () => clock.at });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  await f.send({ messageId: 'om_1', content: '修复登录页' });
  await f.settle();
  const t = f.store.data.topics[0];
  if (conversation) {
    f.rt.stream('a1').emit({ type: 'resume', resume: conversation });
    await f.commit();
  }
  await f.sessions.close(t.session!);
  await f.settle();
  assert.equal(t.state, 'closed');
  for (const l of [f.rt.calls, f.prepared, f.naming, f.launched, f.replies, f.unreacted]) l.length = 0;
  return { ...f, t, clock };
}

// The conversations that the launches of fixture f asked the client to resume, one entry per launch (undefined for none).
const resumes = (f: { launched: unknown[][] }) => f.launched.map((l) => (l[1] as { resume?: string }).resume);

const promptsOfAgent = (f: { rt: { calls: [string, Record<string, any>][] } }, agent: string) =>
  f.rt.calls.filter((c) => c[0] === 'prompt' && c[1].agent === agent).map((c) => c[1].text);

test('a reply in a topic that ended starts it again in its project, on its branch and with its agent configuration; nothing asks the cheap model', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    assert.equal(t.endedAt, f.clock.at);
    const cwd = t.cwd;
    const first = t.session;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(f.prepared, [
      [
        'm',
        { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: 'feat/add-login' },
        600000,
      ],
    ]);
    assert.deepEqual(f.naming, []);
    assert.deepEqual([t.state, t.cwd, t.endedAt, t.swept], ['open', cwd, undefined, undefined]);
    assert.notEqual(t.session, first, 'a new session, since the closed one keeps its id');
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做']);
  } finally {
    f.close();
  }
});

test('a reply in a topic that ended in a project that was deleted since fails the start, with the branch kept, instead of starting the agent in an empty directory', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    f.store.data.projects = f.store.data.projects.filter((p) => p.id !== 'g');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(
      [t.state, t.error, t.branch, t.projectId, f.prepared, f.rt.calls.filter((c) => c[0] === 'start')],
      ['failed', '项目不存在', 'feat/add-login', 'g', [], []],
    );
    assert.equal(cardText(f.replies.at(-1)![3].card), '启动失败，请在 Bridge 管理台查看原因');
  } finally {
    f.close();
  }
});

test('a topic is not started again by a message that is no reply to a person: /stop and /release in a topic that ended are dropped, and so is any message in an adopted topic or one of before the projects that ended', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/release' });
    await f.settle();
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
    delete t.routed;
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: 'hi' });
    await f.settle();
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
    t.routed = true;
    t.adopted = {};
    await f.send({ messageId: 'om_5', rootId: 'om_1', content: 'hi' });
    await f.settle();
    assert.deepEqual([t.state, f.rt.calls, f.prepared], ['closed', [], []]);
  } finally {
    f.close();
  }
});

test('a topic keeps the conversation that its agent reports, and follows it when the agent gets another one (as Claude does after /clear); an adopted topic is not asked for one', async () => {
  const f = await endedTopic({ conversation: 's-1' });
  try {
    assert.equal(f.t.conversation, 's-1');
  } finally {
    f.close();
  }
  const g = topicFixture();
  try {
    await g.send({ messageId: 'om_1', content: 'one' });
    await g.settle();
    g.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
    await g.commit();
    g.rt.stream('a1').emit({ type: 'resume', resume: 's-2' });
    await g.commit();
    await g.sessions.close(g.store.data.topics[0].session!);
    await g.settle();
    assert.equal(g.store.data.topics[0].conversation, 's-2');
  } finally {
    g.close();
  }
});

test('a reply in a finished topic resumes the conversation it recorded, with its agent configuration as it is now, and gives the agent just the reply', async () => {
  const f = await endedTopic({ conversation: 's-1' });
  const { t } = f;
  try {
    f.fake.sessions = ['s-1'];
    f.config.permissionMode = 'bypassPermissions';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    // The start looks first whether a live agent of the machine is on the conversation, which it would then not resume.
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['list', 'start', 'claim', 'prompt'],
    );
    assert.deepEqual(
      [resumes(f), startCommands(f)],
      [['s-1'], [['--permission-mode', 'bypassPermissions', '--resume', 's-1']]],
    );
    assert.deepEqual(f.rt.calls.at(-1), ['prompt', { agent: 'a2', text: '接着做' }]);
    assert.deepEqual([t.state, f.replies], ['open', []]);
  } finally {
    f.close();
  }
});

test('a reply in a finished topic without a recorded conversation starts a new one, without a notice', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    f.fake.sessions = ['s-1'];
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(
      [resumes(f), startCommands(f), t.state, f.replies],
      [[undefined], [['--permission-mode', 'default']], 'open', []],
    );
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做']);
  } finally {
    f.close();
  }
});

test('a conversation that cannot be resumed gives way to a new one, and the message still reaches the agent: the client finds no conversation to resume, or the start that resumes fails', async () => {
  {
    const f = await endedTopic({ conversation: 's-1' });
    try {
      // The client of the machine does not have the conversation.
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      await f.settle();
      assert.deepEqual(
        [startCommands(f), f.t.state, promptsOfAgent(f, 'a2')],
        [[['--permission-mode', 'default']], 'open', ['接着做']],
      );
    } finally {
      f.close();
    }
  }
  {
    const f = await endedTopic({ conversation: 's-1' });
    try {
      f.fake.sessions = ['s-1'];
      f.rt.on.start = () => {
        throw coded('start_failed', 'resume failed');
      };
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      await f.settle();
      assert.deepEqual(resumes(f), ['s-1', undefined]);
      assert.deepEqual(startCommands(f).at(-1), ['--permission-mode', 'default']);
      assert.deepEqual([f.t.state, promptsOfAgent(f, 'a2')], ['open', ['接着做']]);
    } finally {
      f.close();
    }
  }
});

// What a thread or the direct chat of the resident hears when the agent could not go on with its conversation.
const resumeFailed = notice('未能恢复之前的 Agent 会话，已启动新的会话');

test('a topic that opens again but whose agent cannot go on with its conversation tells the thread once, and goes on with the conversation that its new agent reports: the client finds no conversation to resume, or the start that resumes fails', async () => {
  const cases: [string, (f: Awaited<ReturnType<typeof endedTopic>>) => void][] = [
    ['the client finds no conversation to resume', () => {}],
    [
      'the start that resumes fails',
      (f) => {
        f.fake.sessions = ['s-1'];
        f.rt.on.start = () => {
          throw coded('start_failed', 'resume failed');
        };
      },
    ],
  ];
  for (const [what, happens] of cases) {
    const f = await endedTopic({ conversation: 's-1' });
    try {
      happens(f);
      await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
      await f.settle();
      assert.deepEqual(
        f.replies.map((r) => r[3]),
        [resumeFailed],
        what,
      );
      assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做'], what);
      // The new agent reports its conversation; the next time the topic opens, it resumes that one.
      f.rt.stream('a2').emit({ type: 'resume', resume: 's-2' });
      await f.commit();
      await f.sessions.close(f.t.session!);
      await f.settle();
      f.fake.sessions = ['s-2'];
      f.launched.length = 0;
      await f.send({ messageId: 'om_3', rootId: 'om_1', content: '再接着做' });
      await f.settle();
      assert.deepEqual(resumes(f), ['s-2'], what);
      assert.equal(f.replies.filter((r) => JSON.stringify(r[3]) === JSON.stringify(resumeFailed)).length, 1, what);
    } finally {
      f.close();
    }
  }
});

test('a resident whose agent cannot go on with its conversation after it exited tells the direct chat once', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '帮我看看今天的日程' });
    await f.settle();
    const t = f.store.data.topics[0];
    const ref = refOf(f, t);
    f.rt.stream(ref).emit({ type: 'resume', resume: 's-1' });
    f.endTurn(ref, '好的');
    await f.commit();
    // The agent is gone from its machine, and the client does not have its conversation any more.
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    f.posted.length = 0;
    f.quotes.length = 0;
    await f.send({ messageId: 'om_2', content: '还在吗' });
    await f.settle();
    const told = [...f.posted.map((p) => p[2]), ...f.quotes.map((q) => q[3])].filter(
      (content) => JSON.stringify(content) === JSON.stringify(resumeFailed),
    );
    assert.equal(told.length, 1);
  } finally {
    f.close();
  }
});

test('a reply in a finished topic of Antigravity resumes the conversation it recorded as one of Claude does', async () => {
  const f = await endedTopic({ conversation: 's-1', config: { kind: 'agy', permissionMode: undefined } });
  try {
    f.fake.sessions = ['s-1'];
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(resumes(f), ['s-1']);
    assert.deepEqual(startCommands(f)[0].slice(-2), ['--conversation', 's-1']);
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做']);
  } finally {
    f.close();
  }
});

test('an agent that exits without being asked leaves its topic open and says nothing in the thread: the next message starts the agent again on its conversation', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
    f.endTurn('a1', '好了');
    await f.commit();
    f.fake.sessions = ['s-1'];
    f.replies.length = 0;
    // The agent is gone from its machine, as when someone closed its terminal.
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    assert.deepEqual([t.state, f.replies], ['open', []]);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(resumes(f).at(-1), 's-1');
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做']);
    assert.equal(t.state, 'open');
  } finally {
    f.close();
  }
});

test('a message that comes as the session of its topic closes is not lost: the topic opens again and its new agent gets it, and the thread hears nothing of the session that closed', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.endTurn('a1', '好了');
    await f.commit();
    f.replies.length = 0;
    // The session closes while the topic reads the thread for the message, before the message goes to the session.
    const threadMessages = f.deps.threadMessages;
    f.deps.threadMessages = async (...args) => {
      f.deps.threadMessages = threadMessages;
      await f.sessions.close(t.session!);
      return threadMessages(...args);
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['接着做']);
    assert.equal(t.state, 'open');
    assert.deepEqual(f.replies, [], 'the thread hears nothing of the session layer');
  } finally {
    f.close();
  }
});

// The prompts that the agents of fixture f got, as [agent, text], in order.
const allPrompts = (f: { rt: { calls: [string, Record<string, any>][] } }) =>
  f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => [c[1].agent, c[1].text]);

test('messages that wait for a session that closes right after it opened reach the agent of the next session, each once and in their order, and the thread hears nothing of the session that closed', async () => {
  const f = topicFixture();
  try {
    // The start waits while the skills are placed, and the messages of the thread wait for its session meanwhile.
    let placed!: () => void;
    f.fake.placing = new Promise<string[]>((resolve) => (placed = () => resolve([])));
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    // The first session closes as soon as it is open, before the topic has read anything of it, as when its agent goes at once.
    const open = f.sessions.open.bind(f.sessions);
    f.sessions.open = async (...args) => {
      f.sessions.open = open;
      const opened = await open(...args);
      await f.sessions.close(opened.session);
      return opened;
    };
    placed();
    await f.settle();
    const [t] = f.store.data.topics;
    assert.equal(t.state, 'open');
    const agent = allPrompts(f)[0]?.[0];
    assert.deepEqual(allPrompts(f), [
      [agent, 'one'],
      [agent, 'two'],
      [agent, 'three'],
    ]);
    assert.deepEqual(
      ['om_1', 'om_2', 'om_3'].map((id) => f.sendsOf('msg:' + id) <= 2),
      [true, true, true],
      'each message is offered to the session that closed and then to the next one, no more',
    );
    assert.deepEqual(f.replies, [], 'the thread hears nothing of the session layer');
  } finally {
    f.close();
  }
});

test('messages that wait for the session of an open topic that closed while Bridge was stopped reach the agent of the next session once Bridge started again, each once and in their order', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const [t] = f.store.data.topics;
    f.endTurn('a1', '好了');
    await f.commit();
    f.replies.length = 0;
    // The session closes after the topics stopped reading it, and the state file keeps messages that wait for it, as a stop left them.
    f.topics.stop();
    await f.sessions.close(t.session!);
    await f.restart(() => {
      const store = new Store(f.dir);
      const [stored] = store.data.topics;
      stored.messageIds = [...stored.messageIds, 'om_2', 'om_3'];
      stored.pending = [
        { messageId: 'om_2', content: 'two' },
        { messageId: 'om_3', content: 'three' },
      ];
      store.save();
    });
    await f.settle();
    assert.equal(f.store.data.topics[0].state, 'open');
    assert.deepEqual(promptsOfAgent(f, 'a2'), ['two', 'three']);
    assert.deepEqual(
      ['om_2', 'om_3'].map((id) => f.sendsOf('msg:' + id) <= 2),
      [true, true],
      'each message is offered to the session that closed and then to the next one, no more',
    );
    assert.deepEqual(f.replies, [], 'the thread hears nothing of the session layer');
  } finally {
    f.close();
  }
});

test('a daily sweep removes the workspace of a topic that ended or failed more than 7 days ago, once, and a reply after that restores it from the branch', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    f.clock.at += 7 * day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped, t.swept], [[], undefined]);
    f.clock.at += 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual(f.dropped, [
      [
        'm',
        { project: { id: 'g', repos: webapp.repos, workMode: 'isolated' }, topicId: t.id, branch: 'feat/add-login' },
        600000,
      ],
    ]);
    assert.deepEqual([t.swept, t.state], [true, 'closed']);
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(
      [f.prepared.length, t.state, t.swept, t.endedAt, (f.prepared[0][1] as Sent).branch],
      [1, 'open', undefined, undefined, 'feat/add-login'],
    );
    // Ended again, it keeps its workspace for another 7 days from then.
    await f.sessions.close(t.session!);
    await f.settle();
    assert.equal(t.state, 'closed');
    f.clock.at += 7 * day;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    f.clock.at += 1;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 2);
  } finally {
    f.close();
  }
});

test('a topic whose workspace the sweep removed keeps the name of its branch, which it opens again on: a new topic that the model names the same gets another name', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    await f.send({ messageId: 'om_new', content: '另一个修复登录页的任务' });
    await f.settle();
    const other = f.store.data.topics.find((x) => x.rootId === 'om_new')!;
    assert.equal((f.prepared.at(-1)![1] as Sent).branch, 'feat/add-login-2');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.equal(t.state, 'open');
    assert.equal((f.prepared.at(-1)![1] as Sent).branch, 'feat/add-login');
    assert.notEqual(other.id, t.id);
  } finally {
    f.close();
  }
});

test('a topic cleaned up while its machine kept its branch, which has commits of its own, leaves the name taken: a new topic that the model names the same gets another name, whether the cleanup or an earlier sweep removed the workspace', async () => {
  for (const sweptFirst of [false, true]) {
    const f = await endedTopic();
    try {
      f.fake.fail.kept = true;
      if (sweptFirst) {
        f.clock.at += 7 * day + 1;
        await f.topics.lifecycle.sweep();
        assert.equal(f.dropped.length, 1);
      }
      const other: Binding = { ...f.b, id: 'b2', name: '另一个群', chatId: 'oc_2' };
      f.store.data.bindings = [other];
      await f.topics.lifecycle.unbind('b');
      assert.deepEqual(f.store.data.topics, []);
      await f.topics.handle(allowed, other, {
        senderType: 'user',
        senderId: 'ou_user',
        chatId: 'oc_2',
        rawContentType: 'text',
        messageId: 'om_new',
        content: '另一个修复登录页的任务',
      } as NormalizedMessage);
      await f.settle();
      assert.equal((f.prepared.at(-1)![1] as Sent).branch, 'feat/add-login-2');
    } finally {
      f.close();
    }
  }
});

test('a topic cleaned up while the machine that has to remove its workspace is disabled is kept, and released once the machine is enabled again', async () => {
  const f = await endedTopic();
  const machine = f.store.data.machines.find((x) => x.id === 'm')!;
  try {
    // The sweep removed the workspace, and the machine kept its branch, which has commits of its own: the machine is asked again when the
    // topic is released.
    f.fake.fail.kept = true;
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    assert.equal(f.dropped.length, 1);
    machine.enabled = false;
    f.store.data.bindings = [];
    await f.topics.lifecycle.unbind('b');
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.store.data.topics.map((t) => t.id), f.dropped.length], [[f.t.id], 1]);
    machine.enabled = true;
    await f.topics.lifecycle.tick();
    await f.settle();
    assert.deepEqual([f.store.data.topics, f.dropped.length], [[], 2]);
  } finally {
    f.close();
  }
});

test('the sweep leaves alone the topics that run, ended 7 days ago or less, are adopted or are of before the projects, and removes that of a failed one; a machine that is offline is tried again by the next sweep, and a project that is gone is not tried again', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    // A topic that runs and does something every day: its agent says something after the clock moved on.
    await f.send({ messageId: 'om_run', content: '另一件事' });
    await f.settle();
    const running = f.store.data.topics[1];
    // A topic as its start would have left it, with the workspace that the capability layer prepared for it when it was routed and did not
    // adopt an agent.
    const make = (fields: Partial<Topic>) => {
      const x: Topic = { ...t, id: 't' + f.store.data.topics.length, ...fields };
      f.store.data.topics.push(x);
      if (x.routed && !x.adopted) {
        const { id: workspace, machineId, projectId: project, branch } = x;
        f.workspaceRecord.record({ workspace, machineId: machineId!, project, branch, prepared: true });
      }
      return x;
    };
    const adopted = make({ adopted: {} });
    const legacy = make({ routed: undefined });
    const failed = make({ state: 'failed' });
    const gone = make({ projectId: 'ghost' });
    f.clock.at += 8 * day;
    f.says('a2', '还在做');
    await f.commit();
    const offline = '机器 machine-b 离线：它的 Bridge 客户端没有连上';
    f.fake.fail.remove = coded('client_offline', offline);
    await f.topics.lifecycle.sweep();
    const tried = () => f.dropped.map((d) => (d[1] as Sent).topicId).sort();
    assert.deepEqual(tried(), [failed.id, t.id].sort());
    assert.deepEqual([t.swept, failed.swept, gone.swept], [undefined, undefined, true]);
    delete f.fake.fail.remove;
    f.dropped.length = 0;
    await f.topics.lifecycle.sweep();
    assert.deepEqual(tried(), [failed.id, t.id].sort());
    assert.deepEqual(
      [t.swept, failed.swept, running.swept, adopted.swept, legacy.swept, running.state],
      [true, true, undefined, undefined, undefined, 'open'],
    );
  } finally {
    f.close();
  }
});

test('the sweep keeps the workspace of a topic that has changes that are not committed, and looks at it again with every later sweep until it can remove it', async () => {
  const f = await endedTopic();
  const { t } = f;
  try {
    f.fake.fail.remove = coded('uncommitted_changes', 'webapp 里有未提交的改动');
    f.clock.at += 7 * day + 1;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept, t.state], [1, undefined, 'closed']);
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept], [2, undefined]);
    delete f.fake.fail.remove;
    f.clock.at += day;
    await f.topics.lifecycle.sweep();
    assert.deepEqual([f.dropped.length, t.swept], [3, true]);
  } finally {
    f.close();
  }
});

test('/wt is a message like any other: a root message that starts with it is the task, and nothing of Bridge still reads it', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '/wt 给登录页加验证码' });
    await f.send({ messageId: 'om_2', content: '/wt' });
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['/wt 给登录页加验证码', '/wt'],
    );
    assert.deepEqual(
      f.store.data.topics.map((t) => t.title),
      ['/wt 给登录页加验证码', '/wt'],
    );
    const moduleDirs = [
      'bin',
      'server',
      'store',
      'feishu',
      'topics',
      'tasks',
      'messages',
      'schedules',
      'knowledge',
      'skill-platform',
      'machines',
      'testing',
    ];
    const sources = moduleDirs.flatMap((d) =>
      fs
        .readdirSync(d)
        .filter((n) => /\.ts$/.test(n) && !/-test\.ts$/.test(n))
        .map((n) => path.join(d, n)),
    );
    for (const n of sources)
      assert.doesNotMatch(fs.readFileSync(n, 'utf8'), /\/wt\b|slash\.wt|wtRequest|createWorktree|removeWorktree/, n);
    assert.equal(fs.existsSync('worktrees.ts'), false);
  } finally {
    f.close();
  }
});

test('a topic awaiting a resume result cannot send the message to a fresh conversation', async () => {
  const f = await endedTopic({ conversation: 's-1' });
  try {
    f.fake.sessions = ['s-1'];
    f.rt.on.start = () => {
      throw coded('timed_out', 'timed out waiting for agent startup');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.deepEqual(resumes(f), ['s-1']);
    assert.deepEqual(promptsOfAgent(f, 'a2'), []);
    assert.equal(f.replies.length, 1);
  } finally {
    f.close();
  }
});
