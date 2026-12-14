import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ApiRuns } from './api-runs.ts';
import { ApiRunRecords } from './api-run-records.ts';
import { PolledRuntimes } from '../machines/polled-runtime.ts';
import { Sessions } from '../sessions/sessions.ts';
import { AgentSpecs } from '../capabilities/agent-spec.ts';
import { assert, coded, topicFixture } from '../testing/fixtures.ts';
import type { ClientApi } from '../machines/link.ts';
import type { ApiRun } from '../store/state.ts';

// Runs through the interface over a topic fixture, with what the control plane builds for them (see server.ts): the polled runtime over the
// fixture's runtime f.rt, the sessions on it and the agent specs, all with their records in tasks.db of the fixture's state directory and the
// fixture's clock. The configuration of the fixture is the one for the interface only. poll() hands the runtime's list to the polled runtime,
// as the control plane's poll does, and waits until the runs have taken what follows; restart() stops all of it and builds it again over the
// same records, as a restart of the control plane does. f.transcripts records every read of a conversation, and f.reading.answer is what such
// a read answers.
function runFixture(options: Parameters<typeof topicFixture>[0] = {}) {
  const clock = { now: Date.parse('2026-12-09T09:00:00+08:00') };
  const f = topicFixture({
    ...options,
    config: { apiOnly: true, permissionMode: 'dontAsk', ...options.config },
    now: () => clock.now,
  });
  const database = path.join(f.dir, 'tasks.db');
  const transcripts: [string, ClientApi['readTranscript']['params']][] = [];
  const reading = {
    answer: { found: true, entries: [{ from: 'owner', text: '你好', truncated: false }], incomplete: false } as Awaited<
      ReturnType<ConstructorParameters<typeof ApiRuns>[1]['readTranscript']>
    >,
    fail: undefined as Error | undefined,
  };
  const now = () => clock.now;
  const build = () => {
    const runtimes = new PolledRuntimes({
      runtime: f.topics.runtime,
      prepareLaunch: f.topics.prepareLaunch,
      machine: f.topics.machine,
      database,
      now,
    });
    const sessions = new Sessions({ runtime: (machine) => runtimes.of(machine), database, now });
    const agentSpecs = new AgentSpecs({
      prepareWorkspace: f.topics.prepareWorkspace,
      removeWorkspace: f.topics.removeWorkspace,
      placeSkills: f.topics.placeSkills,
      knowledgeForProject: () => [],
      machine: f.topics.machine,
      project: (id) => f.store.data.projects.find((p) => p.id === id),
    });
    const records = new ApiRunRecords(database);
    const runs = new ApiRuns(f.store, {
      records,
      sessions,
      agentSpecs,
      machine: f.topics.machine,
      online: f.topics.online,
      readTranscript: async (m, params) => {
        transcripts.push([m.id, params]);
        if (reading.fail) throw reading.fail;
        return reading.answer;
      },
      closeLegacyAgent: (m, ref) => f.topics.runtime.close(m, ref),
      now,
    });
    sessions.start();
    runs.start();
    return { runtimes, sessions, runs, records };
  };
  let built = build();
  const settle = () => built.runs.settled();
  // runs and sessions are getters, so that they are the ones that the latest restart built; Object.assign would copy what they are now.
  Object.defineProperties(f, {
    runs: { get: () => built.runs },
    sessions: { get: () => built.sessions },
  });
  const current = f as typeof f & { runs: ApiRuns; sessions: Sessions };
  return Object.assign(current, {
    clock,
    transcripts,
    reading,
    database,
    records: () => built.records,
    async restart() {
      built.runs.stop();
      await built.sessions.stop();
      built = build();
      await settle();
    },
    settle,
    advance: (ms: number) => {
      clock.now += ms;
    },
    // The agent that the first start made, as the list of the runtime holds it.
    agent: () => f.rt.agents[0],
    // Ends the turn of the agent with a final reply, as the runtime reports it.
    finish: (text: string, ref = 'a1') => {
      f.rt.replies[ref] = [...(f.rt.replies[ref] ?? []), { seq: (f.rt.replies[ref]?.length ?? 0) + 1, text }];
      const agent = f.rt.agents.find((a) => a.ref === ref)!;
      agent.replySeq = f.rt.replies[ref].length;
      agent.status = 'done';
      agent.stateSeq += 1;
      agent.session = 'sess-' + ref;
    },
    async poll(agents = f.rt.agents) {
      await built.runtimes.observe(f.m, agents);
      await settle();
    },
    async tick() {
      await built.sessions.tick();
      await built.runs.tick();
      await settle();
    },
  });
}
type Fixture = ReturnType<typeof runFixture>;

