import test from 'node:test';
import { namingPrompt } from '../capabilities/worktree-branch.mjs';
import { identify } from '../capabilities/commands.ts';
import { startableConfigs } from '../capabilities/agent-configs.ts';
import { topicLabels } from '../topics/topics.ts';

import { body } from '../testing/events.ts';
import type { SessionEvent } from '../sessions/session-types.ts';
import type { AgentConfig, Project } from '../capabilities/contracts.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Outcome } from '../tasks/task-types.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  agentTasksOf as fixtureTasksOf,
  allowed,
  assert,
  at,
  coded,
  daily,
  refOf,
  starts,
  direct,
  find,
  scheduleFixture,
  scheduleLogs,
  type Sent,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';

// What the card that tells the owners of a failed run of a schedule called name shows (see notifyFailure): the schedule by its name and
// without its id, the reason first, then which task, chat and run, and when. The schedules of these tests run every 5 minutes, and their
// task is that of the daily fixture.
const failureShown = (name: string, n: number, time: string, reason: string) => ({
  title: '定时任务运行失败',
  subtitle: `${name} · 每 5 分钟`,
  template: 'red',
  summary: `${name} 运行失败：${reason}`,
  body: [
    { fields: { 原因: reason } },
    { fields: { 任务: '总结昨天的提交', 聊天: '个人助手' } },
    { fields: { 运行: `第 ${n} 次`, 时间: time } },
  ],
});

// The runs of schedules in mode run: each is a session of its own on the session layer (see docs/sessions.md), over the machine event source of
// the fixture's runtime f.rt. The agent of the first run is a1 in f.rt, the next a2, and so on. Schedules in mode into are in runs-test.ts.

type Fixture = ReturnType<typeof scheduleFixture>;

const portal: Project = {
  id: 'pr',
  name: 'portal',
  description: '门户后台',
  repos: ['git@github.com:example/portal.git'],
  skills: [],
  workMode: 'isolated',
};
const dm: Binding = {
  id: 'dm',
  name: '私聊',
  appId: allowed.id,
  chatId: 'oc_dm',
  chatType: 'p2p',
  requireMention: false,
  enabled: true,
};

// The agent commands (norn task) of schedule fixture f as the composition root wires them (see server.ts): they find the run that an agent
// does through f.schedules, which is the latest that was built, and its session through f.sessions.
// send posts the root message of a topic that an agent binds itself to.
function agentTasksOf(f: Fixture, send: Parameters<typeof fixtureTasksOf>[1] = async () => 'om_root') {
  return fixtureTasksOf(f, send, {
    get runs() {
      return f.schedules;
    },
  });
}
// norn task end as agent sends it through the client of machine f.m.
function endAs(f: Fixture, agent: string, outcome: Outcome, reason: string) {
  return agentTasksOf(f).run(f.m, 'end', { agent, outcome, reason });
}
// The caller that the agent ref of the fixture's machine is (see Sessions.caller).
const callerOf = (f: Fixture, ref: string) =>
  identify(f.sessions, f.m, f.rt.owns(f.m.id, ref) ? { process: ref } : { agent: ref });
// What holds the agent ref of the fixture's machine: the run of a schedule, or the open topic, by its id.
function holderOf(f: Fixture, ref: string) {
  const caller = callerOf(f, ref);
  const run = f.schedules.runOf(caller);
  if (run) return { schedule: run.scheduleId, run: run.run };
  const topic = f.topics.topicOf(caller);
  return topic && { topic: topic.id };
}
// The agent ref of fixture f ends its turn, with text as its final reply when it is given, as the runtime then lists it.
function endTurn(f: Fixture, text?: string, ref = 'a1') {
  f.rt.stream(ref).finish(text);
}
const prompts = (f: Fixture) => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text as string);
const closed = (f: Fixture) => f.rt.calls.filter((c) => c[0] === 'close').map((c) => c[1].agent as string);
const removed = (f: Fixture) => f.dropped.map((d) => (d[1] as { topicId: string }).topicId);
const runId = (id: string, n: number) => `schedule-${id}-${n}`;
// What external consumer consumer, which a test subscribed to the session of a run, reads of it so far (see Sessions.consume).
async function watched(f: Fixture, consumer: string) {
  const events: SessionEvent[] = [];
  const stop = f.sessions.consume(consumer, (event) => {
    events.push(event);
  });
  await f.settle();
  stop();
  return events;
}
// Waits until condition holds, for work that never settles as a whole, such as a call that never answers.
async function until(condition: () => boolean) {
  for (let round = 0; round < 1000 && !condition(); round++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(condition(), 'the condition never came true');
}
// The configurations that a run in the background may be routed to: Claude in the default permission mode stops at a prompt in the terminal
// for every command that is not allowed in advance, and nobody is there to answer it.
const unattendedFixture = (modes: Record<string, AgentConfig['permissionMode']>) => {
  const f = scheduleFixture({ machines: [{ id: 'n', name: 'machine-c', enabled: true }] });
  f.store.data.agentConfigs = [
    { id: 'c', name: 'Claude 询问', machineId: 'm', kind: 'claude', permissionMode: modes.c },
    { id: 'c2', name: 'Claude 自动', machineId: 'n', kind: 'claude', permissionMode: modes.c2 },
    { id: 'c3', name: 'Claude 跳过', machineId: 'n', kind: 'claude', permissionMode: modes.c3 },
    { id: 'c4', name: 'Codex', machineId: 'n', kind: 'codex' },
    { id: 'c5', name: 'Agy', machineId: 'n', kind: 'agy' },
  ];
  f.store.data.defaultAgentConfigId = 'c';
  f.store.data.bindings.push(dm);
  return f;
};

test('at its time a schedule in mode run starts an agent in a session of its own, without a topic or a chat message, and once the agent reported the job done and its turn ended, records the run as done with its final reply as conclusion, closes the agent and removes its workspace', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add({ ...daily, name: '每日提交总结' });
    await f.tick();
    assert.deepEqual([f.posted, f.rt.calls, f.store.data.topics], [[], [], []]);
    f.at('2026-11-06T09:00:05+08:00');
    await Promise.all([f.schedules.tick(), f.schedules.tick()]);
    await f.tick();
    // Nothing posted in chat, no topic created.
    assert.deepEqual(f.posted, []);
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim', 'prompt'],
    );
    const [promptText] = prompts(f);
    // The agent reads which schedule it runs by its name and its id, which norn schedule takes.
    assert.ok(
      promptText.startsWith(`[定时任务「每日提交总结」（${s.id.slice(0, 8)}） · 第 1 次运行 · 2026-11-06 09:00]\n`),
      promptText.split('\n')[0],
    );
    assert.match(promptText, /不会发到飞书群里/);
    assert.match(promptText, /norn schedule send --text/);
    assert.match(promptText, /norn task bind/);
    assert.match(promptText, /norn task end --achieved --reason/);
    assert.match(promptText, /norn task end --dropped --reason/);
    assert.match(promptText, /总结昨天的提交/);
    const [session] = await f.sessions.list({ labels: { plugin: 'schedule', schedule: s.id }, open: true });
    const agent = session.spec.agent;
    assert.deepEqual(
      [session.spec.title, session.spec.labels, 'start' in agent && agent.start.group],
      ['定时任务「每日提交总结」 · 第 1 次', { plugin: 'schedule', schedule: s.id, run: '1' }, '飞书 · 个人助手'],
    );
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    await endAs(f, 'a1', 'achieved', '检查过了，一切正常');
    endTurn(f, '一切正常，无需通知');
    f.at('2026-11-06T09:01:00+08:00');
    await f.commit();
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(f.posted, []);
    assert.deepEqual(closed(f), ['a1']);
    assert.deepEqual(
      f.dropped.map((d) => d[1]),
      [
        {
          project: { id: 'g', repos: webapp.repos, workMode: 'isolated' },
          topicId: runId(s.id, 1),
          branch: 'feat/add-login',
        },
      ],
    );
    assert.deepEqual(f.schedules.runs(s.id), [
      {
        due: at('2026-11-06T09:00:00+08:00'),
        at: at('2026-11-06T09:00:05+08:00'),
        outcome: 'done',
        n: 1,
        endedAt: at('2026-11-06T09:01:00+08:00'),
        reason: '检查过了，一切正常',
        conclusion: '一切正常，无需通知',
      },
    ]);
    // Nothing is left to release: polling and ticking again close and remove nothing more.
    await f.commit();
    await f.tick();
    assert.deepEqual([closed(f).length, f.dropped.length], [1, 1]);
    assert.equal(f.store.data.schedules[0].releasing, undefined);
  } finally {
    f.close();
  }
});

