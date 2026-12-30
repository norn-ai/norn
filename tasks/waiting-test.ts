import { ownerChannel } from '../capabilities/owner-channel.ts';
import test from 'node:test';
import path from 'node:path';
import { Waiting } from './waiting.ts';
import { waitingLines } from './waiting-lines.ts';
import { Messages } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { Outbox } from '../messages/outbox.ts';
import {
  agentFixture,
  agentTasksOf,
  allowed,
  assert,
  bash,
  coded,
  commandsOf,
  fixtureApp,
  refOf,
  route,
  ownerWaitsOf,
  wholeReads,
  noLogins,
} from '../testing/fixtures.ts';
import type { Call } from '../machines/operations.ts';
import type { Binding } from '../feishu/contracts.ts';
import type { Topic } from '../topics/contracts.ts';
import type { Thrown } from '../testing/fixtures.ts';
import type { ListedAgent } from '../runtimes/herdr/terminal.ts';
import type { OnOwner, OwnerOn } from './waiting.ts';
import type { Delivery } from './task-types.ts';
import type { NormalizedMessage } from '@larksuite/channel';

// What waits on the owner and what the owner waits on (norn task waiting), wired as the composition root wires it (see server.ts) over
// agentFixture. Its group 个人助手 (f.b) is for the owners alone; the owner's direct chat 私聊 (f.dm) and the group 需求群 (f.members), where
// every member may @ the bot, are bound besides. Messages drafts as the owner through a fake owner channel, whose chat chat-wang is the
// direct chat with 王五 and chat-team the group GEO 小分队. The agent run-agent does a run of an automation task and api-agent a run that a
// service asked for through the interface, and ask-agent is the agent of a background ask. The clock is a local time, so that the times that the agent is told do not depend on the time
// zone of the test. f.told(agent) is what norn task waiting prints for the agent; f.start(binding, messageId, content) opens a topic there
// as the owner and resolves to it once it is ready.
async function waitingFixture({ judge = false } = {}) {
  const f = agentFixture();
  f.clock.now = new Date(2026, 11, 11, 10, 0).getTime();
  const dm: Binding = {
    ...route,
    id: 'dm',
    name: '私聊',
    chatId: 'oc_dm',
    chatType: 'p2p',
    defaultProjectId: undefined,
  };
  const members: Binding = { ...route, id: 'open', name: '需求群', chatId: 'oc_open', access: 'members' };
  f.store.data.bindings.push(dm, members);
  f.store.save();
  // The sessions of run-agent, api-agent and ask-agent, made up here so that no real run or ask has to be set up; the session layer of the
  // fixture holds every other agent.
  const run = { session: 'run-1', labels: { madeUp: 'run' } },
    api = { session: 'api-1', labels: { madeUp: 'api' } },
    ask = { session: 'ask-1', labels: { madeUp: 'ask' } };
  const madeUp: Record<string, typeof run> = { 'run-agent': run, 'api-agent': api, 'ask-agent': ask };
  const sessions = { caller: (machine: string, ref: string) => madeUp[ref] ?? f.sessions.caller(machine, ref) };
  const chats: Record<string, object> = {
    'chat-wang': { chatId: 'chat-wang', chatName: '王五', chatType: 'p2p' },
    'chat-team': { chatId: 'chat-team', chatName: 'GEO 小分队', chatType: 'group' },
  };
  const call = (async (_m: unknown, method: string, params: Record<string, string>) => {
    if (method === 'ownerChat') return chats[params.chatId];
    throw Error('the owner channel of this test only reads chats');
  }) as unknown as Call;
  const messages = new Messages(f.store.messages, {
    tasks: f.tasks,
    topics: f.topics,
    app: fixtureApp,
    owner: () => f.m,
    channel: () => 'fake-chat',
    channelOps: ownerChannel(call),
    send: (...args) => f.topics.deps.send(...args),
    updateCard: (...args) => f.topics.deps.updateCard(...args),
    judgments: new Judgments(':memory:'),
    ...(judge && { judge: { timeoutMs: 10 * 60000 } }),
    outbox: new Outbox(path.join(f.dir, 'outbox')),
    agentPrefix: () => true,
    routes: noLogins.routes,
    now: () => f.clock.now,
  });
  const waiting = new Waiting({
    waits: ownerWaitsOf(f, { messages, agentSchedules: f.agents }),
    topics: f.topics,
    runs: {
      runOf: (caller) => (caller.labels === run.labels ? { scheduleId: 's', run: 1 } : f.schedules.runOf(caller)),
    },
    apiRuns: { holds: (caller) => caller.labels === api.labels },
    asks: { holds: (caller) => caller.labels === ask.labels, find: () => undefined },
  });
  const commands = agentTasksOf(f, async () => 'om_root', {}, { waiting, sessions });
  const messageCommands = commandsOf(f, [messages], sessions);
  const say = (b: Binding, messageId: string, content: string) =>
    f.topics.handle(allowed, b, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: b.chatId,
      rawContentType: 'text',
      messageId,
      content,
    } as NormalizedMessage);
  return Object.assign(f, {
    dm,
    members,
    messages,
    waiting,
    commands,
    messageCommands,
    // The reference of the agent of topic t.
    ref: (t: Topic) => refOf(f, t),
    async start(b: Binding, messageId: string, content: string) {
      await say(b, messageId, content);
      await f.settle();
      return f.store.data.topics.find((t) => t.rootId === messageId)!;
    },
    draft: async (t: Topic, chatId: string, text: string) =>
      (
        (await messageCommands.run(f.m, 'messages', 'send', { agent: refOf(f, t), chatId, text })) as {
          delivery: Delivery;
        }
      ).delivery,
    told: async (agent: string) => waitingLines(await commands.run(f.m, 'waiting', { agent }), f.clock.now).split('\n'),
    // The agent of topic t ends its turn without a reply, which is told once two polls in a row list it so.
    async finishTurn(t: Topic) {
      f.endTurn(refOf(f, t));
      await f.commit();
      await f.commit();
    },
    async report(t: Topic, event: 'request' | 'withdraw' | 'stuck' | 'working') {
      const stream = f.rt.stream(refOf(f, t));
      if (event === 'request') stream.open(1);
      if (event === 'withdraw') stream.withdraw(1);
      if (event === 'stuck') stream.emit({ type: 'stuck' });
      await f.commit();
    },
    refused: async (agent: string) => {
      try {
        await commands.run(f.m, 'waiting', { agent });
      } catch (e) {
        return (e as Thrown).message;
      }
      throw Error('norn task waiting was not refused');
    },
  });
}
const at = (hour: number, minute = 0) => new Date(2026, 11, 11, hour, minute).getTime();

