import test from 'node:test';
import { Store } from '../store/core.ts';
import { card } from '../feishu/request-cards.ts';
import type { FakeRuntimes } from '../testing/fake-runtime.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import { allowed, assert, notice, selfBindFixture } from '../testing/fixtures.ts';
// The runtime operations of fixture f as [machine id, operation, params].
const callsOn = (f: { rt: FakeRuntimes }) => f.rt.calls.map((c, i) => [f.rt.machines[i], ...c]);
const claudeChoice = { machine: 'm', agent: 'w2:p1', kind: 'claude', name: 'review', session: 's-claude' },
  codexChoice = { machine: 'm', agent: 'w2:p2', kind: 'codex' };
const adoptLogs = (f: { store: Store }) =>
  f.store.data.logs.filter((l) => l.kind === '话题接管').map((l) => [l.level, l.message]);
test('bridge-task chats lists the bound chats with their kind and whether they are enabled, for any agent of a pane on a connected machine', async () => {
  const f = await selfBindFixture();
  try {
    assert.deepEqual(await f.api.call(f.m, 'chats', { agent: 'w2:p1' }), {
      chats: [
        { name: '个人助手', chatType: 'group', enabled: true },
        { name: '私聊', chatType: 'p2p', enabled: true },
        { name: '停用群', chatType: 'group', enabled: false },
        { name: '同名群', chatType: 'group', enabled: true },
        { name: '同名群', chatType: 'group', enabled: true },
      ],
    });
    await assert.rejects(f.api.call(f.m, 'chats', {}), /缺少 Agent 的引用/);
  } finally {
    f.close();
  }
});
test('bridge-task bind posts the root through the bot, turns on remote answers and links a ready topic to the pane like an adoption from a card, marked adopted with the agent kind and session and without a picker, with the intro and the latest reply in its thread', async () => {
  const f = await selfBindFixture();
  try {
    f.rt.calls.length = 0;
    f.rt.machines.length = 0;
    f.replies.length = 0;
    const answer = await f.bind({});
    assert.deepEqual(f.posted, [['a', 'oc_1', notice('Agent：整理周报').card]]);
    assert.deepEqual(callsOn(f), [
      ['m', 'list', {}],
      ['m', 'claim', { agent: 'w2:p1' }],
      ['m', 'replies', { agent: 'w2:p1', after: 1 }],
    ]);
    const t = f.topic('om_root_1')!,
      { id, createdAt, messageIds, taskId, ...rest } = t;
    assert.deepEqual(answer, { topicId: id, chat: '个人助手', title: '整理周报', rootMessageId: 'om_root_1' });
    assert.equal(f.tasks.get(taskId!).goal, '整理周报');
    assert.deepEqual(messageIds, ['om_root_1']);
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_root_1',
      machineId: 'm',
      agent: 'w2:p1',
      agentName: '示例重构',
      title: '整理周报',
      state: 'ready',
      error: '',
      replySeq: 2,
      reactions: [],
      cards: [],
      adopted: { kind: 'claude', session: 's-claude' },
    });
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === id)!.state, 'ready');
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, true);
    assert.deepEqual(
      f.replies.map((r) => [r[2], JSON.stringify(r[3]).includes('已接管 machine-b 上的 Claude · 示例重构')]),
      [
        ['om_root_1', true],
        ['om_root_1', false],
      ],
    );
    assert.deepEqual(adoptLogs(f).at(-1), ['info', '个人助手：已接管 machine-b 上的 示例重构']);
    // The pane is held now: bridge-task and bridge-message find the topic by it, and /release ends it like any adopted topic.
    assert.equal((await f.topics.caller(f.m, { agent: 'w2:p1' }, 'bridge-task')).id, id);
    await f.send({ messageId: 'om_rel', rootId: 'om_root_1', content: '/release' });
    assert.equal(t.state, 'closed');
    assert.deepEqual(f.rt.calls.at(-1), ['release', { agent: 'w2:p1' }]);
  } finally {
    f.close();
  }
});
test("bridge-task bind in the owner's direct chat posts there, and a message in the thread of the root reaches the pane", async () => {
  const f = await selfBindFixture();
  try {
    await f.bind({ chat: '私聊', title: '回复同事' });
    assert.deepEqual(f.posted, [['a', 'oc_dm', notice('Agent：回复同事').card]]);
    f.rt.calls.length = 0;
    await f.topics.handle(
      allowed,
      f.store.data.bindings.find((b) => b.id === 'dm')!,
      {
        senderType: 'user',
        senderId: 'ou_user',
        chatId: 'oc_dm',
        rawContentType: 'text',
        messageId: 'om_in',
        rootId: 'om_root_1',
        content: '继续',
      } as NormalizedMessage,
    );
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'prompt'),
      [['prompt', { agent: 'w2:p1', text: '继续' }]],
    );
  } finally {
    f.close();
  }
});
test('bridge-task bind refuses with a reason the agent can act on, and changes nothing, for a chat that matches no binding or several (naming the chats), a disabled binding, a bad request, a pane that a topic holds, a pane that runs no agent that Herdr recognises and a machine or session that Bridge does not reach', async () => {
  const f = await selfBindFixture();
  try {
    const before = JSON.stringify(f.store.data.topics);
    f.rt.calls.length = 0;
    await assert.rejects(
      f.bind({ chat: '不存在' }),
      /没有名为「不存在」的聊天.*「个人助手」.*「私聊」.*「停用群」（已停用）.*「同名群」/s,
    );
    await assert.rejects(f.bind({ chat: '个人' }), /没有名为「个人」的聊天/);
    await assert.rejects(f.bind({ chat: '同名群' }), /有 2 个聊天叫「同名群」.*不能确定/s);
    await assert.rejects(f.bind({ chat: '停用群' }), /「停用群」已停用，不能绑定/);
    for (const request of [{ chat: undefined }, { chat: ' ' }, { chat: 7 }])
      await assert.rejects(f.bind(request), /需要 chat/);
    for (const request of [{ title: undefined }, { title: '  ' }, { title: 7 }])
      await assert.rejects(f.bind(request), /需要 title/);
    await assert.rejects(f.bind({ agent: undefined }), /缺少 Agent 的引用/);
    await assert.rejects(f.api.call(f.m, 'bind', null), /请求内容无效/);
    await assert.rejects(f.bind({ agent: 'a1' }), /已经属于一个飞书话题.*不用再绑定/);
    await assert.rejects(f.bind({ agent: 'w2:p3' }), /不是能绑定的 Agent/);
    await assert.rejects(f.bind({ agent: 'w9:p9' }), /不是能绑定的 Agent/);
    f.m.enabled = false;
    await assert.rejects(f.bind({}), /Bridge 已断开机器 machine-b/);
    f.m.enabled = true;
    assert.deepEqual(f.posted, []);
    assert.equal(JSON.stringify(f.store.data.topics), before);
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'claim'),
      [],
    );
  } finally {
    f.close();
  }
});
test('bridge-task bind where the bot cannot post leaves no topic, releases the claim again and says the bot could not post', async () => {
  const f = await selfBindFixture();
  try {
    f.post.failing = Error('机器人不在群里');
    const before = f.store.data.topics.length;
    await assert.rejects(f.bind({}), /机器人未能在这个聊天里发消息：机器人不在群里/);
    assert.equal(f.store.data.topics.length, before);
    assert.deepEqual(
      f.rt.calls.filter((c) => ['claim', 'release'].includes(c[0])),
      [
        ['claim', { agent: 'w2:p1' }],
        ['release', { agent: 'w2:p1' }],
      ],
    );
    assert.equal(f.topics.adoption.held('m', 'w2:p1'), false);
    f.post.failing = null;
    assert.equal((await f.bind({})).rootMessageId, 'om_root_1');
  } finally {
    f.close();
  }
});
test('two binds for one pane at once make one topic and one root message: the other is refused as held', async () => {
  const f = await selfBindFixture();
  try {
    f.rt.calls.length = 0;
    const results = await Promise.allSettled([f.bind({}), f.bind({ chat: '私聊' })]);
    assert.deepEqual(
      results.map((r) => r.status),
      ['fulfilled', 'rejected'],
    );
    assert.match(String((results[1] as PromiseRejectedResult).reason.message), /已经属于一个飞书话题/);
    assert.equal(f.posted.length, 1);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'claim').length, 1);
    assert.equal(f.store.data.topics.filter((t) => t.agent === 'w2:p1' && t.state === 'ready').length, 1);
  } finally {
    f.close();
  }
});
test("bridge-task bind in a pane whose agent session an earlier topic adopted continues that topic's task if it is open, and gives a task of its own when it ended or the session is not reported", async () => {
  const f = await selfBindFixture();
  try {
    const one = await f.adopt('om_cmd', claudeChoice),
      task = one!.taskId!;
    await f.send({ messageId: 'om_rel', rootId: 'om_cmd', content: '/release' });
    await f.bind({});
    const two = f.topic('om_root_1')!;
    assert.deepEqual([two.state, two.taskId], ['ready', task]);
    assert.match(adoptLogs(f).at(-1)![1], /已接管 machine-b 上的 示例重构.*延续/);
    f.tasks.end(task, 'achieved', '好了');
    await f.send({ messageId: 'om_rel2', rootId: 'om_root_1', content: '/release' });
    await f.bind({ title: '再来一次' });
    const three = f.topic('om_root_2')!;
    assert.notEqual(three.taskId, task);
    assert.equal(f.tasks.get(three.taskId!).state, 'open');
    await f.bind({ agent: 'w2:p2', title: 'Codex 的事' });
    assert.notEqual(f.topic('om_root_3')!.taskId, task);
    assert.deepEqual(f.topic('om_root_3')!.adopted, { kind: 'codex' });
  } finally {
    f.close();
  }
});