// Submits a run of the fixture's configuration and waits until its start is over.
async function submit(f: Fixture, body: Record<string, unknown> = {}) {
  const submitted = await f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', ...body });
  await f.runs.started(submitted.id);
  await f.settle();
  return submitted;
}
const closed = (f: Fixture) => f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent);
const prompts = (f: Fixture) => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text);
const stored = (f: Fixture, id?: string): ApiRun => f.records().find(id ?? f.runs.list({}).runs.at(-1)!.id)!;
const recorded = (f: Fixture) => f.runs.list({ limit: 200 }).runs;
const outcome = (f: Fixture, id: string) => {
  const run = f.runs.get(id);
  return [run.state, run.failure, run.reason];
};
// Waits until condition holds, for work that never settles as a whole, such as a call that never answers.
async function until(condition: () => boolean) {
  for (let round = 0; round < 1000 && !condition(); round++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'the condition never came true');
}

test('a run starts a fresh agent of the named configuration in a temporary workspace without a project, gives it the prompt, and follows it to the end of its turn: the final reply is the result, the agent is closed and the workspace is removed', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f, { label: '分级', timeoutSeconds: 120 });
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim', 'prompt'],
    );
    assert.deepEqual(f.launched[0][1], {
      kind: 'claude',
      permissionMode: 'dontAsk',
      dir: `/ws/none/api-run-${id}`,
    });
    assert.equal(f.rt.calls[2][1].text, '按要求处理这一段');
    assert.deepEqual(f.prepared[0][1], {
      project: { id: 'none', repos: [], workMode: 'isolated' },
      topicId: `api-run-${id}`,
    });
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(f.runs.get(id), {
      id,
      config: f.config.name,
      label: '分级',
      state: 'running',
      startedAt: f.clock.now,
    });
    // A poll that finds the agent still working changes nothing.
    f.agent().status = 'working';
    f.agent().stateSeq += 1;
    await f.poll();
    assert.equal(f.runs.get(id).state, 'running');
    f.finish('一切正常');
    f.advance(5000);
    await f.poll();
    assert.deepEqual(f.runs.get(id), {
      id,
      config: f.config.name,
      label: '分级',
      state: 'done',
      startedAt: f.clock.now - 5000,
      endedAt: f.clock.now,
      reply: '一切正常',
    });
    assert.deepEqual(closed(f), ['a1']);
    assert.deepEqual(f.dropped[0][1], {
      project: (f.prepared[0][1] as { project: object }).project,
      topicId: `api-run-${id}`,
    });
    // Polling again does not close or remove twice.
    await f.poll();
    assert.deepEqual([closed(f).length, f.dropped.length], [1, 1]);
  } finally {
    f.close();
  }
});

test('the reply that a run returns is the end of the turn clipped to 16000 characters, and the list shows only its first 200', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    f.finish('甲'.repeat(20000));
    await f.poll();
    const run = f.runs.get(id);
    assert.equal(run.reply?.length, 16000);
    assert.ok(run.reply?.endsWith('…'));
    const [listed] = f.runs.list({}).runs;
    assert.equal('reply' in listed, false);
    assert.equal(listed.replyHead?.length, 200);
  } finally {
    f.close();
  }
});

test('a turn whose idle state shows a poll before its reply returns the reply', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    Object.assign(f.agent(), { status: 'done', stateSeq: f.agent().stateSeq + 1 });
    await f.poll();
    assert.equal(f.runs.get(id).state, 'running');
    f.rt.replies.a1 = [{ seq: 1, text: '晚到的结论' }];
    f.agent().replySeq = 1;
    await f.poll();
    assert.deepEqual([f.runs.get(id).state, f.runs.get(id).reply], ['done', '晚到的结论']);
  } finally {
    f.close();
  }
});