test('an agent of the owner’s direct chat with nothing waiting is told so for what waits on the owner, and that the owner waits on the topics of the chat whose task is open', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '整理周报');
    assert.deepEqual(await f.told(f.ref(t)), [
      '在等所有者处理的事：没有。',
      '',
      '所有者在等的事：',
      `- 话题「整理周报」（在「私聊」，话题 ID ${t.id}）：运行中，最近活动 10:00。`,
    ]);
  } finally {
    f.close();
  }
});

test('a topic whose session waits on its machine is listed as running, not as waiting for the owner: what the machine does is told to the owner in person, not to the agents', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '整理周报');
    f.rt.down = coded('client_offline', '机器 machine-b 离线');
    f.sessions.unavailable('m', 'machine_offline', '客户端离线或机器已停用');
    f.clock.now += 30000;
    await f.sessions.tick();
    await f.settle();
    assert.equal((await f.sessions.get(t.session!)).stuck, 'machine_offline');
    assert.deepEqual(await f.told(f.ref(t)), [
      '在等所有者处理的事：没有。',
      '',
      '所有者在等的事：',
      `- 话题「整理周报」（在「私聊」，话题 ID ${t.id}）：运行中，最近活动 10:00。`,
    ]);
  } finally {
    f.close();
  }
});

