import test from 'node:test';
import { assert, bash, promptsOf, replyOf, type Card } from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';
import { topicConsumer } from './topics.ts';
import type { Topic } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';

// The owner quits an agent that a topic adopted, opens the same conversation again in a terminal and adopts it again in the same chat: the
// topic goes on, and what came for it meanwhile reaches the agent once (see readoptFixture). Nothing of it goes to any other topic.

const minutes = (n: number) => n * 60000;

type Fixture = Awaited<ReturnType<typeof readoptFixture>>;
const words = (cards: (Card | object)[]) => JSON.stringify(cards);
// The text of a notice.
const textOf = (card: object) =>
  (card as { body: { elements: { text: { content: string } }[] } }).body.elements[0].text.content;
// The owner opens the conversation again in a terminal, as agent ref: the terminal shows latest as the last reply. One more, 终端里说的, comes
// between the picker of an /adopt and the choice, which is what this returns, and the machine cannot say whether more is missing. An attach
// publishes what came after the reference that it is given, which the picker named before that reply and the list names after it.
function replyAfterPicker(f: Fixture, ref: string, latest: string) {
  f.rt.replies[ref] = [{ seq: 1, text: latest }];
  f.start(ref, { replySeq: 1 });
  const runtime = f.rt.of('m');
  const { processes } = f.rt;
  const attach = runtime.attach.bind(runtime);
  let listed = 0;
  f.rt.processes = async (m) => {
    const result = await processes(m);
    listed++;
    for (const a of result.agents) {
      if (a.attached || a.ref !== ref) continue;
      a.instance = 'stable';
      if (listed > 1) a.ref = ref + ' after the choice';
    }
    return result;
  };
  runtime.attach = async (attached, id) => {
    const taken = await attach(attached.split(' ')[0], id);
    if (attached === ref) f.rt.log('m').emit(taken.process, { type: 'reply', text: '终端里说的' });
    return { ...taken, repliesIncomplete: true };
  };
  return { instance: 'stable' };
}
// The requests that show how a turn goes under the message that it answers.
const cotRequests = (f: Fixture) => f.feishu().filter((sent) => 'url' in sent);

test('/adopt of a conversation whose topic ended goes on in that topic: its id and its thread stay, and the thread of /adopt only says so with a link that opens it', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  assert.equal(old.state, 'closed');
  const before = { id: old.id, rootId: old.rootId, title: old.title, task: f.store.links.idFor(old.id) };
  f.start('w2:p7');
  f.replies.length = 0;
  f.updated.length = 0;
  const root = await f.adopt('私聊', 'w2:p7');

  const now = f.holding('w2:p7');
  assert.deepEqual({ id: now.id, rootId: now.rootId, title: now.title, task: f.store.links.idFor(now.id) }, before);
  assert.deepEqual([now.state, now.endedAt, f.openTopics()], ['open', undefined, [old.id]]);
  // The picker is the only message in the thread of the command, and says where the conversation goes on.
  assert.equal(f.inThread(root).length, 1);
  const picker = words(
    f.updated.filter(([, id]) => id === f.store.data.topics.find((x) => x.rootId === root)!.adopted!.picker),
  );
  assert.ok(picker.includes('已接回原来的话题') && picker.includes('https://topics.example/' + old.rootId), picker);
  assert.ok(words(f.inThread(old.rootId)).includes('已接管 machine-b 上的'));

  f.replies.length = 0;
  await f.say('私聊', '继续', { rootId: old.rootId });
  assert.deepEqual(f.prompts('w2:p7'), ['继续']);
  f.endTurn('w2:p7', '好的');
  await f.commit();
  assert.deepEqual(f.inThread(old.rootId), [replyOf('好的').card]);
});

test('the topic goes on also after /release, and what was written in its thread in between is not given to the agent, as /release said', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  await f.release(old, 'w2:p1', 'w2:p2');
  await f.say('私聊', '放开以后写的', { rootId: old.rootId });
  await f.adopt('私聊', 'w2:p2');
  assert.equal(f.holding('w2:p2').id, old.id);
  assert.equal(f.times('放开以后写的'), 0);
  await f.say('私聊', '接着做', { rootId: old.rootId });
  assert.equal(f.times('接着做'), 1);
});

test('a topic that goes on hears only that its agent was taken over: nothing that the agent said before, which may have been said in another chat', async (t) => {
  const f = await readoptFixture(t);
  const inGroup = await f.ended('评审群');
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  const direct = f.holding('w2:p7');
  await f.say('私聊', '只问你', { rootId: direct.rootId });
  f.endTurn('w2:p7', '只给所有者的回复');
  await f.quit('w2:p7');
  assert.ok(words(f.inThread(direct.rootId)).includes('只给所有者的回复'));

  const choice = replyAfterPicker(f, 'w2:p8', '只给所有者的回复');
  f.replies.length = 0;
  await f.adopt('评审群', 'w2:p8', 'm', choice);
  assert.equal(f.holding('w2:p8').id, inGroup.id);
  assert.equal(f.inThread(inGroup.rootId).length, 1);
  const said = words(f.inThread(inGroup.rootId));
  assert.ok(said.includes('已接管 machine-b 上的') && !said.includes('最近一条回复'), said);
  assert.ok(
    !JSON.stringify(f.replies).includes('只给所有者的回复') && !JSON.stringify(f.replies).includes('终端里说的'),
  );
});

