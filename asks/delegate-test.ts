import test from 'node:test';
import { agentMessage, askFixture, assert, bash, fixtureCommands, notice } from '../testing/fixtures.ts';
import { Commands } from '../capabilities/commands.ts';

// Delegations: norn task delegate hands a goal to a background session (see asks/asks.ts) whose turns go back to nobody by themselves. Its
// agent reports with norn task end, which reaches the delegator once with the final reply of that turn, and Bridge tells the delegator once
// of what the agent cannot report itself. The delegating topic is f.t, whose agent is a1; the agent of the first delegation is a2, the next
// background session a3, and so on.

type Fixture = Awaited<ReturnType<typeof askFixture>>;

const minutes = (n: number) => n * 60000;

// What the delegator reads of what happened in the background session id (see sessions/handoff.ts).
const fact = (id: string, words: string, title = '修登录') => `[Bridge] 会话「${title}」（ID ${id}）${words}`;
// What the delegator reads when the agent of the background session id reported, with the final reply of that turn.
const report = (id: string, words: string, reply?: string) =>
  fact(id, `报告了结果：${words}`) + (reply === undefined ? '' : `\n这一轮的最终回复：\n${reply}`);
// The fixed text that follows the goal in the first input of a delegated agent, for a delegator that it can ask back.
const note = (title: string, id: string) =>
  `[Bridge] 这件事是「${title}」（ID ${id}）的 Agent 用 norn task delegate 交办给你的，你在一个后台会话里做，飞书里没有你的话题。` +
  '你的回复不会自动交给它。做完了，或者决定不做了，用 norn task end --achieved 或 --dropped --reason <结果或原因> 汇报，' +
  '汇报和那一轮的最终回复会交给它一次；还有后台任务（例如部署、测试）在跑时，等它结束再汇报。' +
  `需要它决定的事，用 norn task ask --topic ${id} --text <问题> 问它，它的回答会交给你。`;
// The reminder that a delegated agent gets when it sat idle without a report, for a delegator that it can ask back.
const reminder = (id: string) =>
  '[Bridge] 你空闲了一段时间，还没有汇报交办给你的事。做完了，或者决定不做了，用 norn task end 汇报；' +
  `还在等后台任务，就继续等它结束；需要发起方决定的事，用 norn task ask --topic ${id} --text <问题> 问它。`;

// The agent of the delegating topic is at work on a turn, so that what comes back waits for it.
async function makeBusy(f: Fixture) {
  f.rt.stream(f.agentOf('a1').ref).terminalTurn();
  await f.commit();
}
// The agent of the delegating topic ends its turn without a reply of its own, so that what waited for it is given to it.
async function free(f: Fixture) {
  f.endTurn('a1');
  await f.commit();
  await f.commit();
}
// What the agent of the delegating topic got from elsewhere, one text to a paragraph.
const handedOver = (f: Fixture) => f.prompts('a1').flatMap((prompt) => prompt.split('\n\n'));
const delegate = (f: Fixture, request: object = {}) =>
  f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录修好', ...request });
// The agent of the delegating topic delegates at work; resolves to the id of the background session once its agent has the goal.
async function delegateAway(f: Fixture, request: object = {}) {
  await makeBusy(f);
  const answer = await delegate(f, request);
  await f.settle();
  return answer.topicId;
}
const askOf = (f: Fixture, id: string) => f.store.data.asks.find((a) => a.id === id)!;
// What the delegated agent ref runs as a command of norn task.
const as = (f: Fixture, ref: string, op: string, fields: object = {}) => f.api.run(f.m, op, { agent: ref, ...fields });
// The agent ref ends its turn with background work still running, as a Claude does that left a job in the background.
async function endWithBackgroundWork(f: Fixture, ref: string) {
  const log = f.rt.log(f.m.id);
  log.emit(ref, { type: 'turn.ended', input: log.turnInput(ref), backgroundPending: true });
  await f.commit();
}
// Someone types into the terminal of agent ref, which starts and ends a turn of no input.
async function typedTurn(f: Fixture, ref: string, text?: string) {
  f.rt.stream(ref).terminalTurn();
  f.endTurn(ref, text);
  await f.commit();
}