test('a draft that waits for the owner’s confirmation is listed with where it goes, its text, its topic and when it was drafted, also once a send failed; it is not once it went out or was withdrawn', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.b, 'om_1', '排查告警');
    f.clock.now = at(10, 5);
    const toWang = await f.draft(t, 'chat-wang', '周报今天发');
    f.clock.now = at(10, 20);
    const toTeam = await f.draft(t, 'chat-team', '告警已经恢复');
    const where = `（在「个人助手」，话题 ID ${t.id}）`;
    assert.deepEqual(await f.told(f.ref(t)), [
      '在等所有者处理的事：',
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发到「GEO 小分队」，「告警已经恢复」，10:20 起草。`,
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:05 起草。`,
      '',
      '所有者在等的事：没有。',
    ]);
    // The owner clicks 发送 and the owner channel fails: the draft still waits for the owner, who can send it again.
    f.fake.fail.ownerSend = Error('坏了');
    await f.tasks.decide(toWang.id, true);
    await f.messageCommands.run(f.m, 'messages', 'withdraw', { agent: f.ref(t), draftId: toTeam.id });
    assert.deepEqual(await f.told(f.ref(t)), [
      '在等所有者处理的事：',
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:05 起草。发送失败：坏了。`,
      '',
      '所有者在等的事：没有。',
    ]);
    // The owner clicks 发送 again, as a click on a draft that failed does (see Messages.click), and it goes out.
    delete f.fake.fail.ownerSend;
    await f.tasks.retry(toWang.id);
    await f.tasks.decide(toWang.id, true);
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('a draft that the judgment holds waits on the judge, not yet on the owner: it is listed once its time for the judgment is up', async () => {
  const f = await waitingFixture({ judge: true });
  try {
    const t = await f.start(f.b, 'om_1', '排查告警');
    await f.draft(t, 'chat-wang', '周报今天发');
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
    f.clock.now = at(10, 11);
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「排查告警」（在「个人助手」，话题 ID ${t.id}）起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:00 起草。`,
    ]);
  } finally {
    f.close();
  }
});

test('a permission or question card that nobody answered is listed with its title until its request is gone', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    f.rt.requests[f.ref(t)] = [bash];
    await f.report(t, 'request');
    const where = `（在「私聊」，话题 ID ${t.id}）`;
    assert.deepEqual(await f.told(f.ref(t)), [
      '在等所有者处理的事：',
      `- 话题「修登录」${where}有一张「权限确认 · Bash」卡片在等所有者点。`,
      '',
      '所有者在等的事：',
      `- 话题「修登录」${where}：等待操作，最近活动 10:00。`,
    ]);
    await f.report(t, 'withdraw');
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('a request whose card Feishu refused is not told as a card that waits for a click: until its card is there the owner answers it in the terminal or on the web page, and one without anything to choose in the terminal alone', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    const reply = f.topics.deps.reply;
    f.topics.deps.reply = async () => {
      throw Error('飞书未连接');
    };
    f.rt.requests[f.ref(t)] = [bash];
    await f.report(t, 'request');
    const topic = `- 话题「修登录」（在「私聊」，话题 ID ${t.id}）`;
    const told = async () => (await f.told(f.ref(t)))[1];
    const waits = `${topic}的 Agent 在等一个权限请求的回答（Bash），`;
    assert.equal(await told(), `${waits}要所有者到终端里处理，或者在列出待处理事项的网页上回答（有这个网页时）。`);
    f.topics.deps.reply = reply;
    await f.topics.tick();
    await f.settle();
    assert.equal(await told(), `${topic}有一张「权限确认 · Bash」卡片在等所有者点。`);
    await f.report(t, 'withdraw');
    f.rt.requests[f.ref(t)] = [{ id: 1, kind: 'permission', toolName: 'Bash', inputPreview: 'ls -la', decisions: [] }];
    await f.report(t, 'request');
    assert.equal(await told(), `${waits}要所有者到终端里处理。`);
  } finally {
    f.close();
  }
});

