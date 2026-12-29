import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../server/storage.ts';
import { Schedules } from './schedules.ts';
import { AgentSchedules } from './agent-schedules.ts';
import { scheduleName } from './names.ts';
import type { Machine } from '../machines/contracts.ts';
import type { Schedule } from './contracts.ts';
import type { Click } from '../feishu/request-cards.ts';
import type { CardActionEvent } from '@larksuite/channel';
import {
  agentFixture,
  allowed,
  assert,
  at,
  daily,
  type DepsOf,
  fixtureApp,
  loose,
  refOf,
  route,
  scheduleLogs,
  until,
} from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';
// The agent schedules over a schedule fixture, as server.ts has them. f.deps is the deps of the agent schedules, whose updateCard is given
// here as the topics have it.
function agentsFixture(options?: Parameters<typeof agentFixture>[0]) {
  const f = agentFixture(options);
  f.deps.updateCard = (...args) => f.topics.deps.updateCard(...args);
  return f;
}
// A topic of the fixture whose thread starts at messageId, once its agent is started.
async function openTopic(f: ReturnType<typeof agentsFixture>, messageId: string) {
  const t = await f.open(messageId);
  await f.settle();
  return t;
}
// A click as the SDK reports it (see Platforms.cardAction) and Bridge reads it.
type Clicked = Click & CardActionEvent;
const weekdays930 = {
  name: '每日提交总结',
  cron: '30 9 * * 1-5',
  timeZone: 'Asia/Shanghai',
  task: '总结昨天的提交',
  mode: 'run',
};
// The card of a confirmation with its two buttons for proposal id.
const confirmButtons = (id: string) => ({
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
const nextWeekdays = [
  '2026-11-09 周一 09:30',
  '2026-11-10 周二 09:30',
  '2026-11-11 周三 09:30',
  '2026-11-12 周四 09:30',
  '2026-11-13 周五 09:30',
];
// What the cards of a schedule at 09:30 on weekdays show: the fields, its name first, with the next run when the card lists the runs, else
// without it; the task; and the notes, with the runs after the next one when listed, what the mode means, and the short id of a schedule
// that exists.
const weekdayFields = (mode: string, next = true, name: object = { 名称: '每日提交总结' }) =>
  next
    ? [
        { fields: { ...name, 聊天: '个人助手' } },
        { fields: { 时间: '每周一至周五 09:30', 下次运行: nextWeekdays[0] } },
        { fields: { 模式: mode } },
      ]
    : [{ fields: { ...name, 聊天: '个人助手' } }, { fields: { 时间: '每周一至周五 09:30', 模式: mode } }];
const task = (text = '总结昨天的提交', changed = false) => ({
  panel: changed ? '任务（已修改）' : '任务',
  task: text,
  open: true,
});
const runMeaning =
    '每次运行由新的 Agent 在后台执行，不开飞书话题；有需要通知的内容时以机器人发消息，最终回复记为运行结论。',
  intoThisMeaning = '每次运行把任务发给这个话题里的 Agent。';
const weekdayNotes = (meaning: string, next = true, id?: string) => ({
  note: [
    '时区 Asia/Shanghai，cron：30 9 * * 1-5',
    ...(next ? ['之后：' + nextWeekdays.slice(1).join('、')] : []),
    meaning,
    ...(id ? ['ID：' + id] : []),
  ].join('\n'),
});
const validUntil = { note: '到 2026-11-06 周五 10:30 前有效，过期没有确认就不会生效' };
test('an agent is known by the machine whose client passed its request on and by its reference: an open topic there whose session holds the agent; any other agent, machine or topic is refused, and a topic whose session closed is refused too', async () => {
  const other: Machine = { id: 'm2', name: 'machine-a', enabled: true };
  const f = agentsFixture({ machines: [other] });
  try {
    const t = await openTopic(f, 'om_1');
    assert.deepEqual(await f.call('list'), { binding: { id: 'b', name: '个人助手' }, topicId: t!.id, schedules: [] });
    f.rt.unowned.add('w1:p9');
    const notInSession = /这个 Agent 不属于 Bridge 的任何会话/;
    // The same pane on another machine is another agent, whatever machine the request names.
    for (const [m, request, error] of [
      [f.m, {}, /缺少 Agent 的引用/],
      [f.m, { agent: '' }, /缺少 Agent 的引用/],
      [f.m, { agent: 'w1:p9' }, notInSession],
      [other, { agent: refOf(f, t) }, /进程已失效/],
      [other, { agent: refOf(f, t), machine: 'machine-b', machineId: 'm' }, /进程已失效/],
    ] satisfies [Machine, object, RegExp][])
      await assert.rejects(f.run(m, 'list', request), error, JSON.stringify(request));
    for (const request of [null, [], 'list'])
      await assert.rejects(f.run(f.m, 'list', request), /请求内容无效/, JSON.stringify(request));
    await assert.rejects(f.call('loop'), /未知的操作：loop/);
    f.m.enabled = false;
    await assert.rejects(f.call('list'), /Bridge 已断开机器 machine-b 的桥接/);
    f.m.enabled = true;
    // The session of the topic closes: the topic ends quietly, and the agent, which no session holds once it is closed, is refused.
    const agent = { agent: refOf(f, t) };
    await f.sessions.close(t.session!);
    await f.settle();
    f.replies.length = 0;
    await assert.rejects(f.run(f.m, 'list', agent), /进程已失效/);
    assert.equal(t!.state, 'closed');
    assert.deepEqual(f.replies, []);
    await assert.rejects(f.run(f.m, 'list', agent), /进程已失效/);
  } finally {
    f.close();
  }
});
test("list, runs, pause, resume and remove act at once on the schedules of the binding of the agent's topic, named by their id or its first characters; another binding's schedules do not exist for it", async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1'),
      other = await openTopic(f, 'om_2');
    f.at('2026-11-06T10:00:00+08:00');
    f.store.data.bindings.push({ ...route, id: 'b2', chatId: 'oc_2' });
    const s = f.schedules.add({ ...daily, cron: '30 9 * * 1-5' }),
      into = f.schedules.add({ ...daily, mode: 'into', topicId: other!.id, cron: '0 18 * * *' }),
      foreign = f.schedules.add({ ...daily, bindingId: 'b2' });
    const entry = (x: Schedule, more?: object) => {
      const { runs, ...rest } = x;
      return { ...rest, ...more };
    };
    const listed = await f.call('list');
    assert.deepEqual(listed, {
      binding: { id: 'b', name: '个人助手' },
      topicId: t!.id,
      schedules: [
        entry(s, { phrase: '每周一至周五 09:30', next: at('2026-11-09T09:30:00+08:00') }),
        entry(into, {
          phrase: '每天 18:00',
          next: at('2026-11-06T18:00:00+08:00'),
          here: false,
          topicTitle: other!.title,
        }),
      ],
    });
    assert.deepEqual(
      (await f.call('list', {}, other)).schedules.map((x) => x.here),
      [undefined, true],
    );
    assert.deepEqual(await f.call('runs', { id: s.id.slice(0, 8) }), { schedule: listed.schedules[0], runs: [] });
    const paused = await f.call('pause', { id: s.id.slice(0, 4) });
    assert.deepEqual([paused.schedule.id, paused.schedule.paused, paused.schedule.next], [s.id, true, null]);
    assert.equal(f.store.data.schedules[0].paused, true);
    f.at('2026-11-10T10:00:00+08:00');
    const resumed = await f.call('resume', { id: s.id });
    assert.deepEqual([resumed.schedule.paused, resumed.schedule.next], [false, at('2026-11-11T09:30:00+08:00')]);
    assert.deepEqual(await f.call('remove', { id: into.id }), {
      schedule: {
        ...entry(into, {
          phrase: '每天 18:00',
          next: at('2026-11-10T18:00:00+08:00'),
          here: false,
          topicTitle: other!.title,
        }),
      },
    });
    assert.deepEqual(
      f.store.data.schedules.map((x) => x.id),
      [s.id, foreign.id],
    );
    for (const op of ['runs', 'pause', 'resume', 'remove', 'update']) {
      await assert.rejects(f.call(op, { id: foreign.id, task: 'x' }), /定时任务不存在/, op);
      await assert.rejects(f.call(op, { id: 'nope' }), /定时任务不存在/, op);
      await assert.rejects(f.call(op, {}), /缺少定时任务 ID/, op);
    }
    assert.equal(f.store.data.schedules[1].paused, false);
    // Ids that share their first characters need more of them.
    const twin = f.schedules.add(daily);
    f.store.data.schedules.at(-1)!.id = s.id.slice(0, 4) + twin.id.slice(4);
    await assert.rejects(
      f.call('pause', { id: s.id.slice(0, 4) }),
      new RegExp(`有多个定时任务的 ID 以 ${s.id.slice(0, 4)} 开头`),
    );
    assert.equal((await f.call('pause', { id: s.id.slice(0, 8) })).schedule.id, s.id);
  } finally {
    f.close();
  }
});
// A member of a group may not have the agent resume what the owner paused: a turn for a member (see Topics.actingMember) is refused resume,
// while it may still pause and remove, which only make schedules run less.
test("a turn that took a member's message may not resume a schedule, though it may pause and remove one; the owner's turn may resume it", async () => {
  const f = agentsFixture();
  try {
    f.store.data.bindings.find((x) => x.id === 'b')!.access = 'replies';
    const t = await openTopic(f, 'om_1');
    const s = f.schedules.add({ ...daily, cron: '30 9 * * 1-5' }),
      other = f.schedules.add(daily);
    f.schedules.pause(s.id);
    f.endTurn(refOf(f, t));
    await f.commit();
    await f.send({
      senderId: 'ou_member',
      senderName: '赵六',
      messageId: 'om_2',
      rootId: 'om_1',
      content: '把定时任务恢复一下',
    });
    await f.settle();
    await assert.rejects(
      f.call('resume', { id: s.id }),
      /^Error: 群成员开的话题、或者这一轮里有群成员的消息时，不能恢复定时任务$/,
    );
    assert.equal(f.store.data.schedules[0].paused, true);
    assert.equal((await f.call('pause', { id: other.id })).schedule.paused, true);
    f.endTurn(refOf(f, t));
    await f.commit();
    await f.send({ messageId: 'om_3', rootId: 'om_1', content: '把定时任务恢复一下' });
    await f.settle();
    assert.equal((await f.call('resume', { id: s.id })).schedule.paused, false);
    assert.equal((await f.call('remove', { id: other.id })).schedule.id, other.id);
  } finally {
    f.close();
  }
});
test("an agent submits a schedule as a card in its topic's thread that shows it by its name, in plain words with its next runs, the task, the mode and the binding; only 确认 adds it, and the card then shows the outcome without buttons", async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    f.replies.length = 0;
    const r = await f.call('add', { ...weekdays930, name: ' 每日提交总结 ', task: ' 总结昨天的提交\n' }),
      id = f.store.schedules.routing.proposal(t!.id)!.id;
    assert.deepEqual(r, {
      proposal: {
        id,
        kind: 'add',
        name: '每日提交总结',
        expiresAt: at('2026-11-06T10:30:00+08:00'),
        timeZone: 'Asia/Shanghai',
        phrase: '每周一至周五 09:30',
        next: nextWeekdays.map((x) => at(x.replace(/ 周. /, 'T') + ':00+08:00')),
      },
    });
    assert.deepEqual(
      f.replies.map((r) => r.slice(0, 3)),
      [['a', 'oc_1', 'om_1']],
    );
    assert.deepEqual(readScheduleCard(f.replies[0][3].card), {
      title: '确认定时任务',
      subtitle: '每日提交总结 · 每周一至周五 09:30',
      template: 'blue',
      body: [
        '这个话题里的 Agent 提交了一个定时任务，核对无误后点「确认」才会生效。',
        ...weekdayFields('独立运行'),
        task(),
        weekdayNotes(runMeaning),
        validUntil,
        confirmButtons(id),
      ],
    });
    // The proposal is on disk with the topic; nothing is added yet.
    assert.deepEqual(new Store(f.dir).schedules.routing.proposal(f.store.data.topics[0].id), {
      id,
      kind: 'add',
      fields: {
        mode: 'run',
        name: '每日提交总结',
        cron: '30 9 * * 1-5',
        timeZone: 'Asia/Shanghai',
        task: '总结昨天的提交',
      },
      messageId: 'om_bot_1',
      expiresAt: at('2026-11-06T10:30:00+08:00'),
    });
    assert.deepEqual(f.schedules.list(), []);
    f.at('2026-11-06T10:05:00+08:00');
    assert.deepEqual(f.click(id, 'confirm'), { toast: { type: 'success', content: '定时任务已生效' } });
    await f.drawn();
    const [s] = f.store.data.schedules;
    assert.deepEqual(
      [s.bindingId, s.mode, s.name, s.cron, s.timeZone, s.task, s.createdBy, s.handledUntil, s.paused],
      [
        'b',
        'run',
        '每日提交总结',
        '30 9 * * 1-5',
        'Asia/Shanghai',
        '总结昨天的提交',
        { topicId: t!.id, openId: 'ou_user' },
        at('2026-11-06T10:05:00+08:00'),
        false,
      ],
    );
    assert.equal(!!f.store.schedules.routing.proposal(t!.id), false);
    assert.equal(!!new Store(f.dir).schedules.routing.proposal(f.store.data.topics[0].id), false);
    assert.deepEqual(
      f.updated.map((u) => [u[0], u[1], readScheduleCard(u[2])]),
      [
        [
          'a',
          'om_bot_1',
          {
            title: '定时任务已生效',
            subtitle: '每日提交总结 · 每周一至周五 09:30',
            template: 'green',
            body: [
              ...weekdayFields('独立运行'),
              task(),
              weekdayNotes(runMeaning, true, s.id.slice(0, 8)),
              { tag: 'markdown', content: '已确认 · <at id=ou_user></at>' },
            ],
          },
        ],
      ],
    );
    // A second click finds nothing to confirm.
    assert.deepEqual(f.click(id, 'confirm'), { toast: { type: 'info', content: '这张卡片已失效' } });
    assert.equal(f.store.data.schedules.length, 1);
    assert.deepEqual(
      scheduleLogs(f).map((l) => l[1].replace(/[0-9a-f]{8}/g, '<id>')),
      ['个人助手：已发出定时任务的确认卡片', '个人助手：已添加定时任务 <id>（30 9 * * 1-5，Asia/Shanghai，独立运行）'],
    );
  } finally {
    f.close();
  }
});
test("取消 drops a submitted schedule, a mode into schedule goes into the agent's own topic, and a card whose topic has ended by then adds nothing; a click without a proposal behind it does nothing", async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    await f.call('add', weekdays930);
    const first = f.store.schedules.routing.proposal(t!.id);
    assert.deepEqual(f.click(first!.id, 'cancel', 'ou_other'), { toast: { type: 'info', content: '已取消' } });
    await f.drawn();
    assert.deepEqual(f.store.data.schedules, []);
    assert.deepEqual(f.updated.at(-1)!.slice(0, 2), ['a', first!.messageId]);
    assert.deepEqual(readScheduleCard(f.updated.at(-1)![2]), {
      title: '定时任务已取消',
      subtitle: '每日提交总结 · 每周一至周五 09:30',
      template: 'grey',
      body: [
        ...weekdayFields('独立运行', false),
        task(),
        weekdayNotes(runMeaning, false),
        { tag: 'markdown', content: '已取消 · <at id=ou_other></at>' },
      ],
    });
    // Mode into: this topic.
    await f.call('add', { ...weekdays930, mode: 'into' });
    const into = f.store.schedules.routing.proposal(t!.id);
    assert.deepEqual(readScheduleCard(f.replies.at(-1)![3].card).body.slice(1, 6), [
      ...weekdayFields('发进这个话题'),
      task(),
      weekdayNotes(intoThisMeaning),
    ]);
    f.click(into!.id, 'confirm');
    await f.drawn();
    assert.deepEqual(
      f.store.data.schedules.map((s) => [s.mode, s.topicId]),
      [['into', t!.id]],
    );
    assert.deepEqual(readScheduleCard(f.updated.at(-1)![2]).body.slice(0, 3), weekdayFields('发进这个话题'));
    // The topic ends while its card waits: confirming adds nothing and the card says why.
    await f.call('add', { ...weekdays930, mode: 'into', task: '再看一次' });
    const late = f.store.schedules.routing.proposal(t!.id);
    await f.topics.lifecycle.end(t, '结束', 'Agent 会话已退出');
    // A topic that Bridge can start again still takes the schedule (see Lifecycle.restarts); this one is of before the projects.
    delete t.routed;
    assert.deepEqual(f.click(late!.id, 'confirm'), {
      toast: { type: 'error', content: '没有生效：该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务' },
    });
    await f.drawn();
    assert.equal(f.store.data.schedules.length, 1);
    assert.deepEqual(f.updated.at(-1)!.slice(0, 2), ['a', late!.messageId]);
    assert.deepEqual(readScheduleCard(f.updated.at(-1)![2]), {
      title: '定时任务没有生效',
      subtitle: '每日提交总结 · 每周一至周五 09:30',
      template: 'red',
      body: [
        ...weekdayFields('发进这个话题', false),
        task('再看一次'),
        weekdayNotes(intoThisMeaning, false),
        '没有生效：该话题当前没有运行中的 Agent 会话，不能添加发进这个话题的定时任务',
      ],
    });
    // Mode run does not need the topic.
    const n = await openTopic(f, 'om_2');
    await f.call('add', weekdays930, n);
    const later = f.store.schedules.routing.proposal(n!.id);
    await f.topics.lifecycle.end(n, '结束', 'Agent 会话已退出');
    f.click(later!.id, 'confirm');
    await f.drawn();
    assert.deepEqual(
      f.store.data.schedules.map((s) => s.mode),
      ['into', 'run'],
    );
    for (const [value, label] of [
      [{ schedule: 'confirm', proposal: 'gone' }, 'gone'],
      [{ schedule: 'later', proposal: late!.id }, 'choice'],
      [{}, 'empty'],
    ] satisfies [object, string][])
      assert.deepEqual(
        f.agents.click(allowed, {
          messageId: 'om_x',
          chatId: 'oc_1',
          operator: { openId: 'ou_user' },
          action: { tag: 'button', value },
        } as Clicked),
        { toast: { type: 'info', content: '这张卡片已失效' } },
        label,
      );
    // Another app does not reach the topic's card.
    const o = await openTopic(f, 'om_3');
    await f.call('add', weekdays930, o);
    assert.deepEqual(
      f.agents.click({ ...allowed, id: 'a2' }, {
        messageId: 'om_x',
        chatId: 'oc_1',
        operator: { openId: 'ou_user' },
        action: {
          tag: 'button',
          value: { schedule: 'confirm', proposal: f.store.schedules.routing.proposal(o!.id)!.id },
        },
      } as Clicked),
      { toast: { type: 'info', content: '这张卡片已失效' } },
    );
    assert.ok(f.store.schedules.routing.proposal(o!.id));
  } finally {
    f.close();
  }
});
test('AgentSchedules rejects legacy mode new with upgrade guidance and routes send to active topic-less runs only', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    await assert.rejects(
      f.call('add', { ...weekdays930, mode: 'new' }, t),
      /模式 new 已改为 run（独立运行，不开飞书话题；有需要通知的内容时由 Agent 用 norn schedule send 发消息）/,
    );
    // Topic agent cannot call norn schedule send
    await assert.rejects(
      f.run(f.m, 'send', { agent: refOf(f, t), text: 'hello' }),
      /当前 Agent 不是正在运行的独立定时任务/,
    );
    // Active schedule run agent CAN call norn schedule send
    f.at('2026-11-06T09:00:00+08:00');
    f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    // The agent of the run is the one that started last.
    const runAgent = f.rt.agents.at(-1)!.ref;
    const res = await f.run(f.m, 'send', { agent: runAgent, text: '巡检发现异常' });
    assert.deepEqual(res, { chat: '个人助手', messageIds: ['om_post_1'] });
  } finally {
    f.close();
  }
});
test('a topic has one card waiting at a time: another submission is refused until the card is clicked or expires after 30 minutes, when the card shows that it expired; other topics have their own', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1'),
      u = await openTopic(f, 'om_2');
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add(daily);
    await f.call('add', weekdays930);
    const first = f.store.schedules.routing.proposal(t!.id);
    const busy =
      /这个话题已有一张等待确认的定时任务卡片，到 2026-11-06 周五 10:30 过期。请所有者先在卡片上点确认或取消，再重新提交/;
    await assert.rejects(f.call('add', { ...weekdays930, task: '另一个' }), busy);
    await assert.rejects(f.call('update', { id: s.id, task: '另一个' }), busy);
    await f.call('add', weekdays930, u);
    assert.ok(f.store.schedules.routing.proposal(u!.id));
    // The timer draws cards that expired; one that has not expired stays.
    f.at('2026-11-06T10:29:59+08:00');
    await f.agents.expire();
    assert.equal(f.store.schedules.routing.proposal(t!.id), first);
    f.at('2026-11-06T10:30:00+08:00');
    await f.agents.expire();
    assert.equal(!!f.store.schedules.routing.proposal(t!.id), false);
    assert.equal(!!f.store.schedules.routing.proposal(u!.id), false);
    const expired = f.updated.find((x) => x[1] === first!.messageId)!;
    assert.equal(expired[0], 'a');
    assert.deepEqual(readScheduleCard(expired[2]), {
      title: '定时任务的确认已过期',
      subtitle: '每日提交总结 · 每周一至周五 09:30',
      template: 'grey',
      body: [...weekdayFields('独立运行', false), task(), weekdayNotes(runMeaning, false), '过期前没有确认，没有生效'],
    });
    assert.deepEqual(f.click(first!.id, 'confirm'), { toast: { type: 'info', content: '这张卡片已失效' } });
    await f.call('add', weekdays930);
    const second = f.store.schedules.routing.proposal(t!.id);
    // A click after the card expired, before the timer saw it, adds nothing; a submission then replaces the expired card.
    f.at('2026-11-06T11:00:00+08:00');
    assert.deepEqual(f.click(second!.id, 'confirm'), {
      toast: { type: 'info', content: '这张卡片已过期，定时任务没有生效' },
    });
    await f.drawn();
    assert.equal(f.updated.at(-1)![2].header!.title.content, '定时任务的确认已过期');
    await f.call('add', weekdays930);
    const third = f.store.schedules.routing.proposal(t!.id);
    f.at('2026-11-06T11:31:00+08:00');
    f.updated.length = 0;
    await f.call('add', { ...weekdays930, task: '新的' });
    await f.drawn();
    assert.deepEqual(
      f.updated.map((x) => [x[1], x[2].header!.title.content]),
      [[third!.messageId, '定时任务的确认已过期']],
    );
    assert.equal(f.store.schedules.routing.proposal(t!.id)!.fields.task, '新的');
    assert.deepEqual(
      f.schedules.list().map((x) => x.id),
      [s.id],
    );
  } finally {
    f.close();
  }
});
test('a submission that is invalid, too long for its card or whose card cannot be posted is refused, and leaves nothing waiting', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    f.replies.length = 0;
    for (const [fields, error] of [
      [{ mode: 'loop' }, /模式无效/],
      [{ mode: undefined }, /模式无效/],
      [{ cron: '61 * * * *' }, /分钟/],
      [{ cron: '0 0 31 2 *' }, /不会再运行/],
      [{ timeZone: 'Mars/Base' }, /时区无效/],
      [{ timeZone: undefined }, /时区无效/],
      [{ task: ' ' }, /任务文字/],
      [{ name: ' ' }, /名称不能为空/],
      [{ name: '长'.repeat(21) }, /名称最多 20 个字/],
      [{ name: '站会\n提醒' }, /名称只能写一行/],
      // Serialized twice a quote takes 4 bytes: 8000 of them make a card over 30 KB.
      [{ task: '"'.repeat(8000) }, /任务文字太长，确认卡片放不下/],
    ])
      await assert.rejects(f.call('add', { ...weekdays930, ...fields }), error, JSON.stringify(fields).slice(0, 40));
    assert.deepEqual(f.replies, []);
    assert.equal(!!f.store.schedules.routing.proposal(t!.id), false);
    f.topics.deps.reply = async () => {
      throw Error('飞书未连接');
    };
    await assert.rejects(f.call('add', weekdays930), /确认卡片没有发出去，请稍后重试/);
    assert.equal(!!f.store.schedules.routing.proposal(t!.id), false);
    assert.equal(!!new Store(f.dir).schedules.routing.proposal(f.store.data.topics[0].id), false);
    assert.deepEqual(scheduleLogs(f).at(-1), ['error', '个人助手：确认卡片未发出，飞书未连接']);
  } finally {
    f.close();
  }
});
test('an agent changes the name, the time or the task of a schedule through a card that names it as it was and shows what changed; confirming changes it unless it was removed meanwhile', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '0 9 * * *' });
    f.replies.length = 0;
    await assert.rejects(f.call('update', { id: s.id }), /没有要修改的内容/);
    const r = await f.call('update', { id: s.id.slice(0, 8), cron: '30 9 * * 1-5' }),
      p = f.store.schedules.routing.proposal(t!.id),
      short = s.id.slice(0, 8);
    assert.deepEqual(
      [r.proposal!.kind, r.proposal!.scheduleId, r.proposal!.name, p!.scheduleId, p!.before, p!.fields],
      [
        'update',
        s.id,
        '总结昨天的提交',
        s.id,
        { cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '总结昨天的提交' },
        { mode: 'run', cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交' },
      ],
    );
    // A schedule of before names is called by the first line of its task.
    assert.deepEqual(readScheduleCard(f.replies[0][3].card), {
      title: '确认修改定时任务',
      subtitle: '总结昨天的提交 · 每周一至周五 09:30',
      template: 'blue',
      body: [
        '这个话题里的 Agent 提交了对定时任务「总结昨天的提交」的修改，核对无误后点「确认」才会生效。',
        { fields: { 名称: '总结昨天的提交', 聊天: '个人助手' } },
        { fields: { '时间（已修改）': '每周一至周五 09:30\n原来：每天 09:00', 下次运行: nextWeekdays[0] } },
        { fields: { 模式: '独立运行' } },
        task(),
        {
          note: [
            '时区 Asia/Shanghai，cron：30 9 * * 1-5',
            '原来：时区 Asia/Shanghai，cron：0 9 * * *',
            '之后：' + nextWeekdays.slice(1).join('、'),
            runMeaning,
            'ID：' + short,
          ].join('\n'),
        },
        validUntil,
        confirmButtons(p!.id),
      ],
    });
    f.at('2026-11-06T10:01:00+08:00');
    assert.deepEqual(f.click(p!.id, 'confirm'), { toast: { type: 'success', content: '定时任务已修改' } });
    await f.drawn();
    assert.deepEqual(
      [f.store.data.schedules[0].cron, f.store.data.schedules[0].handledUntil],
      ['30 9 * * 1-5', at('2026-11-06T10:01:00+08:00')],
    );
    const changed = readScheduleCard(f.updated[0][2]);
    assert.deepEqual([changed.title, changed.subtitle], ['定时任务已修改', '总结昨天的提交 · 每周一至周五 09:30']);
    // A name: the card marks it as changed and keeps the name it had in view; confirming gives the schedule the name.
    await assert.rejects(f.call('update', { id: short, name: '长'.repeat(21) }), /名称最多 20 个字/);
    const named = await f.call('update', { id: short, name: '工作日提交总结' });
    assert.equal(named.proposal!.name, '工作日提交总结');
    assert.deepEqual(readScheduleCard(f.replies.at(-1)![3].card).body.slice(0, 2), [
      '这个话题里的 Agent 提交了对定时任务「总结昨天的提交」的修改，核对无误后点「确认」才会生效。',
      { fields: { '名称（已修改）': '工作日提交总结\n原来：总结昨天的提交', 聊天: '个人助手' } },
    ]);
    f.click(f.store.schedules.routing.proposal(t!.id)!.id, 'confirm');
    await f.drawn();
    assert.deepEqual(
      [f.store.data.schedules[0].name, f.store.data.schedules[0].cron],
      ['工作日提交总结', '30 9 * * 1-5'],
    );
    // A task alone: the card marks the task as changed and keeps the name and the time as they were.
    await f.call('update', { id: short, task: '新的任务' });
    assert.deepEqual(readScheduleCard(f.replies.at(-1)![3].card).body.slice(1, 5), [
      ...weekdayFields('独立运行', true, { 名称: '工作日提交总结' }),
      task('新的任务', true),
    ]);
    f.schedules.remove(s.id);
    assert.deepEqual(f.click(f.store.schedules.routing.proposal(t!.id)!.id, 'confirm'), {
      toast: { type: 'error', content: '没有生效：定时任务不存在' },
    });
    await f.drawn();
    const refused = readScheduleCard(f.updated.at(-1)![2]);
    assert.deepEqual([refused.title, refused.subtitle], ['修改没有生效', '工作日提交总结 · 每周一至周五 09:30']);
    assert.deepEqual(f.store.data.schedules, []);
  } finally {
    f.close();
  }
});
test('a click that comes before the post of its card has resolved draws the card it came from', async () => {
  const f = agentsFixture();
  try {
    await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    const started = Promise.withResolvers<void>();
    const original = f.topics.deps.reply;
    let posted: ((id: string) => void) | undefined;
    f.topics.deps.reply = () =>
      new Promise<string>((r) => {
        posted = r;
        started.resolve();
      });
    const sent = f.call('add', weekdays930);
    await started.promise;
    assert.deepEqual(f.click(f.store.schedules.routing.proposal(f.store.data.topics[0].id)!.id, 'confirm'), {
      toast: { type: 'success', content: '定时任务已生效' },
    });
    await f.drawn();
    f.topics.deps.reply = original;
    const next = await f.call('add', { ...weekdays930, task: '另一项任务' });
    posted!('om_card');
    await sent;
    assert.equal(new Store(f.dir).schedules.routing.proposal(f.store.data.topics[0].id)?.id, next.proposal!.id);
    assert.deepEqual(
      f.updated.map((u) => [u[1], readScheduleCard(u[2]).title, readScheduleCard(u[2]).subtitle]),
      [['om_any', '定时任务已生效', '每日提交总结 · 每周一至周五 09:30']],
    );
  } finally {
    f.close();
  }
});
test('a card waiting for its click survives a restart of Bridge: the click is answered from the state file', async () => {
  const f = agentsFixture();
  try {
    await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    await f.call('add', weekdays930);
    const id = f.store.schedules.routing.proposal(f.store.data.topics[0].id)!.id;
    const { store, topics } = await f.restart();
    const schedules = new Schedules(store.schedules, {
      topics,
      sessions: f.sessions,
      agents: f.agentSpecs,
      workspaces: f.workspaceRecord,
      askModel: topics.deps.askModel,
      machine: topics.deps.machine,
      online: topics.deps.online,
      app: fixtureApp,
      send: async () => 'om_post',
      members: async () => [],
      now: () => f.clock.now,
    });
    const agents = new AgentSchedules(store.schedules, { ...f.deps, topics, schedules });
    assert.deepEqual(f.click(id, 'confirm', 'ou_user', agents), {
      toast: { type: 'success', content: '定时任务已生效' },
    });
    await Promise.all(agents.drawing.values());
    assert.equal(store.data.schedules.length, 1);
    assert.equal(new Store(f.dir).data.schedules.length, 1);
  } finally {
    f.close();
  }
});
// ---- decided on the web page

