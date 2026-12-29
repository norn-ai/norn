import { topicExamples } from '../testing/topic-examples.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { Store } from '../server/storage.ts';
import type { TranscriptResult } from '../machines/link.ts';
import type { App } from '../feishu/contracts.ts';
import type { FeishuMessage } from '../feishu/thread-messages.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Topic } from './contracts.ts';
import type { ConsoleTopicDetail } from './topic-detail.ts';
import { Tasks } from '../tasks/task-core.ts';
import { TopicDetail } from './topic-detail.ts';
import { FeishuLinks } from './feishu-links.ts';
import { Chats } from './chats.ts';
import { coded, fixtureApp, topicFixture } from '../testing/fixtures.ts';
import { retentionMs } from '../sessions/sessions.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'norn-topic-detail-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

function setup(name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const store = new Store(dir);
  const tasks = new Tasks(path.join(dir, 'tasks.db'), {
    sinks: {},
    policy: { deliver: () => 'allow', end: () => 'allow' },
    now: Date.now,
  });
  const machine: Machine = { id: 'm1', name: 'cpu1', enabled: true };
  const app: App = {
    id: 'a1',
    name: '飞书应用',
    domain: 'feishu',
    appId: 'cli_a',
    appSecret: 'sec',
    enabled: true,
    allowedUsers: [],
    verifiedAt: null,
  };
  store.data.machines.push(machine);
  store.data.apps.push(app);
  store.data.projects.push({
    id: 'p1',
    name: '示例项目',
    description: '',
    repos: [],
    workMode: 'isolated',
    skills: [],
  });
  store.data.agentConfigs.push({ id: 'c1', name: '主配置', machineId: 'm1', kind: 'claude', model: 'sonnet' });
  store.data.bindings.push({
    id: 'b1',
    appId: 'a1',
    chatId: 'oc_chat1',
    chatType: 'group',
    name: '研发群',
    defaultProjectId: 'p1',
    requireMention: true,
    enabled: true,
  });

  function addTopic(overrides: Partial<Topic> = {}): Topic {
    const topic: Topic = {
      id: 't1',
      bindingId: 'b1',
      appId: 'a1',
      chatId: 'oc_chat1',
      rootId: 'om_root1',
      machineId: 'm1',
      title: '排查接口超时',
      state: 'open',
      error: '',
      messageIds: [],
      reactions: [],
      cards: [],
      createdAt: 1700000000000,
      projectId: 'p1',
      agentConfigId: 'c1',
      branch: 'fix/timeout',
      cwd: '/work/repo',
      session: 't1',
      conversation: '0c5e9b66-72a5-4c53-8d1a-52d129be308d',
      ...overrides,
    };
    store.data.topics.push(topic);
    return topic;
  }

  // The topics of the detail, which know the conversation of a topic's agent from its session: here it is the one that the record kept.
  const topics = { conversationOf: async (t: Topic) => t.conversation };
  // The session layer, which keeps no session of these topics, as once it deleted them 7 days after they ended: their details read the
  // transcript on the machine.
  const sessions = { list: async () => [] };

  return { dir, store, tasks, machine, app, addTopic, topics, sessions, close: () => tasks.close() };
}

