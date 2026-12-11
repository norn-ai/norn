import test from 'node:test';
import { Store } from '../store/core.ts';
import { namingPrompt } from '../topics/worktree-branch.mjs';
import { startableConfigs } from '../topics/agent-configs.ts';
import { Schedules } from './schedules.ts';
import { AgentTasks } from '../tasks/agent-tasks.ts';
import type { Binding, Schedule, AgentConfig, Project } from '../store/state.ts';
import type { Outcome } from '../tasks/task-types.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  agentHistoryOf,
  waitingOf,
  allowed,
  assert,
  at,
  coded,
  cotLog,
  daily,
  direct,
  later,
  notice,
  scheduleFixture,
  scheduleLogs,
  type Sent,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
const portal: Project = {
  id: 'pr',
  name: 'portal',
  description: '门户后台',
  repos: ['git@github.com:example/portal.git'],
  skills: [],
  workMode: 'isolated',
};
// The card of run n of schedule s, due at wall time time.
const runNotice = (s: Schedule, n: number, time: string) => {
  const text = `定时任务 ${s.id.slice(0, 8)} · 第 ${n} 次运行 · ${time}\n${s.task}`;
  return notice(text, text.replace(/\s+/g, ' '));
};
// norn task end as agent sends it through the client of machine f.m: the agent tasks of schedule fixture f, which find the run that the
// agent does through f.schedules.
function endAs(f: ReturnType<typeof scheduleFixture>, agent: string, outcome: Outcome, reason: string) {
  const api = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(f),
    waiting: waitingOf(f),
    runs: f.schedules,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: f.deps.app,
    online: f.deps.online,
    send: async () => 'om_root',
  });
  return api.call(f.m, 'end', { agent, outcome, reason });
}
// The agent of the first run of schedule fixture f ends its turn with text as its final reply, as the runtime then lists it.
function endTurn(f: ReturnType<typeof scheduleFixture>, text: string) {
  const [agent] = f.rt.agents;
  f.rt.replies[agent.ref] = [{ seq: 1, text, truncated: false }];
  Object.assign(agent, { replySeq: 1, status: 'done', stateSeq: agent.stateSeq + 1 });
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
  f.store.data.bindings.push({
    id: 'dm',
    name: '私聊',
    appId: allowed.id,
    chatId: 'oc_dm',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  return f;
};
test('at its time a schedule in mode run starts an agent without a topic or chat message, and once the agent reported the job done and its turn ended, records the run as done with its final reply as conclusion, closes the agent and cleans up its isolated workspace', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    await f.schedules.tick();
    assert.deepEqual([f.posted, f.rt.calls, f.store.data.topics], [[], [], []]);
    f.at('2026-11-06T09:00:05+08:00');
    await Promise.all([f.schedules.tick(), f.schedules.tick()]);
    await f.schedules.tick();
    // Nothing posted in chat, no topic created.
    assert.deepEqual(f.posted, []);
    assert.deepEqual(f.store.data.topics, []);
    assert.deepEqual(
      f.rt.calls.map((c) => c[0]),
      ['start', 'claim', 'prompt'],
    );
    const promptText = (f.rt.calls.at(-1)![1] as { text: string }).text;
    assert.match(promptText, /不会发到飞书群里/);
    assert.match(promptText, /norn schedule send --text/);
    assert.match(promptText, /norn task bind/);
    assert.match(promptText, /norn task end --achieved --reason/);
    assert.match(promptText, /norn task end --dropped --reason/);
    assert.match(promptText, /总结昨天的提交/);
    assert.equal(f.store.data.schedules[0].active?.state, 'running');
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    await endAs(f, 'a1', 'achieved', '检查过了，一切正常');
    // Simulate agent finishing its turn with a reply.
    f.rt.replies['a1'] = [{ seq: 1, text: '一切正常，无需通知', truncated: false }];
    f.rt.agents[0].replySeq = 1;
    f.rt.agents[0].status = 'done';
    f.rt.agents[0].stateSeq += 1;
    f.at('2026-11-06T09:01:00+08:00');
    await f.schedules.sync(f.m, f.rt.agents);
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(f.posted, []);
    assert.equal(
      f.rt.calls.some((c) => c[0] === 'close' && (c[1] as { agent: string }).agent === 'a1'),
      true,
    );
    assert.equal(f.dropped.length, 1);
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
  } finally {
    f.close();
  }
});
test('a run whose agent reported with norn task end that the job cannot be done fails with its reason once its turn ends, keeps its final reply, and its owner is told, never the group', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.schedules.tick();
    // The latest report of the agent counts.
    await endAs(f, 'a1', 'achieved', '周报写好了');
    assert.deepEqual(await endAs(f, 'a1', 'dropped', '周报目录没有写权限'), {
      schedule: s.id,
      run: 1,
      outcome: 'dropped',
      reason: '周报目录没有写权限',
    });
    // The report does not stop the agent: the run goes on until the turn ends.
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'running');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [],
    );
    endTurn(f, '没能写入周报目录，权限被拒绝');
    await f.schedules.sync(f.m, f.rt.agents);
    const [run] = f.schedules.runs(s.id);
    assert.deepEqual([run.outcome, run.conclusion], ['failed', '没能写入周报目录，权限被拒绝']);
    assert.match(run.reason!, /周报目录没有写权限/);
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [[allowed.id, 'ou_user']],
    );
    assert.match(JSON.stringify(f.posted[0][2]), /运行失败（个人助手 · 第 1 次[^"]*周报目录没有写权限/);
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
    await f.schedules.tick();
    endTurn(f, '所有命令都被拒绝了，什么也没有写');
    await f.schedules.sync(f.m, f.rt.agents);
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
    assert.match(JSON.stringify(f.posted[0][2]), /运行失败（个人助手 · 第 1 次[^"]*Agent 没有说明结果就结束了/);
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
    await f.schedules.tick();
    await endAs(f, 'a1', 'achieved', '周报写好了');
    f.rt.agents = [];
    await f.schedules.sync(f.m, f.rt.agents);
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
    await f.schedules.tick();
    const refusal = /这个 Agent 不属于任何进行中的飞书话题或自动化任务运行/;
    await assert.rejects(endAs(f, 'a9', 'achieved', '周报写好了'), refusal);
    await endAs(f, 'a1', 'achieved', '周报写好了');
    endTurn(f, '周报写好了');
    await f.schedules.sync(f.m, f.rt.agents);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
    await assert.rejects(endAs(f, 'a1', 'dropped', '不做了'), refusal);
    assert.equal(f.schedules.runs(s.id)[0].outcome, 'done');
  } finally {
    f.close();
  }
});
test("a schedule run in mode run routes its project and branch like a topic: a group's isolated project gets a branch named from the task and freeBranch reserves it against concurrent topics", async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T08:58:00+08:00');
    const s = f.schedules.add(daily);
    f.at('2026-11-06T09:00:05+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.naming.map((n) => n.prompt),
      [namingPrompt('总结昨天的提交')],
    );
    assert.deepEqual(
      f.prepared.map((p) => p[1]),
      [
        {
          project: { id: 'g', repos: webapp.repos, workMode: 'isolated' },
          topicId: `schedule-${s.id}-1`,
          branch: 'feat/add-login',
        },
      ],
    );
    assert.equal(f.store.data.schedules[0].active?.branch, 'feat/add-login');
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
    await f.schedules.tick();
    assert.match(f.naming[0].prompt, /- portal: 门户后台/);
    assert.deepEqual(
      [f.store.data.schedules[0].active?.projectId, f.store.data.schedules[0].active?.branch],
      ['pr', 'docs/daily-report'],
    );
    // Finish run 1 so run 2 can start
    f.rt.agents[0].status = 'done';
    f.rt.agents[0].stateSeq += 1;
    await f.schedules.sync(f.m, f.rt.agents);
    f.schedules.update(s.id, { task: '随便聊聊' });
    f.at('2026-11-07T09:00:01+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      [f.store.data.schedules[0].active?.projectId, f.store.data.schedules[0].active?.cwd],
      [undefined, `/ws/none/schedule-${s.id}-2`],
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
    await f.schedules.tick();
    f.at('2026-11-06T10:10:00+08:00');
    await f.schedules.tick();
    assert.deepEqual(
      f.schedules.runs(s.id).map((r) => [r.outcome, r.n, r.reason]),
      [
        ['running', 1, undefined],
        ['skipped', undefined, '上一次运行还没有结束'],
      ],
    );
    // Finish run 1
    await endAs(f, 'a1', 'achieved', '第一次已经做完');
    f.rt.agents[0].status = 'done';
    f.rt.agents[0].stateSeq += 1;
    await f.schedules.sync(f.m, f.rt.agents);
    f.at('2026-11-06T10:15:00+08:00');
    await f.schedules.tick();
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
    await f.schedules.tick();
    const sent = await f.schedules.sendFromRun(f.topics.ownerOf(f.m.id, 'a1'), '线上接口 5xx 升高，@张三 看一下');
    assert.deepEqual(sent, { chat: '个人助手', messageIds: ['om_post_1'] });
    assert.equal(f.posted.length, 1);
    assert.equal(f.posted[0][1], 'oc_1');
    const cardJson = JSON.stringify(f.posted[0][2]);
    assert.match(cardJson, /<at id=ou_zhang><\/at>/);
    assert.equal(f.schedules.runs(s.id)[0].sentCount, 1);
    // An agent that no run of a schedule holds cannot send.
    await assert.rejects(
      f.schedules.sendFromRun(f.topics.ownerOf(f.m.id, 'other'), 'hi'),
      /当前 Agent 不是正在运行的独立定时任务/,
    );
    // Finish run 1
    await endAs(f, 'a1', 'achieved', '已提醒张三');
    f.rt.agents[0].status = 'done';
    f.rt.agents[0].stateSeq += 1;
    await f.schedules.sync(f.m, f.rt.agents);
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
    const [t] = f.store.data.topics;
    assert.equal(t.rootId, 'om_post_1');
    assert.equal(t.title, '我在看，先查一下最近的发布');
    const promptCall = f.rt.calls.find((c) => c[0] === 'prompt');
    const promptedText = (promptCall![1] as { text: string }).text;
    assert.match(promptedText, /\[上下文：以下是此前定时任务/);
    assert.match(promptedText, /线上接口 5xx 升高，@张三 看一下/);
    assert.match(promptedText, /\[张三（群成员）\] 我在看，先查一下最近的发布/);
  } finally {
    f.close();
  }
});
test('an active schedule run agent is held for /adopt, can bind itself a topic with norn task bind, and Schedules hands off without closing it or removing its workspace', async () => {
  const f = scheduleFixture();
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.at('2026-11-06T09:05:00+08:00');
    await f.schedules.tick();
    // /adopt candidates must exclude the active schedule agent
    const groups = await f.topics.adoption.candidates();
    assert.deepEqual(groups[0].agents, []);
    assert.equal(f.topics.adoption.held(f.m.id, 'a1'), true);
    // The schedule agent binds itself a topic
    const boundTopic = await f.topics.adoption.bind(allowed, f.b, f.m, 'a1', {
      title: '持续跟进告警',
      post: async () => 'om_bind_root',
    });
    assert.equal(boundTopic.state, 'ready');
    // From the bind on the agent belongs to the topic, also before the next poll ends the run: it can no longer send as the run.
    assert.deepEqual(f.topics.ownerOf(f.m.id, 'a1'), { kind: 'topic', topicId: boundTopic.id });
    await assert.rejects(
      f.schedules.sendFromRun(f.topics.ownerOf(f.m.id, 'a1'), 'hi'),
      /当前 Agent 不是正在运行的独立定时任务/,
    );
    // Schedules.sync detects topicOfAgent and hands off without closing or removing workspace
    f.rt.calls.length = 0;
    await f.schedules.sync(f.m, f.rt.agents);
    assert.equal(f.store.data.schedules[0].active, undefined);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'close'),
      [],
    );
    assert.equal(f.dropped.length, 0);
    assert.deepEqual(f.schedules.runs(s.id)[0].outcome, 'done');
    assert.equal(f.schedules.runs(s.id)[0].topicId, boundTopic.id);
    assert.equal(f.schedules.runs(s.id)[0].conclusion, '已绑定到话题「持续跟进告警」');
    // Sending after the run ended is refused as well.
    await assert.rejects(
      f.schedules.sendFromRun(f.topics.ownerOf(f.m.id, 'a1'), 'hi'),
      /当前 Agent 不是正在运行的独立定时任务/,
    );
  } finally {
    f.close();
  }
});
test('each run of a schedule is routed like a topic with the task as its text: it runs as the configuration that the model picks among those that can run it, and when none can, the run fails with the reason and the owner is told', async () => {
  const f = scheduleFixture({ machines: [{ id: 'n', name: 'machine-c', enabled: true }] });
  f.store.data.agentConfigs.push({ id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex' });
  f.store.data.defaultAgentConfigId = 'c';
  f.store.data.bindings.push({
    id: 'dm',
    name: '私聊',
    appId: allowed.id,
    chatId: 'oc_dm',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  f.fake.model = (prompt) => (prompt.includes('Requirement:\n总结昨天的提交') ? 'AGENT=machine-c · Codex' : 'AGENT=x');
  try {
    f.at('2026-11-06T08:30:00+08:00');
    f.schedules.add(daily);
    const later = f.schedules.add({ ...daily, cron: '30 9 * * *' });
    f.at('2026-11-06T09:00:00+08:00');
    await f.schedules.tick();
    const active = f.store.data.schedules[0].active!;
    assert.deepEqual([active.agentConfigId, active.machineId], ['c2', 'n']);
    assert.deepEqual(
      f.launched.map(([machine, params]) => [machine, (params as Sent).kind]),
      [['n', 'codex']],
    );
    // The binding is a group whose project is fixed: the prompt names it.
    assert.match(f.naming[0].prompt, /\n\nThe requirement belongs to this project:\n- work\n\nAgent configurations:\n/);
    assert.match(scheduleLogs(f).at(-1)![1], /第 1 次独立运行已启动，模型按任务选了 Agent 配置「machine-c · Codex」$/);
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
    await f.schedules.tick();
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
test('a schedule of a binding that fixes an agent configuration runs as it without asking the model, and the log line says the binding fixed it; when its machine is offline the run fails naming it and the owner is told, with no other configuration tried', async () => {
  const f = scheduleFixture({
    machines: [{ id: 'n', name: 'machine-c', enabled: true }],
    binding: { agentConfigId: 'c2' },
  });
  f.store.data.agentConfigs.push({ id: 'c2', name: 'machine-c · Codex', machineId: 'n', kind: 'codex' });
  f.store.data.bindings.push({
    id: 'dm',
    name: '私聊',
    appId: allowed.id,
    chatId: 'oc_dm',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  });
  f.fake.model = () => Error('the model must not be asked');
  try {
    f.at('2026-11-06T08:30:00+08:00');
    const s = f.schedules.add(daily);
    const later = f.schedules.add({ ...daily, cron: '30 9 * * *' });
    f.at('2026-11-06T09:00:00+08:00');
    await f.schedules.tick();
    const active = f.store.data.schedules[0].active!;
    assert.deepEqual([active.agentConfigId, active.machineId, f.naming.length], ['c2', 'n', 0]);
    assert.match(scheduleLogs(f).at(-1)![1], /第 1 次独立运行已启动，绑定固定用 Agent 配置「machine-c · Codex」$/);
    f.rt.hosts.n = {
      agents: [],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-c 离线：它的 Bridge 客户端没有连上'),
    };
    f.at('2026-11-06T09:30:00+08:00');
    await f.schedules.tick();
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
    await f.schedules.tick();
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
    await f.schedules.tick();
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
    await f.schedules.tick();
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
    await f.schedules.tick();
    assert.equal(f.store.data.schedules[0].active!.agentConfigId, 'c');
  } finally {
    f.close();
  }
});
test('timeout, blocked agent (permission or terminal prompt) and startup failure mark the run failed, notify only the owner direct chat (never a group), and clear active even when close fails', async () => {
  const f = scheduleFixture();
  // Add a single enabled p2p binding for owner notifications
  const dm: Binding = {
    id: 'dm',
    name: '私聊',
    appId: allowed.id,
    chatId: 'oc_dm',
    chatType: 'p2p',
    requireMention: false,
    enabled: true,
  };
  f.store.data.bindings.push(dm);
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    // 1) Timeout after 30 minutes, with close failing (machine offline) -> still failed & active cleared!
    f.at('2026-11-06T09:05:00+08:00');
    await f.schedules.tick();
    f.rt.on.close = () => {
      throw coded('client_offline', '机器离线');
    };
    f.at('2026-11-06T09:35:00+08:00');
    await f.schedules.tick();
    // Run 1 timed out and cleared active; 09:35 tick then started run 2
    const runsAfterTimeout = f.schedules.runs(s.id);
    assert.equal(runsAfterTimeout[0].outcome, 'failed');
    assert.equal(runsAfterTimeout[0].reason, '运行超过 30 分钟超时，已中止');
    assert.equal(f.posted.length, 1);
    assert.equal(f.posted[0][1], 'oc_dm');
    assert.match(JSON.stringify(f.posted[0][2]), /运行超过 30 分钟超时，已中止/);
    // 2) Blocked on permission request (requestIds non-empty) -> 2 consecutive polls abort
    f.rt.on.close = undefined;
    const run2Agent = f.rt.agents.find((a) => a.ref === f.store.data.schedules[0].active!.agent)!;
    run2Agent.requestIds = [7];
    run2Agent.stateSeq += 1;
    await f.schedules.sync(f.m, f.rt.agents);
    assert.equal(f.store.data.schedules[0].active?.state, 'running');
    await f.schedules.sync(f.m, f.rt.agents);
    assert.equal(f.store.data.schedules[0].active, undefined);
    const run2 = f.schedules.runs(s.id).find((r) => r.n === 2)!;
    assert.equal(run2.outcome, 'failed');
    assert.equal(run2.reason, 'Agent 在等待确认（权限请求或终端里的提示），没有人能回答，已中止');
    assert.equal(f.posted.length, 2);
    assert.equal(f.posted[1][1], 'oc_dm');
    // 3) With two enabled p2p bindings of the app, each of them is told, and the group chat (oc_1) never is
    f.store.data.bindings = f.store.data.bindings.filter((x) => x.id !== 'dm');
    f.store.data.bindings.push({ ...dm, id: 'dm1', chatId: 'oc_dm1' }, { ...dm, id: 'dm2', chatId: 'oc_dm2' });
    f.posted.length = 0;
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:40:00+08:00');
    await f.schedules.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)!.outcome, 'failed');
    assert.match(f.schedules.runs(s.id).at(-1)!.reason!, /Agent 启动失败/);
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
test('a failed run in a group of an app without a direct chat binding notifies its owner directly by open_id through the same app, never the group', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *' });
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.schedules.tick();
    assert.equal(f.schedules.runs(s.id).at(-1)!.outcome, 'failed');
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [[allowed.id, 'ou_user']],
    );
    assert.match(JSON.stringify(f.posted[0][2]), /定时任务 \w+ 运行失败（个人助手 · 第 1 次/);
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
    await f.schedules.tick();
    assert.deepEqual(
      f.posted.map(([appId, to]) => [appId, to]),
      [
        [allowed.id, 'ou_user'],
        [allowed.id, 'ou_second'],
      ],
    );
    // Feishu refuses every post now: each owner is tried once, and nothing goes to the group instead.
    f.posted.length = 0;
    f.postFails = coded(230013, 'Bot has NO availability to this user.');
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:10:00+08:00');
    await f.schedules.tick();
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
    const [topic] = f.store.data.topics;
    f.at('2026-11-06T09:00:00+08:00');
    const s = f.schedules.add({ ...daily, cron: '*/5 * * * *', createdBy: { topicId: topic.id, openId: 'ou_user' } });
    f.rt.on.start = () => {
      throw coded('runtime_refused', 'no live terminal');
    };
    f.at('2026-11-06T09:05:00+08:00');
    await f.schedules.tick();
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
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text),
      ['为什么失败了'],
    );
    // Any other message of that chat is not for the topics, and gets the binding card as before.
    assert.equal(
      f.topics.handleUnbound(allowed, { ...reply, messageId: 'om_3', rootId: '', replyToMessageId: '' }),
      false,
    );
  } finally {
    f.close();
  }
});
test('restarting Bridge fails a schedule run interrupted while starting, and continues tracking one already running', async () => {
  const f = scheduleFixture();
  try {
    f.at('2026-11-06T09:00:00+08:00');
    const s1 = f.schedules.add(daily);
    const s2 = f.schedules.add(daily);
    const stored1 = f.store.data.schedules.find((x) => x.id === s1.id)!;
    const stored2 = f.store.data.schedules.find((x) => x.id === s2.id)!;
    stored1.runs = [{ due: 1000, at: 1001, outcome: 'running', n: 1 }];
    stored1.active = {
      n: 1,
      due: 1000,
      at: 1001,
      startedAt: 1001,
      state: 'starting',
      machineId: f.m.id,
      agent: '',
      agentName: 'schedule-1',
      agentConfigId: 'c',
    };
    stored2.runs = [{ due: 1000, at: 1001, outcome: 'running', n: 1 }];
    stored2.active = {
      n: 1,
      due: 1000,
      at: 1001,
      startedAt: 1001,
      state: 'running',
      machineId: f.m.id,
      agent: 'a9',
      agentName: 'schedule-2',
      agentConfigId: 'c',
      stateSeq: 1,
      replySeq: 0,
    };
    f.store.save();
    const restarted = new Schedules(new Store(f.dir), {
      topics: f.topics,
      lifecycle: f.topics.lifecycle,
      runtime: f.topics.runtime,
      askModel: f.topics.askModel,
      prepareWorkspace: f.topics.prepareWorkspace,
      removeWorkspace: f.topics.removeWorkspace,
      prepareLaunch: f.topics.prepareLaunch,
      placeSkills: f.topics.placeSkills,
      machine: f.topics.machine,
      online: f.topics.online,
      app: () => allowed,
      send: async () => 'om_x',
      members: async () => [],
      now: () => f.clock.now,
    });
    assert.equal(restarted.store.data.schedules[0].active, undefined);
    assert.equal(restarted.store.data.schedules[0].runs[0].outcome, 'failed');
    assert.equal(restarted.store.data.schedules[0].runs[0].reason, 'Bridge 重启时 Agent 启动未完成');
    assert.equal(restarted.store.data.schedules[1].active?.state, 'running');
  } finally {
    f.close();
  }
});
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
