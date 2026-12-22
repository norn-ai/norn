import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { when } from './cron.ts';
import { Schedules, isMode } from './schedules.ts';
import {
  assert,
  at,
  coded,
  daily,
  type DepsOf,
  later,
  loose,
  route,
  scheduleFixture,
  scheduleLogs,
} from '../testing/fixtures.ts';
test('only the two names of the modes of a schedule, as strings, are modes: not a list that prints as one, nor a name that every object has', () => {
  for (const mode of ['run', 'into']) assert.equal(isMode(mode), true, mode);
  for (const mode of [
    'new',
    ['run'],
    ['into'],
    [['run']],
    { toString: () => 'run' },
    'constructor',
    'toString',
    '__proto__',
    'RUN',
    '',
    ' run',
    null,
    undefined,
    1,
  ])
    assert.equal(isMode(mode), false, String(mode));
});
test('a schedule is added on a binding with a cron expression, a time zone and a task, to run standalone or to prompt one topic of the binding; what is invalid is refused, and list, runs, update, pause, resume and remove work on the stored schedules', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: 'one' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.at('2026-11-06T10:00:00+08:00');
    const now = at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({
      bindingId: 'b',
      mode: 'run',
      cron: ' 30  9 * * 1-5 ',
      timeZone: 'asia/shanghai',
      task: ' 总结昨天的提交\n',
      createdBy: { topicId: t.id, openId: 'ou_user', name: 'x' },
    });
    assert.deepEqual(s, {
      id: s.id,
      bindingId: 'b',
      mode: 'run',
      cron: '30 9 * * 1-5',
      timeZone: 'Asia/Shanghai',
      task: '总结昨天的提交',
      paused: false,
      createdBy: { topicId: t.id, openId: 'ou_user' },
      createdAt: now,
      handledUntil: now,
      count: 0,
      runs: [],
    });
    assert.deepEqual(new Store(f.dir).data.schedules, [s]);
    s.task = 'changed';
    assert.equal(f.store.data.schedules[0].task, '总结昨天的提交');
    const into = f.schedules.add({
      bindingId: 'b',
      mode: 'into',
      topicId: t.id,
      cron: '0 18 * * *',
      timeZone: 'UTC',
      task: '看一下',
      createdBy: {},
    });
    assert.deepEqual([into.mode, into.topicId, into.createdBy], ['into', t.id, {}]);
    for (const [fields, error] of [
      [{ bindingId: 'x' }, /会话绑定不存在/],
      [{ mode: 'loop' }, /模式无效/],
      [{ mode: 'new' }, /模式无效/],
      [{ mode: 'into' }, /话题不存在/],
      [{ mode: 'into', topicId: 'missing' }, /话题不存在/],
      [{ cron: '* * *' }, /5 个字段/],
      [{ cron: '0 0 31 2 *' }, /不会再运行/],
      [{ timeZone: 'Mars/Base' }, /时区无效/],
      [{ timeZone: undefined }, /时区无效/],
      [{ task: '  ' }, /任务文字/],
      [{ task: 'x'.repeat(16001) }, /任务文字/],
      [{ task: 3 }, /任务文字/],
    ])
      assert.throws(() => f.schedules.add({ ...daily, ...fields }), error, JSON.stringify(fields).slice(0, 60));
    assert.equal(f.store.data.schedules.length, 2);
    // A topic of another binding cannot be prompted.
    f.store.data.bindings.push({ ...route, id: 'b2', chatId: 'oc_2' });
    assert.throws(() => f.schedules.add({ ...daily, bindingId: 'b2', mode: 'into', topicId: t.id }), /话题不存在/);
    const { runs, ...listed } = s;
    assert.deepEqual(f.schedules.list(), [
      { ...listed, task: '总结昨天的提交', next: at('2026-11-09T09:30:00+08:00') },
      { ...(({ runs, ...x }) => x)(into), next: at('2026-11-06T18:00:00Z') },
    ]);
    assert.deepEqual(f.schedules.list('b2'), []);
    assert.deepEqual(f.schedules.runs(s.id), []);
    // An update checks what changes like add; the times after it count from now.
    f.at('2026-11-06T11:00:00+08:00');
    assert.throws(() => f.schedules.update(s.id, { cron: '61 * * * *' }), /分钟/);
    assert.throws(() => f.schedules.update(s.id, { task: '' }), /任务文字/);
    assert.equal(f.store.data.schedules[0].cron, '30 9 * * 1-5');
    const updated = f.schedules.update(s.id, { cron: '0 18 * * *', mode: 'into', bindingId: 'b2' });
    assert.deepEqual(
      [updated.cron, updated.timeZone, updated.task, updated.mode, updated.bindingId, updated.handledUntil],
      ['0 18 * * *', 'Asia/Shanghai', '总结昨天的提交', 'run', 'b', at('2026-11-06T11:00:00+08:00')],
    );
    assert.equal(f.schedules.update(s.id, { task: '新的任务', timeZone: 'UTC' }).task, '新的任务');
    assert.equal(new Store(f.dir).data.schedules[0].timeZone, 'UTC');
    assert.deepEqual([f.schedules.pause(s.id).paused, f.schedules.list()[0].next], [true, null]);
    f.at('2026-11-06T12:00:00+08:00');
    const resumed = f.schedules.resume(s.id);
    assert.deepEqual([resumed.paused, resumed.handledUntil], [false, at('2026-11-06T12:00:00+08:00')]);
    f.schedules.remove(into.id);
    assert.deepEqual(
      f.store.data.schedules.map((x) => x.id),
      [s.id],
    );
    assert.deepEqual(
      new Store(f.dir).data.schedules.map((x) => x.id),
      [s.id],
    );
    for (const call of [
      () => f.schedules.runs('x'),
      () => f.schedules.update('x', {}),
      () => f.schedules.pause('x'),
      () => f.schedules.resume('x'),
      () => f.schedules.remove('x'),
    ])
      assert.throws(call, /定时任务不存在/);
    assert.deepEqual(
      scheduleLogs(f).map((l) => l[1].replace(/[0-9a-f]{8}/g, '<id>')),
      [
        '个人助手：已添加定时任务 <id>（30 9 * * 1-5，Asia/Shanghai，独立运行）',
        '个人助手：已添加定时任务 <id>（0 18 * * *，UTC，发进话题）',
        '个人助手：定时任务 <id> 已修改（0 18 * * *，Asia/Shanghai）',
        '个人助手：定时任务 <id> 已修改（0 18 * * *，UTC）',
        '个人助手：定时任务 <id> 已暂停',
        '个人助手：定时任务 <id> 已恢复',
        '个人助手：定时任务 <id> 已删除',
      ],
    );
  } finally {
    f.close();
  }
});
test('a schedule keeps the name that it was given, checked like its other fields, and an update can change it; one made without a name, or stored before names, has none and is not given one', () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const named = f.schedules.add({ ...daily, name: ' 每日提交总结 ' });
    assert.equal(named.name, '每日提交总结');
    const message = f.schedules.add({
      bindingId: 'b',
      mode: 'run',
      trigger: 'message',
      task: '看一下告警',
      name: '告警处理',
    });
    assert.equal(message.name, '告警处理');
    for (const [name, error] of [
      ['', /名称不能为空/],
      ['长'.repeat(21), /名称最多 20 个字/],
      ['站会\n提醒', /名称只能写一行/],
    ] satisfies [string, RegExp][]) {
      assert.throws(() => f.schedules.add({ ...daily, name }), error, name);
      assert.throws(() => f.schedules.update(named.id, { name, task: '不会改' }), error, name);
      assert.throws(() => f.schedules.update(message.id, { name, task: '不会改' }), error, name);
    }
    assert.deepEqual(
      f.store.data.schedules.map((s) => [s.name, s.task]),
      [
        ['每日提交总结', '总结昨天的提交'],
        ['告警处理', '看一下告警'],
      ],
    );
    assert.equal(f.schedules.update(named.id, { name: '工作日提交总结' }).name, '工作日提交总结');
    assert.equal(f.schedules.update(message.id, { name: '告警分诊' }).name, '告警分诊');
    // An update without a name keeps the one the schedule has.
    assert.equal(f.schedules.update(named.id, { task: '新的任务' }).name, '工作日提交总结');
    const unnamed = f.schedules.add(daily);
    assert.equal(Object.hasOwn(unnamed, 'name'), false);
    // A record without a name, like those stored before names, reads as it is, with no name made up for it.
    const stored = new Store(f.dir).data.schedules;
    assert.deepEqual(
      stored.map((s) => s.name),
      ['工作日提交总结', '告警分诊', undefined],
    );
    assert.deepEqual(
      f.schedules.consoleList().map((s) => s.name),
      ['工作日提交总结', '告警分诊', undefined],
    );
  } finally {
    f.close();
  }
});
test('Schedules.consoleList maps schedules for the console and yields next null when a stored schedule has an invalid time zone', () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T08:00:00+08:00');
    const good = f.schedules.add(daily);
    const broken = f.schedules.add(daily);
    f.store.data.schedules.find((x) => x.id === broken.id)!.timeZone = 'Mars/Base';
    const items = f.schedules.consoleList();
    assert.equal(items.length, 2);
    assert.equal(items[0].id, good.id);
    assert.equal(items[0].phrase, '每天 09:00');
    assert.equal(items[0].next, at('2026-11-06T09:00:00+08:00'));
    assert.equal(items[0].active, false);
    assert.equal(items[1].id, broken.id);
    assert.equal(items[1].phrase, broken.cron);
    assert.equal(items[1].next, null);
  } finally {
    f.close();
  }
});
test('after Bridge was down, a schedule runs only its latest missed time, and only when that is at most 2 hours late; the earlier times are recorded as missed, once', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T08:30:00+08:00');
    const hourly = f.schedules.add({ ...daily, cron: '0 * * * *' }),
      s = f.schedules.add(daily);
    // Down from 08:30 to 11:00: 09:00 and 10:00 were missed, 11:00 is on time.
    f.at('2026-11-06T11:00:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.schedules
        .runs(hourly.id)
        .map(({ due, last, outcome, reason }) => [
          when(due, 'Asia/Shanghai'),
          last && when(last, 'Asia/Shanghai'),
          outcome,
          reason,
        ]),
      [
        ['2026-11-06 09:00', '2026-11-06 10:00', 'missed', 'Bridge 当时没有运行'],
        ['2026-11-06 11:00', undefined, 'running', undefined],
      ],
    );
    // The daily one is exactly 2 hours late, and runs.
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [when(r.due, 'Asia/Shanghai'), r.outcome]),
      [['2026-11-06 09:00', 'running']],
    );
    // Down from 11:00 to 11:30 two days later: the previous active runs time out first, then the latest 09:00 is 2.5 hours late and missed.
    f.at('2026-11-08T11:30:00+08:00');
    await f.schedules.tick();
    await f.schedules.tick();
    assert.deepEqual(
      f.schedules
        .runs(s.id)
        .slice(1)
        .map(({ due, last, outcome }) => [when(due, 'Asia/Shanghai'), when(last!, 'Asia/Shanghai'), outcome]),
      [['2026-11-07 09:00', '2026-11-08 09:00', 'missed']],
    );
    assert.deepEqual(
      f.schedules
        .runs(hourly.id)
        .slice(2)
        .map(({ due, last, outcome }) => [when(due, 'Asia/Shanghai'), last && when(last, 'Asia/Shanghai'), outcome]),
      [
        ['2026-11-06 12:00', '2026-11-08 10:00', 'missed'],
        ['2026-11-08 11:00', undefined, 'running'],
      ],
    );
    // Topic-less runs post nothing to the group chat; the two runs that timed out are told to the owner of the app, in a direct chat.
    assert.deepEqual(
      f.posted.map(([, to]) => to),
      ['ou_user', 'ou_user'],
    );
    // One missed time alone has no last.
    f.at('2026-11-09T11:01:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(f.schedules.runs(s.id).at(-1), {
      due: at('2026-11-09T09:00:00+08:00'),
      at: at('2026-11-09T11:01:00+08:00'),
      outcome: 'missed',
      reason: 'Bridge 当时没有运行',
    });
  } finally {
    f.close();
  }
});
test('a paused schedule does not run, and resuming it counts its times from then on without making up for the pause', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.schedules.pause(s.id);
    f.at('2026-11-06T10:20:00+08:00');
    await f.schedules.tick();
    f.at('2026-11-06T10:21:00+08:00');
    f.schedules.resume(s.id);
    await f.schedules.tick();
    assert.deepEqual([f.posted, f.schedules.runs(s.id)], [[], []]);
    f.at('2026-11-06T10:25:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [when(r.due, 'Asia/Shanghai'), r.outcome]),
      [['2026-11-06 10:25', 'running']],
    );
  } finally {
    f.close();
  }
});
test('a run that cannot start its agent is recorded as failed and logged; the next time runs again', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'agent target pane w1:p1 has no live terminal');
    };
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    assert.equal(f.store.data.topics.length, 0);
    f.rt.on.start = undefined;
    f.at('2026-11-06T10:10:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [
        ['failed', 1, 'Agent 启动失败：agent target pane w1:p1 has no live terminal'],
        ['running', 2, undefined],
      ],
    );
  } finally {
    f.close();
  }
});
test('a stored schedule whose time cannot be read is paused with a log line, and the others still run', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const broken = f.schedules.add(daily),
      s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.store.data.schedules[0].timeZone = 'Mars/Base';
    f.at('2026-11-06T10:05:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.store.data.schedules.map((x) => x.paused),
      [true, false],
    );
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => r.outcome),
      ['running'],
    );
    const errLog = scheduleLogs(f).find((l) => l[0] === 'error');
    assert.ok(errLog);
    assert.match(errLog![1], new RegExp(`^个人助手：定时任务 ${broken.id.slice(0, 8)} 的时间无法计算，已暂停：`));
  } finally {
    f.close();
  }
});
test('a time that waits behind a slow run of its schedule does not run once the schedule is paused or removed meanwhile', async () => {
  for (const change of ['pause', 'remove'] as const) {
    const f = scheduleFixture();
    try {
      f.at('2026-11-06T10:00:00+08:00');
      const s = f.schedules.add({ ...daily, cron: '* * * * *' });
      let release!: () => void;
      f.rt.on.start = (params, run) =>
        new Promise((r) => {
          release = () => r(run(params));
        });
      f.at('2026-11-06T10:01:00+08:00');
      const first = f.schedules.tick();
      await later(10);
      f.at('2026-11-06T10:02:00+08:00');
      const second = f.schedules.tick();
      await later(10);
      const runs = f.schedules.runs(s.id);
      f.schedules[change](s.id);
      release();
      await Promise.all([first, second]);
      assert.deepEqual(
        [runs.map((r) => [when(r.due, 'Asia/Shanghai'), r.outcome]), f.posted.length, f.store.data.topics.length],
        [[['2026-11-06 10:01', 'running']], 0, 0],
        change,
      );
    } finally {
      f.close();
    }
  }
});
test('the run record of a schedule keeps its latest 20 runs', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '* * * * *' });
    for (let i = 1; i <= 25; i++) {
      f.rt.on.start = () => {
        throw Error('down');
      };
      f.at(new Date(at('2026-11-06T10:00:00+08:00') + i * 60000).toISOString());
      await f.schedules.tick();
    }
    const runs = f.schedules.runs(s.id);
    assert.equal(runs.length, 20);
    assert.deepEqual([runs[0].n, runs.at(-1)!.n], [6, 25]);
  } finally {
    f.close();
  }
});
test('the timer of the schedules checks them every interval from start until stop; starting twice keeps one timer', (t) => {
  // The clock is mocked: a real 5 ms interval ticks unevenly on a busy machine, which made the count of ticks flaky.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-schedules-'));
  try {
    // Only the timer runs.
    const schedules = new Schedules(new Store(dir).schedules, { every: 5 } as DepsOf<typeof Schedules>);
    let ticks = 0;
    schedules.tick = loose<typeof schedules.tick>(() => {
      ticks++;
    });
    schedules.start();
    schedules.start();
    t.mock.timers.tick(20);
    // One timer ticks four times in 20 ms; a second one would make it eight.
    assert.equal(ticks, 4);
    schedules.stop();
    t.mock.timers.tick(20);
    assert.equal(ticks, 4);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