test('norn task delegate answers with the id of a background session whose agent gets the goal and the fixed text of how to report; nothing it replies goes back by itself, and Feishu shows nothing', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    const answer = await delegate(f);
    const [ask] = f.store.data.asks;
    assert.deepEqual(answer, { topicId: ask.id, title: '修登录' });
    await f.settle();
    assert.deepEqual(f.prompts('a2'), [`[发起话题的 Agent] 把登录修好\n\n${note(f.t.title, f.t.id)}`]);
    const session = await f.sessions.get(ask.id);
    assert.deepEqual(session.spec.labels, { plugin: 'ask' });
    f.endTurn('a2', '在改了');
    await f.commit();
    await typedTurn(f, 'a2', '还在改');
    await free(f);
    assert.deepEqual(handedOver(f), []);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.posted, []);
    // The owner waits on what was delegated until it is reported.
    const waiting = await f.api.run(f.m, 'waiting', { agent: 'a1' });
    assert.deepEqual(
      waiting.ownerOn.items.map((item) => [item.kind, item.topic.topicId]),
      [['ask', ask.id]],
    );
  } finally {
    f.close();
  }
});

test('the delegator gets one input for a delegation whose agent asks a helper, works on the helper’s result and ends: the report with the final reply of that turn; the replies on the way and the helper’s result reach nobody else, also across a restart', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    // The coordinator asks an implementer in the background as it works on the goal, and ends its turn.
    const helper = await as(f, 'a2', 'ask', { title: '实现', text: '改 login.ts' });
    await f.settle();
    assert.deepEqual(f.prompts('a3'), ['[发起话题的 Agent] 改 login.ts']);
    f.endTurn('a2', '已经请实现者去改');
    await f.commit();
    await f.restartAsks();
    // The implementer's result starts a new turn of the coordinator, which continues the goal, whose input names no consumer.
    f.endTurn('a3', '改好了');
    await f.commit();
    assert.equal(f.prompts('a2').at(-1), fact(helper.topicId, '最终回复：\n改好了', '实现'));
    await as(f, 'a2', 'continue', { topic: helper.topicId, text: '再跑一遍测试' });
    await f.settle();
    f.endTurn('a2', '验收中');
    await f.commit();
    // A later turn, on another result of the helper, ends with the report.
    f.endTurn('a3', '测试通过');
    await f.commit();
    assert.equal(f.prompts('a2').at(-1), fact(helper.topicId, '最终回复：\n测试通过', '实现'));
    assert.deepEqual(await as(f, 'a2', 'end', { outcome: 'achieved', reason: '登录修好了' }), {
      ask: id,
      outcome: 'achieved',
      reason: '登录修好了',
      delegated: true,
    });
    f.endTurn('a2', '验收通过，已合并');
    await f.commit();
    await free(f);
    await f.restartAsks();
    await f.tick();
    await free(f);
    assert.deepEqual(handedOver(f), [report(id, '已完成。登录修好了', '验收通过，已合并')]);
    // The thread of the delegating topic shows no line for it.
    assert.deepEqual(f.replies, []);
    assert.equal(askOf(f, id).delegation!.owed, false);
  } finally {
    f.close();
  }
});

test('a report waits for the end of its turn, and the latest report of a turn wins; one in a turn that the agent left goes when the agent exits', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '先这样' });
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), []);
    await as(f, 'a2', 'end', { outcome: 'dropped', reason: '缺权限，做不了' });
    f.endTurn('a2', '没有仓库的写权限');
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [report(id, '已放弃。缺权限，做不了', '没有仓库的写权限')]);

    const g = await askFixture();
    try {
      const other = await delegateAway(g);
      await as(g, 'a2', 'end', { outcome: 'achieved', reason: '改好了' });
      g.rt.stream('a2').exit();
      await g.commit();
      await free(g);
      assert.deepEqual(handedOver(g), [report(other, '已完成。改好了')]);
    } finally {
      g.close();
    }
  } finally {
    f.close();
  }
});

