import test from 'node:test';
import { Store } from '../store/core.ts';
import { Topics } from '../topics/topics.ts';
import { threadSinkName } from '../topics/thread-sink.ts';
import { Tasks } from './task-core.ts';
import { AgentTasks } from './agent-tasks.ts';
import { notice as noticeCard } from '../feishu/message-cards.ts';
import type { App, Machine } from '../store/state.ts';
import type { FakeRuntimes } from '../testing/fake-runtime.ts';
import {
  agentHistoryOf,
  assert,
  list,
  noRuns,
  noSessions,
  noAsks,
  readyTopic,
  taskView,
  waitingOf,
} from '../testing/fixtures.ts';
// norn task end: the request of the agent is kept on its topic and applied when its turn ends.
const taskRequests = (f: {
  store: Store;
  topics: Topics;
  tasks: Tasks;
  rt: FakeRuntimes;
  m: Machine;
  deps: { app: (id: string) => App; online: (m: Machine) => boolean };
}) => {
  return new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(f),
    waiting: waitingOf(f),
    runs: noRuns,
    sessions: noSessions,
    asks: noAsks,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: f.deps.app,
    online: f.deps.online,
    send: async () => 'om_root',
  });
};
const endAsk = { agent: 'a1', outcome: 'achieved', reason: '周报已整理并发给了所有者' };
const journalTypes = (f: { tasks: Tasks; store: Store }) =>
  f.tasks.journal(f.store.data.topics[0].taskId!).map((r) => r.type);
