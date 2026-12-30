import { ownerChannel } from '../capabilities/owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { normalizeBinding, changeBinding } from '../feishu/platform.ts';
import { Messages } from '../messages/messages.ts';
import { Outbox } from '../messages/outbox.ts';
import { removeAgentConfig } from '../capabilities/agent-configs.ts';
import { removeProject } from '../capabilities/projects.ts';
import { ApiSetup } from '../server/api-setup.ts';
import { ApiDigests } from './api-digests.ts';
import { ApiResident } from './api-resident.ts';
import { handoffPrompt, automationNoticeLead, automationNoticeEnd } from './resident.ts';
import { agentKinds } from '../machines/contracts.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from './contracts.ts';
import type { Schedule } from '../schedules/contracts.ts';
import type { AgentConfig } from '../capabilities/contracts.ts';
import type { Call } from '../machines/operations.ts';
import {
  commandsOf,
  agentFixture,
  assert,
  bash,
  channel,
  coded,
  cotPath,
  daily,
  direct,
  later,
  localTime,
  loose,
  managedStore,
  noJudgments,
  notice,
  promptsOf,
  promptsTo,
  refOf,
  replyOf,
  residentFixture,
  residentSetting,
  routeProject,
  scheduleLogs,
  type Thrown,
  noLogins,
} from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentFixture>;

const bindingData = (bindings: Binding[] = [], agentConfigs: AgentConfig[] = []) => ({
  bindings,
  projects: [routeProject],
  agentConfigs,
  apps: [],
});
const weekdays930 = { cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交', mode: 'run' };

// What the agent of a context reads first when nothing waits on the owner and the owner waits on nothing.
const opening = '[Bridge] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：没有。';
// What a schedule into a session of the resident is refused with.
const residentIntoText = '常驻 Agent 每天换新会话，不能把定时任务投进它的会话；请用独立运行（run）模式';
const residentInto = new RegExp(residentIntoText);
// What the direct chat hears when the resident cannot start.
const down = (reason: string) => notice(`管家没能启动：${reason}。你的消息在排队，管家启动后投递，不用重发。`);
const startFailure = '启动失败，请在 Bridge 管理台查看原因';

// The record of the resident of fixture f.
const residentOf = (f: Fixture) => f.store.data.topics.find((t) => f.store.residents.has(t.id))!;

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second commit sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.commit();
  await f.commit();
}

// The owner says text in the direct chat, and the resident answers it with reply: the turn ends, so the agent is free again.
async function talk(f: Fixture, messageId: string, text: string, reply: string) {
  await f.send({ messageId, content: text });
  await f.settle();
  await finishTurn(f, refOf(f, residentOf(f)), reply);
}

// The 04:00 renew of day 8 begins, and the handoff prompt reaches the agent, which is free.
async function askForHandoff(f: Fixture) {
  f.clock.now = localTime(8, 4);
  await f.tick();
  await f.commit();
  assert.equal(promptsTo(f, refOf(f, residentOf(f))).at(-1), handoffPrompt);
}

// What the direct chat got as plain messages of the main flow.
const postedOf = (f: Fixture) => f.posted.map((p) => p[2]);