test('a run whose machine stays cut off from herdr for 30 seconds is told once to the owners of the app of its schedule, in their direct chat, and the run goes on', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  // The apps and chats that the topics posted to outside a thread, as the owners' direct chats.
  const told: string[][] = [];
  const send = f.deps.send;
  f.deps.send = async (...args) => {
    told.push([args[0].id, args[1]]);
    return send(...args);
  };
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add({ ...daily, name: '每日提交总结' });
    f.at('2026-11-06T09:00:05+08:00');
    await f.schedules.tick();
    await f.tick();
    assert.deepEqual(prompts(f).length, 1);
    f.rt.down = coded('runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.sessions.unavailable('m', 'runtime_unreachable', 'norn 客户端与 herdr 断开连接');
    f.at('2026-11-06T09:00:40+08:00');
    await f.tick();
    await f.tick();
    assert.deepEqual(told, [['a', 'ou_user']]);
    assert.deepEqual(f.posted, []);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
  } finally {
    f.close();
  }
});

test('a run whose agent reported with norn task end that the job cannot be done fails with its reason once its turn ends, keeps its final reply, and its owner is told, never the group', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *', name: '周报' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    // The latest report of the agent counts.
    await endAs(f, 'a1', 'achieved', '周报写好了');
    assert.deepEqual(await endAs(f, 'a1', 'dropped', '周报目录没有写权限'), {
      schedule: s.id,
      run: 1,
      outcome: 'dropped',
      reason: '周报目录没有写权限',
    });
    // The report does not stop the agent: the run goes on until the turn ends.
    await f.commit();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    assert.deepEqual(closed(f), []);
    endTurn(f, '没能写入周报目录，权限被拒绝');
    await f.commit();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.conclusion], ['failed', '没能写入周报目录，权限被拒绝']);
    assert.match(run.reason!, /周报目录没有写权限/);
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [[allowed.id, 'ou_user']],
    );
    assert.deepEqual(
      readScheduleCard(f.posted[0][2].card),
      failureShown('周报', 1, '2026-11-06 09:05', 'Agent 放弃了：周报目录没有写权限'),
    );
  } finally {
    f.close();
  }
});

test('a run whose agent ends its turn without reporting the outcome with norn task end fails for that reason, keeps its final reply, and its owner is told', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    endTurn(f, '所有命令都被拒绝了，什么也没有写');
    await f.commit();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual(
      [run.outcome, run.reason, run.conclusion],
      ['failed', 'Agent 没有说明结果就结束了', '所有命令都被拒绝了，什么也没有写'],
    );
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [[allowed.id, 'ou_user']],
    );
    assert.deepEqual(
      readScheduleCard(f.posted[0][2].card),
      // A schedule without a name is called by the first line of its task.
      failureShown('总结昨天的提交', 1, '2026-11-06 09:05', 'Agent 没有说明结果就结束了'),
    );
  } finally {
    f.close();
  }
});

test('a run whose agent reported the job done but then went away fails as one whose agent exited, and its owner is told', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    await endAs(f, 'a1', 'achieved', '周报写好了');
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.reason], ['failed', 'Agent 会话意外退出']);
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [[allowed.id, 'ou_user']],
    );
  } finally {
    f.close();
  }
});

test('norn task end from an agent that has neither a topic nor a run is refused, and so is one from the agent of a run that has ended', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    const refusal = /这个 Agent 不属于 Bridge 的任何会话/;
    f.rt.unowned.add('a9');
    await assert.rejects(endAs(f, 'a9', 'achieved', '周报写好了'), refusal);
    await endAs(f, 'a1', 'achieved', '周报写好了');
    endTurn(f, '周报写好了');
    await f.commit();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
    await assert.rejects(endAs(f, 'a1', 'dropped', '不做了'), /进程已失效/);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
  } finally {
    f.close();
  }
});

test("a schedule run in mode run routes its project and branch like a topic: a group's isolated project gets a branch named from the task, which a topic started while the run is active does not get", async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    assert.deepEqual(
      f.naming.map((n) => n.prompt),
      [namingPrompt('总结昨天的提交')],
    );
    assert.deepEqual(
      f.prepared.map((p) => p[1]),
      [
        {
          project: { id: 'g', repos: webapp.repos, workMode: 'isolated' },
          topicId: runId(s.id, 1),
          branch: 'feat/add-login',
        },
      ],
    );
    assert.equal(f.store.data.schedules[0].active?.branch, 'feat/add-login');
    // The agent works in the project's layout, with the project's skills.
    assert.deepEqual(
      f.placed.map((p) => p.slice(1, 4)),
      [[`/ws/g/${runId(s.id, 1)}`, 'claude', ['helper', 'gone']]],
    );
    // A topic started while the run is active gets a deduplicated branch name (-2)
    await f.send({ messageId: 'om_concurrent', content: '同时开的话题' });
    assert.equal(f.store.data.topics[0].branch, 'feat/add-login-2');
  } finally {
    f.close();
  }
});

test('a schedule run in mode run of a direct chat has the model pick the project from the task text, or an empty directory when it picks none', async () => {
  const f = scheduleFixture({ binding: direct });
  withProjects(f, webapp, portal);
  f.fake.model = (prompt) =>
    prompt.includes('Requirement:\n总结昨天的提交')
      ? 'PROJECT=portal\nBRANCH=docs/daily-report\n'
      : 'PROJECT=NONE\nBRANCH=chore/x\n';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    assert.match(f.naming[0].prompt, /- portal: 门户后台/);
    assert.deepEqual(
      [f.store.data.schedules[0].active?.projectId, f.store.data.schedules[0].active?.branch],
      ['pr', 'docs/daily-report'],
    );
    // Run 1 ends its turn without a reply, which two polls confirm, so that run 2 can start.
    endTurn(f);
    await f.commit();
    await f.commit();
    assert.equal(f.store.data.schedules[0].active, undefined);
    f.schedules.update(s.id, { task: '随便聊聊' });
    f.at('2026-11-07T09:00:01+08:00');
    await f.tick();
    assert.deepEqual(
      [f.store.data.schedules[0].active?.projectId, f.store.data.schedules[0].active?.cwd],
      [undefined, `/ws/none/${runId(s.id, 2)}`],
    );
  } finally {
    f.close();
  }
});

test('a schedule in mode run skips a time while its previous run is still active, and runs again after the previous run finishes', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T10:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T10:05:00+08:00');
    await f.tick();
    f.at('2026-11-06T10:10:00+08:00');
    await f.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [
        ['running', 1, undefined],
        ['skipped', undefined, '上一次运行还没有结束'],
      ],
    );
    await endAs(f, 'a1', 'achieved', '第一次已经做完');
    endTurn(f, '做完了');
    await f.commit();
    f.at('2026-11-06T10:15:00+08:00');
    await f.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n]),
      [
        ['done', 1],
        ['skipped', undefined],
        ['running', 2],
      ],
    );
  } finally {
    f.close();
  }
});

test('norn schedule send posts a bot message with real @ mentions into the bound chat only, and replying to it opens a topic with the bot message as context, which a member opens like any topic of a member', async () => {
  const f = scheduleFixture({ config: { openToMembers: true } });
  f.b.access = 'members';
  f.chatMembers = [{ openId: 'ou_zhang', name: '张三' }];
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    const sent = await f.schedules.sendFromRun(callerOf(f, 'a1'), '线上接口 5xx 升高，@张三 看一下');
    assert.deepEqual(sent, { chat: '个人助手', messageIds: ['om_post_1'] });
    assert.equal(f.posted.length, 1);
    assert.equal(f.posted[0][1], 'oc_1');
    const cardJson = JSON.stringify(f.posted[0][2]);
    assert.match(cardJson, /<at id=ou_zhang><\/at>/);
    assert.equal(f.schedules.runs(s.id)[0].sentCount, 1);
    // An agent that no run of a schedule holds cannot send.
    await assert.rejects(f.schedules.sendFromRun(callerOf(f, 'other'), 'hi'), /当前 Agent 不是正在运行的独立定时任务/);
    await endAs(f, 'a1', 'achieved', '已提醒张三');
    endTurn(f, '已提醒张三');
    await f.commit();
    // Someone replies to om_post_1 in its thread and @-mentions the bot
    f.rt.calls.length = 0;
    await f.send({
      messageId: 'om_reply_1',
      rootId: 'om_post_1',
      threadId: 'omt_post_1',
      replyToMessageId: 'om_post_1',
      senderId: 'ou_zhang',
      senderName: '张三',
      mentionedBot: true,
      content: '我在看，先查一下最近的发布',
    });
    await f.settle();
    const [t] = f.store.data.topics;
    assert.equal(t.rootId, 'om_post_1');
    assert.equal(t.title, '我在看，先查一下最近的发布');
    const [promptedText] = prompts(f);
    assert.match(promptedText, /\[上下文：以下是此前定时任务/);
    assert.match(promptedText, /线上接口 5xx 升高，@张三 看一下/);
    assert.match(promptedText, /\[张三（群成员）\] 我在看，先查一下最近的发布/);
  } finally {
    f.close();
  }
});