test('a turn that ends without a reply is done without one', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    Object.assign(f.agent(), { status: 'done', stateSeq: f.agent().stateSeq + 1 });
    await f.poll();
    await f.poll();
    assert.deepEqual([f.runs.get(id).state, 'reply' in f.runs.get(id)], ['done', false]);
  } finally {
    f.close();
  }
});

test('waiting for a run returns when it ends, or after the wait with what it is then', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    const early = await f.runs.wait(id, 20);
    assert.equal(early.state, 'running');
    const waiting = f.runs.wait(id, 5000);
    f.finish('好了');
    await f.poll();
    assert.deepEqual([(await waiting).state, (await waiting).reply], ['done', '好了']);
    // A run that ended answers at once, however long the wait.
    assert.equal((await f.runs.wait(id, 5000)).state, 'done');
  } finally {
    f.close();
  }
});

test('a run that does not end in its time fails with the timeout, closes the agent and removes the workspace; the default time is 15 minutes and a time over 4 hours is refused', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    assert.equal(stored(f).timeoutMs, 15 * 60000);
    f.advance(15 * 60000 - 1);
    await f.tick();
    assert.equal(f.runs.get(id).state, 'running');
    f.advance(1);
    await f.tick();
    assert.deepEqual(outcome(f, id), ['failed', 'timeout', '运行超过 15 分钟超时，已中止']);
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
    for (const timeoutSeconds of [0, 9, 14401, 1.5, '60'])
      await assert.rejects(
        f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', timeoutSeconds }),
        { code: 'invalid_request' },
        String(timeoutSeconds),
      );
    const short = await submit(f, { timeoutSeconds: 10 });
    assert.equal(stored(f, short.id).timeoutMs, 10000);
    const long = await submit(f, { timeoutSeconds: 14400 });
    assert.equal(stored(f, long.id).timeoutMs, 14400000);
  } finally {
    f.close();
  }
});

test('a run whose agent sits on a confirmation in its terminal for two polls fails as blocked, and one whose agent is gone from the list fails as exited, both closing what is left', async () => {
  const f = runFixture();
  try {
    const first = await submit(f);
    Object.assign(f.agent(), { status: 'blocked', stateSeq: f.agent().stateSeq + 1 });
    await f.poll();
    assert.equal(f.runs.get(first.id).state, 'running');
    await f.poll();
    assert.deepEqual(outcome(f, first.id), [
      'failed',
      'blocked',
      'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止',
    ]);
    assert.deepEqual(closed(f), ['a1']);
    const second = await submit(f);
    f.rt.agents = [];
    await f.poll();
    assert.deepEqual(outcome(f, second.id), ['failed', 'exited', 'Agent 会话意外退出']);
    assert.equal(f.dropped.length, 2);
  } finally {
    f.close();
  }
});

test('a blocked state that a later poll sees at another state sequence does not count yet, while a request that nobody can answer fails the run at once', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    Object.assign(f.agent(), { status: 'blocked', stateSeq: 5 });
    await f.poll();
    Object.assign(f.agent(), { status: 'blocked', stateSeq: 6 });
    await f.poll();
    assert.equal(f.runs.get(id).state, 'running');
    f.rt.requests.a1 = [
      { id: 1, kind: 'permission', toolName: 'Bash', inputPreview: 'rm -rf build', decisions: ['allow'] },
    ];
    Object.assign(f.agent(), { status: 'idle', stateSeq: 7, requestIds: [1] });
    await f.poll();
    assert.deepEqual(outcome(f, id).slice(0, 2), ['failed', 'blocked']);
    assert.deepEqual(closed(f), ['a1']);
  } finally {
    f.close();
  }
});