test('a direct chat with the resident agent on gives its top-level messages to one resident session, which runs in the project and with the configuration of the binding without asking the model; its first prompt opens the day', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '帮我看看今天的日程' });
    await f.send({ messageId: 'om_2', content: '再问一件事' });
    await f.settle();
    assert.equal(f.store.data.topics.length, 1);
    const [t] = f.store.data.topics;
    assert.deepEqual(
      [t.projectId, t.agentConfigId, t.machineId, t.routed, t.state, t.messageIds, t.title],
      ['p', 'c', 'm', true, 'open', ['om_1', 'om_2'], '常驻 Agent'],
    );
    assert.deepEqual(f.naming, []);
    // Both messages wait for the start, and reach the agent after the opening in the order they came in.
    assert.equal(promptsOf(f).join('\n\n'), [opening, '帮我看看今天的日程', '再问一件事'].join('\n\n'));
    assert.equal(f.tasks.get(f.store.links.idFor(t.id)!).goal, '常驻 Agent');
  } finally {
    f.close();
  }
});
test('the replies and the COT of the resident agent go to the main flow of the direct chat, quoting the owner message of the turn; a reply to its message reaches it, and a reply in the thread of a work topic stays there', async () => {
  const f = residentFixture({});
  try {
    // A work topic of before the resident was on.
    await f.send({ messageId: 'om_work', content: '修一下登录页' });
    await f.settle();
    f.b.resident = residentSetting;
    await talk(f, 'om_1', '早', '早上好');
    const [work, resident] = f.store.data.topics;
    const residentRef = refOf(f, resident);
    // The first message came before the session was open, so it is typed into the opening turn: it is the later message that the resident
    // answers under a COT of its own.
    f.api.length = 0;
    await f.send({ messageId: 'om_2', content: '你好' });
    await f.settle();
    f.says(residentRef, '你好，有什么事？');
    await f.commit();
    assert.deepEqual(
      f.api.filter((o) => o.method === 'POST' && o.url === cotPath).map((o) => o.data),
      [{ receive_id: 'oc_1', origin_message_id: 'om_2', reply_in_thread: false }],
    );
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('你好，有什么事？')]);
    assert.deepEqual(f.replies, []);
    const posted = f.store.residents.get(resident.id)!.posted;
    assert.ok(posted.includes('om_bot_2'));
    await finishTurn(f, residentRef);
    // A reply to a message of the resident reaches it; a reply in the thread of the work topic reaches the work topic.
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_3', rootId: 'om_2', replyToMessageId: posted.at(-1), content: '帮我订个会议室' });
    await f.send({ messageId: 'om_4', rootId: 'om_work', content: '登录页还有个问题' });
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [
        ['prompt', { agent: residentRef, text: '帮我订个会议室' }],
        ['prompt', { agent: refOf(f, work), text: '登录页还有个问题' }],
      ],
    );
    assert.deepEqual(work.messageIds, ['om_work', 'om_4']);
    assert.deepEqual(resident.messageIds, ['om_1', 'om_2', 'om_3']);
    assert.equal(f.store.data.topics.length, 2);
  } finally {
    f.close();
  }
});
test('a first message that waits for the resident session to start is answered quoted, under a COT of the main flow, like any later message', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '你好' });
    await f.settle();
    f.says(refOf(f, residentOf(f)), '你好，有什么事？');
    await f.commit();
    assert.deepEqual(f.quotes, [['a', 'oc_1', 'om_1', replyOf('你好，有什么事？')]]);
    assert.deepEqual(
      f.api.filter((o) => o.method === 'POST' && o.url === cotPath).map((o) => o.data),
      [{ receive_id: 'oc_1', origin_message_id: 'om_1', reply_in_thread: false }],
    );
  } finally {
    f.close();
  }
});
test('a top-level /stop stops the turn of the resident agent; a top-level /adopt still offers the agents to adopt', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '查一下' });
    await f.settle();
    const ref = refOf(f, residentOf(f));
    f.says(ref, '正在查');
    await f.commit();
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', content: '/stop' });
    await f.settle();
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'interrupt'),
      [['interrupt', { agent: ref }]],
    );
    await f.send({ messageId: 'om_3', content: '/adopt' });
    await f.settle();
    assert.deepEqual(
      f.store.data.topics.map((t) => [t.state, f.store.residents.has(t.id)]),
      [
        ['open', true],
        ['choosing', false],
      ],
    );
  } finally {
    f.close();
  }
});
test('the owner messages of a resident that works reach its agent at once, typed into the turn under way', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const ref = refOf(f, residentOf(f));
    await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
    await f.settle();
    f.says(ref, '好，先看日程');
    await f.commit();
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_3', content: '顺便看看邮件' });
    await f.settle();
    assert.deepEqual(f.prompts(ref), ['顺便看看邮件']);
  } finally {
    f.close();
  }
});
test('what Bridge tells the resident, a notice of an automation, is typed into the turn under way at once and is given once', async () => {
  const f = residentFixture();
  try {
    const api = new ApiResident(f.store.topics, { residentSessions: f.topics.residentSessions });
    await talk(f, 'om_1', '早', '早上好');
    const ref = refOf(f, residentOf(f));
    await f.send({ messageId: 'om_2', content: '整理一下这周的事' });
    await f.settle();
    f.says(ref, '好，先看日程');
    await f.commit();
    f.rt.calls.length = 0;
    assert.deepEqual(await api.answer({ key: 'proposal:1', text: '新需求群「计费改造」建议接手' }), {
      status: 200,
      body: { created: true, bindingId: f.b.id },
    });
    await f.settle();
    const framed = `${automationNoticeLead}\n新需求群「计费改造」建议接手\n${automationNoticeEnd}`;
    assert.deepEqual(f.prompts(ref), [framed]);
    // It ends with that turn, so nothing is left to give afterwards.
    await finishTurn(f, ref, '日程整理好了');
    assert.deepEqual(f.prompts(ref), [framed]);
  } finally {
    f.close();
  }
});
test('at 04:00 the resident session is renewed with a handoff that its agent writes once it is free: the reply is not posted to the chat, and the new context reads it before anything else', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    const before = [f.quotes.length, f.posted.length];
    f.clock.now = localTime(8, 3, 59);
    await f.tick();
    await f.commit();
    assert.ok(!promptsTo(f, old).includes(handoffPrompt), 'a minute before 04:00 nothing is asked');
    await askForHandoff(f);
    await finishTurn(f, old, '王五在等周报的数据。');
    assert.deepEqual([f.quotes.length, f.posted.length], before, 'the handoff is not for the chat');
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old, 'the agent of the context before is replaced');
    const [first] = promptsTo(f, next);
    assert.ok(first.includes('王五在等周报的数据。'), 'the new context gets the handoff');
    assert.ok(
      first.indexOf('王五在等周报的数据。') < first.indexOf(opening),
      'and gets it before the opening of the day',
    );
    assert.equal(f.store.data.topics.length, 1, 'the chat goes on with the same topic');
  } finally {
    f.close();
  }
});
test('a resident whose agent has not ended the handoff turn by 06:00 is renewed anyway, and its new context gets no handoff', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    const before = [f.quotes.length, f.posted.length];
    await askForHandoff(f);
    f.says(old, '写到一半');
    await f.commit();
    f.clock.now = localTime(8, 5, 59);
    await f.tick();
    await f.commit();
    assert.equal(refOf(f, residentOf(f)), old, 'until 06:00 the agent is given the time to finish');
    f.clock.now = localTime(8, 6);
    await f.tick();
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.deepEqual(promptsTo(f, next), [opening]);
    assert.deepEqual([f.quotes.length, f.posted.length], before, 'what it wrote of the handoff is not for the chat');
  } finally {
    f.close();
  }
});
test('a message that comes while the handoff turn runs goes to the new context, after the handoff, and is answered there', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    await askForHandoff(f);
    f.says(old, '写交接');
    await f.commit();
    f.rt.calls.length = 0;
    await f.send({ messageId: 'om_2', content: '这么早还有事' });
    await f.settle();
    assert.deepEqual(f.prompts(old), [], 'the message is not typed into the handoff turn');
    await finishTurn(f, old, '王五在等周报的数据。');
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    const [first] = promptsTo(f, next);
    assert.ok(first.includes('王五在等周报的数据。'));
    assert.ok(first.indexOf('王五在等周报的数据。') < first.indexOf('这么早还有事'), 'the handoff comes first');
    await finishTurn(f, next, '没什么，早点休息。');
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('没什么，早点休息。')]);
  } finally {
    f.close();
  }
});
for (const [down, pause, cause] of [
  ['client_offline', 'machine_offline', '起与控制面断开连接'],
  ['runtime_unreachable', 'runtime_unreachable', '起与 herdr 断开连接'],
] as const)
  test(`a resident whose start meets its machine away (${pause}) tells the chat nothing at once, the owner hears of the machine once in person after 30 seconds and that it is back, and the resident starts by itself once it is`, async () => {
    const f = residentFixture();
    try {
      f.rt.down = coded(down, '机器 machine-b 不能用');
      // What the client of the machine says, or the control plane once the client drops (see server.ts).
      f.sessions.unavailable('m', pause, '机器 machine-b 不能用');
      await f.send({ messageId: 'om_1', content: '早' });
      await f.settle();
      await f.tick();
      assert.deepEqual([postedOf(f), residentOf(f).state, residentOf(f).startWait?.machines], [[], 'starting', ['m']]);
      f.clock.now += 30000;
      await f.tick();
      await f.tick();
      assert.deepEqual(
        f.posted.map(([app, , content]) => [app, JSON.stringify(content).includes(cause)]),
        [['a', true]],
      );
      // While nothing changes, a retry of the start does not write the state file: the machine may stay away for days.
      let saves = 0;
      const save = f.store.save.bind(f.store);
      f.store.save = (...args) => {
        saves++;
        return save(...args);
      };
      for (let i = 0; i < 6; i++) {
        f.clock.now += 10000;
        await f.tick();
      }
      assert.equal(saves, 0, 'nothing changed while the resident waited');
      delete f.rt.down;
      await f.tick();
      await f.tick();
      const t = residentOf(f);
      assert.deepEqual([t.state, t.startWait], ['open', undefined]);
      assert.equal(promptsTo(f, refOf(f, t)).join('\n\n'), [opening, '早'].join('\n\n'));
      assert.equal(f.posted.length, 1);
      assert.ok(JSON.stringify(f.updated.at(-1)).includes('恢复'));
    } finally {
      f.close();
    }
  });
