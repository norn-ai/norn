import test from 'node:test';
import { factsOf, pendingCard, settledCard, runCard, failureCard } from './schedule-cards.ts';
import { fits } from './message-cards.ts';
import { assert, find } from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';
import type { View } from './schedule-cards.ts';

const weekdays: View = {
  kind: 'add',
  name: '每日提交总结',
  trigger: 'cron',
  phrase: '每周一至周五 09:30',
  cron: '30 9 * * 1-5',
  timeZone: 'Asia/Shanghai',
  next: ['2026-11-09 周一 09:30', '2026-11-10 周二 09:30', '2026-11-11 周三 09:30'],
  task: '总结昨天的提交',
  taskChanged: false,
  mode: 'run',
  here: false,
  binding: '个人助手',
};
const runModeNote =
  '每次运行由新的 Agent 在后台执行，不开飞书话题；有需要通知的内容时以机器人发消息，最终回复记为运行结论。';
const longTask = [
  '检查 webapp 仓库昨天合并的提交：',
  '1. 按作者分组列出提交标题；',
  '2. 标出改了数据库迁移的提交；',
  '3. 标出没有测试的改动；',
  '4. 有回滚的提交单独列出；',
  '5. 汇总成一段话发到群里。',
].join('\n');
const buttons = (id: string) => ({
  tag: 'column_set',
  horizontal_spacing: '8px',
  columns: [
    ['确认', 'primary', 'confirm'],
    ['取消', 'default', 'cancel'],
  ].map(([content, type, choice]) => ({
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content },
        type,
        behaviors: [{ type: 'callback', value: { schedule: choice, proposal: id } }],
      },
    ],
  })),
});
// A label of a field: Bridge's own words, small and grey.
const label = (content: string) => ({
  tag: 'markdown',
  content: `<font color='grey'>${content}</font>`,
  text_size: 'notation',
});
const plain = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
const grey = (content: string) => ({
  tag: 'div',
  text: { tag: 'plain_text', content, text_size: 'notation', text_color: 'grey' },
});
const field = (name: string, value: string) => ({
  tag: 'column',
  width: 'weighted',
  weight: 1,
  vertical_spacing: '4px',
  elements: [label(name), plain(value)],
});

// Every text in x, at any depth.
const textsIn = (x: unknown): string[] =>
  typeof x === 'string' ? [x] : x && typeof x === 'object' ? Object.values(x).flatMap(textsIn) : [];

test('the card that asks to confirm a schedule with a long task: a header that says what it asks, which schedule by its name and when it runs, the facts as fields two to a row, the task folded in a panel as plain text, the details as grey notes, and the two buttons', () => {
  assert.deepEqual(pendingCard({ ...weekdays, task: longTask }, 'p1', '2026-11-06 周五 10:30'), {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: { tag: 'plain_text', content: '确认定时任务' },
      subtitle: { tag: 'plain_text', content: '每日提交总结 · 每周一至周五 09:30' },
      template: 'blue',
    },
    body: {
      elements: [
        plain('这个话题里的 Agent 提交了一个定时任务，核对无误后点「确认」才会生效。'),
        {
          tag: 'column_set',
          horizontal_spacing: '16px',
          columns: [field('名称', '每日提交总结'), field('聊天', '个人助手')],
        },
        {
          tag: 'column_set',
          horizontal_spacing: '16px',
          columns: [field('时间', '每周一至周五 09:30'), field('下次运行', '2026-11-09 周一 09:30')],
        },
        {
          tag: 'column_set',
          horizontal_spacing: '16px',
          columns: [field('模式', '独立运行')],
        },
        {
          tag: 'collapsible_panel',
          expanded: false,
          header: {
            title: { tag: 'markdown', content: '**任务**' },
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          border: { color: 'grey', corner_radius: '5px' },
          padding: '8px',
          elements: [plain(longTask)],
        },
        grey(
          `时区 Asia/Shanghai，cron：30 9 * * 1-5\n之后：2026-11-10 周二 09:30、2026-11-11 周三 09:30\n${runModeNote}`,
        ),
        grey('到 2026-11-06 周五 10:30 前有效，过期没有确认就不会生效'),
        buttons('p1'),
      ],
    },
  });
});