test('what a delegated agent cannot report itself reaches the delegator once each, with no line in its thread: an exit in a turn, a start that failed, a wait in the terminal, a request', async () => {
  const cases: [string, (f: Fixture) => Promise<string>, string | RegExp][] = [
    [
      'an agent that exits in the turn',
      async (f) => {
        const id = await delegateAway(f);
        f.rt.stream('a2').exit();
        await f.commit();
        return id;
      },
      '没能处理交给它的输入：Agent 在这一轮中途退出了。',
    ],
    [
      'an agent that cannot start',
      async (f) => {
        f.rt.on.start = () => {
          throw Error('herdr 没有响应');
        };
        return delegateAway(f);
      },
      /^没能处理交给它的输入：Agent 没能启动（.*herdr 没有响应.*）。$/,
    ],
    [
      'an agent that waits in its terminal',
      async (f) => {
        const id = await delegateAway(f);
        f.rt.stream(f.agentOf('a2').ref).emit({ type: 'stuck' });
        await f.commit();
        await f.commit();
        return id;
      },
      '停在终端里的确认上，在等人到终端里处理。',
    ],
    [
      'an agent that waits on a request',
      async (f) => {
        const id = await delegateAway(f);
        f.rt.requests.a2 = [bash];
        f.rt.stream(f.agentOf('a2').ref).open(1);
        await f.commit();
        return id;
      },
      '在等一个权限请求的回答：Bash。',
    ],
  ];
  for (const [what, happens, words] of cases) {
    const f = await askFixture();
    try {
      const id = await happens(f);
      await free(f);
      await f.tick();
      await f.restartAsks();
      await f.tick();
      await free(f);
      const told = handedOver(f);
      assert.equal(told.length, 1, what);
      if (typeof words === 'string') assert.equal(told[0], fact(id, words), what);
      else assert.match(told[0].replace(fact(id, ''), ''), words, what);
      assert.deepEqual(f.replies, [], what);
    } finally {
      f.close();
    }
  }
});

test('once the delegated agent reported, a request it waits on and the close of its session tell nothing; a session that closes before a report tells the delegator once', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '好了' });
    f.endTurn('a2', '好了');
    await f.commit();
    f.rt.stream('a2').terminalTurn();
    f.rt.requests.a2 = [bash];
    f.rt.stream(f.agentOf('a2').ref).open(1);
    await f.commit();
    await f.sessions.close(id);
    await f.settle();
    await free(f);
    assert.deepEqual(handedOver(f), [report(id, '已完成。好了', '好了')]);
  } finally {
    f.close();
  }
  const g = await askFixture();
  try {
    const id = await delegateAway(g);
    g.endTurn('a2', '在改了');
    await g.commit();
    await g.sessions.close(id);
    await g.settle();
    await free(g);
    assert.deepEqual(handedOver(g), [fact(id, '已经结束。')]);
  } finally {
    g.close();
  }
});

test('delegate --topic resumes the conversation with the current model of the chosen configuration', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f, { agentConfig: '评审用' });
    f.fake.sessions.push('s-2');
    f.rt.stream('a2').emit({ type: 'resume', resume: 's-2' });
    f.endTurn('a2');
    f.rt.stream('a2').exit();
    await f.commit();
    f.store.data.agentConfigs.find((c) => c.id === 'c-review')!.model = 'new';
    await delegate(f, { topic: id, text: '继续', title: undefined });
    await f.settle();
    const [, { kind, model, resume }] = f.launched.at(-1)!;
    assert.deepEqual([kind, model, resume], ['codex', 'new', 's-2']);
  } finally {
    f.close();
  }
});

