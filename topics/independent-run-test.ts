import test from 'node:test';
import { bash, assert, agentTasksOf, coded, daily, scheduleFixture, until } from '../testing/fixtures.ts';
import { runFixture, submit } from '../testing/api-run-fixture.ts';
import type { AgentRequest } from '../runtimes/herdr/terminal.ts';
import type { Outcome } from '../tasks/task-types.ts';

// What the two kinds of independent runs do when their agent asks for a permission, which nobody is there to give: the runs of automation
// tasks in mode run, and the runs that a service asks for through the interface. Every case runs for both over the same fake agent a1.

const blocked = 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止';
const minute = 60000;

// What a run came to, in the words that both kinds have: state, the final reply that it keeps, and why.
type Result = { state: string; reply?: string; reason?: string };

// A run of either kind whose agent a1 has its task. Both kinds have 30 minutes here.
async function scheduleRun() {
  const f = scheduleFixture();
  f.at('2026-11-06T08:58:00+08:00');
  const s = f.schedules.add(daily);
  f.at('2026-11-06T09:00:00+08:00');
  await f.tick();
  return {
    f,
    advance: (ms: number) => {
      f.clock.now += ms;
    },
    restart: (between?: () => void) => f.restartRuns(between),
    // norn task end of the agent of the run.
    async report(outcome: Outcome, reason: string) {
      const tasks = agentTasksOf(f, async () => 'om_root', {
        get runs() {
          return f.schedules;
        },
      });
      await tasks.run(f.m, 'end', { agent: 'a1', outcome, reason });
    },
    result(): Result {
      const [run] = f.schedules.runs(s.id);
      return { state: run.outcome, reply: run.conclusion, reason: run.reason };
    },
    notices: () => f.posted.length,
  };
}
async function interfaceRun() {
  const f = runFixture();
  const { id } = await submit(f, { timeoutSeconds: 1800 });
  return {
    f,
    advance: f.advance,
    restart: (between?: () => void) => f.restart(between),
    // The interface has no report: the final reply is the result.
    async report() {},
    result(): Result {
      const { state, reply, reason } = f.runs.get(id);
      return { state, reply, reason };
    },
    notices: () => f.posted.length,
  };
}
type Started = Awaited<ReturnType<typeof scheduleRun>> | Awaited<ReturnType<typeof interfaceRun>>;