test('an image in the text of norn schedule send is not uploaded: the message says its caption and path, or links to the web', async (t) => {
  const f = scheduleFixture();
  t.after(f.close);
  f.at('2026-11-06T09:00:00+08:00');
  f.schedules.add({ ...daily, cron: '*/5 * * * *' });
  f.at('2026-11-06T09:05:00+08:00');
  await f.tick();
  await f.schedules.sendFromRun(
    callerOf(f, 'a1'),
    '今天的数据：\n![趋势](out/trend.png)\n![看板](https://example.com/board.png)',
  );
  assert.deepEqual(
    f.posted.flatMap((p) => find(p[2], 'markdown').map((x) => x.content)),
    ['今天的数据：\n[图片：趋势，`out/trend.png`]\n[看板](https://example.com/board.png)'],
  );
});

test('norn schedule send turns an @name in the caption of an image into a mention, and sends a card that Feishu refuses for its images again without them', async (t) => {
  const f = scheduleFixture({ config: { openToMembers: true } });
  t.after(f.close);
  f.b.access = 'members';
  f.chatMembers = [{ openId: 'ou_zhang', name: '张三' }];
  f.at('2026-11-06T09:00:00+08:00');
  f.schedules.add({ ...daily, cron: '*/5 * * * *' });
  f.at('2026-11-06T09:05:00+08:00');
  await f.tick();
  const send = f.schedules.send;
  f.schedules.send = async (a, chatId, content) => {
    if (find(content, 'markdown').some((x) => x.content.includes('![写法]('))) {
      const reason = 'Failed to create card content, ext=ErrCode: 200570; ErrMsg: card contains invalid image keys; ';
      throw Object.assign(Error(reason), { code: 'format_error', cause: { response: { data: { code: 230099 } } } });
    }
    return send(a, chatId, content);
  };
  const sent = await f.schedules.sendFromRun(callerOf(f, 'a1'), '![@张三 的图](a.png)\n`![写法](x.png)`');
  assert.equal(sent.messageIds.length, 1);
  assert.deepEqual(
    f.posted.flatMap((p) => find(p[2], 'markdown').map((x) => x.content)),
    ['[图片：<at id=ou_zhang></at> 的图，`a.png`]\n`!\\[写法](x.png)`'],
  );
});

test("a run's agent that binds itself to a topic hands the run over at once: the run is done in that topic, its session is not closed or released, and the agent is never closed nor its workspace removed", async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    // /adopt does not offer the agent of a run.
    const groups = await f.topics.adoption.candidates();
    assert.deepEqual(groups[0].agents, []);
    assert.deepEqual(holderOf(f, 'a1'), { schedule: s.id, run: 1 });
    await f.sessions.subscribe(f.store.data.schedules[0].active!.session!, { external: 'watch' }, ['closed']);
    const bound = await agentTasksOf(f).run(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: '持续跟进告警' });
    // At once, without a commit or a tick.
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual(
      [run.outcome, run.topicId, run.conclusion],
      ['done', bound.topicId, '已绑定到话题「持续跟进告警」'],
    );
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(holderOf(f, 'a1'), { topic: bound.topicId });
    await assert.rejects(f.schedules.sendFromRun(callerOf(f, 'a1'), 'hi'), /当前 Agent 不是正在运行的独立定时任务/);
    await f.settle();
    // The session changed hands: it did not end.
    assert.deepEqual((await watched(f, 'watch')).map(body), []);
    // The agent goes on in the topic, claimed, and nothing of the run closes it or removes its workspace later.
    endTurn(f, '我会持续跟进');
    await f.commit();
    await f.tick();
    await f.commit();
    assert.deepEqual([closed(f), removed(f)], [[], []]);
    assert.deepEqual(
      f.rt.agents.map((a) => [a.ref, a.claimed]),
      [['a1', true]],
    );
    assert.deepEqual(f.schedules.runs(s.id), [run]);
  } finally {
    f.close();
  }
});

test("norn task bind from the agent of a run hands the run's session and workspace to the new topic: the same agent goes on, the topic's record names the workspace, its replies reach the topic's thread, the run is not the schedule's any more and is not reported as failed, and cleaning the topic up removes the workspace", async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    const active = f.store.data.schedules[0].active!;
    const workspace = runId(s.id, 1);
    assert.deepEqual([active.projectId, active.cwd, active.branch], ['g', `/ws/g/${workspace}`, 'feat/add-login']);
    const startsBefore = starts(f).length;
    const bound = await agentTasksOf(f).run(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: '持续跟进告警' });
    await f.settle();
    // The topic takes over the run's session, whose agent is the one that went on: nothing is started, closed or released.
    const t = f.store.data.topics.find((x) => x.id === bound.topicId)!;
    assert.equal(t.session, active.session);
    assert.equal(t.state, 'open');
    assert.equal(starts(f).length, startsBefore);
    assert.equal(refOf(f, t), 'a1');
    assert.deepEqual((await f.sessions.get(t.session!)).spec.labels, topicLabels(t.id));
    // The topic's record names the workspace of the run, which it owns from now on, and the place it holds.
    assert.deepEqual(
      [t.workspace, t.projectId, t.cwd, t.branch, t.machineId, t.agentConfigId],
      [workspace, 'g', active.cwd, active.branch, active.machineId, active.agentConfigId],
    );
    // The agent's later replies reach the thread of the new topic, through the task of the topic.
    f.replies.length = 0;
    f.says('a1', '我来持续跟进这个告警');
    await f.commit();
    assert.deepEqual(
      f.replies.map((r) => [r[2], JSON.stringify(r[3]).includes('我来持续跟进这个告警')]),
      [['om_root', true]],
    );
    // The run is over for the schedule, done in that topic, and nobody is told that it failed.
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.n, r.outcome, r.topicId]),
      [[1, 'done', t.id]],
    );
    assert.deepEqual(f.posted, []);
    assert.deepEqual([closed(f), removed(f)], [[], []]);
    // When the topic is cleaned up, the workspace of the run goes with it, and the agent is let go in its terminal.
    await f.topics.lifecycle.unbind('b');
    await f.settle();
    assert.deepEqual(removed(f), [workspace]);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'release').map((c) => c[1].agent),
      ['a1'],
    );
    assert.deepEqual(f.store.data.topics, []);
  } finally {
    f.close();
  }
});

test('the topics that the agent of a run opened or bound itself to remember that run, nobody follows the one it opened, and no norn task list shows them', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    let roots = 0;
    const posted: any[] = [];
    const api = agentTasksOf(f, async (_app, _chatId, content) => {
      posted.push((content as { card: object }).card);
      return `om_root_${++roots}`;
    });
    f.store.data.bindings.push({ ...f.b, id: 'dm', name: '私聊', chatId: 'oc_dm', chatType: 'p2p' });
    await api.run(f.m, 'open', { agent: 'a1', chat: '私聊', title: '看看告警', prompt: '查一下登录告警' });
    assert.deepEqual(readScheduleCard(posted[0]).body[0], { fields: { 名称: '看看告警', 来自: '总结昨天的提交' } });
    const inChat = { agent: 'a1', chat: '个人助手' };
    const opened = await api.run(f.m, 'open', { ...inChat, title: '修复登录告警', prompt: '查一下登录告警' });
    assert.equal(opened.notifies, false);
    const bound = await api.run(f.m, 'bind', { ...inChat, title: '持续跟进告警' });
    await f.settle();
    const topicOf = (id: string) => f.store.data.topics.find((t) => t.id === id)!;
    const run = { schedule: s.id, run: 1 };
    assert.deepEqual([topicOf(opened.topicId).openedBy, topicOf(bound.topicId).openedBy], [run, run]);
    assert.equal(topicOf(opened.topicId).subscribers, undefined);
    // The agent goes on as that of the bound topic, which opened neither of them.
    assert.deepEqual(await api.run(f.m, 'list', { agent: 'a1' }), { topics: [], earlier: 0 });
  } finally {
    f.close();
  }
});

test('the agent of a run that bound itself to a topic exits once it sat idle for 2 hours, as the agent of any topic does, and the topic stays open', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const bound = await agentTasksOf(f).run(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: '持续跟进告警' });
    await f.settle();
    endTurn(f, '我来持续跟进这个告警');
    await f.commit();
    const t = f.store.data.topics.find((x) => x.id === bound.topicId)!;
    f.at('2026-11-06T10:59:00+08:00');
    await f.tick();
    assert.deepEqual(closed(f), []);
    f.at('2026-11-06T11:01:00+08:00');
    await f.tick();
    assert.deepEqual(closed(f), ['a1']);
    assert.equal(t.state, 'open');
    // The session now belongs to the topic, whose id differs from the session id.
    f.config.model = 'new';
    await f.send({ messageId: 'om_follow', rootId: t.rootId, content: '继续' });
    await f.settle();
    assert.equal(f.launched.at(-1)![1].model, 'new');
  } finally {
    f.close();
  }
});