test('norn task delegate --topic gives the delegated agent more to do, whose replies go back to nobody, and its next report reaches the delegator; it is refused for an id that is no delegation, an ask and a caller that did not delegate', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '登录修好了' });
    f.endTurn('a2', '好了');
    await f.commit();
    assert.deepEqual(await delegate(f, { topic: id, text: '再加上注销', title: undefined }), {
      topicId: id,
      title: '修登录',
    });
    await f.settle();
    assert.equal(f.prompts('a2').at(-1), '[发起话题的 Agent] 再加上注销');
    assert.equal(askOf(f, id).delegation!.owed, true);
    f.endTurn('a2', '在加注销');
    await f.commit();
    await f.again({ topic: id, text: '进度怎样' });
    await f.settle();
    f.endTurn('a2', '一半了');
    await f.commit();
    f.rt.stream('a2').terminalTurn();
    await f.commit();
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '注销也加好了' });
    f.endTurn('a2', '都好了');
    await f.commit();
    await free(f);
    // ask --topic to a delegation is an ask: its own reply comes back, besides the reports.
    assert.deepEqual(handedOver(f), [
      report(id, '已完成。登录修好了', '好了'),
      fact(id, '最终回复：\n一半了'),
      report(id, '已完成。注销也加好了', '都好了'),
    ]);

    await assert.rejects(delegate(f, { topic: 'nope', text: '再做' }), /没有这个交办出去的后台会话：nope/);
    const { topicId: asked } = await f.ask({ chat: undefined });
    await f.settle();
    await assert.rejects(
      delegate(f, { topic: asked, text: '再做' }),
      /后台会话「评审 MR」是用 norn task ask 提的请求，不是交办：接着说用 norn task ask --topic/,
    );
    await assert.rejects(
      as(f, 'a2', 'delegate', { topic: id, text: '自己给自己' }),
      /后台会话「修登录」不是你交办的：只有交办它的 Agent 能追加要求/,
    );
  } finally {
    f.close();
  }
});

test('more to do that the delegator gives in the turn whose report waits for its end leaves a report owed after that report goes: what the agent cannot report itself still reaches the delegator', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '登录修好了' });
    await f.settle();
    await delegate(f, { topic: id, text: '再加上注销', title: undefined });
    await f.settle();
    f.endTurn('a2', '好了');
    await f.commit();
    assert.equal(askOf(f, id).delegation!.owed, true);
    f.endTurn('a2', '在加注销');
    await f.commit();
    f.rt.stream('a2').emit({ type: 'stuck' });
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [
      report(id, '已完成。登录修好了', '好了'),
      fact(id, '停在终端里的确认上，在等人到终端里处理。'),
    ]);
  } finally {
    f.close();
  }
});

test('the delegated agent may ask its delegating topic with ask --topic, which posts the question in the thread and hands the answer back to the agent; it still may not message other topics', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await free(f);
    const asked = await as(f, 'a2', 'continue', { topic: f.t.id, text: '用哪个登录库？' });
    assert.equal(asked.topicId, f.t.id);
    await f.settle();
    assert.deepEqual(f.replies.at(-1)![3], agentMessage('用哪个登录库？'));
    assert.equal(f.prompts('a1').at(-1), `[你交办的会话「修登录」（ID ${id}）的 Agent] 用哪个登录库？`);
    f.endTurn('a1', '用 passport');
    await f.commit();
    f.endTurn('a2', '在等回答');
    await f.commit();
    await f.commit();
    assert.equal(f.prompts('a2').at(-1), fact(f.t.session!, '最终回复：\n用 passport', f.t.title));

    // Another delegation of the same topic, in which another agent works, cannot be messaged by this one.
    const other = await delegateAway(f, { title: '修注销' });
    await assert.rejects(
      as(f, 'a2', 'continue', { topic: other, text: '你在做什么' }),
      /后台会话里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
  } finally {
    f.close();
  }
});

