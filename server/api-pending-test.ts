import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ApiPending } from './api-pending.ts';
import { ownerChannel } from '../capabilities/owner-channel.ts';
import { machineRuntime } from '../machines/machine-runtime.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { Messages } from '../messages/messages.ts';
import { Outbox } from '../messages/outbox.ts';
import { AgentSchedules } from '../schedules/agent-schedules.ts';
import { Schedules } from '../schedules/schedules.ts';
import { ApiRunRecords } from '../topics/api-run-records.ts';
import { ApiRuns } from '../topics/api-runs.ts';
import { Tasks } from '../tasks/task-core.ts';
import { topicConsumer } from '../topics/topics.ts';
import { waitingLines } from '../tasks/waiting-lines.ts';
import {
  adoptedSession,
  agentTasksOf,
  askFixture,
  assert,
  bash,
  bridgeClient,
  bridgeServer,
  coded,
  commandsOf,
  configFile,
  fixtureApp,
  freePort,
  listed,
  ownerWaitsOf,
  refOf,
  removeDir,
  route,
  routeConfig,
  routeProject,
  script,
  scripted,
  sessionGraphOf,
  until,
  waitingOf,
  noLogins,
} from '../testing/fixtures.ts';
import type { GraphRoot } from '../tasks/graph-types.ts';
import type { Call } from '../machines/operations.ts';
import type { AgentRequest } from '../runtimes/herdr/terminal.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Delivery } from '../tasks/task-types.ts';
import type { PendingItem } from './api-pending.ts';