test('the task panel is open for a short task and folded for one of more than 4 lines or 200 characters; the task is plain text and never markdown, whatever it holds', () => {
  const panel = (task: string) => readScheduleCard(pendingCard({ ...weekdays, task }, 'p1', '到期')).body[4];
  assert.deepEqual(panel('总结昨天的提交'), { panel: '任务', task: '总结昨天的提交', open: true });
  assert.deepEqual(panel('一\n二\n三\n四'), { panel: '任务', task: '一\n二\n三\n四', open: true });
  assert.deepEqual(panel('一\n二\n三\n四\n五'), { panel: '任务', task: '一\n二\n三\n四\n五', open: false });
  assert.deepEqual(panel('长'.repeat(200)), { panel: '任务', task: '长'.repeat(200), open: true });
  assert.deepEqual(panel('长'.repeat(201)), { panel: '任务', task: '长'.repeat(201), open: false });
  const markdown = '**粗体** <at id=all></at> [链接](https://example.com)';
  const card = pendingCard({ ...weekdays, task: markdown }, 'p1', '到期');
  assert.deepEqual(panel(markdown), { panel: '任务', task: markdown, open: true });
  assert.equal(
    find(card, 'markdown').some((m) => m.content.includes('粗体')),
    false,
  );
});

test('a change names the schedule by the name it had, shows 已修改 beside the name, the time and the task that changed, and keeps the old name and time in view; the id is only in the grey notes', () => {
  const change: View = {
    ...weekdays,
    kind: 'update',
    scheduleId: 'a1b2c3d4',
    name: '工作日提交总结',
    formerName: '每日提交总结',
    taskChanged: true,
    task: '新的任务',
    before: { phrase: '每天 09:00', cron: '0 9 * * *', timeZone: 'Asia/Shanghai' },
  };
  assert.deepEqual(readScheduleCard(pendingCard(change, 'p2', '2026-11-06 周五 10:30')), {
    title: '确认修改定时任务',
    subtitle: '工作日提交总结 · 每周一至周五 09:30',
    template: 'blue',
    body: [
      '这个话题里的 Agent 提交了对定时任务「每日提交总结」的修改，核对无误后点「确认」才会生效。',
      { fields: { '名称（已修改）': '工作日提交总结\n原来：每日提交总结', 聊天: '个人助手' } },
      { fields: { '时间（已修改）': '每周一至周五 09:30\n原来：每天 09:00', 下次运行: '2026-11-09 周一 09:30' } },
      { fields: { 模式: '独立运行' } },
      { panel: '任务（已修改）', task: '新的任务', open: true },
      {
        note: `时区 Asia/Shanghai，cron：30 9 * * 1-5\n原来：时区 Asia/Shanghai，cron：0 9 * * *\n之后：2026-11-10 周二 09:30、2026-11-11 周三 09:30\n${runModeNote}\nID：a1b2c3d4`,
      },
      { note: '到 2026-11-06 周五 10:30 前有效，过期没有确认就不会生效' },
      buttons('p2'),
    ],
  });
  // A task alone: neither the name nor the time is marked.
  const body = readScheduleCard(pendingCard({ ...change, name: '每日提交总结', before: undefined }, 'p3', '到期')).body;
  assert.equal(body[0], '这个话题里的 Agent 提交了对定时任务「每日提交总结」的修改，核对无误后点「确认」才会生效。');
  assert.deepEqual(body[1], { fields: { 名称: '每日提交总结', 聊天: '个人助手' } });
  assert.deepEqual(body[2], { fields: { 时间: '每周一至周五 09:30', 下次运行: '2026-11-09 周一 09:30' } });
  assert.deepEqual(body[4], { panel: '任务（已修改）', task: '新的任务', open: true });
});