// Only a machine that is enabled is waited for. A resident that waits on its machine, which the owner then disables, does not start, and
// the owner hears it in the direct chat once, as for any start of the resident that fails.
test('a resident that waits on its machine is told down to the owner once the owner disables that machine', async () => {
  const f = residentFixture();
  try {
    f.rt.down = coded('client_offline', '机器 machine-b 不能用');
    f.sessions.unavailable('m', 'machine_offline', '机器 machine-b 不能用');
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    await f.tick();
    assert.deepEqual([postedOf(f), residentOf(f).startWait?.machines], [[], ['m']]);
    f.store.data.machines[0].enabled = false;
    f.clock.now += 10000;
    await f.tick();
    await f.tick();
    assert.deepEqual(postedOf(f), [down(`常驻 Agent 的配置「${f.config.name}」所在的机器已停用`)]);
    assert.equal(residentOf(f).startWait, undefined);
  } finally {
    f.close();
  }
});
test('when the resident agent cannot start, the owner is told once, not on every message or tick', async () => {
  const f = residentFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_1', content: '早' });
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    for (let i = 0; i < 3; i++) await f.tick();
    await f.send({ messageId: 'om_3', content: '还在吗' });
    await f.settle();
    assert.deepEqual(postedOf(f), [down(startFailure)]);
    assert.deepEqual(f.quotes, [], 'nothing asks the owner to send the messages again');
  } finally {
    f.close();
  }
});
test('a resident agent that cannot start is tried again at once by the next message, and without one only once ten minutes passed, never with another notice, so that a start that keeps failing does not spin; the messages that waited reach the agent that starts', async () => {
  const f = residentFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    assert.equal(f.launched.length, 1);
    for (let i = 0; i < 3; i++) await f.tick();
    assert.equal(f.launched.length, 1, 'the ticks that follow start nothing');
    f.clock.now += 10 * 60 * 1000;
    await f.tick();
    assert.equal(f.launched.length, 2, 'ten minutes later a tick tries once more');
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    assert.equal(f.launched.length, 3, 'a new message tries again at once');
    assert.deepEqual(postedOf(f), [down(startFailure)], 'and the owner is not told again');
    delete f.fake.fail.launch;
    await f.send({ messageId: 'om_3', content: '还在吗' });
    await f.settle();
    const t = residentOf(f);
    assert.equal(t.state, 'open');
    assert.equal(
      promptsTo(f, refOf(f, t)).join('\n\n'),
      [opening, '早', '在吗', '还在吗'].join('\n\n'),
      'the agent gets the opening and the messages that waited, in order',
    );
  } finally {
    f.close();
  }
});
test('the opening of a new context says what waits on the owner and what the owner waits on, in the direct chats', async () => {
  const f = residentFixture({});
  try {
    // A work topic of the chat, of before the resident was on, whose agent waits on a request that nobody answered.
    await f.send({ messageId: 'om_work', content: '修登录' });
    await f.settle();
    const [work] = f.store.data.topics;
    f.rt.requests[refOf(f, work)] = [bash];
    f.rt.stream(refOf(f, work)).open(1);
    await f.commit();
    f.b.resident = residentSetting;
    await talk(f, 'om_1', '开个话题修登录页', '好');
    const resident = residentOf(f);
    // Another one, whose agent exited.
    f.store.data.topics.push({
      ...resident,
      id: 't-gone',
      rootId: 'om_root_gone',
      title: '整理周报',
      session: undefined,
      state: 'closed',
    });
    f.store.links.link('t-gone', f.tasks.create('整理周报').id);
    await askForHandoff(f);
    await finishTurn(f, refOf(f, resident), '没有要交接的事。');
    const told = promptsTo(f, refOf(f, resident)).join('\n');
    assert.ok(told.includes(`在等所有者处理的事：\n- 话题「${work.title}」`));
    assert.ok(told.includes('有一张「权限确认 · Bash」卡片在等所有者点。'));
    assert.ok(told.includes('所有者在等的事：\n'));
    assert.ok(told.includes('- 话题「整理周报」（在「个人助手」，话题 ID t-gone）：Agent 已退出'));
    assert.ok(!told.includes('话题「常驻 Agent」'), 'the resident is not a topic that the owner waits on');
  } finally {
    f.close();
  }
});
// The agent of the resident exits during the day, as seen by the runtime list (a commit) or only once something is typed to it. The session
// stays the same: it starts a new agent on its conversation when the next input comes, and nothing is said in the chat.
test('a resident agent that exits is started again by the next messages of the owner, which it answers in the order they came in, without a word in the chat before them', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    const before = [f.quotes.length, f.posted.length];
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.commit();
    assert.deepEqual([f.quotes.length, f.posted.length], before, 'the exit is quiet');
    await f.send({ messageId: 'om_2', content: '帮我订明天下午的会议室' });
    await f.send({ messageId: 'om_3', content: '改成后天下午' });
    await f.settle();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.equal(f.prompts(next).join('\n\n'), ['帮我订明天下午的会议室', '改成后天下午'].join('\n\n'));
    assert.equal(f.store.data.topics.length, 1);
    await finishTurn(f, next, '订好了');
    assert.deepEqual(f.quotes.at(-1)?.slice(0, 3), ['a', 'oc_1', 'om_2']);
  } finally {
    f.close();
  }
});
test('a message to a resident session whose agent exited before a commit showed it is answered by a new agent instead of being lost', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.deepEqual(f.prompts(next), ['在吗']);
    await finishTurn(f, next, '在。');
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('在。')]);
  } finally {
    f.close();
  }
});
test('a message for the resident whose agent exits after Bridge found it alive is answered by a new agent instead of being lost', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    const old = refOf(f, residentOf(f));
    // The agent exits as the message reaches it.
    f.rt.on.prompt = (params, run) => {
      for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
      return run(params);
    };
    await f.send({ messageId: 'om_2', content: '在吗' });
    await f.settle();
    delete f.rt.on.prompt;
    await f.commit();
    const next = refOf(f, residentOf(f));
    assert.notEqual(next, old);
    assert.deepEqual(f.prompts(next), ['在吗']);
    await finishTurn(f, next, '在。');
    assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('在。')]);
  } finally {
    f.close();
  }
});
for (const kind of agentKinds)
  test(`the resident agent of ${kind} resumes its conversation when it starts again after an exit during the day, and every daily renew begins a new conversation`, async () => {
    const f = residentFixture();
    try {
      Object.assign(f.config, { kind, permissionMode: kind === 'claude' ? 'default' : undefined });
      // The client would resume these conversations if it were asked to.
      f.fake.sessions = ['s-1', 's-2'];
      await f.send({ messageId: 'om_1', content: '早' });
      await f.settle();
      const first = refOf(f, residentOf(f));
      f.rt.stream(first).emit({ type: 'resume', resume: 's-1' });
      await finishTurn(f, first, '早上好');
      // An edit that has not reached the resident's own configure step does not change this restart.
      f.config.model = 'later';
      // The agent exits during the day, and the next message starts it again.
      for (const a of f.rt.agents) f.rt.stream(a.ref).exit();
      await f.commit();
      await f.send({ messageId: 'om_2', content: '在吗' });
      await f.settle();
      const second = refOf(f, residentOf(f));
      assert.equal(f.launched[1][1].model, f.launched[0][1].model);
      f.rt.stream(second).emit({ type: 'resume', resume: 's-2' });
      await finishTurn(f, second, '在');
      // At 04:00 the context is renewed.
      await askForHandoff(f);
      await finishTurn(f, second, '没有要交接的事。');
      assert.deepEqual(
        f.launched.map((l) => [(l[1] as { kind: string }).kind, (l[1] as { resume?: string }).resume]),
        [
          [kind, undefined],
          [kind, 's-1'],
          [kind, undefined],
        ],
      );
    } finally {
      f.close();
    }
  });