test('a new topic in a group hears only that its agent was taken over, by /adopt and by norn task bind alike: what the agent said before may have been said in the direct chat', async (t) => {
  for (const way of ['/adopt', 'norn task bind']) {
    const f = await readoptFixture(t);
    const inGroup = await f.ended('评审群');
    f.start('w2:p7');
    await f.adopt('私聊', 'w2:p7');
    const direct = f.holding('w2:p7');
    // As an earlier release left them: both topics hold one task, whose replies go to the later one.
    f.store.links.link(direct.id, f.topics.task(inGroup));
    await f.say('私聊', '只问你', { rootId: direct.rootId });
    f.endTurn('w2:p7', 'PRIVATE');
    await f.quit('w2:p7');
    assert.ok(words(f.inThread(direct.rootId)).includes('PRIVATE'), way);

    f.replies.length = 0;
    if (way === '/adopt') await f.adopt('评审群', 'w2:p8', 'm', replyAfterPicker(f, 'w2:p8', 'PRIVATE'));
    else {
      f.rt.replies['w2:p8'] = [{ seq: 1, text: 'PRIVATE' }];
      f.start('w2:p8', { replySeq: 1 });
      await f.api.run(f.m, 'bind', { agent: 'w2:p8', chat: '评审群', title: '继续重构' });
      await f.settle();
    }
    const now = f.holding('w2:p8');
    assert.ok(now.bindingId === inGroup.bindingId && now.id !== inGroup.id, way);
    const said = words(f.inThread(now.rootId));
    assert.ok(said.includes('已接管 machine-b 上的') && !said.includes('最近一条回复'), said);
    for (const text of ['PRIVATE', '终端里说的', '可能没有补上'])
      assert.ok(!JSON.stringify(f.replies).includes(text), `${way}: ${text}`);

    // From now on the thread gets what the agent says.
    f.replies.length = 0;
    await f.say('评审群', '继续', { rootId: now.rootId, mentionedBot: true });
    f.endTurn('w2:p8', '好的');
    await f.commit();
    assert.deepEqual(f.inThread(now.rootId), [replyOf('好的').card], way);
  }
});

test('a new topic in the direct chat still gets what the agent said last, and what came between the picker and the choice', async (t) => {
  const f = await readoptFixture(t);
  const root = await f.adopt('私聊', 'w2:p8', 'm', replyAfterPicker(f, 'w2:p8', '之前的回复'));
  await f.commit();
  const said = words(f.inThread(root));
  for (const text of ['最近一条回复', '之前的回复', '终端里说的', '可能没有补上']) assert.ok(said.includes(text), text);
});

test('norn task bind of a conversation whose topic in that chat ended goes on in it: it answers with that topic and posts no root', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  f.start('w2:p7');
  const answer = await f.api.run(f.m, 'bind', { agent: 'w2:p7', chat: '私聊', title: '新的标题' });
  await f.settle();
  assert.deepEqual(answer, { topicId: old.id, chat: '私聊', title: old.title, rootMessageId: old.rootId });
  assert.deepEqual([f.posted, f.holding('w2:p7').id, old.state], [[], old.id, 'open']);
});

test('another chat, another conversation, another kind of agent and another machine each get a topic of their own', async (t) => {
  const f = await readoptFixture(t);
  f.store.data.machines.push({ id: 'm2', name: 'machine-a', enabled: true } as Machine);
  f.rt.hosts.m2 = { agents: [], replies: {}, toolCalls: {}, requests: {} };
  const old = await f.ended('私聊');
  f.start('w2:p2');
  f.start('w2:p3', { session: 's-other' });
  f.start('w2:p4', { kind: 'codex' });
  f.start('w2:p5', { machine: 'm2' });
  for (const [name, ref, machine] of [
    ['评审群', 'w2:p2'],
    ['私聊', 'w2:p3'],
    ['私聊', 'w2:p4'],
    ['私聊', 'w2:p5', 'm2'],
  ]) {
    const root = await f.adopt(name, ref, machine);
    assert.equal(f.holding(ref, machine).rootId, root, ref);
  }
  assert.equal(old.state, 'closed');
});

test('while the first process of a conversation lives, a second one gets a topic of its own, and what comes for the first topic stays there', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const first = f.holding('w2:p1');
  f.start('w2:p7');
  const root = await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').rootId, root);
  assert.equal(f.holding('w2:p1').id, first.id);
  assert.equal(await f.hand(first.id, 'r1', '给第一份的结果'), true);
  assert.deepEqual([f.prompts('w2:p1'), f.prompts('w2:p7')], [['给第一份的结果'], []]);
});