test('a schedule that an agent submitted waits for the owner whole: its task is not cut, and its next runs are those of now', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    f.at('2026-11-06T10:00:00+08:00');
    const text = '总结昨天的提交，'.repeat(30);
    const { proposal } = await f.call('add', { ...weekdays930, task: text });
    assert.deepEqual((await f.agents.waitingProposals()).items, [
      {
        kind: 'proposal',
        topic: f.store.schedules.routes().find((x) => x.id === t.id),
        proposalId: proposal.id,
        name: '每日提交总结',
        schedule: '每周一至周五 09:30',
        mode: '独立运行',
        notes: ['时区 Asia/Shanghai，cron：30 9 * * 1-5', runMeaning],
        next: nextWeekdays.map((x) => at(x.replace(/ 周. /, 'T') + ':00+08:00')),
        task: text,
        since: at('2026-11-06T10:00:00+08:00'),
        expiresAt: at('2026-11-06T10:30:00+08:00'),
      },
    ]);
  } finally {
    f.close();
  }
});
test('a change that waits for the owner says what the schedule is before it: its short id, name, time and task', async () => {
  const f = agentsFixture();
  try {
    await openTopic(f, 'om_1');
    const s = f.schedules.add({ ...daily });
    await f.call('update', { id: s.id, name: '早报', cron: '0 10 * * *', task: '新的任务' });
    const [{ current, name, schedule, task }] = (await f.agents.waitingProposals()).items;
    assert.deepEqual([name, schedule, task], ['早报', '每天 10:00', '新的任务']);
    assert.deepEqual(current, {
      id: s.id.slice(0, 8),
      name: scheduleName(s),
      schedule: f.schedules.describeSchedule(s, f.clock.now).cronPhrase,
      task: s.task,
    });
  } finally {
    f.close();
  }
});
test('确认 and 取消 on the web page act as on the card, which says that they were decided on the web page; a proposal is decided once, whichever way comes first', async () => {
  const f = agentsFixture();
  try {
    const t = await openTopic(f, 'om_1');
    const lastLine = () => readScheduleCard(f.updated.at(-1)![2]).body.at(-1);
    const { proposal: added } = await f.call('add', weekdays930);
    await f.agents.decide(added.id, { action: 'confirm' });
    await f.drawn();
    const [s] = f.store.data.schedules;
    assert.deepEqual([s.name, s.createdBy], ['每日提交总结', { topicId: t.id, web: true }]);
    assert.deepEqual(new Store(f.dir).data.schedules[0].createdBy, { topicId: t.id, web: true });
    assert.equal(lastLine(), '已在网页上确认');
    assert.deepEqual(f.click(added.id, 'confirm'), { toast: { type: 'info', content: '这张卡片已失效' } });
    await assert.rejects(f.agents.decide(added.id, { action: 'cancel' }), { code: 'settled' });

    const { proposal: dropped } = await f.call('update', { id: s.id, cron: '0 10 * * *' });
    await f.agents.decide(dropped.id, { action: 'cancel' });
    await f.drawn();
    assert.equal(lastLine(), '已在网页上取消');
    assert.equal(f.store.data.schedules[0].cron, weekdays930.cron);

    const { proposal: clicked } = await f.call('add', { ...weekdays930, name: '另一个' });
    f.click(clicked.id, 'confirm');
    await assert.rejects(f.agents.decide(clicked.id, { action: 'confirm' }), { code: 'settled' });
    assert.equal(f.store.data.schedules.length, 2);
    for (const action of ['allow', undefined, 1])
      await assert.rejects(f.agents.decide(clicked.id, { action }), { code: 'invalid_request' });
  } finally {
    f.close();
  }
});
test('a proposal that expired is not listed and is refused on the web page as expired; one whose card is still being posted is not listed yet', async () => {
  const f = agentsFixture();
  try {
    await openTopic(f, 'om_1');
    const reply = f.topics.deps.reply;
    let post!: () => void;
    f.topics.deps.reply = (...args) =>
      new Promise((r) => {
        post = () => r(reply(...args));
      });
    const adding = f.call('add', weekdays930);
    await until(() => post !== undefined, 'the card is on its way');
    assert.deepEqual((await f.agents.waitingProposals()).items, []);
    post();
    const { proposal } = await adding;
    assert.equal((await f.agents.waitingProposals()).items.length, 1);
    f.clock.now = proposal.expiresAt;
    assert.deepEqual((await f.agents.waitingProposals()).items, []);
    await assert.rejects(f.agents.decide(proposal.id, { action: 'confirm' }), { code: 'settled', message: /已过期/ });
    await f.drawn();
    assert.deepEqual(f.store.data.schedules, []);
    assert.equal(readScheduleCard(f.updated.at(-1)![2]).title, '定时任务的确认已过期');
  } finally {
    f.close();
  }
});
test('a proposal confirmed on the web page that cannot take effect fails with the reason, which its card shows too', async () => {
  const f = agentsFixture();
  try {
    await openTopic(f, 'om_1');
    const s = f.schedules.add({ ...daily });
    const { proposal } = await f.call('update', { id: s.id, cron: '0 10 * * *' });
    f.schedules.remove(s.id);
    await assert.rejects(f.agents.decide(proposal.id, { action: 'confirm' }), {
      code: 'failed',
      message: '没有生效：定时任务不存在',
    });
    await f.drawn();
    assert.equal(readScheduleCard(f.updated.at(-1)![2]).body.at(-1), '没有生效：定时任务不存在');
    assert.deepEqual((await f.agents.waitingProposals()).items, []);
    await assert.rejects(f.agents.decide(proposal.id, { action: 'confirm' }), { code: 'settled' });
  } finally {
    f.close();
  }
});