test('the mode reads as a short label with its meaning in the notes, and a schedule triggered by messages shows what triggers it instead of a time', () => {
  const into = readScheduleCard(pendingCard({ ...weekdays, mode: 'into', here: true, next: [] }, 'p1', '到期'));
  assert.deepEqual(into.body.slice(1, 4), [
    { fields: { 名称: '每日提交总结', 聊天: '个人助手' } },
    { fields: { 时间: '每周一至周五 09:30', 下次运行: '不会再运行' } },
    { fields: { 模式: '发进这个话题' } },
  ]);
  assert.deepEqual(into.body[5], {
    note: '时区 Asia/Shanghai，cron：30 9 * * 1-5\n每次运行把任务发给这个话题里的 Agent。',
  });
  const there = readScheduleCard(pendingCard({ ...weekdays, mode: 'into', topicTitle: '周报' }, 'p1', '到期'));
  assert.deepEqual(there.body[3], { fields: { 模式: '发进话题「周报」' } });
  assert.match((there.body[5] as { note: string }).note, /每次运行把任务发给那个话题里的 Agent。$/);
  const gone = readScheduleCard(pendingCard({ ...weekdays, mode: 'into', topicTitle: null }, 'p1', '到期'));
  assert.deepEqual(gone.body[3], { fields: { 模式: '发进话题「已删除的话题」' } });
  const message: View = {
    kind: 'add',
    name: '告警处理',
    trigger: 'message',
    phrase: '群里其他机器人',
    task: '看一下告警',
    taskChanged: false,
    mode: 'run',
    here: false,
    binding: '告警群',
  };
  assert.deepEqual(readScheduleCard(pendingCard(message, 'p4', '2026-11-06 周五 10:30')), {
    title: '确认定时任务',
    subtitle: '告警处理 · 收到消息时（群里其他机器人）',
    template: 'blue',
    body: [
      '这个话题里的 Agent 提交了一个定时任务，核对无误后点「确认」才会生效。',
      { fields: { 名称: '告警处理', 聊天: '告警群' } },
      { fields: { 触发: '收到消息时（群里其他机器人）', 模式: '独立运行' } },
      { panel: '任务', task: '看一下告警', open: true },
      { note: runModeNote },
      { note: '到 2026-11-06 周五 10:30 前有效，过期没有确认就不会生效' },
      buttons('p4'),
    ],
  });
});

