import test from 'node:test';
import { Store } from '../store/core.ts';
import type { Schedule } from '../store/state.ts';
import {
  assert,
  at,
  cotLog,
  daily,
  later,
  notice,
  scheduleFixture,
  scheduleLogs,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';

// The schedules in mode into, which give their task to the agent of a Feishu topic. The runs of mode run, each a session of its own, are in
// schedule-runs-test.ts.

// The card of run n of schedule s, due at wall time time.
const runNotice = (s: Schedule, n: number, time: string) => {
  const text = `定时任务 ${s.id.slice(0, 8)} · 第 ${n} 次运行 · ${time}\n${s.task}`;
  return notice(text, text.replace(/\s+/g, ' '));
};
test('at its time a schedule in mode into posts the card of the run into the thread of its topic and gives the task to the agent there as a message of a person would, in the topic queue, with the COT under the card and no reaction, also while the agent works', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    delete t.cot;
    f.rt.calls.length = 0;
    f.api.length = 0;
    f.reacted.length = 0;
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *', task: '回复当前时间' });
    f.at('2026-11-06T10:05:00+08:00');
    // A message of a person that is still in the queue goes first.
    f.rt.on.prompt = async (params, run) => {
      await later(20);
      return run(params);
    };
    const sent = f.send({ messageId: 'om_2', rootId: 'om_1', content: '先做这个' });
    await f.schedules.tick();
    await sent;
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['先做这个', '回复当前时间'],
    );
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', runNotice(s, 1, '2026-11-06 10:05')]]);
    assert.deepEqual(
      f.reacted.map((r) => r[1]),
      ['om_2'],
    );
    assert.deepEqual(
      cotLog(f).filter((c) => c[0] === 'create'),
      [['create', 'om_2']],
    );
    assert.deepEqual(f.schedules.runs(s.id), [
      {
        due: at('2026-11-06T10:05:00+08:00'),
        at: at('2026-11-06T10:05:00+08:00'),
        outcome: 'started',
        n: 1,
        topicId: t.id,
      },
    ]);
    assert.equal(f.store.data.topics.length, 1);
    // Without an open COT, the COT of the run's turn answers its card.
    delete t.cot;
    f.at('2026-11-06T10:10:00+08:00');
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    await f.schedules.tick();
    assert.deepEqual(f.rt.calls, [
      ['list', {}],
      ['list', {}],
      ['prompt', { agent: 'a1', text: '回复当前时间' }],
    ]);
    assert.deepEqual(cotLog(f)[0], ['create', 'om_bot_2']);
    assert.equal(t.cot!.origin, 'om_bot_2');
    // A working agent gets the run like a person's message: its CLI queues it.
    f.rt.agents[0].status = 'working';
    f.at('2026-11-06T10:15:00+08:00');
    await f.schedules.tick();
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 2);
    assert.equal(f.replies.length, 2);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [
        ['started', 1, undefined],
        ['started', 2, undefined],
        ['started', 3, undefined],
      ],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into skips a time while its agent waits for a confirmation, records why and posts nothing in the thread, no notice to resend either', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    const t = f.store.data.topics[0];
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *' });
    f.rt.agents[0].status = 'blocked';
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    assert.equal(f.rt.calls.filter((c) => c[0] === 'prompt').length, 0);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.api, []);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [['skipped', undefined, 'Agent 在等确认，这一次没有发']],
    );
    // The schedule goes on: the next time, with the agent free again, runs.
    f.rt.agents[0].status = 'idle';
    f.at('2026-11-06T10:10:00+08:00');
    await f.schedules.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)?.outcome, 'started');
  } finally {
    f.close();
  }
});
test('a schedule in mode into whose topic has ended skips the time and pauses, with a notice in the thread: its agent is gone, the topic was closed before, or the topic went with its binding, which leaves no thread to tell', async () => {
  const f = scheduleFixture();
  try {
    for (const id of ['om_1', 'om_2', 'om_3']) await f.send({ messageId: id, content: id });
    const [gone, closed, unbound] = f.store.data.topics;
    f.at('2026-11-06T10:00:00+08:00');
    const [a, b] = [gone, closed].map((t) =>
      f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *' }),
    );
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    closed.state = 'closed';
    f.replies.length = 0;
    f.rt.calls.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    const paused = (s: { id: string }) =>
        notice(`定时任务 ${s.id.slice(0, 8)} 已暂停：该话题当前没有运行中的 Agent 会话`),
      thread = (root: string) => f.replies.filter((r) => r[2] === root).map((r) => r[3]);
    assert.deepEqual([thread('om_1'), thread('om_2'), f.replies.length], [[paused(a)], [paused(b)], 2]);
    assert.deepEqual([gone.state, closed.state], ['closed', 'closed']);
    assert.deepEqual(f.rt.calls, [['list', {}]]);
    assert.deepEqual(
      [a, b].map((s) => f.schedules.runs(s.id).map((r) => [r.outcome, r.reason])),
      [
        [['skipped', '话题当前没有运行中的 Agent 会话，定时任务已暂停']],
        [['skipped', '话题当前没有运行中的 Agent 会话，定时任务已暂停']],
      ],
    );
    assert.deepEqual(
      new Store(f.dir).data.schedules.map((s) => s.paused),
      [true, true],
    );
    // Removing the binding drops its topics; the schedule keeps its binding id and pauses at its next time, without a thread to tell.
    const c = f.schedules.add({ ...daily, mode: 'into', topicId: unbound.id, cron: '*/5 * * * *' });
    await f.topics.lifecycle.unbind('b');
    f.replies.length = 0;
    f.at('2026-11-06T10:10:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.schedules.runs(c.id).map((r) => [r.outcome, r.reason]),
      [['skipped', '话题当前没有运行中的 Agent 会话，定时任务已暂停']],
    );
    assert.equal(f.store.data.schedules[2].paused, true);
    // Paused schedules do not run.
    f.at('2026-11-06T10:15:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.store.data.schedules.map((s) => f.schedules.runs(s.id).length),
      [1, 1, 1],
    );
    assert.deepEqual(
      scheduleLogs(f)
        .filter((l) => /暂停/.test(l[1]))
        .map((l) => l[1].replace(/[0-9a-f]{8}/g, '<id>')),
      [
        '个人助手：定时任务 <id> 所在的话题没有运行中的 Agent 会话，已暂停',
        '个人助手：定时任务 <id> 所在的话题没有运行中的 Agent 会话，已暂停',
        '个人助手：定时任务 <id> 所在的话题没有运行中的 Agent 会话，已暂停',
      ],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into gives its run to a topic whose agent exited idle as a message of a person would: the run brings the agent back in the session it recorded, also when it comes while the agent is being closed', async () => {
  for (const during of [false, true]) {
    const f = scheduleFixture();
    try {
      withProjects(f, webapp);
      f.b.defaultProjectId = 'g';
      f.fake.sessions.push('s-1');
      await f.send({ messageId: 'om_1', content: 'one' });
      const t = f.store.data.topics[0];
      Object.assign(f.rt.agents[0], { session: 's-1', status: 'done', stateSeq: 2 });
      await f.topics.sync(f.m, f.rt.agents);
      for (const sent of [f.rt.calls, f.replies, f.launched]) sent.length = 0;
      const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '0 13 * * *', task: '回复当前时间' });
      let ticked: Promise<unknown> | undefined;
      if (during)
        f.rt.on.close = async (params, run) => {
          ticked = f.schedules.tick();
          await null;
          return run(params);
        };
      f.at(during ? '2026-11-06T13:00:00+08:00' : '2026-11-06T10:00:00+08:00');
      await f.topics.sync(f.m, f.rt.agents);
      if (!during) {
        assert.equal(t.state, 'closed');
        f.at('2026-11-06T13:00:00+08:00');
        await f.schedules.tick();
      }
      await ticked;
      assert.deepEqual(
        [t.state, t.agent, f.launched.map((l) => (l[1] as { resume?: string }).resume)],
        ['ready', 'a2', ['s-1']],
        String(during),
      );
      assert.deepEqual(
        f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => [c[1].agent, c[1].text]),
        [['a2', '回复当前时间']],
      );
      assert.deepEqual(
        [f.schedules.runs(s.id).map((r) => [r.outcome, r.n]), f.store.data.schedules[0].paused],
        [[['started', 1]], false],
      );
      assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', runNotice(s, 1, '2026-11-06 13:00')]]);
    } finally {
      f.close();
    }
  }
});
test('a schedule in mode new whose binding was removed skips the time and pauses', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T08:00:00+08:00');
    const s = f.schedules.add(daily);
    f.store.data.bindings = [];
    f.at('2026-11-06T09:00:00+08:00');
    await f.schedules.tick();
    assert.deepEqual([f.posted, f.rt.calls], [[], []]);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.reason]),
      [['skipped', '会话绑定已移除，定时任务已暂停']],
    );
    assert.equal(f.store.data.schedules[0].paused, true);
  } finally {
    f.close();
  }
});