test('the timer of the agent schedules checks for expired cards every interval from start until stop; starting twice keeps one timer', (t) => {
  // The clock is mocked: a real 5 ms interval ticks unevenly on a busy machine, which made the count of checks flaky.
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-agent-schedules-'));
  try {
    // Only the timer runs.
    const agents = new AgentSchedules(new Store(dir).schedules, { every: 5 } as DepsOf<typeof AgentSchedules>);
    let checks = 0;
    agents.expire = loose<typeof agents.expire>(() => {
      checks++;
    });
    agents.start();
    agents.start();
    t.mock.timers.tick(20);
    // One timer checks four times in 20 ms; a second one would make it eight.
    assert.equal(checks, 4);
    agents.stop();
    t.mock.timers.tick(20);
    assert.equal(checks, 4);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('a proposal of an unbound topic cannot be confirmed while cleanup is pending', async (t) => {
  const f = agentsFixture();
  t.after(f.close);
  const topic = await openTopic(f, 'om_1');
  const { proposal } = await f.call('add', weekdays930);
  topic.going = true;
  await assert.rejects(f.agents.decide(proposal.id, { action: 'confirm' }), { code: 'settled' });
  assert.equal(f.store.data.schedules.length, 0);
});

test('schedule diagnostics stay in the owner record and out of group run history', async (t) => {
  const f = agentFixture();
  t.after(() => f.close());
  f.at('2026-11-06T08:58:00+08:00');
  const s = f.schedules.add(daily);
  f.at('2026-11-06T09:00:00+08:00');
  await f.tick();
  const log = f.rt.log(f.m.id);
  log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'private error', category: 'network' } });
  await f.commit();
  assert.equal(f.schedules.runs(s.id)[0].reason, 'private error');
  await f.open('om_history');
  await f.settle();
  const answer = await f.call('runs', { id: s.id });
  assert.equal(answer.runs[0].reason, '网络错误');
  assert.doesNotMatch(JSON.stringify(answer), /private error/);
});