test('the facts of a schedule for the web page are those of its card in the same words, so that whoever confirms there is told no less', () => {
  const update: View = {
    ...weekdays,
    kind: 'update',
    scheduleId: 'a1b2c3d4',
    name: '工作日提交总结',
    formerName: '每日提交总结',
    before: { phrase: '每天 09:00', cron: '0 9 * * *', timeZone: 'Asia/Shanghai' },
  };
  const event: View = {
    ...{ kind: 'update', name: 'CI 通知', formerName: 'CI 通知', scheduleId: 'a1b2c3d4', trigger: 'event' },
    ...{ phrase: '收到外部事件时', cooldown: 2, formerCooldown: 5, idField: 'message.id', task: '看看 CI' },
    ...{ taskChanged: false, mode: 'into', here: true, binding: '个人助手' },
  };
  assert.deepEqual(factsOf(update), {
    name: '工作日提交总结',
    schedule: '每周一至周五 09:30',
    mode: '独立运行',
    notes: ['时区 Asia/Shanghai，cron：30 9 * * 1-5', '原来：时区 Asia/Shanghai，cron：0 9 * * *', runModeNote],
    current: { id: 'a1b2c3d4', name: '每日提交总结', schedule: '每天 09:00' },
  });
  assert.deepEqual(factsOf(event).current, {
    id: 'a1b2c3d4',
    name: 'CI 通知',
    schedule: '收到外部事件时',
    cooldown: '5 分钟',
  });
  assert.equal(
    factsOf({ ...weekdays, trigger: 'message', phrase: '群里其他机器人' }).schedule,
    '收到消息时（群里其他机器人）',
  );
  // Whatever a card says besides Bridge's own labels is among the facts, or is one that the list has from elsewhere: the task, the chat, the
  // next runs and how long the card is valid.
  const cards = [
    weekdays,
    { ...weekdays, trigger: 'message' as const },
    update,
    event,
    { ...event, kind: 'add' as const },
  ];
  for (const v of cards) {
    const told = [...textsIn(factsOf(v)), v.task, v.binding, ...(v.next ?? []), '到期'];
    // The heading of the panel with the task is a label.
    const said = readScheduleCard(pendingCard(v, 'p1', '到期'))
      .body.slice(1, -1)
      .flatMap((row: object | string) => textsIn(typeof row === 'string' ? row : { ...row, panel: '' }));
    for (const line of said
      .flatMap((text: string) => text.split('\n'))
      .map((text: string) => text.replace(/^(原来|之后|ID)：/, '')))
      assert.ok(
        told.some((text) => line.includes(text) || text.includes(line)),
        line,
      );
  }
});
test('a settled card keeps what the schedule is, drops the buttons, colours its header by the outcome and ends with how it ended; the id of a schedule that exists is in the grey notes', () => {
  const confirmed = { ...weekdays, scheduleId: 'a1b2c3d4' };
  assert.deepEqual(readScheduleCard(settledCard(confirmed, { result: 'confirmed', who: { openId: 'ou_user' } })), {
    title: '定时任务已生效',
    subtitle: '每日提交总结 · 每周一至周五 09:30',
    template: 'green',
    body: [
      { fields: { 名称: '每日提交总结', 聊天: '个人助手' } },
      { fields: { 时间: '每周一至周五 09:30', 下次运行: '2026-11-09 周一 09:30' } },
      { fields: { 模式: '独立运行' } },
      { panel: '任务', task: '总结昨天的提交', open: true },
      {
        note: `时区 Asia/Shanghai，cron：30 9 * * 1-5\n之后：2026-11-10 周二 09:30、2026-11-11 周三 09:30\n${runModeNote}\nID：a1b2c3d4`,
      },
      { tag: 'markdown', content: '已确认 · <at id=ou_user></at>' },
    ],
  });
  // Without the next runs the fields close up.
  const unscheduled = { ...weekdays, next: undefined };
  for (const [outcome, title, template, end] of [
    [
      { result: 'cancelled', who: { openId: 'ou_other' } },
      '定时任务已取消',
      'grey',
      { tag: 'markdown', content: '已取消 · <at id=ou_other></at>' },
    ],
    [{ result: 'expired' }, '定时任务的确认已过期', 'grey', '过期前没有确认，没有生效'],
    [{ result: 'failed', reason: '定时任务不存在' }, '定时任务没有生效', 'red', '没有生效：定时任务不存在'],
  ] as const)
    assert.deepEqual(readScheduleCard(settledCard(unscheduled, outcome)), {
      title,
      subtitle: '每日提交总结 · 每周一至周五 09:30',
      template,
      body: [
        { fields: { 名称: '每日提交总结', 聊天: '个人助手' } },
        { fields: { 时间: '每周一至周五 09:30', 模式: '独立运行' } },
        { panel: '任务', task: '总结昨天的提交', open: true },
        { note: `时区 Asia/Shanghai，cron：30 9 * * 1-5\n${runModeNote}` },
        end,
      ],
    });
  const update = { ...unscheduled, kind: 'update' as const, scheduleId: 'a1b2c3d4' };
  assert.deepEqual(
    [
      settledCard(update, { result: 'confirmed', who: { openId: 'ou_user' } }),
      settledCard(update, { result: 'cancelled', who: { openId: 'ou_user' } }),
      settledCard(update, { result: 'expired' }),
      settledCard(update, { result: 'failed', reason: '定时任务不存在' }),
    ].map((c) => [c.header.title.content, c.header.subtitle?.content]),
    [
      ['定时任务已修改', '每日提交总结 · 每周一至周五 09:30'],
      ['修改已取消', '每日提交总结 · 每周一至周五 09:30'],
      ['修改的确认已过期', '每日提交总结 · 每周一至周五 09:30'],
      ['修改没有生效', '每日提交总结 · 每周一至周五 09:30'],
    ],
  );
});

