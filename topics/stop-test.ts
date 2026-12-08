import test from 'node:test';
import { Store } from '../state/core.ts';
import type { AgentStatus } from '../machines/runtime.ts';
import { assert, coded, cotLog, notice, readyTopic } from '../testing/fixtures.ts';
// COT. The events of the run of the ready topic om_1 that its first message started, as cotLog shows them: a step per tool call that
// opens with its title or tool name and an icon and closes as done or failed, and a line of text for the status.
const run = { threadId: 'om_1', runId: 'om_1' };
const stopped = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '话题停止').map((l) => [l.level, l.message]);
test('/stop in a ready topic sends Esc to its working or blocked agent and shows the open COT interrupted; without a COT a notice says so; the command is not prompted and gets no reaction', async () => {
  const f = await readyTopic();
  try {
    f.rt.agents[0].status = 'working';
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: ' /stop ' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['interrupt', { agent: 'a1' }],
    ]);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.reacted, []);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'interrupted' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
    assert.deepEqual(stopped(f), [['info', `${f.t.agentName}：已发送停止`]]);
    assert.deepEqual(f.t.messageIds, ['om_1', 'om_2']);
    f.rt.agents[0].status = 'blocked';
    f.rt.calls.length = 0;
    f.api.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop' });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['interrupt', { agent: 'a1' }],
    ]);
    assert.deepEqual(f.api, []);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('已停止 Agent 当前的工作')],
    );
  } finally {
    f.close();
  }
});
test('/stop without a running turn sends no key and replies a notice; a /stop that cannot reach the agent is logged with a notice', async () => {
  const f = await readyTopic();
  try {
    for (const status of ['idle', 'done', 'unknown'] as AgentStatus[]) {
      f.rt.agents[0].status = status;
      await f.send({ messageId: 'om_' + status, rootId: 'om_1', content: '/stop' });
    }
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['list', {}],
      ['list', {}],
    ]);
    assert.deepEqual(f.api, []);
    assert.equal(f.t.cot!.cotId, 'c1');
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      Array(3).fill(notice('Agent 当前空闲，无需停止')),
    );
    f.rt.agents[0].status = 'working';
    f.replies.length = 0;
    f.rt.on.interrupt = () => {
      throw coded('agent_not_ready', 'agent a1 is not ready');
    };
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: '/stop' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [notice('未能停止 Agent，请稍后重试')],
    );
    assert.deepEqual(stopped(f), [['error', `${f.t.agentName}：未能停止，agent a1 is not ready`]]);
    assert.equal(f.t.cot!.cotId, 'c1');
  } finally {
    f.close();
  }
});
test('in a binding that requires the mention, /stop in a topic thread needs it too: without it no key is sent and nothing is recorded or replied', async () => {
  const f = await readyTopic({ binding: { requireMention: true } });
  try {
    f.rt.agents[0].status = 'working';
    f.reacted.length = 0;
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '/stop' });
    assert.deepEqual([f.rt.calls, f.replies, f.reacted, f.api, f.t.messageIds], [[], [], [], [], ['om_1']]);
    assert.equal(f.t.cot!.cotId, 'c1');
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '/stop', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['interrupt', { agent: 'a1' }],
    ]);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'interrupted' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.deepEqual([f.t.messageIds, f.reacted], [['om_1', 'om_3'], []]);
  } finally {
    f.close();
  }
});
test('a root /stop, such as the stop button of a COT sends in a direct chat, stops the one topic of the chat whose COT is open; with none or several it asks for /stop in the topic; it never opens a topic', async () => {
  const f = await readyTopic();
  try {
    await f.send({ messageId: 'om_2', content: 'two' });
    const [one, two] = f.store.data.topics;
    // A topic of another binding with an open COT does not count.
    f.store.data.topics.push({ ...structuredClone(two), id: 'other', bindingId: 'other', rootId: 'om_other' });
    for (const a of f.rt.agents) a.status = 'working';
    f.rt.calls.length = 0;
    f.api.length = 0;
    f.replies.length = 0;
    await f.send({ messageId: 'om_stop1', content: ' /stop ' });
    const ask = ['a', 'oc_1', 'om_stop1', notice('请在要停止的话题里发送 /stop')];
    assert.deepEqual(f.replies, [ask]);
    assert.deepEqual([f.rt.calls, f.api], [[], []]);
    delete one.cot;
    await f.send({ messageId: 'om_stop2', content: '/stop', mentionedBot: true });
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['interrupt', { agent: 'a2' }],
    ]);
    assert.deepEqual(cotLog(f), [
      ['update', 'c2', ['RUN_FINISHED', { threadId: 'om_2', runId: 'om_2', status: 'interrupted' }]],
      ['complete', 'c2', 'error'],
    ]);
    assert.equal(f.replies.length, 1);
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_stop3', content: '/stop' });
    assert.deepEqual(f.replies.at(-1), ['a', 'oc_1', 'om_stop3', notice('请在要停止的话题里发送 /stop')]);
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(
      f.store.data.topics.map((t) => t.rootId),
      ['om_1', 'om_2', 'om_other'],
    );
    assert.deepEqual(
      f.reacted.map((r) => r[1]).filter((id) => id.startsWith('om_stop')),
      [],
    );
  } finally {
    f.close();
  }
});