test('the live topics that a trusted caller reads leave out the resident', async () => {
  const f = residentFixture();
  try {
    await f.send({ messageId: 'om_1', content: '你好' });
    await f.settle();
    f.b.resident = undefined;
    await f.send({ messageId: 'om_2', content: '修一下登录页' });
    await f.settle();
    const digests = new ApiDigests(f.store.topics, {
      channel,
      judgments: noJudgments,
      topics: f.topics,
      tasks: f.tasks,
    });
    assert.deepEqual(
      (await digests.context()).topics.map((t) => t.title),
      ['修一下登录页'],
    );
  } finally {
    f.close();
  }
});
test('a direct chat may have a resident agent, with a project and a configuration that exist, both or neither; null turns it off; a group refuses it, and a project or a configuration that it uses cannot be removed', (t) => {
  const dm = { appId: 'a', chatId: 'oc_dm', chatType: 'p2p' as const },
    group = { appId: 'a', chatId: 'oc_group', chatType: 'group' as const },
    configs: AgentConfig[] = [{ id: 'c', name: 'machine-b · Claude', machineId: 'm', kind: 'claude' }];
  const data = () => bindingData([], configs);
  assert.equal('resident' in normalizeBinding({ name: '私聊' }, dm, data()), false);
  const b = normalizeBinding({ name: '私聊', resident: residentSetting }, dm, data());
  assert.deepEqual(b.resident, residentSetting);
  for (const [resident, error] of [
    [{ projectId: 'p' }, /^Error: 常驻 Agent 要同时选项目和 Agent 配置$/],
    [{ agentConfigId: 'c' }, /^Error: 常驻 Agent 要同时选项目和 Agent 配置$/],
    [{ projectId: 'gone', agentConfigId: 'c' }, /^Error: 项目不存在$/],
    [{ projectId: 'p', agentConfigId: 'gone' }, /^Error: Agent 配置不存在$/],
    ['p', /^Error: 字段无效：resident$/],
  ] as [unknown, RegExp][]) {
    assert.throws(() => normalizeBinding({ name: '私聊', resident }, dm, data()), error, JSON.stringify(resident));
    assert.throws(() => changeBinding(b, { resident }, data()), error, JSON.stringify(resident));
    assert.deepEqual(b.resident, residentSetting);
  }
  assert.throws(
    () => normalizeBinding({ name: '产品群', defaultProjectId: 'p', resident: residentSetting }, group, data()),
    /^Error: 群聊不能设置常驻 Agent$/,
  );
  const g = normalizeBinding({ name: '产品群', defaultProjectId: 'p' }, group, data());
  assert.throws(() => changeBinding(g, { resident: residentSetting }, data()), /^Error: 群聊不能设置常驻 Agent$/);
  assert.equal('resident' in g, false);
  // A change that leaves the field out keeps it, and null or an empty object turns it off.
  changeBinding(b, { requireMention: true }, data());
  assert.deepEqual(b.resident, residentSetting);
  changeBinding(b, { resident: null }, data());
  assert.equal('resident' in b, false);
  changeBinding(b, { resident: residentSetting }, data());
  changeBinding(b, { resident: {} }, data());
  assert.equal('resident' in b, false);
  // The project and the configuration of a resident agent stay while it uses them.
  changeBinding(b, { resident: residentSetting }, data());
  const { store, close } = managedStore();
  t.after(close);
  Object.assign(store.data, bindingData([b], configs));
  assert.throws(() => removeProject(store.capabilities, 'p'), /^Error: 请先修改使用该项目的会话绑定$/);
  assert.throws(() => removeAgentConfig(store.capabilities, 'c'), /^Error: 私聊的常驻 Agent 用这个配置，不能删除$/);
});
test('what the resident brings in through norn message shows in the main flow of the direct chat, quoting the owner message of the turn, like its replies', async () => {
  const f = residentFixture();
  try {
    await talk(f, 'om_1', '早', '早上好');
    await f.send({ messageId: 'om_2', content: '把群里那条消息带进来' });
    await f.settle();
    const ref = refOf(f, residentOf(f));
    const call = loose<Call>(async (_m, method) =>
      method === 'ownerMessage'
        ? {
            chatId: 'oc_x',
            chatName: '群',
            chatType: 'group',
            messageId: 'om_x',
            sender: { id: 'u', name: '某人' },
            at: 1,
            text: '原文',
            link: 'l',
          }
        : {},
    );
    const messages = new Messages(f.store.messages, {
      tasks: f.tasks,
      topics: f.topics,
      app: f.deps.app,
      owner: () => f.m,
      channel: () => 'fake-chat',
      channelOps: ownerChannel(call),
      send: async () => 'om_unused',
      judgments: noJudgments,
      updateCard: f.deps.updateCard,
      outbox: new Outbox(path.join(f.store.dir, 'outbox')),
      agentPrefix: () => false,
      routes: noLogins.routes,
    });
    // What went out before is the reply to om_1, which quotes it.
    const before = f.quotes.length;
    await commandsOf(f, [messages]).run(f.m, 'messages', 'attach', { agent: ref, messageId: 'om_x' });
    await later(20);
    assert.deepEqual(f.replies, []);
    assert.deepEqual(
      f.quotes.slice(before).map((q) => q[2]),
      ['om_2'],
    );
    assert.ok(f.store.residents.get(residentOf(f).id)?.posted.includes('om_bot_2'));
  } finally {
    f.close();
  }
});
test('the confirmation card of a schedule goes where the resident talks, which has no message of the chat as its root; a schedule into the session is refused on every path, and one that exists is paused when it runs', async () => {
  const f = agentFixture({ binding: { ...direct, resident: residentSetting } });
  try {
    // Feishu refuses a reply to a message that does not exist, such as the root of the resident, which no message began.
    const reply = f.topics.deps.reply;
    f.topics.deps.reply = async (a, chatId, rootId, content) => {
      if (rootId.startsWith('bridge:')) throw Error('飞书接口错误 230011：消息不存在');
      return reply(a, chatId, rootId, content);
    };
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    const session = f.store.data.topics[0];
    assert.deepEqual(
      [f.store.residents.has(session.id), session.state, session.rootId.startsWith('bridge:')],
      [true, 'open', true],
    );
    await f.call('add', weekdays930, session);
    const card = f.store.schedules.routing.proposal(session.id)?.messageId;
    assert.ok(
      card && f.store.residents.get(session.id)!.posted.includes(card),
      'the confirmation card is in the main flow',
    );
    assert.deepEqual(
      f.replies.filter((r) => r[2].startsWith('bridge:')),
      [],
    );
    // The resident keeps one session, which a schedule into it would not follow across its daily renews: norn schedule add refuses it, and
    // so do Schedules.add, which a click on a card from before goes through, and the API.
    const intoSession = { ...daily, mode: 'into', topicId: session.id, cron: '*/5 * * * *', task: '回复当前时间' };
    await assert.rejects(f.call('add', { ...weekdays930, mode: 'into' }, session), residentInto);
    assert.throws(() => f.schedules.add(intoSession), residentInto);
    const setup = new ApiSetup(f.store.feishu, {
      schedules: f.schedules,
      // No event schedule is made here.
      events: { issue: () => assert.fail('an event schedule was made') },
      chatName: async () => '私聊',
    });
    assert.throws(
      () => setup.createSchedule(intoSession),
      (e: Thrown) => e.code === 'invalid_request' && residentInto.test(e.message),
    );
    assert.deepEqual(f.store.data.schedules, []);
    // A schedule into the session that Bridge took before it refused them is paused when it runs, without a prompt to the session.
    const before = {
      ...intoSession,
      id: 's-into',
      paused: false,
      createdBy: { api: true as const },
      createdAt: f.clock.now,
      handledUntil: f.clock.now,
      count: 0,
      runs: [],
    } as Schedule;
    f.store.data.schedules.push(before);
    const prompts = promptsOf(f).length;
    f.at('2026-11-06T08:05:00+08:00');
    await f.schedules.tick();
    await f.settle();
    const stored = f.store.data.schedules[0];
    assert.deepEqual(
      [stored.paused, stored.runs.map((r) => [r.outcome, r.reason])],
      [true, [['skipped', residentIntoText]]],
    );
    assert.equal(promptsOf(f).length, prompts);
    assert.deepEqual(scheduleLogs(f).at(-1), [
      'info',
      `个人助手：定时任务 s-into 投进的是常驻 Agent 的会话，已暂停：${residentIntoText}`,
    ]);
  } finally {
    f.close();
  }
});
test('a first prompt that the resident agent refuses because it waits for a confirmation is given again, so that the opening and the message that waited both reach it', async () => {
  const f = residentFixture();
  try {
    // The runtime refuses the next prompt: the agent waits for a confirmation as it starts.
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', '等待确认');
    };
    await f.send({ messageId: 'om_1', content: '早' });
    await f.settle();
    const t = residentOf(f);
    const state = await f.sessions.get(t.session!);
    assert.deepEqual(state.queued, []);
    assert.deepEqual(
      state.current.map((id) => id.split(':')[0]),
      ['opening', 'msg'],
      'the opening and the message are with the agent, none of them lost',
    );
  } finally {
    f.close();
  }
});