test('returns task, location, Feishu thread link, and transcript for a running topic', async () => {
  const f = setup('running');
  try {
    const task = f.tasks.create('定位并修复接口超时问题');
    f.store.links.link(f.addTopic().id, task.id);
    const calls: unknown[] = [];
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async (_app, messageId) => {
          assert.equal(messageId, 'om_root1');
          return { thread_id: 'omt_thread1' };
        },
      }),
      readTranscript: async (m, params) => {
        calls.push([m.id, params]);
        return {
          found: true,
          incomplete: false,
          entries: [
            { from: 'owner', at: '2026-12-03T01:00:00Z', text: '帮忙看下超时', truncated: false },
            { from: 'agent', at: '2026-12-03T01:00:10Z', text: '已经定位到原因', truncated: false },
          ],
        };
      },
    });

    const answer = await detail.get('t1');
    assert.equal(answer.status, 200);
    assert.deepEqual(calls, [
      ['m1', { kind: 'claude', sessionId: '0c5e9b66-72a5-4c53-8d1a-52d129be308d', cwd: '/work/repo', limit: 100 }],
    ]);
    // The detail still has an agent field, empty now that a topic names no agent of the runtime; the console reads the session instead.
    const { agent, ...body } = answer.body as ConsoleTopicDetail;
    assert.deepEqual(body, {
      id: 't1',
      title: '排查接口超时',
      state: 'ready',
      error: '',
      createdAt: 1700000000000,
      chatId: 'oc_chat1',
      appId: 'cli_a',
      chatName: '研发群',
      chatType: 'group',
      projectName: '示例项目',
      agentConfigName: '主配置',
      machineName: 'cpu1',
      agentName: 'feishu-t1',
      kind: 'claude',
      branch: 'fix/timeout',
      adopted: false,
      task: { goal: '定位并修复接口超时问题', state: 'open' },
      feishuUrl:
        'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_chat1&open_thread_id=omt_thread1&openchatid=oc_chat1&openthreadid=omt_thread1&thread_position=-1',
      feishuUrlKind: 'thread',
      sessions: [],
      transcript: {
        status: 'ok',
        incomplete: false,
        entries: [
          { from: 'owner', at: '2026-12-03T01:00:00Z', text: '帮忙看下超时', truncated: false },
          { from: 'agent', at: '2026-12-03T01:00:10Z', text: '已经定位到原因', truncated: false },
        ],
      },
    });
  } finally {
    f.close();
  }
});

test('reads transcript for closed topics and adopted topics via session id', async () => {
  const f = setup('closed-and-adopted');
  try {
    const task = f.tasks.create('评审改动');
    f.tasks.end(task.id, 'achieved', '已完成');
    f.addTopic({
      id: 't-closed',
      state: 'closed',
      endedAt: 1700000060000,

      conversation: '11111111-1111-1111-1111-111111111111',
    });
    f.store.links.link('t-closed', task.id);
    f.addTopic({
      id: 't-adopted',
      state: 'open',
      session: undefined,
      conversation: '22222222-2222-2222-2222-222222222222',
      adopted: { kind: 'agy' },
    });

    const seen: unknown[] = [];
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => undefined,
      }),
      readTranscript: async (_m, params): Promise<TranscriptResult> => {
        seen.push([params.kind, params.sessionId]);
        return { found: true, incomplete: false, entries: [] };
      },
    });

    const closed = await detail.get('t-closed');
    assert.equal(closed.status, 200);
    assert.deepEqual((closed.body as { task?: unknown }).task, { goal: '评审改动', state: 'achieved' });
    assert.equal((closed.body as { endedAt?: number }).endedAt, 1700000060000);

    const adopted = await detail.get('t-adopted');
    assert.equal(adopted.status, 200);
    assert.equal((adopted.body as { adopted: boolean }).adopted, true);
    assert.equal((adopted.body as { kind?: string }).kind, 'agy');
    assert.deepEqual(seen, [
      ['claude', '11111111-1111-1111-1111-111111111111'],
      ['agy', '22222222-2222-2222-2222-222222222222'],
    ]);
  } finally {
    f.close();
  }
});

test('handles no session, missing transcript file, offline machine, read errors, and missing thread id gracefully', async () => {
  const f = setup('edge-cases');
  try {
    f.app.domain = 'lark';
    f.addTopic({ id: 't-no-session', conversation: undefined });
    f.addTopic({ id: 't-missing-file' });
    f.addTopic({ id: 't-offline' });
    f.addTopic({ id: 't-error' });

    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => {
          throw Error('feishu api down');
        },
      }),
      readTranscript: async (_m, params) => {
        if (params.cwd === 'missing') return { found: false, entries: [], incomplete: false };
        if (params.cwd === 'offline') throw Object.assign(Error('机器不在线'), { code: 'client_offline' });
        throw Error('permission denied');
      },
    });
    f.store.data.topics.find((t) => t.id === 't-missing-file')!.cwd = 'missing';
    f.store.data.topics.find((t) => t.id === 't-offline')!.cwd = 'offline';
    f.store.data.topics.find((t) => t.id === 't-error')!.cwd = 'boom';

    const noSession = await detail.get('t-no-session');
    assert.equal(noSession.status, 200);
    assert.deepEqual((noSession.body as { transcript: unknown }).transcript, { status: 'no_session' });
    assert.equal(
      (noSession.body as { feishuUrl?: string }).feishuUrl,
      'https://applink.larksuite.com/client/chat/open?openChatId=oc_chat1',
    );
    assert.equal((noSession.body as { feishuUrlKind?: string }).feishuUrlKind, 'chat');

    const missing = await detail.get('t-missing-file');
    assert.deepEqual((missing.body as { transcript: unknown }).transcript, { status: 'not_found' });

    const offline = await detail.get('t-offline');
    assert.deepEqual((offline.body as { transcript: unknown }).transcript, { status: 'offline', machineName: 'cpu1' });

    const errored = await detail.get('t-error');
    assert.deepEqual((errored.body as { transcript: unknown }).transcript, {
      status: 'error',
      message: 'permission denied',
    });

    const notFound = await detail.get('unknown-id');
    assert.equal(notFound.status, 404);
  } finally {
    f.close();
  }
});