test('a confirmation card holds the whole task: one that Feishu takes fits with its task folded, and the panel counts towards the limit', () => {
  const long = '检查提交并汇总。'.repeat(400);
  const card = pendingCard({ ...weekdays, task: long }, 'p1', '到期');
  assert.equal(fits(card), true);
  assert.deepEqual(readScheduleCard(card).body[4], { panel: '任务', task: long, open: false });
  // Serialized twice a quote takes 4 bytes: 8000 of them in the panel make the card too large.
  assert.equal(fits(pendingCard({ ...weekdays, task: '"'.repeat(8000) }, 'p1', '到期')), false);
});

test('the card of a run in its topic has the same title for every schedule, names the schedule in its summary, gives its name, run number, time and period as fields, without the id, and folds the task, cut to fit any task Bridge takes', () => {
  const run = { name: '报时', n: 3, phrase: '每 5 分钟', time: '2026-11-06 10:05', task: '回复当前时间' };
  const card = runCard(run);
  assert.deepEqual(readScheduleCard(card), {
    title: '定时任务执行',
    subtitle: undefined,
    template: 'wathet',
    summary: '定时任务执行：报时',
    body: [
      { fields: { 名称: '报时', 执行次数: '第 3 次' } },
      { fields: { 时间: '2026-11-06 10:05', 周期: '每 5 分钟' } },
      { panel: '任务', task: '回复当前时间', open: false },
    ],
  });
  // The header has no subtitle at all, rather than an empty one.
  assert.equal('subtitle' in card.header, false);
  // A schedule made through the interface skips the confirmation card, and its task may be as long as any prompt.
  const longest = runCard({ ...run, task: '\0'.repeat(16000) });
  assert.equal(fits(longest), true);
  const shown = (readScheduleCard(longest).body[2] as { task: string }).task;
  assert.equal([...shown].length, 1000);
  assert.ok(shown.endsWith('…'));
});

test("the failure of a run, told in the owner's direct chat: a red header that names the schedule by its name, without the id, the reason first, then the task in one line, the chat, which run and when", () => {
  const failure = {
    name: '每日提交总结',
    trigger: 'cron' as const,
    phrase: '每天 09:00',
    task: '总结昨天的提交\n按仓库分组',
    chat: '个人助手',
    n: 2,
    time: '2026-11-06 09:00',
    reason: 'Agent 放弃了：周报目录没有写权限',
  };
  assert.deepEqual(readScheduleCard(failureCard(failure)), {
    title: '定时任务运行失败',
    subtitle: '每日提交总结 · 每天 09:00',
    template: 'red',
    summary: '每日提交总结 运行失败：Agent 放弃了：周报目录没有写权限',
    body: [
      { fields: { 原因: 'Agent 放弃了：周报目录没有写权限' } },
      { fields: { 任务: '总结昨天的提交…', 聊天: '个人助手' } },
      { fields: { 运行: '第 2 次', 时间: '2026-11-06 09:00' } },
    ],
  });
  // A run that never started has no number; a schedule triggered by messages is an 自动化任务; a long first line is cut.
  assert.deepEqual(
    readScheduleCard(
      failureCard({
        ...failure,
        name: '告警处理',
        trigger: 'message',
        phrase: '群里其他机器人',
        task: '长'.repeat(60),
        n: undefined,
        reason: '运行出错，详见连接日志',
      }),
    ),
    {
      title: '自动化任务运行失败',
      subtitle: '告警处理 · 收到消息时（群里其他机器人）',
      template: 'red',
      summary: '告警处理 运行失败：运行出错，详见连接日志',
      body: [
        { fields: { 原因: '运行出错，详见连接日志' } },
        { fields: { 任务: '长'.repeat(39) + '…', 聊天: '个人助手' } },
        { fields: { 时间: '2026-11-06 09:00' } },
      ],
    },
  );
});

