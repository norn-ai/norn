import test from 'node:test';
import { Store } from '../server/storage.ts';
import type { Schedule } from './contracts.ts';
import {
  assert,
  bash,
  at,
  coded,
  cotLog,
  daily,
  later,
  refOf,
  notice,
  scheduleFixture,
  scheduleLogs,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';

// The schedules in mode into, which give their task to the agent of a Feishu topic. The runs of mode run, each a session of its own, are in
// schedule-runs-test.ts.

// What the card of run n of schedule s, called name, due at wall time time, shows: the schedule by its name and without its id, the run's
// number, when it was due, the schedule's time in words, and its task folded.
const runShown = (s: Schedule, name: string, n: number, phrase: string, time: string) => ({
  title: '定时任务执行',
  subtitle: undefined,
  template: 'wathet',
  summary: `定时任务执行：${name}`,
  body: [
    { fields: { 名称: name, 执行次数: `第 ${n} 次` } },
    { fields: { 时间: time, 周期: phrase } },
    { panel: '任务', task: s.task, open: false },
  ],
});
// A topic whose agent finished its first turn, so that it is free for what comes next.
async function freeTopic() {
  const f = scheduleFixture();
  await f.send({ messageId: 'om_1', content: 'one' });
  await f.settle();
  const t = f.store.data.topics[0];
  const ref = refOf(f, t);
  f.endTurn(ref, '好的');
  await f.commit();
  f.rt.calls.length = 0;
  f.api.length = 0;
  f.reacted.length = 0;
  f.replies.length = 0;
  return Object.assign(f, { t, ref });
}
test('at its time a schedule in mode into posts the card of the run into the thread of its topic and gives the task to the agent there, with the COT under the card and no reaction', async () => {
  const f = await freeTopic();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({
      ...daily,
      mode: 'into',
      topicId: f.t.id,
      cron: '*/5 * * * *',
      task: '回复当前时间',
      name: '报时',
    });
    // The agent has just finished a turn, so that it is still running and free when the run is due.
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '先做这个' });
    f.endTurn(f.ref, '好的');
    await f.commit();
    for (const sent of [f.rt.calls, f.api, f.reacted, f.replies]) sent.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    await f.settle();
    assert.deepEqual(f.prompts(f.ref), ['回复当前时间']);
    assert.deepEqual(
      f.replies.map(([app, chat, root, content]) => [app, chat, root, readScheduleCard(content.card)]),
      [['a', 'oc_1', 'om_1', runShown(s, '报时', 1, '每 5 分钟', '2026-11-06 10:05')]],
    );
    await f.commit();
    assert.deepEqual(f.reacted, []);
    // The COT of the run's turn opens under the card of the run, which the bot posted.
    const origins = cotLog(f)
      .filter((c) => c[0] === 'create')
      .map((c) => c[1]);
    assert.equal(origins.length, 1);
    assert.match(String(origins[0]), /^om_bot_/);
    assert.deepEqual(f.schedules.runs(s.id), [
      {
        due: at('2026-11-06T10:05:00+08:00'),
        at: at('2026-11-06T10:05:00+08:00'),
        outcome: 'started',
        n: 1,
        topicId: f.t.id,
      },
    ]);
    assert.equal(f.store.data.topics.length, 1);
    // The run's task is an input of the topic's task, so that what the agent replies to it reaches the thread.
    f.says(f.ref, '现在是 10:05');
    await f.commit();
    assert.deepEqual(
      f.replies.filter((r) => JSON.stringify(r[3]).includes('现在是 10:05')).map((r) => r[2]),
      ['om_1'],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into gives its task to an agent that is working as a message of a person to a working agent would be given: it is typed into the running turn at once, whose final reply the run gets, and the card is posted at its time', async () => {
  const f = await freeTopic();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: f.t.id, cron: '*/5 * * * *', task: '回复当前时间' });
    await f.send({ messageId: 'om_2', rootId: 'om_1', content: '先做这个' });
    f.replies.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    assert.equal(f.replies.length, 1);
    assert.deepEqual(f.prompts(f.ref).slice(1), ['回复当前时间']);
    f.at('2026-11-06T10:10:00+08:00');
    await f.tick();
    assert.equal(f.replies.length, 2);
    assert.deepEqual(f.prompts(f.ref).slice(1), ['回复当前时间', '回复当前时间']);
    // Both runs joined the turn of the person's message, so its final reply answers them too and reaches the thread once.
    f.endTurn(f.ref, '现在是 10:10');
    await f.commit();
    await f.commit();
    assert.equal(f.prompts(f.ref).length, 3, 'nothing is given again');
    assert.deepEqual(
      f.replies.filter((r) => JSON.stringify(r[3]).includes('现在是 10:10')).map((r) => r[2]),
      ['om_1'],
    );
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [
        ['started', 1, undefined],
        ['started', 2, undefined],
      ],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into skips a time while the session of its topic waits on its machine, and records that cause, not a confirmation', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *' });
    f.rt.down = coded('client_offline', '机器 machine-b 离线');
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.at('2026-11-06T10:00:30+08:00');
    await f.sessions.tick();
    await f.settle();
    assert.equal((await f.sessions.get(t.session!)).stuck, 'machine_offline');
    f.replies.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [['skipped', undefined, 'Agent 所在的机器还没有恢复，这一次没有发']],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into skips a time while its agent waits for a confirmation or is stuck in its terminal, records why and posts nothing in the thread, no notice to resend either', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    const ref = refOf(f, t);
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '*/5 * * * *' });
    const agent = f.agentOf(ref);
    f.rt.requests[ref] = [bash];
    f.rt.stream(agent.ref).open(bash.id);
    await f.commit();
    f.rt.calls.length = 0;
    f.replies.length = 0;
    f.api.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    assert.equal(f.prompts(ref).length, 0);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(f.api, []);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [['skipped', undefined, 'Agent 在等确认，这一次没有发']],
    );
    // An agent that is blocked in its terminal without a request is stuck, and skips the time the same way.
    f.rt.requests[ref] = [];
    f.rt.stream(agent.ref).withdraw(1);
    f.rt.stream(agent.ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    f.replies.length = 0;
    f.at('2026-11-06T10:10:00+08:00');
    await f.tick();
    assert.equal(f.prompts(ref).length, 0);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => r.outcome),
      ['skipped', 'skipped'],
    );
    // The schedule goes on: the next time, with the agent free again, runs.
    f.says(ref, '好了');
    f.endTurn(ref);
    await f.commit();
    f.at('2026-11-06T10:15:00+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)?.outcome, 'started');
    assert.deepEqual(f.prompts(ref), [daily.task]);
  } finally {
    f.close();
  }
});
test('a schedule in mode into whose topic takes no message any more skips the time and pauses, with a notice in the thread that calls the schedule by its name: a topic of before the projects that ended, or one that went with its binding, which leaves no thread to tell', async () => {
  const f = scheduleFixture();
  try {
    for (const id of ['om_1', 'om_2']) await f.send({ messageId: id, content: id });
    await f.settle();
    const [closed, unbound] = f.store.data.topics;
    f.at('2026-11-06T10:00:00+08:00');
    const a = f.schedules.add({ ...daily, mode: 'into', topicId: closed.id, cron: '*/5 * * * *', name: '日报' });
    // A topic of before the projects does not start again once it ended (see Lifecycle.restarts); one that does opens again for the run.
    await f.topics.lifecycle.end(closed, undefined, '话题结束了');
    delete closed.routed;
    f.replies.length = 0;
    f.rt.calls.length = 0;
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    const paused = notice('定时任务「日报」已暂停：该话题当前没有运行中的 Agent 会话');
    assert.deepEqual(
      f.replies.map((r) => [r[2], r[3]]),
      [['om_1', paused]],
    );
    assert.equal(closed.state, 'closed');
    assert.equal(f.prompts(refOf(f, unbound)).length, 0);
    assert.deepEqual(
      f.schedules.runs(a.id).map((r) => [r.outcome, r.reason]),
      [['skipped', '话题当前没有运行中的 Agent 会话，定时任务已暂停']],
    );
    assert.deepEqual(
      new Store(f.dir).data.schedules.map((s) => s.paused),
      [true],
    );
    // Removing the binding drops its topics; the schedule keeps its binding id and pauses at its next time, without a thread to tell.
    const c = f.schedules.add({ ...daily, mode: 'into', topicId: unbound.id, cron: '*/5 * * * *' });
    await f.topics.lifecycle.unbind('b');
    f.replies.length = 0;
    f.at('2026-11-06T10:10:00+08:00');
    await f.tick();
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.schedules.runs(c.id).map((r) => [r.outcome, r.reason]),
      [['skipped', '话题当前没有运行中的 Agent 会话，定时任务已暂停']],
    );
    assert.equal(f.store.data.schedules[1].paused, true);
    // Paused schedules do not run.
    f.at('2026-11-06T10:15:00+08:00');
    await f.tick();
    assert.deepEqual(
      f.store.data.schedules.map((s) => f.schedules.runs(s.id).length),
      [1, 1],
    );
  } finally {
    f.close();
  }
});
test('a schedule in mode into gives its run to a topic whose agent exited, or sat idle until the session layer closed it, as a message of a person would: the topic stays open, and the run brings the agent back on the conversation it recorded', async () => {
  for (const how of ['its process is gone', 'it sat idle']) {
    const f = scheduleFixture();
    try {
      f.fake.sessions.push('s-1');
      await f.send({ messageId: 'om_1', content: 'one' });
      await f.settle();
      const t = f.store.data.topics[0];
      const ref = refOf(f, t);
      f.rt.stream(ref).emit({ type: 'resume', resume: 's-1' });
      f.endTurn(ref, '好的');
      await f.commit();
      f.at('2026-11-06T10:00:00+08:00');
      const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '0 13 * * *', task: '回复当前时间' });
      if (how === 'its process is gone') {
        // As when the terminal of the agent was closed: the session waits for the next input.
        f.rt.stream(ref).exit();
        await f.commit();
      } else {
        // Past the idle time of a topic's agent (see idleExitMs) the session layer closes the agent.
        f.at('2026-11-06T11:00:00+08:00');
        await f.tick();
        await f.commit();
        assert.deepEqual(
          f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent),
          [ref],
          how,
        );
      }
      for (const sent of [f.rt.calls, f.replies, f.launched]) sent.length = 0;
      f.at('2026-11-06T13:00:00+08:00');
      await f.tick();
      assert.equal(t.state, 'open', how);
      assert.deepEqual(
        f.launched.map((l) => (l[1] as { resume?: string }).resume),
        ['s-1'],
        how,
      );
      assert.deepEqual(
        f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => [c[1].agent, c[1].text]),
        [['a2', '回复当前时间']],
        how,
      );
      assert.deepEqual(
        [f.schedules.runs(s.id).map((r) => [r.outcome, r.n]), f.store.data.schedules[0].paused],
        [[['started', 1]], false],
        how,
      );
      assert.deepEqual(
        f.replies.map(([app, chat, root, content]) => [app, chat, root, readScheduleCard(content.card)]),
        [['a', 'oc_1', 'om_1', runShown(s, '回复当前时间', 1, '每天 13:00', '2026-11-06 13:00')]],
        how,
      );
    } finally {
      f.close();
    }
  }
});
test('a weekly schedule in mode into whose topic aged out meanwhile opens the topic again at its time, as a message of a person would: the card of the run is posted in the thread, and the new agent gets the task on the conversation of the topic', async () => {
  const f = scheduleFixture();
  try {
    f.fake.sessions.push('s-1');
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    const ref = refOf(f, t);
    f.rt.stream(ref).emit({ type: 'resume', resume: 's-1' });
    f.endTurn(ref, '好的');
    await f.commit();
    // A weekly schedule into the topic, which was quiet for days, for every Monday.
    f.at('2026-11-12T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: t.id, cron: '0 10 * * 1', task: '写周报' });
    // A week without activity before its first time: the daily sweep closes the session of the topic and keeps its conversation.
    f.at('2026-11-14T09:00:00+08:00');
    await f.topics.lifecycle.sweep();
    assert.equal(t.state, 'closed');
    for (const sent of [f.rt.calls, f.replies, f.launched]) sent.length = 0;
    f.at('2026-11-16T10:00:00+08:00');
    await f.tick();
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(
      f.launched.map((l) => (l[1] as { resume?: string }).resume),
      ['s-1'],
    );
    assert.deepEqual(f.prompts(refOf(f, t)), ['写周报']);
    assert.deepEqual(
      [f.schedules.runs(s.id).map((r) => [r.outcome, r.n]), f.store.data.schedules[0].paused],
      [[['started', 1]], false],
    );
    assert.deepEqual(
      f.replies.map(([app, chat, root, content]) => [app, chat, root, readScheduleCard(content.card)]),
      [['a', 'oc_1', 'om_1', runShown(s, '写周报', 1, '每周一 10:00', '2026-11-16 10:00')]],
    );
  } finally {
    f.close();
  }
});
test('a schedule into a topic that aged out can be added and run now, as at its time; one that cannot start again is refused with the same words', async () => {
  const f = scheduleFixture();
  try {
    f.fake.sessions.push('s-1');
    for (const id of ['om_1', 'om_2']) await f.send({ messageId: id, content: id });
    await f.settle();
    const [aged, gone] = f.store.data.topics;
    const ref = refOf(f, aged);
    f.rt.stream(ref).emit({ type: 'resume', resume: 's-1' });
    f.endTurn(ref, '好的');
    await f.commit();
    f.at('2026-11-14T09:00:00+08:00');
    await f.topics.lifecycle.sweep();
    assert.equal(aged.state, 'closed');
    // The topic takes input again (the daily sweep only closed its session), so a schedule into it can be added and run now.
    const s = f.schedules.add({ ...daily, mode: 'into', topicId: aged.id, cron: '0 10 * * 1', task: '写周报' });
    for (const sent of [f.rt.calls, f.replies, f.launched]) sent.length = 0;
    await f.schedules.triggerNow(s.id);
    await f.settle();
    assert.equal(aged.state, 'open');
    assert.deepEqual(f.prompts(refOf(f, aged)), ['写周报']);
    // A topic of before the projects does not start again once it ended: both checks refuse it with the same words.
    const other = f.schedules.add({ ...daily, mode: 'into', topicId: gone.id, cron: '0 10 * * 1' });
    await f.topics.lifecycle.end(gone, undefined, '话题结束了');
    delete gone.routed;
    assert.throws(
      () => f.schedules.add({ ...daily, mode: 'into', topicId: gone.id }),
      /该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务/,
    );
    assert.throws(() => f.schedules.triggerNow(other.id), /该话题当前没有运行中的 Agent 会话/);
  } finally {
    f.close();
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
