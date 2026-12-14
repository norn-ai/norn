import test from 'node:test';
import path from 'node:path';
import { Waiting } from './waiting.ts';
import { waitingLines } from './waiting-lines.ts';
import { AgentTasks } from './agent-tasks.ts';
import { Messages } from '../messages/messages.ts';
import { Judgments } from '../messages/draft-judgments.ts';
import { Outbox } from '../messages/outbox.ts';
import { ownerLookup } from '../sessions/owners.ts';
import {
  agentFixture,
  agentHistoryOf,
  allowed,
  assert,
  bash,
  list,
  noRuns,
  noSessions,
  noAsks,
  route,
} from '../testing/fixtures.ts';
import type { Call } from '../store/core.ts';
import type { Binding, Topic } from '../store/state.ts';
import type { Thrown } from '../testing/fixtures.ts';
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
  const ownerOf = ownerLookup([
    (machineId, ref) => f.topics.holding(machineId, ref),
    (machineId, ref) => f.schedules.holding(machineId, ref),
    (_machineId, ref) => (ref === 'run-agent' ? { kind: 'schedule-run', scheduleId: 's', run: 1 } : undefined),
    (_machineId, ref) => (ref === 'api-agent' ? { kind: 'api-run', runId: 'r' } : undefined),
    (_machineId, ref) => (ref === 'ask-agent' ? { kind: 'ask', session: 'ask-1' } : undefined),
  ]);
  f.topics.ownerOf = ownerOf;
  const chats: Record<string, object> = {
    'chat-wang': { chatId: 'chat-wang', chatName: '王五', chatType: 'p2p' },
    'chat-team': { chatId: 'chat-team', chatName: 'GEO 小分队', chatType: 'group' },
  };
  const call = (async (_m: unknown, method: string, params: Record<string, string>) => {
    if (method === 'ownerChat') return chats[params.chatId];
    throw Error('the owner channel of this test only reads chats');
  }) as unknown as Call;
  const messages = new Messages(f.store, {
    tasks: f.tasks,
    topics: f.topics,
    handovers: f.topics.handovers,
    ownerOf: (machineId, ref) => f.topics.ownerOf(machineId, ref),
    app: (id) => f.topics.app(id),
    owner: () => f.m,
    channel: () => 'fake-chat',
    call,
    send: (...args) => f.topics.send(...args),
    updateCard: (...args) => f.topics.updateCard(...args),
    judgments: new Judgments(':memory:'),
    ...(judge && { judge: { timeoutMs: 10 * 60000 } }),
    outbox: new Outbox(path.join(f.dir, 'outbox')),
    prefix: true,
    now: () => f.clock.now,
  });
  const waiting = new Waiting(f.store, {
    onOwner: [
      () => f.topics.requestCards.stuckAgents(),
      () => f.topics.requestCards.waitingCards(),
      () => messages.waitingDrafts(),
      () => f.agents.waitingProposals(),
    ],
    ownerOn: [() => f.topics.handovers.openInDirectChats(), () => f.topics.handovers.unansweredAsks()],
    ownerOf,
    readyTopic: (owner) => f.topics.readyTopic(owner),
  });
  const commands = new AgentTasks(f.store, {
    topics: f.topics,
    lifecycle: f.topics.lifecycle,
    adoption: f.topics.adoption,
    handovers: f.topics.handovers,
    tasks: f.tasks,
    history: agentHistoryOf(f),
    runs: noRuns,
    sessions: noSessions,
    asks: noAsks,
    waiting,
    ownerOf,
    app: (id) => f.topics.app(id),
    online: (m) => f.topics.online(m),
    send: async () => 'om_root',
  });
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
    async start(b: Binding, messageId: string, content: string) {
      await say(b, messageId, content);
      return f.store.data.topics.find((t) => t.rootId === messageId)!;
    },
    draft: async (t: Topic, chatId: string, text: string) =>
      ((await messages.call(f.m, 'send', { agent: t.agent, chatId, text })) as { delivery: Delivery }).delivery,
    told: async (agent: string) =>
      waitingLines(await commands.call(f.m, 'waiting', { agent }), f.clock.now).split('\n'),
    // The agents as a list reports them, the agent of topic t changed by fields.
    listWith: (t: Topic, fields: object) => f.rt.agents.map((a) => (a.ref === t.agent ? { ...a, ...fields } : a)),
    refused: async (agent: string) => {
      try {
        await commands.call(f.m, 'waiting', { agent });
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
    assert.deepEqual(await f.told(t.agent), [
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
    assert.deepEqual(await f.told(t.agent), [
      '在等所有者处理的事：',
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发到「GEO 小分队」，「告警已经恢复」，10:20 起草。`,
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:05 起草。`,
      '',
      '所有者在等的事：没有。',
    ]);
    // The owner clicks 发送 and the owner channel fails: the draft still waits for the owner, who can send it again.
    f.fake.fail.ownerSend = Error('所有者通道没有响应');
    await f.tasks.decide(toWang.id, true);
    await f.messages.call(f.m, 'withdraw', { agent: t.agent, draftId: toTeam.id });
    assert.deepEqual(await f.told(t.agent), [
      '在等所有者处理的事：',
      `- 话题「排查告警」${where}起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:05 起草。上次发送失败：所有者通道没有响应。`,
      '',
      '所有者在等的事：没有。',
    ]);
    // The owner clicks 发送 again, as a click on a draft that failed does (see Messages.click), and it goes out.
    delete f.fake.fail.ownerSend;
    await f.tasks.retry(toWang.id);
    await f.tasks.decide(toWang.id, true);
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('a draft that the judgment holds waits on the judge, not yet on the owner: it is listed once its time for the judgment is up', async () => {
  const f = await waitingFixture({ judge: true });
  try {
    const t = await f.start(f.b, 'om_1', '排查告警');
    await f.draft(t, 'chat-wang', '周报今天发');
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
    f.clock.now = at(10, 11);
    assert.deepEqual((await f.told(t.agent)).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「排查告警」（在「个人助手」，话题 ID ${t.id}）起草的消息在等所有者确认：发给王五的私聊，「周报今天发」，10:00 起草。`,
    ]);
  } finally {
    f.close();
  }
});

test('a permission or question card that nobody answered is listed with its title until its request is gone; Bridge records no time for it', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    f.rt.requests[t.agent] = [bash];
    await f.topics.sync(f.m, f.listWith(t, { requestIds: [1], stateSeq: 3 }));
    await f.topics.queue(t, async () => {});
    const where = `（在「私聊」，话题 ID ${t.id}）`;
    assert.deepEqual(await f.told(t.agent), [
      '在等所有者处理的事：',
      `- 话题「修登录」${where}有一张「权限确认 · Bash」卡片在等所有者点。`,
      '',
      '所有者在等的事：',
      `- 话题「修登录」${where}：等待操作，最近活动 10:00。`,
    ]);
    await f.topics.sync(f.m, f.listWith(t, { requestIds: [], stateSeq: 4, status: 'working' }));
    await f.topics.queue(t, async () => {});
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('an agent that waits in its terminal is listed once the notice of that wait was given, and no longer once it goes on; Bridge records no time for it', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.dm, 'om_1', '修登录');
    const blocked = f.listWith(t, { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, blocked);
    // One list may be a flicker: no notice yet, and nothing waits on the owner.
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
    await f.topics.sync(f.m, blocked);
    await f.topics.queue(t, async () => {});
    assert.deepEqual((await f.told(t.agent)).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${t.id}）的 Agent 正在终端里等待操作，要所有者到终端里处理。`,
    ]);
    await f.topics.sync(f.m, f.listWith(t, { status: 'working', stateSeq: 6 }));
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
  } finally {
    f.close();
  }
});

test('a schedule that an agent submitted is listed with when its card went out and when it expires, until it is confirmed or expires', async () => {
  const f = await waitingFixture();
  try {
    const t = await f.start(f.b, 'om_1', '日报');
    await f.call('add', { cron: '30 9 * * 1-5', timeZone: 'Asia/Shanghai', task: '总结昨天的提交', mode: 'run' }, t);
    assert.deepEqual((await f.told(t.agent)).slice(0, 2), [
      '在等所有者处理的事：',
      `- 话题「日报」（在「个人助手」，话题 ID ${t.id}）提交的定时任务在等所有者点确认：新建，每周一至周五 09:30，「总结昨天的提交」，10:00 发出卡片，10:30 过期。`,
    ]);
    f.clock.now = at(10, 30);
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
    f.clock.now = at(10, 31);
    await f.call('add', { cron: '0 9 * * *', timeZone: 'Asia/Shanghai', task: '整理日报', mode: 'run' }, t);
    f.click(t.proposal!.id, 'confirm');
    await f.drawn();
    assert.deepEqual((await f.told(t.agent)).slice(0, 1), ['在等所有者处理的事：没有。']);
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
    f.tasks.end(ended.taskId!, 'achieved', '查完了');
    f.clock.now = at(10, 50);
    const exited = await f.start(f.dm, 'om_5', '查告警');
    f.clock.now = at(11, 0);
    f.rt.agents.find((a) => a.ref === working.agent)!.status = 'working';
    // The agent of one topic exits before its task ended.
    f.rt.agents = f.rt.agents.filter((a) => a.ref !== exited.agent);
    await f.topics.sync(f.m, f.listWith(idle, { status: 'idle', stateSeq: 9 }));
    assert.deepEqual(await f.told(working.agent), [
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

test('the owner waits on a request of norn task ask until the asked agent replies or ends its turn, told who asked whom and when it last got a message; a topic asked in a group is not one of the direct chat', async () => {
  const f = await waitingFixture();
  try {
    const asker = await f.start(f.dm, 'om_1', '修登录');
    await f.topics.sync(f.m, f.listWith(asker, { status: 'idle', stateSeq: 9 }));
    f.clock.now = at(10, 10);
    const { topicId } = await f.commands.call(f.m, 'ask', {
      agent: asker.agent,
      chat: '个人助手',
      title: '评审改动',
      text: '看一下这个改动',
    });
    const asked = f.store.data.topics.find((t) => t.id === topicId)!;
    await f.topics.queue(asked, async () => {});
    assert.deepEqual(await f.told(asker.agent), [
      '在等所有者处理的事：没有。',
      '',
      '所有者在等的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）的 Agent 请话题「评审改动」（在「个人助手」，话题 ID ${asked.id}）做的事还没有回复：运行中，最近一次交给它消息是 10:10。`,
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）：空闲，最近活动 10:00。`,
    ]);
    // The asked agent replies: the poll that takes the reply hands it back before any poll sees the agent idle, and the answer is back.
    f.clock.now = at(10, 20);
    f.rt.replies[asked.agent] = [{ seq: 1, text: '看过了，没有问题' }];
    await f.topics.sync(f.m, f.listWith(asked, { replySeq: 1, stateSeq: 9 }));
    const waitsOnlyOnTheChat = [
      '所有者在等的事：',
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）：空闲，最近活动 10:00。`,
    ];
    assert.deepEqual((await f.told(asker.agent)).slice(2), waitsOnlyOnTheChat);
    // The asking agent says more, and waits for the reply to that.
    f.clock.now = at(10, 30);
    await f.commands.call(f.m, 'continue', { agent: asker.agent, topic: asked.id, text: '再看看边界情况' });
    await f.topics.queue(asked, async () => {});
    assert.deepEqual((await f.told(asker.agent)).slice(3, 4), [
      `- 话题「修登录」（在「私聊」，话题 ID ${asker.id}）的 Agent 请话题「评审改动」（在「个人助手」，话题 ID ${asked.id}）做的事还没有回复：运行中，最近一次交给它消息是 10:30。`,
    ]);
    // Its agent ends the turn without a final reply: nothing more comes back, and nobody waits for it.
    await f.topics.sync(f.m, f.listWith(asked, { replySeq: 1, stateSeq: 10 }));
    const asks = (await f.told(asker.agent)).filter((line) => line.includes('做的事还没有回复'));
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
    const blocked = f.listWith(t, { status: 'blocked', stateSeq: 5 });
    await f.topics.sync(f.m, blocked);
    await f.topics.sync(f.m, blocked);
    await f.topics.queue(t, async () => {});
    assert.deepEqual(await f.told(reader.agent), ['在等所有者处理的事：没有。', '', '所有者在等的事：没有。']);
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
    await f.topics.sync(f.m, f.listWith(direct, { status: 'idle', stateSeq: 9 }));
    assert.equal(
      await f.refused(members.agent),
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
    assert.equal(
      await f.refused('nobody'),
      '这个 Agent 不属于任何进行中的飞书话题：norn task waiting 只能由所有者的单聊里的话题、常驻 Agent 和只有所有者能 @机器人 的群里的话题的 Agent 运行',
    );
    assert.equal((await f.told(direct.agent))[0], '在等所有者处理的事：没有。');
    assert.equal((await f.told(group.agent))[0], '在等所有者处理的事：没有。');
  } finally {
    f.close();
  }
});

// The topic records of the unit test below: one of the group b, for the owners alone.
const record = (id: string): Topic =>
  ({ id, bindingId: 'b', title: '话题 ' + id, state: 'ready', createdAt: 0 }) as Topic;

test('each group lists the newest first, what has no time before the rest, at most 20, and says how many more there are', async () => {
  const f = agentFixture();
  try {
    const drafts: OnOwner[] = Array.from({ length: 22 }, (_, i) => ({
      kind: 'draft',
      topic: record('d' + i),
      draftId: 'draft-' + i,
      to: '王五',
      direct: true,
      text: '第 ' + i + ' 条',
      since: at(9, i),
    }));
    const stuck: OnOwner = { kind: 'blocked', topic: record('s') };
    const topics: OwnerOn[] = [
      { kind: 'topic', topic: record('old'), status: '空闲', activeAt: at(8) },
      { kind: 'topic', topic: record('new'), status: '运行中', activeAt: at(9) },
    ];
    const waiting = new Waiting(f.store, {
      onOwner: [() => drafts, () => [stuck]],
      ownerOn: [() => topics],
      ownerOf: () => undefined,
      readyTopic: () => undefined,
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
