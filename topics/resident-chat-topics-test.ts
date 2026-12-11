import test from 'node:test';
import type { Topic } from '../store/state.ts';
import { handoffPrompt } from './resident.ts';
import { assert, promptsOf, residentOpener, route } from '../testing/fixtures.ts';

type Fixture = ReturnType<typeof residentOpener>;

// A topic of the direct chat that the resident did not open, made from the record of one that it did, with the fields that name the
// topic taken away.
function otherTopic(f: Fixture, like: Topic, fields: Partial<Topic>) {
  const topic: Topic = { ...like, openedBy: undefined, taskId: undefined, ...fields };
  f.store.data.topics.push(topic);
  return topic;
}

// The resident opens one topic, which its first session then has.
async function residentWithOpenedTopic(f: Fixture) {
  await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
  await f.api.call(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
  return f.settled(f.store.data.topics[1]);
}

// The agent of the session exits, and the owner's next message begins a new session; returns its first prompt.
async function newSession(f: Fixture) {
  f.rt.agents = f.rt.agents.filter((x) => x.ref !== 'a1');
  await f.topics.sync(f.m, f.rt.agents);
  await f.send({ messageId: 'om_next', content: '谁在跟' });
  return promptsOf(f).at(-1)!;
}

// The lines of what the owner waits on in prompt, the opening of a session.
const waitedOn = (prompt: string) =>
  prompt
    .split('\n\n')
    .find((part) => part.startsWith('所有者在等的事：'))!
    .split('\n')
    .filter((line) => line.startsWith('- '));

test('the first prompt of a new session says that the owner waits on the open topics of the direct chat, whoever opened them', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    f.store.data.bindings.push({ ...route, id: 'geo', name: 'GEO 群', chatId: 'oc_geo' });
    const groupTopic = otherTopic(f, mine, {
      id: 'g1',
      bindingId: 'geo',
      chatId: 'oc_geo',
      title: '告警群处理',
      agent: 'g1-agent',
    });
    otherTopic(f, mine, { id: 'r1', title: '修复登录告警', agent: 'r1-agent', openedBy: groupTopic.id });
    otherTopic(f, mine, { id: 'o1', title: '整理周报', agent: 'o1-agent' });
    const prompt = await newSession(f);
    assert.match(prompt, /^\[Bridge\] 这是今天新的会话。\n\n在等所有者处理的事：没有。\n\n所有者在等的事：\n/);
    assert.deepEqual(waitedOn(prompt), [
      `- 话题「修登录」（在「个人助手」，话题 ID ${mine.id}）：空闲，最近活动 10:00。`,
      '- 话题「修复登录告警」（在「个人助手」，话题 ID r1）：Agent 已退出，最近活动 10:00。',
      '- 话题「整理周报」（在「个人助手」，话题 ID o1）：Agent 已退出，最近活动 10:00。',
    ]);
  } finally {
    f.close();
  }
});

test('what the owner waits on at the start of a new session leaves out ended topics, topics of groups and the sessions of the resident', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    f.store.data.bindings.push({ ...route, id: 'geo', name: 'GEO 群', chatId: 'oc_geo' });
    otherTopic(f, mine, { id: 'g1', bindingId: 'geo', chatId: 'oc_geo', title: '群里的话题' });
    const ended = otherTopic(f, mine, { id: 'e1', title: '做完的事', taskId: f.tasks.create('做完的事').id });
    f.tasks.end(ended.taskId!, 'achieved', '做完了');
    await f.tasks.settled();
    const prompt = await newSession(f);
    assert.deepEqual(waitedOn(prompt), [
      `- 话题「修登录」（在「个人助手」，话题 ID ${mine.id}）：空闲，最近活动 10:00。`,
    ]);
  } finally {
    f.close();
  }
});

test('what the owner waits on at the start of a new session shows the latest 20 topics by activity and counts the rest', async () => {
  const f = residentOpener();
  try {
    const mine = await residentWithOpenedTopic(f);
    for (let i = 1; i <= 22; i++)
      otherTopic(f, mine, { id: `t${i}`, title: `话题${i}`, createdAt: mine.createdAt + i * 1000 });
    const prompt = await newSession(f);
    const lines = waitedOn(prompt);
    assert.equal(lines.length, 20);
    assert.ok(lines[0].startsWith('- 话题「话题22」（'));
    assert.ok(lines[19].startsWith('- 话题「话题3」（'));
    assert.ok(prompt.includes('另外还有 3 项没有列出。'));
  } finally {
    f.close();
  }
});

test('the request for a handoff asks what the owner corrected today and whether it was recorded', () => {
  assert.match(handoffPrompt, /今天所有者纠正过你什么/);
  assert.match(handoffPrompt, /butler notes/);
  assert.match(handoffPrompt, /知识库/);
});
