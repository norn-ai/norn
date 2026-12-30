import test from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  askFixture,
  assert,
  bash,
  coded,
  notice,
  agentMessage,
  refOf,
  replyOf,
  route,
  routeConfig,
  wholeReads,
} from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';

type Fixture = Awaited<ReturnType<typeof askFixture>>;

// What an asking agent reads of what the asked topic did (see sessions/handoff.ts): the session is named by the title and by its id,
// which is the id of the topic for its first session.
const fact = (session: string, words: string, title = '评审 MR') =>
  `[Bridge] 会话「${title}」（ID ${session}）${words}`;

// The agent of the asking topic is at work on a turn, which what comes back goes into at once.
async function makeBusy(f: Fixture) {
  const agent = f.agentOf('a1');
  f.rt.stream(agent.ref).terminalTurn();
  await f.commit();
}
// The agent of the asking topic ends its turn, which has no reply of its own. The second commit shows that no reply is still to come, so
// that whatever would still be given to the agent has been given.
async function free(f: Fixture) {
  f.endTurn('a1');
  await f.commit();
  await f.commit();
}
// The agent ref ends its turn, with text as its reply when it is given, and the runtime has listed that.
async function finishTurn(f: Fixture, ref: string, text?: string) {
  f.endTurn(ref, text);
  await f.commit();
  if (text === undefined) await f.commit();
}
// What the agent of the asking topic got from other sessions, one text each: what is handed over together is one prompt, one text to a
// paragraph.
const handedOver = (f: Fixture) => f.prompts('a1').flatMap((prompt) => prompt.split('\n\n'));
// The id of the session that a hand-off names.
const sessionIn = (text: string) => /（ID ([^）]+)）/.exec(text)![1];
// The threads of the asked chat and of the asking chat: what the bot said into each.
const inReviewChat = (f: Fixture) => f.replies.filter((r) => r[1] === 'oc_review');
const inAskingChat = (f: Fixture) => f.replies.filter((r) => r[1] === 'oc_1');
// A message of a member of the asked chat in the thread of topic b, as the topics read it from Feishu.
const memberSays = (f: Fixture, rootId: string, messageId: string, content: string) =>
  f.topics.handle(
    allowed,
    f.store.data.bindings.find((x) => x.id === 'review')!,
    {
      senderType: 'user',
      senderId: 'ou_user',
      chatId: 'oc_review',
      rawContentType: 'text',
      messageId,
      rootId,
      content,
    } as NormalizedMessage,
  );