// The list of what waits on the owner and the decisions on it, as the web page reaches them, over askFixture wired as server.ts wires it: f.t
// is a topic of the group 个人助手 whose agent is a1. What goes out as the owner goes nowhere, and fails with f.fake.fail.ownerSend; f.sent()
// gives the texts that went out. f.later(ms) moves the clock of everything.
async function pendingFixture() {
  const f = await askFixture();
  const started = Date.now();
  const clock = { offset: 0 };
  const now = () => started + clock.offset;
  const call = (async (_m: unknown, method: string, params: Record<string, unknown>) => {
    if (method === 'ownerChat') return { chatId: params.chatId, chatName: '产品讨论', chatType: 'group' };
    throw Error('the owner channel of this test only reads chats');
  }) as unknown as Call;
  const deps = f.topics.deps;
  const messages = new Messages(f.store.messages, {
    tasks: f.tasks,
    topics: f.topics,
    app: fixtureApp,
    owner: () => f.m,
    channel: () => 'fake-chat',
    channelOps: ownerChannel(call),
    send: async () => 'om_card',
    updateCard: async () => {},
    judgments: new Judgments(':memory:'),
    outbox: new Outbox(path.join(f.dir, 'outbox')),
    agentPrefix: () => false,
    routes: noLogins.routes,
    now,
  });
  const schedules = new Schedules(f.store.schedules, {
    topics: f.topics,
    sessions: f.sessions,
    agents: f.agentSpecs,
    workspaces: f.workspaceRecord,
    askModel: f.deps.askModel,
    machine: f.deps.machine,
    online: f.deps.online,
    app: fixtureApp,
    send: async () => 'om_post',
    members: async () => [],
    now,
    every: 24 * 3600000,
  });
  const agentSchedules = new AgentSchedules(f.store.schedules, {
    topics: f.topics,
    schedules,
    app: fixtureApp,
    updateCard: async (...args) => deps.updateCard(...args),
    now,
  });
  const apiRuns = new ApiRuns(f.store.topics, {
    records: new ApiRunRecords(path.join(f.dir, 'tasks.db')),
    sessions: f.sessions,
    agentSpecs: f.agentSpecs,
    machine: f.deps.machine,
    online: f.deps.online,
    readTranscript: async () => ({ found: false, entries: [], incomplete: false }),
    now,
  });
  const graph = { rootKeys: () => sessionGraphOf(f).rootKeys() };
  const waits = ownerWaitsOf(f, { messages, agentSchedules });
  const api = new ApiPending(f.store, {
    waits,
    graph,
    log: () => {},
    chats: { of: (record) => f.topics.chats.of(record) },
    messages,
    requestCards: { decide: (...args) => f.topics.requestCards.decide(...args) },
    agentSchedules,
    asks: { find: (id) => f.asks.find(id), decide: (...args) => f.asks.decide(...args) },
  });
  const commands = commandsOf(f, [messages, agentSchedules]);
  let roots = 0;
  const tasks = agentTasksOf(f, async () => `om_bound_${++roots}`, { runs: schedules, asks: f.asks });
  const { close, later } = f;
  return Object.assign(f, {
    messages,
    schedules,
    agentSchedules,
    apiRuns,
    graph,
    waits,
    later(ms: number) {
      clock.offset += ms;
      later(ms);
    },
    sent: () =>
      f.tasks
        .deliveriesTo('as-owner')
        .filter((d) => d.state === 'delivered')
        .map((d) => (d.body as { text: string }).text),
    now,
    // The agent of f.t drafts text, with attachments, to the chat 产品讨论.
    async draft(text: string, attachments: object[] = []) {
      const body = { agent: refOf(f, f.t), chatId: 'chat-2', text, attachments };
      return ((await commands.run(f.m, 'messages', 'send', body)) as { delivery: Delivery }).delivery;
    },
    propose: (task: string, t: Topic = f.t) =>
      commands.run(f.m, 'schedules', 'add', {
        agent: refOf(f, t),
        name: '每日提交总结',
        mode: 'run',
        cron: '30 9 * * *',
        timeZone: 'Asia/Shanghai',
        task,
      }),
    proposeChange: (change: object) => commands.run(f.m, 'schedules', 'update', { agent: refOf(f, f.t), ...change }),
    // The agent at ref binds itself to a new topic in chat, as norn task bind does.
    async bind(ref: string, chat: string, title: string) {
      await tasks.run(f.m, 'bind', { agent: ref, chat, title });
      await f.settle();
    },
    // Runs an automation task now; resolves to the reference of the agent of the run.
    async startRun() {
      const s = schedules.add({
        bindingId: 'b',
        mode: 'run',
        cron: '0 9 * * *',
        timeZone: 'Asia/Shanghai',
        task: '总结',
      });
      await schedules.triggerNow(s.id);
      await schedules.settled();
      await f.settle();
      return f.rt.agents.at(-1)!.ref;
    },
    // An agent in 评审群 that waits in its terminal for something that no request stands for; resolves to its topic.
    async stuckTopic() {
      await f.ask();
      const topic = await f.asked();
      f.rt.stream(refOf(f, topic)).emit({ type: 'stuck' });
      await f.commit();
      return topic;
    },
    // The agent at ref waits on requests besides those that it waits on.
    async request(ref: string, ...requests: AgentRequest[]) {
      f.rt.requests[ref] = [...(f.rt.requests[ref] ?? []), ...requests];
      for (const r of requests) f.rt.stream(ref).open(r.id);
      await f.commit();
    },
    // A background ask of the agent of f.t; resolves to its id and the reference of its agent.
    async askAway(title = '评审 MR') {
      const { topicId } = await f.ask({ chat: undefined, title });
      await f.settle();
      return { id: topicId as string, ref: f.rt.agents.at(-1)!.ref };
    },
    list: () => api.list(),
    items: async () => (await api.list()).items,
    // The one item of kind.
    async only<K extends PendingItem['kind']>(kind: K) {
      const found = (await api.list()).items.filter((item) => item.kind === kind);
      assert.equal(found.length, 1);
      return found[0] as PendingItem & { kind: K };
    },
    decide: (id: unknown, action: unknown, more: object = {}) => api.decide({ id, action, ...more }),
    answers: () =>
      f.rt.calls.filter((c) => c[0] === 'answer').map(([, { agent, request, answer }]) => [agent, request, answer]),
    close() {
      schedules.stop();
      close();
    },
  });
}
const done = { status: 200, body: { ok: true } };
const gone = { status: 409, body: { error: 'Agent 不再等待这个请求' } };
const permission = bash as AgentRequest & { kind: 'permission' };
const question: AgentRequest = {
  id: 2,
  kind: 'question',
  toolName: 'AskUserQuestion',
  inputPreview: '{}',
  questions: [
    {
      question: '用哪种数据库？',
      header: '数据库',
      options: [{ label: 'SQLite', description: '本地' }],
      multiSelect: false,
    },
  ],
};

