import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store/core.ts';
import type { Handovers } from './handovers.ts';
import { Tasks } from '../tasks/task-core.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { ApiDigests } from './api-digests.ts';
import type { Topic } from '../store/state.ts';
import {
  type Answer,
  assert,
  bridgeServer,
  channel,
  freePort,
  type Json,
  noJudgments,
  route,
} from '../testing/fixtures.ts';
// Topics for the context (see ApiDigests.context): ready t1 with a task, t2 that ended with the same task, and ready t3 that adopted an agent,
// has no task and has a digest waiting. tasks has the sinks of the thread and of the owner, which resolve at once, and its clock is at(n), n ms
// after 15:00, as f.tick(n) sets it.
function contextFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-context-')),
    store = new Store(dir),
    at = (n: number) => Date.parse('2026-11-26T15:00:00+08:00') + n;
  let clock = at(0);
  const tasks = new Tasks(':memory:', {
    sinks: {
      thread: { send: async () => ['om_bot_1'] },
      'as-owner': { send: async () => ({ messageId: '7302', at: clock, owner: '王小明', threadRoot: '7300' }) },
    },
    policy: { deliver: () => 'allow', end: () => 'allow' },
    now: () => clock,
  });
  const topic = (id: string, fields: Partial<Topic>) =>
    ({
      id,
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_' + id,
      machineId: 'm',
      agent: 'w1:p1',
      agentName: 'feishu-' + id,
      title: '改接口',
      state: 'ready',
      error: '',
      messageIds: [],
      replySeq: 0,
      reactions: [],
      cards: [],
      createdAt: 1,
      ...fields,
    }) as Topic;
  const task = tasks.create('帮我改一下火山发文的接口');
  store.data.bindings = [{ ...route, name: '火山发文平台映射 - [需求同步群]' }];
  store.data.machines = [{ id: 'm', name: 'machine-b', enabled: true }];
  store.data.topics = [
    topic('t1', { taskId: task.id }),
    topic('t2', { state: 'closed', taskId: task.id }),
    topic('t3', {
      title: '接管 · review',
      adopted: { kind: 'claude' },
      digests: { pending: [{ key: 'k', text: 'x', at: 1 }], dropped: 0, keys: ['k'] },
    }),
  ];
  store.save();
  return {
    dir,
    store,
    tasks,
    task,
    at,
    tick: (n: number) => {
      clock = at(n);
    },
    close() {
      void tasks.close();
      fs.rmSync(dir, { recursive: true });
    },
  };
}
// Fills the task of the context fixture with n exchanges of the owner and the agent, n sources and n drafts sent as the owner, each text
// long ones last, so that the cut and the cap of a form show.
async function longConversation(f: ReturnType<typeof contextFixture>, n: number) {
  const { tasks, task } = f;
  for (let i = 1; i <= n; i++) {
    const last = i === n;
    f.tick(100 * i);
    tasks.addInput(task.id, { text: last ? '问'.repeat(2500) : '问题 ' + i }, 'feishu:om_' + i);
    f.tick(100 * i + 1);
    const reply = tasks.addOutput(task.id, { text: last ? '答'.repeat(2500) : '答 ' + i });
    await tasks.deliver(reply.id, { sink: 'thread', to: task.id });
    tasks.addInput(
      task.id,
      {
        chatId: '7001',
        chatName: '群',
        chatType: 'group',
        messageId: '73' + i,
        sender: { id: 'u', name: '某人' },
        at: i,
        text: last ? '源'.repeat(600) : '源 ' + i,
      },
      'fake-chat:73' + i,
    );
    f.tick(100 * i + 2);
    const draft = tasks.addOutput(task.id, { text: last ? '稿'.repeat(600) : '稿 ' + i, mentions: [] });
    await tasks.deliver(draft.id, { sink: 'as-owner', to: { chatId: '7001', chatName: '群', chatType: 'group' } });
  }
}
test('the context of the live topics: title, goal, chat, the machine and pane of the agent, the latest sources and drafts with owner channel ids, and how many digests wait; reading it creates no task', async () => {
  const f = contextFixture();
  try {
    const { tasks, task } = f,
      source = {
        chatId: '7001',
        chatName: '火山发文平台映射',
        chatType: 'group',
        messageId: '7301',
        sender: { id: 'u1', name: '赵六' },
        at: 5,
        text: '接口什么时候好？',
        link: 'l',
        inThread: true,
      };
    f.tick(1);
    tasks.addInput(task.id, { text: '帮我改一下火山发文的接口' }, 'feishu:om_t1');
    f.tick(2);
    tasks.addInput(task.id, source, 'fake-chat:7301');
    f.tick(3);
    await tasks.deliver(tasks.addOutput(task.id, { text: '好的，已经改好了' }).id, { sink: 'thread', to: task.id });
    f.tick(7);
    const draft = tasks.addOutput(task.id, { text: '@赵六 改好了', mentions: [{ id: 'u1', name: '赵六' }] });
    await tasks.deliver(draft.id, {
      sink: 'as-owner',
      to: { chatId: '7001', chatName: '火山发文平台映射', chatType: 'group', replyTo: '7301', thread: true },
    });
    const before = tasks.list().length,
      { topics } = new ApiDigests(f.store, {
        channel,
        judgments: noJudgments,
        handovers: {} as Handovers,
        tasks,
      }).context(),
      at = f.at;
    assert.deepEqual(topics, [
      {
        id: 't1',
        title: '改接口',
        goal: '帮我改一下火山发文的接口',
        chatId: 'oc_1',
        chatName: '火山发文平台映射 - [需求同步群]',
        createdAt: 1,
        adopted: false,
        pending: 0,
        machine: 'machine-b',
        agent: 'w1:p1',
        running: true,
        sources: [
          {
            messageId: '7301',
            chatId: '7001',
            chatName: '火山发文平台映射',
            sender: '赵六',
            at: 5,
            text: '接口什么时候好？',
            inThread: true,
          },
        ],
        drafts: [
          {
            chatId: '7001',
            chatName: '火山发文平台映射',
            replyTo: '7301',
            thread: true,
            state: 'delivered',
            at: at(7),
            text: '@赵六 改好了',
            sent: { messageId: '7302', threadRoot: '7300' },
            sentBy: 'owner',
          },
        ],
      },
      {
        id: 't3',
        title: '接管 · review',
        goal: '接管 · review',
        chatId: 'oc_1',
        chatName: '火山发文平台映射 - [需求同步群]',
        createdAt: 1,
        adopted: true,
        pending: 1,
        machine: 'machine-b',
        agent: 'w1:p1',
        running: true,
        sources: [],
        drafts: [],
      },
    ]);
    assert.equal(tasks.list().length, before, 'a topic without a task gets none');
  } finally {
    f.close();
  }
});
test('the context says whether a draft that went out was sent by the judgment or by the owner', async () => {
  const f = contextFixture();
  try {
    const { tasks, task } = f,
      judgments = new Judgments(':memory:'),
      to = { chatId: '7001', chatName: '群', chatType: 'group' };
    const send = async (text: string) => {
      const d = await tasks.deliver(tasks.addOutput(task.id, { text, mentions: [] }).id, { sink: 'as-owner', to });
      judgments.hold(d.id, task.id, 1);
      return d;
    };
    const byJudge = await send('判断发的');
    judgments.judge(byJudge.id, { send: true, reason: '通知', dryRun: false, at: 2 }, 'sent');
    const byOwner = await send('所有者点的');
    judgments.judge(byOwner.id, { send: false, reason: '要问', dryRun: false, at: 2 }, 'asked');
    const [c] = new ApiDigests(f.store, { channel, judgments, handovers: {} as Handovers, tasks }).context().topics;
    const sentBy = (text: string) => c.drafts.find((d) => d.text === text)?.sentBy;
    assert.deepEqual([sentBy('判断发的'), sentBy('所有者点的')], ['judge', 'owner']);
  } finally {
    f.close();
  }
});
test('the context keeps the latest 10 sources and 10 drafts of a topic, each text cut to what routing needs; a draft not sent has no ids, and a draft with images names their messages too', async () => {
  const f = contextFixture();
  try {
    const { tasks, task } = f;
    for (let n = 1; n <= 4; n++) {
      f.tick(10 * n);
      tasks.addInput(task.id, { text: '问题 ' + n }, 'feishu:om_' + n);
      f.tick(10 * n + 1);
      await tasks.deliver(
        tasks.addOutput(task.id, { text: (n === 4 ? '长' : '答 ' + n).repeat(n === 4 ? 400 : 1) }).id,
        { sink: 'thread', to: task.id },
      );
    }
    for (let n = 1; n <= 12; n++)
      tasks.addInput(
        task.id,
        {
          chatId: '70' + n,
          chatName: '群 ' + n,
          chatType: 'group',
          messageId: '73' + n,
          sender: { id: 'u', name: '某人' },
          at: n,
          text: '问'.repeat(n === 12 ? 300 : 1),
        },
        'fake-chat:73' + n,
      );
    const to = { chatId: '7001', chatName: '群', chatType: 'group' };
    const slow = new Tasks(':memory:', {
      sinks: {
        'as-owner': { send: async () => ({ messageId: '7400', at: 1, owner: '王小明', attachments: ['7401', null] }) },
      },
      policy: { deliver: () => 'approve', end: () => 'allow' },
      now: Date.now,
    });
    const s = slow.create('x'),
      awaiting = await slow.deliver(slow.addOutput(s.id, { text: '待确认', mentions: [] }).id, {
        sink: 'as-owner',
        to,
      });
    const sent = await slow.deliver(
      slow.addOutput(s.id, {
        text: '带图',
        mentions: [],
        attachments: [{ kind: 'image', name: 'a.png', size: 1, id: 'x' }],
      }).id,
      { sink: 'as-owner', to },
    );
    await slow.decide(sent.id, true);
    f.store.data.topics[0].taskId = s.id;
    let [c] = new ApiDigests(f.store, {
      channel,
      judgments: noJudgments,
      handovers: {} as Handovers,
      tasks: slow,
    }).context().topics;
    assert.deepEqual(
      c.drafts.map((d) => [d.text, d.state, d.sent]),
      [
        ['待确认', 'awaiting', undefined],
        ['带图', 'delivered', { messageId: '7400', attachments: ['7401'] }],
      ],
    );
    assert.equal(awaiting.state, 'awaiting');
    f.store.data.topics[0].taskId = task.id;
    [c] = new ApiDigests(f.store, {
      channel,
      judgments: noJudgments,
      handovers: {} as Handovers,
      tasks,
    }).context().topics;
    assert.equal('exchanges' in c, false, 'the conversation is read from the agent, not from Bridge');
    assert.deepEqual(
      c.sources.map((x) => x.messageId),
      ['733', '734', '735', '736', '737', '738', '739', '7310', '7311', '7312'],
    );
    assert.deepEqual([c.sources[9].text.length, c.sources[9].text.at(-1)], [200, '…']);
    await slow.close();
  } finally {
    f.close();
  }
});
test('one live topic is read with a longer stretch than the list shows: the latest 20 sources and drafts of up to 500', async () => {
  const f = contextFixture();
  try {
    await longConversation(f, 12);
    const digests = new ApiDigests(f.store, {
        channel,
        judgments: noJudgments,
        handovers: {} as Handovers,
        tasks: f.tasks,
      }),
      answer: Answer = digests.topic('t1');
    assert.equal(answer.status, 200);
    const topic = answer.body.topic;
    assert.deepEqual(
      [topic.id, topic.title, topic.goal, topic.chatName, topic.pending],
      ['t1', '改接口', '帮我改一下火山发文的接口', '火山发文平台映射 - [需求同步群]', 0],
    );
    assert.deepEqual([topic.machine, topic.agent, 'exchanges' in topic], ['machine-b', 'w1:p1', false]);
    assert.deepEqual([topic.sources.length, topic.sources[0].text, topic.sources[11].text.length], [12, '源 1', 500]);
    assert.deepEqual([topic.drafts.length, topic.drafts[0].text, topic.drafts[11].text.length], [12, '稿 1', 500]);
    const [listed] = digests.context().topics;
    assert.deepEqual(
      [listed.sources.length, listed.sources[9].text.length],
      [10, 200],
      'the list keeps its short form',
    );
  } finally {
    f.close();
  }
});
test('one topic of more than 20 sources and drafts shows the latest 20 of each', async () => {
  const f = contextFixture();
  try {
    await longConversation(f, 23);
    const { body }: Answer = new ApiDigests(f.store, {
        channel,
        judgments: noJudgments,
        handovers: {} as Handovers,
        tasks: f.tasks,
      }).topic('t1'),
      { topic } = body;
    assert.deepEqual(
      [topic.sources.length, topic.sources[0].messageId, topic.drafts.length, topic.drafts[0].text],
      [20, '734', 20, '稿 4'],
    );
  } finally {
    f.close();
  }
});
test('reading one topic refuses what is not a live topic: 404 unknown_topic, 409 topic_not_live for one that ended, 400 invalid_request without an id; a topic without a task is read without making one', () => {
  const f = contextFixture();
  try {
    const digests = new ApiDigests(f.store, {
        channel,
        judgments: noJudgments,
        handovers: {} as Handovers,
        tasks: f.tasks,
      }),
      before = f.tasks.list().length;
    assert.deepEqual(digests.topic('gone'), { status: 404, body: { error: '话题不存在', code: 'unknown_topic' } });
    assert.deepEqual(digests.topic('t2'), {
      status: 409,
      body: { error: '话题当前没有运行中的 Agent 会话', code: 'topic_not_live' },
    });
    for (const id of ['', undefined, 7])
      assert.deepEqual(
        digests.topic(id),
        { status: 400, body: { error: 'topicId 应为话题的 ID', code: 'invalid_request' } },
        String(id),
      );
    const { body }: Answer = digests.topic('t3'),
      { topic } = body;
    assert.deepEqual([topic.id, topic.adopted, topic.pending, topic.sources, topic.drafts], ['t3', true, 1, [], []]);
    assert.equal(f.tasks.list().length, before);
  } finally {
    f.close();
  }
});
test('GET /api/topics/context?topicId= answers one topic to the access key only: 200 with {topic}, 404 and 409 for a topic that is not live, 400 without an id', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  const topic = (id: string, fields: Json) => ({
    id,
    bindingId: 'b',
    appId: 'a',
    chatId: 'oc_1',
    rootId: 'om_' + id,
    machineId: 'm',
    agent: 'w1:p1',
    agentName: 'feishu-' + id,
    title: '改接口',
    state: 'ready',
    error: '',
    messageIds: [],
    replySeq: 0,
    reactions: [],
    cards: [],
    createdAt: 1,
    ...fields,
  });
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      bindings: [route],
      topics: [topic('t', {}), topic('ended', { state: 'closed' })],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      bearer = { authorization: 'Bearer ' + key };
    const read = async (query: string, headers: Record<string, string>): Promise<Answer> => {
      const r = await fetch(`${origin}/api/topics/context?${query}`, { headers });
      return { status: r.status, body: await r.json() };
    };
    const one = await read('topicId=t', bearer);
    assert.deepEqual(
      [one.status, one.body.topic.id, one.body.topic.title, one.body.topic.chatName],
      [200, 't', '改接口', '个人助手'],
    );
    assert.deepEqual(await read('topicId=t', { origin }), { status: 401, body: { error: '请先登录' } });
    assert.deepEqual(await read('topicId=gone', bearer), {
      status: 404,
      body: { error: '话题不存在', code: 'unknown_topic' },
    });
    assert.deepEqual((await read('topicId=ended', bearer)).status, 409);
    assert.deepEqual(await read('topicId=', bearer), {
      status: 400,
      body: { error: 'topicId 应为话题的 ID', code: 'invalid_request' },
    });
    assert.deepEqual(
      (await read('', bearer)).body.topics.map((t: Json) => t.id),
      ['t'],
      'without topicId it is the list',
    );
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true });
  }
});
test('GET /api/topics/context and POST /api/topics/digest answer the access key only, not a console session; /api/state shows no digests', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-'))),
    state = path.join(dir, 'state'),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [{ id: 'm', name: 'machine-b', enabled: true }],
      bindings: [route],
      topics: [
        {
          id: 't',
          bindingId: 'b',
          appId: 'a',
          chatId: 'oc_1',
          rootId: 'om_1',
          machineId: 'm',
          agent: 'w1:p1',
          agentName: 'feishu-1',
          title: '改接口',
          state: 'ready',
          error: '',
          messageIds: ['om_1'],
          replySeq: 0,
          reactions: [],
          cards: [],
          createdAt: 1,
        },
      ],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim(),
      bearer = { authorization: 'Bearer ' + key };
    const login = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { origin },
        body: JSON.stringify({ key }),
      }),
      session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
    assert.equal(login.status, 200);
    assert.equal((await fetch(`${origin}/api/state`, { headers: session })).status, 200, 'the session is one');
    const ask = async (p: string, headers: Record<string, string>, body?: object): Promise<Answer> => {
      const r = await fetch(`${origin}/api/topics/${p}`, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const refused = { status: 401, body: { error: '这个接口只接受访问密钥' } },
      digest = { topicId: 't', key: 'route:1', text: '赵六：接口改好了' };
    assert.deepEqual(await ask('context', session), refused);
    assert.deepEqual(await ask('digest', session, digest), refused);
    assert.deepEqual(await ask('context', {}), { status: 401, body: { error: '请先登录' } });
    const context = await ask('context', bearer);
    assert.equal(context.status, 200);
    assert.deepEqual(
      context.body.topics.map((t: Json) => [t.id, t.title, t.chatName, t.pending]),
      [['t', '改接口', '个人助手', 0]],
    );
    assert.deepEqual(await ask('digest', bearer, digest), {
      status: 200,
      body: { topicId: 't', key: 'route:1', created: true, pending: 1 },
    });
    assert.deepEqual(await ask('digest', bearer, { ...digest, topicId: 'gone' }), {
      status: 404,
      body: { error: '话题不存在', code: 'unknown_topic' },
    });
    const shown: Json = await (await fetch(`${origin}/api/state`, { headers: bearer })).json();
    assert.equal('digests' in shown.topics[0], false);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(state, 'state.json'), 'utf8')).topics[0].digests.pending.map(
        (d: Json) => d.text,
      ),
      ['赵六：接口改好了'],
    );
  } finally {
    await server.stop();
    fs.rmSync(dir, { recursive: true });
  }
});