test('a run that times out while its agent binds itself to a topic is handed over to the topic, not failed: the agent is never closed', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    // Posting the root message of the topic takes a while, and the run's time is up meanwhile.
    let posted: ((id: string) => void) | undefined;
    const posting = new Promise<string>((resolve) => (posted = resolve));
    const bound = agentTasksOf(f, () => posting).run(f.m, 'bind', {
      agent: 'a1',
      chat: '个人助手',
      title: '持续跟进告警',
    });
    await until(() => posted !== undefined);
    f.at('2026-11-06T09:31:00+08:00');
    const ticked = f.tick();
    for (let round = 0; round < 20; round++) await new Promise((resolve) => setImmediate(resolve));
    posted!('om_root');
    const { topicId } = await bound;
    await ticked;
    await f.commit();
    await f.tick();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.topicId, run.conclusion], ['done', topicId, '已绑定到话题「持续跟进告警」']);
    assert.deepEqual([closed(f), removed(f), f.posted], [[], [], []]);
    assert.deepEqual(holderOf(f, 'a1'), { topic: topicId });
  } finally {
    f.close();
  }
});

test('the agent of a run that ended cannot bind itself to a topic while its session is still closing: nothing is posted and no topic holds it', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    // The machine takes its time to close the agent of the run that ended.
    let closing = false;
    f.rt.on.close = () => {
      closing = true;
      return new Promise(() => {});
    };
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    void f.commit();
    await until(() => closing);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
    let sent = 0;
    const send = async () => {
      sent += 1;
      return 'om_root';
    };
    await assert.rejects(
      agentTasksOf(f, send).run(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: '持续跟进告警' }),
      /自动化任务的独立运行已经结束/,
    );
    assert.deepEqual([sent, f.store.data.topics], [0, []]);
    assert.equal(f.topics.topicOf(callerOf(f, 'a1')), undefined);
  } finally {
    f.close();
  }
});

test('each run of a schedule is routed like a topic with the task as its text: it runs as the configuration that the model picks among those that can run it, and when none can, the run fails with the reason and the owner is told', async () => {
  const f = scheduleFixture({ machines: [{ id: 'n', name: 'machine-c', enabled: true }] });
  f.store.data.agentConfigs.push({ id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex' });
  f.store.data.defaultAgentConfigId = 'c';
  f.store.data.bindings.push(dm);
  f.fake.model = (prompt) => (prompt.includes('Requirement:\n总结昨天的提交') ? 'AGENT=machine-c · Codex' : 'AGENT=x');
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    const later = f.schedules.add({ ...daily, cron: '30 9 * * *' });
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const active = f.store.data.schedules[0].active!;
    assert.deepEqual([active.agentConfigId, active.machineId], ['c2', 'n']);
    assert.deepEqual(
      f.launched.map(([machine, params]) => [machine, (params as Sent).kind]),
      [['n', 'codex']],
    );
    // The binding is a group whose project is fixed: the prompt names it.
    assert.match(f.naming[0].prompt, /\n\nThe requirement belongs to this project:\n- work\n\nAgent configurations:\n/);
    f.store.data.machines[0].enabled = false;
    f.rt.hosts.n = {
      agents: [],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-c 离线：它的 Bridge 客户端没有连上'),
    };
    f.naming.length = 0;
    f.at('2026-11-06T09:30:00+08:00');
    await f.tick();
    const failed = f.schedules.runs(later.id).at(-1)!;
    assert.deepEqual(
      [failed.outcome, failed.reason, f.naming.length, f.launched.length],
      ['failed', 'Agent 启动失败：能用的 Agent 配置所在的机器都不在线', 0, 1],
    );
    // The owner's direct chat is told; the first run, which timed out at the same tick, is told about too.
    const told = f.posted.filter((p) =>
      JSON.stringify(p).includes('Agent 启动失败：能用的 Agent 配置所在的机器都不在线'),
    );
    assert.deepEqual(
      told.map((p) => p[1]),
      ['oc_dm'],
    );
  } finally {
    f.close();
  }
});

test('a schedule of a binding that fixes an agent configuration runs as it without asking the model; when its machine is offline the run fails naming it and the owner is told, with no other configuration tried', async () => {
  const f = scheduleFixture({
    machines: [{ id: 'n', name: 'machine-c', enabled: true }],
    binding: { agentConfigId: 'c2' },
  });
  f.store.data.agentConfigs.push({ id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex' });
  f.store.data.bindings.push(dm);
  f.fake.model = () => Error('the model must not be asked');
  try {
    f.at('2026-11-06T08:30:00+08:00');
    const s = f.schedules.add(daily);
    const later = f.schedules.add({ ...daily, cron: '30 9 * * *' });
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const active = f.store.data.schedules[0].active!;
    assert.deepEqual([active.agentConfigId, active.machineId, f.naming.length], ['c2', 'n', 0]);
    f.rt.hosts.n = {
      agents: [],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-c 离线：它的 Bridge 客户端没有连上'),
    };
    f.at('2026-11-06T09:30:00+08:00');
    await f.tick();
    const failed = f.schedules.runs(later.id).at(-1)!;
    const reason = 'Agent 启动失败：这个群固定的 Agent 配置「machine-c · Codex」所在的机器不在线';
    assert.deepEqual([failed.outcome, failed.reason, f.naming.length, s.id === later.id], ['failed', reason, 0, false]);
    assert.ok(f.posted.some((p) => p[1] === 'oc_dm' && JSON.stringify(p).includes(reason)));
  } finally {
    f.close();
  }
});

test('a run of a schedule never offers the model a Claude configuration that asks before each command, but keeps the others', async () => {
  const f = unattendedFixture({ c: 'default', c2: 'auto', c3: 'bypassPermissions' });
  f.fake.model = () => 'AGENT=x';
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const offered = f.naming[0].prompt;
    for (const name of ['Claude 自动', 'Claude 跳过', 'Codex', 'Agy']) assert.match(offered, new RegExp(name), name);
    assert.doesNotMatch(offered, /Claude 询问/);
    // The default configuration cannot run it, so the first that can does.
    assert.equal(f.store.data.schedules[0].active!.agentConfigId, 'c2');
  } finally {
    f.close();
  }
});

test('a Claude configuration without a permission mode counts as the default one, so a run of a schedule does not route to it', async () => {
  const f = unattendedFixture({ c: undefined, c2: undefined, c3: undefined });
  f.store.data.agentConfigs = f.store.data.agentConfigs.slice(0, 3);
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const failed = f.schedules.runs(f.store.data.schedules[0].id).at(-1)!;
    assert.deepEqual([failed.outcome, f.launched.length], ['failed', 0]);
  } finally {
    f.close();
  }
});

test('a run of a schedule whose only configurations ask before each command fails with the reason, tells the owner, and a topic still gets them', async () => {
  const f = unattendedFixture({ c: 'default', c2: 'default', c3: 'default' });
  f.store.data.agentConfigs = f.store.data.agentConfigs.slice(0, 3);
  const reason =
    'Agent 启动失败：没有不用确认就能运行的 Agent 配置：独立运行没有人回答权限请求，权限模式为 default 的 Claude 配置不会被选';
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const failed = f.schedules.runs(f.store.data.schedules[0].id).at(-1)!;
    assert.deepEqual([failed.outcome, failed.reason, f.naming.length, f.launched.length], ['failed', reason, 0, 0]);
    assert.ok(f.posted.some((p) => p[1] === 'oc_dm' && JSON.stringify(p).includes(reason)));
    const online = () => true;
    assert.deepEqual(
      startableConfigs(f.store.data, online, { members: false }).map((c) => c.id),
      ['c', 'c2', 'c3'],
    );
    assert.throws(() => startableConfigs(f.store.data, online, { members: false, unattended: true }), {
      code: 'no_unattended_configs',
    });
  } finally {
    f.close();
  }
});

test('a schedule of a binding that fixes a configuration that asks before each command still runs as it', async () => {
  const f = scheduleFixture({ binding: { agentConfigId: 'c' }, config: { permissionMode: 'default' } });
  f.fake.model = () => Error('the model must not be asked');
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    assert.equal(f.store.data.schedules[0].active!.agentConfigId, 'c');
  } finally {
    f.close();
  }
});

test('startableConfigs leaves out a configuration that is for runs through the interface only, and refuses it as a fixed or chosen one', () => {
  const f = unattendedFixture({ c: 'dontAsk', c2: 'dontAsk', c3: 'dontAsk' });
  try {
    f.store.data.agentConfigs[0].apiOnly = true;
    const online = () => true;
    const ids = (unattended: boolean) =>
      startableConfigs(f.store.data, online, { members: false, unattended }).map((c) => c.id);
    assert.deepEqual([ids(false).includes('c'), ids(true).includes('c')], [false, false]);
    assert.throws(() => startableConfigs(f.store.data, online, { members: false, fixedConfigId: 'c' }), {
      code: 'fixed_config_missing',
      message: /只给接口运行用/,
    });
  } finally {
    f.close();
  }
});