test('a topic whose root message was withdrawn does not go on: the conversation gets a new topic with the same task, and what waited for the old one stays there', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  const task = f.topics.task(old);
  await f.hand(old.id, 'r1', '等着的结果');
  f.thread.withdrawn.push(old.rootId);
  f.start('w2:p7');
  const root = await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').rootId, root);
  assert.deepEqual([old.state, f.topics.task(f.holding('w2:p7')), f.times('等着的结果')], ['closed', task, 0]);
});

test('a chat that was unbound and bound again has no topic to go on in', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('评审群');
  const bound = { ...f.chat('评审群'), id: 'review-again' };
  f.store.data.bindings = f.store.data.bindings.filter((b) => b.name !== '评审群');
  await f.topics.lifecycle.unbind('review');
  f.store.data.bindings.push(bound);
  f.start('w2:p7');
  const root = await f.adopt('评审群', 'w2:p7');
  assert.equal(f.holding('w2:p7').rootId, root);
  assert.equal(f.topic(old.id), undefined);
});

test('what comes for an ended topic reaches the agent once when it is adopted again: before, during and after the takeover, across restarts and when it is handed over twice', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  assert.equal(await f.hand(old.id, 'r1', '结果一'), true);
  await f.restartAsks();
  assert.equal(await f.hand(old.id, 'r1', '结果一'), true);
  await f.hand(old.id, 'r2', '结果二');
  await f.restartAsks();
  f.start('w2:p7');
  let during: Promise<boolean> | undefined;
  f.rt.on.claim = (params, own) => {
    during = f.topics.handOff({ external: topicConsumer(old.id) }, { id: 'r3', text: '结果三' });
    return own(params);
  };
  await f.adopt('私聊', 'w2:p7');
  assert.equal(await during, true);
  await f.settle();
  assert.equal(f.holding('w2:p7').id, old.id);
  await f.hand(old.id, 'r4', '结果四');
  f.endTurn('w2:p7');
  await f.commit();
  await f.restartAsks();
  for (const [input, text] of [
    ['r1', '结果一'],
    ['r2', '结果二'],
    ['r3', '结果三'],
    ['r4', '结果四'],
  ]) {
    await f.hand(old.id, input, text);
    assert.equal(f.times(text), 1, text);
  }
  // All of it went to the agent that runs now.
  assert.equal(promptsOf(f).length, f.prompts('w2:p7').length);
});

// The next look at the sessions that a topic had, those that ended among them, fails once.
function failNextLook(f: Fixture) {
  const sessions = f.sessions;
  const list = sessions.list.bind(sessions);
  let failed = false;
  sessions.list = async (filter) => {
    if (failed || !filter?.labels?.topic || filter.open) return list(filter);
    failed = true;
    throw Error('database is locked');
  };
  return () => failed;
}

for (const then of ['the next tick', 'a restart', 'the same result handed over again']) {
  test(`a result whose check against the earlier sessions failed as it came reaches the agent once, after ${then}`, async (t) => {
    const f = await readoptFixture(t);
    const old = await f.ended('私聊');
    f.start('w2:p7');
    await f.adopt('私聊', 'w2:p7');
    const failed = failNextLook(f);
    assert.equal(await f.hand(old.id, 'r1', '查询失败时来的结果'), true);
    assert.ok(failed());
    if (then === 'the next tick') await f.tick();
    else if (then === 'a restart') await f.restartAsks();
    else await f.hand(old.id, 'r1', '查询失败时来的结果');
    assert.equal(f.times('查询失败时来的结果'), 1);

    await f.hand(old.id, 'r1', '查询失败时来的结果');
    await f.restartAsks();
    await f.tick();
    f.endTurn('w2:p7');
    await f.commit();
    assert.equal(f.times('查询失败时来的结果'), 1);
  });
}

test('the reply of what the agent asked in another chat reaches it once, though the check failed as the topic read the reply', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const question = { chat: '个人助手', title: '查日志', text: '看看昨晚的日志' };
  await f.api.run(f.m, 'ask', { agent: 'w2:p1', ...question });
  await f.settle();
  const failed = failNextLook(f);
  f.endTurn('a2', '日志里没有报错');
  await f.commit();
  assert.ok(failed());
  await f.tick();
  assert.equal(f.times('日志里没有报错'), 1);
  await f.restartAsks();
  await f.tick();
  assert.equal(f.times('日志里没有报错'), 1);
});

test('the task of a schedule whose check failed is not refused, since the agent gets it, once', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const failed = failNextLook(f);
  // A rejection makes the schedule report the run as failed.
  await f.topics.promptRun(f.holding('w2:p1'), { messageId: 'om_card', content: '写周报' });
  assert.ok(failed());
  await f.tick();
  await f.tick();
  assert.equal(f.times('写周报'), 1);
});