test('a run whose agent a poll misses keeps running while a fresh list cannot be read or still shows the agent, and fails as exited once a fresh list confirms that it is gone', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    f.rt.on.list = () => {
      throw coded('timed_out', '连接超时');
    };
    await f.poll([]);
    assert.equal(f.runs.get(id).state, 'running');
    await f.poll([]);
    assert.equal(f.runs.get(id).state, 'running');
    f.rt.agents = [];
    await f.poll([]);
    assert.deepEqual(outcome(f, id).slice(0, 2), ['failed', 'exited']);
  } finally {
    f.close();
  }
});

test('a run whose runtime counted its replies from 1 again returns the last reply up to the one that the agent reports', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    f.rt.replies.a1 = [1, 2, 3, 4, 5].map((seq) => ({ seq, text: `第 ${seq} 段` }));
    Object.assign(f.agent(), { status: 'working', stateSeq: f.agent().stateSeq + 1, replySeq: 5 });
    await f.poll();
    f.rt.replies.a1 = [
      { seq: 1, text: '先看了一下' },
      { seq: 2, text: '结论在这里' },
      { seq: 3, text: '下一轮才说的话' },
    ];
    Object.assign(f.agent(), { status: 'done', stateSeq: f.agent().stateSeq + 1, replySeq: 2 });
    await f.poll();
    assert.deepEqual([f.runs.get(id).state, f.runs.get(id).reply], ['done', '结论在这里']);
  } finally {
    f.close();
  }
});

test('a run whose agent cannot start fails with the reason and leaves nothing behind', async () => {
  const f = runFixture();
  try {
    f.fake.fail.launch = Error('客户端不认这个参数');
    const { id } = await submit(f);
    assert.deepEqual(outcome(f, id), ['failed', 'start_failed', 'Agent 启动失败：客户端不认这个参数']);
    assert.equal(f.dropped.length, 1);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'start'),
      false,
    );
    assert.deepEqual(await f.sessions.list(), []);
  } finally {
    f.close();
  }
});

test('a run whose workspace cannot be prepared fails as start_failed and starts no agent', async () => {
  const f = runFixture();
  try {
    f.fake.fail.prepare = Error('磁盘满了');
    const { id } = await submit(f);
    assert.deepEqual(outcome(f, id), ['failed', 'start_failed', 'Agent 启动失败：磁盘满了']);
    assert.equal(f.rt.calls.length, 0);
  } finally {
    f.close();
  }
});

test('a run whose prompt may not have reached the agent fails as start_failed, is not prompted again, and closes the agent', async () => {
  const f = runFixture();
  try {
    f.rt.stalled = ['a1'];
    const { id } = await submit(f);
    assert.deepEqual(outcome(f, id), ['failed', 'start_failed', '任务没有发给 Agent']);
    await f.tick();
    assert.deepEqual(prompts(f), ['按要求处理这一段']);
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
  } finally {
    f.close();
  }
});

test('a run whose prompt its session does not take fails as start_failed, closes the agent and removes the workspace', async () => {
  const f = runFixture();
  try {
    f.sessions.send = async () => {
      throw Error('数据库写不进去');
    };
    const { id } = await submit(f);
    assert.deepEqual(outcome(f, id), ['failed', 'start_failed', '任务没有发给 Agent：数据库写不进去']);
    await f.tick();
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
  } finally {
    f.close();
  }
});

test('a run whose agent waits on a confirmation when it gets the prompt fails as blocked once the polls see it stay there', async () => {
  const f = runFixture();
  try {
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', '它在等操作');
    };
    const { id } = await submit(f);
    assert.equal(f.runs.get(id).state, 'starting');
    Object.assign(f.agent(), { status: 'blocked', stateSeq: f.agent().stateSeq + 1 });
    await f.poll();
    await f.poll();
    assert.equal(f.runs.get(id).failure, 'blocked');
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
  } finally {
    f.close();
  }
});