test('a run that times out or cannot start its agent fails, and only the direct chats of the owners are told, never a group', async () => {
  const f = scheduleFixture();
  f.store.data.bindings.push(dm);
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    f.at('2026-11-06T09:35:00+08:00');
    await f.tick();
    // Run 1 timed out, and the time of 09:35 then started run 2; the times in between, which nothing ticked, were missed.
    assert.deepEqual(
      f.schedules
        .runs(s.id)
        .filter((r) => r.outcome !== 'missed')
        .map((r) => [r.n, r.outcome, r.reason]),
      [
        [1, 'failed', '运行超过 30 分钟超时，已中止'],
        [2, 'running', undefined],
      ],
    );
    assert.deepEqual(
      f.posted.map((p) => p[1]),
      ['oc_dm'],
    );
    assert.match(JSON.stringify(f.posted[0][2]), /运行超过 30 分钟超时，已中止/);
    assert.deepEqual(closed(f), ['a1']);
    // With two enabled direct chats of the app, each of them is told, and the group chat (oc_1) never is.
    endTurn(f, undefined, 'a2');
    await f.commit();
    await f.commit();
    f.store.data.bindings = f.store.data.bindings.filter((x) => x.id !== 'dm');
    f.store.data.bindings.push({ ...dm, id: 'dm1', chatId: 'oc_dm1' }, { ...dm, id: 'dm2', chatId: 'oc_dm2' });
    f.posted.length = 0;
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:40:00+08:00');
    await f.tick();
    assert.deepEqual(
      [f.schedules.runs(s.id).at(-1)!.outcome, f.schedules.runs(s.id).at(-1)!.reason],
      ['failed', 'Agent 启动失败：no live terminal'],
    );
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [
        [allowed.id, 'oc_dm1'],
        [allowed.id, 'oc_dm2'],
      ],
    );
  } finally {
    f.close();
  }
});

test('a question of the agent fails the run at the first commit that shows it, and a prompt in its terminal at the second, both as blocked; the agent is closed', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    const questions = [{ question: '发到哪个群', header: '', options: [{ label: '个人助手' }], multiSelect: false }];
    f.rt.requests.a1 = [{ id: 7, kind: 'question', toolName: 'AskUserQuestion', inputPreview: '', questions }];
    f.rt.stream('a1').open(7);
    await f.commit();
    assert.deepEqual(
      [f.schedules.runs(s.id)[0].outcome, f.schedules.runs(s.id)[0].reason],
      ['failed', 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止'],
    );
    assert.deepEqual(closed(f), ['a1']);
    f.at('2026-11-06T09:10:00+08:00');
    await f.tick();
    const stuck = f.rt.agents.find((a) => a.ref === 'a2')!;
    Object.assign(stuck, { status: 'blocked', stateSeq: stuck.stateSeq + 1 });
    await f.commit();
    assert.equal(f.schedules.runs(s.id)[1].outcome, 'running');
    f.rt.stream('a2').emit({ type: 'stuck' });
    await f.commit();
    assert.deepEqual(
      [f.schedules.runs(s.id)[1].outcome, f.schedules.runs(s.id)[1].reason],
      ['failed', 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止'],
    );
    assert.deepEqual(closed(f), ['a1', 'a2']);
    assert.equal(f.posted.length, 2);
  } finally {
    f.close();
  }
});

test('a run that times out while its machine is offline fails at 30 minutes, and its agent is closed and its workspace removed once the machine is back; meanwhile the next time runs on another configuration that is online', async () => {
  const f = scheduleFixture({ binding: direct, machines: [{ id: 'n', name: 'machine-c', enabled: true }] });
  f.store.data.projects = [];
  f.store.data.agentConfigs.push({ id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex' });
  f.fake.model = () => 'AGENT=machine-b · Claude';
  // Machine n has a runtime of its own, which stays online while that of machine m, f.rt, goes offline.
  f.rt.hosts.n = { agents: [], replies: {}, toolCalls: {}, requests: {} };
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/30 * * * *' });
    f.at('2026-11-06T09:30:00+08:00');
    await f.tick();
    assert.equal(f.store.data.schedules[0].active!.machineId, 'm');
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    f.at('2026-11-06T10:00:00+08:00');
    await f.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.n, r.outcome, r.reason]),
      [
        [1, 'failed', '运行超过 30 分钟超时，已中止'],
        [2, 'running', undefined],
      ],
    );
    assert.equal(f.store.data.schedules[0].active!.machineId, 'n');
    assert.deepEqual(
      f.rt.agents.map((a) => a.ref),
      ['a1'],
    );
    assert.deepEqual(removed(f), []);
    f.rt.down = undefined;
    await f.tick();
    assert.deepEqual(f.rt.agents, []);
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    assert.deepEqual(f.store.data.schedules[0].releasing, undefined);
  } finally {
    f.close();
  }
});

test('a run that runs while the control plane restarts goes on: it ends done with the report its agent made before the restart and its final reply, and its prompt was typed once', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    await endAs(f, 'a1', 'achieved', '检查过了，一切正常');
    await f.restartRuns();
    endTurn(f, '一切正常');
    await f.commit();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.reason, run.conclusion], ['done', '检查过了，一切正常', '一切正常']);
    assert.equal(prompts(f).length, 1);
    assert.deepEqual(closed(f), ['a1']);
  } finally {
    f.close();
  }
});

test('a run whose start a restart of the control plane cut before its session was recorded fails as interrupted and the owner is told; the session that its start opened is closed and its workspace removed', async () => {
  const f = scheduleFixture({ binding: direct });
  f.store.data.projects = [];
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // The control plane stops after the session opened, before the run recorded it.
    let opened = false;
    f.sessions.subscribe = () => {
      opened = true;
      return new Promise(() => {});
    };
    f.at('2026-11-06T09:05:00+08:00');
    void f.schedules.tick();
    await until(() => opened);
    await f.restartRuns();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.reason], ['failed', 'Bridge 重启，这次运行中断了']);
    assert.deepEqual(
      f.posted.map((p) => p[1]),
      ['oc_1'],
    );
    assert.deepEqual(await f.sessions.list({ labels: { plugin: 'schedule' }, open: true }), []);
    assert.deepEqual([closed(f), f.rt.agents, removed(f)], [['a1'], [], [runId(s.id, 1)]]);
    assert.deepEqual(prompts(f), []);
  } finally {
    f.close();
  }
});

test('a run that ended while its workspace could not be removed has it removed after a restart of the control plane, once its machine is online', async () => {
  const f = scheduleFixture({ binding: direct });
  f.store.data.projects = [];
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    f.fake.fail.remove = Error('目录被占用');
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    await f.commit();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
    delete f.fake.fail.remove;
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    await f.restartRuns();
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    f.rt.down = undefined;
    await f.tick();
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 1)]);
    await f.tick();
    assert.equal(f.dropped.length, 2);
    assert.equal(f.store.data.schedules[0].releasing, undefined);
  } finally {
    f.close();
  }
});

test('a turn whose idle state shows one commit before its reply keeps the reply as the conclusion of the run', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    await endAs(f, 'a1', 'achieved', '周报写好了');
    await f.commit();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    endTurn(f, '周报已经写到共享目录');
    await f.commit();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.conclusion], ['done', '周报已经写到共享目录']);
  } finally {
    f.close();
  }
});

test('an agent that exits before the prompt reached it is started again and the run goes on', async () => {
  const f = scheduleFixture({ config: { model: 'old' } });
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // The agent goes away just as it gets the prompt.
    f.rt.on.prompt = (params, run) => {
      f.config.model = 'new';
      f.rt.stream('a1').exit();
      return run(params);
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    await f.commit();
    assert.deepEqual(prompts(f).length, 2);
    assert.deepEqual(
      f.launched.map(([, start]) => start.model),
      ['old', 'old'],
    );
    assert.deepEqual(
      f.rt.agents.map((a) => a.ref),
      ['a2'],
    );
    await endAs(f, 'a2', 'achieved', '做完了');
    endTurn(f, '做完了', 'a2');
    await f.commit();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.reason]),
      [['done', '做完了']],
    );
  } finally {
    f.close();
  }
});

test('a branch stays taken while the workspace of a run that ended on it is not removed yet, and is free again once it is', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    assert.equal(f.store.data.schedules[0].active!.branch, 'feat/add-login');
    f.fake.fail.remove = Error('目录被占用');
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    await f.commit();
    assert.equal(f.store.data.schedules[0].active, undefined);
    await f.send({ messageId: 'om_one', content: '第一个话题' });
    assert.equal(f.store.data.topics[0].branch, 'feat/add-login-2');
    delete f.fake.fail.remove;
    // A removal that failed is tried again a minute later.
    f.at('2026-11-06T09:06:01+08:00');
    await f.tick();
    await f.send({ messageId: 'om_two', content: '第二个话题' });
    assert.equal(f.store.data.topics[1].branch, 'feat/add-login');
  } finally {
    f.close();
  }
});