test('the delegated agent that sat idle for 10 minutes without a report is reminded once, never while background work runs, at most every 30 minutes, not again after a restart and not after it reported; nothing of it reaches the delegator', async () => {
  const f = await askFixture();
  try {
    const id = await delegateAway(f);
    await endWithBackgroundWork(f, 'a2');
    f.later(minutes(11));
    await f.tick();
    assert.deepEqual(f.prompts('a2').length, 1, 'background work runs');

    // The background work ends with a turn of its own; 10 minutes later the agent is reminded, once.
    await typedTurn(f, 'a2', '后台任务结束了');
    f.later(minutes(9));
    await f.tick();
    assert.equal(f.prompts('a2').length, 1, 'idle for 9 minutes');
    f.later(minutes(1));
    await f.tick();
    assert.deepEqual(f.prompts('a2').slice(1), [reminder(f.t.id)]);
    f.endTurn('a2', '还在等部署');
    await f.commit();

    // New work ends 5 minutes after the reminder: the next reminder waits until 30 minutes since the last one have passed.
    f.later(minutes(5));
    await typedTurn(f, 'a2');
    f.later(minutes(10));
    await f.tick();
    f.later(minutes(10));
    await f.tick();
    assert.equal(f.prompts('a2').length, 2, 'within 30 minutes of the last reminder');
    f.later(minutes(5));
    await f.tick();
    assert.deepEqual(f.prompts('a2').slice(2), [reminder(f.t.id)]);
    f.endTurn('a2');
    await f.commit();
    await f.commit();

    // The turn of a reminder starts no new idle time, and a restart does not remind again.
    f.later(minutes(40));
    await f.tick();
    await f.restartAsks();
    await f.tick();
    assert.equal(f.prompts('a2').length, 3, 'the same idle time');

    // Once it reported, it is not reminded.
    f.rt.stream('a2').terminalTurn();
    await f.commit();
    await as(f, 'a2', 'end', { outcome: 'achieved', reason: '好了' });
    f.endTurn('a2', '好了');
    await f.commit();
    f.later(minutes(60));
    await f.tick();
    assert.equal(f.prompts('a2').length, 3);
    await free(f);
    assert.deepEqual(handedOver(f), [report(id, '已完成。好了', '好了')]);
  } finally {
    f.close();
  }
});

test('a delegator that takes no message of another agent, as an adopted topic, is not asked back: the fixed text says to report what it has to decide instead', async () => {
  const f = await askFixture();
  try {
    f.t.adopted = {};
    const id = await delegateAway(f);
    assert.ok(
      f
        .prompts('a2')[0]
        .endsWith(
          '需要它决定的事，用 norn task end --dropped 汇报，原因里写清要它决定什么；它决定以后会用 norn task delegate --topic 把要求交给你。',
        ),
    );
    await assert.rejects(
      as(f, 'a2', 'continue', { topic: f.t.id, text: '用哪个库？' }),
      /是接管了已有 Agent 的话题，不能接着问/,
    );
    assert.equal(askOf(f, id).delegation!.asksBack, false);
  } finally {
    f.close();
  }
});

test('norn message and norn schedule tell the agent of a delegation to put what the delegator should know into its report', async () => {
  const f = await askFixture();
  try {
    await delegateAway(f);
    const commands = fixtureCommands(new Commands({ sessions: f.sessions }), f.sessions);
    commands.register('messages', 'reply', { needs: 'session', words: 'norn message', run: () => ({}) });
    commands.register('schedules', 'list', { needs: 'session', words: 'norn schedule', run: () => ({}) });
    f.asks.register(commands);
    for (const [kind, op, command] of [
      ['messages', 'reply', 'norn message'],
      ['schedules', 'list', 'norn schedule'],
    ])
      await assert.rejects(
        commands.run(f.m, kind, op, { agent: 'a2' }),
        new RegExp(
          `^Error: ${command} 不能在后台会话里用：这件事是另一个 Agent 用 norn task delegate 在后台交办给你的，飞书里没有你的线程，` +
            '所有者看不到要确认的卡片。要让交办给你的 Agent 知道的，写进 norn task end 的汇报$',
        ),
      );
  } finally {
    f.close();
  }
});