test('a submission is refused with a code for a configuration that is gone, a machine that is not online, and fields that are not as they should be; nothing is recorded', async () => {
  const f = runFixture();
  try {
    const refused: [Record<string, unknown>, string][] = [
      [{ config: '不存在' }, 'config_not_found'],
      [{ config: 7 }, 'invalid_request'],
      [{ prompt: '  ' }, 'invalid_request'],
      [{ prompt: 5 }, 'invalid_request'],
      [{ prompt: 'x'.repeat(80001) }, 'invalid_request'],
      [{ label: 'x'.repeat(101) }, 'invalid_request'],
      [{ label: 3 }, 'invalid_request'],
    ];
    const attempt = (fields: Record<string, unknown> = {}) =>
      f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', ...fields });
    for (const [fields, code] of refused)
      await assert.rejects(attempt(fields), { code }, JSON.stringify(fields).slice(0, 60));
    f.rt.down = coded('client_offline', '机器离线');
    await assert.rejects(attempt(), { code: 'machine_offline' });
    f.rt.down = undefined;
    f.m.enabled = false;
    await assert.rejects(attempt(), { code: 'machine_offline' });
    assert.deepEqual(recorded(f), []);
    // The id of the configuration works as well as its name.
    f.m.enabled = true;
    const { id } = await submit(f, { config: f.config.id });
    assert.equal(stored(f, id).configName, f.config.name);
  } finally {
    f.close();
  }
});

test('the conversation of a run is read from the conversation, machine and directory that the run kept, also after the workspace is gone', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await assert.rejects(f.runs.conversation(id, 20), { code: 'no_conversation' });
    f.finish('好了');
    await f.poll();
    assert.equal(f.dropped.length, 1);
    const answer = await f.runs.conversation(id, 20);
    assert.deepEqual(answer, { id, entries: f.reading.answer.entries, incomplete: false });
    assert.deepEqual(f.transcripts[0], [
      'm',
      { kind: 'claude', sessionId: 'sess-a1', cwd: `/ws/none/api-run-${id}`, limit: 20 },
    ]);
    // The run's record keeps the conversation, so it outlives the session.
    assert.equal(stored(f).conversation, 'sess-a1');
    f.reading.answer = { found: false, entries: [], incomplete: false };
    await assert.rejects(f.runs.conversation(id, 20), { code: 'no_conversation' });
    f.reading.fail = coded('client_offline', '离线');
    await assert.rejects(f.runs.conversation(id, 20), { code: 'machine_offline' });
    await assert.rejects(f.runs.conversation('gone', 20), { code: 'run_not_found' });
    await assert.rejects(f.runs.conversation(id, 101), { code: 'invalid_request' });
  } finally {
    f.close();
  }
});

test('the conversation of a run can be read while it runs, and that of a failed run is kept when the agent had one', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    f.agent().session = 'sess-early';
    await f.poll();
    assert.equal((await f.runs.conversation(id, 5)).id, id);
    assert.equal(f.transcripts[0][1].sessionId, 'sess-early');
    f.advance(15 * 60000);
    await f.tick();
    assert.equal(f.runs.get(id).failure, 'timeout');
    assert.equal(stored(f).conversation, 'sess-early');
    assert.equal((await f.runs.conversation(id, 5)).id, id);
  } finally {
    f.close();
  }
});

test('the list shows the runs of the last 7 days, newest first, filtered by configuration and cut to a limit; older records are pruned by the next tick', async () => {
  const f = runFixture();
  try {
    f.store.data.agentConfigs.push({ ...f.config, id: 'c2', name: '另一套' });
    const old = await submit(f);
    f.finish('旧的');
    await f.poll();
    f.advance(3 * 24 * 3600000);
    const middle = await submit(f, { config: '另一套', timeoutSeconds: 14400 });
    f.advance(3 * 24 * 3600000);
    const fresh = await submit(f, { timeoutSeconds: 14400 });
    assert.deepEqual(
      f.runs.list({}).runs.map((r) => r.id),
      [fresh.id, middle.id, old.id],
    );
    assert.deepEqual(
      f.runs.list({ config: '另一套' }).runs.map((r) => r.id),
      [middle.id],
    );
    assert.deepEqual(
      f.runs.list({ limit: 1 }).runs.map((r) => r.id),
      [fresh.id],
    );
    // The old run ended 6 days ago; a day later it is more than 7 days old and goes, while the runs that are not over are never pruned.
    f.advance(24 * 3600000 + 1);
    await f.runs.tick();
    assert.deepEqual(
      recorded(f).map((r) => r.id),
      [fresh.id, middle.id],
    );
    await assert.rejects(async () => f.runs.get(old.id), { code: 'run_not_found' });
    assert.throws(() => f.runs.list({ limit: 0 }), { code: 'invalid_request' });
    assert.throws(() => f.runs.list({ limit: 201 }), { code: 'invalid_request' });
  } finally {
    f.close();
  }
});

