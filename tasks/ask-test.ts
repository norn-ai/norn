import test from 'node:test';
import { Store } from '../store/core.ts';
import { card } from '../feishu/request-cards.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  askFixture,
  assert,
  bash,
  coded,
  notice,
  replyOf,
  route,
  routeConfig,
  taskView,
} from '../testing/fixtures.ts';
const askedPrompt = (chat: string, title: string, id: string, reply: string) =>
  `[Bridge] 你在「${chat}」问的话题「${title}」（话题 ID ${id}）回复了：\n${reply}`;
const askNotice = (chat: string, title: string) => notice(`已把「${chat}」话题「${title}」的回复交给 Agent`);
test("norn task ask posts 'Agent：<title>' and the request text as the root in the named chat, also in one of another app, and begins a topic there that records the asking topic, whose agent gets the text tagged as from the asking agent, with the binding's own agent configuration", async () => {
  const f = await askFixture();
  try {
    const answer = await f.ask({ text: '  请评审 MR !12\n重点看登录\n' });
    const b = await f.asked();
    assert.deepEqual(answer, { topicId: b.id, chat: '评审群', title: '评审 MR', rootMessageId: 'om_root_1' });
    assert.deepEqual(f.posted, [
      [
        'a',
        'oc_review',
        notice('Agent：评审 MR\n\n请评审 MR !12\n重点看登录', 'Agent：评审 MR 请评审 MR !12 重点看登录').card,
      ],
    ]);
    assert.deepEqual(
      [b.bindingId, b.chatId, b.rootId, b.title, b.agentConfigId, b.askedBy, b.task],
      [
        'review',
        'oc_review',
        'om_root_1',
        '评审 MR',
        'c-review',
        f.t.id,
        { messageId: 'om_root_1', content: '请评审 MR !12\n重点看登录' },
      ],
    );
    assert.equal(b.state, 'ready');
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 请评审 MR !12\n重点看登录']);
    assert.equal(f.t.askedBy, undefined);
    await f.ask({ chat: '外部群', title: '问一下' });
    assert.deepEqual([f.posted[1][0], f.posted[1][1]], ['a2', 'oc_abroad']);
    assert.equal((await f.asked()).askedBy, f.t.id);
  } finally {
    f.close();
  }
});
test('the topic that is asked inherits the opener of the asking topic, so that rules for members keep working, and the tag of the asking agent is fixed text', async () => {
  const f = await askFixture();
  try {
    f.t.opener = { id: 'ou_user', owner: true, name: '赵六' };
    await f.ask();
    const b = await f.asked();
    assert.deepEqual(b.opener, { id: 'ou_user', owner: true, name: '赵六' });
    assert.ok(!f.prompts(b.agent)[0].includes('赵六'));
  } finally {
    f.close();
  }
});
test('a final reply of the asked topic goes to its own thread and is kept for the asking topic, which gets it as one prompt once its agent is free, with a notice in its thread without the reply; the task records it as an input and it is handed over once', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const text = askedPrompt('评审群', '评审 MR', b.id, '结论：不通过\n1. 缺测试');
    f.agent.status = 'working';
    f.rt.calls.length = 0;
    f.replies.length = 0;
    await f.says(b, 1, '结论：不通过\n1. 缺测试');
    assert.deepEqual(
      f.replies.map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', replyOf('结论：不通过\n1. 缺测试', '结论：不通过 1. 缺测试')]],
      'the reply reaches the thread of the asked topic as ever',
    );
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [text],
    );
    assert.deepEqual(f.prompts('a1'), [], 'the asking agent is busy');
    assert.equal(new Store(f.dir).data.topics[0].handbacks!.length, 1, 'kept on disk');
    f.replies.length = 0;
    await f.free();
    assert.deepEqual(f.prompts('a1'), [text]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', askNotice('评审群', '评审 MR')]]);
    assert.deepEqual(f.t.handbacks, []);
    const input = taskView(f).inputs.at(-1)!;
    assert.deepEqual(input.body, { text });
    assert.match(input.ref!, /^asked:/);
    f.rt.calls.length = 0;
    await f.free();
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(f.prompts('a1'), [], 'not handed over twice');
    assert.ok(!JSON.stringify(f.replies).includes('缺测试'), 'the asking thread shows no text of the reply');
  } finally {
    f.close();
  }
});
test('replies of the asked topic reach the asking topic whoever started the turn, and those that came while the agent was busy are handed over together, in order, with one notice', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.agent.status = 'working';
    await f.says(b, 1, '第一条');
    await f.says(b, 2, '第二条');
    f.replies.length = 0;
    await f.free();
    assert.deepEqual(f.prompts('a1'), [
      [askedPrompt('评审群', '评审 MR', b.id, '第一条'), askedPrompt('评审群', '评审 MR', b.id, '第二条')].join('\n\n'),
    ]);
    assert.deepEqual(
      f.replies.map((r) => r[3]),
      [askNotice('评审群', '评审 MR')],
    );
  } finally {
    f.close();
  }
});
test('replies that together would be too long for one prompt are handed over in more than one, the rest after the next turn of the asking agent', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.agent.status = 'working';
    for (const n of [1, 2, 3]) await f.says(b, n, String(n).repeat(8000));
    await f.free();
    assert.equal(f.prompts('a1').length, 1);
    assert.equal(f.t.handbacks!.length, 1);
    await f.free();
    assert.equal(f.prompts('a1').length, 2);
    assert.deepEqual(f.t.handbacks, []);
  } finally {
    f.close();
  }
});
test('a reply over 16000 characters is cut there and ends with the note that the rest is in the thread of the asked topic', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.agent.status = 'working';
    await f.says(b, 1, '长'.repeat(16001));
    assert.equal(
      f.t.handbacks![0].text,
      askedPrompt('评审群', '评审 MR', b.id, '长'.repeat(16000)) + '\n（回复太长，后面的内容在「评审群」的话题里）',
    );
    await f.says(b, 2, '短'.repeat(16000));
    assert.ok(!f.t.handbacks![1].text.includes('回复太长'));
  } finally {
    f.close();
  }
});
test('a start failure of the asked topic is given to the asking topic with the reason that its thread shows, so that it does not wait for a reply that cannot come', async () => {
  const f = await askFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.ask();
    const b = await f.asked();
    assert.equal(b.state, 'failed');
    assert.deepEqual(
      f.replies.map((r) => [r[1], r[3]]),
      [['oc_review', notice('启动失败，请在 Bridge 管理台查看原因')]],
    );
    const text = `[Bridge] 你在「评审群」问的话题「评审 MR」（话题 ID ${b.id}）没能处理你的消息：启动失败，请在 Bridge 管理台查看原因`;
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [text],
    );
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(f.prompts('a1'), [text]);
  } finally {
    f.close();
  }
});
test('a message of the asking agent that could not be delivered because the agent of the asked topic waits for a confirmation is given back with the notice that the thread shows; the same failure after a message of a member is not', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const blocked = () => {
      f.rt.on.prompt = () => {
        throw Object.assign(Error('blocked'), { code: 'agent_blocked' });
      };
    };
    blocked();
    await f.again({ topic: b.id, text: '继续' });
    await f.topics.queue(b, async () => {});
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [
        `[Bridge] 你在「评审群」问的话题「评审 MR」（话题 ID ${b.id}）没能处理你的消息：Agent ${b.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`,
      ],
    );
    f.t.handbacks = [];
    blocked();
    await f.topics.handle(
      allowed,
      f.store.data.bindings.find((x) => x.id === 'review')!,
      {
        senderType: 'user',
        senderId: 'ou_user',
        chatId: 'oc_review',
        rawContentType: 'text',
        messageId: 'om_member',
        rootId: b.rootId,
        content: '第 3 条是误报',
      } as NormalizedMessage,
    );
    await f.topics.queue(b, async () => {});
    assert.deepEqual(f.t.handbacks, []);
  } finally {
    f.close();
  }
});
test('a reply is dropped with a log line when the asking topic is closed or its task has ended, and nothing is restarted for it', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.rt.calls.length = 0;
    f.t.state = 'closed';
    await f.says(b, 1, '结论：通过');
    assert.equal(f.t.handbacks, undefined);
    assert.deepEqual(f.logs(), [
      ['info', `${f.t.agentName}：话题「评审 MR」的回复没有交给它：这个话题已经结束，回复还在「评审群」的话题里`],
    ]);
    f.t.state = 'ready';
    f.tasks.end(f.t.taskId!, 'achieved', '好了');
    await f.says(b, 2, '又一条');
    assert.equal(f.t.handbacks, undefined);
    assert.deepEqual(f.logs()[1], [
      'info',
      `${f.t.agentName}：话题「评审 MR」的回复没有交给它：这个话题的任务已经结束，回复还在「评审群」的话题里`,
    ]);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'start').length, 0);
  } finally {
    f.close();
  }
});
test('the link of the asked topic and the replies waiting for the asking topic survive a restart, and the replies that wait are dropped when the asking topic loses its agent', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.agent.status = 'working';
    await f.says(b, 1, '结论：通过');
    const again = new Store(f.dir);
    assert.equal(again.data.topics.find((t) => t.id === b.id)!.askedBy, f.t.id);
    assert.equal(again.data.topics.find((t) => t.id === f.t.id)!.handbacks!.length, 1);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(f.t.handbacks, []);
  } finally {
    f.close();
  }
});
test('norn task ask refuses, with a reason the agent can act on and nothing left behind, without a topic (and says to bind), from a topic that a member opened, for a chat that matches no binding or several or a disabled one, a bad title or text, and a bot that cannot post', async () => {
  const f = await askFixture();
  try {
    const held = f.store.data.topics.length;
    await assert.rejects(f.ask({ agent: 'w9' }), /还没有飞书话题.*norn task bind/s);
    await assert.rejects(f.ask({ agent: undefined }), /缺少 Agent 的引用/);
    await assert.rejects(f.ask({ chat: '不存在' }), /没有名为「不存在」的聊天.*「评审群」/s);
    await assert.rejects(f.ask({ chat: '同名群' }), /有 2 个聊天叫「同名群」.*不能确定/s);
    await assert.rejects(f.ask({ chat: '停用群' }), /「停用群」已停用，不能提请求/);
    await assert.rejects(f.ask({ chat: 7 }), /需要 chat/);
    for (const request of [{ title: undefined }, { title: ' ' }, { title: 7 }])
      await assert.rejects(f.ask(request), /需要 title/);
    for (const request of [{ text: undefined }, { text: ' \n' }, { text: 7 }])
      await assert.rejects(f.ask(request), /需要 text/);
    await assert.rejects(f.ask({ text: '长'.repeat(3001) }), /text 超过 3000 个字符，缩短后再试/);
    f.post.failing = Error('机器人不在群里');
    await assert.rejects(f.ask(), /机器人未能在这个聊天里发消息：机器人不在群里/);
    f.post.failing = null;
    f.t.opener = { id: 'ou_x', owner: false, name: '同事' };
    await assert.rejects(f.ask(), /群成员开的话题不能向别的聊天提请求/);
    assert.deepEqual(f.posted, []);
    assert.equal(f.store.data.topics.length, held);
    f.t.opener = undefined;
    assert.equal((await f.ask({ text: '长'.repeat(3000), title: '长'.repeat(80) })).title, '长'.repeat(59) + '…');
  } finally {
    f.close();
  }
});
test("norn task ask without a chat opens its topic in the background, on the owner's direct chat of the app of the asking topic, which routes it and which a direct chat of another app does not change: the bot posts no root, nothing goes to Feishu, its agent gets the request tagged as from the asking agent, and the answer names the agent configuration when the request did", async () => {
  const f = await askFixture();
  try {
    f.store.data.bindings.push({
      ...route,
      id: 'dm-other',
      name: '私聊',
      appId: 'a2',
      chatId: 'oc_dm_other',
      chatType: 'p2p',
      defaultProjectId: undefined,
    });
    const answer = await f.ask({ chat: undefined });
    const b = await f.asked();
    assert.deepEqual(answer, { topicId: b.id, title: '评审 MR', background: true });
    assert.deepEqual(
      [b.background, b.bindingId, b.rootId, b.askedBy, b.state, b.task],
      [true, 'dm', '', f.t.id, 'ready', { messageId: '', content: '请评审 MR !12' }],
    );
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 请评审 MR !12']);
    assert.deepEqual(f.feishu(), []);
    assert.ok(f.store.data.logs.some((l) => l.message === '后台：Agent 提了请求，开了话题「评审 MR」'));
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === b.id)!.background, true, 'kept on disk');
    const named = await f.ask({ chat: undefined, agentConfig: '评审用' });
    const c = await f.asked();
    assert.deepEqual(named, { topicId: c.id, title: '评审 MR', background: true, agentConfig: '评审用' });
    assert.deepEqual(f.feishu(), []);
  } finally {
    f.close();
  }
});
test('a topic in the background sends nothing to Feishu while its agent replies, waits on a request or in the terminal, meets a failure, is asked again, and starts again after it exited, resuming its session; what it says and meets still goes to the asking topic, whose thread names it as a topic in the background', async () => {
  const f = await askFixture();
  try {
    // The asking agent is busy, so that what is given back waits for it, and its own thread shows nothing until the end.
    f.agent.status = 'working';
    await f.ask({ chat: undefined, agentConfig: '评审用' });
    const b = await f.asked();
    const heading = `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）`;
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    agentOf().session = 'ses-1';
    await f.says(b, 1, '结论：通过');
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`${heading}回复了：\n结论：通过`],
    );
    assert.deepEqual(
      f.tasks.get(b.taskId!).outputs.map((o) => o.body),
      [{ text: '结论：通过' }],
      'the reply is an output of its task',
    );
    assert.equal(b.session?.id, 'ses-1');
    // A request gets no card, and an agent blocked in the terminal no notice: the log says what the thread would have said.
    agentOf().requestIds = [1];
    f.rt.requests[b.agent] = [bash];
    await f.topics.sync(f.m, f.list());
    Object.assign(agentOf(), { requestIds: [], status: 'blocked', stateSeq: agentOf().stateSeq + 1 });
    f.rt.requests[b.agent] = [];
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    assert.ok(
      f.store.data.logs.some(
        (l) =>
          l.kind === '话题通知' && l.message.endsWith(`Agent ${b.agentName} 正在终端里等待操作，请到终端里打开它处理`),
      ),
    );
    // A message that meets the blocked agent comes back as a failure.
    f.rt.on.prompt = () => {
      throw coded('agent_blocked', 'blocked');
    };
    const continued = await f.again({ topic: b.id, text: '继续' });
    await f.topics.queue(b, async () => {});
    assert.deepEqual(continued, { topicId: b.id, title: '评审 MR', background: true });
    assert.equal(
      f.t.handbacks!.at(-1)!.text,
      `${heading}没能处理你的消息：Agent ${b.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`,
    );
    // Its agent gone, the topic ends quietly; asked again, it starts again and resumes the session it recorded.
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== b.agent);
    await f.topics.sync(f.m, f.list());
    assert.equal(b.state, 'closed');
    f.fake.sessions.push('ses-1');
    await f.again({ topic: b.id, text: '再看一遍测试' });
    await f.topics.queue(b, async () => {});
    assert.equal(b.state, 'ready');
    assert.equal((f.launched.at(-1)![1] as { resume?: string }).resume, 'ses-1');
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 再看一遍测试']);
    await f.says(b, 2, '测试也没问题');
    assert.deepEqual(f.feishu(), []);
    // The asking agent, once free, gets all of it in order, the exit in place of the wait before it, and its own thread says that a topic in
    // the background replied and how it went.
    await f.free();
    assert.deepEqual(f.prompts('a1'), [
      [
        `${heading}回复了：\n结论：通过`,
        `${heading}没能处理你的消息：Agent ${b.agentName} 正在等待确认，请到终端里打开它，处理后重发这条消息`,
        `${heading}：Agent 意外退出了，任务还没有结束。要接着做，用 norn task ask --topic ${b.id} 再问一次，Bridge 会重新启动它并恢复之前的会话。`,
        `${heading}回复了：\n测试也没问题`,
      ].join('\n\n'),
    ]);
    assert.deepEqual(f.replies, [
      [
        'a',
        'oc_1',
        'om_1',
        notice(
          '已把后台话题「评审 MR」的回复交给 Agent\n已把后台话题「评审 MR」的进展交给 Agent',
          '已把后台话题「评审 MR」的回复交给 Agent 已把后台话题「评审 MR」的进展交给 Agent',
        ),
      ],
    ]);
  } finally {
    f.close();
  }
});
test('the agent of a topic in the background that waits mid-turn on a request or in the terminal, or exits or is replaced, tells the asking topic once each, saying where the owner finds it and how to go on, through the way that its replies take; a topic asked in a chat, and the end of the task, tell nothing', async () => {
  const f = await askFixture();
  try {
    f.agent.status = 'working';
    await f.ask({ chat: undefined, agentConfig: '评审用' });
    const b = await f.asked();
    const heading = `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）`;
    const waits =
      `${heading}：Agent 正在终端里等待操作，要所有者到终端里处理。` +
      `用 norn task agents 和 norn task history ${b.id} 查看它的情况，管理台「会话」里也能找到这个话题。`;
    const exited = `${heading}：Agent 意外退出了，任务还没有结束。要接着做，用 norn task ask --topic ${b.id} 再问一次，Bridge 会重新启动它并恢复之前的会话。`;
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    const notices = () => (f.t.handbacks ?? []).map((x) => x.text);
    // In the middle of a turn, a request that no card shows is a wait: told once two lists show it, and once only.
    Object.assign(agentOf(), { status: 'working', requestIds: [1], stateSeq: agentOf().stateSeq + 1 });
    f.rt.requests[b.agent] = [bash];
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(notices(), []);
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(notices(), [waits]);
    // The asking agent gets it like a reply, once, and its thread says that the progress of the topic in the background came.
    await f.free();
    assert.deepEqual(f.prompts('a1'), [waits]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', notice('已把后台话题「评审 MR」的进展交给 Agent')]]);
    await f.free();
    assert.deepEqual(f.prompts('a1'), [waits], 'not told twice');
    // A wait in the terminal after the request was answered there is another one.
    f.agent.status = 'working';
    Object.assign(agentOf(), { status: 'blocked', requestIds: [], stateSeq: agentOf().stateSeq + 1 });
    f.rt.requests[b.agent] = [];
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(notices(), [waits]);
    // Its agent replaced in the pane, the topic ends, and the exit takes the place of the wait that still waits.
    agentOf().claimed = false;
    await f.topics.sync(f.m, f.list());
    assert.equal(b.state, 'closed');
    assert.deepEqual(notices(), [exited]);
    assert.deepEqual(
      new Store(f.dir).data.topics.find((x) => x.id === f.t.id)!.handbacks!.map((x) => x.text),
      [exited],
      'kept on disk',
    );
    // An asking topic that ended hears nothing, as for a reply, and the log says so.
    await f.ask({ chat: undefined, title: '再评审' });
    const d = await f.asked();
    f.t.state = 'closed';
    f.rt.agents.find((x) => x.ref === d.agent)!.claimed = false;
    await f.topics.sync(f.m, f.list());
    assert.equal(d.state, 'closed');
    assert.ok(
      f.store.data.logs.some(
        (l) =>
          l.kind === '话题进展' && l.message === `${f.t.agentName}：话题「再评审」的进展没有交给它：这个话题已经结束`,
      ),
    );
    f.t.state = 'ready';
    f.t.handbacks = [];
    // The end of its task is told to nobody: the asking agent has its replies.
    f.tasks.end(b.taskId!, 'achieved', '评审完了');
    await f.tasks.settled();
    assert.deepEqual(notices(), []);
    // A topic asked in a chat shows its waits and its exit in its thread, and tells the asking topic nothing of them.
    await f.ask();
    const c = await f.asked();
    const agentOfC = f.rt.agents.find((x) => x.ref === c.agent)!;
    Object.assign(agentOfC, { status: 'blocked', stateSeq: agentOfC.stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    agentOfC.claimed = false;
    await f.topics.sync(f.m, f.list());
    assert.equal(c.state, 'closed');
    assert.deepEqual(notices(), []);
    assert.ok(f.replies.some((r) => r[1] === 'oc_review' && JSON.stringify(r[3]).includes('正在终端里等待操作')));
  } finally {
    f.close();
  }
});
test('a topic in the background that cannot start tells the asking topic why, and only the log keeps what its thread would have said', async () => {
  const f = await askFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await f.ask({ chat: undefined });
    const b = await f.asked();
    assert.equal(b.state, 'failed');
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）没能处理你的消息：启动失败，请在 Bridge 管理台查看原因`],
    );
    assert.ok(
      f.store.data.logs.some(
        (l) => l.kind === '话题通知' && l.message === `${b.agentName}（后台）：启动失败，请在 Bridge 管理台查看原因`,
      ),
    );
    assert.deepEqual(f.feishu(), []);
  } finally {
    f.close();
  }
});
test('a turn of a topic in the background that ends without a reply, as when its agent fails on the request at once, hands the asking topic a notice that says so, once, also after a restart', async () => {
  const f = await askFixture();
  try {
    await f.ask({ chat: undefined, agentConfig: '评审用' });
    const b = await f.asked();
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    // The agent of the asked topic ends its turn without writing a reply.
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    // The asking agent gets the notice like a reply, and its thread says that the progress of the topic in the background came. The asking
    // topic is in a group, whose agent may not read the conversations of other agents, so the notice names no command for that.
    const silent = `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）：Agent 结束了一轮，没有回复。`;
    assert.deepEqual(f.prompts('a1'), [silent]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', notice('已把后台话题「评审 MR」的进展交给 Agent')]]);
    // Neither later lists nor a control plane that restarted tell the same turn again.
    await f.free();
    const { topics } = f.restart();
    for (let i = 0; i < 3; i++) await topics.sync(f.m, f.list());
    assert.deepEqual(f.prompts('a1'), [silent]);
  } finally {
    f.close();
  }
});
test('every request of the asking agent gets its own outcome: a turn that ends with a reply hands back the reply and no notice, and the next one, which ends without a reply, hands back the notice', async () => {
  const f = await askFixture();
  try {
    f.agent.status = 'working';
    await f.ask({ chat: undefined });
    const b = await f.asked();
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    const heading = `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）`;
    // The first turn ends with a reply, which comes with the list that shows the agent idle.
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.says(b, 1, '结论：通过');
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    // The asking agent asks again, and that turn ends without a reply.
    await f.again({ topic: b.id, text: '测试也看一下' });
    await f.topics.queue(b, async () => {});
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`${heading}回复了：\n结论：通过`, `${heading}：Agent 结束了一轮，没有回复。`],
    );
  } finally {
    f.close();
  }
});
test('a reply that comes one list after the list that shows the turn ended, as when the runtime sees the agent idle before it learns of the reply, hands back the reply and no notice', async () => {
  const f = await askFixture();
  try {
    f.agent.status = 'working';
    await f.ask({ chat: undefined });
    const b = await f.asked();
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    const heading = `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）`;
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.says(b, 1, '结论：通过');
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    // A later request whose turn ends without a reply is told, so that the first was told nothing because of its reply.
    await f.again({ topic: b.id, text: '测试也看一下' });
    await f.topics.queue(b, async () => {});
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`${heading}回复了：\n结论：通过`, `${heading}：Agent 结束了一轮，没有回复。`],
    );
  } finally {
    f.close();
  }
});
test('a turn of a topic asked in a chat that ends without a reply tells the asking topic too, naming the chat, while the thread of the asked topic gets nothing new', async () => {
  const f = await askFixture();
  try {
    f.agent.status = 'working';
    await f.ask();
    const b = await f.asked();
    const agentOf = () => f.rt.agents.find((x) => x.ref === b.agent)!;
    f.replies.length = 0;
    Object.assign(agentOf(), { status: 'idle', stateSeq: agentOf().stateSeq + 1 });
    await f.topics.sync(f.m, f.list());
    await f.topics.sync(f.m, f.list());
    const silent = `[Bridge] 你在「评审群」问的话题「评审 MR」（话题 ID ${b.id}）：Agent 结束了一轮，没有回复。`;
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [silent],
    );
    assert.deepEqual(f.replies, [], 'nothing new goes to the thread of the asked topic');
    await f.free();
    assert.deepEqual(f.prompts('a1'), [silent]);
    assert.deepEqual(f.replies, [['a', 'oc_1', 'om_1', notice('已把「评审群」话题「评审 MR」的进展交给 Agent')]]);
  } finally {
    f.close();
  }
});
test('a reply of a topic in the background that is too long is cut with a note that says how to get the rest, and one that the asking topic cannot take is only logged', async () => {
  const f = await askFixture();
  try {
    f.agent.status = 'working';
    await f.ask({ chat: undefined });
    const b = await f.asked();
    await f.says(b, 1, '长'.repeat(16001));
    assert.equal(
      f.t.handbacks![0].text,
      `[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）回复了：\n${'长'.repeat(16000)}\n` +
        `（回复太长，后面的内容没有交给你；需要的话用 norn task ask --topic ${b.id} 请它把后面的部分再发一次）`,
    );
    f.t.state = 'closed';
    await f.says(b, 2, '又一条');
    assert.deepEqual(f.logs(), [['info', `${f.t.agentName}：话题「评审 MR」的回复没有交给它：这个话题已经结束`]]);
  } finally {
    f.close();
  }
});
test('norn task ask --project and --agent-config start the asked topic in that project and with that configuration, the model is asked only what is left, and the replies still come back', async () => {
  const f = await askFixture();
  try {
    await f.ask({ chat: undefined, project: 'webapp', agentConfig: '评审用' });
    const b = await f.asked();
    assert.deepEqual(
      [b.bindingId, b.projectId, b.agentConfigId, b.machineId, b.branch, b.askedBy, b.state],
      ['dm', 'g', 'c-review', 'm', 'feat/add-login', f.t.id, 'ready'],
    );
    // Only the branch was left: the model got the prompt that names a branch alone.
    assert.equal(f.naming.length, 1);
    assert.doesNotMatch(f.naming[0].prompt, /PROJECT=|AGENT=/);
    assert.ok(f.store.data.logs.some((l) => l.message.includes('指定了 Agent 配置「评审用」')));
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 请评审 MR !12']);
    await f.says(b, 1, '结论：通过');
    assert.deepEqual(
      f.t.handbacks!.map((x) => x.text),
      [`[Bridge] 你在后台问的话题「评审 MR」（话题 ID ${b.id}）回复了：\n结论：通过`],
    );
    // A configuration alone leaves the project to the model.
    f.naming.length = 0;
    await f.ask({ chat: undefined, agentConfig: 'machine-b · Claude' });
    const alone = await f.asked();
    assert.equal(alone.agentConfigId, 'c');
    assert.match(f.naming[0].prompt, /PROJECT=/);
    assert.doesNotMatch(f.naming[0].prompt, /AGENT=/);
    // A group works in its own project and with its own configuration, which may be named.
    await f.ask({ project: 'work', agentConfig: '评审用' });
    const inGroup = await f.asked();
    assert.deepEqual([inGroup.bindingId, inGroup.projectId, inGroup.agentConfigId], ['review', 'p', 'c-review']);
  } finally {
    f.close();
  }
});
test("norn task ask refuses, before anything is posted and with nothing left behind, a project or an agent configuration that open would refuse: a group's own project or configuration, a configuration whose machine is disabled or whose client is not connected, a name that targets does not list; and no chat when the owner's direct chat is not one", async () => {
  const f = await askFixture();
  try {
    const held = f.store.data.topics.length;
    // A machine that is enabled but whose client is not connected: the disabled machine of the fixture would be refused before its client
    // is looked at, so it alone would not show that ask checks whether the client is online.
    f.store.data.machines.push({ id: 'm5', name: 'machine-e', enabled: true });
    f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-disconnected', name: '断线机器上的', machineId: 'm5' });
    f.rt.hosts.m5 = {
      agents: [],
      replies: {},
      toolCalls: {},
      requests: {},
      down: coded('client_offline', '机器 machine-e 离线：它的 Bridge 客户端没有连上'),
    };
    f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-api', name: '接口用', apiOnly: true });
    const cases: [object, RegExp][] = [
      [{ project: 'webapp' }, /「评审群」的话题都在项目「work」里.*--project/s],
      [{ chat: undefined, agentConfig: '接口用' }, /Agent 配置「接口用」只给接口运行用.*norn task targets/s],
      [{ agentConfig: 'machine-b · Claude' }, /这个群固定用 Agent 配置「评审用」/],
      [
        { chat: undefined, agentConfig: '停用机器上的' },
        /指定的 Agent 配置「停用机器上的」所在的机器不在线.*norn task targets/s,
      ],
      [
        { chat: undefined, agentConfig: '断线机器上的' },
        /指定的 Agent 配置「断线机器上的」所在的机器不在线.*norn task targets/s,
      ],
      [{ chat: undefined, project: '不存在' }, /没有名为「不存在」的项目.*norn task targets/s],
      [{ chat: undefined, agentConfig: '不存在' }, /没有名为「不存在」的 Agent 配置.*norn task targets/s],
      [{ project: 7 }, /需要 project/],
      [{ agentConfig: ' ' }, /需要 agentConfig/],
    ];
    for (const [request, error] of cases) await assert.rejects(f.ask(request), error, JSON.stringify(request));
    f.store.data.bindings.push({ ...route, id: 'dm2', name: '私聊二', chatId: 'oc_dm2', chatType: 'p2p' });
    await assert.rejects(f.ask({ chat: undefined }), /有 2 个单聊.*--chat/s);
    // The app of the asking topic has no direct chat: one of another app is not the owner's direct chat for it.
    f.store.data.bindings = f.store.data.bindings.map((b) => (b.chatType === 'p2p' ? { ...b, appId: 'a2' } : b));
    await assert.rejects(f.ask({ chat: undefined }), /没有可用的单聊.*--chat/s);
    assert.deepEqual(f.posted, []);
    assert.equal(f.store.data.topics.length, held);
  } finally {
    f.close();
  }
});
test('norn task ask --topic posts the message in the thread of the asked topic as the bot, and its agent gets it tagged as from the asking agent; a reply to it reaches the asking topic', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.replies.length = 0;
    const answer = await f.again({ topic: b.id, text: '继续，请再看测试' });
    await f.topics.queue(b, async () => {});
    assert.deepEqual(
      [
        answer.topicId,
        'chat' in answer && answer.chat,
        answer.title,
        'messageId' in answer && answer.messageId.startsWith('om_bot_'),
      ],
      [b.id, '评审群', '评审 MR', true],
    );
    assert.deepEqual(
      f.replies.map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', notice('Agent：继续，请再看测试')]],
    );
    assert.equal(f.prompts(b.agent).at(-1), '[发起话题的 Agent] 继续，请再看测试');
    await f.says(b, 1, '结论：通过');
    assert.equal(f.t.handbacks![0].text, askedPrompt('评审群', '评审 MR', b.id, '结论：通过'));
  } finally {
    f.close();
  }
});
test('norn task ask --topic goes to a busy agent like a message of Feishu, starts an ended topic that Bridge started again, and refuses a topic that cannot take messages', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    f.rt.agents.find((x) => x.ref === b.agent)!.status = 'working';
    await f.again({ topic: b.id, text: '先看这个' });
    await f.topics.queue(b, async () => {});
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 请评审 MR !12', '[发起话题的 Agent] 先看这个']);
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== b.agent);
    await f.topics.sync(f.m, f.list());
    assert.equal(b.state, 'closed');
    f.rt.calls.length = 0;
    await f.again({ topic: b.id, text: '继续' });
    await f.topics.queue(b, async () => {});
    assert.equal(b.state, 'ready');
    assert.deepEqual(f.prompts(b.agent), ['[发起话题的 Agent] 继续']);
    b.adopted = {};
    await assert.rejects(f.again({ topic: b.id }), /接管/);
    delete b.adopted;
    b.state = 'choosing';
    await assert.rejects(f.again({ topic: b.id }), /不能接收消息/);
    b.state = 'closed';
    delete b.routed;
    await assert.rejects(f.again({ topic: b.id }), /不能接收消息/);
  } finally {
    f.close();
  }
});
test('norn task ask --topic refuses a caller in a group topic that did not ask, a topic that does not exist, a caller without a topic, a bad text, a chat that is gone and a bot that cannot post', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    await f.send({ messageId: 'om_2', content: '另一个话题', mentionedBot: true });
    const other = f.store.data.topics.find((t) => t.rootId === 'om_2')!;
    // Neither other nor f.t asked b, and both are group topics, so sending to b is refused like agents and history refuse reading from
    // a group topic, whoever opened it; f.t sending to itself meets the same refusal first.
    await assert.rejects(
      f.again({ agent: other.agent, topic: b.id }),
      /群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
    await assert.rejects(f.again({ topic: f.t.id }), /群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息/);
    await assert.rejects(f.again({ topic: 'nope' }), /没有这个话题/);
    await assert.rejects(f.again({ agent: 'w9', topic: b.id }), /还没有飞书话题.*norn task bind/s);
    await assert.rejects(f.again({ topic: b.id, text: ' ' }), /需要 text/);
    await assert.rejects(f.again({ topic: b.id, text: '长'.repeat(3001) }), /text 超过 3000 个字符/);
    const prompted = f.prompts(b.agent).length;
    f.topics.reply = async () => {
      throw Error('机器人不在群里');
    };
    await assert.rejects(f.again({ topic: b.id }), /机器人未能在这个话题里发消息：机器人不在群里/);
    assert.equal(f.prompts(b.agent).length, prompted);
    f.store.data.bindings = f.store.data.bindings.filter((x) => x.id !== 'review');
    await assert.rejects(f.again({ topic: b.id }), /聊天已经不存在/);
  } finally {
    f.close();
  }
});
test('norn task open stays as it was: its topic records no asker, its agent gets the prompt unsigned and its replies are not given back', async () => {
  const f = await askFixture();
  try {
    await f.api.call(f.m, 'open', { agent: 'a1', chat: '评审群', title: '修登录', prompt: '私下的交接' });
    const b = await f.asked();
    assert.equal(b.askedBy, undefined);
    assert.deepEqual(f.prompts(b.agent), ['私下的交接']);
    await f.says(b, 1, '做完了');
    assert.equal(f.t.handbacks, undefined);
  } finally {
    f.close();
  }
});
