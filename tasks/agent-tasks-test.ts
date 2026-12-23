import test from 'node:test';
import { Store } from '../server/storage.ts';
import { Topics } from '../topics/topics.ts';
import { threadSinkName } from '../topics/thread-sink.ts';
import { Tasks } from './task-core.ts';
import {
  agentTasksOf,
  assert,
  bash,
  notice,
  promptsOf,
  readyTopic,
  requestTopic,
  taskView,
  wholeReads,
} from '../testing/fixtures.ts';

// norn task end: the agent reports on the session of its topic, and the task of the topic ends when that turn ends.
const taskRequests = (f: Parameters<typeof agentTasksOf>[0]) => agentTasksOf(f, async () => 'om_root');
const endAsk = { agent: 'a1', outcome: 'achieved', reason: '周报已整理并发给了所有者' };
const journalTypes = (f: { tasks: Tasks; store: Store }) =>
  f.tasks.journal(f.store.links.idFor(f.store.data.topics[0].id)!).map((r) => r.type);
// A delivery of the task that stays sending, as a draft waiting on its card does not settle either. It resolves once the delivery is
// waiting on its card, which takes a few turns of the event loop: the sink looks for the images of the reply first. It resolves to the
// function that lets the topic post again, so that a test can see what the thread is told afterwards.
async function stuckDelivery(f: { tasks: Tasks; topics: Topics; store: Store }) {
  const post = f.topics.post;
  f.topics.post = () => new Promise<string>(() => {});
  const id = f.store.links.idFor(f.store.data.topics[0].id)!;
  void f.tasks.deliver(f.tasks.addOutput(id, { text: '卡在路上' }).id, { sink: threadSinkName, to: id });
  await new Promise((resolve) => setImmediate(resolve));
  return () => {
    f.topics.post = post;
  };
}
test('norn task end answers that the task ends with the turn and leaves it open until then; the latest report of the turn wins, also when the control plane restarts before the turn ends', async () => {
  const f = await readyTopic();
  try {
    const answer = await taskRequests(f).run(f.m, 'end', endAsk);
    await f.settle();
    assert.deepEqual(answer, { task: f.store.links.idFor(f.t.id), outcome: 'achieved', reason: endAsk.reason });
    assert.equal(taskView(f).state, 'open');
    await taskRequests(f).run(f.m, 'end', { agent: 'a1', outcome: 'dropped', reason: '所有者说不用了' });
    await f.settle();
    assert.equal(taskView(f).state, 'open');
    await f.restart();
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    const v = taskView(f);
    assert.equal(v.state, 'dropped');
    assert.deepEqual(f.tasks.journal(v.id).find((r) => r.type === 'task.ended')!.data, {
      outcome: 'dropped',
      reason: '所有者说不用了',
    });
  } finally {
    f.close();
  }
});
test("norn task end refuses an unknown operation, a bad outcome or reason, a pane that is no topic's, a task that has ended, and achieved while a delivery is unsettled", async () => {
  const f = await readyTopic();
  try {
    const api = taskRequests(f);
    await assert.rejects(api.run(f.m, 'start', endAsk), /未知的操作：start/);
    await assert.rejects(api.run(f.m, 'end', null), /请求内容无效/);
    await assert.rejects(api.run(f.m, 'end', { ...endAsk, outcome: 'done' }), /结果无效/);
    for (const reason of [undefined, '  ', 7])
      await assert.rejects(api.run(f.m, 'end', { ...endAsk, reason }), /需要说明原因/);
    f.rt.unowned.add('w9:p9');
    await assert.rejects(api.run(f.m, 'end', { ...endAsk, agent: 'w9:p9' }), /这个 Agent 不属于 Bridge 的任何会话/);
    await stuckDelivery(f);
    await assert.rejects(api.run(f.m, 'end', endAsk), /还有草稿在等所有者确认/);
    assert.equal((await api.run(f.m, 'end', { ...endAsk, outcome: 'dropped' })).outcome, 'dropped');
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'dropped', '已放弃');
    await assert.rejects(api.run(f.m, 'end', endAsk), /任务已经结束/);
  } finally {
    f.close();
  }
});
test('a reported end is applied only after the turn that reported it has ended, and after the replies up to then went out as outputs', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).run(f.m, 'end', endAsk);
    f.says('a1', '已经整理好了');
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    assert.deepEqual(
      taskView(f).outputs.map((o) => o.body),
      [{ text: '已经整理好了' }],
    );
    f.endTurn('a1', '最后一句');
    await f.commit();
    const v = taskView(f);
    assert.equal(v.state, 'achieved');
    assert.equal(f.t.state, 'open');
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
test('a reported end is taken and applied without reading the task whole', async () => {
  const f = await readyTopic();
  try {
    const read = wholeReads(f.tasks);
    await taskRequests(f).run(f.m, 'end', endAsk);
    f.endTurn('a1', '最后一句');
    await f.commit();
    await f.tasks.settled();
    assert.equal(f.tasks.state(f.store.links.idFor(f.t.id)!), 'achieved');
    assert.deepEqual(read, []);
  } finally {
    f.close();
  }
});