test('a result whose check failed while its topic had ended waits there, and reaches the agent once it is adopted again', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  const failed = failNextLook(f);
  assert.equal(await f.hand(old.id, 'r1', '查询失败时来的结果'), true);
  assert.ok(failed());
  await f.restartAsks();
  // The check fails once more as the topic is about to give the result.
  f.start('w2:p7');
  const failedAgain = failNextLook(f);
  await f.adopt('私聊', 'w2:p7');
  assert.ok(failedAgain());
  await f.tick();
  await f.tick();
  assert.equal(f.times('查询失败时来的结果'), 1);
});

test('a result that the agent took before is not given again when it is handed over once more and its check fails', async (t) => {
  for (const ended of [false, true]) {
    const f = await readoptFixture(t);
    f.start('w2:p1');
    await f.adopt('私聊', 'w2:p1');
    const old = f.holding('w2:p1');
    await f.hand(old.id, 'r1', '已经看过的结果');
    f.endTurn('w2:p1');
    await f.commit();
    await f.quit('w2:p1');
    f.start('w2:p7');
    if (!ended) await f.adopt('私聊', 'w2:p7');
    const failed = failNextLook(f);
    await f.hand(old.id, 'r1', '已经看过的结果');
    assert.ok(failed());
    if (ended) await f.adopt('私聊', 'w2:p7');
    await f.tick();
    assert.equal(f.holding('w2:p7').id, old.id);
    assert.equal(f.times('已经看过的结果'), 1);
  }
});

test('what an agent took before it quit is not given again when it is handed over once more after the exit', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  await f.hand(old.id, 'r1', '已经看过的结果');
  f.endTurn('w2:p1');
  await f.commit();
  await f.quit('w2:p1');
  await f.hand(old.id, 'r1', '已经看过的结果');
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.times('已经看过的结果'), 1);
});

test('what an agent took in any of the sessions that its topic had is not given again when it is handed over once more', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  await f.hand(old.id, 'r1', '第一个会话看过的');
  // An agent that waits on a request takes nothing until it is answered, so the second result reaches only the next one.
  f.rt.requests['w2:p1'] = [bash];
  f.rt.stream('w2:p1').open(bash.id as number);
  await f.commit();
  await f.hand(old.id, 'r2', '第二个会话看过的');
  await f.quit('w2:p1');
  const again = async () => {
    await f.hand(old.id, 'r1', '第一个会话看过的');
    await f.hand(old.id, 'r2', '第二个会话看过的');
  };
  for (const ref of ['w2:p7', 'w2:p8']) {
    await again();
    f.start(ref);
    await f.adopt('私聊', ref);
    await again();
    await f.restartAsks();
    f.endTurn(ref);
    await f.quit(ref);
  }
  assert.deepEqual([f.times('第一个会话看过的'), f.times('第二个会话看过的')], [1, 1]);
});

const crashes = ['as the conversation is adopted again', 'as it comes'].flatMap((given) =>
  ['before the session has it', 'once the agent has it'].flatMap((when) =>
    ['goes on', 'quits before the restart', 'quits after the restart'].map((agent) => ({ given, when, agent })),
  ),
);
for (const { given, when, agent } of crashes) {
  test(`a message of the thread that the topic gives its session ${given} reaches the agent once when the control plane stops ${when} and the agent ${agent}`, async (t) => {
    const f = await readoptFixture(t);
    const old = await f.ended('私聊');
    f.start('w2:p7');
    const write = () => f.say('私聊', '所有者写的', { rootId: old.rootId });
    const bind = () => f.api.run(f.m, 'bind', { agent: 'w2:p7', chat: '私聊', title: '接着做' });
    await (given === 'as it comes' ? bind() : write());
    await f.settle();
    // The session has the message or not, and the topic never hears of it, as in a control plane that is killed then.
    const { sessions } = f;
    const send = sessions.send.bind(sessions);
    const stopped = new Promise<void>((begun) => {
      sessions.send = async (...args) => {
        if (when === 'once the agent has it') {
          await send(...args);
          // The machine has said that the agent took it.
          const took = async () => (await sessions.get(args[0])).turn?.confirmed?.includes(args[1].id);
          while (!(await took())) await f.runtimes.commit(f.m);
        }
        begun();
        return new Promise(() => {});
      };
    });
    void (given === 'as it comes' ? write() : bind());
    await stopped;
    const quits = async () => {
      f.rt.stream('w2:p7').exit();
      await f.runtimes.commit(f.m);
    };
    await f.runtimes.commit(f.m);
    if (agent === 'quits before the restart') await quits();
    await f.restartAsks();
    if (agent === 'quits after the restart') await quits();
    await f.settle();
    if (agent !== 'goes on') {
      f.start('w2:p8');
      await f.adopt('私聊', 'w2:p8');
      assert.equal(f.holding('w2:p8').id, old.id);
    }
    assert.equal(f.times('所有者写的'), 1);
  });
}

