import test from 'node:test';
import { Store } from '../server/storage.ts';
import { updateCot, runStarted } from '../feishu/cot.ts';
import type { ToolCall } from '../runtimes/herdr/terminal.ts';
import {
  type ApiRequest,
  assert,
  bash,
  coded,
  cotLog,
  cotPath,
  readyTopic,
  replyOf,
  requestTopic,
  topicFixture,
} from '../testing/fixtures.ts';
const onDisk = (f: { dir: string }) => new Store(f.dir).data.topics[0].reactions;
// COT. The events of the run of the ready topic om_1 that its first message started, as cotLog shows them: a step per tool call that
// opens with its title or tool name and an icon and closes as done or failed, and a line of text for the status.
const run = { threadId: 'om_1', runId: 'om_1' };
const opened = (id: string, name: string, title?: string, icon?: string) => [
  ['TOOL_CALL_START', { toolCallId: id, toolCallName: name, title, icon }],
  ['TOOL_CALL_END', { toolCallId: id }],
];
const closed = (id: string, failed = false) => [
  'TOOL_CALL_RESULT',
  {
    messageId: 'result-' + id,
    toolCallId: id,
    role: 'tool',
    content: failed ? '失败' : '完成',
    isError: failed,
  },
];
const said = (id: string, text: string) => [
  ['TEXT_MESSAGE_START', { messageId: id, role: 'assistant' }],
  ['TEXT_MESSAGE_CONTENT', { messageId: id, delta: text }],
  ['TEXT_MESSAGE_END', { messageId: id }],
];
// The events that the updates of the COT carried, in order, whichever updates they came in.
const eventsOf = (f: { api: ApiRequest[] }) =>
  cotLog(f).flatMap((entry) => (entry[0] === 'update' ? entry.slice(2) : []));
// The tool calls that the runtime of the fixture lists for the agent a1, which a test adds to; a call that did not fail needs no failed field.
type FakeToolCall = Omit<ToolCall, 'failed'> & { failed?: boolean };
const toolCallsOf = (f: { rt: { toolCalls: Record<string, FakeToolCall[]> } }) => (f.rt.toolCalls['a1'] ??= []);

