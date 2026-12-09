import test from 'node:test';
import { Store } from '../store/core.ts';
import { threadSink } from './thread-sink.ts';
import type { ResourceDescriptor } from '@larksuite/channel';
import { assert, daily, noImages, readyTopic, scheduleFixture, taskView, topicFixture } from '../testing/fixtures.ts';
const forwarded = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '回复转发').map((l) => [l.level, l.message]);
test('a topic has a task from the moment it begins: its goal and first input are its first message, and the title is the goal of a message without content', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '请整理周报' });
    const v = taskView(f);
    assert.equal(v.goal, '请整理周报');
    assert.deepEqual(
      v.inputs.map((i) => [i.ref, i.body]),
      [['feishu:om_1', { text: '请整理周报' }]],
    );
    await f.send({
      messageId: 'om_2',
      rootId: 'om_1',
      content: '',
      resources: [{ type: 'image', fileKey: 'k1' }] as ResourceDescriptor[],
    });
    assert.equal(f.store.data.topics.length, 1);
    assert.deepEqual(taskView(f).inputs[1].body, { text: '', resources: [{ type: 'image', fileKey: 'k1' }] });
    const t = f.store.data.topics[0];
    delete t.taskId;
    delete t.task;
    const id = f.topics.task(t);
    assert.equal(t.taskId, id);
    assert.equal(f.tasks.get(id).goal, t.title);
    assert.equal(f.topics.task(t), id);
    assert.equal(new Store(f.dir).data.topics[0].taskId, id);
  } finally {
    f.close();
  }
});
test('a topic that has no task yet, an adopted one, gets it the first time a message is given to its agent, with the topic title as goal', async () => {
  const f = await readyTopic();
  try {
    const t = f.t;
    delete t.taskId;
    delete t.task;
    t.title = '接管的话题';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
    const v = taskView(f);
    assert.equal(v.goal, '接管的话题');
    assert.deepEqual(
      v.inputs.map((i) => i.ref),
      ['feishu:om_2'],
    );
  } finally {
    f.close();
  }
});
test('a later message in the thread is an input of the task before the agent is prompted, and also when prompting fails; a command that is not given to the agent is not an input', async () => {
  const f = await readyTopic();
  try {
    const seen: string[][] = [];
    f.rt.on.prompt = async (params, run) => {
      seen.push(taskView(f).inputs.map((i) => i.ref!));
      return run(params);
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再做一件事' });
    assert.deepEqual(seen, [['feishu:om_1', 'feishu:om_2']]);
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.body),
      [{ text: 'one' }, { text: '再做一件事' }],
    );
    f.rt.on.prompt = async () => {
      throw Error('herdr 不可用');
    };
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '失败的一条' });
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1', 'feishu:om_2', 'feishu:om_3'],
    );
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '/stop' });
    assert.equal(taskView(f).inputs.length, 3);
  } finally {
    f.close();
  }
});
test('the run of a schedule in mode into is an input of the task of its topic, with the card of the run as its ref', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    f.at('2026-11-06T10:00:00+08:00');
    f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *', task: '回复当前时间' });
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      taskView(f).inputs.map((i) => [i.ref, i.body]),
      [
        ['feishu:om_1', { text: 'one' }],
        ['feishu:om_bot_1', { text: '回复当前时间' }],
      ],
    );
  } finally {
    f.close();
  }
});
test('every new agent reply is an output of the task delivered to the thread sink in order, with the seq on disk before the delivery; the delivery records the card ids', async () => {
  const f = await readyTopic();
  try {
    const seen: number[] = [];
    const reply = f.topics.reply;
    f.topics.reply = async (...args) => {
      seen.push(new Store(f.dir).data.topics[0].replySeq);
      return reply(...args);
    };
    f.rt.replies['a1'] = [
      { seq: 1, text: '一' },
      { seq: 2, text: '二', truncated: true },
    ];
    await f.topics.sync(f.m, f.snapshot(2));
    const v = taskView(f);
    assert.deepEqual(
      v.outputs.map((o) => o.body),
      [{ text: '一' }, { text: '二', truncated: true }],
    );
    assert.deepEqual(seen, [1, 2]);
    assert.deepEqual(
      v.deliveries.map((d) => [d.state, d.target, d.receipt]),
      [
        ['delivered', { sink: 'thread', to: f.t.taskId }, ['om_bot_1']],
        ['delivered', { sink: 'thread', to: f.t.taskId }, ['om_bot_2']],
      ],
    );
    assert.deepEqual(forwarded(f), [
      ['info', `个人助手：已转发 ${f.t.agentName} 的回复`],
      ['info', `个人助手：已转发 ${f.t.agentName} 的回复`],
    ]);
  } finally {
    f.close();
  }
});
test('a card of a reply that fails leaves the delivery failed with the count of cards that went out, and the log says so as before', async () => {
  const f = await readyTopic();
  try {
    const reply = f.topics.reply;
    let calls = 0;
    f.topics.reply = async (...args) => {
      if (++calls === 2) throw Error('飞书未连接');
      return reply(...args);
    };
    f.rt.replies['a1'] = [{ seq: 1, text: Array(300).fill('"'.repeat(100)).join('\n') }];
    await f.topics.sync(f.m, f.snapshot(1));
    const [d] = taskView(f).deliveries;
    assert.deepEqual([d.state, d.error, d.receipt], ['failed', '只发出了前 1 张卡片，飞书未连接', null]);
    assert.deepEqual(forwarded(f), [['error', `个人助手：${f.t.agentName} 的回复只发出了前 1 张卡片，飞书未连接`]]);
  } finally {
    f.close();
  }
});
test('the thread sink rejects for a task that no topic has', async () => {
  const f = topicFixture();
  try {
    const sink = threadSink({
      store: f.store,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members: async () => [],
      ...noImages,
    });
    await assert.rejects(sink.send('missing', { text: 'x' }, 'k'), /没有这个任务的话题/);
  } finally {
    f.close();
  }
});