// The run together with what a test does as its agent.
function agentOf(run: Started) {
  const { f } = run;
  const log = f.rt.log(f.m.id);
  const settle = () => f.commit();
  const latestTurn = () => log.log.filter((e) => e.type === 'turn.started').at(-1)!.turnId!;
  return {
    ...run,
    log,
    settle,
    latestTurn,
    // The agent asks for the permissions of numbers, all of them at once.
    async asks(numbers: number[], fields: Partial<AgentRequest> = {}) {
      const requests = numbers.map((id) => ({ ...bash, id, ...fields }) as AgentRequest);
      f.rt.requests.a1 = [...(f.rt.requests.a1 ?? []), ...requests];
      for (const id of numbers) f.rt.stream('a1').open(id);
      await settle();
    },
    // The turn of the agent ends as a denial ends it: cancelled, with no reply.
    async interrupted(more: { backgroundPending?: boolean } = {}) {
      log.emit('a1', { type: 'turn.ended', input: log.turnInput('a1'), reason: 'cancelled', ...more });
      await settle();
    },
    async completes(text: string | undefined, more: { backgroundPending?: boolean } = {}) {
      if (text !== undefined) log.emit('a1', { type: 'reply', text });
      log.emit('a1', { type: 'turn.ended', input: log.turnInput('a1'), ...more });
      await settle();
    },
    // The agent goes on by itself once background work of turn parent is done.
    async continues(parent: string) {
      log.emit('a1', { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
      await settle();
    },
    // What the agent was told about each request that was answered, by the number of the request.
    answers: () => f.rt.calls.filter((c) => c[0] === 'answer').map((c) => [c[1].request, c[1].answer.decision]),
    inputs: () => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text as string),
  };
}
type Agent = ReturnType<typeof agentOf>;

const kinds: [string, () => Promise<Started>][] = [
  ['an automation task', scheduleRun],
  ['the interface', interfaceRun],
];
// Tests both kinds of runs, each with an agent that has the task.
function forBoth(title: string, body: (agent: Agent) => Promise<void>) {
  for (const [kind, start] of kinds)
    test(`run of ${kind}: ${title}`, async (t) => {
      const run = await start();
      t.after(() => run.f.close());
      await body(agentOf(run));
    });
}
// The run is over, with the final reply, as a run that never asked is: done, nothing noted and nobody told.
function assertDone(a: Agent, reply: string) {
  const { state, reply: kept, reason } = a.result();
  assert.deepEqual([state, kept, reason?.includes('（') ?? false], ['done', reply, false]);
  assert.equal(a.notices(), 0);
}
const assertRunning = (a: Agent) => assert.ok(['running', 'starting'].includes(a.result().state), a.result().state);

forBoth(
  'a permission request is denied, the interrupted turn is not the conclusion, and one more input lets the agent finish the job',
  async (a) => {
    await a.asks([1]);
    assert.deepEqual(a.answers(), [[1, 'deny']]);
    assertRunning(a);
    // The agent is still in the turn: nothing is given to it before the turn ends.
    assert.equal(a.inputs().length, 1);
    await a.interrupted();
    assertRunning(a);
    assert.equal(a.inputs().length, 2);
    assert.match(a.inputs()[1], /没有人能批准/);
    assert.match(a.inputs()[1], /没有执行/);
    await a.report('achieved', '写好了');
    await a.completes('换了做法，写好了');
    assertDone(a, '换了做法，写好了');
    assert.deepEqual([a.answers().length, a.inputs().length], [1, 2]);
  },
);

forBoth('three requests are denied, across restarts, and the fourth stops the run as before', async (a) => {
  for (const n of [1, 2, 3]) {
    await a.asks([n]);
    await a.restart();
    await a.interrupted();
    await a.restart();
    assertRunning(a);
    assert.equal(a.inputs().length, 1 + n);
  }
  await a.asks([4]);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
  assert.deepEqual(
    a.answers(),
    [1, 2, 3].map((n) => [n, 'deny']),
  );
  assert.equal(a.inputs().length, 4);
});

forBoth('a run that had three requests denied can still finish', async (a) => {
  for (const n of [1, 2, 3]) {
    await a.asks([n]);
    await a.interrupted();
  }
  await a.report('achieved', '写好了');
  await a.completes('最后写好了');
  assertDone(a, '最后写好了');
});

forBoth('a question stops the run as before', async (a) => {
  const questions = [{ question: '继续吗', header: '', options: [{ label: '是' }], multiSelect: false }];
  await a.asks([1], { kind: 'question', toolName: 'AskUserQuestion', questions, decisions: undefined } as object);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
  assert.deepEqual([a.answers().length, a.inputs().length], [0, 1]);
});

forBoth('a permission request that cannot be denied stops the run as before', async (a) => {
  await a.asks([1], { decisions: ['allow'] } as object);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
  assert.deepEqual([a.answers().length, a.inputs().length], [0, 1]);
});

forBoth('a prompt in the terminal after a denied request stops the run as before', async (a) => {
  await a.asks([1]);
  await a.interrupted();
  a.log.emit('a1', { type: 'stuck' });
  await a.settle();
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
});

forBoth('a denial that does not reach the agent stops the run as before', async (a) => {
  a.f.rt.on.answer = () => {
    throw coded('runtime_unreachable', 'herdr 没有回答');
  };
  await a.asks([1]);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
  assert.equal(a.inputs().length, 1);
});

forBoth(
  'a restart between the denial and the next input: the turn that ended meanwhile gets its input once',
  async (a) => {
    await a.asks([1]);
    await a.restart(() => a.log.emit('a1', { type: 'turn.ended', input: a.log.turnInput('a1'), reason: 'cancelled' }));
    await a.settle();
    assertRunning(a);
    assert.deepEqual([a.answers().length, a.inputs().length], [1, 2]);
    await a.report('achieved', '写好了');
    await a.completes('重启以后写好了');
    assertDone(a, '重启以后写好了');
    assert.deepEqual([a.answers().length, a.inputs().length], [1, 2]);
  },
);

forBoth('a restart during the turn of the next input: neither the answer nor the input is given again', async (a) => {
  await a.asks([1]);
  await a.interrupted();
  await a.restart();
  assertRunning(a);
  await a.report('achieved', '写好了');
  await a.completes('重启以后写好了');
  assertDone(a, '重启以后写好了');
  assert.deepEqual([a.answers().length, a.inputs().length], [1, 2]);
});

forBoth('a restart while the third denial is on its way does not count or answer that request twice', async (a) => {
  for (const n of [1, 2]) {
    await a.asks([n]);
    await a.interrupted();
  }
  let answered = false;
  // The runtime closes the request as it answers it, while its answer to the control plane never comes.
  a.f.rt.on.answer = async (params, run) => {
    await run(params);
    a.f.rt.stream('a1').emit({ type: 'request.closed', request: '3', how: 'answered' });
    answered = true;
    return new Promise(() => {});
  };
  void a.asks([3]);
  await until(() => answered, 'the denial reached the agent');
  await a.restart();
  await a.settle();
  assertRunning(a);
  assert.equal(a.log.log.filter((e) => e.type === 'request.closed' && e.how === 'answered').length, 3);
  await a.interrupted();
  assertRunning(a);
  assert.equal(a.inputs().length, 4);
  await a.asks([4]);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
});

forBoth('a denial waits for a machine that is not back yet after a restart', async (a) => {
  const offline = coded('client_offline', '离线');
  await a.restart(() => {
    a.f.rt.requests.a1 = [bash];
    a.f.rt.stream('a1').open(1);
    a.f.rt.on.answer = () => {
      throw offline;
    };
  });
  await a.settle();
  assertRunning(a);
  await until(() => a.f.rt.requests.a1.length === 0, 'the denial reached the agent once the machine was back');
  await a.settle();
  await a.interrupted();
  assert.equal(a.inputs().length, 2);
  // The attempt that failed did not count: two more requests are denied.
  for (const n of [2, 3]) {
    await a.asks([n]);
    await a.interrupted();
    assertRunning(a);
  }
  await a.report('achieved', '写好了');
  await a.completes('机器回来以后写好了');
  assertDone(a, '机器回来以后写好了');
});

forBoth(
  'an agent that goes on after the denial and ends its turn has the conclusion in it, with no other input',
  async (a) => {
    await a.asks([1]);
    await a.report('achieved', '写好了');
    await a.completes('没有中断，换了做法');
    assertDone(a, '没有中断，换了做法');
    assert.equal(a.inputs().length, 1);
  },
);

forBoth('two requests of one turn are each denied once, and the interrupted turn gets one input', async (a) => {
  await a.asks([1, 2]);
  assert.deepEqual(a.answers(), [
    [1, 'deny'],
    [2, 'deny'],
  ]);
  await a.interrupted();
  assert.equal(a.inputs().length, 2);
  await a.report('achieved', '写好了');
  await a.completes('两条都换了做法');
  assertDone(a, '两条都换了做法');
});

forBoth('a second request that the first denial took back does not stop the run and does not count', async (a) => {
  a.f.rt.on.answer = async (params, run) => {
    await run(params);
    a.f.rt.requests.a1 = [];
    a.f.rt.stream('a1').withdraw(2);
  };
  await a.asks([1, 2]);
  await a.interrupted();
  assertRunning(a);
  assert.equal(a.inputs().length, 2);
  for (const n of [3, 4]) {
    await a.asks([n]);
    await a.interrupted();
    assertRunning(a);
  }
  await a.asks([5]);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
});

forBoth('an agent that exits after the denial, before its turn ended, fails the run as exited', async (a) => {
  await a.asks([1]);
  a.f.rt.stream('a1').exit();
  await a.settle();
  assert.deepEqual([a.result().state, a.result().reason], ['failed', 'Agent 会话意外退出']);
  assert.equal(a.inputs().length, 1);
});

forBoth('an agent that exits before the denial reaches it fails the run as exited, not as blocked', async (a) => {
  a.f.rt.on.answer = () => {
    a.f.rt.stream('a1').exit();
    throw coded('process_not_found', '没有这个进程');
  };
  await a.asks([1]);
  await a.settle();
  assert.deepEqual([a.result().state, a.result().reason], ['failed', 'Agent 会话意外退出']);
});

forBoth('an agent that exits right after the interrupted turn is started again for the next input', async (a) => {
  await a.asks([1]);
  a.f.rt.stream('a1').emit({ type: 'turn.ended', input: a.log.turnInput('a1'), reason: 'cancelled' });
  a.f.rt.stream('a1').exit();
  await a.settle();
  await a.settle();
  assertRunning(a);
  assert.equal(a.inputs().length, 2);
  assert.equal(a.f.rt.calls.filter((c) => c[0] === 'start').length, 2);
});

forBoth(
  'the time of the run counts from its start, also after a denial, and what comes after it changes nothing',
  async (a) => {
    a.advance(29 * minute);
    await a.asks([1]);
    a.advance(minute);
    await a.f.tick();
    assert.match(String(a.result().reason), /运行超过 30 分钟/);
    const over = a.result();
    assert.equal(over.state, 'failed');
    await a.asks([2]).catch(() => {});
    assert.deepEqual([a.result(), a.answers().length, a.inputs().length], [over, 1, 1]);
  },
);

forBoth('the time of the run is over during the turn of the next input', async (a) => {
  a.advance(29 * minute);
  await a.asks([1]);
  await a.interrupted();
  assert.equal(a.inputs().length, 2);
  a.advance(minute);
  await a.f.tick();
  assert.equal(a.result().state, 'failed');
  assert.match(String(a.result().reason), /运行超过 30 分钟/);
});

forBoth('a request after the agent reported the job done does not take the report back', async (a) => {
  await a.report('achieved', '写好了');
  await a.asks([1]);
  await a.interrupted();
  assertRunning(a);
  await a.completes('都写好了');
  assertDone(a, '都写好了');
});

forBoth(
  'a denial leaves one line in the log, which names the tool and what the request is for, without the command',
  async (a) => {
    const before = a.f.store.data.logs.length;
    await a.asks([1]);
    const added = a.f.store.data.logs.slice(before);
    assert.deepEqual(
      added.map((l) => l.level),
      ['info'],
    );
    assert.match(added[0].message, /Bash.*列出文件/);
    assert.doesNotMatch(added[0].message, /ls -la/);
  },
);

// Runs with background work: the turn of the task ended with the final reply 'original' and work in the background, whose continuation asks
// for a permission.
async function inBackground(a: Agent) {
  const first = a.latestTurn();
  await a.report('achieved', '写好了');
  await a.completes('original', { backgroundPending: true });
  assertRunning(a);
  await a.continues(first);
  await a.asks([1]);
  assert.deepEqual(a.answers(), [[1, 'deny']]);
  return first;
}
const assertOriginal = (a: Agent, note: string) => {
  const { state, reply, reason } = a.result();
  assert.deepEqual([state, reply, reason?.includes(note)], ['done', 'original', true], reason);
};

forBoth(
  'background work whose continuation a denial interrupted: the turn of the next input has the conclusion',
  async (a) => {
    await inBackground(a);
    await a.interrupted();
    assertRunning(a);
    await a.restart();
    assert.equal(a.inputs().length, 2);
    await a.completes('后台工作也做完了');
    assertDone(a, '后台工作也做完了');
  },
);

forBoth(
  'a request of background work that comes before the first turn ended is not taken for one of that turn',
  async (a) => {
    const first = a.latestTurn();
    await a.asks([1]);
    await a.report('achieved', '写好了');
    await a.completes('original', { backgroundPending: true });
    assertRunning(a);
    assert.equal(a.inputs().length, 1);
    await a.continues(first);
    await a.interrupted();
    assertRunning(a);
    assert.equal(a.inputs().length, 2);
    await a.completes('后台工作也做完了');
    assertDone(a, '后台工作也做完了');
  },
);

forBoth(
  'background work whose continuation goes on after the denial has the conclusion, with no other input',
  async (a) => {
    await inBackground(a);
    await a.completes('后台工作换了做法');
    assertDone(a, '后台工作换了做法');
    assert.equal(a.inputs().length, 1);
  },
);

forBoth('background work that a denial interrupted keeps the first final reply when the time is over', async (a) => {
  await inBackground(a);
  await a.interrupted();
  a.advance(30 * minute);
  await a.f.tick();
  assertOriginal(a, '后台工作没有在期限内完成');
});

forBoth('background work that asks a fourth time keeps the first final reply', async (a) => {
  await inBackground(a);
  await a.interrupted();
  for (const n of [2, 3]) {
    await a.asks([n]);
    await a.interrupted();
    assertRunning(a);
  }
  await a.asks([4]);
  assertOriginal(a, '后台工作停在等待操作上');
});

forBoth(
  'background work that a denial interrupted keeps the first final reply when the next turn has none',
  async (a) => {
    await inBackground(a);
    await a.interrupted();
    await a.completes(undefined);
    assertOriginal(a, '后台工作停在等待操作上');
  },
);

forBoth(
  'background work that a denial interrupted keeps the first final reply when the agent exits in the next turn',
  async (a) => {
    await inBackground(a);
    await a.interrupted();
    a.f.rt.stream('a1').exit();
    await a.settle();
    assertOriginal(a, '后台工作停在等待操作上');
  },
);

forBoth('the turn of the next input that leaves background work is followed to its end', async (a) => {
  await a.asks([1]);
  await a.interrupted();
  const next = a.latestTurn();
  await a.report('achieved', '写好了');
  await a.completes('还在后台跑', { backgroundPending: true });
  assertRunning(a);
  await a.restart();
  await a.continues(next);
  await a.completes('后台也跑完了');
  assertDone(a, '后台也跑完了');
});

forBoth('background work of the interrupted turn itself is followed after the turn of the next input', async (a) => {
  const first = a.latestTurn();
  await a.asks([1]);
  await a.interrupted({ backgroundPending: true });
  await a.report('achieved', '写好了');
  await a.completes('还在等后台', { backgroundPending: true });
  assertRunning(a);
  await a.continues(first);
  await a.completes('后台跑完了');
  assertDone(a, '后台跑完了');
});

test('run of an automation task: a report during the turn of the next input replaces the one before the background work', async (t) => {
  const run = await scheduleRun();
  t.after(() => run.f.close());
  const a = agentOf(run);
  await inBackground(a);
  await a.interrupted();
  await a.report('dropped', '后台要的权限没有人能批准');
  await a.completes('没有做成');
  const { state, reply, reason } = a.result();
  assert.deepEqual([state, reply], ['failed', '没有做成']);
  assert.match(String(reason), /后台要的权限没有人能批准/);
});

test('run of an automation task: a denied request leaves the rule that a run without a report fails', async (t) => {
  const run = await scheduleRun();
  t.after(() => run.f.close());
  const a = agentOf(run);
  await a.asks([1]);
  await a.interrupted();
  assertRunning(a);
  await a.completes('没有报告');
  assert.deepEqual([a.result().state, a.result().reason], ['failed', 'Agent 没有说明结果就结束了']);
  assert.equal(a.notices(), 1);
});
