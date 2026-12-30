import test from 'node:test';
import { Store } from '../server/storage.ts';
import { threadSink } from './thread-sink.ts';
import { identify } from '../capabilities/commands.ts';
import type { ResourceDescriptor } from '@larksuite/channel';
import {
  assert,
  daily,
  noImages,
  notice,
  readyTopic,
  refOf,
  replyOf,
  scheduleFixture,
  taskView,
  topicFixture,
  wholeReads,
} from '../testing/fixtures.ts';
test('a topic has a task from the moment it begins: its goal and first input are its first message, and the title is the goal of a message without content', async () => {
  const f = topicFixture();
  try {
    await f.send({ messageId: 'om_1', content: '请整理周报' });
    await f.settle();
    const v = taskView(f);
    assert.equal(v.goal, '请整理周报');
    assert.deepEqual(
      v.inputs.map((i) => [i.ref, i.body]),
      [
        [
          'feishu:om_1',
          { source: { topicId: f.store.data.topics[0].id, role: 'owner', sentBy: 'owner' }, text: '请整理周报' },
        ],
      ],
    );
    await f.send({
      messageId: 'om_2',
      rootId: 'om_1',
      content: '',
      resources: [{ type: 'image', fileKey: 'k1' }] as ResourceDescriptor[],
    });
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    assert.deepEqual(taskView(f).inputs[1].body, {
      source: { topicId: f.store.data.topics[0].id, role: 'owner', sentBy: 'owner' },
      text: '',
      resources: [{ type: 'image', fileKey: 'k1' }],
    });
    const t = f.store.data.topics[0];
    f.store.links.forgetTopic(t.id);
    delete t.task;
    const id = f.topics.task(t);
    assert.equal(f.store.links.idFor(t.id), id);
    assert.equal(f.tasks.get(id).goal, t.title);
    assert.equal(f.topics.task(t), id);
    assert.equal(new Store(f.dir).links.idFor(f.store.data.topics[0].id), id);
  } finally {
    f.close();
  }
});
test('a topic that has no task yet, an adopted one, gets it the first time a message is given to its agent, with the topic title as goal', async () => {
  const f = await readyTopic();
  try {
    const t = f.t;
    f.store.links.forgetTopic(t.id);
    delete t.task;
    t.title = '接管的话题';
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '继续' });
    await f.settle();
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
    await f.settle();
    assert.deepEqual(seen, [['feishu:om_1', 'feishu:om_2']]);
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.body),
      [
        { source: { topicId: f.t.id, role: 'owner', sentBy: 'owner' }, text: 'one' },
        { source: { topicId: f.t.id, role: 'owner', sentBy: 'owner' }, text: '再做一件事' },
      ],
    );
    f.rt.on.prompt = async () => {
      throw Error('herdr 不可用');
    };
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '失败的一条' });
    await f.settle();
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1', 'feishu:om_2', 'feishu:om_3'],
    );
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '/stop' });
    await f.settle();
    assert.equal(taskView(f).inputs.length, 3);
  } finally {
    f.close();
  }
});
test('the run of a schedule in mode into is an input of the task of its topic, with the card of the run as its ref', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.at('2026-11-06T10:00:00+08:00');
    f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *', task: '回复当前时间' });
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      taskView(f).inputs.map((i) => [i.ref, i.body]),
      [
        ['feishu:om_1', { source: { topicId: t.id, role: 'owner', sentBy: 'owner' }, text: 'one' }],
        ['feishu:om_bot_1', { source: { topicId: t.id, role: 'schedule' }, text: '回复当前时间' }],
      ],
    );
  } finally {
    f.close();
  }
});
test('every new agent reply is an output of the task delivered to the thread sink in order; the delivery records the card ids', async () => {
  const f = await readyTopic();
  try {
    f.says('a1', '一');
    f.says('a1', '二');
    await f.commit();
    const v = taskView(f);
    assert.deepEqual(
      v.outputs.map((o) => o.body),
      [{ text: '一' }, { text: '二' }],
    );
    assert.deepEqual(
      v.deliveries.map((d) => [d.state, d.target, d.receipt]),
      [
        ['delivered', { sink: 'thread', to: f.store.links.idFor(f.t.id) }, ['om_bot_1']],
        ['delivered', { sink: 'thread', to: f.store.links.idFor(f.t.id) }, ['om_bot_2']],
      ],
    );
  } finally {
    f.close();
  }
});
test('a card of a reply that fails leaves the delivery failed with the count of cards that went out', async () => {
  const f = await readyTopic();
  try {
    const { deps } = f.topics;
    const reply = deps.reply;
    let calls = 0;
    deps.reply = async (...args) => {
      if (++calls === 2) throw Error('飞书未连接');
      return reply(...args);
    };
    f.says('a1', Array(300).fill('"'.repeat(100)).join('\n'));
    await f.commit();
    const [d] = taskView(f).deliveries;
    assert.deepEqual([d.state, d.error, d.receipt], ['failed', '只发出了前 1 张卡片，飞书未连接', null]);
  } finally {
    f.close();
  }
});
test('a report of the agent that the task is done or dropped ends the task at the end of that turn, after its last reply reached the log and the thread; a message of a person then opens the task again', async () => {
  const f = await readyTopic();
  try {
    await f.sessions.end(f.t.session!, { achieved: true, summary: '登录页修好了' });
    await f.settle();
    assert.equal(taskView(f).state, 'open', 'the turn under way is not over yet');
    f.says('a1', '最后一句');
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    f.endTurn('a1');
    await f.commit();
    const v = taskView(f);
    assert.equal(v.state, 'achieved');
    assert.deepEqual(
      v.outputs.map((o) => o.body),
      [{ text: '最后一句' }],
    );
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('最后一句')],
    );
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有问题' });
    await f.settle();
    assert.equal(taskView(f).state, 'open');
    // The latest report of a turn counts.
    await f.sessions.end(f.t.session!, { achieved: true, summary: '先这么说' });
    await f.sessions.end(f.t.session!, { achieved: false, summary: '不做了' });
    f.says('a1', '知道了');
    f.endTurn('a1');
    await f.commit();
    assert.equal(taskView(f).state, 'dropped');
  } finally {
    f.close();
  }
});
test('a message of a person after the agent reported the end of the task in the turn under way withdraws the end: the task stays open when the turn ends', async () => {
  const f = await readyTopic();
  try {
    await f.sessions.end(f.t.session!, { achieved: true, summary: '登录页修好了' });
    await f.settle();
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '等等，还有个按钮' });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), ['等等，还有个按钮']);
    f.says('a1', '好的，我再看看按钮');
    await f.commit();
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.equal((await f.sessions.get(f.t.session!)).status, 'idle', 'the turn is over');
    const v = taskView(f);
    assert.equal(v.state, 'open');
    assert.deepEqual(
      v.outputs.map((o) => o.body),
      [{ text: '好的，我再看看按钮' }],
    );
  } finally {
    f.close();
  }
});
test('the thread sink rejects for a task that no topic has', async () => {
  const f = topicFixture();
  try {
    const sink = threadSink({
      store: f.store.topics,
      app: f.deps.app,
      post: (t, c) => f.topics.post(t, c),
      members: async () => [],
      ...noImages,
    });
    await assert.rejects(sink.send('missing', { text: 'x' }, 'k', 'd'), /没有这个任务的话题/);
  } finally {
    f.close();
  }
});