test("norn task ask posts a card with the title and the request text as the root in the named chat, also in one of another app, and begins a topic there whose replies the asking topic gets, whose agent gets the text tagged as from the asking agent, with the binding's own agent configuration", async () => {
  const f = await askFixture();
  try {
    const answer = await f.ask({ text: '  请评审 MR !12\n重点看登录\n' });
    const b = await f.asked();
    assert.deepEqual(answer, { topicId: b.id, chat: '评审群', title: '评审 MR', rootMessageId: 'om_root_1' });
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], readScheduleCard(p[2])]),
      [
        [
          'a',
          'oc_review',
          {
            title: 'Agent 的请求',
            subtitle: undefined,
            template: 'wathet',
            summary: 'Agent 的请求：评审 MR',
            body: [{ fields: { 名称: '评审 MR' } }, { panel: '请求', task: '请评审 MR !12\n重点看登录', open: true }],
          },
        ],
      ],
    );
    assert.deepEqual(
      [b.bindingId, b.chatId, b.rootId, b.title, b.agentConfigId, b.task],
      [
        'review',
        'oc_review',
        'om_root_1',
        '评审 MR',
        'c-review',
        { messageId: 'om_root_1', content: '请评审 MR !12\n重点看登录' },
      ],
    );
    assert.equal(b.state, 'open');
    assert.deepEqual(f.prompts(refOf(f, b)), ['[发起话题的 Agent] 请评审 MR !12\n重点看登录']);
    // The asking topic gets the replies of the asked topic; the asked topic gets nothing of what the asking one says.
    await finishTurn(f, refOf(f, b), '收到');
    assert.deepEqual(f.prompts('a1'), [fact(b.id, '最终回复：\n收到')]);
    await finishTurn(f, 'a1', '好的');
    assert.deepEqual(f.prompts(refOf(f, b)), ['[发起话题的 Agent] 请评审 MR !12\n重点看登录']);
    await f.ask({ chat: '外部群', title: '问一下' });
    assert.deepEqual([f.posted[1][0], f.posted[1][1]], ['a2', 'oc_abroad']);
    const abroad = await f.asked();
    await finishTurn(f, refOf(f, abroad), '外面的回复');
    assert.deepEqual(f.prompts('a1').at(-1), fact(abroad.id, '最终回复：\n外面的回复', '问一下'));
  } finally {
    f.close();
  }
});
test('a long request stands whole in the root card, folded, and names nobody', async () => {
  const f = await askFixture();
  try {
    const text = '请看 <at id=all></at> **这里**。\n' + '细节'.repeat(1400);
    await f.ask({ text });
    assert.deepEqual(readScheduleCard(f.posted[0][2]).body, [
      { fields: { 名称: '评审 MR' } },
      { panel: '请求', task: text, open: false },
    ]);
  } finally {
    f.close();
  }
});
test('the root card of a topic that a background ask opens names that ask as where it comes from', async () => {
  const f = await askFixture();
  try {
    await f.ask({ chat: undefined, title: '查日志' });
    await f.settle();
    await f.api.run(f.m, 'open', { agent: 'a2', chat: '私聊', title: '修登录', prompt: '把登录修好' });
    assert.deepEqual(readScheduleCard(f.posted.at(-1)![2]).body[0], { fields: { 名称: '修登录', 来自: '查日志' } });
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
    assert.ok(!f.prompts(refOf(f, b))[0].includes('赵六'));
  } finally {
    f.close();
  }
});
test('a final reply of the asked topic goes to its own thread and to the asking topic, whose agent gets it at once, also while it works on a turn, without a word in its thread; it is handed over once', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    const text = fact(b.id, '最终回复：\n结论：不通过\n1. 缺测试');
    f.replies.length = 0;
    await finishTurn(f, ref, '结论：不通过\n1. 缺测试');
    assert.deepEqual(
      inReviewChat(f).map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', replyOf('结论：不通过\n1. 缺测试', '结论：不通过 1. 缺测试')]],
      'the reply reaches the thread of the asked topic as ever',
    );
    assert.deepEqual(f.prompts('a1'), [text], 'at once, while the asking agent is busy');
    assert.deepEqual(inAskingChat(f), [], 'the hand-over tells the owner nothing to do');
    await f.commit();
    await free(f);
    assert.deepEqual(f.prompts('a1'), [text], 'not handed over twice');
    assert.ok(!JSON.stringify(inAskingChat(f)).includes('缺测试'), 'the asking thread shows no text of the reply');
  } finally {
    f.close();
  }
});
test('the final replies of the asked topic reach the asking topic whoever started the turn, and those that come while the agent works go to it at once, each by itself and in order, without a word in the asking thread', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    const replies = [fact(b.id, '最终回复：\n第一条'), fact(b.id, '最终回复：\n第二条')];
    f.replies.length = 0;
    await finishTurn(f, ref, '第一条');
    await memberSays(f, b.rootId, 'om_member', '第 3 条是误报');
    await f.settle();
    await finishTurn(f, ref, '第二条');
    assert.deepEqual(f.prompts('a1'), replies);
    await free(f);
    assert.deepEqual(f.prompts('a1'), replies, 'not handed over again');
    assert.deepEqual(inAskingChat(f), []);
  } finally {
    f.close();
  }
});
test('final replies that waited while the asking agent waited on a request, and together would be too long for one prompt, are handed over in more than one, in order', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    const asker = f.agentOf('a1').ref;
    f.rt.requests.a1 = [bash];
    f.rt.stream(asker).open(bash.id);
    await f.commit();
    for (const n of [1, 2, 3]) {
      if (n > 1) await memberSays(f, b.rootId, 'om_member_' + n, '再看看');
      await f.settle();
      await finishTurn(f, ref, String(n).repeat(8000));
    }
    assert.deepEqual(f.prompts('a1'), [], 'nothing is typed into an agent that waits on a request');
    f.rt.requests.a1 = [];
    f.rt.stream(asker).withdraw(bash.id);
    await f.commit();
    assert.equal(f.prompts('a1').length, 2);
    await free(f);
    assert.equal(f.prompts('a1').length, 2);
    assert.deepEqual(
      handedOver(f).map((text) => text.at(-1)),
      ['1', '2', '3'],
      'every reply was handed over once, in order',
    );
  } finally {
    f.close();
  }
});
test('a reply over 16000 characters is cut there and ends with the note that the rest was not handed over, while one of exactly 16000 is given whole', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await finishTurn(f, ref, '长'.repeat(16001));
    await memberSays(f, b.rootId, 'om_member', '再看看');
    await f.settle();
    await finishTurn(f, ref, '短'.repeat(16000));
    await free(f);
    assert.deepEqual(handedOver(f), [
      fact(b.id, `最终回复：\n${'长'.repeat(16000)}\n（回复超过 16000 个字，后面的部分没有交给你）`),
      fact(b.id, `最终回复：\n${'短'.repeat(16000)}`),
    ]);
  } finally {
    f.close();
  }
});
test('a start failure of the asked topic is given to the asking topic with the reason that its thread shows, so that it does not wait for a reply that cannot come', async () => {
  const f = await askFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    assert.equal(b.state, 'failed');
    assert.deepEqual(
      inReviewChat(f).map((r) => [r[1], r[3]]),
      [['oc_review', notice('启动失败，请在 Bridge 管理台查看原因')]],
    );
    await free(f);
    assert.deepEqual(f.prompts('a1'), [
      fact(b.id, '没能处理交给它的输入：Agent 没能启动（启动失败，请在 Bridge 管理台查看原因）。'),
    ]);
  } finally {
    f.close();
  }
});
test('an agent of the asked topic that waits for a confirmation in its terminal after a message of the asking agent tells the asking agent, and the thread of the asked topic; the same wait after a message of a member tells the thread only', async () => {
  const waitingAfter = async (message: (f: Fixture, b: Awaited<ReturnType<Fixture['asked']>>) => Promise<unknown>) => {
    const f = await askFixture();
    try {
      await makeBusy(f);
      await f.ask();
      const b = await f.asked();
      const ref = refOf(f, b);
      await finishTurn(f, ref);
      await message(f, b);
      await f.settle();
      const agent = f.agentOf(ref);
      f.rt.stream(agent.ref).emit({ type: 'stuck' });
      await f.commit();
      await f.commit();
      await free(f);
      const waiting = fact(b.id, '停在终端里的确认上，在等人到终端里处理。');
      return {
        told: handedOver(f).filter((text) => text === waiting).length,
        thread: inReviewChat(f).filter((r) => JSON.stringify(r[3]).includes('正在终端里等待操作')).length,
      };
    } finally {
      f.close();
    }
  };
  assert.deepEqual(await waitingAfter((f, b) => f.again({ topic: b.id, text: '继续' })), { told: 1, thread: 1 });
  assert.deepEqual(await waitingAfter((f, b) => memberSays(f, b.rootId, 'om_member', '第 3 条是误报')), {
    told: 0,
    thread: 1,
  });
});
test('what comes back to an asking topic whose session closed opens the topic again, and its new agent gets it, without a word in its thread', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    await f.sessions.close(f.t.session!);
    await f.settle();
    assert.equal(f.t.state, 'closed');
    f.replies.length = 0;
    await finishTurn(f, refOf(f, b), '结论：通过');
    assert.equal(f.t.state, 'open');
    assert.notEqual(f.t.session, f.t.id, 'the topic opened a new session');
    assert.deepEqual(f.prompts(refOf(f, f.t)), [fact(b.id, '最终回复：\n结论：通过')]);
    assert.deepEqual(inAskingChat(f), []);
  } finally {
    f.close();
  }
});
test('an asking topic that was opened again on a new session gets the replies of the topic it asked before, and what it asks again', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    await finishTurn(f, refOf(f, b), '第一条回复');
    await f.sessions.close(f.t.session!);
    await f.settle();
    // The owner writes in the asking topic, which opens a new session on its conversation.
    await f.send({ messageId: 'om_again', rootId: 'om_1', content: '接着来' });
    await f.settle();
    const asking = refOf(f, f.t);
    f.endTurn(asking);
    await f.commit();
    await f.commit();
    // A member answers in the thread of the asked topic, whose reply the asker follows.
    await memberSays(f, b.rootId, 'om_member', '第 3 条是误报');
    await f.settle();
    await finishTurn(f, refOf(f, b), '回复成员');
    assert.deepEqual(f.prompts(asking).at(-1), fact(b.id, '最终回复：\n回复成员'));
    await f.api.run(f.m, 'continue', { agent: asking, topic: b.id, text: '再看看测试' });
    await f.settle();
    await finishTurn(f, refOf(f, b), '测试也看了');
    f.endTurn(asking);
    await f.commit();
    await f.commit();
    assert.deepEqual(f.prompts(asking).at(-1), fact(b.id, '最终回复：\n测试也看了'));
  } finally {
    f.close();
  }
});
// What ask --topic sends is a one-off wait: its asker gets what settled that message, the turn that the agent answered it in, and does not
// follow the asked topic. So what the agent writes once the help that it asked for in the background came back stays with that topic.
test('a topic that another asked with ask --topic and whose agent asks in the background gets the answer of the background ask, and the topic that asked gets the turn that settled its message only', async () => {
  const f = await askFixture();
  try {
    // An agent in the owner's direct chat may send to a topic that it did not ask, which it opened in another chat.
    f.b.chatType = 'p2p';
    await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: '修登录', prompt: '把登录修好' });
    const c = await f.asked();
    const ref = refOf(f, c);
    await finishTurn(f, ref, '开好了');
    await f.again({ topic: c.id, text: '补充一下' });
    await f.settle();
    // The asking topic is a group's again, so that the owner's direct chat of the app is the one that a background ask routes on.
    f.b.chatType = 'group';
    // The agent of the asked topic, at work on the message, asks another agent in the background.
    const { topicId: inner } = await f.api.run(f.m, 'ask', { agent: ref, title: '二审', text: '帮我再看一遍' });
    await f.settle();
    const innerRef = f.rt.agents.at(-1)!.ref;
    assert.deepEqual(f.prompts(innerRef), ['[发起话题的 Agent] 帮我再看一遍']);
    await finishTurn(f, ref, '已请人二审');
    await finishTurn(f, innerRef, '二审通过');
    assert.equal(f.prompts(ref).at(-1), fact(inner, '最终回复：\n二审通过', '二审'));
    await finishTurn(f, ref, '结论：通过');
    await free(f);
    assert.deepEqual(handedOver(f), [fact(c.id, '最终回复：\n已请人二审', '修登录')]);
  } finally {
    f.close();
  }
});
test('the link of the asked topic to its asking topic survives a restart of the control plane: a reply of a later turn, which a member started, still reaches the asking topic', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    await finishTurn(f, refOf(f, b), '先回一句');
    await free(f);
    await f.restartAsks();
    await memberSays(f, b.rootId, 'om_member', '第 3 条是误报');
    await f.settle();
    await finishTurn(f, refOf(f, b), '回复成员');
    await free(f);
    assert.deepEqual(handedOver(f), [fact(b.id, '最终回复：\n先回一句'), fact(b.id, '最终回复：\n回复成员')]);
  } finally {
    f.close();
  }
});
test('norn task ask refuses, with a reason the agent can act on and nothing left behind, without a session, from a topic that a member opened, for a chat that matches no binding or several or a disabled one, a bad title or text, and a bot that cannot post', async () => {
  const f = await askFixture();
  try {
    const held = f.store.data.topics.length;
    f.rt.unowned.add('w9');
    await assert.rejects(f.ask({ agent: 'w9' }), {
      message: '这个 Agent 不属于 Bridge 的任何会话：norn task 要由会话里的 Agent 运行',
    });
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
    await assert.rejects(f.ask(), /群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求/);
    assert.deepEqual(f.posted, []);
    assert.equal(f.store.data.topics.length, held);
    f.t.opener = undefined;
    assert.equal((await f.ask({ text: '长'.repeat(3000), title: '长'.repeat(80) })).title, '长'.repeat(59) + '…');
  } finally {
    f.close();
  }
});
test('every request of the asking agent gets its own outcome: a turn that ends with a reply hands back the reply and no notice, and the next one, which ends without a reply, hands back the notice', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await finishTurn(f, ref, '结论：通过');
    // The asking agent asks again, and that turn ends without a reply.
    await f.again({ topic: b.id, text: '测试也看一下' });
    await f.settle();
    await finishTurn(f, ref);
    await free(f);
    assert.deepEqual(handedOver(f), [fact(b.id, '最终回复：\n结论：通过'), fact(b.id, '这一轮没有最终回复。')]);
  } finally {
    f.close();
  }
});
test('a turn of a topic asked in a chat that ends without a reply tells the asking topic too, while the thread of the asked topic gets nothing new', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    f.replies.length = 0;
    await finishTurn(f, refOf(f, b));
    assert.deepEqual(inReviewChat(f), [], 'nothing new goes to the thread of the asked topic');
    await free(f);
    assert.deepEqual(f.prompts('a1'), [fact(b.id, '这一轮没有最终回复。')]);
  } finally {
    f.close();
  }
});
test('a turn of the asked topic that ended without a reply reaches the asking agent as such, and the thread of the asking topic says nothing of the hand-over', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    await finishTurn(f, refOf(f, b));
    await free(f);
    assert.deepEqual(f.prompts('a1'), [fact(b.id, '这一轮没有最终回复。')]);
    assert.deepEqual(inAskingChat(f), []);
  } finally {
    f.close();
  }
});
test('norn task ask --project and --agent-config start the asked work in that project and with that configuration, and the model is asked only what is left', async () => {
  const f = await askFixture();
  try {
    const { topicId } = await f.ask({ chat: undefined, project: 'webapp', agentConfig: '评审用' });
    await f.settle();
    const ask = f.store.data.asks.find((a) => a.id === topicId)!;
    assert.deepEqual(
      [ask.bindingId, ask.projectId, ask.agentConfigId, ask.machineId, ask.branch],
      ['dm', 'g', 'c-review', 'm', 'feat/add-login'],
    );
    // Only the branch was left: the model got the prompt that names a branch alone.
    assert.equal(f.naming.length, 1);
    assert.doesNotMatch(f.naming[0].prompt, /PROJECT=|AGENT=/);
    assert.ok(f.store.data.logs.some((l) => l.message.includes('指定了 Agent 配置「评审用」')));
    // A configuration alone leaves the project to the model.
    f.naming.length = 0;
    const alone = await f.ask({ chat: undefined, agentConfig: 'machine-b · Claude' });
    await f.settle();
    assert.equal(f.store.data.asks.find((a) => a.id === alone.topicId)!.agentConfigId, 'c');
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
        /指定的 Agent 配置「停用机器上的」所在的机器已停用.*norn task targets/s,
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
    assert.deepEqual(f.store.data.asks, []);
  } finally {
    f.close();
  }
});
test('norn task ask --topic posts the message in the thread of the asked topic as the bot, and its agent gets it tagged as from the asking agent; a reply to it reaches the asking topic', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await finishTurn(f, ref);
    f.replies.length = 0;
    const answer = await f.again({ topic: b.id, text: '继续，请再看测试' });
    await f.settle();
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
      inReviewChat(f).map((r) => [r[1], r[2], r[3]]),
      [['oc_review', 'om_root_1', agentMessage('继续，请再看测试')]],
    );
    assert.equal(f.prompts(ref).at(-1), '[发起话题的 Agent] 继续，请再看测试');
    await finishTurn(f, ref, '结论：通过');
    await free(f);
    assert.equal(handedOver(f).at(-1), fact(b.id, '最终回复：\n结论：通过'));
  } finally {
    f.close();
  }
});
test('norn task ask --topic reaches a busy agent at once, in its running turn, whose final reply the asker gets once; it starts an ended topic that Bridge started again, and refuses a topic that cannot take messages', async () => {
  const f = await askFixture();
  try {
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    // The agent of the asked topic is at work on the request: a message of another agent goes into that turn, which answers both.
    await f.again({ topic: b.id, text: '先看这个' });
    await f.settle();
    assert.deepEqual(f.prompts(ref), ['[发起话题的 Agent] 请评审 MR !12', '[发起话题的 Agent] 先看这个']);
    await finishTurn(f, ref, '看完了');
    assert.deepEqual(f.prompts('a1'), [fact(b.id, '最终回复：\n看完了')]);
    await f.sessions.close(b.session!);
    await f.settle();
    assert.equal(b.state, 'closed');
    f.rt.calls.length = 0;
    await f.again({ topic: b.id, text: '继续' });
    await f.settle();
    assert.equal(b.state, 'open');
    assert.deepEqual(f.prompts(refOf(f, b)), ['[发起话题的 Agent] 继续']);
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
    await f.settle();
    const other = f.store.data.topics.find((t) => t.rootId === 'om_2')!;
    // Neither other nor f.t asked b, and both are group topics, so sending to b is refused like agents and history refuse reading from
    // a group topic, whoever opened it; f.t sending to itself meets the same refusal first.
    await assert.rejects(
      f.again({ agent: refOf(f, other), topic: b.id }),
      /群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息/,
    );
    await assert.rejects(f.again({ topic: f.t.id }), /群聊的话题里的 Agent 不能用 ask --topic 向没问过的话题发消息/);
    await assert.rejects(f.again({ topic: 'nope' }), /没有这个话题/);
    f.rt.unowned.add('w9');
    await assert.rejects(f.again({ agent: 'w9', topic: b.id }), {
      message: '这个 Agent 不属于 Bridge 的任何会话：norn task 要由会话里的 Agent 运行',
    });
    await assert.rejects(f.again({ topic: b.id, text: ' ' }), /需要 text/);
    await assert.rejects(f.again({ topic: b.id, text: '长'.repeat(3001) }), /text 超过 3000 个字符/);
    const prompted = f.prompts(refOf(f, b)).length;
    f.topics.post = async () => {
      throw Error('机器人不在群里');
    };
    await assert.rejects(f.again({ topic: b.id }), /机器人未能在这个话题里发消息：机器人不在群里/);
    assert.equal(f.prompts(refOf(f, b)).length, prompted);
    f.store.data.bindings = f.store.data.bindings.filter((x) => x.id !== 'review');
    await assert.rejects(f.again({ topic: b.id }), /聊天已经不存在/);
  } finally {
    f.close();
  }
});
test('norn task open stays as it was: its agent gets the prompt unsigned and its replies are not given back', async () => {
  const f = await askFixture();
  try {
    await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: '修登录', prompt: '私下的交接' });
    const b = await f.asked();
    const ref = refOf(f, b);
    assert.deepEqual(f.prompts(ref), ['私下的交接']);
    await finishTurn(f, ref, '做完了');
    assert.deepEqual(f.prompts('a1'), []);
  } finally {
    f.close();
  }
});
test('the asker of ask --chat gets every reply of the asked topic once, as a hand-off: the replies of later turns, a reply to a follow-up of someone else in the chat, and across a restart of the control plane', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await finishTurn(f, ref, '第一条回复');
    // A restart of the control plane between the replies must not lose the asker, nor hand a reply over twice.
    await f.restartAsks();
    // A member of the asked chat answers the asked agent in the thread: its reply follows their message, not a message of the asker.
    await memberSays(f, b.rootId, 'om_member', '第 3 条是误报');
    await f.settle();
    await finishTurn(f, ref, '回复成员');
    // The asker asks again, and the turn that handles it replies once, though the asker is both its consumer and a subscriber.
    await f.again({ topic: b.id, text: '再看看测试' });
    await f.settle();
    await finishTurn(f, ref, '测试也看了');
    await free(f);
    assert.deepEqual(handedOver(f), [
      fact(b.id, '最终回复：\n第一条回复'),
      fact(b.id, '最终回复：\n回复成员'),
      fact(b.id, '最终回复：\n测试也看了'),
    ]);
  } finally {
    f.close();
  }
});
test('the asker of ask --chat gets the final reply of each turn of the asked topic once, nothing of what its agent said on the way, and nothing of a turn without a final reply', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    f.rt.stream(ref).emit({ type: 'reply', text: '先看一下改动', phase: 'progress' });
    f.says(ref, '初步看没问题');
    await finishTurn(f, ref, '结论：通过');
    // A member asks in the thread of the asked topic, and its agent ends that turn without a final reply.
    await memberSays(f, b.rootId, 'om_member', '第 3 条是误报');
    await f.settle();
    await finishTurn(f, ref);
    await free(f);
    assert.deepEqual(handedOver(f), [fact(b.id, '最终回复：\n结论：通过')]);
  } finally {
    f.close();
  }
});
test('norn task ask --topic to a topic that the caller did not ask gets back what came of that input only, its reply once, and not the later replies of the topic', async () => {
  const f = await askFixture();
  try {
    // An agent in the owner's direct chat may send to a topic that it did not ask.
    f.b.chatType = 'p2p';
    await makeBusy(f);
    await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: '修登录', prompt: '把登录修好' });
    const c = await f.asked();
    const ref = refOf(f, c);
    await finishTurn(f, ref, '开好了');
    await f.again({ topic: c.id, text: '补充一下' });
    await f.settle();
    assert.equal(f.prompts(ref).at(-1), `[来自话题「${f.t.title}」的 Agent] 补充一下`);
    await finishTurn(f, ref, '补充已处理');
    // A later turn of the topic, started by a member of its chat, is no business of the caller.
    await memberSays(f, c.rootId, 'om_member', '再改一处');
    await f.settle();
    await finishTurn(f, ref, '改好了');
    await free(f);
    assert.deepEqual(handedOver(f), [fact(c.id, '最终回复：\n补充已处理', '修登录')]);
  } finally {
    f.close();
  }
});
test('norn task ask --topic with the id that a hand-off names reaches the asked topic, for the first session of the topic and for a session that opened after the topic reopened', async () => {
  const f = await askFixture();
  try {
    await makeBusy(f);
    await f.ask();
    const b = await f.asked();
    const ref = refOf(f, b);
    await finishTurn(f, ref, '第一轮');
    await free(f);
    const first = sessionIn(handedOver(f)[0]);
    assert.equal(first, b.id, 'the first session of a topic is named by the id of the topic');
    const answer = await f.again({ topic: first, text: '接着看' });
    await f.settle();
    assert.equal(answer.topicId, b.id);
    assert.equal(f.prompts(ref).at(-1), '[发起话题的 Agent] 接着看');

    // The agent of the topic exited and the topic reopened: the session that its replies come from now has another id.
    await finishTurn(f, ref, '接着看完了');
    await f.sessions.close(b.session!);
    await f.settle();
    await f.again({ topic: b.id, text: '重新打开' });
    await f.settle();
    const reopenedRef = refOf(f, b);
    assert.notEqual(b.session, b.id);
    await finishTurn(f, reopenedRef, '重开后的回复');
    await free(f);
    const reopened = sessionIn(handedOver(f).at(-1)!);
    assert.equal(reopened, b.session);
    assert.notEqual(reopened, b.id);
    const again = await f.again({ topic: reopened, text: '再接着看' });
    await f.settle();
    assert.equal(again.topicId, b.id);
    assert.equal(f.prompts(reopenedRef).at(-1), '[发起话题的 Agent] 再接着看');
  } finally {
    f.close();
  }
});

