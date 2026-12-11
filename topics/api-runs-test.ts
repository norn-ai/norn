import test from 'node:test';
import { Store } from '../store/core.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ApiRuns } from './api-runs.ts';
import { ApiRunRecords } from './api-run-records.ts';
import { assert, coded, topicFixture } from '../testing/fixtures.ts';
import type { ClientApi } from '../machines/link.ts';
import type { ApiRun } from '../store/state.ts';

// A run through the interface over a topic fixture: the configuration of the fixture is the one for the interface only, with its own clock.
// f.runs.waiting counts nothing; f.transcripts records every read of a conversation, and f.transcript is what such a read answers.
function runFixture(options: Parameters<typeof topicFixture>[0] = {}) {
  const clock = { now: Date.parse('2026-12-09T09:00:00+08:00') };
  const f = topicFixture({
    ...options,
    config: { apiOnly: true, permissionMode: 'dontAsk', ...options.config },
    now: () => clock.now,
  });
  const transcripts: [string, ClientApi['readTranscript']['params']][] = [];
  const reading = {
    answer: { found: true, entries: [{ from: 'owner', text: '你好', truncated: false }], incomplete: false } as Awaited<
      ReturnType<ConstructorParameters<typeof ApiRuns>[1]['readTranscript']>
    >,
    fail: undefined as Error | undefined,
  };
  const records = new ApiRunRecords(':memory:');
  const make = (store: Store, kept = records) =>
    new ApiRuns(store, {
      records: kept,
      runtime: f.topics.runtime,
      prepareWorkspace: f.topics.prepareWorkspace,
      removeWorkspace: f.topics.removeWorkspace,
      prepareLaunch: f.topics.prepareLaunch,
      placeSkills: f.topics.placeSkills,
      machine: f.topics.machine,
      online: f.topics.online,
      readTranscript: async (m, params) => {
        transcripts.push([m.id, params]);
        if (reading.fail) throw reading.fail;
        return reading.answer;
      },
      now: () => clock.now,
    });
  const runs = make(f.store);
  return Object.assign(f, {
    runs,
    records,
    make,
    clock,
    transcripts,
    reading,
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
    poll: () => runs.sync(f.m, f.rt.agents),
  });
}
const submit = (f: ReturnType<typeof runFixture>, body: Record<string, unknown> = {}) =>
  f.runs.submit({ config: f.config.name, prompt: '按要求处理这一段', ...body });
const closed = (f: ReturnType<typeof runFixture>) => f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent);
const stored = (f: ReturnType<typeof runFixture>, id?: string): ApiRun =>
  f.records.find(id ?? f.runs.list({}).runs.at(-1)!.id)!;
const recorded = (f: ReturnType<typeof runFixture>) => f.runs.list({ limit: 200 }).runs;

test('a run starts a fresh agent of the named configuration in a temporary workspace without a project, gives it the prompt, and follows it to the end of its turn: the final reply is the result, the agent is closed and the workspace is removed', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f, { label: '分级', timeoutSeconds: 120 });
    await f.runs.started(id);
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
    await f.runs.started(id);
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

test('waiting for a run returns when it ends, or after the wait with what it is then', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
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
    await f.runs.started(id);
    assert.equal(stored(f).timeoutMs, 15 * 60000);
    f.advance(15 * 60000 - 1);
    await f.runs.tick();
    assert.equal(f.runs.get(id).state, 'running');
    f.advance(1);
    await f.runs.tick();
    assert.deepEqual(
      [f.runs.get(id).state, f.runs.get(id).failure, f.runs.get(id).reason],
      ['failed', 'timeout', '运行超过 15 分钟超时，已中止'],
    );
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
    for (const timeoutSeconds of [0, 9, 14401, 1.5, '60'])
      await assert.rejects(submit(f, { timeoutSeconds }), { code: 'invalid_request' }, String(timeoutSeconds));
    const short = await submit(f, { timeoutSeconds: 10 });
    assert.equal(stored(f, short.id).timeoutMs, 10000);
    const long = await submit(f, { timeoutSeconds: 14400 });
    assert.equal(stored(f, long.id).timeoutMs, 14400000);
  } finally {
    f.close();
  }
});