test('GET /api/pending lists everything that waits on the owner, the newest first, with where it comes from and all that it says', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  f.later(1000);
  const ask = await f.askAway();
  f.later(1000);
  const review = await f.stuckTopic();
  await f.request('a1', bash, question);
  f.later(1000);
  await f.request(ask.ref, { ...bash, id: 7, description: undefined });
  const text = '正文'.repeat(300);
  const task = '总结昨天的提交，'.repeat(60);
  f.later(3600000);
  const draft = await f.draft(text);
  f.later(60000);
  await f.propose(task);
  const { items, missing } = await f.list();
  assert.equal(missing, undefined);
  assert.deepEqual(
    items.slice(0, 2).map((item) => item.kind),
    ['proposal', 'draft'],
  );
  const times = items.map((item) => item.since!);
  assert.deepEqual(
    times,
    times.toSorted((a, b) => b - a),
  );
  // What the agent of the topic asked in the background and in another chat is in its tree.
  const root = `topic:${f.t.id}`;
  const inGroup = {
    node: root,
    root,
    title: f.t.title,
    machine: 'machine-b',
    agent: 'machine-b · Claude',
    chat: '个人助手',
  };
  const inBackground = {
    node: `ask:${ask.id}`,
    root,
    title: '评审 MR',
    machine: 'machine-b',
    agent: 'machine-b · Claude',
  };
  const shown = items.map(({ id, since, ...item }) => item);
  const offered = { toolName: 'Bash', preview: 'ls -la', decisions: ['allow', 'allow_always', 'deny'] };
  const next = (items[0] as PendingItem & { kind: 'proposal' }).next;
  assert.equal(next.length, 5);
  for (const at of next) assert.ok(at > f.now());
  for (const item of [
    {
      ...inGroup,
      kind: 'proposal',
      change: 'add',
      name: '每日提交总结',
      schedule: '每天 09:30',
      mode: '独立运行',
      notes: [
        '时区 Asia/Shanghai，cron：30 9 * * *',
        '每次运行由新的 Agent 在后台执行，不开飞书话题；有需要通知的内容时以机器人发消息，最终回复记为运行结论。',
      ],
      next,
      task: task.trim(),
      expiresAt: f.now() + 30 * 60000,
    },
    {
      ...inGroup,
      kind: 'draft',
      version: (items.find((item) => item.kind === 'draft') as PendingItem & { kind: 'draft' }).version,
      to: { chatId: 'chat-2', name: '产品讨论', direct: false },
      text,
      attachments: [],
      editable: true,
    },
    { ...inGroup, kind: 'permission', description: '列出文件', ...offered },
    {
      ...inGroup,
      kind: 'question',
      questions: [
        {
          question: '用哪种数据库？',
          header: '数据库',
          options: [{ label: 'SQLite', description: '本地' }],
          multiple: false,
        },
      ],
    },
    { ...inBackground, kind: 'permission', ...offered },
    {
      node: `topic:${review.id}`,
      root,
      title: review.title,
      machine: 'machine-b',
      agent: '评审用',
      chat: '评审群',
      kind: 'blocked',
    },
  ])
    assert.ok(
      shown.some((x) => isDeepStrictEqual(x, item)),
      JSON.stringify(item) + '\nin ' + JSON.stringify(shown, null, 1),
    );
  assert.equal(items.length, 6);
  assert.equal(items[1].id, `draft.${draft.id}`);
  assert.equal(items[1].since, draft.createdAt);
});
test('every item is listed, however many there are, also those of a group open to its members, which norn task waiting leaves out', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const members = f.store.data.bindings.find((b) => b.id === 'b')!;
  for (let i = 0; i < 25; i++) await f.draft('第 ' + i + ' 条');
  await f.request('a1', bash);
  members.access = 'members';
  const items = await f.items();
  assert.equal(items.filter((item) => item.kind === 'draft').length, 25);
  assert.equal(items.filter((item) => item.kind === 'permission').length, 1);
  assert.match(waitingLines(await waitingOf(f).view(), f.now()), /^在等所有者处理的事：没有。/);
});
test('the list reads the sessions that wait on the owner and no other, since a page reads it every few seconds next to hundreds of sessions', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const asking = await f.askAway();
  await f.askAway('查日志');
  await f.request(asking.ref, bash);
  await f.draft('正文');
  const read: string[] = [];
  const get = f.sessions.get.bind(f.sessions);
  f.sessions.get = (id) => {
    read.push(id);
    return get(id);
  };
  assert.equal((await f.items()).length, 2);
  assert.deepEqual(read, [asking.id]);
});
test('the runs of automation tasks and those through the interface are not listed: their requests follow the rule of a run that nobody attends', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const inRun = await f.startRun();
  const { id } = await f.apiRuns.submit({ config: 'machine-b · Claude', prompt: '按要求处理这一段' });
  await f.apiRuns.started(id);
  const throughApi = f.rt.agents.at(-1)!.ref;
  assert.notEqual(inRun, throughApi);
  for (const ref of [inRun, throughApi]) {
    // The denial that the rule gives does not reach the agent, so that its request stays.
    f.rt.on.answer = () => Promise.reject(Error('没有响应'));
    await f.request(ref, bash);
    assert.equal(f.rt.requests[ref].length, 1);
  }
  assert.deepEqual(await f.items(), []);
});
test('the id of an item is safe in a URL and stays the same while it waits, also across a restart of the control plane', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  await f.request('a1', bash, question);
  await f.request(ask.ref, bash);
  await f.draft('正文');
  await f.propose('总结');
  const ids = async () => (await f.items()).map((item) => item.id).sort();
  const before = await ids();
  assert.equal(new Set(before).size, 5);
  for (const id of before) assert.match(id, /^[A-Za-z0-9._~-]+$/);
  assert.deepEqual(await ids(), before);
  await f.restartAsks();
  assert.deepEqual(await ids(), before);
});
test('a decision takes effect once: 200 for the first, 409 for the same item again, which is no longer listed', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  await f.request('a1', bash, question);
  await f.request(ask.ref, { ...bash, id: 9 });
  await f.draft('正文');
  await f.propose('总结');
  const inBackground = (await f.items()).find((item) => item.title === '评审 MR')!;
  const inTopic = (await f.items()).find((item) => item.kind === 'permission' && item !== inBackground && item.chat)!;
  const answer = { answers: { '用哪种数据库？': ['MySQL'] } };
  const draft = await f.only('draft');
  const decisions: [string, string, object?][] = [
    [inBackground.id, 'deny'],
    [inTopic.id, 'allow'],
    [(await f.only('question')).id, 'answer', answer],
    [draft.id, 'send', { version: draft.version, text: '改过的正文' }],
    [(await f.only('proposal')).id, 'confirm'],
  ];
  for (const [id, action, more] of decisions) {
    assert.deepEqual(await f.decide(id, action, more), done);
    const again = await f.decide(id, action, more);
    assert.equal(again.status, 409, id);
    assert.ok('error' in again.body && again.body.error);
  }
  assert.deepEqual(await f.items(), []);
  assert.deepEqual(f.answers(), [
    [ask.ref, 9, { decision: 'deny', message: '用户在网页上拒绝了这次操作' }],
    ['a1', 1, { decision: 'allow' }],
    ['a1', 2, { answers: { '用哪种数据库？': ['MySQL'] } }],
  ]);
  assert.deepEqual(f.sent(), ['改过的正文']);
  assert.equal(f.store.data.schedules.length, 1);
});
test('a request under the number of an earlier one has another id, and a decision under the id of the earlier one answers nobody, in a topic and in the background', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  for (const ref of ['a1', ask.ref]) {
    await f.request(ref, bash);
    const { id } = await f.only('permission');
    f.rt.requests[ref] = [];
    f.rt.stream(ref).withdraw(1);
    await f.commit();
    assert.deepEqual(await f.decide(id, 'allow'), gone);
    await f.request(ref, { ...bash, inputPreview: 'rm -rf build' });
    const reused = await f.only('permission');
    assert.notEqual(reused.id, id);
    assert.deepEqual(await f.decide(id, 'allow'), gone);
    assert.deepEqual(f.answers(), []);
    assert.deepEqual(await f.decide(reused.id, 'deny'), done);
    f.rt.calls.length = 0;
  }
});
test('what is no decision on the item is refused with 400 and changes nothing; an id that names nothing that waits gets 409', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  await f.stuckTopic();
  await f.request('a1', { ...permission, decisions: ['allow', 'deny'] }, question);
  await f.draft('正文');
  await f.propose('总结');
  const before = await f.items();
  for (const id of [undefined, null, 5, '', 'draft', 'draft.', 'request.a.b', 'request.a..b', 'other.1', 'a.b.c.d.e'])
    assert.equal((await f.decide(id, 'send')).status, 400, String(id));
  for (const [kind, action, more] of [
    ['draft', 'allow'],
    ['draft', 'send', { text: ' ' }],
    ['draft', 'send', { text: null }],
    // More than the card of the draft holds, on which the owner could no longer see what goes out.
    ['draft', 'send', { text: '长'.repeat(60000) }],
    ['permission', 'allow_always'],
    ['permission', undefined],
    ['question', 'allow'],
    ['question', 'answer'],
    ['question', 'answer', { answers: { '用哪种数据库？': [] } }],
    ['proposal', 'send'],
    ['blocked', 'allow'],
  ] as [PendingItem['kind'], unknown, object?][]) {
    const item = await f.only(kind);
    const { status, body } = await f.decide(item.id, action, {
      ...('version' in item && { version: item.version }),
      ...more,
    });
    assert.equal(status, 400, `${kind} ${action} ${JSON.stringify(more)}`);
    assert.ok('error' in body && body.error);
  }
  assert.deepEqual(await f.items(), before);
  assert.deepEqual([f.answers(), f.sent()], [[], []]);
  const nobody = '00000000-0000-4000-8000-000000000000';
  const encoded = Buffer.from(nobody).toString('base64url');
  for (const id of [`draft.${nobody}`, `proposal.${nobody}`, `request.${encoded}.MQ.0123456789abcdef`]) {
    const action = { draft: 'send', proposal: 'confirm', request: 'allow' }[id.split('.')[0]];
    assert.equal((await f.decide(id, action)).status, 409, id);
  }
});
test('a request that offers no decision or no question can only be answered in the terminal: it is listed as such and takes no decision', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  for (const [request, waitsOn, action, more] of [
    [{ ...permission, decisions: [] }, '在等一个权限请求的回答（Bash）', 'allow'],
    [{ ...question, questions: [] }, '在等一个提问的回答', 'answer', { answers: {} }],
  ] as [AgentRequest, string, string, object?][]) {
    await f.request('a1', request);
    const blocked = await f.only('blocked');
    assert.equal(blocked.waitsOn, waitsOn);
    assert.equal((await f.decide(blocked.id, action, more)).status, 400);
    assert.equal((await f.only('blocked')).id, blocked.id);
    f.rt.requests.a1 = [];
    f.rt.stream('a1').withdraw(request.id);
    await f.commit();
  }
  assert.deepEqual(f.answers(), []);
});
test('a change of a schedule is listed with what the schedule is before it', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  await f.propose('总结昨天的提交');
  assert.deepEqual(await f.decide((await f.only('proposal')).id, 'confirm'), done);
  const [{ id }] = f.store.data.schedules;
  await f.proposeChange({ id, cron: '0 10 * * *', task: '总结上周的提交' });
  const { change, current, schedule, task } = await f.only('proposal');
  assert.deepEqual(
    { change, current, schedule, task },
    {
      change: 'update',
      current: { id: id.slice(0, 8), name: '每日提交总结', schedule: '每天 09:30', task: '总结昨天的提交' },
      schedule: '每天 10:00',
      task: '总结上周的提交',
    },
  );
});
test('a draft is sent as the list showed it: with the version of an earlier state it is answered 409 and waits on, with the one of now it goes out', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  await f.draft('正文');
  const before = (await f.only('draft')) as PendingItem & { kind: 'draft' };
  f.fake.fail.ownerSend = Error('machine-b 的 Bridge 客户端不在线');
  assert.equal((await f.decide(before.id, 'send', { version: before.version, text: '改过的正文' })).status, 502);
  delete f.fake.fail.ownerSend;
  assert.deepEqual(await f.decide(before.id, 'send', { version: before.version }), {
    status: 409,
    body: { error: '内容或发送方式已经变了，请看最新的卡片' },
  });
  assert.deepEqual(f.sent(), []);
  const now = (await f.only('draft')) as typeof before;
  assert.equal(now.text, '改过的正文');
  assert.equal((await f.decide(before.id, 'send', { version: 7 })).status, 409);
  assert.deepEqual(await f.decide(before.id, 'send', { version: now.version }), done);
  assert.deepEqual(f.sent(), ['改过的正文']);
  // Not sending it needs no version: nothing goes out.
  await f.draft('另一条');
  assert.deepEqual(await f.decide((await f.only('draft')).id, 'drop', { version: before.version }), done);
});
test('while a machine is disconnected everything is listed as before, and a decision that needs it is answered 502 with the name of the machine and leaves the item waiting', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  await f.request('a1', bash);
  await f.request(ask.ref, bash);
  const draft = await f.draft('正文');
  await f.propose('总结');
  const before = await f.items();
  f.rt.down = coded('client_offline', '机器 machine-b 离线');
  f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
  const failure = '发送失败：machine-b 的 Bridge 客户端不在线';
  f.fake.fail.ownerSend = Error('machine-b 的 Bridge 客户端不在线');
  assert.deepEqual(await f.items(), before);
  for (const { id } of before.filter((item) => item.kind === 'permission'))
    assert.deepEqual(await f.decide(id, 'allow'), {
      status: 502,
      body: { error: 'machine-b 与 Bridge 断开连接' },
    });
  const { version } = before.find((item) => item.kind === 'draft') as PendingItem & { kind: 'draft' };
  assert.deepEqual(await f.decide(`draft.${draft.id}`, 'send', { version }), {
    status: 502,
    body: { error: failure },
  });
  assert.deepEqual(
    (await f.items()).map((item) => item.id),
    before.map((item) => item.id),
  );
  assert.equal((await f.only('draft')).failure, failure);
  // What needs no machine goes on.
  assert.deepEqual(await f.decide((await f.only('proposal')).id, 'cancel'), done);
});
// The errors with which the owner ends an answer that went to the agent of machine-b, as they come out of the calls to its client, and what
// the web page says for each.
const lostAnswers: [string, Error, string][] = [
  [
    'the machine did not answer in time',
    Object.assign(Error('请求超时：answer'), { timedOut: true }),
    'machine-b 没有及时响应，不能确定 Agent 有没有收到回答',
  ],
  [
    'the connection broke while the answer was under way',
    coded('disconnected', '连接已断开'),
    'machine-b 与 Bridge 断开连接，不能确定 Agent 有没有收到回答',
  ],
  [
    'the client could not reach the runtime',
    coded('runtime_unreachable', 'herdr 没有响应'),
    'machine-b 的 Agent 运行时连不上，不能确定 Agent 有没有收到回答',
  ],
  ['the client was offline, so nothing was sent', coded('client_offline', '机器离线'), 'machine-b 与 Bridge 断开连接'],
];
const unansweredBefore = '之前提交的回答没有结果，不能确定 Agent 有没有收到。可以再提交一次';
test('an answer without a result says so, and that nobody knows whether the agent got it unless nothing was sent; the request stays listed and can be answered again, in a topic and in the background', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  const answerOnce = f.rt.on.answer;
  for (const ref of ['a1', ask.ref]) {
    await f.request(ref, bash);
    const { id } = await f.only('permission');
    for (const [name, error, words] of lostAnswers) {
      const fails = (() => Promise.reject(error)) as Call;
      f.rt.on.answer = () => machineRuntime(fails).of(f.m).answer('p', '1', { decision: 'allow' });
      assert.deepEqual(await f.decide(id, 'allow'), { status: 502, body: { error: words } }, name);
      assert.equal((await f.only('permission')).id, id, name);
    }
    assert.equal(
      (await f.only('permission')).notice,
      unansweredBefore,
      'one of the answers may have reached the agent',
    );
    f.rt.on.answer = () =>
      machineRuntime((() => Promise.reject(Error('unused'))) as Call)
        .of({ ...f.m, enabled: false })
        .answer('p', '1', { decision: 'allow' });
    assert.deepEqual(await f.decide(id, 'allow'), { status: 502, body: { error: '机器已停用' } });
    assert.equal((await f.only('permission')).notice, unansweredBefore);
    f.rt.on.answer = answerOnce;
    assert.deepEqual(await f.decide(id, 'allow'), done);
    assert.deepEqual(await f.items(), []);
  }
});
test('an item whose answer got no result says so while it waits, a permission as a question, and one whose answer was not sent does not', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  await f.request('a1', bash);
  await f.request('a1', question);
  const answers = { '用哪种数据库？': ['SQLite'] };
  const notices = async () => [(await f.only('permission')).notice, (await f.only('question')).notice];
  f.rt.on.answer = () => {
    throw coded('client_offline', '机器离线');
  };
  assert.equal((await f.decide((await f.only('permission')).id, 'allow')).status, 502);
  assert.deepEqual(await notices(), [undefined, undefined]);
  const late = () => {
    throw Object.assign(Error('请求超时：answer'), { timedOut: true });
  };
  f.rt.on.answer = late;
  assert.equal((await f.decide((await f.only('question')).id, 'answer', { answers })).status, 502);
  assert.deepEqual(await notices(), [undefined, unansweredBefore]);
  f.rt.on.answer = late;
  assert.equal((await f.decide((await f.only('permission')).id, 'allow')).status, 502);
  assert.deepEqual(await notices(), [unansweredBefore, unansweredBefore]);
});
test('a permission offers and takes on the web page the decisions that its card has buttons for, and no other that a runtime names', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const unknown = 'allow_for_an_hour' as 'allow';
  await f.request('a1', { ...permission, decisions: ['allow', unknown, 'deny'] });
  const listed = await f.only('permission');
  assert.deepEqual(listed.decisions, ['allow', 'deny']);
  assert.equal((await f.decide(listed.id, unknown)).status, 400);
  assert.deepEqual(f.answers(), []);
  assert.deepEqual(await f.decide(listed.id, 'deny'), done);
});
test('what cannot be read keeps nothing else from the list, whose missing names what it is short of for as long as that stays so', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  await f.request('a1', bash);
  await f.request(ask.ref, bash);
  const broken = await f.draft('坏的', [
    { kind: 'file', name: '日志.txt', data: Buffer.from('日志').toString('base64') },
  ]);
  await f.draft('正文');
  await f.propose('总结');
  const kinds = async () => {
    const { items, missing } = await f.list();
    return { listed: items.map((item) => `${item.kind} ${item.chat ?? '后台'}`).sort(), missing };
  };
  const all = ['draft 个人助手', 'draft 个人助手', 'permission 个人助手', 'permission 后台', 'proposal 个人助手'];
  assert.deepEqual(await kinds(), { listed: all, missing: undefined });

  // One session and one record of a send that nobody can read.
  const get = f.sessions.get.bind(f.sessions);
  f.sessions.get = async (id) => {
    if (id === f.t.session) throw Error('disk I/O error');
    return get(id);
  };
  const outbox = path.join(f.dir, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, broken.key + '.json'), '{"text":');
  const short = { listed: [all[0], all[3], all[4]], missing: ['Agent 的请求', '待发消息'] };
  assert.deepEqual(await kinds(), short);
  assert.deepEqual(await kinds(), short);

  // A module that cannot say what it has, and a graph that cannot be read, which leaves each item at the root of its own.
  const { waitingProposals } = f.agentSchedules;
  const { rootKeys } = f.graph;
  f.agentSchedules.waitingProposals = () => Promise.reject(Error('no proposals'));
  f.graph.rootKeys = () => {
    throw Error('no graph');
  };
  assert.deepEqual(await kinds(), {
    listed: [all[0], all[3]],
    missing: ['Agent 的请求', '待发消息', '定时任务提案', '所在的任务'],
  });
  for (const { node, root } of await f.items()) assert.equal(root, node);

  // The next reading after all of it can be read again is whole.
  f.sessions.get = get;
  fs.rmSync(path.join(outbox, broken.key + '.json'));
  Object.assign(f.agentSchedules, { waitingProposals });
  Object.assign(f.graph, { rootKeys });
  assert.deepEqual(await kinds(), { listed: all, missing: undefined });
});
test('a request that asks the same as an earlier one under its number is another one: the id of the earlier one answers nobody, and an id without the time that a request opened names only a request without one', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  const ask = await f.askAway();
  // The preview is cut, so two calls that differ only after the cut ask the same as far as Bridge can tell.
  for (const ref of ['a1', ask.ref]) {
    await f.request(ref, bash);
    const { id } = await f.only('permission');
    f.later(1000);
    f.rt.requests[ref] = [];
    f.rt.stream(ref).withdraw(1);
    await f.request(ref, bash);
    const reused = await f.only('permission');
    assert.notEqual(reused.id, id);
    const untimed = reused.id.split('.').slice(0, 4).join('.');
    for (const other of [id, untimed]) assert.deepEqual(await f.decide(other, 'allow'), gone);
    assert.deepEqual(f.answers(), []);
    // Nor is the earlier one being answered while the other is.
    let take: undefined | (() => void);
    f.rt.on.answer = (params, run) => new Promise((resolve) => (take = () => resolve(run(params))));
    const onItsWay = f.decide(reused.id, 'allow');
    await until(() => take, 'the answer is on its way');
    assert.deepEqual(await f.decide(id, 'allow'), gone);
    take!();
    assert.deepEqual(await onItsWay, done);
    delete f.rt.on.answer;
    assert.deepEqual(f.answers(), [[ref, 1, { decision: 'allow' }]]);
    f.rt.calls.length = 0;
  }
});
test('an agent that an owner is about to adopt is not listed; once it is bound to a topic, whether from its terminal or from the run of an automation task, its requests are listed under the topic and can be decided', async (t) => {
  const f = await pendingFixture();
  t.after(f.close);
  f.rt.agents.push(listed('w9:p9', { kind: 'codex', name: 'terminal', status: 'idle', session: 's-terminal' }));
  f.rt.requests['w9:p9'] = [bash];
  assert.deepEqual(await f.items(), []);
  await f.bind('w9:p9', '评审群', '接着做');
  f.rt.requests['w9:p9'] = [];
  await f.request('w9:p9', bash);
  const adopted = await f.only('permission');
  assert.deepEqual(
    [adopted.title, adopted.chat, adopted.machine, adopted.agent],
    ['接着做', '评审群', 'machine-b', 'Codex'],
  );
  assert.deepEqual(await f.decide(adopted.id, 'allow'), done);

  const ref = await f.startRun();
  await f.bind(ref, '个人助手', '持续跟进');
  await f.request(ref, { ...bash, id: 5 });
  const taken = await f.only('permission');
  assert.deepEqual([taken.title, taken.chat], ['持续跟进', '个人助手']);
  assert.deepEqual(await f.decide(taken.id, 'deny'), done);
  assert.deepEqual(
    f.answers().map(([agent, request]) => [agent, request]),
    [
      ['w9:p9', 1],
      [ref, 5],
    ],
  );
});