test('a removal that the client of the machine did not take, since it dropped right after the release found it online, is tried again by the next tick once the client is back, not after a wait', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    f.fake.fail.remove = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    await f.commit();
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    delete f.fake.fail.remove;
    f.at('2026-11-06T09:05:10+08:00');
    await f.tick();
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 1)]);
    assert.equal(f.store.data.schedules[0].releasing, undefined);
  } finally {
    f.close();
  }
});

test('a run whose start stopped waiting for its workspace, which the machine may still be preparing, has the machine remove that workspace once the run ended, and the next run is not given its branch until it is removed', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  const branches = () => f.prepared.map((p) => (p[1] as { branch?: string }).branch);
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // The control plane stops waiting while the machine goes on with the clone, and the machine cannot remove the workspace at first.
    f.fake.fail.prepare = coded('timeout', '准备工作目录超时');
    f.fake.fail.remove = Error('目录被占用');
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    delete f.fake.fail.prepare;
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'failed');
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    // The next run, which the model names the same, does not get the branch that the first one's workspace may have checked out.
    f.at('2026-11-06T09:10:00+08:00');
    await f.tick();
    assert.deepEqual(branches(), ['feat/add-login', 'feat/add-login-2']);
    // Once the machine removed the first workspace, its branch is free again.
    delete f.fake.fail.remove;
    f.at('2026-11-06T09:13:00+08:00');
    await f.tick();
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 1), runId(s.id, 1)]);
    await f.send({ messageId: 'om_one', content: '新话题' });
    await f.settle();
    assert.deepEqual(branches(), ['feat/add-login', 'feat/add-login-2', 'feat/add-login']);
  } finally {
    f.close();
  }
});

test('where the agent of a run works, as the commands of agents read it: the schedule and the run, the project of the run or else of the binding, the chat of the binding, and when a message that triggered the run was sent, for a time that is a finite number', async () => {
  const f = scheduleFixture();
  f.store.data.projects = [];
  delete f.b.defaultProjectId;
  try {
    const s = f.schedules.add({ bindingId: 'b', mode: 'run', trigger: 'message', task: '看一下告警' });
    const message = (messageId: string, createTime: number) => ({
      messageId,
      chatId: 'oc_1',
      senderId: 'cli_alert',
      senderName: '告警助手',
      createTime,
      contentType: 'text',
      content: '告警',
    });
    // Both messages come before the run starts, which takes them both.
    await Promise.all([
      f.schedules.receiveMessage('b', message('om_alert_1', 1700000123000)),
      f.schedules.receiveMessage('b', message('om_alert_2', 1700000456000)),
    ]);
    await f.settle();
    const caller = callerOf(f, 'a1');
    const place = () => {
      const { messageTime, ...rest } = f.schedules.runPlaceOf(caller)!;
      return { ...rest, times: ['om_alert_1', 'om_alert_2', 'om_other'].map(messageTime) };
    };
    assert.deepEqual(place(), {
      schedule: s.id,
      run: 1,
      chatId: 'oc_1',
      chatName: f.b.name,
      times: [1700000123000, 1700000456000, undefined],
    });
    // A time in the record that is not a finite number gives that message no time.
    f.store.data.schedules[0].active!.triggerMessages![1].createTime = NaN;
    assert.deepEqual(place().times, [1700000123000, undefined, undefined]);
    // The run went without a project; the binding has one by now, which the run counts as its own.
    withProjects(f, webapp);
    f.b.defaultProjectId = 'g';
    assert.equal(place().project, 'g');
  } finally {
    f.close();
  }
});

test('a schedule deleted while a run that never had its workspace prepared waits on a disabled machine goes at once, and the branch that routing reserved for the run is free again', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  const machine = f.store.data.machines.find((x) => x.id === 'm')!;
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // While the model names the branch, the project is deleted and the machine disabled: routing reserves the branch, and the start of the
    // run fails before the machine is asked to prepare anything.
    const model = f.fake.model;
    f.fake.model = (prompt) => {
      f.store.data.projects = [];
      machine.enabled = false;
      return model(prompt);
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    f.fake.model = model;
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'failed');
    f.schedules.remove(s.id);
    await f.tick();
    assert.deepEqual([f.store.data.schedules, f.prepared, removed(f)], [[], [], []]);
    // A topic routed once the project and the machine are back gets the name.
    withProjects(f, webapp);
    machine.enabled = true;
    await f.send({ messageId: 'om_one', content: '新话题' });
    assert.equal(f.store.data.topics[0].branch, 'feat/add-login');
  } finally {
    f.close();
  }
});

test('a run whose start a restart of the control plane cut while its workspace was being prepared has the machine remove that workspace', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // The machine made the workspace, and the control plane stops while the skills are placed in it.
    f.fake.placing = new Promise(() => {});
    f.at('2026-11-06T09:05:00+08:00');
    void f.schedules.tick();
    await until(() => f.placed.length === 1);
    assert.equal(f.workspaces().length, 1);
    await f.restartRuns();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'failed');
    assert.deepEqual([removed(f), f.workspaces()], [[runId(s.id, 1)], []]);
  } finally {
    f.close();
  }
});

test('two runs of schedules routed at the same time get different branches, though the model names the same one for both', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    f.schedules.add(daily);
    f.schedules.add({ ...daily, task: '总结昨天的评审' });
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    const branches = f.prepared.map((p) => (p[1] as { branch?: string }).branch).sort();
    assert.deepEqual(branches, ['feat/add-login', 'feat/add-login-2']);
  } finally {
    f.close();
  }
});

test('a workspace that its machine kept, with changes that are not committed or with commits on its branch, keeps the name of its branch', async () => {
  for (const kept of [{ remove: coded('uncommitted_changes', 'webapp 里有未提交的改动') }, { kept: true }] as {
    remove?: Error;
    kept?: boolean;
  }[]) {
    const f = scheduleFixture();
    withProjects(f, webapp);
    f.b.defaultProjectId = 'g';
    try {
      f.at('2026-11-06T09:00:00+08:00');
      f.schedules.add({ ...daily, cron: '*/5 * * * *' });
      f.at('2026-11-06T09:05:00+08:00');
      await f.tick();
      if (kept.remove) f.fake.fail.remove = kept.remove;
      if (kept.kept) f.fake.fail.kept = true;
      await endAs(f, 'a1', 'achieved', '做完了');
      endTurn(f, '做完了');
      await f.commit();
      // The run let its workspace go: the machine was asked to remove it once, and is not asked again later.
      assert.equal(f.dropped.length, 1);
      f.at('2026-11-06T09:07:00+08:00');
      await f.tick();
      assert.equal(f.dropped.length, 1);
      await f.send({ messageId: 'om_one', content: '新话题' });
      await f.settle();
      assert.equal((f.prepared.at(-1)![1] as Sent).branch, 'feat/add-login-2');
    } finally {
      f.close();
    }
  }
});

test('the release of a run that ended holds up neither the events of the next run nor a hand-over, and is not started again while it is under way', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    // The machine does not answer the removal of a workspace until the end of the test.
    let answer: (() => void) | undefined;
    f.fake.removing = new Promise<void>((resolve) => (answer = resolve));
    const outcomes = () => f.schedules.runs(s.id).map((r) => [r.n, r.outcome, r.topicId ?? r.conclusion]);
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    void f.commit();
    await until(() => removed(f).length === 1);
    // The next run starts, and its events end it, while the removal of the first run's workspace hangs.
    f.at('2026-11-06T09:10:00+08:00');
    void f.tick();
    await until(() => prompts(f).length === 2);
    await endAs(f, 'a2', 'achieved', '也做完了');
    endTurn(f, '第二次的结论', 'a2');
    void f.commit();
    await until(() => f.schedules.runs(s.id).at(-1)!.outcome === 'done');
    // The agent of the run after it binds itself to a topic meanwhile.
    f.at('2026-11-06T09:15:00+08:00');
    void f.tick();
    await until(() => prompts(f).length === 3);
    const bound = await agentTasksOf(f).run(f.m, 'bind', { agent: 'a3', chat: '个人助手', title: '持续跟进告警' });
    assert.deepEqual(outcomes(), [
      [1, 'done', '做完了'],
      [2, 'done', '第二次的结论'],
      [3, 'done', bound.topicId],
    ]);
    await until(() => !f.rt.agents.some((a) => a.ref === 'a2'));
    void f.tick();
    void f.tick();
    await until(() => removed(f).length === 2);
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 2)]);
    assert.deepEqual(closed(f), ['a1', 'a2']);
    answer!();
    await f.settle();
    assert.equal(f.store.data.schedules[0].releasing, undefined);
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 2)]);
  } finally {
    f.close();
  }
});