test('the agent of a background ask may delegate too: its delegated agent asks it back with ask --topic and gets the answer, and what it writes on the report reaches the topic that asked it', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    const { topicId: outer } = await f.ask({ chat: undefined });
    await f.settle();
    const { topicId: inner } = await as(f, 'a2', 'delegate', { title: '修登录', text: '把登录修好' });
    await f.settle();
    assert.deepEqual(f.prompts('a3'), [`[发起话题的 Agent] 把登录修好\n\n${note('评审 MR', outer)}`]);
    f.endTurn('a2', '已经交办出去了');
    await f.commit();
    await as(f, 'a3', 'continue', { topic: outer, text: '用哪个登录库？' });
    await f.settle();
    assert.equal(f.prompts('a2').at(-1), `[你交办的会话「修登录」（ID ${inner}）的 Agent] 用哪个登录库？`);
    f.endTurn('a3', '在等回答');
    await f.commit();
    f.endTurn('a2', '用 passport');
    await f.commit();
    assert.equal(f.prompts('a3').at(-1), fact(outer, '最终回复：\n用 passport', '评审 MR'));
    await as(f, 'a3', 'end', { outcome: 'achieved', reason: '登录修好了' });
    f.endTurn('a3', '已合并');
    await f.commit();
    assert.equal(f.prompts('a2').at(-1), report(inner, '已完成。登录修好了', '已合并'));
    f.endTurn('a2', '结论：登录修好了');
    await f.commit();
    await free(f);
    // The topic is the default consumer of the session of the ask that it asked: it hears what the ask concludes on the report, which names
    // no consumer, and not the answer that the agent of the ask gives the delegated agent, which goes to that agent alone.
    assert.deepEqual(handedOver(f), [
      fact(outer, '最终回复：\n已经交办出去了', '评审 MR'),
      fact(outer, '最终回复：\n结论：登录修好了', '评审 MR'),
    ]);
  } finally {
    f.close();
  }
});

test('a turn error reaches the delegator once including across the idle reminder, and a later report still arrives', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await delegateAway(f);
  f.t.bindingId = 'dm';
  const log = f.rt.log(f.m.id);
  const fail = async () => {
    log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'Quota exceeded', category: 'service' } });
    await f.commit();
  };
  await fail();
  const failure = fact(
    id,
    `这一轮没有完成。可以用 norn task delegate --topic ${id} --text <内容> 再说一次。错误信息：Quota exceeded`,
  );
  assert.deepEqual(handedOver(f), [failure]);
  assert.equal(askOf(f, id).delegation!.owed, true);
  await f.restartAsks();
  f.later(minutes(11));
  await f.tick();
  assert.deepEqual(f.prompts('a2').slice(1), [reminder(f.t.id)]);
  await fail();
  assert.deepEqual(handedOver(f), [failure]);
  await delegate(f, { topic: id, text: '继续', title: undefined });
  await f.settle();
  await as(f, 'a2', 'end', { outcome: 'achieved', reason: '完成' });
  f.endTurn('a2', '已验证');
  await f.commit();
  assert.deepEqual(handedOver(f), [failure, report(id, '已完成。完成', '已验证')]);
  assert.equal(askOf(f, id).delegation!.owed, false);
  assert.deepEqual(f.replies, []);
});

test('interrupted caller receives no turn error', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  const id = await delegateAway(f);
  await f.sessions.interrupt(id);
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'private', category: 'network' } });
  await f.commit();
  assert.doesNotMatch(handedOver(f).join(' '), /private|网络错误|没有完成|--topic/);
});