test('a run that runs when the control plane restarts goes on, and ends with its reply; its prompt was given once', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.restart();
    assert.equal(f.runs.get(id).state, 'running');
    const waiting = f.runs.wait(id, 5000);
    f.finish('重启以后做完了');
    await f.poll();
    assert.deepEqual([(await waiting).state, (await waiting).reply], ['done', '重启以后做完了']);
    assert.deepEqual(prompts(f), ['按要求处理这一段']);
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
  } finally {
    f.close();
  }
});

test('a run that is done while the control plane restarts in the middle of closing its agent still has its agent closed and its workspace removed, and its conversation stays readable', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    // The close of the agent never answers: the control plane stops while it waits.
    let closing = false;
    f.rt.on.close = () => {
      closing = true;
      return new Promise(() => {});
    };
    f.finish('做完了');
    void f.poll();
    await until(() => closing);
    await f.restart();
    await f.tick();
    await f.poll();
    assert.deepEqual([f.runs.get(id).state, f.runs.get(id).reply], ['done', '做完了']);
    assert.deepEqual([f.rt.agents.length, f.dropped.length], [0, 1]);
    assert.equal(f.runs.holding('m', 'a1'), undefined);
    await f.runs.conversation(id, 5);
    assert.equal(f.transcripts[0][1].sessionId, 'sess-a1');
  } finally {
    f.close();
  }
});

test('a run that times out while its agent does not take the prompt, with a restart before its session closed, still has its agent closed and its workspace removed', async () => {
  const f = runFixture();
  try {
    // The prompt never answers, so that the session is busy with it when the run times out.
    let prompting = false;
    f.rt.on.prompt = () => {
      prompting = true;
      return new Promise(() => {});
    };
    const { id } = await f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', timeoutSeconds: 10 });
    await until(() => prompting);
    f.advance(10000);
    void f.runs.tick();
    await until(() => f.runs.get(id).state === 'failed');
    await f.restart();
    await f.tick();
    await f.poll();
    assert.deepEqual(outcome(f, id), ['failed', 'timeout', '运行超过 10 秒超时，已中止']);
    assert.deepEqual([f.rt.agents.length, f.dropped.length], [0, 1]);
    assert.equal(f.runs.holding('m', 'a1'), undefined);
    assert.deepEqual(prompts(f), ['按要求处理这一段']);
  } finally {
    f.close();
  }
});

test('a run whose start a restart cut short fails as interrupted, and its agent and workspace are released once the machine is reached', async () => {
  const f = runFixture();
  try {
    let claiming = false;
    f.rt.on.claim = () => {
      claiming = true;
      return new Promise(() => {});
    };
    const { id } = await f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段' });
    await until(() => claiming);
    f.advance(1000);
    // The machine is not reached when the control plane starts again: nothing is released until it is.
    f.rt.down = coded('client_offline', '离线');
    await f.restart();
    assert.deepEqual(outcome(f, id), ['failed', 'interrupted', 'Bridge 重启，这次运行中断了']);
    assert.equal(f.runs.get(id).endedAt, f.clock.now);
    await f.tick();
    assert.deepEqual([f.rt.agents.length, f.dropped.length], [1, 0]);
    f.rt.down = undefined;
    await f.tick();
    await f.poll();
    assert.deepEqual([f.rt.agents.length, f.dropped.length], [0, 1]);
    await f.tick();
    assert.equal(f.dropped.length, 1);
  } finally {
    f.close();
  }
});

