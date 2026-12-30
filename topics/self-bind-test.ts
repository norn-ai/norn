import test from 'node:test';
import { Store } from '../server/storage.ts';
import { card } from '../feishu/request-cards.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import { identify } from '../capabilities/commands.ts';
import { allowed, assert, refOf, selfBindFixture } from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';
// What the root card of a topic that norn task bind bound reads as, in a group and in a direct chat alike.
const boundRoot = (name: string) => ({
  title: 'Agent 绑定的话题',
  subtitle: undefined,
  template: 'wathet',
  summary: `Agent 绑定的话题：${name}`,
  body: [{ fields: { 名称: name } }],
});
const claudeChoice = { machine: 'm', agent: 'w2:p1', kind: 'claude', name: 'review', session: 's-claude' },
  codexChoice = { machine: 'm', agent: 'w2:p2', kind: 'codex' };
test('norn task chats lists the bound chats with their kind and whether they are enabled, for any agent of a pane on a connected machine', async () => {
  const f = await selfBindFixture();
  try {
    assert.deepEqual(await f.api.run(f.m, 'chats', { agent: 'w2:p1' }), {
      chats: [
        { name: '个人助手', chatType: 'group', enabled: true },
        { name: '私聊', chatType: 'p2p', enabled: true },
        { name: '停用群', chatType: 'group', enabled: false },
        { name: '同名群', chatType: 'group', enabled: true },
        { name: '同名群', chatType: 'group', enabled: true },
      ],
    });
    await assert.rejects(f.api.run(f.m, 'chats', {}), /缺少 Agent 的引用/);
  } finally {
    f.close();
  }
});
test('norn task bind posts the root through the bot, turns on remote answers and links a ready topic to the pane like an adoption from a card, marked adopted with the agent kind and session and without a picker, with the intro in its thread', async () => {
  const f = await selfBindFixture();
  try {
    f.replies.length = 0;
    const answer = await f.bind({});
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], readScheduleCard(p[2])]),
      [['a', 'oc_1', boundRoot('整理周报')]],
    );
    const t = f.topic('om_root_1')!,
      { id, createdAt, messageIds, session, ...rest } = t;
    // The first session of a topic carries the topic's id.
    assert.equal(session, id);
    assert.deepEqual(answer, { topicId: id, chat: '个人助手', title: '整理周报', rootMessageId: 'om_root_1' });
    assert.equal(f.tasks.get(f.topics.task(t)).goal, '整理周报');
    assert.deepEqual(messageIds, ['om_root_1']);
    assert.deepEqual(rest, {
      bindingId: 'b',
      appId: 'a',
      chatId: 'oc_1',
      rootId: 'om_root_1',
      machineId: 'm',
      cwd: '/home/someone/code/webapp',
      conversation: 's-claude',
      title: '整理周报',
      state: 'open',
      error: '',
      reactions: [],
      cards: [],
      adopted: { kind: 'claude' },
    });
    assert.equal(new Store(f.dir).data.topics.find((x) => x.id === id)!.state, 'open');
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, true);
    assert.deepEqual(
      f.replies.map((r) => [r[2], JSON.stringify(r[3]).includes('已接管 machine-b 上的 Claude · 示例重构')]),
      [['om_root_1', true]],
    );
    // The pane is held now: norn task and norn message find the topic by it, and /release ends it like any adopted topic.
    assert.equal(f.topics.topicOf(identify(f.sessions, f.m, { process: 'w2:p1' }))?.id, id);
    await f.send({ messageId: 'om_rel', rootId: 'om_root_1', content: '/release' });
    assert.equal(t.state, 'closed');
    assert.deepEqual(f.rt.calls.at(-1), ['release', { agent: 'w2:p1' }]);
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
  } finally {
    f.close();
  }
});
test("norn task bind in the owner's direct chat posts there, with the intro and the latest reply in the thread of the root, and a message in that thread reaches the pane", async () => {
  const f = await selfBindFixture();
  try {
    f.replies.length = 0;
    await f.bind({ chat: '私聊', title: '回复同事' });
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], readScheduleCard(p[2])]),
      [['a', 'oc_dm', boundRoot('回复同事')]],
    );
    assert.deepEqual(
      f.replies.map((r) => [r[2], ['已接管 machine-b 上的', '改好了'].map((x) => JSON.stringify(r[3]).includes(x))]),
      [
        ['om_root_1', [true, false]],
        ['om_root_1', [false, true]],
      ],
    );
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
test('norn task bind refuses with a reason the agent can act on, and changes nothing, for a chat that matches no binding or several (naming the chats), a disabled binding, a bad request, a pane that a topic holds, a pane that runs no agent that Herdr recognises and a machine or session that Bridge does not reach', async () => {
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
    await assert.rejects(f.api.run(f.m, 'bind', null), /请求内容无效/);
    await assert.rejects(f.bind({ agent: 'a1' }), /已经属于一个飞书话题.*不用再绑定/);
    await assert.rejects(f.bind({ agent: 'w2:p3' }), /不是能绑定的 Agent/);
    f.rt.unowned.add('w9:p9');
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
test('norn task bind where the bot cannot post leaves no topic, does not take the agent over and says the bot could not post', async () => {
  const f = await selfBindFixture();
  try {
    f.post.failing = Error('机器人不在群里');
    const before = f.store.data.topics.length;
    await assert.rejects(f.bind({}), /机器人未能在这个聊天里发消息：机器人不在群里/);
    assert.equal(f.store.data.topics.length, before);
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
    assert.throws(() => f.sessions.caller('m', 'w2:p1'), /失效/);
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
    assert.deepEqual(
      f.store.data.topics.filter((t) => t.state === 'open' && t.adopted).map((t) => refOf(f, t)),
      ['w2:p1'],
    );
  } finally {
    f.close();
  }
});
// What norn task bind tells an agent that has reported no session id.
const sessionMissing =
  '这个 Agent 没有上报会话 ID，不能绑定话题。如果是 Codex，请所有者在终端里退出它，用 codex resume --no-daemon <会话 ID> 接着这个会话，再绑定；其他 Agent 收到第一条消息后才上报，稍后再试一次';
// The agent list of the next bind waits until release is called, so that another bind or an adoption from a card takes the agent while
// that bind waits for the list.
function delayNextList(f: Awaited<ReturnType<typeof selfBindFixture>>) {
  const agents = f.topics.deps.agents;
  const list = agents.list.bind(agents);
  let release = () => {};
  const mayGo = new Promise<void>((resolve) => (release = resolve));
  let delayed = false;
  agents.list = async (m) => {
    if (!delayed) {
      delayed = true;
      await mayGo;
    }
    return list(m);
  };
  return release;
}

// What a refused bind of the agent w2:p1 left: the bind's answer, the roots that the bot posted, and the topics of those roots.
async function refusedBind(f: Awaited<ReturnType<typeof selfBindFixture>>, bind: Promise<unknown>) {
  const refusal = await bind.then(
    () => 'bound',
    (e: Error) => e.message,
  );
  const roots = f.posted.map((_, i) => 'om_root_' + (i + 1));
  return {
    refusal,
    posted: f.posted.length,
    topics: f.store.data.topics.filter((t) => roots.includes(t.rootId)).length,
  };
}

test('a bind whose list of agents comes back after another bind took the agent is refused as held, posts no root and leaves no topic', async () => {
  const f = await selfBindFixture();
  try {
    const release = delayNextList(f);
    const waiting = f.bind({ title: '第二次' });
    await f.bind({ title: '第一次' });
    release();
    assert.deepEqual(await refusedBind(f, waiting), {
      refusal: '这个 Agent 已经属于一个飞书话题，不用再绑定',
      posted: 1,
      topics: 1,
    });
  } finally {
    f.close();
  }
});

test('a bind whose list of agents comes back after the owner adopted the agent from a card is refused as held, posts no root and leaves no topic', async () => {
  const f = await selfBindFixture();
  try {
    const release = delayNextList(f);
    const waiting = f.bind({});
    const adopted = await f.adopt('om_cmd', claudeChoice);
    assert.equal(adopted?.state, 'open');
    release();
    assert.deepEqual(await refusedBind(f, waiting), {
      refusal: '这个 Agent 已经属于一个飞书话题，不用再绑定',
      posted: 0,
      topics: 0,
    });
  } finally {
    f.close();
  }
});

test('norn task bind of an agent that has reported no session id is refused with the reason and what to do, posts no root and leaves no topic', async () => {
  const f = await selfBindFixture();
  try {
    delete f.rt.agents.find((a) => a.ref === 'w2:p1')!.session;
    assert.deepEqual(await refusedBind(f, f.bind({})), { refusal: sessionMissing, posted: 0, topics: 0 });
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
  } finally {
    f.close();
  }
});

test('a bind whose agent turns out to have reported no session id only as it is taken over is refused with the same reason, and its topic is closed', async () => {
  const f = await selfBindFixture();
  try {
    f.rt.on.replies = (params, run) => {
      delete f.rt.agents.find((a) => a.ref === 'w2:p1')!.session;
      return run(params);
    };
    assert.equal((await refusedBind(f, f.bind({ chat: '私聊' }))).refusal, sessionMissing);
    assert.equal(f.topic('om_root_1')!.state, 'closed');
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
  } finally {
    f.close();
  }
});

test('a bind whose agent has records that the machine cannot read is refused with that reason, and its topic is closed', async () => {
  const f = await selfBindFixture();
  try {
    f.rt.on.claim = () => {
      throw Object.assign(Error('session_unreadable'), { code: 'start_failed' });
    };
    assert.equal(
      (await refusedBind(f, f.bind({}))).refusal,
      '读不了这个 Agent 的会话记录，它的回复转发不出来，不能绑定话题',
    );
    assert.equal(f.topic('om_root_1')!.state, 'closed');
    assert.equal(f.rt.agents.find((a) => a.ref === 'w2:p1')!.claimed, false);
  } finally {
    f.close();
  }
});

test("norn task bind in a pane whose agent session cannot go on in its earlier topic, whose root message was withdrawn, continues that topic's task if it is open, and gives a task of its own when it ended or the session is another one", async () => {
  const f = await selfBindFixture();
  try {
    const one = await f.adopt('om_cmd', claudeChoice),
      task = f.topics.task(one!);
    await f.send({ messageId: 'om_rel', rootId: 'om_cmd', content: '/release' });
    f.thread.withdrawn.push('om_cmd');
    await f.bind({});
    const two = f.topic('om_root_1')!;
    assert.deepEqual([two.state, f.store.links.idFor(two.id)], ['open', task]);
    f.tasks.end(task, 'achieved', '好了');
    await f.send({ messageId: 'om_rel2', rootId: 'om_root_1', content: '/release' });
    f.thread.withdrawn.push('om_root_1');
    await f.bind({ title: '再来一次' });
    const three = f.topic('om_root_2')!;
    assert.notEqual(f.topics.task(three), task);
    assert.equal(f.tasks.get(f.topics.task(three)).state, 'open');
    await f.bind({ agent: 'w2:p2', title: 'Codex 的事' });
    assert.notEqual(f.topics.task(f.topic('om_root_3')!), task);
    assert.deepEqual(f.topic('om_root_3')!.adopted, { kind: 'codex' });
  } finally {
    f.close();
  }
});