test('an unconfirmed turn tells the resident owner that completion is unknown', async (t) => {
  const f = residentFixture();
  t.after(() => f.close());
  await f.send({ messageId: 'om_1', content: 'check' });
  await f.settle();
  const log = f.rt.log('m'),
    p = refOf(f, residentOf(f));
  log.emit(p, {
    type: 'turn.ended',
    input: log.turnInput(p),
    joined: log.typed.slice(1).map(([, input]) => input.id),
    reason: 'unconfirmed',
    final: null,
  });
  await f.settle();
  assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_1', notice('Agent 已结束本轮处理，无法确认是否完成。')]);
});

test('a resident command explains that the reply remains in the topic', async (t) => {
  const f = residentFixture();
  t.after(() => f.close());
  await f.send({ messageId: 'om_command', content: '/help' });
  await f.settle();
  const log = f.rt.log('m'),
    p = refOf(f, residentOf(f));
  // A command goes to the agent only between turns, so it follows the end of the opening turn.
  await finishTurn(f, p);
  const delivery = log.typed.find(([, input]) => input.text === '/help')![1];
  log.emit(p, { type: 'turn.ended', input: delivery.id, reason: 'unconfirmed', evidence: 'command', final: null });
  await f.settle();
  assert.deepEqual(f.quotes.at(-1), [
    'a',
    'oc_1',
    'om_command',
    notice('命令已交给 Agent。norn 无法跟踪这类命令的处理结果，回复会显示在话题里。'),
  ]);
});

