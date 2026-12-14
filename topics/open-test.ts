import test from 'node:test';
import { Store } from '../store/core.ts';
import { card } from '../feishu/request-cards.ts';
import type { FakeRuntimes } from '../testing/fake-runtime.ts';
import type { NormalizedMessage } from '@larksuite/channel';
import {
  allowed,
  assert,
  type Card,
  notice,
  openedExited,
  openedHeading,
  openerFixture,
  otherApp,
  routeConfig,
  route,
  selfBindFixture,
} from '../testing/fixtures.ts';
const cardText = (c: Card) => c.body.elements[0].text.content;
const prompts = (f: { rt: FakeRuntimes }) => f.rt.calls.filter((c) => c[0] === 'prompt').map((c) => c[1].text);
// The heading of a notice about a topic that was opened in another chat than the topic that opened it, which names the topic by its id only.
const elsewhereHeading = (id: string) => `[Bridge] 你在另一个聊天里开的话题（话题 ID ${id}）`;
const elsewhereBlocked = (id: string) => `${elsewhereHeading(id)}：Agent 正在终端里等待操作，要所有者到终端里处理。`;
test("norn task open in a group posts the root as 'Agent：<title>' and begins a topic of the binding with the prompt as its first message, without linking the calling pane, which may hold a topic itself", async () => {
  const f = await selfBindFixture();
  try {
    const held = f.store.data.topics.length;
    for (const pane of ['w2:p1', 'w1:p1']) {
      const answer = await f.open({ agent: pane, prompt: '  把登录页的报错修掉，日志在 /tmp/a.log\n' });
      const t = f.store.data.topics.at(-1)!;
      assert.deepEqual(answer, {
        topicId: t.id,
        chat: '个人助手',
        title: '修登录问题',
        rootMessageId: t.rootId,
        notifies: false,
      });
      assert.deepEqual(
        [t.bindingId, t.chatId, t.title, t.task, t.projectId, t.agentConfigId, t.openKey, t.adopted],
        [
          'b',
          'oc_1',
          '修登录问题',
          { messageId: t.rootId, content: '把登录页的报错修掉，日志在 /tmp/a.log' },
          'p',
          'c',
          undefined,
          undefined,
        ],
      );
      assert.notEqual(t.agent, pane);
    }
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], p[2]]),
      [
        ['a', 'oc_1', notice('Agent：修登录问题').card],
        ['a', 'oc_1', notice('Agent：修登录问题').card],
      ],
    );
    assert.equal(f.store.data.topics.length, held + 2);
  } finally {
    f.close();
  }
});
test('norn task open gives the new topic the opener of the topic that the calling agent works in, so a topic of a member has only member-opened offspring, and the prompt is not signed', async () => {
  const f = await selfBindFixture();
  try {
    const caller = f.store.data.topics[0];
    caller.state = 'ready';
    caller.agent = 'w1:p1';
    f.rt.calls.length = 0;
    // A caller in a topic that a member opened; its offspring runs as a configuration open to members, like the member's own topics.
    caller.opener = { id: 'ou_member', name: '赵六', owner: false };
    f.store.data.agentConfigs[0].openToMembers = true;
    await f.open({ agent: 'w1:p1', prompt: '把登录页的报错修掉' });
    const byMember = f.store.data.topics.at(-1)!;
    assert.deepEqual(byMember.opener, { id: 'ou_member', name: '赵六', owner: false });
    assert.equal(f.topics.openedByOwner(byMember), false);
    assert.equal(byMember.task?.content, '把登录页的报错修掉');
    await f.topics.queue(byMember, async () => {});
    assert.deepEqual(prompts(f), ['把登录页的报错修掉']);
    // A caller in a topic that the owner opened.
    caller.opener = { id: 'ou_user', owner: true };
    await f.open({ agent: 'w1:p1' });
    const byOwner = f.store.data.topics.at(-1)!;
    assert.deepEqual(byOwner.opener, { id: 'ou_user', owner: true });
    assert.equal(f.topics.openedByOwner(byOwner), true);
    // A caller whose topic has no opener, and one that has no topic.
    delete caller.opener;
    await f.open({ agent: 'w1:p1' });
    await f.open({ agent: 'w2:p1' });
    for (const t of f.store.data.topics.slice(-2)) {
      assert.equal(t.opener, undefined);
      assert.equal(f.topics.openedByOwner(t), true);
    }
  } finally {
    f.close();
  }
});
test("norn task open without a chat opens in the owner's direct chat of the app of the calling agent's topic, which a direct chat of another app does not change; it says so when that app has not exactly one, and when the agent has no topic; a title is cut to 60 characters", async () => {
  const f = await selfBindFixture();
  try {
    const caller = f.store.data.topics[0];
    caller.state = 'ready';
    caller.agent = 'w1:p1';
    f.store.data.bindings.push({
      ...route,
      id: 'dm-other',
      name: '私聊',
      appId: otherApp.id,
      chatId: 'oc_dm_other',
      chatType: 'p2p',
      defaultProjectId: undefined,
    });
    const answer = await f.open({ agent: 'w1:p1', chat: undefined, title: '长'.repeat(80) });
    assert.deepEqual([answer.chat, answer.title], ['私聊', '长'.repeat(59) + '…']);
    assert.deepEqual(f.posted, [['a', 'oc_dm', notice('Agent：' + '长'.repeat(59) + '…').card]]);
    assert.equal(f.store.data.topics.at(-1)!.bindingId, 'dm');
    // An agent without a topic has no app to go by.
    await assert.rejects(f.open({ agent: 'w2:p1', chat: undefined }), /没有飞书话题.*--chat/s);
    f.store.data.bindings.push({ ...route, id: 'dm2', name: '私聊二', chatId: 'oc_dm2', chatType: 'p2p' });
    await assert.rejects(f.open({ agent: 'w1:p1', chat: undefined }), /有 2 个单聊.*--chat/s);
    f.store.data.bindings = f.store.data.bindings.filter((b) => b.chatType !== 'p2p' || b.appId !== allowed.id);
    await assert.rejects(f.open({ agent: 'w1:p1', chat: undefined }), /没有可用的单聊.*--chat/s);
    assert.equal(f.posted.length, 1);
  } finally {
    f.close();
  }
});
test('norn task open refuses, with a reason the agent can act on and nothing left behind, for a chat that matches no binding or several or a disabled one, a bad title or prompt, a request that is not from a pane of a connected machine, and a bot that cannot post', async () => {
  const f = await selfBindFixture();
  try {
    const before = JSON.stringify(f.store.data.topics);
    await assert.rejects(f.open({ chat: '不存在' }), /没有名为「不存在」的聊天.*「个人助手」.*「私聊」/s);
    await assert.rejects(f.open({ chat: '同名群' }), /有 2 个聊天叫「同名群」.*不能确定/s);
    await assert.rejects(f.open({ chat: '停用群' }), /「停用群」已停用，不能开话题/);
    await assert.rejects(f.open({ chat: 7 }), /需要 chat/);
    for (const request of [{ title: undefined }, { title: ' ' }, { title: 7 }])
      await assert.rejects(f.open(request), /需要 title/);
    for (const request of [{ prompt: undefined }, { prompt: ' \n' }, { prompt: 7 }])
      await assert.rejects(f.open(request), /需要 prompt/);
    await assert.rejects(f.open({ prompt: '长'.repeat(16001) }), /prompt 超过 16000 个字符/);
    await assert.rejects(f.open({ agent: undefined }), /缺少 Agent 的引用/);
    await assert.rejects(f.api.call(f.m, 'open', null), /请求内容无效/);
    f.post.failing = Error('机器人不在群里');
    await assert.rejects(f.open({}), /机器人未能在这个聊天里发消息：机器人不在群里/);
    assert.deepEqual(f.posted, []);
    assert.equal(JSON.stringify(f.store.data.topics), before);
    f.post.failing = null;
    assert.equal((await f.open({ prompt: '长'.repeat(16000) })).rootMessageId, 'om_root_1');
  } finally {
    f.close();
  }
});
test('norn task open --project and --agent-config open the topic in that project and with that configuration, the model is asked only what is left, and the topic records the topic that opened it', async () => {
  const f = await openerFixture();
  try {
    const answer = await f.api.call(f.m, 'open', {
      agent: 'a1',
      title: '修登录',
      prompt: '把登录页的报错修掉',
      project: 'webapp',
      agentConfig: '评审用',
    });
    const t = await f.asked();
    assert.deepEqual(answer, { topicId: t.id, chat: '私聊', title: '修登录', rootMessageId: t.rootId, notifies: true });
    assert.deepEqual(
      [t.bindingId, t.projectId, t.agentConfigId, t.machineId, t.branch, t.openedBy, t.state],
      ['dm', 'g', 'c-review', 'm', 'feat/add-login', f.t.id, 'ready'],
    );
    // Only the branch was left: the model got the prompt that names a branch alone.
    assert.equal(f.naming.length, 1);
    assert.doesNotMatch(f.naming[0].prompt, /PROJECT=|AGENT=/);
    assert.ok(f.store.data.logs.some((l) => l.message.includes('开话题的 Agent 指定了 Agent 配置「评审用」')));
    // A configuration alone leaves the project and the branch to the model, and a project alone the configuration.
    f.naming.length = 0;
    await f.open({ agentConfig: '评审用' });
    assert.match(f.naming[0].prompt, /PROJECT=/);
    assert.doesNotMatch(f.naming[0].prompt, /AGENT=/);
    f.naming.length = 0;
    const inNotes = await f.open({ project: 'notes' });
    assert.equal(inNotes.projectId, 'n1');
    assert.match(f.naming[0].prompt, /AGENT=/);
    assert.doesNotMatch(f.naming[0].prompt, /PROJECT=/);
    // A group works in its own project, which may be named.
    assert.equal((await f.open({ chat: '个人助手', project: 'work' })).projectId, 'p');
    // An agent that works in no topic has nobody to tell: nothing is recorded. It has no bot to go by either, so it names the chat.
    const unheard = await f.api.call(f.m, 'open', {
      agent: 'zz',
      chat: '私聊',
      title: '修登录',
      prompt: '把登录页的报错修掉',
    });
    assert.equal(unheard.notifies, false);
    assert.equal((await f.asked()).openedBy, undefined);
  } finally {
    f.close();
  }
});
test('norn task open refuses a project or an agent configuration that routing would not take, with a reason the agent can act on, before anything is posted', async () => {
  const f = await openerFixture();
  try {
    const count = f.store.data.topics.length;
    f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-api', name: '接口用', apiOnly: true });
    const cases: [object, RegExp][] = [
      [{ project: '不存在' }, /没有名为「不存在」的项目.*norn task targets/s],
      [{ agentConfig: '不存在' }, /没有名为「不存在」的 Agent 配置.*norn task targets/s],
      [{ agentConfig: '停用机器上的' }, /指定的 Agent 配置「停用机器上的」所在的机器不在线.*norn task targets/s],
      [{ agentConfig: '接口用' }, /Agent 配置「接口用」只给接口运行用，话题不能用它.*norn task targets/s],
      [{ chat: '评审群', agentConfig: 'machine-b · Claude' }, /这个群固定用 Agent 配置「评审用」/],
      [{ chat: '个人助手', project: 'webapp' }, /「个人助手」的话题都在项目「work」里.*--project/s],
      [{ project: 7 }, /需要 project/],
      [{ agentConfig: ' ' }, /需要 agentConfig/],
    ];
    for (const [request, error] of cases) await assert.rejects(f.open(request), error, JSON.stringify(request));
    // A topic that a member opened only gets a configuration that is open to members, like the topics of the member.
    f.t.opener = { id: 'ou_member', name: '赵六', owner: false };
    await assert.rejects(f.open({ agentConfig: '评审用' }), /指定的 Agent 配置「评审用」没有对群成员开放/);
    assert.deepEqual(f.posted, []);
    assert.equal(f.store.data.topics.length, count);
  } finally {
    f.close();
  }
});
test('when the task of an opened topic in the same chat ends, the opening topic gets how and why with the beginning of its last reply once its agent is free, without cutting a turn short; each end is told once', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    f.agent.status = 'working';
    await f.api.call(f.m, 'end', { agent: t.agent, outcome: 'achieved', reason: '登录页已修好' });
    f.agentOf(t).stateSeq = 2;
    await f.says(t, 1, '改好了：登录页不再报错。\n改动在 MR !12。');
    await f.tasks.settled();
    const done = `${openedHeading('修登录', t.id)}：任务已完成。登录页已修好\n\n最后一条回复的开头：\n改好了：登录页不再报错。\n改动在 MR !12。`;
    assert.deepEqual(f.notices(), [done]);
    assert.deepEqual(f.prompts('a1'), [], 'the agent of the opening topic is busy');
    assert.equal(new Store(f.dir).data.topics[0].handbacks!.length, 1, 'kept on disk');
    f.replies.length = 0;
    await f.free();
    assert.deepEqual(f.prompts('a1'), [done]);
    assert.deepEqual(
      f.replies.map((r) => [r[2], r[3]]),
      [['om_1', notice('已把话题「修登录」的进展交给 Agent')]],
    );
    await f.free();
    await f.sync();
    assert.equal(f.prompts('a1').length, 1, 'told once');
    // The task opens again and is dropped this time, which is told again; a long reply is cut.
    f.tasks.reopen(t.taskId!, 'the owner wrote again');
    f.agentOf(t).stateSeq = 3;
    await f.says(t, 2, '长'.repeat(600));
    f.tasks.end(t.taskId!, 'dropped', '所有者说不用了');
    await f.tasks.settled();
    assert.deepEqual(f.notices(), [
      `${openedHeading('修登录', t.id)}：任务已放弃。所有者说不用了\n\n最后一条回复的开头：\n${'长'.repeat(500)}……`,
    ]);
  } finally {
    f.close();
  }
});
test('an opened topic whose agent waits in the terminal tells the opening topic once each time it waits, whether a list or a message that met it noticed it first', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open();
    f.agent.status = 'working';
    Object.assign(f.agentOf(t), { status: 'blocked', stateSeq: 5 });
    await f.sync();
    await f.sync();
    await f.sync();
    assert.deepEqual(f.notices(), [elsewhereBlocked(t.id)]);
    assert.ok(f.replies.some((r) => r[1] === 'oc_dm' && r[2] === t.rootId && cardText(r[3].card).includes('终端')));
    await f.free();
    assert.deepEqual(f.prompts('a1'), [elsewhereBlocked(t.id)]);
    f.agent.status = 'working';
    // It goes on and waits again; this time a message of the owner meets it first.
    Object.assign(f.agentOf(t), { status: 'working', stateSeq: 6 });
    await f.sync();
    Object.assign(f.agentOf(t), { status: 'blocked', stateSeq: 7 });
    f.rt.on.prompt = () => {
      throw Object.assign(Error('blocked'), { code: 'agent_blocked' });
    };
    await f.topics.handle(
      allowed,
      f.store.data.bindings.find((x) => x.id === 'dm')!,
      {
        senderType: 'user',
        senderId: 'ou_user',
        chatId: 'oc_dm',
        rawContentType: 'text',
        messageId: 'om_owner',
        rootId: t.rootId,
        content: '怎么样了',
      } as NormalizedMessage,
    );
    await f.topics.queue(t, async () => {});
    await f.sync();
    await f.sync();
    assert.deepEqual(f.notices(), [elsewhereBlocked(t.id)]);
    await f.free();
    assert.deepEqual(f.prompts('a1'), [elsewhereBlocked(t.id), elsewhereBlocked(t.id)]);
  } finally {
    f.close();
  }
});
test('an opened topic whose agent exits before its task ended tells the opening topic once, and one that cannot start says why; one whose task ended tells only the end', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    const ended = await f.open({ chat: '个人助手', title: '整理周报' });
    f.agent.status = 'working';
    f.tasks.end(ended.taskId!, 'achieved', '周报已发');
    await f.tasks.settled();
    f.rt.agents = f.rt.agents.filter((x) => x.ref === 'a1');
    await f.sync();
    await f.sync();
    assert.deepEqual([t.state, ended.state], ['closed', 'closed']);
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await f.open({ chat: '个人助手', title: '起不来' });
    assert.equal(failed.state, 'failed');
    assert.deepEqual(f.notices(), [
      `${openedHeading('整理周报', ended.id)}：任务已完成。周报已发`,
      openedExited('修登录', t.id),
      `${openedHeading('起不来', failed.id)}：Agent 没能启动。启动失败，请在 Bridge 管理台查看原因`,
    ]);
  } finally {
    f.close();
  }
});
test('an opened topic whose turn ends without a reply tells the opening topic once, and a notice of how it stands later does not take its place', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    f.agent.status = 'working';
    Object.assign(f.agentOf(t), { status: 'idle', stateSeq: f.agentOf(t).stateSeq + 1 });
    await f.sync();
    await f.sync();
    await f.sync();
    // Its agent exits later: the opening topic hears that too, after the turn that ended without a reply.
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== t.agent);
    await f.sync();
    // The opening topic is in a group, whose agent may not read the conversations of other agents, so the notice names no command for that.
    assert.deepEqual(f.notices(), [
      `${openedHeading('修登录', t.id)}：Agent 结束了一轮，没有回复。`,
      openedExited('修登录', t.id),
    ]);
  } finally {
    f.close();
  }
});
test('an opened topic in another chat tells the opening topic only what happened, how its task stands and its id: not its title, the reason of its end, its last reply or why it could not start', async () => {
  const f = await openerFixture();
  try {
    // The opening topic is in the group 个人助手, and f.open opens topics in the owner's direct chat, whose words the group must not read.
    const done = await f.open({ title: '私下的事' });
    const dropped = await f.open({ title: '另一件私下的事' });
    const blocked = await f.open({ title: '卡住的事' });
    const gone = await f.open({ title: '退出的事' });
    f.agent.status = 'working';
    await f.says(done, 1, '所有者周五请假，已经替他发了邮件。');
    f.tasks.end(done.taskId!, 'achieved', '已经替所有者请好假');
    f.tasks.end(dropped.taskId!, 'dropped', '所有者说私事不用办了');
    await f.tasks.settled();
    Object.assign(f.agentOf(blocked), { status: 'blocked', stateSeq: 5 });
    await f.sync();
    await f.sync();
    f.rt.agents = f.rt.agents.filter((x) => x.ref !== gone.agent);
    await f.sync();
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await f.open({ title: '起不来的事' });
    assert.deepEqual(f.notices(), [
      `${elsewhereHeading(done.id)}：任务已完成。`,
      `${elsewhereHeading(dropped.id)}：任务已放弃。`,
      elsewhereBlocked(blocked.id),
      `${elsewhereHeading(gone.id)}：Agent 意外退出了，任务还没有结束。所有者在那个话题里再发一条消息，Bridge 会重新启动它。`,
      `${elsewhereHeading(failed.id)}：Agent 没能启动。`,
    ]);
    f.replies.length = 0;
    await f.free();
    assert.deepEqual(
      f.replies.map((r) => [r[2], r[3]]),
      [['om_1', notice('已把另一个聊天里开的话题的进展交给 Agent')]],
    );
  } finally {
    f.close();
  }
});
test('what an opened topic has to tell is logged and dropped when the opening topic ended or its task did, and nothing is started for it', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open();
    f.t.state = 'closed';
    f.tasks.end(t.taskId!, 'achieved', '好了');
    await f.tasks.settled();
    f.t.state = 'ready';
    f.tasks.end(f.t.taskId!, 'achieved', '做完了');
    f.tasks.reopen(t.taskId!, 'the owner wrote again');
    f.rt.calls.length = 0;
    Object.assign(f.agentOf(t), { status: 'blocked', stateSeq: 5 });
    await f.sync();
    await f.sync();
    assert.equal(f.t.handbacks, undefined);
    assert.deepEqual(f.progressLogs(), [
      ['info', `${f.t.agentName}：话题「修登录」的进展没有交给它：这个话题已经结束`],
      ['info', `${f.t.agentName}：话题「修登录」的进展没有交给它：这个话题的任务已经结束`],
    ]);
    assert.equal(f.rt.calls.filter((c) => c[0] === 'start').length, 0);
  } finally {
    f.close();
  }
});
test('norn task list shows the topics that the calling topic opened, with their chat, what their agent is doing and how their task stands; an agent without a topic is told it has none', async () => {
  const f = await openerFixture();
  try {
    const running = await f.open({ title: '修登录' });
    const waiting = await f.open({ title: '查日志', chat: '个人助手' });
    const done = await f.open({ title: '写周报' });
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await f.open({ title: '起不来' });
    delete f.fake.fail.launch;
    f.tasks.end(done.taskId!, 'achieved', '发了');
    f.store.data.topics.push({ ...running, id: 'other', state: 'closed', openedBy: 'someone-else' });
    Object.assign(f.agentOf(waiting), { status: 'blocked', stateSeq: 5 });
    await f.sync();
    assert.deepEqual(await f.api.call(f.m, 'list', { agent: 'a1' }), {
      topics: [
        { title: '修登录', topicId: running.id, chat: '私聊', status: '运行中', task: '进行中' },
        { title: '查日志', topicId: waiting.id, chat: '个人助手', status: '等待操作', task: '进行中' },
        { title: '写周报', topicId: done.id, chat: '私聊', status: '运行中', task: '已完成' },
        { title: '起不来', topicId: failed.id, chat: '私聊', status: '启动失败', task: '进行中' },
      ],
      earlier: 0,
    });
    await assert.rejects(f.api.call(f.m, 'list', { agent: 'zz' }), /不属于任何进行中的飞书话题.*没有开过/s);
  } finally {
    f.close();
  }
});
test('norn task targets lists the projects that open can name and the agent configurations that can start now, with machine, kind and description; a topic that a member opened sees only those open to members', async () => {
  const f = await openerFixture();
  try {
    f.store.data.agentConfigs[1].description = '评审合并请求';
    // A configuration for runs through the interface only is not a target, though its machine is online.
    f.store.data.agentConfigs.push({ ...routeConfig, id: 'c-api', name: '接口用', apiOnly: true });
    assert.deepEqual(await f.api.call(f.m, 'targets', { agent: 'a1' }), {
      projects: [
        { name: 'work', description: '' },
        { name: 'webapp', description: '示例应用' },
        { name: 'notes', description: '随手记' },
      ],
      configs: [
        { name: 'machine-b · Claude', machine: 'machine-b', kind: 'Claude', description: '' },
        { name: '评审用', machine: 'machine-b', kind: 'Codex', description: '评审合并请求' },
      ],
    });
    // An agent without a topic opens topics as the owner's.
    assert.equal((await f.api.call(f.m, 'targets', { agent: 'zz' })).configs.length, 2);
    f.t.opener = { id: 'ou_member', owner: false };
    f.store.data.agentConfigs[1].openToMembers = true;
    const forMember = await f.api.call(f.m, 'targets', { agent: 'a1' });
    assert.deepEqual(
      forMember.configs.map((c) => c.name),
      ['评审用'],
    );
    delete f.store.data.agentConfigs[1].openToMembers;
    assert.deepEqual((await f.api.call(f.m, 'targets', { agent: 'a1' })).configs, []);
  } finally {
    f.close();
  }
});