test('what waited in the session as the agent quit, a message of the thread and a result, reaches the agent once it is adopted again', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  // An agent that waits on a request takes nothing until it is answered.
  f.rt.requests['w2:p1'] = [bash];
  f.rt.stream('w2:p1').open(bash.id as number);
  await f.commit();
  const message = await f.say('私聊', '排着的消息', { rootId: old.rootId });
  await f.hand(old.id, 'r1', '排着的结果');
  assert.deepEqual([f.times('排着的消息'), f.times('排着的结果')], [0, 0]);
  await f.quit('w2:p1');
  await f.restartAsks();
  f.start('w2:p7');
  const shown = cotRequests(f).length;
  await f.adopt('私聊', 'w2:p7');
  assert.deepEqual([f.times('排着的消息'), f.times('排着的结果')], [1, 1]);
  // The turn that takes the message shows how it goes under it, as for any message of the thread.
  assert.ok(JSON.stringify(cotRequests(f).slice(shown)).includes(message));
});

test('of several topics of a conversation that ended before this release the last one goes on, and what comes for an earlier one stays there, which the owner hears', async (t) => {
  const f = await readoptFixture(t);
  const newest = await f.ended('私聊');
  // Each adoption used to open a topic of its own, so the records hold several of one conversation.
  const older = ['old-1', 'old-2'].map((id, i): Topic => ({
    ...structuredClone(newest),
    id,
    rootId: 'om_' + id,
    session: 'gone-' + id,
    createdAt: newest.createdAt - minutes(60 * (i + 1)),
    endedAt: newest.endedAt! - minutes(60 * (i + 1)),
  }));
  f.store.data.topics.push(...older);
  f.store.save();
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').id, newest.id);
  await f.hand('old-1', 'r1', '给最早的结果');
  await f.restartAsks();
  await f.hand('old-1', 'r1', '给最早的结果');
  await f.hand(newest.id, 'r3', '给现在的结果');
  assert.deepEqual(f.prompts('w2:p7'), ['给现在的结果']);

  f.replies.length = 0;
  await f.waitAndTick();
  await f.waitAndTick();
  assert.deepEqual(f.inThread('om_old-1').map(textOf), [
    '有 1 条发给 Agent 的内容没有投递，以后也不会投递：这个话题不会再被接回。需要这些内容时，请在接管这段对话的话题里让 Agent 重新查看。',
  ]);
  // It will never be given, so the owner hears of what comes after that as well.
  await f.hand('old-1', 'r4', '又一个结果');
  await f.restartAsks();
  await f.waitAndTick();
  await f.waitAndTick();
  assert.equal(f.inThread('om_old-1').length, 2);
  assert.deepEqual([f.inThread('om_old-2').length, f.prompts('w2:p7').length], [0, 1]);
});

test('what an ended topic follows in another session waits for it, and is never given in the other chats where its conversation is open: the reply of what it asked, and the report of what it delegated', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  const old = f.holding('w2:p1');
  const { topicId: asked } = await f.api.run(f.m, 'ask', {
    agent: 'w2:p1',
    chat: '个人助手',
    title: '查日志',
    text: '看看昨晚的日志',
  });
  await f.settle();
  await f.api.run(f.m, 'delegate', { agent: 'w2:p1', title: '修登录', text: '把登录修好' });
  await f.settle();
  await f.quit('w2:p1');
  // The conversation is open twice, in the direct chat, whose topic may read the group, and in a third chat.
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  f.start('w2:p8');
  await f.adopt('个人助手', 'w2:p8');
  f.endTurn('a2', '日志里没有报错');
  await f.commit();
  await f.api.run(f.m, 'end', { agent: 'a3', outcome: 'achieved', reason: '登录修好了' });
  f.endTurn('a3', '合并了');
  await f.commit();
  await f.restartAsks();
  assert.deepEqual([f.times('日志里没有报错'), f.times('登录修好了')], [0, 0]);
  // What the agent in the direct chat asks the same topic is answered there, once, over a restart and after it was adopted again.
  await f.api.run(f.m, 'continue', { agent: 'w2:p7', topic: asked, text: '再看今天的' });
  await f.settle();
  f.endTurn('a2', '今天的也没有报错');
  await f.commit();
  f.endTurn('w2:p7');
  await f.quit('w2:p7');
  await f.restartAsks();
  f.start('w2:p9');
  await f.adopt('私聊', 'w2:p9');
  assert.deepEqual([f.times('今天的也没有报错'), f.prompts('w2:p9')], [1, []]);

  f.start('w2:p6');
  await f.adopt('评审群', 'w2:p6');
  await f.restartAsks();
  assert.equal(f.holding('w2:p6').id, old.id);
  const got = f.prompts('w2:p6').join('\n');
  for (const text of ['日志里没有报错', '登录修好了']) assert.deepEqual([f.times(text), got.includes(text)], [1, true]);
});