// A command that starts no turn, such as /compact, waits for the quiet window of the machine; a message that the owner sends meanwhile
// starts a turn that takes the command along (see AgentRuntime.deliver). The turn answers the message, so its replies quote the message,
// not the command: here without a COT, which Feishu refused, and whose origin the quotes would follow otherwise.
test('a turn that takes a command of the owner along with a message quotes its replies under the message', async (t) => {
  const f = residentFixture(undefined, { cot: false });
  t.after(() => f.close());
  await f.send({ messageId: 'om_command', content: '/compact' });
  await f.settle();
  const log = f.rt.log('m'),
    p = refOf(f, residentOf(f));
  // The machine takes each input without starting a turn, as herdr does for a command that the agent handles by itself.
  const delivered: string[] = [];
  log.deliver = async (_, input) => {
    delivered.push(input.id);
    return { delivered: true };
  };
  // A command goes to the agent only between turns, so it follows the end of the opening turn.
  await finishTurn(f, p);
  await f.send({ messageId: 'om_2', content: '帮我看看今天的待办' });
  await f.settle();
  assert.equal(delivered.length, 2);
  log.emit(p, { type: 'turn.started', input: delivered[0], deliveries: delivered });
  f.says(p, '今天有两件事');
  await f.commit();
  assert.deepEqual(f.quotes.at(-1), ['a', 'oc_1', 'om_2', replyOf('今天有两件事')]);
});
