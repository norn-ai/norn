import test from 'node:test';
import type { FakeRuntimes } from '../testing/fake-runtime.ts';
import type { Topic } from './contracts.ts';

import {
  allowed,
  assert,
  bash,
  replyOf,
  notice,
  openerFixture,
  otherApp,
  promptsOf,
  promptsTo,
  refOf,
  residentOpener,
  routeConfig,
  route,
  selfBindFixture,
  type TopicFixture,
  agentTasksOf,
  feishuLinksOf,
} from '../testing/fixtures.ts';
import { readScheduleCard } from '../testing/schedule-cards.ts';
test('norn task open in a group posts a root card that only names the topic and begins a topic of the binding with the prompt as its first message, without linking the calling pane, which may hold a topic itself', async () => {
  const f = await selfBindFixture();
  try {
    const held = f.store.data.topics.length;
    for (const pane of ['w2:p1', 'a1']) {
      const answer = await f.open({ agent: pane, prompt: '  把登录页的报错修掉，日志在 /tmp/a.log\n' });
      const t = f.store.data.topics.at(-1)!;
      assert.deepEqual(answer, {
        topicId: t.id,
        chat: '个人助手',
        title: '修登录问题',
        rootMessageId: t.rootId,
        // The agent of a topic hears how the new one goes; an agent outside any topic has nobody to tell.
        notifies: pane === 'a1',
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
      await f.settle();
      assert.notEqual(refOf(f, t), pane);
    }
    const root = ['a', 'oc_1', openedRoot('修登录问题', [{ fields: { 名称: '修登录问题' } }])];
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], readScheduleCard(p[2])]),
      [root, root],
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
    f.rt.calls.length = 0;
    // A caller in a topic that a member opened in a group where members open topics; its offspring runs as a configuration open to members,
    // like the member's own topics, and goes where the member could open one, such as the owner's direct chat.
    f.store.data.bindings.find((x) => x.id === caller.bindingId)!.access = 'members';
    caller.opener = { id: 'ou_member', name: '赵六', owner: false };
    f.store.data.agentConfigs[0].openToMembers = true;
    await f.open({ agent: 'a1', chat: '私聊', prompt: '把登录页的报错修掉' });
    const byMember = f.store.data.topics.at(-1)!;
    assert.deepEqual(byMember.opener, { id: 'ou_member', name: '赵六', owner: false });
    assert.equal(f.topics.openedByOwner(byMember), false);
    assert.equal(byMember.task?.content, '把登录页的报错修掉');
    await f.settle();
    assert.deepEqual(promptsOf(f), ['把登录页的报错修掉']);
    // A caller in a topic that the owner opened.
    caller.opener = { id: 'ou_user', owner: true };
    await f.open({ agent: 'a1' });
    const byOwner = f.store.data.topics.at(-1)!;
    assert.deepEqual(byOwner.opener, { id: 'ou_user', owner: true });
    assert.equal(f.topics.openedByOwner(byOwner), true);
    // A caller whose topic has no opener, and one that has no topic.
    delete caller.opener;
    await f.open({ agent: 'a1' });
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
    f.store.data.bindings.push({
      ...route,
      id: 'dm-other',
      name: '私聊',
      appId: otherApp.id,
      chatId: 'oc_dm_other',
      chatType: 'p2p',
      defaultProjectId: undefined,
    });
    const answer = await f.open({ agent: 'a1', chat: undefined, title: '长'.repeat(80) });
    assert.deepEqual([answer.chat, answer.title], ['私聊', '长'.repeat(59) + '…']);
    const cut = '长'.repeat(59) + '…';
    assert.deepEqual(
      f.posted.map((p) => [p[0], p[1], readScheduleCard(p[2]).body[0]]),
      [['a', 'oc_dm', { fields: { 名称: cut, 来自: caller.title } }]],
    );
    assert.equal(f.store.data.topics.at(-1)!.bindingId, 'dm');
    // An agent without a topic has no app to go by.
    await assert.rejects(f.open({ agent: 'w2:p1', chat: undefined }), /没有飞书话题.*--chat/s);
    f.store.data.bindings.push({ ...route, id: 'dm2', name: '私聊二', chatId: 'oc_dm2', chatType: 'p2p' });
    await assert.rejects(f.open({ agent: 'a1', chat: undefined }), /有 2 个单聊.*--chat/s);
    f.store.data.bindings = f.store.data.bindings.filter((b) => b.chatType !== 'p2p' || b.appId !== allowed.id);
    await assert.rejects(f.open({ agent: 'a1', chat: undefined }), /没有可用的单聊.*--chat/s);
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
    await assert.rejects(f.api.run(f.m, 'open', null), /请求内容无效/);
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
    const answer = await f.api.run(f.m, 'open', {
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
      ['dm', 'g', 'c-review', 'm', 'feat/add-login', { topic: f.t.id }, 'open'],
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
    f.rt.unowned.add('zz');
    const unheard = await f.api.run(f.m, 'open', {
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
      [{ agentConfig: '停用机器上的' }, /指定的 Agent 配置「停用机器上的」所在的机器已停用.*norn task targets/s],
      [{ agentConfig: '接口用' }, /Agent 配置「接口用」只给接口运行用，话题不能用它.*norn task targets/s],
      [{ chat: '评审群', agentConfig: 'machine-b · Claude' }, /这个群固定用 Agent 配置「评审用」/],
      [{ chat: '个人助手', project: 'webapp' }, /「个人助手」的话题都在项目「work」里.*--project/s],
      [{ project: 7 }, /需要 project/],
      [{ agentConfig: ' ' }, /需要 agentConfig/],
    ];
    for (const [request, error] of cases) await assert.rejects(f.open(request), error, JSON.stringify(request));
    // A topic that a member opened, in a group where members open topics, only gets a configuration that is open to members, like the
    // topics of the member.
    f.store.data.bindings.find((x) => x.id === f.t.bindingId)!.access = 'members';
    f.t.opener = { id: 'ou_member', name: '赵六', owner: false };
    await assert.rejects(f.open({ agentConfig: '评审用' }), /指定的 Agent 配置「评审用」没有对群成员开放/);
    assert.deepEqual(f.posted, []);
    assert.equal(f.store.data.topics.length, count);
  } finally {
    f.close();
  }
});
// What the root card of a topic that norn task open opened reads as, with body under its header.
const openedRoot = (name: string, body: object[]) => ({
  title: 'Agent 新开的话题',
  subtitle: undefined,
  template: 'wathet',
  summary: `Agent 新开的话题：${name}`,
  body,
});
test("the root card of a topic that norn task open opens in the owner's direct chat says who opened it, the project and the configuration that the request named, and holds what was handed over in a folded panel, cut to fit", async () => {
  const f = await openerFixture();
  try {
    await f.open({ project: 'webapp', agentConfig: '评审用' });
    assert.deepEqual(
      readScheduleCard(f.posted[0][2]),
      openedRoot('修登录', [
        { fields: { 名称: '修登录', 来自: f.t.title } },
        { fields: { 项目: 'webapp', 'Agent 配置': '评审用' } },
        { panel: '交接内容', task: '把登录页的报错修掉', open: false },
      ]),
    );
    // What the request leaves to routing is not decided yet, so the card does not say it.
    await f.open({ prompt: '长'.repeat(2000) });
    assert.deepEqual(readScheduleCard(f.posted[1][2]).body, [
      { fields: { 名称: '修登录', 来自: f.t.title } },
      { panel: '交接内容', task: '长'.repeat(999) + '…', open: false },
    ]);
    // An agent that works in no topic has nobody to name.
    f.rt.unowned.add('zz');
    await f.api.run(f.m, 'open', { agent: 'zz', chat: '私聊', title: '修登录', prompt: '**交接** <at id=all></at>' });
    assert.deepEqual(readScheduleCard(f.posted[2][2]).body, [
      { fields: { 名称: '修登录' } },
      { panel: '交接内容', task: '**交接** <at id=all></at>', open: false },
    ]);
  } finally {
    f.close();
  }
});
test('the root card of a topic that norn task open opens in a group shows its name only: nothing of the prompt, the opening topic, the project or the agent configuration', async () => {
  const f = await openerFixture();
  try {
    f.t.title = '私聊里说的裁员名单';
    await f.open({ chat: '个人助手', project: 'work', agentConfig: '评审用', prompt: '私下的交接内容' });
    const [, chatId, card] = f.posted[0];
    assert.equal(chatId, 'oc_1');
    assert.deepEqual(readScheduleCard(card), openedRoot('修登录', [{ fields: { 名称: '修登录' } }]));
    const json = JSON.stringify(card);
    for (const secret of ['私下的交接内容', '私聊里说的裁员名单', 'work', '评审用'])
      assert.ok(!json.includes(secret), secret);
  } finally {
    f.close();
  }
});
test('the root card of a topic that the resident agent opens names the resident as where it comes from', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题' });
    await f.settle();
    await f.api.run(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    assert.deepEqual(readScheduleCard(f.roots.at(-1)!).body[0], { fields: { 名称: '修登录', 来自: '常驻 Agent' } });
  } finally {
    f.close();
  }
});
// What the agent of the opening topic got as prompts, in one text: hand-offs that came together are in one prompt, so a test looks for the
// hand-off in the whole text.
const handedOver = (f: { rt: FakeRuntimes }) => promptsTo(f, 'a1').join('\n');
// How many times the text of a hand-off was given to the agent of the opening topic.
const timesHanded = (f: { rt: FakeRuntimes }, text: string) => handedOver(f).split(text).length - 1;
// The hand-off of the session that opened topic t: its title is named unless the opener may not read the chat of t.
const named = (t: Topic, words: string) => `[Bridge] 会话「${t.title}」（ID ${t.session ?? t.id}）${words}`;
const unnamed = (t: Topic, words: string) => `[Bridge] 会话（ID ${t.session ?? t.id}）${words}`;
const terminalWait = '停在终端里的确认上，在等人到终端里处理。';
type OpenerFixture = Awaited<ReturnType<typeof openerFixture>>;
// The agent of opened topic t waits for the owner in its terminal, as its runtime lists it in two polls in a row, which is what it takes for
// the wait to be sure.
async function blockInTerminal(f: OpenerFixture, t: Topic) {
  const agent = f.agentOf(refOf(f, t));
  f.rt.stream(agent.ref).emit({ type: 'stuck' });
  await f.commit();
  await f.commit();
}
// A person writes in the thread of the opening topic, whose agent is working on it from then on.
async function keepOpenerWorking(f: OpenerFixture) {
  await f.send({ messageId: 'om_busy', rootId: f.t.rootId, content: '再看一眼' });
  await f.settle();
  await keepWorking(f);
}
// The agent of the opening topic is in a turn, as its runtime lists it.
async function keepWorking(f: TopicFixture) {
  const agent = f.agentOf('a1');
  f.rt.stream(agent.ref).terminalTurn();
  await f.commit();
}
// The agent of the opening topic ends its turn, which has no reply of its own.
async function freeOpener(f: TopicFixture) {
  await keepWorking(f);
  f.endTurn('a1');
  // A turn without a reply is over once two polls in a row see it so.
  await f.commit();
  await f.commit();
}
// A week and a day later, the opening topic still being in use, the sweep of the topics closes the sessions of the opened ones, which did
// nothing for a week.
async function weekLater(f: OpenerFixture) {
  f.later(8 * 24 * 3600000);
  await f.send({ messageId: 'om_later', rootId: f.t.rootId, content: '还在吗' });
  await f.settle();
  await f.topics.lifecycle.sweep();
  await freeOpener(f);
}
test('when the task of an opened topic in the same chat ends, the opening topic gets how and why as a hand-off at once, into the turn its agent works on and without cutting it short; each end is told once', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    await keepOpenerWorking(f);
    f.rt.calls.length = 0;
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '登录页已修好' });
    await f.commit();
    const done = named(t, '报告了结果：已完成。登录页已修好');
    assert.equal(handedOver(f), done, 'at once, while the agent of the opening topic is busy');
    assert.deepEqual(
      f.rt.calls.filter((c) => c[0] === 'interrupt' || c[0] === 'close'),
      [],
      'the turn goes on',
    );
    await freeOpener(f);
    await f.commit();
    await f.tick();
    assert.equal(timesHanded(f, done), 1, 'told once');
  } finally {
    f.close();
  }
});
test('a task of an opened topic that was dropped is told to the opening topic as dropped, with the reason', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'dropped', reason: '所有者说不用了' });
    await f.commit();
    assert.equal(handedOver(f), named(t, '报告了结果：已放弃。所有者说不用了'));
  } finally {
    f.close();
  }
});
test('an opened topic whose agent waits in the terminal tells the opening topic once each time it waits', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    await blockInTerminal(f, t);
    await freeOpener(f);
    await f.commit();
    const wait = named(t, terminalWait);
    assert.equal(handedOver(f), wait);
    // It goes on and waits again, which is another wait to tell.
    const agent = f.agentOf(refOf(f, t));
    f.rt.stream(agent.ref).terminalTurn();
    await f.commit();
    await blockInTerminal(f, t);
    await freeOpener(f);
    assert.equal(timesHanded(f, wait), 2);
  } finally {
    f.close();
  }
});
test('an opened topic whose session closes tells the opening topic that it closed, and a topic whose task ended tells its end and then its close', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    const ended = await f.open({ chat: '个人助手', title: '整理周报' });
    await f.api.run(f.m, 'end', { agent: refOf(f, ended), outcome: 'achieved', reason: '周报已发' });
    await f.commit();
    await weekLater(f);
    assert.deepEqual([t.state, ended.state], ['closed', 'closed']);
    const told = handedOver(f);
    assert.equal(timesHanded(f, named(t, '已经结束。')), 1, told);
    assert.equal(timesHanded(f, named(ended, '报告了结果：已完成。周报已发')), 1, told);
    assert.equal(timesHanded(f, named(ended, '已经结束。')), 1, told);
    assert.ok(told.indexOf('周报已发') < told.indexOf(named(ended, '已经结束。')), 'the end comes before the close');
  } finally {
    f.close();
  }
});
test('an opening topic whose session closed and that opened again on a new session hears how the topic it opened goes', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    await f.sessions.close(f.t.session!);
    await f.settle();
    await f.send({ messageId: 'om_again', rootId: f.t.rootId, content: '接着来' });
    await f.settle();
    const opener = refOf(f, f.t);
    f.endTurn(opener);
    await f.commit();
    await f.commit();
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '登录页已修好' });
    await f.commit();
    assert.equal(promptsTo(f, opener).at(-1), named(t, '报告了结果：已完成。登录页已修好'));
  } finally {
    f.close();
  }
});
test('an opening topic whose session aged out opens again for how the topic it opened goes, and its agent gets it on its conversation', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '个人助手' });
    f.later(8 * 24 * 3600000);
    // The opened topic is still at work, and the opening one did nothing for a week.
    await f.send({ messageId: 'om_more', rootId: t.rootId, content: '还在修吗' });
    await f.settle();
    await f.topics.lifecycle.sweep();
    await f.settle();
    assert.deepEqual([f.t.state, t.state], ['closed', 'open']);
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '登录页已修好' });
    await f.commit();
    assert.equal(f.t.state, 'open');
    assert.deepEqual(promptsTo(f, refOf(f, f.t)), [named(t, '报告了结果：已完成。登录页已修好')]);
  } finally {
    f.close();
  }
});
test('how a topic that it opened in a chat it may not read goes reaches the agent of the opening topic, also when the session of that topic closed while that agent waited on a request, and the thread of the opening topic says nothing of the hand-over', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ title: '私下的事' });
    await keepOpenerWorking(f);
    // Nothing is typed into an agent that waits on a request, so what comes of the opened topic waits while its session closes.
    const opener = f.agentOf('a1').ref;
    f.rt.requests.a1 = [bash];
    f.rt.stream(opener).open(bash.id);
    await f.commit();
    f.rt.calls.length = 0;
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '已经替所有者请好假' });
    await f.commit();
    await f.sessions.close(t.session!);
    await f.settle();
    assert.equal(handedOver(f), '');
    f.replies.length = 0;
    f.rt.requests.a1 = [];
    f.rt.stream(opener).withdraw(bash.id);
    await f.commit();
    assert.ok(handedOver(f).includes(unnamed(t, '已经结束。')), handedOver(f));
    // The thread gets the reply of the turn and nothing about what was handed over.
    f.endTurn('a1', '看过了');
    await f.commit();
    assert.deepEqual(
      f.replies.filter((r) => r[1] === 'oc_1').map((r) => r[3]),
      [replyOf('看过了')],
    );
  } finally {
    f.close();
  }
});
test('an opened topic that cannot start tells the opening topic why, in the same chat; the thread of the opening topic says nothing of the hand-over, while the thread of the opened topic says that it could not start', async () => {
  const f = await openerFixture();
  try {
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await f.open({ chat: '个人助手', title: '起不来' });
    await f.commit();
    assert.equal(failed.state, 'failed');
    assert.equal(
      handedOver(f),
      named(failed, '没能处理交给它的输入：Agent 没能启动（启动失败，请在 Bridge 管理台查看原因）。'),
    );
    assert.deepEqual(
      f.replies.filter((r) => r[2] === f.t.rootId),
      [],
    );
    assert.deepEqual(
      f.replies.filter((r) => r[2] === failed.rootId).map((r) => r[3]),
      [notice('启动失败，请在 Bridge 管理台查看原因')],
    );
  } finally {
    f.close();
  }
});
test('an opened topic in a chat that the opening topic may not read tells it only what happened and the id: not the title, the reason of its end, or why it could not start', async () => {
  const f = await openerFixture();
  try {
    // The opening topic is in the group 个人助手, and f.open opens topics in the owner's direct chat, whose words the group must not read.
    const done = await f.open({ title: '私下的事' });
    const dropped = await f.open({ title: '另一件私下的事' });
    const blocked = await f.open({ title: '卡住的事' });
    await f.api.run(f.m, 'end', { agent: refOf(f, done), outcome: 'achieved', reason: '已经替所有者请好假' });
    await f.api.run(f.m, 'end', { agent: refOf(f, dropped), outcome: 'dropped', reason: '所有者说私事不用办了' });
    await f.commit();
    await blockInTerminal(f, blocked);
    await weekLater(f);
    f.fake.fail.launch = Error('启动参数错误');
    const failed = await f.open({ title: '起不来的事' });
    await freeOpener(f);
    const told = handedOver(f);
    const expected = [
      unnamed(done, '报告了结果：已完成。'),
      unnamed(dropped, '报告了结果：已放弃。'),
      unnamed(blocked, terminalWait),
      unnamed(done, '已经结束。'),
      unnamed(dropped, '已经结束。'),
      unnamed(blocked, '已经结束。'),
      unnamed(failed, '没能处理交给它的输入：Agent 没能启动。'),
    ];
    for (const text of expected) assert.equal(timesHanded(f, text), 1, `${text} is not in:\n${told}`);
    for (const secret of ['私下', '请好假', '私事', '卡住的事', '起不来的事', '启动参数', '管理台'])
      assert.ok(!told.includes(secret), `${secret} reached the group`);
  } finally {
    f.close();
  }
});
test('an opened topic in a group tells the opening topic of the owner direct chat in full, which may read every chat', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题' });
    await f.settle();
    f.store.data.bindings.push({ ...route, id: 'review', name: '评审群', chatId: 'oc_review' });
    f.endTurn('a1');
    await f.commit();
    await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: '修登录', prompt: '把登录页的报错修掉' });
    await f.settle();
    const t = f.store.data.topics.at(-1)!;
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '登录页已修好' });
    await freeOpener(f);
    assert.ok(handedOver(f).includes(named(t, '报告了结果：已完成。登录页已修好')), handedOver(f));
  } finally {
    f.close();
  }
});
test('an opened topic in another group, which the opening topic may not read either, tells the opening topic only what happened and the id', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ chat: '评审群', title: '评审里的事' });
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '评审里的结论' });
    await freeOpener(f);
    assert.ok(handedOver(f).includes(unnamed(t, '报告了结果：已完成。')), handedOver(f));
    assert.ok(!handedOver(f).includes('评审里'), 'nothing of the other group reached it');
  } finally {
    f.close();
  }
});
test('the agent of a background ask can open a topic, and the session of the ask gets how it goes, as the session of a topic does', async () => {
  const f = await openerFixture();
  try {
    const { topicId: ask } = await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    const answer = await f.api.run(f.m, 'open', {
      agent: 'a2',
      chat: '个人助手',
      title: '修登录',
      prompt: '把登录页的报错修掉',
    });
    const t = await f.asked();
    assert.deepEqual(answer, {
      topicId: t.id,
      chat: '个人助手',
      title: '修登录',
      rootMessageId: t.rootId,
      notifies: true,
    });
    assert.deepEqual(t.openedBy, { ask });
    assert.deepEqual(
      (await f.api.run(f.m, 'list', { agent: 'a2' })).topics.map((x) => x.topicId),
      [t.id],
    );
    await f.api.run(f.m, 'end', { agent: refOf(f, t), outcome: 'achieved', reason: '登录页已修好' });
    await f.commit();
    // The agent of the ask ends its turn, and what the opened topic told it while it was busy is handed to it.
    f.endTurn('a2', '已经开了话题去修');
    await f.commit();
    await f.commit();
    assert.ok(
      promptsTo(f, 'a2').join('\n').includes(named(t, '报告了结果：已完成。登录页已修好')),
      promptsTo(f, 'a2').join('\n'),
    );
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
    f.tasks.end(f.store.links.idFor(done.id)!, 'achieved', '发了');
    f.store.data.topics.push({ ...running, id: 'other', state: 'closed', openedBy: { topic: 'someone-else' } });
    await blockInTerminal(f, waiting);
    assert.deepEqual(await f.api.run(f.m, 'list', { agent: 'a1' }), {
      topics: [
        { title: '修登录', topicId: running.id, chat: '私聊', status: '运行中', task: '进行中' },
        { title: '查日志', topicId: waiting.id, chat: '个人助手', status: '等待操作', task: '进行中' },
        { title: '写周报', topicId: done.id, chat: '私聊', status: '运行中', task: '已完成' },
        { title: '起不来', topicId: failed.id, chat: '私聊', status: '启动失败', task: '进行中' },
      ],
      earlier: 0,
    });
    f.rt.unowned.add('zz');
    await assert.rejects(f.api.run(f.m, 'list', { agent: 'zz' }), /不属于 Bridge 的任何会话/);
  } finally {
    f.close();
  }
});
test('norn task list gives each topic the link that opens it in Feishu', async () => {
  const f = await openerFixture();
  try {
    const t = await f.open({ title: '修登录' });
    f.store.data.apps = [{ ...f.deps.app(t.appId), domain: 'feishu' }];
    const links = feishuLinksOf(f, async () => ({ thread_id: 'omt_1' }));
    const api = agentTasksOf(
      f,
      async () => {
        throw Error('list posts nothing');
      },
      { links },
    );
    const chat = encodeURIComponent(t.chatId);
    assert.equal(
      (await api.run(f.m, 'list', { agent: 'a1' })).topics[0].url,
      `https://applink.feishu.cn/client/thread/open?open_chat_id=${chat}&open_thread_id=omt_1&openchatid=${chat}&openthreadid=omt_1&thread_position=-1`,
    );
  } finally {
    f.close();
  }
});
test('norn task list of a background ask shows the topics that it opened, and neither those of the topic that asked it nor one that a run of an automation task opened', async () => {
  const f = await openerFixture();
  try {
    await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    const byAsk = await f.open({ agent: 'a2', title: '查日志' });
    const byTopic = await f.open({ title: '修登录' });
    f.store.data.topics.push(
      { ...byAsk, id: 'of another ask', openedBy: { ask: 'someone-else' } },
      { ...byAsk, id: 'of a run', openedBy: { schedule: 's', run: 1 } },
    );
    const listed = async (agent: string) => {
      const { topics, earlier } = await f.api.run(f.m, 'list', { agent });
      return { topics: topics.map((t) => [t.title, t.topicId]), earlier };
    };
    assert.deepEqual(await listed('a2'), { topics: [['查日志', byAsk.id]], earlier: 0 });
    assert.deepEqual(await listed('a1'), { topics: [['修登录', byTopic.id]], earlier: 0 });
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
    assert.deepEqual(await f.api.run(f.m, 'targets', { agent: 'a1' }), {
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
    f.rt.unowned.add('zz');
    assert.equal((await f.api.run(f.m, 'targets', { agent: 'zz' })).configs.length, 2);
    f.t.opener = { id: 'ou_member', owner: false };
    f.store.data.agentConfigs[1].openToMembers = true;
    const forMember = await f.api.run(f.m, 'targets', { agent: 'a1' });
    assert.deepEqual(
      forMember.configs.map((c) => c.name),
      ['评审用'],
    );
    delete f.store.data.agentConfigs[1].openToMembers;
    assert.deepEqual((await f.api.run(f.m, 'targets', { agent: 'a1' })).configs, []);
  } finally {
    f.close();
  }
});
// Whether the agent may open a topic for a member goes by the turn: a turn that took a member's message is on that member's behalf, and so
// is every turn of a topic that a member opened. What it opens is that member's topic, which it may open only where members open topics: the
// group of the agent and the group that the topic would go to must both let members open topics (members); the owner's direct chat, from
// such a group, takes it as well. A member may not have the agent start a new agent from a group where the member could not open a topic,
// nor in one.
const fromMember = { senderId: 'ou_member', senderName: '赵六' };
const openRefusal = (chat: string) =>
  new RegExp(
    `^Error: 群「${chat}」只有所有者能开新话题，这次是替群成员开的（群成员开的话题、或者这一轮里有群成员的消息），所以不能开$`,
  );
test("a turn that took a member's message may not open a topic in a group where members cannot open topics, whichever group it is in, and may in the owner's direct chat; the owner's own turn may open one anywhere", async () => {
  const f = await openerFixture();
  try {
    const own = f.store.data.bindings.find((x) => x.id === f.t.bindingId)!,
      review = f.store.data.bindings.find((x) => x.id === 'review')!;
    own.access = 'members';
    review.access = 'replies';
    const count = f.store.data.topics.length;
    await f.send({ ...fromMember, messageId: 'om_m1', rootId: f.t.rootId, content: '去评审群开个话题评审一下' });
    await f.settle();
    await assert.rejects(f.open({ chat: review.name }), openRefusal(review.name));
    delete review.access;
    await assert.rejects(f.open({ chat: review.name }), openRefusal(review.name));
    await assert.rejects(
      f.api.run(f.m, 'ask', { agent: 'a1', chat: review.name, title: '评审', text: '请评审一下' }),
      /^Error: 群成员开的话题、或者这一轮里有群成员的消息时，不能向别的聊天提请求$/,
    );
    assert.deepEqual([f.posted, f.store.data.topics.length], [[], count]);
    const inDirectChat = await f.open();
    assert.deepEqual(inDirectChat.opener, { id: 'ou_member', name: '赵六', owner: false });
    f.endTurn('a1');
    await f.commit();
    await f.send({ messageId: 'om_o1', rootId: f.t.rootId, content: '去评审群开个话题评审一下' });
    await f.settle();
    review.access = 'replies';
    const byOwner = await f.open({ chat: review.name });
    assert.deepEqual(byOwner.opener, f.t.opener);
    assert.equal(f.store.data.topics.length, count + 2);
  } finally {
    f.close();
  }
});
test("in a group where only the owner opens topics, a turn that took a member's message may open no topic, neither in that group nor in the owner's direct chat; the owner's own turn may", async () => {
  const f = await openerFixture();
  try {
    const own = f.store.data.bindings.find((x) => x.id === f.t.bindingId)!;
    own.access = 'replies';
    const count = f.store.data.topics.length;
    await f.send({ ...fromMember, messageId: 'om_m1', rootId: f.t.rootId, content: '另开个话题修登录' });
    await f.settle();
    await assert.rejects(f.open({ chat: own.name }), openRefusal(own.name));
    await assert.rejects(f.open(), openRefusal(own.name));
    assert.deepEqual([f.posted, f.store.data.topics.length], [[], count]);
    f.endTurn('a1');
    await f.commit();
    await f.send({ messageId: 'om_o1', rootId: f.t.rootId, content: '另开个话题修登录' });
    await f.settle();
    const opened = await f.open();
    assert.deepEqual(opened.opener, f.t.opener);
  } finally {
    f.close();
  }
});
test("the agent of a topic that a member opened in a group where only the owner may @ the bot, before the group changed, may open no topic, neither there nor in the owner's direct chat", async () => {
  const f = await openerFixture();
  try {
    f.t.opener = { id: 'ou_member', name: '赵六', owner: false };
    const own = f.store.data.bindings.find((x) => x.id === f.t.bindingId)!;
    await assert.rejects(f.open({ chat: own.name }), openRefusal(own.name));
    await assert.rejects(f.open(), openRefusal(own.name));
    assert.deepEqual(f.posted, []);
  } finally {
    f.close();
  }
});
test("in a group where every member may open topics, a turn of the owner's topic that took a member's message opens a topic of that member, which runs only as a configuration open to members", async () => {
  const f = await openerFixture();
  try {
    f.store.data.bindings.find((x) => x.id === f.t.bindingId)!.access = 'members';
    await f.send({ ...fromMember, messageId: 'om_m1', rootId: f.t.rootId, content: '另开个话题修登录' });
    await f.settle();
    const opened = await f.open();
    assert.deepEqual(opened.opener, { id: 'ou_member', name: '赵六', owner: false });
    assert.equal(opened.state, 'failed');
    assert.equal(opened.error, '所有者还没有开放给成员使用的 Agent 配置');
  } finally {
    f.close();
  }
});