test('the detail of a topic reads no transcript from its machine while the session layer keeps its session, open or ended, and reads it from the conversation that the topic kept once the session layer deleted the session', async () => {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') };
  const f = topicFixture({ now: () => clock.at });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const read: string[] = [];
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => undefined,
      }),
      readTranscript: async (_m, params): Promise<TranscriptResult> => {
        read.push(params.sessionId);
        return { found: true, incomplete: false, entries: [] };
      },
    });
    const t = f.store.data.topics[0];
    const session = t.session!;
    f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
    await f.commit();
    const running = (await detail.get(t.id)).body as ConsoleTopicDetail;
    assert.deepEqual(running.sessions, [session]);
    assert.equal('transcript' in running, false);

    await f.sessions.close(session);
    await f.settle();
    assert.equal(t.state, 'closed');
    const ended = (await detail.get(t.id)).body as ConsoleTopicDetail;
    assert.deepEqual(ended.sessions, [session]);
    assert.equal('transcript' in ended, false);
    assert.deepEqual(read, [], 'the console reads the events of the session instead');

    // The session layer deletes a session 7 days after it ended.
    clock.at += retentionMs + 1;
    await f.tick();
    await assert.rejects(f.sessions.get(session), { code: 'session_not_found' });
    const gone = (await detail.get(t.id)).body as ConsoleTopicDetail;
    assert.deepEqual(gone.sessions, []);
    assert.deepEqual(gone.transcript, { status: 'ok', incomplete: false, entries: [] });
    assert.deepEqual(read, ['s-1']);
  } finally {
    f.close();
  }
});

test('the detail says where the root message of the topic is in its chat and when it was sent, from the one read that finds the thread, and leaves out what Feishu does not say or says in another form', async () => {
  const f = setup('root-message');
  try {
    f.addTopic();
    const read: string[] = [];
    let root: (() => FeishuMessage | undefined) | undefined;
    // A detail of its own for each case, since what was read of a root message with a thread is kept.
    const detailOf = () =>
      new TopicDetail(f.store.topics, {
        tasks: f.tasks,
        topics: f.topics,
        sessions: f.sessions,
        links: new FeishuLinks(f.store.topics, {
          getMessage: async (_app, messageId) => {
            read.push(messageId);
            return root!();
          },
        }),
        readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
      });
    const rootOf = async (message: () => FeishuMessage | undefined) => {
      root = message;
      read.length = 0;
      const answer = await detailOf().get('t1');
      assert.equal(answer.status, 200);
      assert.deepEqual(read, ['om_root1'], 'one read of the root message, and no other');
      const { chatId, feishuUrlKind, rootPosition, rootAt } = answer.body as ConsoleTopicDetail;
      assert.equal(chatId, 'oc_chat1');
      return {
        feishuUrlKind,
        rootPosition,
        rootAt,
        present: ['rootPosition', 'rootAt'].filter((k) => k in answer.body),
      };
    };
    const thread = { thread_id: 'omt_1' };
    assert.deepEqual(await rootOf(() => ({ ...thread, message_position: '412', create_time: '1700000000123' })), {
      feishuUrlKind: 'thread',
      rootPosition: 412,
      rootAt: 1700000000123,
      present: ['rootPosition', 'rootAt'],
    });
    // The first message of a chat, one without a thread.
    assert.deepEqual(await rootOf(() => ({ message_position: '0' })), {
      feishuUrlKind: 'chat',
      rootPosition: 0,
      rootAt: undefined,
      present: ['rootPosition'],
    });
    const none = { rootPosition: undefined, rootAt: undefined, present: [] };
    for (const [message_position, create_time] of [
      ['', ''],
      ['-1', '-5'],
      ['12a', 'yesterday'],
      ['1.5', '1e12'],
      [null, null],
      ['9'.repeat(30), '9'.repeat(30)],
    ] as string[][])
      assert.deepEqual(await rootOf(() => ({ ...thread, message_position, create_time })), {
        feishuUrlKind: 'thread',
        ...none,
      });
    assert.deepEqual(await rootOf(() => undefined), { feishuUrlKind: 'chat', ...none });
    const failing = () => {
      throw Error('feishu api down');
    };
    assert.deepEqual(await rootOf(failing), { feishuUrlKind: 'chat', ...none });
  } finally {
    f.close();
  }
});