// The asker follows every turn of the asked topic that has a final reply, also one that somebody typed into its terminal.
test('a chat asker gets the final reply of each turn of the asked topic once, also of a turn typed into its terminal', async (t) => {
  const f = await askFixture();
  t.after(f.close);
  await makeBusy(f);
  await f.ask();
  const b = await f.asked();
  const ref = refOf(f, b);
  await finishTurn(f, ref, 'managed');
  f.rt.stream(ref).emit({ type: 'turn.started' });
  await finishTurn(f, ref, 'terminal');
  await free(f);
  assert.deepEqual(handedOver(f), [fact(b.id, '最终回复：\nmanaged'), fact(b.id, '最终回复：\nterminal')]);
});
for (const state of ['open', 'closed', 'achieved', 'dropped'] as const)
  test('continuation respects the asking task state ' + state, async (t) => {
    const f = await askFixture();
    t.after(f.close);
    await f.ask();
    const b = await f.asked(),
      ref = refOf(f, b);
    const log = f.rt.log(f.m.id);
    const parent = log.log.find((e) => e.process === ref && e.type === 'turn.started')!.turnId!;
    await finishTurn(f, ref, 'first');
    await free(f);
    if (state === 'closed') await f.sessions.close(f.t.session!);
    if (state === 'achieved' || state === 'dropped') f.tasks.end(f.topics.task(f.t), state, 'done');
    await f.settle();
    f.replies.length = 0;
    const read = wholeReads(f.tasks);
    const stream = f.rt.stream(ref);
    stream.emit({ type: 'turn.started', continuesTurnId: parent, deliveries: [] });
    stream.finish('afterwards');
    await f.commit();
    assert.deepEqual(read, []);
    assert.equal(inReviewChat(f).length, 1);
    assert.deepEqual(inAskingChat(f), [], 'the hand-over tells the owner nothing to do');
    assert.equal(f.t.state, state === 'closed' ? 'closed' : 'open');
    if (state === 'open')
      assert.equal(handedOver(f).at(-1), fact(b.id, '后台工作完成后的汇报 · 最终回复：\nafterwards'));
  });