test('where the agent of a topic works, as the commands of agents read it: the topic, the chat of its record or else of its binding, and when a message came, by the time at which its task recorded it', async () => {
  const clock = { now: Date.parse('2026-11-06T09:00:00+08:00') };
  const f = topicFixture({ now: () => clock.now });
  try {
    await f.send({ messageId: 'om_1', content: '请整理周报' });
    await f.settle();
    clock.now += 60000;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再加一段' });
    await f.settle();
    const t = f.store.data.topics[0];
    const b = f.store.data.bindings.find((x) => x.id === t.bindingId)!;
    const caller = identify(f.sessions, f.m, { process: refOf(f, t) });
    const place = () => {
      const { messageTime, ...rest } = f.topics.placeOf(caller)!;
      return { ...rest, times: ['om_1', 'om_2', 'om_other'].map(messageTime) };
    };
    const opened = Date.parse('2026-11-06T09:00:00+08:00');
    const read = wholeReads(f.tasks);
    assert.deepEqual(place(), {
      topic: t.id,
      title: '请整理周报',
      project: 'p',
      chatId: 'oc_1',
      chatName: b.name,
      opener: { id: 'ou_user', owner: true },
      times: [opened, opened + 60000, undefined],
    });
    assert.deepEqual(read, []);
    // A record without a chat of its own has the chat of its binding; one with a chat of its own keeps it.
    b.chatId = 'oc_moved';
    assert.equal(place().chatId, 'oc_1');
    t.chatId = '';
    assert.equal(place().chatId, 'oc_moved');
  } finally {
    f.close();
  }
});

test('a queued message command sees the adopted task and cannot change the topic through its routing facts', async (t) => {
  const f = await readyTopic();
  t.after(() => f.close());
  const adopted = f.tasks.create('continued').id;
  const change = f.topics.queue(f.t, () => f.store.links.link(f.t.id, adopted));
  const title = f.t.title;
  const command = f.topics.withTask(f.t.id, async (id, facts) => {
    assert.equal(facts.title, title);
    Reflect.set(facts, 'title', 'changed');
    return id;
  });
  await change;
  assert.equal(await command, adopted);
  assert.equal(f.t.title, title);
});

test('a silent turn with two messages from people gets one notice even across a restart without COT support', async () => {
  const f = await readyTopic({ cot: false });
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '还有一件事' });
    await f.settle();
    await f.restart();
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('这一轮没有最终回复。你可以在话题里追问处理结果。')],
    );
    assert.deepEqual(taskView(f).outputs, []);
  } finally {
    f.close();
  }
});

test('a silent turn after a stop, a task report or a scheduled prompt needs no reminder in the thread', async () => {
  const f = await readyTopic();
  try {
    const finish = async () => {
      f.endTurn('a1');
      await f.commit();
      await f.commit();
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    await f.settle();
    await finish();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '不用继续了' });
    await f.settle();
    await f.sessions.end(f.t.session!, { achieved: false, summary: '已取消' });
    await finish();
    await f.topics.promptRun(f.t, { messageId: 'om_card', content: '写周报' });
    await f.settle();
    await finish();
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