test('the detail names the app of the topic by its Feishu app ID, as the list of chats does, which tells apart two apps bound to one group, and leaves it out once the app is gone', async () => {
  const f = setup('app');
  try {
    f.store.data.apps.push({ ...f.app, id: 'a2', name: '值班助手', appId: 'cli_b' });
    f.store.data.bindings.push({ ...f.store.data.bindings[0], id: 'b2', appId: 'a2' });
    f.addTopic({ id: 'first' });
    f.addTopic({ id: 'second', bindingId: 'b2', appId: 'a2' });
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => undefined,
      }),
      readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    });
    const appOf = async (id: string) => {
      const { chatId, appId } = (await detail.get(id)).body as ConsoleTopicDetail;
      return { chatId, appId };
    };
    const first = { chatId: 'oc_chat1', appId: 'cli_a' };
    const second = { chatId: 'oc_chat1', appId: 'cli_b' };
    assert.deepEqual(await appOf('first'), first);
    assert.deepEqual(await appOf('second'), second);
    const listed = new Chats(f.store.topics).takingWork().map(({ chatId, appId }) => ({ chatId, appId }));
    assert.deepEqual(listed, [first, second]);

    f.store.data.apps = f.store.data.apps.filter((app) => app.id !== 'a2');
    const gone = await detail.get('second');
    assert.equal(gone.status, 200);
    assert.equal('appId' in gone.body, false);
    assert.deepEqual(await appOf('first'), first);
  } finally {
    f.close();
  }
});

// A project whose topics have a workspace of their own, which the cleanup of a removed binding has to remove from the machine.
const isolatedProject = {
  project: { adopted: undefined, repos: ['git@github.com:example/work.git'], workMode: 'isolated' as const },
};
// A topic fixture with one running topic of the app that its store has, whose root message the detail therefore reads.
async function boundTopic() {
  const f = topicFixture(isolatedProject);
  f.store.data.apps = [fixtureApp(f.b.appId)];
  await f.send({ messageId: 'om_1', content: '修复登录页' });
  await f.settle();
  return Object.assign(f, { topic: f.store.data.topics[0] });
}
// Removes the binding of fixture f while its machine cannot be reached, so that the cleanup of its topics stays unfinished.
async function unbindOffline(f: ReturnType<typeof topicFixture>) {
  f.rt.down = coded('client_offline', '机器离线');
  f.store.data.bindings = [];
  await f.topics.lifecycle.unbind(f.b.id);
}
const notFound = { status: 404, body: { error: '会话不存在' } };

test('the detail of a topic whose binding was removed is not found, like that of a topic that is not there, while the cleanup has yet to finish', async () => {
  const f = await boundTopic();
  try {
    const read: string[] = [];
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async (_app, messageId) => {
          read.push(messageId);
          return undefined;
        },
      }),
      readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    });
    assert.equal((await detail.get(f.topic.id)).status, 200);
    assert.deepEqual(read, ['om_1']);
    await unbindOffline(f);
    assert.deepEqual(f.store.data.topics, [f.topic], 'the record is still there');
    assert.deepEqual(await detail.get(f.topic.id), notFound);
    assert.deepEqual(await detail.get('unknown'), notFound);
    assert.deepEqual(read, ['om_1'], 'nothing more of the topic is read');
  } finally {
    f.close();
  }
});