test('group diagnostic hides the cause from the initiator', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await delegateAway(f);
  const log = f.rt.log(f.m.id);
  log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'private', category: 'network' } });
  await f.commit();
  assert.match(handedOver(f).join(' '), /网络错误/);
  assert.doesNotMatch(handedOver(f).join(' '), /private/);
});

for (const success of [true, false])
  for (const second of ['report', 'answer', 'network'])
    test(`a late interrupt preserves delegation reports on ${success ? 'success' : 'failure'} with second ${second}`, async (t) => {
      const f = await askFixture();
      t.after(() => f.close());
      const id = await delegateAway(f);
      const ack = Promise.withResolvers<void>();
      f.rt.on.interrupt = () => ack.promise;
      await as(f, 'a2', 'end', { outcome: 'achieved', reason: 'FIRST_REPORT' });
      const stop = f.sessions.interrupt(id);
      const log = f.rt.log(f.m.id);
      log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'quota', category: 'quota' } });
      await f.commit();
      const first = handedOver(f);
      await delegate(f, { topic: id, text: '继续', title: undefined });
      await f.settle();
      if (second === 'report') await as(f, 'a2', 'end', { outcome: 'achieved', reason: 'SECOND_REPORT' });
      if (second === 'network')
        log.endTurn('a2', log.turnInput('a2'), undefined, { error: { message: 'offline', category: 'network' } });
      else f.endTurn('a2', 'SECOND_ANSWER');
      await f.commit();
      const both = handedOver(f);
      if (success) {
        ack.resolve();
        await stop;
      } else {
        ack.reject(Error('failed'));
        await assert.rejects(stop, /failed/);
      }
      await f.commit();
      await f.restartAsks();
      await f.commit();
      const expected = [report(id, '已完成。FIRST_REPORT')];
      assert.deepEqual(first, expected);
      if (second === 'report') expected.push(report(id, '已完成。SECOND_REPORT', 'SECOND_ANSWER'));
      if (second === 'network') {
        assert.match(both[1], /网络错误.*delegate --topic/);
        expected.push(both[1]);
      }
      assert.deepEqual(both, expected);
      assert.deepEqual(handedOver(f), expected);
    });

test('delegation delivers a report with a plain answer for a silent final', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await delegateAway(f);
  await as(f, 'a2', 'end', { outcome: 'achieved', reason: '完成' });
  f.endTurn('a2', ' [[NORN_SILENT]] ');
  await f.commit();
  await free(f);
  const prompts = handedOver(f);
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('完成') && prompts[0].includes('没有要补充'));
  assert.ok(!prompts[0].includes('[[NORN_SILENT]]'));
});

for (const background of [true, false]) {
  test('a silent answer only goes to an explicit asker, never to a subscriber, background=' + background, async (t) => {
    const f = await askFixture();
    t.after(() => f.close());
    const caller = background ? 'a2' : 'a1';
    if (background) await delegateAway(f);
    await as(f, caller, 'ask', { chat: '评审群', title: '检查', text: '检查' });
    const child = await f.asked();
    const agent = background ? 'a3' : 'a2';
    f.endTurn(agent, '完成');
    await f.commit();
    const before = f.prompts(caller).length;
    f.endTurn(caller);
    await f.commit();
    await f.topics.relay(child, { id: 'wake', text: '检查' });
    await f.settle();
    f.endTurn(agent, '[[NORN_SILENT]]');
    await f.commit();
    assert.equal(f.prompts(caller).length, before);
    await as(f, caller, 'continue', { topic: child.id, text: '还有吗' });
    await f.settle();
    f.endTurn(agent, '[[NORN_SILENT]]');
    await f.commit();
    const answer = f.prompts(caller).slice(before);
    assert.equal(answer.length, 1);
    assert.ok(answer[0].includes('没有要补充'));
    assert.ok(!answer[0].includes('[[NORN_SILENT]]'));
  });
}