test('the report of work that went on in the background waits for an ended topic too', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  await f.api.run(f.m, 'ask', { agent: 'w2:p1', title: '跑测试', text: '跑一遍测试' });
  await f.settle();
  const log = f.rt.log('m');
  log.emit('a2', { type: 'turn.ended', input: log.turnInput('a2'), turnId: 'turn-1', backgroundPending: true });
  await f.commit();
  await f.quit('w2:p1');
  log.emit('a2', { type: 'turn.started', turnId: 'turn-2', continuesTurnId: 'turn-1' });
  log.emit('a2', { type: 'reply', text: '测试都过了', phase: 'final' });
  log.emit('a2', { type: 'turn.ended', turnId: 'turn-2', continuesTurnId: 'turn-1' });
  await f.commit();
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.times('测试都过了'), 1);
});

test("what came for a topic of the owner's direct chat never goes into a group: it waits until the conversation is adopted in the direct chat again", async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  const inGroup = f.holding('w2:p7');
  assert.notEqual(inGroup.id, old.id);
  await f.hand(old.id, 'r1', '只给单聊的结果');
  await f.say('私聊', '单聊里写的', { rootId: old.rootId });
  await f.tick();
  await f.restartAsks();
  assert.deepEqual([f.times('只给单聊的结果'), f.times('单聊里写的')], [0, 0]);
  await f.release(inGroup, 'w2:p7', 'w2:p8');
  await f.adopt('私聊', 'w2:p8');
  assert.equal(f.holding('w2:p8').id, old.id);
  assert.deepEqual([f.times('只给单聊的结果'), f.times('单聊里写的')], [1, 1]);
});

test('nor does what came for a topic of one group go into another group', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('个人助手');
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  await f.hand(old.id, 'r1', '这个群里的结果');
  assert.equal(f.times('这个群里的结果'), 0);
});

test('a message of the owner in the thread of an ended topic reaches the agent once it is adopted again in that chat; one of a member of the group is dropped, as in any ended thread', async (t) => {
  const f = await readoptFixture(t);
  f.store.data.bindings.find((b) => b.name === '评审群')!.access = 'members';
  const member = { senderId: 'ou_member', senderName: '赵六' };
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  const old = f.holding('w2:p1');
  // An agent that waits on a request takes nothing until it is answered.
  f.rt.requests['w2:p1'] = [bash];
  f.rt.stream('w2:p1').open(bash.id as number);
  await f.commit();
  await f.say('评审群', '所有者排着的', { rootId: old.rootId });
  await f.say('评审群', '成员排着的', { rootId: old.rootId, ...member });
  await f.quit('w2:p1');
  const early = await f.say('评审群', '所有者退出后写的', { rootId: old.rootId });
  await f.say('评审群', '成员退出后写的', { rootId: old.rootId, ...member });
  assert.deepEqual(
    old.reactions.map((r) => r.messageId),
    [early],
  );

  // The conversation goes on in another chat meanwhile, which gets none of it.
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  await f.say('评审群', '所有者后来写的', { rootId: old.rootId });
  await f.restartAsks();
  assert.deepEqual(f.prompts('w2:p7'), []);
  await f.release(f.holding('w2:p7'), 'w2:p7', 'w2:p8');
  await f.adopt('评审群', 'w2:p8');
  assert.equal(f.holding('w2:p8').id, old.id);
  const owners = ['所有者排着的', '所有者退出后写的', '所有者后来写的'];
  assert.deepEqual(owners.map(f.times), [1, 1, 1]);
  assert.deepEqual(['成员排着的', '成员退出后写的'].map(f.times), [0, 0]);
  assert.ok(JSON.stringify(cotRequests(f)).includes(early));
});

test('the owner hears once, in the thread, that something waits for a conversation that is not adopted again, and in person when the thread takes nothing', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  const other = await f.ended('私聊', 'w2:p2', { session: 's-other' });
  const elsewhere = await f.ended('评审群', 'w2:p3', { session: 's-elsewhere' });
  f.thread.withdrawn.push(other.rootId);
  f.start('w2:p7', { session: 's-elsewhere' });
  await f.adopt('私聊', 'w2:p7');
  await f.tick();
  await f.hand(old.id, 'r1', '等着的结果');
  await f.hand(other.id, 'r2', '另一个结果');
  await f.hand(elsewhere.id, 'r3', '群里的结果');
  await f.say('评审群', '群里写的', { rootId: elsewhere.rootId });
  const before = f.feishu().length;
  await f.tick();
  assert.equal(f.feishu().length, before);
  f.replies.length = 0;
  await f.waitAndTick();
  await f.hand(old.id, 'r4', '后来的结果');
  await f.restartAsks();
  await f.waitAndTick();
  await f.waitAndTick();
  assert.deepEqual(f.inThread(old.rootId).map(textOf), [
    '有 1 条发给 Agent 的内容还没有投递：原来的对话现在没有话题接管。在终端里打开它，再在「私聊」里发送 /adopt 接管它，之后自动投递。',
  ]);
  assert.deepEqual(f.inThread(elsewhere.rootId).map(textOf), [
    '有 2 条发给 Agent 的内容还没有投递：原来的对话现在由另一个聊天里的话题接管，这里的内容不会转到那里。先在那个话题里发送 /release，再在「评审群」里发送 /adopt 接管它，之后自动投递。',
  ]);
  // A message in the main flow names a chat and a card, one in a thread its root besides.
  const inPerson = f.feishu().filter((sent) => Array.isArray(sent) && sent[1] === 'oc_dm' && sent.length === 3);
  assert.equal(inPerson.length, 1);
  assert.ok(JSON.stringify(inPerson).includes(other.title));
  assert.equal(f.times('等着的结果') + f.times('群里的结果') + f.times('群里写的'), 0);
});