test('the detail of a topic whose binding is removed while the detail is read is not found', async () => {
  const f = await boundTopic();
  try {
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      // The root message is among the last things that the detail reads.
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => {
          await unbindOffline(f);
          return { thread_id: 'omt_1' };
        },
      }),
      readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    });
    assert.deepEqual(f.store.data.bindings, [f.b]);
    assert.deepEqual(await detail.get(f.topic.id), notFound);
    assert.deepEqual(f.store.data.bindings, [], 'the binding was removed during the read');
  } finally {
    f.close();
  }
});

test('the detail of the topic of a resident agent, which is the whole chat and has no root message, says so and reads none', async () => {
  const f = setup('resident-root');
  try {
    f.addTopic({ rootId: 'bridge:1' });
    f.store.residents.create('t1');
    let reads = 0;
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => {
          reads += 1;
          return undefined;
        },
      }),
      readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    });
    const body = (await detail.get('t1')).body as ConsoleTopicDetail;
    assert.deepEqual([body.chatId, body.feishuUrlKind, body.resident], ['oc_chat1', 'chat', true]);
    assert.deepEqual(['rootPosition' in body, 'rootAt' in body, reads], [false, false, 0]);
  } finally {
    f.close();
  }
});

test('topic detail keeps the task optional and independent of the open session after reload', async (t) => {
  const f = setup('examples');
  t.after(() => f.close());
  const shared = f.tasks.create('排查超时');
  const ended = f.tasks.create('评审改动');
  f.tasks.end(ended.id, 'achieved', '完成');
  for (const { topic } of topicExamples) {
    const { id, title, session, rootId } = topic;
    f.addTopic({ id, title, session, rootId });
    if (topic.resident) f.store.residents.create(id);
  }
  for (const id of ['first', 'second']) f.store.links.link(id, shared.id);
  f.store.links.link('ended', ended.id);
  f.store.save();
  const store = new Store(f.dir);
  const api = new TopicDetail(store.topics, {
    tasks: f.tasks,
    topics: f.topics,
    sessions: f.sessions,
    links: new FeishuLinks(f.store.topics, {
      getMessage: async () => undefined,
    }),
    readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
  });
  for (const { topic, detail } of topicExamples) {
    const answer = await api.get(topic.id);
    assert.equal(answer.status, 200);
    assert.equal(answer.body.state, topic.state);
    assert.deepEqual(answer.body.task, detail.task);
    assert.equal('task' in answer.body, 'task' in detail);
    assert.deepEqual(answer.body.sessions, detail.sessions);
    assert.equal(store.residents.has(topic.id), Boolean(topic.resident));
    // As the list and the graph of sessions mark it: true on the topic of a resident agent, and left out of every other.
    assert.deepEqual(['resident' in answer.body, answer.body.resident], ['resident' in detail, topic.resident]);
  }
  assert.equal(store.links.idFor('absent'), undefined);
});

test('the detail of a topic lists the sessions that the session layer keeps of it, the oldest first, those that ended among them', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '修复登录页' });
    await f.settle();
    const t = f.store.data.topics[0];
    const first = t.session!;
    await f.sessions.close(first);
    await f.settle();
    assert.equal(t.state, 'closed');
    // A reply in the thread starts the topic again on a new session.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.notEqual(t.session, first);
    let reads = 0;
    const detail = new TopicDetail(f.store.topics, {
      tasks: f.tasks,
      topics: f.topics,
      sessions: f.sessions,
      links: new FeishuLinks(f.store.topics, {
        getMessage: async () => undefined,
      }),
      readTranscript: async () => {
        reads += 1;
        return { found: false, entries: [], incomplete: false };
      },
    });
    const answer = await detail.get(t.id);
    assert.equal(answer.status, 200);
    assert.deepEqual((answer.body as ConsoleTopicDetail).sessions, [first, t.session]);
    assert.equal('transcript' in answer.body, false);
    assert.equal(reads, 0);
  } finally {
    f.close();
  }
});