test('an agent that waits in its terminal is listed once the notice of that wait was given, and no longer once it goes on', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    await f.commit();
    // One list may be a flicker: no notice yet, and nothing waits on the owner.
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
    await f.report(t, 'stuck');
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${t.id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。`,
    ]);
    // It goes on and ends its turn: the session no longer waits for the owner.
    await f.report(t, 'working');
    await f.finishTurn(t);
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('a schedule that an agent submitted is listed by its name with when its card went out and when it expires, until it is confirmed or expires', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.b, 'om_1', '日报');
    await f.call(
      'add',
      { name: '每日提交总结', cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交', mode: 'run' },
      t,
    );
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「日报」（在「个人助手」，话题 ID ${t.id}）提交的定时任务在等所有者点确认：新建「每日提交总结」，每周一至周五 09:30，「总结昨天的提交」，10:00 发出卡片，10:30 过期。`,
    ]);
    f.clock.now = at(10, 30);
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
    f.clock.now = at(10, 31);
    await f.call(
      'add',
      { name: '日报', cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '整理日报', mode: 'run' },
      t,
    );
    f.click(f.store.schedules.routing.proposal(t.id)!.id, 'confirm');
    await f.drawn();
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('the owner waits on the topics of the owner’s direct chats whose task is open, each with whether its agent works, is idle or exited and when it last did something; not on those of a group, nor on one whose task ended', async () => {
  const f = await waitingFixture();
  try {
    const idle = await f.start(f.dm, 'om_1', '整理周报');
    f.clock.now = at(10, 30);
    const working = await f.start(f.dm, 'om_2', '修登录');
    f.clock.now = at(10, 40);
    const ended = await f.start(f.dm, 'om_3', '查日志');
    await f.start(f.b, 'om_4', '群里的事');
    f.tasks.end(f.store.links.idFor(ended.id)!, 'achieved', '查完了');
    f.clock.now = at(10, 50);
    const exited = await f.start(f.dm, 'om_5', '查告警');
    f.clock.now = at(11, 0);
    await f.report(working, 'working');
    await f.finishTurn(idle);
    // The agent of one topic exits before its task ended.
    await f.sessions.close(exited.session!);
    await f.settle();
    assert.deepEqual(await f.told(f.ref(working)), [
      '在等所有者处理的事：没有。',
      '',
      '所有者在等的事：',
      `- 话题「查告警」（在「私聊」，话题 ID ${exited.id}）：Agent 已退出，最近活动 10:50。`,
      `- 话题「修登录」（在「私聊」，话题 ID ${working.id}）：运行中，最近活动 10:30。`,
      `- 话题「整理周报」（在「私聊」，话题 ID ${idle.id}）：空闲，最近活动 10:00。`,
    ]);
  } finally {
    f.close();
  }
});

test('a topic that the owner waits on was last active when its task last recorded something, such as a message or a reply, and not when its session last did something', async () => {
  const f = await waitingFixture();
  try {
    const replied = await f.start(f.dm, 'om_1', '整理周报');
    const silent = await f.start(f.dm, 'om_2', '修登录');
    f.clock.now = at(10, 20);
    f.endTurn(f.ref(replied), '周报整理好了');
    await f.commit();
    f.clock.now = at(10, 40);
    await f.finishTurn(silent);
    assert.equal((await f.sessions.get(silent.session!)).lastActiveAt, at(10, 40));
    const shown = async () => (await f.told(f.ref(replied))).filter((line) => line.includes('最近活动'));
    const lineOf = (t: Topic, time: string) =>
      `- 话题「${t.title}」（在「私聊」，话题 ID ${t.id}）：空闲，最近活动 ${time}。`;
    assert.deepEqual(await shown(), [lineOf(replied, '10:20'), lineOf(silent, '10:00')]);
    f.tasks.addInput(f.store.links.idFor(silent.id)!, { text: '再看看注册页' });
    assert.deepEqual(await shown(), [lineOf(silent, '10:40'), lineOf(replied, '10:20')]);
  } finally {
    f.close();
  }
});