test('the records of runs of the previous version: those that were not over fail as interrupted and their agents and workspaces are released once the machine is reached; the conversation of one that ended is still read', async () => {
  const f = runFixture();
  try {
    f.runs.stop();
    await f.sessions.stop();
    // The table as the previous version left it.
    const db = new DatabaseSync(f.database);
    db.exec('drop table api_runs');
    db.exec(`create table api_runs(id text primary key, config_id text not null, config_name text not null, label text,
      machine_id text not null, kind text not null, state text not null, started_at integer not null, ended_at integer,
      timeout_ms integer not null, reply text, failure text, reason text, agent text, agent_name text not null,
      workspace_id text not null, cwd text, session text, state_seq integer, reply_seq integer, leftover integer not null default 0)`);
    const insert =
      db.prepare(`insert into api_runs(id, config_id, config_name, machine_id, kind, state, started_at, ended_at,
      timeout_ms, reply, agent, agent_name, workspace_id, cwd, session, state_seq, reply_seq) values(?, ?, ?, 'm', 'claude', ?, ?, ?,
      900000, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const started = f.clock.now - 60000;
    insert.run(
      'old-running',
      f.config.id,
      f.config.name,
      'running',
      started,
      null,
      null,
      'a9',
      'api-run-old-runn',
      'api-run-old-running',
      '/ws/none/api-run-old-running',
      'sess-old-running',
      3,
      0,
    );
    insert.run(
      'old-done',
      f.config.id,
      f.config.name,
      'done',
      started,
      started + 1000,
      '早就做完了',
      null,
      'api-run-old-done',
      'api-run-old-done',
      '/ws/none/api-run-old-done',
      'sess-old-done',
      null,
      null,
    );
    db.close();
    f.rt.agents.push({ ref: 'a9', status: 'idle', claimed: true, requestIds: [], stateSeq: 4, labels: [] });
    // The machine is not reached when the control plane starts again: nothing is released until it is.
    f.rt.down = coded('client_offline', '离线');
    await f.restart();
    assert.deepEqual(outcome(f, 'old-running'), ['failed', 'interrupted', 'Bridge 重启，这次运行中断了']);
    assert.deepEqual([f.runs.get('old-done').state, f.runs.get('old-done').reply], ['done', '早就做完了']);
    assert.deepEqual(f.runs.holding('m', 'a9'), { kind: 'api-run', runId: 'old-running' });
    await f.tick();
    assert.deepEqual([closed(f), f.dropped.length], [[], 0]);
    f.rt.down = undefined;
    await f.tick();
    assert.deepEqual([closed(f), f.dropped.length], [['a9'], 1]);
    assert.equal(f.runs.holding('m', 'a9'), undefined);
    await f.tick();
    assert.deepEqual([closed(f).length, f.dropped.length], [1, 1]);
    await f.runs.conversation('old-done', 5);
    assert.equal(f.transcripts[0][1].sessionId, 'sess-old-done');
  } finally {
    f.close();
  }
});

test('a run holds its agent until it ends, so that the agent is not adopted or taken for another', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    assert.deepEqual(f.runs.holding('m', 'a1'), { kind: 'api-run', runId: id });
    assert.equal(f.runs.holding('m', 'a2'), undefined);
    f.finish('好了');
    await f.poll();
    assert.equal(f.runs.holding('m', 'a1'), undefined);
  } finally {
    f.close();
  }
});

test('the records are in the database, with the whole reply, and survive a restart; the state file holds none, and neither does any record keep the prompt', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f, { label: '分级' });
    f.finish('乙'.repeat(15000));
    await f.poll();
    await f.restart();
    const run = f.runs.get(id);
    assert.deepEqual([run.state, run.reply?.length, run.label], ['done', 15000, '分级']);
    assert.equal(f.runs.list({ config: f.config.name }).runs.length, 1);
    assert.equal('apiRuns' in f.store.data, false);
    assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes('乙'), false);
    const db = new DatabaseSync(f.database);
    const prompts = db.prepare("select count(*) as n from session_inputs where text like '%按要求%'").get() as {
      n: number;
    };
    db.close();
    assert.equal(prompts.n, 0);
  } finally {
    f.close();
  }
});