test('a workspace that a run left with changes that are not committed stays where it is, and is not tried again', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    f.fake.fail.remove = coded('uncommitted_changes', 'webapp 里有未提交的改动');
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    await f.commit();
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    assert.equal(f.store.data.schedules[0].releasing, undefined);
    f.at('2026-11-06T12:00:00+08:00');
    await f.tick();
    await f.restartRuns();
    await f.tick();
    assert.deepEqual(removed(f), [runId(s.id, 1)]);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
  } finally {
    f.close();
  }
});

test('a release that fails is tried again after a wait that doubles, not on every tick, and only its first failure is logged', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    f.fake.fail.remove = Error('目录被占用');
    await endAs(f, 'a1', 'achieved', '做完了');
    endTurn(f, '做完了');
    await f.commit();
    const errors = () => scheduleLogs(f).filter(([level]) => level === 'error').length;
    const attempts: number[] = [];
    // A tick every 10 seconds for five minutes.
    for (let second = 10; second <= 300; second += 10) {
      f.clock.now = at('2026-11-06T09:00:00+08:00') + second * 1000;
      await f.tick();
      attempts.push(removed(f).length);
    }
    // The first attempt when the run ended, the second a minute later, the third two minutes after that, the fourth four minutes after.
    assert.deepEqual([attempts[4], attempts[5], attempts[16], attempts[17], attempts[29]], [1, 2, 2, 3, 3]);
    assert.equal(errors(), 1);
    delete f.fake.fail.remove;
    f.at('2026-11-06T09:09:10+08:00');
    await f.tick();
    assert.deepEqual(removed(f), [runId(s.id, 1), runId(s.id, 1), runId(s.id, 1), runId(s.id, 1)]);
    assert.equal(f.store.data.schedules[0].releasing, undefined);
    assert.equal(errors(), 1);
  } finally {
    f.close();
  }
});

test('every owner of an app without a direct chat binding gets the failure notice, and one that Feishu refuses, such as an owner outside the availability of the app, is only logged and goes nowhere else', async () => {
  const f = scheduleFixture();
  const owners = allowed.allowedUsers;
  allowed.allowedUsers = ['ou_user', 'ou_second'];
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [
        [allowed.id, 'ou_user'],
        [allowed.id, 'ou_second'],
      ],
    );
    assert.deepEqual(
      f.posted.map(([, , content]) => readScheduleCard(content.card).title),
      ['定时任务运行失败', '定时任务运行失败'],
    );
    assert.deepEqual((readScheduleCard(f.posted[0][2].card).body[2] as { fields: object }).fields, {
      运行: '第 1 次',
      时间: '2026-11-06 09:05',
    });
    // Feishu refuses every post now: each owner is tried once, and nothing goes to the group instead.
    f.posted.length = 0;
    f.postFails = coded(230013, 'Bot has NO availability to this user.');
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:10:00+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)!.outcome, 'failed');
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [
        [allowed.id, 'ou_user'],
        [allowed.id, 'ou_second'],
      ],
    );
  } finally {
    allowed.allowedUsers = owners;
    f.close();
  }
});

test('a reply to the failure notice in a direct chat of the owner that has no binding goes to the topic whose agent submitted the schedule, and opens no topic and no binding card', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: '每 5 分钟检查一次' });
    await f.settle();
    const [topic] = f.store.data.topics;
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *', createdBy: { topicId: topic.id, openId: 'ou_user' } });
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)!.outcome, 'failed');
    const [[, to]] = f.posted;
    assert.equal(to, 'ou_user');
    f.rt.on.start = undefined;
    f.rt.calls.length = 0;
    const reply = {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_owner',
      chatType: 'p2p',
      rawContentType: 'text',
      messageId: 'om_2',
      rootId: 'om_post_1',
      replyToMessageId: 'om_post_1',
      content: '为什么失败了',
    } as NormalizedMessage;
    assert.equal(f.topics.handleUnbound(allowed, reply), true);
    await f.topics.queue(topic, () => {});
    assert.deepEqual(
      f.store.data.topics.map((t) => t.id),
      [topic.id],
    );
    assert.deepEqual(prompts(f), ['为什么失败了']);
    // Any other message of that chat is not for the topics, and gets the binding card as before.
    assert.equal(
      f.topics.handleUnbound(allowed, { ...reply, messageId: 'om_3', rootId: '', replyToMessageId: '' }),
      false,
    );
  } finally {
    f.close();
  }
});

test('a schedule deleted during a run is gone from the lists and the commands at once, and its record goes once the run is over, its session closed and its workspace removed, which waits for an offline machine and outlives a restart; nobody is told of a failure', async () => {
  const f = scheduleFixture({ binding: direct });
  f.store.data.projects = [];
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    f.rt.down = coded('client_offline', '机器 machine-b 离线：它的 Bridge 客户端没有连上');
    f.schedules.remove(s.id);
    await f.settle();
    assert.deepEqual([f.schedules.list(), f.schedules.consoleList()], [[], []]);
    assert.throws(() => f.schedules.get(s.id), /定时任务不存在/);
    assert.throws(() => f.schedules.remove(s.id), /定时任务不存在/);
    assert.deepEqual([f.rt.agents.map((a) => a.ref), removed(f)], [['a1'], []]);

    await f.restartRuns();
    f.rt.down = undefined;
    await f.tick();
    await f.commit();
    assert.deepEqual([f.rt.agents, removed(f)], [[], [runId(s.id, 1)]]);
    assert.deepEqual(f.store.data.schedules, []);
    assert.deepEqual(f.posted, []);
  } finally {
    f.close();
  }
});

test('a schedule deleted while the start of its run opened a session that the run had not recorded yet has that session closed after a restart of the control plane, its workspace removed and its record deleted; nobody is told', async () => {
  const f = scheduleFixture({ binding: direct });
  f.store.data.projects = [];
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // The control plane stops after the session opened, before the run recorded it, and the schedule was deleted in between.
    let opened = false;
    f.sessions.subscribe = () => {
      opened = true;
      return new Promise(() => {});
    };
    f.at('2026-11-06T09:05:00+08:00');
    void f.schedules.tick();
    await until(() => opened);
    f.schedules.remove(s.id);
    await f.restartRuns();
    assert.deepEqual(await f.sessions.list({ labels: { plugin: 'schedule' }, open: true }), []);
    assert.deepEqual([closed(f), f.rt.agents, removed(f)], [['a1'], [], [runId(s.id, 1)]]);
    assert.deepEqual(f.store.data.schedules, []);
    assert.deepEqual(f.posted, []);
  } finally {
    f.close();
  }
});

test('a schedule deleted while its run is routed, before the run is under way, starts no run: no session is opened and no agent started, and nobody is told', async () => {
  const f = scheduleFixture({ binding: direct });
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.fake.model = () => {
      f.schedules.remove(s.id);
      return 'PROJECT=NONE\nBRANCH=chore/x\n';
    };
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    await f.commit();
    assert.equal(f.naming.length, 1);
    assert.deepEqual(await f.sessions.list({ labels: { plugin: 'schedule' } }), []);
    assert.deepEqual([f.launched, f.rt.agents], [[], []]);
    assert.deepEqual(f.store.data.schedules, []);
    assert.deepEqual(f.posted, []);
  } finally {
    f.close();
  }
});
for (const report of [true, false])
  test('unconfirmed schedule outcome with task report ' + report, async (t) => {
    const f = scheduleFixture();
    t.after(() => f.close());
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    if (report) await endAs(f, 'a1', 'achieved', 'done');
    const log = f.rt.log(f.m.id);
    log.emit('a1', { type: 'turn.ended', input: log.turnInput('a1'), reason: 'unconfirmed', final: null });
    await f.settle();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual(
      [run.outcome, run.reason],
      report ? ['done', 'done（最终回复无法确认）'] : ['failed', '无法确认是否完成'],
    );
  });