for (const place of ['in the thread', 'in person']) {
  test(`what the owner hears ${place} of what waits is said once when the control plane stops after Feishu took it, and again for what waits after the next takeover`, async (t) => {
    const f = await readoptFixture(t);
    const old = await f.ended('私聊');
    await f.hand(old.id, 'r1', '等着的结果');
    await f.tick();
    f.later(minutes(11));
    const said = () => f.feishu().filter((sent) => JSON.stringify(sent).includes('发给 Agent 的内容还没有投递')).length;
    const { reply, send } = f.deps;
    if (place === 'in person')
      f.deps.reply = async () => {
        throw Error('飞书接口错误 230002：Bot is not in the chat.');
      };
    await new Promise<void>((stopped) => {
      const hang =
        <A extends unknown[]>(call: (...args: A) => Promise<unknown>) =>
        async (...args: A): Promise<never> => {
          await call(...args);
          stopped();
          return new Promise(() => {});
        };
      if (place === 'in person') f.deps.send = hang(send);
      else f.deps.reply = hang(reply);
      void f.topics.tick();
    });
    f.deps.send = send;
    if (place === 'in the thread') f.deps.reply = reply;
    await f.restartAsks();
    await f.waitAndTick();
    await f.waitAndTick();
    assert.equal(said(), 1);

    // Another time, which is soon after.
    f.deps.reply = reply;
    f.start('w2:p7');
    await f.adopt('私聊', 'w2:p7');
    await f.quit('w2:p7');
    await f.hand(old.id, 'r2', '后来的结果');
    if (place === 'in person')
      f.deps.reply = async () => {
        throw Error('飞书接口错误 230002：Bot is not in the chat.');
      };
    await f.waitAndTick();
    assert.equal(said(), 2);
  });
}

test('nothing is said of an ended topic that nothing waits for', async (t) => {
  const f = await readoptFixture(t);
  await f.ended('私聊');
  const before = f.feishu().length;
  f.later(minutes(60));
  await f.tick();
  assert.equal(f.feishu().length, before);
});

test('what became of a draft is told to the agent of an adopted topic that ended meanwhile, and starts no agent of a topic whose session was closed', async (t) => {
  const f = await readoptFixture(t);
  f.later(minutes(8 * 24 * 60));
  await f.topics.lifecycle.sweep();
  await f.settle();
  assert.equal(f.t.state, 'closed');
  await f.topics.tellDraft(f.t.id, { id: 'draft-sent:d0', text: '另一份草稿已经发出' });
  await f.settle();
  assert.deepEqual([f.t.state, f.times('另一份草稿已经发出')], ['closed', 0]);
  const old = await f.ended('私聊');
  await f.topics.tellDraft(old.id, { id: 'draft-sent:d1', text: '草稿已经发出' });
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.times('草稿已经发出'), 1);
});

test('a conversation that is adopted in another chat gets a task of its own, and in each chat it goes on with the one that it had there', async (t) => {
  const f = await readoptFixture(t);
  const direct = await f.ended('私聊');
  const task = f.topics.task(direct);
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  const inGroup = f.holding('w2:p7');
  assert.notEqual(f.topics.task(inGroup), task);
  await f.release(inGroup, 'w2:p7', 'w2:p8');
  await f.adopt('私聊', 'w2:p8');
  assert.deepEqual([f.holding('w2:p8').id, f.topics.task(direct)], [direct.id, task]);
  f.replies.length = 0;
  await f.say('私聊', '继续', { rootId: direct.rootId });
  f.endTurn('w2:p8', '只给所有者的回复');
  await f.commit();
  assert.deepEqual([f.inThread(direct.rootId), f.inThread(inGroup.rootId)], [[replyOf('只给所有者的回复').card], []]);
});

