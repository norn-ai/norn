import test from 'node:test';
import { assert, bash, promptsOf, replyOf, type Card } from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';
import { allEventTypes, topicConsumer, topicLabels } from './topics.ts';
import type { Topic } from './contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';

// The owner quits an agent that a topic adopted, opens the same conversation again in a terminal and adopts it again: the topic goes on, and
// what came for it meanwhile reaches the agent once (see readoptFixture).

const minutes = (n: number) => n * 60000;

type Fixture = Awaited<ReturnType<typeof readoptFixture>>;
const words = (cards: (Card | object)[]) => JSON.stringify(cards);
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

test('the latest reply of the agent is posted again only when the thread does not show it yet', async (t) => {
  const f = await readoptFixture(t);
  f.rt.replies['w2:p1'] = [{ seq: 1, text: '第一段' }];
  const old = await f.ended('私聊', 'w2:p1', { replySeq: 1 });
  assert.ok(words(f.inThread(old.rootId)).includes('第一段'));
  f.rt.replies['w2:p7'] = [{ seq: 1, text: '第一段' }];
  f.start('w2:p7', { replySeq: 1 });
  f.replies.length = 0;
  await f.adopt('私聊', 'w2:p7');
  assert.equal(words(f.inThread(old.rootId)).includes('第一段'), false);
  await f.quit('w2:p7');
  f.rt.replies['w2:p8'] = [{ seq: 2, text: '在终端里做完的' }];
  f.start('w2:p8', { replySeq: 2 });
  await f.adopt('私聊', 'w2:p8');
  assert.equal(f.holding('w2:p8').id, old.id);
  assert.ok(words(f.inThread(old.rootId)).includes('在终端里做完的'));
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

test('a topic whose root message was withdrawn does not go on: the conversation gets a new topic, which gets what waited for the old one', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  await f.hand(old.id, 'r1', '等着的结果');
  f.thread.withdrawn.push(old.rootId);
  f.start('w2:p7');
  const root = await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').rootId, root);
  assert.equal(old.state, 'closed');
  assert.deepEqual(f.prompts('w2:p7'), ['等着的结果']);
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

test('several topics of a conversation that ended before this release, with a newer one open: what comes for any of them goes to the open one once, also over a restart', async (t) => {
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
  await f.hand('old-2', 'r2', '给第二个的结果');
  await f.hand(newest.id, 'r3', '给现在的结果');
  assert.deepEqual(f.prompts('w2:p7'), ['给最早的结果', '给第二个的结果', '给现在的结果']);
});

test('what an ended topic follows in another session reaches the open topic of its conversation: the outcome of what it asked, and the report of what it delegated', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  const old = f.holding('w2:p1');
  await f.api.run(f.m, 'ask', { agent: 'w2:p1', title: '查日志', text: '看看昨晚的日志' });
  await f.settle();
  await f.api.run(f.m, 'delegate', { agent: 'w2:p1', title: '修登录', text: '把登录修好' });
  await f.settle();
  await f.quit('w2:p1');
  // The owner goes on in the direct chat, whose topic may have what the group read.
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.notEqual(f.holding('w2:p7').id, old.id);
  f.endTurn('a2', '日志里没有报错');
  await f.commit();
  await f.api.run(f.m, 'end', { agent: 'a3', outcome: 'achieved', reason: '登录修好了' });
  f.endTurn('a3', '合并了');
  await f.commit();
  await f.restartAsks();
  assert.deepEqual([f.times('日志里没有报错'), f.times('登录修好了')], [1, 1]);
  assert.equal(f.prompts('w2:p7').length, promptsOf(f).filter((p) => /日志里没有报错|登录修好了/.test(p)).length);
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

test('a message of the owner in the thread of an ended topic reaches the agent once it is adopted again, or at once the topic that has the conversation now; one of a member waits for its own thread', async (t) => {
  const f = await readoptFixture(t);
  f.store.data.bindings.find((b) => b.name === '评审群')!.access = 'members';
  const old = await f.ended('评审群');
  const early = await f.say('评审群', '退出后写的', { rootId: old.rootId });
  assert.equal(f.times('退出后写的'), 0);
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  assert.equal(f.holding('w2:p7').id, old.id);
  assert.equal(f.times('退出后写的'), 1);
  assert.ok(JSON.stringify(cotRequests(f)).includes(early));
  f.endTurn('w2:p7', '看到了');
  await f.commit();
  await f.quit('w2:p7');

  f.start('w2:p8');
  await f.adopt('私聊', 'w2:p8');
  const direct = f.holding('w2:p8');
  await f.say('评审群', '所有者在群里写的', { rootId: old.rootId });
  await f.say('评审群', '成员在群里写的', { rootId: old.rootId, senderId: 'ou_member', senderName: '赵六' });
  assert.deepEqual([f.times('所有者在群里写的'), f.times('成员在群里写的')], [1, 0]);
  await f.release(direct, 'w2:p8', 'w2:p9');
  await f.adopt('评审群', 'w2:p9');
  assert.equal(f.holding('w2:p9').id, old.id);
  assert.deepEqual([f.times('所有者在群里写的'), f.times('成员在群里写的')], [1, 1]);
});

test('a control plane that stops between taking the agent over and recording it goes on in the topic when it is back', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  await f.hand(old.id, 'r1', '等着的结果');
  f.start('w2:p7');
  const { session } = await f.sessions.open(
    { title: old.title, labels: topicLabels(old.id), agent: { machine: 'm', adopt: 'w2:p7' } },
    { consumers: [{ consumer: { external: topicConsumer(old.id) }, types: allEventTypes }] },
  );
  await f.restartAsks();
  assert.deepEqual([f.topic(old.id).state, f.topic(old.id).session], ['open', session]);
  assert.equal(f.times('等着的结果'), 1);
  await f.say('私聊', '继续', { rootId: old.rootId });
  assert.equal(f.prompts('w2:p7').at(-1), '继续');
});

test('the owner hears once, in the thread, that something waits for a conversation that is not adopted again, and in person when the thread takes nothing', async (t) => {
  const f = await readoptFixture(t);
  const old = await f.ended('私聊');
  const other = await f.ended('私聊', 'w2:p2', { session: 's-other' });
  f.thread.withdrawn.push(other.rootId);
  await f.tick();
  await f.hand(old.id, 'r1', '等着的结果');
  await f.hand(other.id, 'r2', '另一个结果');
  const before = f.feishu().length;
  await f.tick();
  assert.equal(f.feishu().length, before);
  f.later(minutes(11));
  f.replies.length = 0;
  await f.tick();
  await f.tick();
  await f.restartAsks();
  await f.tick();
  assert.equal(f.inThread(old.rootId).length, 1);
  assert.ok(words(f.inThread(old.rootId)).includes('/adopt'));
  // A message in the main flow names a chat and a card, one in a thread its root besides.
  const inPerson = f.feishu().filter((sent) => Array.isArray(sent) && sent[1] === 'oc_dm' && sent.length === 3);
  assert.equal(inPerson.length, 1);
  assert.ok(JSON.stringify(inPerson).includes(other.title));
});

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

test('the replies of the agent go to the thread in which its conversation goes on, never to the newer topic of another chat that shared its task', async (t) => {
  const f = await readoptFixture(t);
  const direct = await f.ended('私聊');
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  const inGroup = f.holding('w2:p7');
  assert.equal(f.store.links.idFor(inGroup.id), f.store.links.idFor(direct.id));
  await f.release(inGroup, 'w2:p7', 'w2:p8');
  await f.adopt('私聊', 'w2:p8');
  assert.equal(f.holding('w2:p8').id, direct.id);
  f.replies.length = 0;
  await f.say('私聊', '继续', { rootId: direct.rootId });
  f.endTurn('w2:p8', '只给所有者的回复');
  await f.commit();
  assert.deepEqual(
    [words(f.inThread(direct.rootId)).includes('只给所有者的回复'), f.inThread(inGroup.rootId).length],
    [true, 0],
  );
  // Back in the group, the conversation goes on in the topic that it had there.
  await f.release(direct, 'w2:p8', 'w2:p9');
  await f.adopt('评审群', 'w2:p9');
  assert.equal(f.holding('w2:p9').id, inGroup.id);
  f.replies.length = 0;
  await f.say('评审群', '在群里继续', { rootId: inGroup.rootId });
  f.endTurn('w2:p9', '给群里的回复');
  await f.commit();
  assert.deepEqual(
    [words(f.inThread(inGroup.rootId)).includes('给群里的回复'), f.inThread(direct.rootId).length],
    [true, 0],
  );
});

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

test('an agent that goes while /adopt of the same conversation is under way leaves its topic to the new process', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const old = f.holding('w2:p1');
  f.start('w2:p7');
  // The first list is for the picker, the second for the takeover of what the owner chose.
  f.rt.on.list = async (params, own) => {
    f.rt.on.list = async (again, list) => {
      // The topic is busy as its agent goes, and gets to read that its session closed only after the takeover asked how the session is.
      const busy = Promise.withResolvers<void>();
      void f.topics.queue(old, () => busy.promise);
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
  await f.hand(old.id, 'r1', '后来的结果');
  assert.deepEqual(f.prompts('w2:p7'), ['后来的结果']);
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