for (const mode of ['arrives', 'permission', 'question', 'terminal', 'timeout', 'empty'])
  test('scheduled conclusion from settlement ' + mode, async (t) => {
    const f = scheduleFixture();
    t.after(f.close);
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    await endAs(f, 'a1', 'achieved', 'done');
    const log = f.rt.log(f.m.id),
      parent = log.log.at(-1)!.turnId!;
    log.emit('a1', { type: 'reply', phase: 'progress', text: 'checking' });
    await f.settle();
    assert.equal('reply' in f.store.data.schedules[0].active!, false);
    if (mode !== 'empty') log.emit('a1', { type: 'reply', phase: 'final', text: 'original' });
    log.emit('a1', {
      type: 'turn.ended',
      input: log.turnInput('a1'),
      reason: 'completed',
      backgroundPending: mode !== 'empty',
    });
    await f.settle();
    if (mode === 'empty') {
      const [run] = f.schedules.runs(s.id);
      assert.deepEqual([run.outcome, run.conclusion, run.reason], ['done', undefined, 'done（这一轮没有最终回复）']);
      return;
    }
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    await f.restartRuns();
    log.emit('a1', { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
    log.emit('a1', { type: 'reply', text: 'progress only', phase: 'progress' });
    const child = log.log.at(-1)!.turnId!;
    log.endTurn('a1', undefined);
    await f.settle();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    f.at('2026-11-06T09:30:04+08:00');
    await f.tick();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    const blocked = ['permission', 'question', 'terminal'].includes(mode);
    if (blocked) {
      log.emit('a1', { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
      if (mode === 'terminal') log.emit('a1', { type: 'stuck' });
      else
        log.emit('a1', {
          type: 'request.opened',
          request:
            mode === 'permission'
              ? { kind: 'permission', id: 'q', toolName: 'Bash', inputPreview: 'ls' }
              : {
                  kind: 'question',
                  id: 'q',
                  toolName: 'AskUserQuestion',
                  inputPreview: '',
                  questions: [{ question: 'continue?', header: 'test', options: [{ label: 'yes' }], multiple: false }],
                },
        });
      await f.settle();
    } else if (mode === 'arrives') {
      log.emit('a1', { type: 'turn.started', continuesTurnId: child, deliveries: [] });
      log.endTurn('a1', undefined, 'background');
      await f.settle();
    } else {
      f.at('2026-11-06T09:30:05+08:00');
      await f.tick();
    }
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual(
      [run.outcome, run.originalConclusion, run.conclusion, run.reason],
      [
        'done',
        'original',
        mode === 'arrives' ? 'background' : 'original',
        mode === 'arrives' ? 'done' : blocked ? 'done（后台工作停在等待操作上）' : 'done（后台工作没有在期限内完成）',
      ],
    );
    assert.deepEqual(closed(f), ['a1']);
  });

test('a schedule retries a failed forget on restart even after handing over to a topic', async () => {
  for (const bind of [false, true]) {
    const f = scheduleFixture();
    withProjects(f, webapp);
    f.b.defaultProjectId = 'g';
    try {
      f.schedules.add(daily);
      f.at('2026-11-06T09:00:00+08:00');
      await f.tick();
      const s = f.store.data.schedules[0];
      const session = s.active!.session!;
      const consumer = runId(s.id, 1);
      const forget = f.sessions.forget.bind(f.sessions);
      f.sessions.forget = async (name) => {
        if (name === consumer) throw Error('busy');
        await forget(name);
      };
      if (bind) {
        await agentTasksOf(f).run(f.m, 'bind', { agent: 'a1', chat: '个人助手', title: 'test' });
      } else {
        await endAs(f, 'a1', 'achieved', 'ok');
        endTurn(f, 'ok');
        await f.commit();
      }
      await f.settle();
      assert.equal(s.active, undefined);
      assert.equal(s.releasing?.length, 1);
      await f.restartRuns();
      assert.equal(f.store.data.schedules[0].releasing, undefined);
      const current = await f.sessions.get(session);
      assert.ok(!current.consumers.some((c) => 'external' in c.consumer && c.consumer.external === consumer));
      if (bind) {
        assert.equal(current.spec.labels?.plugin, 'topic');
        assert.deepEqual([closed(f), removed(f)], [[], []]);
      } else assert.deepEqual(removed(f), [consumer]);
    } finally {
      f.close();
    }
  }
});

test('the detail of a schedule is what the console lists of it, with a name also when it was given none, and names with each run the topics that the run opened, bound itself to or went into, while they are there', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    let roots = 0;
    const api = agentTasksOf(f, async () => `om_root_${++roots}`);
    const inChat = { agent: 'a1', chat: '个人助手' };
    const opened = await api.run(f.m, 'open', { ...inChat, title: '修复登录告警', prompt: '查一下登录告警' });
    const second = await api.run(f.m, 'open', { ...inChat, title: '修复支付告警', prompt: '查一下支付告警' });
    // The run of the same number of another schedule opened this one.
    const [t] = f.store.data.topics;
    f.store.data.topics.push({ ...t, id: 'elsewhere', state: 'closed', openedBy: { schedule: 'other', run: 1 } });
    const running = f.schedules.consoleDetail(s.id)!;
    assert.deepEqual([running.active, running.runs.map((run) => run.outcome)], [true, ['running']]);
    assert.deepEqual(running.runs[0].topics, [`topic:${opened.topicId}`, `topic:${second.topicId}`]);
    const bound = await api.run(f.m, 'bind', { ...inChat, title: '持续跟进告警' });
    await f.settle();
    // The next run fails: its reason is the one that the owners are told.
    f.at('2026-11-07T09:00:00+08:00');
    await f.tick();
    f.rt.stream(f.rt.agents.at(-1)!.ref).exit();
    await f.commit();

    const listed = f.schedules.consoleList().find((x) => x.id === s.id)!;
    const { name, runs, ...detail } = f.schedules.consoleDetail(s.id)!;
    const { runs: listedRuns, ...rest } = listed;
    assert.equal('name' in rest, false);
    assert.equal(name, '总结昨天的提交');
    assert.deepEqual(detail, rest);
    assert.deepEqual([detail.phrase, detail.task, detail.paused], ['每天 09:00', '总结昨天的提交', false]);
    assert.deepEqual(
      runs.map(({ topics, ...run }) => run),
      listedRuns,
    );
    assert.deepEqual(
      runs.map(({ n, outcome, topics }) => [n, outcome, topics]),
      [
        [1, 'done', [opened, second, bound].map(({ topicId }) => `topic:${topicId}`)],
        [2, 'failed', []],
      ],
    );
    const [, , notice] = f.posted.at(-1) as [string, string, { card: object }];
    const { reason } = runs[1];
    assert.ok(reason && JSON.stringify(notice.card).includes(reason));

    // A topic that is gone, or whose binding is being removed, is no longer named, though the record of the run still names the bound one.
    f.store.data.topics = f.store.data.topics.filter((t) => t.id !== opened.topicId);
    f.store.data.topics.find((t) => t.id === bound.topicId)!.going = true;
    assert.deepEqual(f.schedules.consoleDetail(s.id)!.runs[0].topics, [`topic:${second.topicId}`]);

    f.schedules.remove(s.id);
    await f.settle();
    for (const id of [s.id, 'no-such-schedule', '', null]) assert.equal(f.schedules.consoleDetail(id), undefined);
  } finally {
    f.close();
  }
});

test('the detail of a schedule that goes into a topic names that topic with each run that went into it', async () => {
  const f = scheduleFixture();
  try {
    await f.send({ messageId: 'om_1', content: '盯一下构建' });
    await f.settle();
    const [t] = f.store.data.topics;
    f.at('2026-11-06T08:30:00+08:00');
    const s = f.schedules.add({ ...daily, name: '每日总结', mode: 'into', topicId: t.id });
    f.at('2026-11-06T09:00:00+08:00');
    await f.tick();
    const { name, runs } = f.schedules.consoleDetail(s.id)!;
    assert.equal(name, '每日总结');
    assert.deepEqual(
      runs.map(({ outcome, topics }) => [outcome, topics]),
      [['started', [`topic:${t.id}`]]],
    );
  } finally {
    f.close();
  }
});

for (const restart of [false, true]) {
  test('an exit while waiting for background work fails the run on the next tick, restart=' + restart, async (t) => {
    const f = scheduleFixture();
    t.after(f.close);
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.tick();
    await endAs(f, 'a1', 'achieved', 'done');
    const log = f.rt.log(f.m.id);
    log.endTurn('a1', log.turnInput('a1'), 'original', { backgroundPending: true });
    await f.settle();
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    f.rt.stream('a1').exit();
    await f.commit();
    if (restart) await f.restartRuns();
    await f.tick();
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual(
      [run.outcome, run.reason, run.originalConclusion, run.conclusion],
      ['failed', 'Agent 会话意外退出', 'original', 'original'],
    );
    assert.equal(f.posted.length, 1);
  });
}

test('a continuation already recorded before exit wins over a check while its consumer is behind', async (t) => {
  const f = scheduleFixture();
  t.after(f.close);
  const s = f.schedules.add(daily);
  f.at('2026-11-06T09:00:05+08:00');
  await f.tick();
  await endAs(f, 'a1', 'achieved', 'done');
  const log = f.rt.log(f.m.id);
  const parent = log.log.at(-1)!.turnId!;
  log.endTurn('a1', log.turnInput('a1'), 'original', { backgroundPending: true });
  await f.settle();
  f.schedules.stop();
  log.emit('a1', { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
  log.endTurn('a1', undefined, 'final');
  f.rt.stream('a1').exit();
  await f.commit();
  await f.tick();
  assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
  await f.restartRuns();
  assert.equal(f.schedules.runs(s.id)[0].conclusion, 'final');
});