test('a schedule triggered by external events is an 自动化任务 on its cards: it shows when it runs, what happens to an event that matches no task, its cooldown and where the event id comes from, a task only when it has one, and never a secret', () => {
  const event: View = {
    kind: 'add',
    name: 'CI 通知',
    trigger: 'event',
    phrase: '收到外部事件时',
    cooldown: 2,
    task: '看看 CI 为什么失败',
    taskChanged: false,
    mode: 'run',
    here: false,
    binding: '个人助手',
  };
  const pending = readScheduleCard(pendingCard(event, 'p1', '2026-11-06 周五 10:30'));
  assert.deepEqual(
    { title: pending.title, subtitle: pending.subtitle },
    { title: '确认自动化任务', subtitle: 'CI 通知 · 收到外部事件时' },
  );
  assert.deepEqual(pending.body.slice(0, 5), [
    '这个话题里的 Agent 提交了一个收到外部事件时触发的自动化任务，核对无误后点「确认」才会生效。',
    { fields: { 名称: 'CI 通知', 聊天: '个人助手' } },
    { fields: { 触发: '收到外部事件时', 冷却: '2 分钟' } },
    { fields: { 模式: '对不上时：独立运行' } },
    { panel: '任务', task: '看看 CI 为什么失败', open: true },
  ]);
  assert.deepEqual(pending.body[5], {
    note: [
      '事件 ID：请求体的 SHA-256',
      '事件里的链接对上某个任务挂着的链接时，事件交给那个任务的 Agent；对不上时由新的 Agent 在后台独立运行，任务文字后面附上事件。',
      '确认之后，Bridge 把接收地址和密钥交给这个话题里的 Agent，只给这一次；卡片上不显示密钥。',
    ].join('\n'),
  });
  const modes = (v: Partial<View>) =>
    readScheduleCard(pendingCard({ ...event, ...v }, 'p1', '2026-11-06 周五 10:30')).body[3];
  assert.deepEqual(modes({ mode: 'into', here: true }), { fields: { 模式: '对不上时：发进这个话题' } });
  assert.deepEqual(modes({ mode: 'into', here: true, resident: true }), {
    fields: { 模式: '对不上时：交给常驻 Agent' },
  });
  assert.deepEqual(modes({ mode: 'none', task: '' }), { fields: { 模式: '对不上时：不另外处理' } });
  const none = readScheduleCard(
    pendingCard({ ...event, mode: 'none', task: '', cooldown: 0, idField: 'message.id' }, 'p1', '到期'),
  );
  assert.deepEqual(none.body[2], { fields: { 触发: '收到外部事件时', 冷却: '不冷却，每个事件单独交' } });
  assert.ok(!none.body.some((e: unknown) => typeof e === 'object' && e !== null && 'panel' in e));
  assert.match(JSON.stringify(none.body), /事件 ID：取 JSON 里的 message\.id/);

  // A change that sets another cooldown shows it beside the cooldown, and the card that settles it is an 自动化任务 too.
  const changed = readScheduleCard(
    settledCard(
      { ...event, kind: 'update', formerName: 'CI 通知', scheduleId: 'a1b2c3d4', formerCooldown: 5 },
      { result: 'confirmed', who: { openId: 'ou_user' } },
    ),
  );
  assert.equal(changed.title, '自动化任务已修改');
  assert.deepEqual(changed.body[1], { fields: { 触发: '收到外部事件时', '冷却（已修改）': '2 分钟\n原来：5 分钟' } });

  assert.deepEqual(
    readScheduleCard(
      failureCard({
        name: 'CI 通知',
        trigger: 'event',
        phrase: '收到外部事件时',
        task: '看看 CI 为什么失败',
        chat: '个人助手',
        n: 3,
        time: '2026-11-06 09:00',
        reason: 'Agent 没有说明结果就结束了',
      }),
    ),
    {
      title: '自动化任务运行失败',
      subtitle: 'CI 通知 · 收到外部事件时',
      template: 'red',
      summary: 'CI 通知 运行失败：Agent 没有说明结果就结束了',
      body: [
        { fields: { 原因: 'Agent 没有说明结果就结束了' } },
        { fields: { 任务: '看看 CI 为什么失败', 聊天: '个人助手' } },
        { fields: { 运行: '第 3 次', 时间: '2026-11-06 09:00' } },
      ],
    },
  );
});
