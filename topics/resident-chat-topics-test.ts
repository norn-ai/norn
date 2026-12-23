import test from 'node:test';
import type { Topic } from './contracts.ts';
import { handoffPrompt } from './resident.ts';
import { assert, localTime, promptsTo, refOf, residentOpener, route } from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentOpener>;

// What the resident reads at the beginning of a context says what the owner waits on among the topics of the direct chat; these tests read
// it at the daily renew.

// A topic of the direct chat that the resident did not open, made from the record of one that it did, with the fields that name the topic
// taken away. Its agent is not running: no session holds it.
function otherTopic(f: Fixture, like: Topic, fields: Partial<Topic>) {
  const topic: Topic = {
    ...like,
    openedBy: undefined,

    session: undefined,
    state: 'closed',
    ...fields,
  };
  f.store.data.topics.push(topic);
  return topic;
}

// The agent ref ends its turn, with reply as its last reply. The runtime ends a turn that inputs joined only once a second commit sees the
// agent at the same state, so that the turn is over after both polls.
async function finishTurn(f: Fixture, ref: string, reply?: string) {
  f.endTurn(ref, reply);
  await f.commit();
  await f.commit();
}

// The resident opens one topic, whose agent finishes its first turn.
async function residentWithOpenedTopic(f: Fixture) {
  await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
  await f.settle();
  const resident = f.store.data.topics[0];
  await f.api.run(f.m, 'open', { agent: refOf(f, resident), title: '修登录', prompt: '把登录页的报错修掉' });
  await f.settle();
  const opened = f.store.data.topics[1];
  await finishTurn(f, refOf(f, opened), '做完了');
  return opened;
}

// The day ends and the resident is renewed with its handoff; returns the opening that the agent of its new context reads, which names what
// the owner waits on.
async function newContext(f: Fixture) {
  const resident = f.store.data.topics[0];
  const old = refOf(f, resident);
  await finishTurn(f, old, '好');
  f.clock.now = localTime(8, 4);
  await f.tick();
  await f.commit();
  assert.equal(promptsTo(f, old).at(-1), handoffPrompt);
  await finishTurn(f, old, '没有要交接的事。');
  // The opening waits behind the handoff that the new context reads first, so that the agent reads it once that turn is over.
  const next = refOf(f, resident);
  await finishTurn(f, next);
  const read = promptsTo(f, next).join('\n\n');
  return read.slice(read.indexOf('[Bridge] 这是今天新的会话。'));
}

// The lines of what the owner waits on in prompt, the opening of a context.
const waitedOn = (prompt: string) =>
  prompt
    .split('\n\n')
    .find((part) => part.startsWith('所有者在等的事：'))!
    .split('\n')
    .filter((line) => line.startsWith('- '));

test('the opening of a new context says that the owner waits on the open topics of the direct chat, whoever opened them', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    f.store.data.bindings.push({ ...route, id: 'geo', name: 'GEO 群', chatId: 'oc_geo' });
    const groupTopic = otherTopic(f, mine, {
      id: 'g1',
      bindingId: 'geo',
      chatId: 'oc_geo',
      title: '告警群处理',
    });
    otherTopic(f, mine, { id: 'r1', title: '修复登录告警', openedBy: { topic: groupTopic.id } });
    otherTopic(f, mine, { id: 'o1', title: '整理周报' });
    const prompt = await newContext(f);
    assert.match(prompt, /^\[Bridge\] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：\n/);
    assert.deepEqual(waitedOn(prompt), [
      `- 话题「修登录」（在「个人助手」，话题 ID ${mine.id}）：空闲，最近活动 12月7日 10:00。`,
      '- 话题「修复登录告警」（在「个人助手」，话题 ID r1）：Agent 已退出，最近活动 12月7日 10:00。',
      '- 话题「整理周报」（在「个人助手」，话题 ID o1）：Agent 已退出，最近活动 12月7日 10:00。',
    ]);
  } finally {
    f.close();
  }
});

test('what the owner waits on at the start of a new context leaves out ended topics, topics of groups and the resident', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    f.store.data.bindings.push({ ...route, id: 'geo', name: 'GEO 群', chatId: 'oc_geo' });
    otherTopic(f, mine, { id: 'g1', bindingId: 'geo', chatId: 'oc_geo', title: '群里的话题' });
    const ended = otherTopic(f, mine, { id: 'e1', title: '做完的事' });
    f.store.links.link(ended.id, f.tasks.create('做完的事').id);
    f.tasks.end(f.store.links.idFor(ended.id)!, 'achieved', '做完了');
    await f.tasks.settled();
    const prompt = await newContext(f);
    assert.deepEqual(waitedOn(prompt), [
      `- 话题「修登录」（在「个人助手」，话题 ID ${mine.id}）：空闲，最近活动 12月7日 10:00。`,
    ]);
  } finally {
    f.close();
  }
});

test('what the owner waits on at the start of a new context shows the latest 20 topics by activity and counts the rest', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    for (let i = 1; i <= 22; i++)
      otherTopic(f, mine, { id: `t${i}`, title: `话题${i}`, createdAt: mine.createdAt + i * 1000 });
    const prompt = await newContext(f);
    const lines = waitedOn(prompt);
    assert.equal(lines.length, 20);
    assert.ok(lines[0].startsWith('- 话题「话题22」（'));
    assert.ok(lines[19].startsWith('- 话题「话题3」（'));
    assert.ok(prompt.includes('另外还有 3 项没有列出。'));
  } finally {
    f.close();
  }
});

test('the request for a handoff leaves what to write to the instructions of the resident: it names no store of a deployment, nor today or tomorrow, since a change of the configuration asks for it as well, and says that the reply goes as it is to the new context, not to the owner', () => {
  assert.equal(handoffPrompt.includes('butler notes'), false);
  assert.equal(/今天|明天/.test(handoffPrompt), false);
  assert.match(handoffPrompt, /按你的说明做交接/);
  assert.match(handoffPrompt, /原样交给新上下文里的你/);
  assert.match(handoffPrompt, /不用回复所有者/);
});