// A delivery of the task that stays sending, as a draft waiting on its card does not settle either. It resolves once the delivery is
// waiting on its card, which takes a few turns of the event loop: the sink looks for the images of the reply first.
async function stuckDelivery(f: { tasks: Tasks; topics: Topics; store: Store }) {
  f.topics.reply = () => new Promise<string>(() => {});
  const id = f.store.data.topics[0].taskId!;
  void f.tasks.deliver(f.tasks.addOutput(id, { text: '卡在路上' }).id, { sink: threadSinkName, to: id });
  await new Promise((resolve) => setImmediate(resolve));
}
test("norn task end keeps the request on the topic with the seq of the agent's turn and answers that the task ends with the turn, leaving it open", async () => {
  const f = await readyTopic();
  try {
    const answer = await taskRequests(f).call(f.m, 'end', endAsk);
    assert.deepEqual(answer, { task: f.t.taskId, outcome: 'achieved', reason: endAsk.reason });
    assert.deepEqual(f.t.endRequest, { outcome: 'achieved', reason: endAsk.reason, stateSeq: 1 });
    assert.equal(taskView(f).state, 'open');
    assert.deepEqual(new Store(f.dir).data.topics[0].endRequest, f.t.endRequest);
    await taskRequests(f).call(f.m, 'end', { agent: 'a1', outcome: 'dropped', reason: '所有者说不用了' });
    assert.deepEqual(f.t.endRequest, { outcome: 'dropped', reason: '所有者说不用了', stateSeq: 1 });
  } finally {
    f.close();
  }
});
test("norn task end refuses an unknown operation, a bad outcome or reason, a pane that is no topic's, a task that has ended, and achieved while a delivery is unsettled", async () => {
  const f = await readyTopic();
  try {
    const api = taskRequests(f);
    await assert.rejects(api.call(f.m, 'start', endAsk), /未知的操作：start/);
    await assert.rejects(api.call(f.m, 'end', null), /请求内容无效/);
    await assert.rejects(api.call(f.m, 'end', { ...endAsk, outcome: 'done' }), /结果无效/);
    for (const reason of [undefined, '  ', 7])
      await assert.rejects(api.call(f.m, 'end', { ...endAsk, reason }), /需要说明原因/);
    await assert.rejects(
      api.call(f.m, 'end', { ...endAsk, agent: 'w9:p9' }),
      /不属于任何进行中的飞书话题或自动化任务运行/,
    );
    await stuckDelivery(f);
    await assert.rejects(api.call(f.m, 'end', endAsk), /还有草稿在等所有者确认/);
    assert.equal(f.t.endRequest, undefined);
    assert.equal((await api.call(f.m, 'end', { ...endAsk, outcome: 'dropped' })).outcome, 'dropped');
    f.tasks.end(f.t.taskId!, 'dropped', '已放弃');
    delete f.t.endRequest;
    await assert.rejects(api.call(f.m, 'end', endAsk), /任务已经结束/);
    assert.equal(f.t.endRequest, undefined);
  } finally {
    f.close();
  }
});
test('a recorded end is applied only after the turn that asked for it has ended, and after the replies up to then went out as outputs', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).call(f.m, 'end', endAsk);
    f.rt.replies['a1'] = [{ seq: 1, text: '已经整理好了' }];
    await f.topics.sync(f.m, list(f, { status: 'working', stateSeq: 2, replySeq: 1 }));
    assert.equal(taskView(f).state, 'open');
    assert.ok(f.t.endRequest);
    assert.deepEqual(
      taskView(f).outputs.map((o) => o.body),
      [{ text: '已经整理好了' }],
    );
    f.rt.replies['a1'].push({ seq: 2, text: '最后一句' });
    await f.topics.sync(f.m, list(f, { status: 'done', stateSeq: 3, replySeq: 2 }));
    const v = taskView(f);
    assert.equal(v.state, 'achieved');
    assert.equal(f.t.endRequest, undefined);
    assert.equal(f.t.state, 'ready');
    assert.deepEqual(
      v.outputs.map((o) => o.body),
      [{ text: '已经整理好了' }, { text: '最后一句' }],
    );
    assert.deepEqual(
      v.deliveries.map((d) => d.state),
      ['delivered', 'delivered'],
    );
    const types = journalTypes(f);
    assert.ok(types.lastIndexOf('delivery.delivered') < types.indexOf('task.ended'), types.join());
    assert.deepEqual(f.tasks.journal(v.id).find((r) => r.type === 'task.ended')!.data, {
      outcome: 'achieved',
      reason: endAsk.reason,
    });
  } finally {
    f.close();
  }
});
test('a recorded end waits while the agent reports idle but still waits for the answer to a request, which it goes on from, and is applied once the agent is idle with no request left', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).call(f.m, 'end', endAsk);
    await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 3, requestIds: [1] }));
    assert.equal(taskView(f).state, 'open');
    assert.ok(f.t.endRequest);
    await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 4, requestIds: [] }));
    assert.equal(taskView(f).state, 'achieved');
    assert.equal(f.t.endRequest, undefined);
  } finally {
    f.close();
  }
});
test('a recorded end whose reply could not be fetched waits for the next list instead of losing the reply', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).call(f.m, 'end', endAsk);
    delete f.rt.replies['a1'];
    f.rt.on.replies = () => {
      throw Error('运行时不可用');
    };
    await f.topics.sync(f.m, list(f, { status: 'done', stateSeq: 2, replySeq: 1 }));
    assert.equal(taskView(f).state, 'open');
    assert.ok(f.t.endRequest);
    delete f.rt.on.replies;
    f.rt.replies['a1'] = [{ seq: 1, text: '结果' }];
    await f.topics.sync(f.m, list(f, { status: 'done', stateSeq: 2, replySeq: 1 }));
    assert.deepEqual(
      taskView(f).outputs.map((o) => o.body),
      [{ text: '结果' }],
    );
    assert.equal(taskView(f).state, 'achieved');
  } finally {
    f.close();
  }
});
test('a recorded end is applied when the topic ends because its agent went away', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).call(f.m, 'end', { ...endAsk, outcome: 'dropped', reason: '所有者说不用了' });
    f.rt.agents = [];
    await f.topics.sync(f.m, []);
    assert.equal(f.t.state, 'closed');
    assert.equal(f.t.endRequest, undefined);
    assert.equal(taskView(f).state, 'dropped');
  } finally {
    f.close();
  }
});
test('an end that the core refuses clears the request, is logged and leaves a notice in the thread that says why; the task stays open', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).call(f.m, 'end', endAsk);
    await stuckDelivery(f);
    const sent: object[] = [];
    f.topics.reply = async (_a, _c, _r, content) => {
      sent.push((content as { card: object }).card);
      return 'om_notice';
    };
    await f.topics.sync(f.m, list(f, { status: 'done', stateSeq: 2 }));
    assert.equal(taskView(f).state, 'open');
    assert.equal(f.t.endRequest, undefined);
    assert.deepEqual(sent, [noticeCard('任务没有结束：还有交付没有完成')]);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '话题任务').map((l) => [l.level, l.message]),
      [['error', `${f.t.agentName}：任务没有结束，还有交付没有完成`]],
    );
  } finally {
    f.close();
  }
});
test('the next message of a person reopens the ended task before it is recorded as an input, and clears an end that was waiting; a message of a schedule run does the same', async () => {
  const f = await readyTopic();
  try {
    f.tasks.end(f.t.taskId!, 'achieved', '好了');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再补一点' });
    assert.equal(taskView(f).state, 'open');
    const types = journalTypes(f);
    assert.ok(types.indexOf('task.reopened') < types.lastIndexOf('input.added'), types.join());
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1', 'feishu:om_2'],
    );
    await taskRequests(f).call(f.m, 'end', endAsk);
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '等一下' });
    assert.equal(f.t.endRequest, undefined);
    f.tasks.end(f.t.taskId!, 'dropped', '不要了');
    f.topics.record(f.t, { messageId: 'om_run', content: '定时' });
    assert.equal(taskView(f).state, 'open');
  } finally {
    f.close();
  }
});
test('a topic that cannot reopen its task logs it', async () => {
  const f = await readyTopic();
  try {
    f.tasks.end(f.t.taskId!, 'achieved', '好了');
    f.tasks.reopen = () => {
      throw Error('不能重新打开');
    };
    f.topics.record(f.t, { messageId: 'om_2', content: 'x' });
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '话题任务').map((l) => l.message),
      [`${f.t.agentName}：未能记录消息，不能重新打开`],
    );
  } finally {
    f.close();
  }
});
