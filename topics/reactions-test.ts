import test from 'node:test';
import { Store } from '../store/core.ts';
import type { AgentState, AgentStatus } from '../machines/runtime.ts';
import { assert, bash, coded, cotLog, later, list, notice, readyTopic, topicFixture } from '../testing/fixtures.ts';
const onDisk = (f: { dir: string }) => new Store(f.dir).data.topics[0].reactions;
test('every message a topic accepts gets a OneSecond reaction at once, even while an earlier message is still starting the agent; the first one prompted trades it for its COT; no start notice is sent', async () => {
  const f = topicFixture();
  try {
    let during;
    f.rt.on.start = async (params, run) => {
      await later(20);
      during = f.reacted.map((r) => r[1]);
      return run(params);
    };
    await Promise.all([
      f.send({ messageId: 'om_1', content: 'one' }),
      f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' }),
    ]);
    assert.deepEqual(during, ['om_1', 'om_2']);
    assert.deepEqual(f.reacted, [
      ['a', 'om_1', 'OneSecond'],
      ['a', 'om_2', 'OneSecond'],
    ]);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.deepEqual(
      onDisk(f).map((r) => r.messageId),
      ['om_2'],
    );
    assert.deepEqual(
      cotLog(f).filter((c) => c[0] === 'create'),
      [['create', 'om_1']],
    );
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.equal(f.reacted.length, 2);
  } finally {
    f.close();
  }
});
test('a reaction is recorded on disk without a state seq, which becomes the stateSeq that the prompt returned', async () => {
  const f = topicFixture({ cot: false });
  try {
    let before;
    f.rt.on.prompt = (params, run) => {
      before = onDisk(f);
      const agent = run(params) as Promise<AgentState>;
      return agent.then((x) => ({ ...x, stateSeq: 7 }));
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(before, [{ messageId: 'om_1', reactionId: 'r_om_1', stateSeq: null }]);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_1', reactionId: 'r_om_1', stateSeq: 7 }]);
    assert.deepEqual(f.unreacted, []);
  } finally {
    f.close();
  }
});
test('sync removes the reaction of a turn that has ended: the agent is idle or done and has changed state since the prompt', async () => {
  const f = await readyTopic({ cot: false });
  try {
    const agent = (status: AgentStatus, stateSeq: number) => [{ ...f.rt.agents[0], status, stateSeq }];
    // A message still waiting for its prompt keeps its reaction whatever the agent does.
    f.t.reactions.push({ messageId: 'om_waiting', reactionId: 'r_waiting', stateSeq: null });
    f.store.save();
    for (const snapshot of [
      agent('working', 5),
      agent('blocked', 5),
      agent('unknown', 5),
      agent('idle', 1),
      agent('done', 1),
      [{ ...agent('done', 5)[0], name: 'someone-else', claimed: false }],
      [],
    ])
      await f.topics.sync(f.m, snapshot);
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(
      onDisk(f).map((r) => r.messageId),
      ['om_1', 'om_waiting'],
    );
    assert.equal(f.t.reactions.length, 2);
    await f.topics.sync(f.m, agent('done', 2));
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_waiting', reactionId: 'r_waiting', stateSeq: null }]);
    f.t.reactions = [];
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    f.unreacted.length = 0;
    await f.topics.sync(f.m, agent('idle', 3));
    await f.topics.sync(f.m, agent('idle', 3));
    assert.deepEqual(f.unreacted, [['a', 'om_2', 'r_om_2']]);
    assert.deepEqual(onDisk(f), []);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'replies'),
      [],
    );
  } finally {
    f.close();
  }
});
test('a prompted message keeps its reaction while its agent reports idle but still waits for the answer to a request, and loses it once the agent is idle with no request left', async () => {
  const f = await readyTopic({ cot: false });
  try {
    f.rt.requests['a1'] = [bash];
    await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 5, requestIds: [1] }));
    assert.deepEqual(f.unreacted, []);
    assert.deepEqual(
      onDisk(f).map((r) => r.messageId),
      ['om_1'],
    );
    f.rt.requests['a1'] = [];
    await f.topics.sync(f.m, list(f, { status: 'idle', stateSeq: 6, requestIds: [] }));
    assert.deepEqual(f.unreacted, [['a', 'om_1', 'r_om_1']]);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a message that is not prompted loses its reaction: failed start, blocked agent, prompt error or closed topic', async () => {
  const f = topicFixture();
  try {
    f.rt.on.start = () => {
      throw coded('agent_pane_unavailable', 'no live terminal');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'blocked');
    };
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    f.rt.on.prompt = () => {
      throw coded('agent_prompt_failed', 'pty closed');
    };
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [
        notice('启动失败，请在 Bridge 管理台查看原因'),
        notice(`Agent ${f.store.data.topics[0].agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`),
        notice('消息没有发给 Agent：pty closed'),
      ],
    );
    assert.deepEqual(f.unreacted, [
      ['a', 'om_1', 'r_om_1'],
      ['a', 'om_2', 'r_om_2'],
      ['a', 'om_3', 'r_om_3'],
    ]);
    assert.deepEqual(onDisk(f), []);
    const t = f.store.data.topics[0];
    t.state = 'closed';
    delete t.routed;
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_4', rootId: 'om_1', content: 'four' });
    assert.deepEqual(f.rt.calls, []);
    assert.deepEqual(f.unreacted.at(-1), ['a', 'om_4', 'r_om_4']);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a topic closed because its agent is gone loses every reaction', async () => {
  const f = await readyTopic({ cot: false });
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    f.t.reactions.push({ messageId: 'om_waiting', reactionId: 'r_waiting', stateSeq: null });
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.unreacted.map((r) => r[1]).sort(), ['om_1', 'om_2', 'om_waiting']);
    assert.equal(f.unreacted.length, 3);
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a reaction Feishu refuses is logged and the message is still prompted without a record', async () => {
  const f = topicFixture();
  try {
    f.topics.react = async () => {
      throw Error('飞书未连接');
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['one'],
    );
    assert.deepEqual(onDisk(f), []);
    assert.deepEqual(f.unreacted, []);
    const t = f.store.data.topics[0];
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '消息表情').map((l) => [l.level, l.message]),
      [['error', `${t.agentName}：未能贴上表情，飞书未连接`]],
    );
  } finally {
    f.close();
  }
});
test('a message still settles without rejecting when its turn seq cannot be saved', async () => {
  const f = topicFixture();
  try {
    const save = f.store.save.bind(f.store);
    let failed = 0;
    f.store.save = () => {
      if (!failed && f.store.data.topics[0]?.reactions?.[0]?.stateSeq != null) {
        failed++;
        throw Error('disk full');
      }
      save();
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.equal(failed, 1);
    assert.deepEqual([f.store.data.logs.at(-1)!.level, f.store.data.logs.at(-1)!.kind], ['error', '消息投递']);
    assert.match(f.store.data.logs.at(-1)!.message, /disk full/);
  } finally {
    f.close();
  }
});
test('a removal Feishu refuses is logged once and its record is dropped anyway', async () => {
  const f = await readyTopic({ cot: false });
  try {
    let calls = 0;
    f.topics.unreact = async () => {
      calls++;
      throw Error('飞书未连接');
    };
    const done = list(f, { status: 'done', stateSeq: 2 });
    await f.topics.sync(f.m, done);
    await f.topics.sync(f.m, done);
    assert.equal(calls, 1);
    assert.deepEqual(onDisk(f), []);
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '消息表情').map((l) => [l.level, l.message]),
      [['error', `${f.t.agentName}：未能取消表情，飞书未连接`]],
    );
  } finally {
    f.close();
  }
});
