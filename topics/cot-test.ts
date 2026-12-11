import test from 'node:test';
import { Store } from '../store/core.ts';
import type { AgentState, ListedAgent, ToolCall } from '../machines/runtime.ts';
import {
  type ApiRequest,
  assert,
  bash,
  coded,
  cotLog,
  cotPath,
  list,
  readyTopic,
  replyOf,
  requestTopic,
  topicFixture,
} from '../testing/fixtures.ts';
const cotLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '执行过程').map((l) => [l.level, l.message]);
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
  { messageId: 'result-' + id, toolCallId: id, role: 'tool', content: failed ? '失败' : '完成', isError: failed },
];
const said = (id: string, text: string) => [
  ['TEXT_MESSAGE_START', { messageId: id, role: 'assistant' }],
  ['TEXT_MESSAGE_CONTENT', { messageId: id, delta: text }],
  ['TEXT_MESSAGE_END', { messageId: id }],
];
test('a prompted message gets a COT in the topic thread, created after the prompt, which takes the place of its reaction and is kept in the topic record; the COT shows its run started', async () => {
  const f = topicFixture();
  try {
    let prompted;
    const request = f.topics.request;
    f.topics.request = async (a, o) => {
      prompted ??= f.rt.calls.some((c) => c[0] === 'prompt');
      return request(a, o);
    };
    await f.send({ messageId: 'om_1', content: 'one' });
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
      stateSeq: 1,
      toolSeq: 0,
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
    assert.deepEqual(cotLogs(f), []);
  } finally {
    f.close();
  }
});
test('the COT starts after the tool calls that the agent made before the prompt', async () => {
  const f = topicFixture();
  try {
    f.rt.on.prompt = (params, run) => {
      const agent = run(params) as Promise<AgentState>;
      return agent.then((x) => ({ ...x, toolCallSeq: 12 }));
    };
    await f.send({ messageId: 'om_1', content: 'one' });
    assert.equal(f.store.data.topics[0].cot!.toolSeq, 12);
  } finally {
    f.close();
  }
});
test('a message prompted while the COT of an earlier one is open keeps its reaction until its turn ends; a message that is not prompted gets no COT', async () => {
  const f = await readyTopic();
  try {
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(f.api, []);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_2', reactionId: 'r_om_2', stateSeq: 1 }]);
    assert.equal(f.t.cot!.origin, 'om_1');
    delete f.t.cot;
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'agent a1 is blocked');
    };
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: 'three' });
    assert.deepEqual(f.api, []);
    assert.equal(f.t.cot, undefined);
  } finally {
    f.close();
  }
});
test('a COT that Feishu refuses is logged and leaves the message its reaction until its turn ends, while delivery and replies go on; the next prompted message tries again', async () => {
  const f = topicFixture({ cot: false });
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    assert.deepEqual(cotLog(f), [['create', 'om_1']]);
    assert.equal(t.cot, undefined);
    assert.deepEqual(onDisk(f), [{ messageId: 'om_1', reactionId: 'r_om_1', stateSeq: 1 }]);
    assert.deepEqual(cotLogs(f), [['error', `${t.agentName}：未能创建 COT，飞书接口错误 99991672：Access denied`]]);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 1);
    f.rt.replies['a1'] = [{ seq: 1, text: 'done' }];
    await f.topics.sync(f.m, list(f, { status: 'done', stateSeq: 2, replySeq: 1 }));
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
    assert.deepEqual(cotLog(f), [
      ['create', 'om_1'],
      ['create', 'om_2'],
    ]);
  } finally {
    f.close();
  }
});
test('the tool calls of the agent become steps of the COT in seq order across lists: a start opens a step with its title or else its tool name and an icon, an end closes it as done or failed; the seq is on disk', async () => {
  const f = await readyTopic();
  try {
    const calls: ToolCall[] = [
      { seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'npm test', failed: false },
      { seq: 4, callId: 't2', phase: 'start', toolName: 'Read', title: 'src/a.rs', failed: false },
      { seq: 6, callId: 't1', phase: 'end', toolName: 'Bash', failed: false },
    ];
    f.rt.toolCalls['a1'] = calls;
    const working = (seq: number) => list(f, { status: 'working', stateSeq: 2, toolCallSeq: seq });
    await f.topics.sync(f.m, working(6));
    assert.deepEqual(f.rt.calls, [['toolCalls', { agent: 'a1', after: 0 }]]);
    assert.deepEqual(cotLog(f), [
      [
        'update',
        'c1',
        ...opened('t1', 'Bash', 'npm test', 'bash'),
        ...opened('t2', 'Read', 'src/a.rs', 'read'),
        closed('t1'),
      ],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot!.toolSeq, 6);
    // The same list again shows nothing new.
    await f.topics.sync(f.m, working(6));
    assert.equal(f.rt.calls.length, 1);
    assert.equal(f.api.length, 1);
    calls.push(
      { seq: 9, callId: 't2', phase: 'end', toolName: 'Read', failed: true },
      { seq: 10, callId: 't3', phase: 'start', toolName: 'Grep', failed: false },
      { seq: 11, callId: 't4', phase: 'start', toolName: 'apply_patch', title: 'a.rs', failed: false },
      { seq: 12, callId: 't5', phase: 'start', toolName: 'shell', title: 'ls', failed: false },
      { seq: 13, callId: 't6', phase: 'start', toolName: 'Task', title: '审查改动', failed: false },
      { seq: 14, callId: 't7', phase: 'start', toolName: 'Edit', title: '很'.repeat(300), failed: false },
    );
    f.rt.calls.length = 0;
    f.api.length = 0;
    await f.topics.sync(f.m, working(14));
    assert.deepEqual(f.rt.calls, [['toolCalls', { agent: 'a1', after: 6 }]]);
    assert.deepEqual(cotLog(f), [
      [
        'update',
        'c1',
        closed('t2', true),
        ...opened('t3', 'Grep', 'Grep', 'search'),
        ...opened('t4', 'apply_patch', 'a.rs', 'write'),
        ...opened('t5', 'shell', 'ls', 'bash'),
        ...opened('t6', 'Task', '审查改动', 'default'),
        ...opened('t7', 'Edit', '很'.repeat(199) + '…', 'write'),
      ],
    ]);
    assert.equal(f.t.cot!.toolSeq, 14);
    assert.deepEqual(cotLogs(f), []);
  } finally {
    f.close();
  }
});
test('a tool call seq below the stored one, after the runtime restarted or handed off and counts from 1 again, fetches all tool calls and shows those up to the list; more than 50 events go out in updates of at most 50, in order', async () => {
  const f = await readyTopic();
  try {
    f.t.cot!.toolSeq = 40;
    f.rt.toolCalls['a1'] = Array.from({ length: 31 }, (_, i) => ({
      seq: i + 1,
      callId: 't' + (i + 1),
      phase: 'start',
      toolName: 'Bash',
      title: 'step ' + (i + 1),
    }));
    await f.topics.sync(f.m, list(f, { status: 'working', stateSeq: 2, toolCallSeq: 30 }));
    assert.deepEqual(f.rt.calls, [['toolCalls', { agent: 'a1' }]]);
    const batches = f.api.map((o) => o.data.events);
    assert.deepEqual(
      batches.map((b) => b.length),
      [50, 10],
    );
    assert.deepEqual(
      cotLog(f).flatMap((u) => u.slice(2)),
      Array.from({ length: 30 }, (_, i) => opened('t' + (i + 1), 'Bash', 'step ' + (i + 1), 'bash')).flat(),
    );
    const stamps = batches.flat().map((e) => e.timestamp);
    assert.ok(stamps.every((s, i) => !i || s > stamps[i - 1]));
    assert.equal(f.t.cot!.toolSeq, 30);
    f.rt.calls.length = 0;
    f.api.length = 0;
    await f.topics.sync(f.m, list(f, { status: 'working', stateSeq: 2, toolCallSeq: 31 }));
    assert.deepEqual(f.rt.calls, [['toolCalls', { agent: 'a1', after: 30 }]]);
    assert.deepEqual(cotLog(f), [['update', 'c1', ...opened('t31', 'Bash', 'step 31', 'bash')]]);
  } finally {
    f.close();
  }
});
test('tool calls that cannot be fetched are fetched again with the next list; an update Feishu refuses is logged once and not repeated', async () => {
  const f = await readyTopic();
  try {
    f.rt.toolCalls['a1'] = [{ seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls' }];
    const working = list(f, { status: 'working', stateSeq: 2, toolCallSeq: 3 });
    f.rt.on.toolCalls = () => {
      throw Error('连接超时，请检查机器客户端');
    };
    await f.topics.sync(f.m, working);
    assert.deepEqual(f.api, []);
    assert.equal(f.t.cot!.toolSeq, 0);
    assert.deepEqual(cotLogs(f), [['error', `${f.t.agentName}：未能读取工具调用，连接超时，请检查机器客户端`]]);
    const request = f.topics.request;
    f.topics.request = async (a, o) => {
      f.api.push(o as ApiRequest);
      throw Error('飞书未连接');
    };
    await f.topics.sync(f.m, working);
    await f.topics.sync(f.m, working);
    assert.deepEqual(cotLog(f), [['update', 'c1', ...opened('t1', 'Bash', 'ls', 'bash')]]);
    assert.equal(f.t.cot!.toolSeq, 3);
    assert.deepEqual(cotLogs(f).at(-1), ['error', `${f.t.agentName}：COT 未能更新，飞书未连接`]);
    f.topics.request = request;
  } finally {
    f.close();
  }
});
test('while the agent waits for a confirmation, on a request card or blocked without one, the COT status says so after the steps that led there; once it runs again the COT says that before the steps that follow, each change once', async () => {
  const f = await requestTopic(bash);
  try {
    f.rt.toolCalls['a1'] = [{ seq: 2, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls -la' }];
    const waiting = f.pending([1], { status: 'blocked', stateSeq: 3, toolCallSeq: 2 });
    await f.topics.sync(f.m, waiting);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ...opened('t1', 'Bash', 'ls -la', 'bash'), ...said('status-3', '等待确认')],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot!.waiting, true);
    assert.equal(f.cards().length, 1);
    await f.topics.sync(f.m, waiting);
    assert.equal(f.api.length, 1);
    f.rt.toolCalls['a1'].push({ seq: 5, callId: 't1', phase: 'end', toolName: 'Bash' });
    f.api.length = 0;
    await f.topics.sync(f.m, f.pending([], { status: 'working', stateSeq: 4, toolCallSeq: 5 }));
    assert.deepEqual(cotLog(f), [['update', 'c1', ...said('status-4', '继续运行'), closed('t1')]]);
    assert.equal(f.t.cot!.waiting, false);
    // Blocked without a request, such as on a question that Feishu cannot answer.
    f.api.length = 0;
    await f.topics.sync(f.m, f.pending([], { status: 'blocked', stateSeq: 6, toolCallSeq: 5 }));
    assert.deepEqual(cotLog(f), [['update', 'c1', ...said('status-6', '等待确认')]]);
  } finally {
    f.close();
  }
});
test('an agent that reports idle while a request still waits for its answer has not ended its turn: the COT stays open and says that it waits, and completes once the agent is idle with no request left', async () => {
  const f = await requestTopic(bash);
  try {
    await f.topics.sync(f.m, f.pending([1], { status: 'idle', stateSeq: 3 }));
    assert.deepEqual(cotLog(f), [['update', 'c1', ...said('status-3', '等待确认')]]);
    assert.equal(new Store(f.dir).data.topics[0].cot?.cotId, 'c1');
    f.api.length = 0;
    await f.topics.sync(f.m, f.pending([], { status: 'idle', stateSeq: 4 }));
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_FINISHED', { ...run, status: 'done' }]],
      ['complete', 'c1', 'done'],
    ]);
  } finally {
    f.close();
  }
});
test('once its turn ends the COT shows its last steps, finishes as done and is completed, after the replies went out as cards; the next prompted message gets a new COT', async () => {
  const f = await readyTopic();
  try {
    const order: unknown[] = [],
      reply = f.topics.reply,
      request = f.topics.request;
    f.topics.reply = async (...args) => {
      order.push('reply');
      return reply(...args);
    };
    f.topics.request = async (a, o) => {
      order.push(o.method);
      return request(a, o);
    };
    f.rt.replies['a1'] = [{ seq: 1, text: '改好了' }];
    f.rt.toolCalls['a1'] = [{ seq: 4, callId: 't1', phase: 'end', toolName: 'Edit' }];
    // A turn has not ended while the agent works, or is idle without a state change since the prompt.
    for (const fields of [
      { status: 'working', stateSeq: 2 },
      { status: 'idle', stateSeq: 1 },
    ] satisfies Partial<ListedAgent>[])
      await f.topics.sync(f.m, list(f, fields));
    assert.deepEqual(f.api, []);
    const done = list(f, { status: 'done', stateSeq: 2, replySeq: 1, toolCallSeq: 4 });
    await f.topics.sync(f.m, done);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [replyOf('改好了')],
    );
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', closed('t1'), ['RUN_FINISHED', { ...run, status: 'done' }]],
      ['complete', 'c1', 'done'],
    ]);
    assert.deepEqual(f.api.at(-1), {
      method: 'POST',
      url: cotPath + '/complete/c1',
      params: { message_id: 'om_cot_1', reason: 'done' },
    });
    assert.deepEqual(order, ['reply', 'PUT', 'POST']);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
    await f.topics.sync(f.m, done);
    assert.equal(f.api.length, 2);
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: 'two' });
    assert.deepEqual(cotLog(f).slice(2), [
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
    f.rt.agents.length = 0;
    await f.topics.sync(f.m, []);
    assert.equal(f.t.state, 'closed');
    assert.deepEqual(f.replies, []);
    assert.deepEqual(cotLog(f), [
      ['update', 'c1', ['RUN_ERROR', { message: 'Agent 会话已退出' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
  } finally {
    f.close();
  }
  const g = await readyTopic();
  try {
    const request = g.topics.request;
    g.topics.request = async (a, o) => {
      if (o.method !== 'PUT') return request(a, o);
      g.api.push(o as ApiRequest);
      throw Error('飞书未连接');
    };
    g.rt.agents.length = 0;
    await g.topics.sync(g.m, []);
    assert.deepEqual(cotLog(g), [
      ['update', 'c1', ['RUN_ERROR', { message: 'Agent 会话已退出' }]],
      ['complete', 'c1', 'error'],
    ]);
    assert.deepEqual(cotLogs(g), [['error', `${g.t.agentName}：COT 未能更新，飞书未连接`]]);
  } finally {
    g.close();
  }
});
test('an open COT is kept on disk with its topic and completed by the first sync after a restart when its turn ended meanwhile', async () => {
  const f = await readyTopic();
  try {
    f.rt.toolCalls['a1'] = [
      { seq: 3, callId: 't1', phase: 'start', toolName: 'Bash', title: 'ls' },
      { seq: 4, callId: 't1', phase: 'end', toolName: 'Bash' },
    ];
    const { store, topics } = f.restart();
    assert.deepEqual(store.data.topics[0].cot, {
      cotId: 'c1',
      messageId: 'om_cot_1',
      origin: 'om_1',
      stateSeq: 1,
      toolSeq: 0,
      waiting: false,
    });
    await topics.sync(f.m, list(f, { status: 'idle', stateSeq: 2, toolCallSeq: 4 }));
    assert.deepEqual(f.rt.calls, [['toolCalls', { agent: 'a1', after: 0 }]]);
    assert.deepEqual(cotLog(f), [
      [
        'update',
        'c1',
        ...opened('t1', 'Bash', 'ls', 'bash'),
        closed('t1'),
        ['RUN_FINISHED', { ...run, status: 'done' }],
      ],
      ['complete', 'c1', 'done'],
    ]);
    assert.equal(new Store(f.dir).data.topics[0].cot, undefined);
  } finally {
    f.close();
  }
});