// A topic that asked another in a chat before this release followed its replies and also the confirmations that a progress segment was
// the final reply; the store of the session layer has it follow the ends of the turns as well. Its agent gets the final reply once, with
// the end of the turn, and nothing for the reply or the confirmation; the asked topic's own thread shows the reply once, as its text.
test('an asking topic that followed the replies and the confirmations of the asked topic before this release hands its agent the final reply once, and nothing for the reply or the confirmation', async (t) => {
  const f = await askFixture();
  t.after(f.close);
  await f.ask();
  const b = await f.asked();
  const ref = refOf(f, b);
  const follower = b.subscribers![0].consumer;
  await f.sessions.unsubscribe(b.session!, follower);
  await f.sessions.subscribe(b.session!, follower, ['reply', 'reply.confirmed', 'turn.ended']);
  f.replies.length = 0;
  const log = f.rt.log(f.m.id);
  const stream = f.rt.stream(ref);
  stream.emit({ type: 'reply', text: '结论：通过', phase: 'progress' });
  await f.commit();
  const reply = log.log.findLast((e) => e.type === 'reply');
  if (reply?.type !== 'reply') throw Error('missing reply');
  stream.emit({ type: 'turn.ended', input: log.turnInput(ref), final: reply.sourceId });
  await f.commit();
  await f.commit();
  assert.deepEqual(
    handedOver(f).filter((p) => p.includes(b.id)),
    [fact(b.id, '最终回复：\n结论：通过')],
  );
  assert.deepEqual(inAskingChat(f), []);
  assert.deepEqual(
    inReviewChat(f).map((r) => r[3]),
    [replyOf('结论：通过')],
  );
});
// A turn that took a message of a member of a group open to members is on that member's behalf, as a topic that a member opened is: its
// agent may neither ask nor delegate; a turn of the owner in the same topic may.
test("the agent of the owner's topic in a group open to members may not ask or delegate in a turn that took a member's message, and may in the owner's own turn", async () => {
  const f = await askFixture();
  try {
    const b = f.store.data.bindings.find((x) => x.id === f.t.bindingId)!;
    b.access = 'replies';
    for (const c of f.store.data.agentConfigs) c.openToMembers = true;
    const delegate = () => f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录页修好' });
    await f.send({
      senderId: 'ou_member',
      senderName: '赵六',
      messageId: 'om_m1',
      rootId: f.t.rootId,
      content: '请评审组看看',
    });
    await f.settle();
    await assert.rejects(f.ask(), /^Error: 群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求$/);
    await assert.rejects(delegate(), /^Error: 群成员开的话题、或者这一轮里有群成员的消息时，不能交办$/);
    assert.deepEqual(f.posted, []);
    f.endTurn('a1');
    await f.commit();
    await f.send({ messageId: 'om_o1', rootId: f.t.rootId, content: '请评审组看看' });
    await f.settle();
    assert.ok((await f.ask()).topicId);
    assert.ok(((await delegate()) as { topicId: string }).topicId);
  } finally {
    f.close();
  }
});