test('a reported end waits while the agent still waits for the answer to a request, and is applied once the agent is done with no request left', async () => {
  const f = await requestTopic(bash);
  try {
    await taskRequests(f).run(f.m, 'end', endAsk);
    await f.openRequests();
    await f.commit();
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    f.rt.requests['a1'] = [];
    await f.withdrawRequest(1);
    f.endTurn('a1');
    await f.commit();
    assert.equal(taskView(f).state, 'achieved');
  } finally {
    f.close();
  }
});
test('a reported end whose reply could not be fetched waits for the next list instead of losing the reply', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).run(f.m, 'end', endAsk);
    const log = f.rt.log(f.m.id);
    log.disconnected = true;
    f.endTurn('a1', '结果');
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    log.disconnected = false;
    log.emit('a1', { type: 'journal', status: 'resumed', reason: 'retry' });
    await f.commit();
    assert.deepEqual(
      taskView(f).outputs.map((o) => o.body),
      [{ text: '结果' }],
    );
    assert.equal(taskView(f).state, 'achieved');
  } finally {
    f.close();
  }
});
test('a reported end is applied when the agent of the topic went away in the turn that reported it, and the topic stays open for its next message', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).run(f.m, 'end', { ...endAsk, outcome: 'dropped', reason: '所有者说不用了' });
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    assert.equal(taskView(f).state, 'dropped');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '接着做' });
    await f.settle();
    assert.equal(promptsOf(f).at(-1), '接着做');
    assert.equal(taskView(f).state, 'open');
  } finally {
    f.close();
  }
});
test('an end that the core refuses leaves a notice in the thread that says why, once: the task stays open, and the next turn does not try the report again', async () => {
  const f = await readyTopic();
  try {
    await taskRequests(f).run(f.m, 'end', endAsk);
    const postAgain = await stuckDelivery(f);
    postAgain();
    f.replies.length = 0;
    // A turn that ends without a reply is told by the second list, which shows that no reply is still to come.
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('任务没有结束：还有交付没有完成')],
    );
    // A turn that the agent starts on its own, as when a command that it left running ends, is not that turn: it ends without a word.
    f.replies.length = 0;
    f.rt.stream(f.agent.ref).terminalTurn();
    await f.commit();
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.equal(taskView(f).state, 'open');
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});
test('the next message of a person reopens the ended task before it is recorded as an input; a message of a schedule run does the same', async () => {
  const f = await readyTopic();
  try {
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'achieved', '好了');
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '再补一点' });
    assert.equal(taskView(f).state, 'open');
    const types = journalTypes(f);
    assert.ok(types.indexOf('task.reopened') < types.lastIndexOf('input.added'), types.join());
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1', 'feishu:om_2'],
    );
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'dropped', '不要了');
    f.topics.record(f.t, { messageId: 'om_run', content: '定时' });
    assert.equal(taskView(f).state, 'open');
  } finally {
    f.close();
  }
});
test('a message that cannot be recorded because the task cannot reopen is still given on and does not make recording fail', async () => {
  const f = await readyTopic();
  try {
    f.tasks.end(f.store.links.idFor(f.t.id)!, 'achieved', '好了');
    f.tasks.reopen = () => {
      throw Error('不能重新打开');
    };
    assert.doesNotThrow(() => f.topics.record(f.t, { messageId: 'om_2', content: 'x' }));
    assert.deepEqual(
      taskView(f).inputs.map((i) => i.ref),
      ['feishu:om_1'],
    );
  } finally {
    f.close();
  }
});