test('a prompted message gets a COT in the topic thread, created after the prompt, which takes the place of its reaction and is kept in the topic record; the COT shows its run started', async () => {
  const f = topicFixture();
  try {
    let prompted;
    const request = f.topics.deps.request;
    f.topics.deps.request = async (a, o) => {
      prompted ??= f.rt.calls.some((c) => c[0] === 'prompt');
      return request(a, o);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    assert.equal(prompted, true);
    assert.deepEqual(f.api[0], {
      method: 'POST',
      url: cotPath,
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: 'oc_1', origin_message_id: 'om_1', reply_in_thread: true },
    });
    const update = f.api[1];
    assert.deepEqual(
      [update.method, update.url, update.data.message_id, update.data.cot_id],
      ['PUT', cotPath, 'om_cot_1', 'c1'],
    );
    // Every event carries its AG-UI event as JSON and a timestamp in ms.
    assert.ok(
      update.data.events.every(
        (e: Record<string, any>) =>
          Object.keys(e).join() === 'event_type,content,timestamp' &&
          typeof e.content === 'string' &&
          Math.abs(e.timestamp - Date.now()) < 60000,
      ),
    );
    assert.deepEqual(cotLog(f), [
      ['create', 'om_1'],
      ['update', 'c1', ['RUN_STARTED', run]],
    ]);
    assert.deepEqual(new Store(f.dir).data.topics[0].cot, {
      cotId: 'c1',
      messageId: 'om_cot_1',
      origin: 'om_1',
      waiting: false,
    });
    // The reaction marked the message at once; the COT takes its place.
    assert.deepEqual(
      f.reacted.map((r) => r[1]),
      ['om_1'],
    );
    assert.deepEqual(
      f.unreacted.map((r) => r[1]),
      ['om_1'],
    );
    assert.deepEqual(onDisk(f), []);
  } finally {
    f.close();
  }
});
test('a message prompted while the COT of an earlier one is open keeps its reaction until its turn ends; a message that is not prompted gets no COT', async () => {
  const f = await readyTopic();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(f.api, []);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_2', reactionId: 'r_om_2' }]);
    assert.equal(f.t.cot!.origin, 'om_1');
    f.endTurn('a1');
    await f.commit();
    await f.commit();
    assert.equal(f.t.cot, undefined);
    f.api.length = 0;
    // An agent that waits in its terminal takes no message, so the message starts no turn.
    f.rt.stream(f.agentOf('a1').ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    await f.settle();
    assert.deepEqual(f.api, []);
    assert.equal(f.t.cot, undefined);
  } finally {
    f.close();
  }
});
test('a COT that Feishu refuses leaves the message its reaction until its turn ends, while delivery and replies go on; the next prompted message tries again', async () => {
  const f = topicFixture({ cot: false });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    assert.deepEqual(cotLog(f), [['create', 'om_1']]);
    assert.equal(t.cot, undefined);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_1', reactionId: 'r_om_1' }]);
    assert.equal(f.prompts('a1').length, 1);
    f.endTurn('a1', 'done');
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('done')],
    );
    assert.deepEqual(
      f.unreacted.map((r) => r[1]),
      ['om_1'],
    );
    assert.equal(f.api.length, 1);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(cotLog(f), [
      ['create', 'om_1'],
      ['create', 'om_2'],
    ]);
  } finally {
    f.close();
  }
});
test('the tool calls of the agent become steps of the COT in order across polls: a start opens a step with its title or else its tool name and an icon, an end closes it as done or failed', async () => {
  const f = await readyTopic();
  try {
    const calls = toolCallsOf(f);
    calls.push(
      { seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'npm test' },
      { seq: 4, callId: 't2', phase: 'start', toolName: 'Read', title: 'src/a.rs' },
      { seq: 6, callId: 't1', phase: 'end', toolName: 'Bash' },
    );
    const working = async (toolCallSeq: number) => {
      const agent = f.agentOf('a1');
      f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
      await f.commit();
    };
    await working(6);
    assert.deepEqual(eventsOf(f), [
      ...opened('t1', 'Bash', 'npm test', 'bash'),
      ...opened('t2', 'Read', 'src/a.rs', 'read'),
      closed('t1'),
    ]);
    // A commit that finds nothing new shows nothing new.
    f.api.length = 0;
    await working(6);
    assert.deepEqual(f.api, []);
    calls.push(
      { seq: 9, callId: 't2', phase: 'end', toolName: 'Read', failed: true },
      { seq: 10, callId: 't3', phase: 'start', toolName: 'Grep' },
      { seq: 11, callId: 't4', phase: 'start', toolName: 'apply_patch', title: 'a.rs' },
      { seq: 12, callId: 't5', phase: 'start', toolName: 'shell', title: 'ls' },
      { seq: 13, callId: 't6', phase: 'start', toolName: 'Task', title: '审查改动' },
      { seq: 14, callId: 't7', phase: 'start', toolName: 'Edit', title: '很'.repeat(300) },
    );
    await working(14);
    assert.deepEqual(eventsOf(f), [
      closed('t2', true),
      ...opened('t3', 'Grep', 'Grep', 'search'),
      ...opened('t4', 'apply_patch', 'a.rs', 'write'),
      ...opened('t5', 'shell', 'ls', 'bash'),
      ...opened('t6', 'Task', '审查改动', 'default'),
      ...opened('t7', 'Edit', '很'.repeat(199) + '…', 'write'),
    ]);
  } finally {
    f.close();
  }
});
test('a command of Codex, which comes without a title, is labelled in Chinese; a title still labels its step', async () => {
  const f = await readyTopic();
  try {
    toolCallsOf(f).push(
      { seq: 3, callId: 't1', phase: 'start', toolName: 'CommandExecution' },
      { seq: 4, callId: 't2', phase: 'start', toolName: 'CommandExecution', title: 'ls' },
    );
    f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
    await f.commit();
    assert.deepEqual(eventsOf(f), [
      ...opened('t1', 'CommandExecution', '执行命令', 'bash'),
      ...opened('t2', 'CommandExecution', 'ls', 'bash'),
    ]);
  } finally {
    f.close();
  }
});
test('an update of more than 50 events goes out in updates of at most 50, in order, with growing timestamps', async () => {
  const sent: ApiRequest[] = [];
  const cot = { cotId: 'c1', messageId: 'om_cot_1' };
  const events = Array.from({ length: 60 }, (_, i) => runStarted({ threadId: 'om_1', runId: 'om_' + i }));
  await updateCot(
    async (o) => {
      sent.push(o as ApiRequest);
      return {};
    },
    cot,
    events,
  );
  assert.deepEqual(
    sent.map((o) => o.data.events.length),
    [50, 10],
  );
  const sentEvents = sent.flatMap((o) => o.data.events);
  assert.deepEqual(
    sentEvents.map((e) => JSON.parse(e.content).runId),
    events.map((e) => JSON.parse(e.content).runId),
  );
  const stamps = sentEvents.map((e) => e.timestamp);
  assert.ok(stamps.every((s, i) => !i || s > stamps[i - 1]));
});
test('an update Feishu refuses is not repeated, and the steps that follow still reach the COT', async () => {
  const f = await readyTopic();
  try {
    const request = f.topics.deps.request;
    f.topics.deps.request = async (a, o) => {
      f.api.push(o as ApiRequest);
      throw Error('飞书未连接');
    };
    const calls = toolCallsOf(f);
    calls.push({ seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls' });
    const agent = f.agentOf('a1');
    f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
    await f.commit();
    await f.commit();
    assert.deepEqual(cotLog(f), [['update', 'c1', ...opened('t1', 'Bash', 'ls', 'bash')]]);
    f.topics.deps.request = request;
    f.api.length = 0;
    calls.push({ seq: 4, callId: 't2', phase: 'start', toolName: 'Read', title: 'a.rs' });
    f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
    await f.commit();
    assert.deepEqual(eventsOf(f), opened('t2', 'Read', 'a.rs', 'read'));
  } finally {
    f.close();
  }
});
test('while the agent waits for a confirmation, on a request card or blocked without one, the COT status says so after the steps that led there; once it runs again the COT says that before the steps that follow, each change once', async () => {
  const f = await requestTopic(bash);
  try {
    const calls = toolCallsOf(f);
    calls.push({ seq: 2, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls -la' });
    f.rt.stream('a1').tools(...calls.splice(0));
    await f.openRequests(1);
    assert.deepEqual(eventsOf(f), [...opened('t1', 'Bash', 'ls -la', 'bash'), ...said('status-1', '等待确认')]);
    assert.equal(new Store(f.dir).data.topics[0].cot!.waiting, true);
    assert.equal(f.cards().length, 1);
    // A commit that finds the agent waiting again shows nothing more.
    const before = f.api.length;
    await f.commit();
    assert.equal(f.api.length, before);
    calls.push({ seq: 5, callId: 't1', phase: 'end', toolName: 'Bash' });
    f.api.length = 0;
    f.rt.requests['a1'] = [];
    f.rt.stream('a1').tools(...calls.splice(0));
    await f.withdrawRequest(1);
    assert.deepEqual(eventsOf(f), [...said('status-2', '继续运行'), closed('t1')]);
    assert.equal(f.t.cot!.waiting, false);
    // Blocked without a request, such as on a question that Feishu cannot answer.
    f.api.length = 0;
    f.rt.stream(f.agentOf('a1').ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    assert.deepEqual(eventsOf(f), said('status-3', '等待确认'));
  } finally {
    f.close();
  }
});
test('an agent that reports idle while a request still waits for its answer has not ended its turn: the COT stays open and says that it waits, and completes once the agent is idle with no request left', async () => {
  const f = await requestTopic(bash);
  try {
    await f.openRequests(1);
    await f.commit();
    assert.deepEqual(eventsOf(f), said('status-1', '等待确认'));
    assert.equal(new Store(f.dir).data.topics[0].cot?.cotId, 'c1');
    f.rt.requests['a1'] = [];
    await f.withdrawRequest(1);
    f.endTurn('a1');
    await f.commit();
    assert.deepEqual(cotLog(f).slice(-2), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'done' }]],
      ['complete', 'c1', 'done'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
  } finally {
    f.close();
  }
});
test('once its turn ends the COT shows its last steps, finishes as done and is completed, after the replies went out as cards; the next prompted message gets a new COT', async () => {
  const f = await readyTopic();
  try {
    const order: unknown[] = [];
    const reply = f.topics.deps.reply;
    const request = f.topics.deps.request;
    f.topics.deps.reply = async (...args) => {
      order.push('reply');
      return reply(...args);
    };
    f.topics.deps.request = async (a, o) => {
      order.push(o.method);
      return request(a, o);
    };
    // A turn has not ended while the agent works.
    f.rt.stream(f.agentOf('a1').ref).terminalTurn();
    await f.commit();
    assert.deepEqual(f.api, []);
    toolCallsOf(f).push({ seq: 4, callId: 't1', phase: 'end', toolName: 'Edit' });
    f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
    f.endTurn('a1', '改好了');
    await f.commit();
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('改好了')],
    );
    assert.deepEqual(eventsOf(f), [closed('t1'), ['RUN_FINISHED', { ...run, status: 'done' }]]);
    assert.deepEqual(cotLog(f).at(-1), ['complete', 'c1', 'done']);
    assert.deepEqual(f.api.at(-1), {
      method: 'POST',
      url: cotPath + '/complete/c1',
      params: { message_id: 'om_cot_1', reason: 'done' },
    });
    // The COT finishes after the reply went out.
    assert.ok(order.indexOf('reply') < order.lastIndexOf('PUT'));
    assert.equal(order.at(-1), 'POST');
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
    const finished = f.api.length;
    await f.commit();
    assert.equal(f.api.length, finished);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    await f.settle();
    assert.deepEqual(cotLog(f).slice(-2), [
      ['create', 'om_2'],
      ['update', 'c2', ['RUN_STARTED', { threadId: 'om_1', runId: 'om_2' }]],
    ]);
  } finally {
    f.close();
  }
});
test('a topic that ends while its COT is open shows the COT failed and completes it, also when the update fails', async () => {
  const f = await readyTopic();
  try {
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_ERROR', { message: 'Agent 会话已结束' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
  } finally {
    f.close();
  }
  const g = await readyTopic();
  try {
    const request = g.topics.deps.request;
    g.topics.deps.request = async (a, o) => {
      if (o.method !== 'PUT') return request(a, o);
      g.api.push(o as ApiRequest);
      throw Error('飞书未连接');
    };
    await g.sessions.close(g.t.session!);
    await g.settle();
    assert.deepEqual(cotLog(g), [
      ['update', 'c1', ['RUN_ERROR', { message: 'Agent 会话已结束' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(new Store(g.dir).data.topics[0].cot, undefined);
  } finally {
    g.close();
  }
});
test('an open COT is kept on disk with its topic and completed after a restart when its turn ended meanwhile', async () => {
  const f = await readyTopic();
  try {
    const { store } = await f.restart(() => {
      toolCallsOf(f).push(
        { seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls' },
        { seq: 4, callId: 't1', phase: 'end', toolName: 'Bash' },
      );
      f.rt.stream('a1').tools(...toolCallsOf(f).splice(0));
      f.endTurn('a1');
    });
    assert.deepEqual(store.data.topics[0].cot, {
      cotId: 'c1',
      messageId: 'om_cot_1',
      origin: 'om_1',
      waiting: false,
    });
    await f.commit();
    await f.commit();
    assert.deepEqual(eventsOf(f), [
      ...opened('t1', 'Bash', 'ls', 'bash'),
      closed('t1'),
      ['RUN_FINISHED', { ...run, status: 'done' }],
    ]);
    assert.deepEqual(cotLog(f).at(-1), ['complete', 'c1', 'done']);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
  } finally {
    f.close();
  }
});