test('a run whose agent waits for an answer for two polls fails as blocked, and one whose agent is gone from the list fails as exited, both closing what is left', async () => {
  const f = runFixture();
  try {
    const first = await submit(f);
    await f.runs.started(first.id);
    f.agent().status = 'blocked';
    await f.poll();
    assert.equal(f.runs.get(first.id).state, 'running');
    await f.poll();
    assert.deepEqual(
      [f.runs.get(first.id).failure, f.runs.get(first.id).reason],
      ['blocked', 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止'],
    );
    assert.deepEqual(closed(f), ['a1']);
    const second = await submit(f);
    await f.runs.started(second.id);
    f.rt.agents = [];
    await f.poll();
    assert.deepEqual([f.runs.get(second.id).failure, f.runs.get(second.id).reason], ['exited', 'Agent 会话意外退出']);
    assert.equal(f.dropped.length, 2);
  } finally {
    f.close();
  }
});

test('a wait that a later poll sees at another state sequence starts over, so a run fails as blocked only once two polls in a row see the same wait; a request that nobody answers is such a wait too', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    Object.assign(f.agent(), { status: 'blocked', stateSeq: 5 });
    await f.poll();
    Object.assign(f.agent(), { status: 'blocked', stateSeq: 6 });
    await f.poll();
    Object.assign(f.agent(), { status: 'idle', stateSeq: 7, requestIds: [1] });
    await f.poll();
    assert.equal(f.runs.get(id).state, 'running');
    await f.poll();
    assert.deepEqual([f.runs.get(id).state, f.runs.get(id).failure], ['failed', 'blocked']);
  } finally {
    f.close();
  }
});

test('a run whose agent a poll misses keeps running while a fresh list cannot be read or still shows the agent, and fails as exited once a fresh list confirms that it is gone', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    f.rt.on.list = () => {
      throw coded('timed_out', '连接超时');
    };
    await f.runs.sync(f.m, []);
    assert.equal(f.runs.get(id).state, 'running');
    await f.runs.sync(f.m, []);
    assert.equal(f.runs.get(id).state, 'running');
    f.rt.agents = [];
    await f.runs.sync(f.m, []);
    assert.deepEqual([f.runs.get(id).state, f.runs.get(id).failure], ['failed', 'exited']);
  } finally {
    f.close();
  }
});

test('a run whose runtime counted its replies from 1 again, as herdr does after a restart, returns the last reply up to the one that the agent reports', async () => {
  const f = runFixture();
  try {
    f.rt.on.prompt = async (params, run) => ({ ...((await run(params)) as object), replySeq: 5 });
    const { id } = await submit(f);
    await f.runs.started(id);
    f.rt.replies['a1'] = [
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
    await f.runs.started(id);
    assert.deepEqual(
      [f.runs.get(id).state, f.runs.get(id).failure, f.runs.get(id).reason],
      ['failed', 'start_failed', 'Agent 启动失败：客户端不认这个参数'],
    );
    assert.equal(f.dropped.length, 1);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'start'),
      false,
    );
  } finally {
    f.close();
  }
});

test('a run whose prompt cannot be given fails as start_failed and closes the agent', async () => {
  const f = runFixture();
  try {
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', '它在等操作');
    };
    const { id } = await submit(f);
    await f.runs.started(id);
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
    for (const [fields, code] of refused)
      await assert.rejects(submit(f, fields), { code }, JSON.stringify(fields).slice(0, 60));
    f.rt.down = coded('client_offline', '机器离线');
    await assert.rejects(submit(f), { code: 'machine_offline' });
    f.rt.down = undefined;
    f.m.enabled = false;
    await assert.rejects(submit(f), { code: 'machine_offline' });
    assert.deepEqual(recorded(f), []);
    // The id of the configuration works as well as its name.
    f.m.enabled = true;
    const { id } = await submit(f, { config: f.config.id });
    assert.equal(stored(f, id).configName, f.config.name);
  } finally {
    f.close();
  }
});