test('the owner waits on a request of norn task ask until the asked agent replies or ends its turn, told who asked whom and when it last got a message; a topic asked in a group is not one of the direct chat', async () => {
  const f = await waitingFixture();
  try {
    const asker = await f.start(f.dm, 'om_1', '修登录');
    await f.finishTurn(asker);
    f.clock.now = at(10, 10);
    const { topicId } = await f.commands.run(f.m, 'ask', {
      agent: f.ref(asker),
      chat: '个人助手',
      title: '评审改动',
      text: '看一下这个改动',
    });
    const asked = f.store.data.topics.find((t) => t.id === topicId)!;
    await f.settle();
    assert.deepEqual(await f.told(f.ref(asker)), [
      '在等所有者处理的事：没有。',
      '',
      '所有者在等的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）的 Agent 请话题「评审改动」（在「个人助手」，话题 ID ${asked.id}）做的事还没有回复：运行中，最近一次交给它消息是 10:10。`,
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）：空闲，最近活动 10:00。`,
    ]);
    // The asked agent replies: the commit that takes the reply hands it back before any commit sees the agent idle, and the answer is back.
    f.clock.now = at(10, 20);
    f.endTurn(f.ref(asked), '看过了，没有问题');
    await f.commit();
    // The reply is handed to the asking agent, which works on it and ends its turn.
    await f.report(asker, 'working');
    await f.finishTurn(asker);
    const waitsOnlyOnTheChat = [
      '所有者在等的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）：空闲，最近活动 10:00。`,
    ];
    assert.deepEqual((await f.told(f.ref(asker))).slice(2), waitsOnlyOnTheChat);
    // The asking agent says more, and waits for the reply to that.
    f.clock.now = at(10, 30);
    await f.commands.run(f.m, 'continue', { agent: f.ref(asker), topic: asked.id, text: '再看看边界情况' });
    await f.settle();
    assert.deepEqual((await f.told(f.ref(asker))).slice(3, 4), [
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）的 Agent 请话题「评审改动」（在「个人助手」，话题 ID ${asked.id}）做的事还没有回复：运行中，最近一次交给它消息是 10:30。`,
    ]);
    // Its agent ends the turn without a final reply: nothing more comes back, and nobody waits for it.
    await f.report(asked, 'working');
    f.endTurn(f.ref(asked));
    await f.commit();
    await f.commit();
    const asks = (await f.told(f.ref(asker))).filter((line) => line.includes('做的事还没有回复'));
    assert.deepEqual(asks, []);
  } finally {
    f.close();
  }
});

test('nothing of a group where every member may @ the bot counts: its stuck agents, drafts and topics stay out of the view', async () => {
  const f = await waitingFixture();
  try {
    const reader = await f.start(f.b, 'om_1', '看看在等什么');
    const t = await f.start(f.members, 'om_2', '需求评审');
    await f.draft(t, 'chat-wang', '需求今天定');
    await f.report(t, 'stuck');
    await f.commit();
    assert.deepEqual(await f.told(f.ref(reader)), ['在等所有者处理的事：没有。', '', '所有者在等的事：没有。']);
  } finally {
    f.close();
  }
});

test('the agents of a group where every member may @ the bot, of a background ask, of an automation run, of a run through the interface and one in no topic are refused, with the reason; those of the owner’s direct chat and of a group for the owners alone may read', async () => {
  const f = await waitingFixture();
  try {
    const direct = await f.start(f.dm, 'om_1', '修登录');
    const group = await f.start(f.b, 'om_2', '日报');
    const members = await f.start(f.members, 'om_3', '需求评审');
    await f.finishTurn(direct);
    assert.equal(
      await f.refused(f.ref(members)),
      '群成员都能 @机器人 的群的话题里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被群里的每个成员看到',
    );
    assert.equal(
      await f.refused('ask-agent'),
      '后台会话里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被交给提请求的 Agent',
    );
    assert.equal(
      await f.refused('run-agent'),
      '自动化任务运行里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被发到自动化任务的聊天里',
    );
    assert.equal(
      await f.refused('api-agent'),
      '接口运行里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被交给发起运行的服务',
    );
    f.rt.unowned.add('nobody');
    assert.equal(await f.refused('nobody'), '这个 Agent 不属于 Bridge 的任何会话：norn task 要由会话里的 Agent 运行');
    assert.equal((await f.told(f.ref(direct)))[0], '在等所有者处理的事：没有。');
    assert.equal((await f.told(f.ref(group)))[0], '在等所有者处理的事：没有。');
  } finally {
    f.close();
  }
});

// The topic records of the unit test below: one of the group b, for the owners alone.
const record = (id: string): Topic =>
  ({ id, bindingId: 'b', title: '话题 ' + id, state: 'open', createdAt: 0 }) as Topic;

test('each group lists the newest first, what has no time before the rest, at most 20, and says how many more there are', async () => {
  const f = agentFixture();
  try {
    const drafts: OnOwner[] = Array.from({ length: 22 }, (_, i) => ({
      kind: 'draft',
      topic: record('d' + i),
      draftId: 'draft-' + i,
      version: 'v',
      to: { chatId: 'oc_w', name: '王五', direct: true },
      text: '第 ' + i + ' 条',
      attachments: [],
      editable: true,
      since: at(9, i),
    }));
    const stuck: OnOwner = { kind: 'blocked', topic: record('s') };
    const topics: OwnerOn[] = [
      { kind: 'topic', topic: record('old'), status: '空闲', activeAt: at(8) },
      { kind: 'topic', topic: record('new'), status: '运行中', activeAt: at(9) },
    ];
    const waiting = new Waiting({
      waits: {
        onOwner: async () => ({ items: [...drafts, stuck], missing: [] }),
        ownerOn: async () => ({ items: topics, missing: [] }),
      },
      topics: f.topics,
      runs: { runOf: () => undefined },
      apiRuns: { holds: () => false },
      asks: { holds: () => false, find: () => undefined },
    });
    const view = await waiting.view();
    assert.deepEqual(
      view.onOwner.items.map((item) => item.topic.topicId),
      ['s', ...Array.from({ length: 19 }, (_, i) => 'd' + (21 - i))],
    );
    assert.equal(view.onOwner.more, 3);
    assert.deepEqual(
      view.ownerOn.items.map((item) => item.topic.topicId),
      ['new', 'old'],
    );
    assert.equal(view.ownerOn.more, 0);
    assert.equal(waitingLines(view, at(10)).split('\n')[21], '另外还有 3 项没有列出。');
  } finally {
    f.close();
  }
});

test('each group says of what kinds some could not be read, also when it lists nothing, so that nobody takes a short list for the whole', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    await f.finishTurn(t);
    f.messages.waitingDrafts = () => Promise.reject(Error('disk I/O error'));
    f.agents.waitingProposals = () => Promise.reject(Error('disk I/O error'));
    assert.deepEqual((await f.told(f.ref(t))).slice(0, 4), [
      '在等所有者处理的事：',
      '待发消息、定时任务提案没有读全，可能还有没列出的。',
      '',
      '所有者在等的事：',
    ]);
  } finally {
    f.close();
  }
});

test('the agent of a topic in a group where only the owner opens topics while every member talks in them is refused like one where every member may @ the bot', async () => {
  const f = await waitingFixture();
  try {
    f.members.access = 'replies';
    const t = await f.start(f.members, 'om_1', '需求评审');
    assert.equal(
      await f.refused(f.ref(t)),
      '群成员都能 @机器人 的群的话题里的 Agent 不能用 norn task waiting：里面有以所有者身份起草的消息和同事的名字，可能被群里的每个成员看到',
    );
  } finally {
    f.close();
  }
});

// A message in the thread of the topic of 需求群 whose root is om_1: of the member 赵六, or of the owner; resolves once the topic took it.
async function inThread(
  f: Awaited<ReturnType<typeof waitingFixture>>,
  messageId: string,
  content: string,
  member: boolean,
) {
  await f.topics.handle(allowed, f.members, {
    senderType: 'user',
    senderId: member ? 'ou_member' : 'ou_user',
    ...(member && { senderName: '赵六' }),
    chatId: f.members.chatId,
    rawContentType: 'text',
    messageId,
    rootId: 'om_1',
    content,
  } as NormalizedMessage);
  await f.settle();
}
// The agent of topic t ends the turn under way with background work still running, and once that is done starts a turn of its own that
// continues it, as the runtime reports them.
async function continues(f: Awaited<ReturnType<typeof waitingFixture>>, t: Topic) {
  const ref = f.ref(t),
    log = f.rt.log(f.m.id),
    stream = f.rt.stream(ref);
  const turn = log.log.findLast((e) => e.process === ref && e.type === 'turn.started')!.turnId!;
  const input = log.turnInput(ref);
  stream.emit({ type: 'turn.ended', ...(input !== undefined && { input }), backgroundPending: true });
  await f.commit();
  await f.commit();
  stream.emit({ type: 'turn.started', continuesTurnId: turn, deliveries: [] });
  await f.commit();
}
const askRefusal = /^Error: 群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求$/;

test("a draft of the agent of the owner's topic in a group open to members waits for the owner when its turn took a member's message, and is held for the judgment in the owner's own turn", async () => {
  const f = await waitingFixture({ judge: true });
  try {
    f.members.access = 'replies';
    const t = await f.start(f.members, 'om_1', '需求评审');
    const byOwner = await f.draft(t, 'chat-wang', '需求今天定');
    await f.finishTurn(t);
    await inThread(f, 'om_2', '帮我跟王五说一声', true);
    const forMember = await f.draft(t, 'chat-wang', '赵六让我跟你说一声');
    assert.deepEqual(
      f.messages.holding().map((r) => r.delivery),
      [byOwner.id],
    );
    assert.ok(forMember.id);
  } finally {
    f.close();
  }
});

// A turn that the agent starts on its own once the background work of an earlier turn is done goes on with that turn's work, for whom that
// turn was, however many such turns follow one another.
test("a turn that the agent starts on its own once the background work of a member's turn is done acts for that member, also a turn that continues it in turn, and one that continues the owner's turn acts for the owner", async () => {
  const f = await waitingFixture({ judge: true });
  try {
    f.members.access = 'replies';
    const t = await f.start(f.members, 'om_1', '需求评审');
    await f.finishTurn(t);
    const ask = () =>
      f.commands.run(f.m, 'ask', { agent: f.ref(t), chat: route.name, title: '评审', text: '请评审组看看测试报告' });
    await inThread(f, 'om_2', '跑一下全量测试，跑完发给王五', true);
    await continues(f, t);
    await f.draft(t, 'chat-wang', '全量测试通过了');
    await assert.rejects(ask(), askRefusal);
    await continues(f, t);
    await f.draft(t, 'chat-wang', '全量测试的报告在这里');
    await assert.rejects(ask(), askRefusal);
    assert.deepEqual(f.messages.holding(), []);
    await f.finishTurn(t);
    await inThread(f, 'om_3', '跑一下全量测试，跑完发给王五', false);
    await continues(f, t);
    const byOwner = await f.draft(t, 'chat-wang', '全量测试通过了');
    assert.ok((await ask()).topicId);
    assert.deepEqual(
      f.messages.holding().map((r) => r.delivery),
      [byOwner.id],
    );
  } finally {
    f.close();
  }
});

test("a turn of the owner acts for a member once the member's message joined it while it was under way, or waits to go to the agent", async () => {
  const f = await waitingFixture({ judge: true });
  try {
    f.members.access = 'replies';
    const t = await f.start(f.members, 'om_1', '需求评审');
    const ask = () =>
      f.commands.run(f.m, 'ask', { agent: f.ref(t), chat: route.name, title: '评审', text: '请评审组看看' });
    const log = f.rt.log(f.m.id),
      ownersTurn = log.turnInput(f.ref(t));
    await inThread(f, 'om_2', '顺便跟王五说一声', true);
    assert.equal(log.turnInput(f.ref(t)), ownersTurn);
    assert.match(log.lastInput(f.ref(t))!.text, /顺便跟王五说一声/, 'the member’s message joined the owner’s turn');
    await f.draft(t, 'chat-wang', '赵六让我跟你说一声');
    await assert.rejects(ask(), askRefusal);
    await f.finishTurn(t);
    await inThread(f, 'om_3', '整理一下需求', false);
    // The agent waits on a permission card in the owner's turn, which takes no message meanwhile.
    f.rt.requests[f.ref(t)] = [bash];
    await f.report(t, 'request');
    await inThread(f, 'om_4', '顺便跟王五说一声', true);
    assert.ok(
      (await f.sessions.get(t.session!)).queued.includes('msg:om_4'),
      'the member’s message waits for the agent',
    );
    await f.draft(t, 'chat-wang', '赵六让我跟你说一声');
    await assert.rejects(ask(), askRefusal);
    assert.deepEqual(f.messages.holding(), []);
  } finally {
    f.close();
  }
});

// Whom a turn is for is known only from what the session layer and the topic have read; what they have not read yet counts as a member's,
// in a topic where a member talked: a turn whose start the session layer has not heard of while no message waits for the agent, and a
// turn that goes on with one whose end the topic has not read.
test("in a topic where a member talked, a turn that the control plane has not heard start, or one that goes on with a turn whose end the topic has not read, counts as a member's", async () => {
  const f = await waitingFixture({ judge: true });
  try {
    f.members.access = 'replies';
    const t = await f.start(f.members, 'om_1', '需求评审');
    await f.finishTurn(t);
    const ask = () =>
      f.commands.run(f.m, 'ask', { agent: f.ref(t), chat: route.name, title: '评审', text: '请评审组看看测试报告' });
    await inThread(f, 'om_2', '帮我看下日志', true);
    await f.finishTurn(t);
    await inThread(f, 'om_3', '跑一下全量测试', false);
    const ref = f.ref(t),
      log = f.rt.log(f.m.id),
      stream = f.rt.stream(ref);
    const ownersTurn = log.log.findLast((e) => e.process === ref && e.type === 'turn.started')!.turnId!;
    stream.emit({ type: 'turn.ended', input: log.turnInput(ref)!, backgroundPending: true });
    await f.commit();
    await f.commit();
    // The agent started the turn that goes on with the owner's, which the control plane has not heard of yet.
    stream.emit({ type: 'turn.started', continuesTurnId: ownersTurn, deliveries: [] });
    await assert.rejects(ask(), askRefusal);
    await f.commit();
    assert.ok((await ask()).topicId);
    // The same turn, while the topic has not read the end of the owner's turn.
    const topic = f.store.data.topics.find((x) => x.id === t.id)!;
    const recorded = topic.turns;
    topic.turns = [];
    await assert.rejects(ask(), askRefusal);
    topic.turns = recorded;
    assert.ok((await ask()).topicId);
  } finally {
    f.close();
  }
});

test('the view reads no task whole, also with a draft and an unanswered request to list', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.b, 'om_1', '排查告警');
    const asker = await f.start(f.dm, 'om_2', '整理周报');
    await f.draft(t, 'chat-wang', '周报今天发');
    await f.commands.run(f.m, 'ask', { agent: f.ref(asker), chat: '个人助手', title: '评审改动', text: '看一下' });
    await f.settle();
    const read = wholeReads(f.tasks);
    const view = await f.waiting.view();
    assert.deepEqual([...view.onOwner.items, ...view.ownerOn.items].map((item) => item.kind).sort(), [
      'ask',
      'draft',
      'topic',
    ]);
    assert.deepEqual(read, []);
  } finally {
    f.close();
  }
});

test('a message of the owner and the reply to it are recorded and posted without reading the task whole', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.b, 'om_1', '排查告警');
    await f.finishTurn(t);
    const read = wholeReads(f.tasks);
    await f.topics.handle(allowed, f.b, {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: f.b.chatId,
      rawContentType: 'text',
      messageId: 'om_2',
      rootId: 'om_1',
      content: '再看看磁盘',
    } as NormalizedMessage);
    await f.settle();
    f.rt.stream(f.ref(t)).emit({ type: 'reply', text: '磁盘正常', phase: 'final' });
    await f.commit();
    await f.tasks.settled();
    assert.deepEqual(read, []);
    const { inputs, outputs, deliveries } = f.store.links.viewFor(t.id, f.tasks)!;
    assert.deepEqual([inputs.length, outputs.length, deliveries.map((d) => d.state)], [2, 1, ['delivered']]);
  } finally {
    f.close();
  }
});