for (const [first, second] of [
  ['私聊', '评审群'],
  ['评审群', '私聊'],
]) {
  test(`the topics of one conversation that an earlier release left with one task, ended in ${first} and then in ${second}: two processes that bind at once each reply in the thread of their own topic, also for a control plane of that release`, async (t) => {
    const f = await readoptFixture(t);
    const earlier = await f.ended(first);
    f.later(1000);
    const later = await f.ended(second, 'w2:p2');
    // That release lent the task of a conversation to its next topic, whatever chat that was in.
    f.store.links.link(later.id, f.topics.task(earlier));
    f.store.save();
    f.later(1000);
    f.start('w2:p7');
    f.start('w2:p8');
    await Promise.all([
      f.api.run(f.m, 'bind', { agent: 'w2:p7', chat: first, title: '接着做' }),
      f.api.run(f.m, 'bind', { agent: 'w2:p8', chat: second, title: '接着做' }),
    ]);
    await f.settle();
    const inFirst = f.holding('w2:p7');
    const inSecond = f.holding('w2:p8');
    assert.deepEqual([inFirst.bindingId, inSecond.id], [earlier.bindingId, later.id]);
    assert.notEqual(inFirst.id, earlier.id);
    f.replies.length = 0;
    await f.say(first, '第一份做', { rootId: inFirst.rootId });
    await f.say(second, '第二份做', { rootId: inSecond.rootId });
    f.endTurn('w2:p7', '第一份的回复');
    f.endTurn('w2:p8', '第二份的回复');
    await f.commit();
    assert.deepEqual(
      [inFirst, inSecond, earlier].map((x) => f.inThread(x.rootId)),
      [[replyOf('第一份的回复').card], [replyOf('第二份的回复').card], []],
    );
    // A control plane of that release posts the replies to a task in the topic that was created last among those that hold it.
    for (const open of [inFirst, inSecond]) {
      const holders = f.store.links.holders(f.topics.task(open));
      const topics = f.store.data.topics.filter((x) => holders.has(x.id));
      assert.equal(topics.sort((a, b) => a.createdAt - b.createdAt).at(-1)!.id, open.id);
    }
  });
}

test('two processes of one conversation each reply in the thread of their own topic', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  const first = await f.adopt('私聊', 'w2:p1');
  f.start('w2:p7');
  const second = await f.adopt('评审群', 'w2:p7');
  f.replies.length = 0;
  await f.say('私聊', '第一份做', { rootId: first });
  f.endTurn('w2:p1', '第一份的回复');
  await f.say('评审群', '第二份做', { rootId: second });
  f.endTurn('w2:p7', '第二份的回复');
  await f.commit();
  assert.deepEqual(
    [first, second].map((root) => f.inThread(root)),
    [[replyOf('第一份的回复').card], [replyOf('第二份的回复').card]],
  );
});

test('an agent that goes while /adopt of the same conversation is under way leaves its topic to the new process, once the thread has its last reply and the topic knows what it never got', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  await f.say('私聊', '做第一件', { rootId: old.rootId });
  // An agent that waits on a request takes nothing until it is answered.
  f.rt.requests['w2:p1'] = [bash];
  f.rt.stream('w2:p1').open(bash.id as number);
  await f.commit();
  await f.hand(old.id, 'r1', '没读到的结果');
  f.start('w2:p7');
  f.replies.length = 0;
  // The first list is for the picker, the second for the takeover of what the owner chose.
  f.rt.on.list = async (params, own) => {
    f.rt.on.list = async (again, list) => {
      // The topic is busy as its agent goes, and gets to read what the agent said last and that its session closed only after the takeover
      // asked how the session is.
      const busy = Promise.withResolvers<void>();
      void f.topics.queue(old, () => busy.promise);
      // It has much to read, one event after the other.
      for (let i = 0; i < 30; i++) f.says('w2:p1', '进展 ' + i);
      f.endTurn('w2:p1', '最后的回复');
      f.rt.stream('w2:p1').exit();
      await f.runtimes.commit(f.m);
      const get = f.sessions.get.bind(f.sessions);
      while ((await get(old.session!)).status !== 'closed') await new Promise((resolve) => setImmediate(resolve));
      f.sessions.get = async (id) => {
        if (id === old.session) busy.resolve();
        return get(id);
      };
      return list(again);
    };
    return own(params);
  };
  await f.adopt('私聊', 'w2:p7');
  assert.deepEqual([f.holding('w2:p7').id, f.openTopics()], [old.id, [old.id]]);
  const said = f.inThread(old.rootId).map((card) => words([card]));
  const at = ['最后的回复', '被接管的 Agent 已退出', '已接管 machine-b'].map((text) =>
    said.findIndex((card) => card.includes(text)),
  );
  assert.ok(at[0] >= 0 && at[0] < at[1] && at[1] < at[2], said.join('\n'));
  await f.hand(old.id, 'r2', '后来的结果');
  assert.deepEqual([f.times('没读到的结果'), f.prompts('w2:p7').length], [1, 2]);
});

test('a schedule that runs in the topic takes no run while the topic is ended, and reaches the agent again once it is adopted again', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  const run = (messageId: string, content: string) => f.topics.promptRun(old, { messageId, content });
  await assert.rejects(run('om_run_1', '结束以后的一次'), { code: 'topic_not_open' });
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  await run('om_run_2', '接回以后的一次');
  await f.settle();
  assert.deepEqual(f.prompts('w2:p7'), ['接回以后的一次']);
});
