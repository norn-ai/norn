import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Sessions } from '../sessions/sessions.ts';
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
// What the record of a run of either kind has of its background work and its denials.
type Recorded = { background?: object; denials?: object };

// The waits of the session layer before it hands a run an event again whose handling failed (see Sessions.consume): list has each in
// milliseconds, and one lasts until end().
function heldWaits() {
  const list: number[] = [];
  let ends: (() => void)[] = [];
  return {
    list,
    sleep: (ms: number) => {
      list.push(ms);
      return new Promise<void>((resolve) => ends.push(resolve));
    },
    // Ends the waits under way, and returns how many there were.
    end() {
      const ended = ends.splice(0);
      for (const resolve of ended) resolve();
      return ended.length;
    },
  };
}

// A run of either kind whose agent a1 has its task. Both kinds have 30 minutes here.
async function scheduleRun() {
  const waits = heldWaits();
  const f = scheduleFixture({ sleep: waits.sleep });
  f.at('2026-11-06T08:58:00+08:00');
  const s = f.schedules.add(daily);
  f.at('2026-11-06T09:00:00+08:00');
  await f.tick();
  return {
    f,
    waits,
    advance: (ms: number) => {
      f.clock.now += ms;
    },
    restart: (between?: () => void) => f.restartRuns(between),
    // norn task end of agent, which does the run.
    async report(outcome: Outcome, reason: string, agent = 'a1') {
      const tasks = agentTasksOf(f, async () => 'om_root', {
        get runs() {
          return f.schedules;
        },
      });
      await tasks.run(f.m, 'end', { agent, outcome, reason });
    },
    result(): Result {
      const [run] = f.schedules.runs(s.id);
      return { state: run.outcome, reply: run.conclusion, reason: run.reason };
    },
    notices: () => f.posted.length,
    // Changes the record of the run while Bridge is stopped.
    rewrite(change: (run: Recorded) => void) {
      const file = path.join(f.dir, 'state.json');
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(state.schedules[0].active);
      fs.writeFileSync(file, JSON.stringify(state));
    },
  };
}
async function interfaceRun() {
  const waits = heldWaits();
  const f = runFixture({ sleep: waits.sleep });
  const { id } = await submit(f, { timeoutSeconds: 1800 });
  return {
    f,
    waits,
    advance: f.advance,
    restart: (between?: () => void) => f.restart(between),
    // The interface has no report: the final reply is the result.
    async report(_outcome: Outcome, _reason: string, _agent?: string) {},
    result(): Result {
      const { state, reply, reason } = f.runs.get(id);
      return { state, reply, reason };
    },
    notices: () => f.posted.length,
    rewrite(change: (run: Recorded) => void) {
      const db = new DatabaseSync(f.database);
      const row = db.prepare('select background, denials from api_runs where id = ?').get(id) as Record<string, string>;
      const run: Recorded = { background: JSON.parse(row.background), denials: JSON.parse(row.denials) };
      change(run);
      db.prepare('update api_runs set background = ?, denials = ? where id = ?').run(
        JSON.stringify(run.background),
        JSON.stringify(run.denials),
        id,
      );
      db.close();
    },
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
      log.endTurn('a1', log.turnInput('a1'), undefined, { reason: 'cancelled', ...more });
      await settle();
    },
    async completes(text: string | undefined, more: { backgroundPending?: boolean } = {}) {
      log.endTurn('a1', log.turnInput('a1'), text, more);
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

forBoth('a denial that the runtime refuses stops the run as before', async (a) => {
  a.f.rt.on.answer = () => {
    throw coded('invalid_params', '这个请求不能这样回答');
  };
  await a.asks([1]);
  assert.deepEqual([a.result().state, a.result().reason], ['failed', blocked]);
  assert.equal(a.inputs().length, 1);
});

// herdr of the machine does not answer the denial, or its answer is lost on the way.
forBoth('a denial that finds herdr out of reach is given again after a wait, and counts once', async (a) => {
  let tries = 0;
  a.f.rt.on.answer = () => {
    tries += 1;
    throw coded('runtime_unreachable', 'herdr 没有回答');
  };
  await a.asks([1]);
  assertRunning(a);
  // Nothing is tried again before the wait is over.
  assert.deepEqual([tries, a.waits.list], [1, [1000]]);
  a.waits.end();
  await a.settle();
  assert.deepEqual(a.f.rt.requests.a1, []);
  await a.interrupted();
  assert.equal(a.inputs().length, 2);
  for (const n of [2, 3]) {
    await a.asks([n]);
    await a.interrupted();
    assertRunning(a);
  }
  await a.report('achieved', '写好了');
  await a.completes('herdr 恢复以后写好了');
  assertDone(a, 'herdr 恢复以后写好了');
});

forBoth('a denial that never gets through stops with the time of the run', async (a) => {
  a.f.rt.on.answer = () => {
    throw coded('runtime_unreachable', 'herdr 没有回答');
  };
  await a.asks([1]);
  a.advance(30 * minute);
  await a.f.tick();
  assert.equal(a.result().state, 'failed');
  assert.match(String(a.result().reason), /运行超过 30 分钟/);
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
  assert.deepEqual(a.waits.list, [1000]);
  a.waits.end();
  await a.settle();
  assert.deepEqual(a.f.rt.requests.a1, []);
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

forBoth('a denial leaves one line in the log, which names the tool and nothing of what it was to do', async (a) => {
  const before = a.f.store.data.logs.length;
  await a.asks([1], {
    toolName: 'mcp__tickets__create',
    description: '标题：登录页白屏',
    inputPreview: '{"body":"复现步骤"}',
  });
  const added = a.f.store.data.logs.slice(before);
  assert.deepEqual(
    added.map((l) => l.level),
    ['info'],
  );
  assert.match(added[0].message, /mcp__tickets__create/);
  assert.doesNotMatch(added[0].message, /登录页白屏|复现步骤/);
});

forBoth('a turn of the next input that ends cancelled with no denial in it is the end of the run', async (a) => {
  await a.asks([1]);
  await a.interrupted();
  assertRunning(a);
  await a.report('achieved', '写好了');
  await a.interrupted({ backgroundPending: true });
  assert.ok(!['running', 'starting'].includes(a.result().state));
  assert.equal(a.inputs().length, 2);
});

forBoth(
  'a turn that the runtime cannot confirm is the end of the run, also when it left background work',
  async (a) => {
    a.log.endTurn('a1', a.log.turnInput('a1'), undefined, { reason: 'unconfirmed', backgroundPending: true });
    await a.settle();
    assert.deepEqual([a.result().state, a.result().reason], ['failed', '无法确认是否完成']);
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

// The machine goes offline before the agent gets the input to go on with, and the agent starts turns of its own for its background work.
forBoth(
  'turns that the agent starts by itself before it gets the next input are not the conclusion, and one that a denial interrupts brings no second input',
  async (a) => {
    const first = await inBackground(a);
    a.f.rt.on.prompt = () => {
      throw coded('client_offline', '离线');
    };
    await a.interrupted();
    await a.continues(first);
    await a.completes('另一件后台工作做完了');
    assertRunning(a);
    await a.continues(first);
    await a.asks([2]);
    await a.interrupted();
    assertRunning(a);
    a.f.sessions.reconnect(a.f.m.id, a.log.head(), () => {});
    await a.settle();
    await a.completes('都做完了');
    assertDone(a, '都做完了');
    assert.equal(new Set(a.log.typed.map(([, input]) => input.id)).size, 2);
  },
);

// herdr says that the report of a background subagent goes on from the turn before it, whoever that turn was of.
forBoth('background work that ends after a person typed in the terminal has the conclusion', async (a) => {
  await a.report('achieved', '写好了');
  await a.completes('original', { backgroundPending: true });
  a.log.emit('a1', { type: 'turn.started' });
  const typed = a.latestTurn();
  await a.completes('你好');
  assertRunning(a);
  await a.continues(typed);
  await a.completes('后台也做完了');
  assertDone(a, '后台也做完了');
});

// A record of the release before had the turns whose background work the run followed. Bridge can be updated in the middle of a run.
forBoth('a run whose record is of the release before goes on after the update', async (a) => {
  const first = await inBackground(a);
  await a.interrupted();
  await a.restart(() =>
    a.rewrite((run) => {
      run.background = { turns: [first], ...run.background! };
      run.denials = { ...run.denials!, turns: ['turn-9'] };
    }),
  );
  assertRunning(a);
  await a.completes('还在后台跑', { backgroundPending: true });
  await a.restart(() =>
    a.rewrite((run) => {
      run.background = { turns: [first, 'turn-9'], ...run.background! };
    }),
  );
  assertRunning(a);
  await a.continues(a.latestTurn());
  await a.completes('都做完了');
  assertDone(a, '都做完了');
  assert.deepEqual([a.answers().length, a.inputs().length], [1, 2]);
});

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
  'background work that a denial interrupted keeps the first final reply when the next turn has none and leaves background work again',
  async (a) => {
    await inBackground(a);
    await a.interrupted();
    await a.completes(undefined, { backgroundPending: true });
    assertRunning(a);
    a.advance(30 * minute);
    await a.f.tick();
    assertOriginal(a, '后台工作没有在期限内完成');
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

test('run of an automation task: a report in a turn that goes on with background work does not count, also when a denial interrupts it', async (t) => {
  const run = await scheduleRun();
  t.after(() => run.f.close());
  const a = agentOf(run);
  await inBackground(a);
  await a.report('dropped', '后台要的权限没有人能批准');
  await a.interrupted();
  await a.completes('都写好了');
  assertDone(a, '都写好了');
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

// What holds whatever the agent, the machine and Bridge do: runs whose events come in an order that a seed picks. The agent works in turns,
// some of which leave background work and go on by themselves; it asks for permissions one or two at a time, in a turn or for its background
// work, and a denial interrupts a turn or not; it reports and exits. The machine is out of reach for some denials, whether they arrived or
// not, and Bridge restarts and handles events again.
const seeds = 60;
const stepsOfCase = 14;

// Numbers from 0 to 1 that seed gives the same each time (mulberry32), so that a case that fails can be run again.
function numbersOf(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), seed | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

async function randomCase(t: test.TestContext, start: () => Promise<Started>, seed: number) {
  const random = numbersOf(seed);
  const chance = (p: number) => random() < p;
  const pick = <T>(from: T[]) => from[Math.floor(random() * from.length)];

  // The cursors of the events that a run handles again, as when Bridge stopped before it noted that it had handled them.
  const again = new Set<string>();
  const consume = Sessions.prototype.consume;
  t.mock.method(Sessions.prototype, 'consume', function (this: Sessions, name, handle) {
    return consume.call(this, name, async (event) => {
      await handle(event);
      if (chance(0.15) && !again.has(event.cursor)) {
        again.add(event.cursor);
        throw Error('handled, but not noted');
      }
    });
  } as typeof consume);
  // Bridge can stop right after it gave the agent an input, before it noted that it did.
  const send = Sessions.prototype.send;
  t.mock.method(Sessions.prototype, 'send', async function (this: Sessions, id, input, options) {
    const sent = await send.call(this, id, input, options);
    if (input.id.includes('/denied-') && chance(0.3)) throw Error('sent, but not noted');
    return sent;
  } as typeof send);
  const run = await start();
  const { f, waits } = run;
  const log = f.rt.log(f.m.id);
  const agent = () => 'a' + f.rt.started;
  const isOver = () => !['running', 'starting'].includes(run.result().state);

  const steps: string[] = [];
  const gone = new Set<string>();
  let asked = 0;
  let interrupted = 0;
  // The requests of the turn under way, and the turns whose background work still runs.
  let ofTurn: number[] = [];
  let background: string[] = [];
  // The final reply that the run has to keep at least: that of the latest turn of one of its inputs that ended with one.
  let kept: { text: string; reported: boolean } | undefined;
  const finals: string[] = [];
  const open = () => (gone.has(agent()) ? [] : (f.rt.requests[agent()] ?? []));
  const answered = (n: number) =>
    log.log.some((e) => e.type === 'request.closed' && e.request === String(n) && e.how === 'answered');

  // The machine does not take the next denials, or takes them while its word about it is lost.
  function outage(tries: number) {
    f.rt.on.answer = async (params, own) => {
      if (tries > 1) outage(tries - 1);
      if (chance(0.5)) {
        await own(params);
        f.rt.stream(params.agent).emit({ type: 'request.closed', request: String(params.request), how: 'answered' });
      }
      throw pick([coded('client_offline', '离线'), coded('runtime_unreachable', 'herdr 没有回答')]);
    };
  }
  function ask() {
    const numbers = Array.from({ length: chance(0.25) ? 2 : 1 }, () => ++asked);
    f.rt.requests[agent()] = [...open(), ...numbers.map((id) => ({ ...bash, id }) as AgentRequest)];
    for (const n of numbers) f.rt.stream(agent()).open(n);
    if (log.inTurn(agent())) ofTurn.push(...numbers);
  }
  async function endTurn(stopped: boolean) {
    const ref = agent();
    const backgroundPending = chance(0.35);
    const turn = log.log.filter((e) => e.type === 'turn.started').at(-1)!.turnId!;
    const input = log.turnInput(ref);
    const ofRun = log.turnInputs(ref).length > 0;
    if (ofTurn.some(answered) && chance(0.75)) {
      // What else the turn asked for goes with it.
      for (const { id } of open().filter((r) => ofTurn.includes(r.id))) f.rt.stream(ref).withdraw(id);
      f.rt.requests[ref] = open().filter((r) => !ofTurn.includes(r.id));
      log.emit(ref, { type: 'reply', phase: 'progress', text: 'interrupted' });
      void f.rt.commit(f.m);
      log.endTurn(ref, input, undefined, { reason: 'cancelled', backgroundPending });
      interrupted += 1;
    } else {
      const text = chance(0.7) ? `final ${finals.length + 1}` : undefined;
      // An agent cannot report while Bridge is stopped.
      const reported = !stopped && chance(0.8);
      if (reported) await run.report('achieved', '写好了', ref);
      if (text) {
        finals.push(text);
        // After a fourth request the run is over before this turn ended.
        if (ofRun && asked <= 3) kept = { text, reported };
      }
      log.endTurn(ref, input, text, { backgroundPending });
    }
    if (backgroundPending) background.push(turn);
    ofTurn = [];
  }
  function exit() {
    const ref = agent();
    f.rt.stream(ref).exit();
    gone.add(ref);
    f.rt.requests[ref] = [];
    ofTurn = [];
    background = [];
  }
  function goOn() {
    const parent = pick(background);
    background = background.filter((x) => x !== parent);
    log.emit(agent(), { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
  }
  // One thing that can happen now, if any. What it brings is in the records of the machine once it is over; before it waits for anything
  // when Bridge is stopped.
  async function step(stopped = false) {
    if (chance(0.15)) outage(pick([1, 2]));
    // The machine is offline when the agent is to get its next input, which then waits until the client is back (see catchUp).
    if (chance(0.15))
      f.rt.on.prompt = () => {
        throw coded('client_offline', '离线');
      };
    const works = !gone.has(agent()) && log.inTurn(agent());
    const possible: [string, (stopped: boolean) => unknown][] = [];
    if (works) possible.push(['ask', ask], ['ask', ask], ['end the turn', endTurn], ['end the turn', endTurn]);
    else if (!gone.has(agent()) && background.length) possible.push(['go on', goOn], ['go on', goOn], ['ask', ask]);
    if (!gone.has(agent()) && chance(0.15)) possible.push(['exit', exit]);
    if (!possible.length) return;
    const [name, act] = pick(possible);
    steps.push(stopped ? `${name} while stopped` : name);
    const done = act(stopped);
    if (!stopped) await done;
    void f.rt.commit(f.m);
  }
  // Waits for work. The session layer can wait 30 seconds for the exit of the agent of a run that is over, which are over at once here.
  async function through(work: Promise<unknown>) {
    let done = false;
    const finished = work.finally(() => (done = true));
    while (!done) {
      if (isOver()) waits.end();
      await new Promise(setImmediate);
    }
    await finished;
  }
  // The machine is back, and every event reaches the run, also the ones that wait to be handled again.
  async function catchUp() {
    do {
      await through(f.commit());
      delete f.rt.on.prompt;
      f.sessions.reconnect(f.m.id, log.head(), () => {});
      await through(f.commit());
    } while (waits.end());
  }
  function check() {
    const { state, reply, reason } = run.result();
    const about = `seed ${seed}: ${steps.join(', ')}: ${JSON.stringify(run.result())}`;
    const denials = log.log
      .filter((e) => e.type === 'request.closed' && e.how === 'answered')
      .map((e) => 'request' in e && e.request);
    assert.equal(new Set(denials).size, denials.length, `a request answered twice, ${about}`);
    assert.ok(denials.length <= 3, `more than three denials, ${about}`);
    assert.ok(log.typed.length <= 1 + interrupted, `an input given twice, ${about}`);
    if (!isOver()) {
      assert.deepEqual(open(), [], `a request that nobody answers, ${about}`);
      const last = log.log.findLast((e) => ['turn.started', 'turn.ended', 'exited'].includes(e.type))!;
      assert.ok(
        last.type !== 'turn.ended' || last.reason !== 'cancelled',
        `an interrupted turn with no input after it, ${about}`,
      );
      return;
    }
    if (reason === blocked) assert.ok(asked > 3, `stopped for a request that it could deny, ${about}`);
    if (reply) assert.ok(finals.includes(reply), `a reply that is no final one, ${about}`);
    if (kept) assert.ok(reply, `a final reply lost, ${about}`);
    if (kept?.reported) {
      // A report before background work cannot make a scheduled run succeed after the agent exits.
      if (start === scheduleRun && reason === 'Agent 会话意外退出') {
        assert.ok(gone.has(agent()), about);
        assert.equal(reply, kept.text, about);
        assert.equal(state, 'failed', about);
      } else assert.equal(state, 'done', about);
    }
  }

  try {
    for (let n = 0; n < stepsOfCase && !isOver(); n++) {
      await step();
      // What the agent does next can come before Bridge runs again. A process that stopped does nothing more, while the handling that a
      // stopped fixture is at goes on, so that is over first. An event that is handled again and a denial whose answer is lost are what a stop
      // in the middle of it leaves.
      if (chance(0.2)) {
        steps.push('restart');
        await through(f.settle());
        if (isOver()) break;
        await through(run.restart(() => void (chance(0.5) && step(true))));
      }
      // Sometimes more happens before the run got to what happened so far.
      if (chance(0.3)) continue;
      await catchUp();
      check();
    }
    await catchUp();
    run.advance(30 * minute);
    await through(f.tick());
    await catchUp();
    assert.ok(isOver(), `seed ${seed} never ends: ${steps.join(', ')}`);
    check();
  } finally {
    t.mock.restoreAll();
    f.close();
  }
}

for (const [kind, start] of kinds)
  test(`run of ${kind}: in whatever order things happen, a request is answered once, an input is given once and a final reply is kept`, async (t) => {
    for (let seed = 1; seed <= seeds; seed++) await randomCase(t, start, seed);
  });

for (const background of [false, true]) {
  test(`an automation run records the upstream error on its ${background ? 'continuation' : 'first turn'}`, async (t) => {
    const run = await scheduleRun();
    t.after(() => run.f.close());
    const a = agentOf(run);
    if (background) {
      const first = a.latestTurn();
      await a.completes(undefined, { backgroundPending: true });
      await a.continues(first);
    }
    a.log.endTurn('a1', a.log.turnInput('a1'), undefined, {
      error: { message: 'Request rejected', category: 'service' },
    });
    await a.settle();
    assert.deepEqual([a.result().state, a.result().reason], ['failed', 'Request rejected']);
    assert.equal(a.notices(), 1);
  });
}