test('the conversation of a run is read from the session, machine and directory that the record kept, also after the workspace is gone', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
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

test('the session of a failed run is kept when the agent had one, so its conversation can be read', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    f.agent().session = 'sess-early';
    await f.poll();
    f.advance(15 * 60000);
    await f.runs.tick();
    assert.equal(stored(f).session, 'sess-early');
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
    await f.runs.started(old.id);
    f.finish('旧的');
    await f.poll();
    f.advance(3 * 24 * 3600000);
    const middle = await submit(f, { config: '另一套' });
    await f.runs.started(middle.id);
    f.advance(3 * 24 * 3600000);
    const fresh = await submit(f);
    await f.runs.started(fresh.id);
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

test('when the control plane restarts, runs that were starting or running fail as interrupted, and their agents and workspaces are released once the machine is reached', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    f.advance(1000);
    const again = f.make(new Store(f.dir));
    const [run] = again.list({}).runs;
    assert.deepEqual(
      [run.state, run.failure, run.reason, run.endedAt],
      ['failed', 'interrupted', 'Bridge 重启，这次运行中断了', f.clock.now],
    );
    // The machine is not reached yet: nothing is closed until a tick finds it online.
    assert.deepEqual([closed(f), f.dropped.length], [[], 0]);
    f.rt.down = coded('client_offline', '离线');
    await again.tick();
    assert.deepEqual([closed(f), f.dropped.length], [[], 0]);
    f.rt.down = undefined;
    await again.tick();
    assert.deepEqual([closed(f), f.dropped.length], [['a1'], 1]);
    // Released once: the next tick does nothing more.
    await again.tick();
    assert.deepEqual([closed(f).length, f.dropped.length], [1, 1]);
  } finally {
    f.close();
  }
});

test('a run that was waited on when the control plane restarted is answered as failed', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    const again = f.make(new Store(f.dir));
    assert.equal((await again.wait(id, 10)).failure, 'interrupted');
  } finally {
    f.close();
  }
});

test('a run holds its agent until it ends, so that the agent is not adopted or taken for another', async () => {
  const f = runFixture();
  try {
    const { id } = await submit(f);
    await f.runs.started(id);
    assert.deepEqual(f.runs.holding('m', 'a1'), { kind: 'api-run', runId: id });
    assert.equal(f.runs.holding('m', 'a2'), undefined);
    f.finish('好了');
    await f.poll();
    assert.equal(f.runs.holding('m', 'a1'), undefined);
  } finally {
    f.close();
  }
});

test('the records are in the database, with the whole reply, and survive a new ApiRuns over the same file; the state file holds none', async () => {
  const f = runFixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runs-'));
  try {
    const file = path.join(dir, 'tasks.db');
    const records = new ApiRunRecords(file);
    const runs = f.make(f.store, records);
    const { id } = await runs.submit({ config: f.config.name, prompt: '按要求处理这一段', label: '分级' });
    await runs.started(id);
    f.finish('乙'.repeat(15000));
    await runs.sync(f.m, f.rt.agents);
    const again = f.make(f.store, new ApiRunRecords(file));
    const run = again.get(id);
    assert.deepEqual([run.state, run.reply?.length, run.label], ['done', 15000, '分级']);
    assert.equal(again.list({ config: f.config.name }).runs.length, 1);
    assert.equal('apiRuns' in f.store.data, false);
    assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes('乙'), false);
  } finally {
    fs.rmSync(dir, { recursive: true });
    f.close();
  }
});