test('GET /api/pending and POST /api/pending/decide answer the access key only, whatever else a request carries, and with it list what waits in the state of the control plane, of every kind and from every place, and decide it', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')));
  t.after(() => removeDir(dir));
  const state = path.join(dir, 'state');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(state);
  // A topic whose agent is gone, with a draft and a schedule that still wait for the owner; and a topic and a background ask of its agent,
  // whose agents wait on a permission request each once the client of their machine is in (see testing/scripted-runtime.ts).
  const tasks = new Tasks(path.join(state, 'tasks.db'), {
    sinks: { 'as-owner': { send: async () => ({}) } },
    policy: { deliver: () => 'approve', end: () => 'allow' },
    now: () => Date.now() - 60000,
  });
  const task = tasks.create('排查告警');
  const to = { chatId: 'chat-2', chatName: '产品讨论', chatType: 'group' };
  const { id: output } = tasks.addOutput(task.id, { text: '告警已经恢复', mentions: [] });
  const draft = await tasks.deliver(output, { sink: 'as-owner', to });
  await tasks.close();
  const machine = { id: 'm', name: 'machine-b', enabled: true };
  await adoptedSession(state, { machine, topic: 't-open', agent: { ref: 'w1:p1' } });
  await adoptedSession(state, { machine, ask: 'ask-1', agent: { ref: 'w1:p2' } });
  const topic = { id: 't', bindingId: 'b', appId: 'a', chatId: 'oc_1', rootId: 'om_1', title: '排查告警' };
  const proposal = {
    id: 'proposal-1',
    kind: 'add',
    fields: { mode: 'run', name: '巡检', cron: '0 * * * *', timeZone: 'UTC', task: '巡检一遍' },
    messageId: 'om_p',
    expiresAt: Date.now() + 30 * 60000,
  };
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({
      machines: [machine],
      apps: [{ id: 'a', name: 'bot', appId: 'cli_bot', allowedUsers: ['ou_owner'], enabled: false }],
      projects: [routeProject],
      agentConfigs: [routeConfig],
      bindings: [route],
      topics: [
        {
          ...topic,
          ...{ machineId: 'm', agentConfigId: 'c', state: 'closed', error: '', routed: true, swept: true },
          ...{ messageIds: [], reactions: [], cards: [], createdAt: 1, endedAt: Date.now() },
        },
        {
          ...{ ...topic, id: 't-open', rootId: 'om_2', title: '修登录' },
          ...{ machineId: 'm', state: 'open', session: 't-open', adopted: { kind: 'claude' }, error: '' },
          ...{ messageIds: ['om_2'], reactions: [], cards: [], createdAt: 2 },
        },
      ],
      asks: [
        {
          ...{ id: 'ask-1', title: '评审 MR', bindingId: 'b', appId: 'a', state: 'open', askers: {}, unanswered: [] },
          ...{ asker: { external: topicConsumer('t-open') }, machineId: 'm', agentConfigId: 'c', kind: 'claude' },
          ...{ createdAt: 3, lastInputAt: Date.now() },
        },
      ],
      topicTasks: [{ topicId: 't', taskId: task.id }],
      scheduleProposals: [{ topicId: 't', proposal }],
    }),
  );
  const server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  t.after(() => server.stop());
  const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
  const call = async (method: string, p: string, headers: Record<string, string>, body?: object) => {
    const r = await fetch(origin + p, { method, headers, ...(body && { body: JSON.stringify(body) }) });
    return { status: r.status, body: (await r.json()) as any };
  };
  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { origin },
    body: JSON.stringify({ key }),
  });
  const session = { cookie: login.headers.get('set-cookie')!.split(';')[0], origin };
  const decision = { id: `draft.${draft.id}`, action: 'drop' };
  const refused = { status: 401, body: { error: '这个接口只接受访问密钥' } };
  for (const headers of [{}, { origin }, session, { authorization: 'Bearer wrong' }] as Record<string, string>[]) {
    assert.deepEqual(await call('GET', '/api/pending', headers), refused);
    assert.deepEqual(await call('POST', '/api/pending/decide', headers, decision), refused);
  }
  const bearer = { authorization: 'Bearer ' + key };
  const items = async () => {
    const { items, ...rest } = (await call('GET', '/api/pending', bearer)).body;
    assert.deepEqual(rest, {});
    return items as PendingItem[];
  };
  const decide = (body: object) => call('POST', '/api/pending/decide', bearer, body);

  const { events, calls, commands } = script(dir);
  const { config } = (await call('POST', '/api/machines/token', bearer, { id: 'm' })).body;
  const runtime = scripted({ events, calls, waiting: true });
  const client = bridgeClient(configFile(dir, 'client.json', JSON.stringify({ ...JSON.parse(config), runtime })), {
    BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'),
  });
  t.after(async () => {
    client.kill();
    await client.exited;
  });
  const asking = async () => (await items()).filter((item) => item.kind === 'permission');
  await until(async () => (await asking()).length === 2, 'the topic and the background ask wait on their requests');
  const requests = await asking();
  assert.deepEqual(requests.map(({ node, root, title, machine, chat }) => [node, root, title, machine, chat]).sort(), [
    ['ask:ask-1', 'topic:t-open', '评审 MR', 'machine-b', undefined],
    ['topic:t-open', 'topic:t-open', '修登录', 'machine-b', route.name],
  ]);
  const { roots } = (await call('GET', '/api/graph/roots', bearer)).body;
  assert.deepEqual(roots.map((root: GraphRoot) => root.node.key).sort(), ['topic:t', 'topic:t-open']);
  for (const { id } of requests) {
    const allow = { id, action: 'allow' };
    assert.deepEqual(await decide(allow), { status: 200, body: { ok: true } });
    assert.equal((await decide(allow)).status, 409);
  }
  assert.deepEqual(
    commands()
      .filter((c) => c.startsWith('answer '))
      .sort(),
    ['answer w1:p1 1 {"decision":"allow"}', 'answer w1:p2 1 {"decision":"allow"}'],
  );

  assert.deepEqual(
    (await items()).map(({ id, node, root, title, machine, agent, chat }) => [
      id,
      node,
      root,
      title,
      machine,
      agent,
      chat,
    ]),
    ['proposal.proposal-1', `draft.${draft.id}`].map((id) => [
      id,
      'topic:t',
      'topic:t',
      '排查告警',
      'machine-b',
      routeConfig.name,
      route.name,
    ]),
  );
  const failure = '发送失败：没有在线的机器提供所有者通道';
  const { version } = (await items()).find((item) => item.kind === 'draft') as PendingItem & { kind: 'draft' };
  assert.deepEqual(await decide({ ...decision, action: 'send', version }), {
    status: 502,
    body: { error: failure },
  });
  assert.deepEqual(
    (await items()).map((item) => 'failure' in item && item.failure),
    [false, failure],
  );
  assert.equal((await decide({ ...decision, action: 'allow' })).status, 400);
  for (const body of [decision, { id: 'proposal.proposal-1', action: 'cancel' }]) {
    assert.deepEqual(await decide(body), { status: 200, body: { ok: true } });
    assert.equal((await decide(body)).status, 409);
  }
  assert.deepEqual(await items(), []);
  assert.equal((await call('POST', '/api/pending', bearer, {})).status, 404);
  assert.equal((await call('GET', '/api/pending/decide', bearer)).status, 404);
});