// The topic knows the messages of members that came last at once, and only so many of them. One that waited behind more than that, as while
// the thread was busy or a machine was away, is a member's all the same when the agent gets it.
test("a turn that took a member's message is that member's also when more messages of members came since than the topic remembers, and so is the turn that goes on with it", async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  f.store.data.bindings.find((x) => x.id === f.t.bindingId)!.access = 'members';
  for (const c of f.store.data.agentConfigs) c.openToMembers = true;
  const delegate = () => f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录页修好' });
  const refused = async () => {
    await assert.rejects(f.ask(), /群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求$/);
    await assert.rejects(delegate(), /群成员开的话题、或者这一轮里有群成员的消息时，不能交办$/);
    const member = await f.topics.actingMember(f.t);
    assert.deepEqual([member?.id, member?.name, member?.owner], ['ou_first', '赵六', false]);
  };
  // The thread is busy while the messages come.
  const busy = Promise.withResolvers<void>();
  void f.topics.queue(f.t, () => busy.promise);
  const write = (n: number, fields: object) =>
    f.send({ messageId: 'om_m' + n, rootId: f.t.rootId, content: '看看 ' + n, ...fields });
  const said = [write(0, { senderId: 'ou_first', senderName: '赵六' })];
  for (let i = 1; i <= 50; i++) said.push(write(i, { senderId: 'ou_other', senderName: '钱七' }));
  // The agent has the first message, and the second is still on its way.
  const second = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const send = f.sessions.send.bind(f.sessions);
  f.sessions.send = async (session, input, options) => {
    if (input.id === 'msg:om_m1') {
      held.resolve();
      await second.promise;
    }
    return send(session, input, options);
  };
  busy.resolve();
  await held.promise;
  await f.runtimes.commit(f.m);
  assert.match(f.prompts('a1').at(-1)!, /看看 0/);
  await refused();

  // The others are taken back, the turn of the first one ends, and the agent goes on with it by itself.
  f.rt.requests.a1 = [bash];
  f.rt.stream('a1').open(bash.id as number);
  await f.runtimes.commit(f.m);
  second.resolve();
  await Promise.all(said);
  await f.settle();
  await f.topics.withdraw(
    f.t,
    Array.from({ length: 50 }, (_, i) => `msg:om_m${i + 1}`),
  );
  const log = f.rt.log(f.m.id);
  const turn = log.log.findLast((e) => e.process === 'a1' && e.type === 'turn.started')!.turnId!;
  f.rt.requests.a1 = [];
  f.rt.stream('a1').emit({ type: 'turn.ended', input: log.turnInput('a1')!, backgroundPending: true });
  await f.commit();
  await f.commit();
  f.rt.stream('a1').emit({ type: 'turn.started', continuesTurnId: turn, deliveries: [] });
  await f.commit();
  await refused();
});

test('an ask in a chat forwards the error of the request but not one of a member’s later message', async (t) => {
  const f = await askFixture();
  t.after(() => f.close());
  await makeBusy(f);
  await f.ask();
  const b = await f.asked();
  const ref = refOf(f, b);
  const log = f.rt.log(f.m.id);
  log.endTurn(ref, log.turnInput(ref), undefined, { error: { message: 'Model unavailable', category: 'service' } });
  await f.commit();
  assert.equal(f.prompts('a1').length, 1);
  assert.match(f.prompts('a1')[0], new RegExp('上游服务报错.*ask --topic ' + b.id));
  assert.deepEqual(inReviewChat(f), []);
  await memberSays(f, b.rootId, 'om_member', '请继续');
  await f.settle();
  log.endTurn(ref, log.turnInput(ref), undefined, { error: { message: 'Connection lost', category: 'service' } });
  await f.commit();
  assert.equal(f.prompts('a1').length, 1);
  assert.deepEqual(
    inReviewChat(f).map((r) => r[3]),
    [notice('这一轮因上游服务报错结束，没有回复。可以在话题里重发。')],
  );
});
