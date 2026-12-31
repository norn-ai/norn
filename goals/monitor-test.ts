import test from 'node:test';
import assert from 'node:assert/strict';
import { askFixture, refOf } from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';
import { topicHolder } from '../tasks/task-refs.ts';
import { GoalStore } from './store.ts';
import { GoalMonitor } from './monitor.ts';

async function setup(t: test.TestContext) {
  const f = await askFixture();
  t.after(() => f.close());
  f.store.data.bindings[0].chatType = 'p2p';
  const now = () => f.topics.now();
  const db = new GoalStore(':memory:', now, undefined, (session, input) => f.sessions.inputAcceptedAt(session, input));
  const a = { session: 'A', topicId: f.t.id };
  const id = db.create(a, { name: '交付', goal: '完成' }, f.t.id);
  const monitor = new GoalMonitor(db, {
    topics: f.topics,
    asks: f.asks,
    refs: f.store.taskRefs,
    residents: () => false,
    log: (message) => assert.fail(message),
  });
  db.assign(a, id, f.t.id);
  const tick = async (minutes: number) => {
    f.later(minutes * 60000);
    await monitor.tick();
    await f.settle();
  };
  const update = (head: string) => db.edit({ session: 'other' }, id, { head });
  return { db, id, f, tick, update, now };
}

test('busy, owner request and offline defer a wake, recovered updates arrive once without a COT', async (t) => {
  const { f, tick, update } = await setup(t);
  const original = f.topics.sessionOf.bind(f.topics);
  const state = await original(f.t);
  assert.ok(state);
  f.topics.sessionOf = async () => state;
  for (const status of ['working', 'waiting', 'stuck'] as const) {
    state.status = status;
    update(status);
    await tick(3);
  }
  state.status = 'idle';
  f.deps.online = () => false;
  update('offline');
  await tick(3);
  assert.equal(f.prompts('a1').length, 0);
  f.deps.online = () => true;
  await tick(1);
  await tick(2);
  const messages = f.prompts('a1');
  assert.equal(messages.length, 1);
  for (const text of ['working', 'waiting', 'stuck', 'offline']) assert.ok(messages[0].includes(text));
  assert.equal(f.t.cot, undefined);
});

test('no reopen after task end or topic closure, cleanup retires the assignment', async (t) => {
  const { f, db, id, tick, update } = await setup(t);
  update('下一步');
  f.tasks.end(f.topics.task(f.t), 'achieved', '结束');
  await tick(5);
  assert.equal(f.prompts('a1').length, 0);
  assert.equal(f.tasks.state(f.topics.task(f.t)), 'achieved');
  f.topics.update(f.t, { state: 'closed' });
  assert.equal(db.read(id).leadTopicId, undefined);
  await tick(5);
  assert.equal(f.t.state, 'closed');
});

test('a removed topic or a new group follower cannot receive a private digest', async (t) => {
  const { f, db, id, tick, update } = await setup(t);
  update('进展');
  f.store.data.bindings[0].chatType = 'group';
  await tick(3);
  assert.equal(f.prompts('a1').length, 0);
  f.t.going = true;
  await tick(2);
  assert.equal(db.read(id).leadTopicId, undefined);
});

test('a foreign turn and an external delivery wake the lead with the next step, which it can send without owner input', async (t) => {
  const { f, db, id, tick, now } = await setup(t);
  const child = await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: '验证', prompt: '检查' });
  const other = await f.asked();
  db.join({ session: 'A', topicId: f.t.id }, id, child.topicId);
  db.add({ session: 'A', topicId: f.t.id }, id, { who: { kind: 'agent' }, text: '运行下一项检查' });
  const agent = refOf(f, other);
  f.endTurn(agent, '第一步已完成');
  await f.commit();
  const url = 'https://example.org/review';
  const holder = topicHolder(child.topicId);
  f.store.taskRefs.attach(holder, { key: url, url }, now());
  f.store.taskRefs.delivered(holder, [url], now());
  await tick(1);
  assert.equal(f.prompts('a1').length, 0);
  await tick(2);
  const input = f.prompts('a1').at(-1)!;
  for (const piece of ['第一步已完成', url, '运行下一项检查', '[[NORN_SILENT]]'])
    assert.ok(input.includes(piece), piece);
  await f.again({ topic: child.topicId, text: '执行第二步' });
  await f.settle();
  assert.ok(f.prompts(agent).at(-1)?.includes('执行第二步'));
});

test('idle exit resumes the lead on a wake, and a real owner message resets the interval', async (t) => {
  const { f, db, id, tick, update } = await setup(t);
  f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
  await f.commit();
  f.later(2 * 60 * 60000 + 1);
  await f.tick();
  assert.equal((await f.topics.sessionOf(f.t))?.status, 'suspended');
  update('第一步');
  await tick(3);
  assert.equal(f.prompts('a2').length, 1);
  f.endTurn('a2', '已经接上');
  await f.commit();
  update('新变化');
  await f.send({ messageId: 'om_more', rootId: 'om_1', content: '进度如何' });
  await f.settle();
  f.endTurn('a2', '已检查');
  await f.commit();
  await tick(10);
  assert.equal(f.prompts('a2').filter((x) => x.startsWith('[Bridge]')).length, 2);
  assert.equal(db.read(id).leadTopicId, f.t.id);
});

test('an external delivery without a record change is sufficient to wake once', async (t) => {
  const { f, tick, now } = await setup(t);
  const url = 'https://example.org/build';
  const holder = topicHolder(f.t.id);
  f.store.taskRefs.attach(holder, { key: url, url }, now());
  f.store.taskRefs.delivered(holder, [url], now());
  await tick(2);
  assert.equal(f.prompts('a1').length, 1);
  assert.ok(f.prompts('a1')[0].includes(url));
  f.endTurn('a1', '检查结束');
  await f.commit();
  await tick(240);
  assert.equal(f.prompts('a1').length, 1);
});

test('a topic with an end report is already finished before its task is updated', async (t) => {
  const { f, tick, update } = await setup(t);
  f.store.links.reportFor(f.t.id, { achieved: true, summary: '交付' });
  update('不能重开');
  await tick(3);
  assert.deepEqual(f.prompts('a1'), []);
});

test('A and B lead separate goals sharing both topics, silent checks never wake either again', async (t) => {
  const { f, db, id, tick, update } = await setup(t);
  await f.api.run(f.m, 'open', { agent: 'a1', chat: '评审群', title: 'B', prompt: '检查' });
  const other = await f.asked();
  const agent = refOf(f, other);
  f.endTurn(agent, '就绪');
  await f.commit();
  for (const binding of f.store.data.bindings) binding.chatType = 'p2p';
  const a = { session: 'a', topicId: f.t.id };
  const b = { session: 'b', topicId: other.id };
  db.join(a, id, other.id);
  const second = db.create(b, { name: '检查', goal: '完成' }, other.id);
  db.join(b, second, f.t.id);
  db.assign(b, second, other.id);
  const counts = () => ['a1', agent].map((ref) => f.prompts(ref).filter((x) => x.startsWith('[Bridge] 任务')).length);
  update('需要复查');
  await tick(3);
  assert.deepEqual(counts(), [1, 0]);
  f.endTurn('a1', ' [[NORN_SILENT]] ');
  await f.commit();
  for (const minutes of [3, 20, 40, 60, 240, 1440]) {
    await tick(minutes);
    assert.deepEqual(counts(), [1, 0]);
  }
  db.edit(a, second, { head: '复查完毕' });
  await tick(3);
  assert.deepEqual(counts(), [1, 1]);
  f.endTurn(agent, '[[NORN_SILENT]]');
  await f.commit();
  for (const minutes of [3, 20, 40, 60, 240, 1440]) {
    await tick(minutes);
    assert.deepEqual(counts(), [1, 1]);
  }
});

test('idle ticks check for work before reading any session', async (t) => {
  const { f, tick, update } = await setup(t);
  const session = t.mock.method(f.topics, 'sessionOf');
  await tick(1);
  update('变化');
  await tick(1);
  assert.equal(session.mock.callCount(), 0);
  await tick(1);
  assert.ok(session.mock.callCount() > 0);
});

test('the durable session inbox prevents redelivery after a lost acknowledgement', async (t) => {
  const { f, db, update, tick } = await setup(t);
  const ack = t.mock.method(db, 'ackWake', () => {});
  const sends = t.mock.method(f.sessions, 'send');
  update('第一次');
  await tick(3);
  ack.mock.restore();
  f.endTurn('a1', '完成');
  await f.commit();
  await tick(60);
  assert.equal(sends.mock.callCount(), 1);
  update('后续');
  await tick(3);
  assert.equal(f.prompts('a1').length, 2);
  assert.ok(!f.prompts('a1')[1].includes('第一次'));
});

async function upstreamFailure(
  f: Awaited<ReturnType<typeof askFixture>>,
  message = 'Quota exhausted',
  category = 'quota',
) {
  const log = f.rt.log(f.m.id);
  log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message, category } });
  await f.commit();
}

test('a failed wake retries the whole digest with new changes at 20, 40 and then 60 minute intervals', async (t) => {
  const { f, db, id, tick, update } = await setup(t);
  db.edit({ owner: true }, id, { head: '原始进展' });
  await tick(2);
  for (const delay of [20, 40, 60, 60]) {
    const count = f.prompts('a1').length;
    await upstreamFailure(f);
    update('后续进展' + count);
    await tick(delay - 1);
    assert.equal(f.prompts('a1').length, count);
    await tick(1);
    const prompts = f.prompts('a1');
    assert.equal(prompts.length, count + 1);
    assert.ok(prompts.at(-1)!.includes('原始进展'));
    assert.ok(prompts.at(-1)!.includes('后续进展' + count));
  }
  f.endTurn('a1', '[[NORN_SILENT]]');
  await f.commit();
  await tick(240);
  assert.equal(f.prompts('a1').length, 5);
  update('已恢复');
  await tick(2);
  assert.ok(!f.prompts('a1').at(-1)!.includes('原始进展'));
});

test('failed idle reminders back off to four hours without spending the two successful reminders', async (t) => {
  const { f, db, id, tick } = await setup(t);
  db.add({ session: 'A', topicId: f.t.id }, id, { text: '继续验证', who: { kind: 'agent' } });
  await tick(10);
  assert.equal(f.prompts('a1').length, 1);
  for (const delay of [20, 40, 80, 160, 240, 240]) {
    const count = f.prompts('a1').length;
    await upstreamFailure(f);
    await tick(delay - 1);
    assert.equal(f.prompts('a1').length, count);
    await tick(1);
    assert.equal(f.prompts('a1').length, count + 1);
  }
  for (const expected of [8, 8]) {
    f.endTurn('a1', '[[NORN_SILENT]]');
    await f.commit();
    await tick(240);
    assert.equal(f.prompts('a1').length, expected);
  }
});

test('the lead thread hears an upstream error once per streak and again after silent success', async (t) => {
  const { f, tick, update } = await setup(t);
  update('待核对');
  await tick(2);
  await upstreamFailure(f);
  assert.equal(f.replies.length, 1);
  assert.ok(JSON.stringify(f.replies[0][3]).includes('Quota exhausted'));
  await tick(20);
  await upstreamFailure(f);
  assert.equal(f.replies.length, 1);
  await tick(40);
  await upstreamFailure(f, 'Offline', 'network');
  assert.equal(f.replies.length, 2);
  assert.ok(JSON.stringify(f.replies[1][3]).includes('Offline'));
  await tick(60);
  f.endTurn('a1', '[[NORN_SILENT]]');
  await f.commit();
  update('再核对');
  await tick(60);
  await upstreamFailure(f, 'Offline', 'network');
  assert.equal(f.replies.length, 3);
});

test('a direct question on the lead topic keeps the usual error notice and never retries a completed digest', async (t) => {
  const { f, tick, update } = await setup(t);
  update('第一次');
  await tick(2);
  f.endTurn('a1', '[[NORN_SILENT]]');
  await f.commit();
  for (const messageId of ['first', 'second']) {
    await f.send({ messageId, rootId: 'om_1', content: '核对' });
    await f.settle();
    await upstreamFailure(f);
  }
  assert.equal(f.replies.length, 2);
  await tick(240);
  assert.equal(f.prompts('a1').length, 3);
});

test('a failed wake never exposes diagnostics after the chat becomes a group', async (t) => {
  const { f, tick, update } = await setup(t);
  update('变化');
  await tick(2);
  f.store.data.bindings[0].chatType = 'group';
  await upstreamFailure(f, 'private diagnostics', 'network');
  assert.equal(f.replies.length, 1);
  assert.ok(!JSON.stringify(f.replies[0]).includes('private diagnostics'));
  assert.ok(JSON.stringify(f.replies[0]).includes('网络错误'));
});

test('a failed wake after a lost inbox acknowledgement still retries without a new change', async (t) => {
  const { f, db, tick, update } = await setup(t);
  const ack = t.mock.method(db, 'ackWake', () => {});
  update('未处理的变化');
  await tick(2);
  ack.mock.restore();
  await upstreamFailure(f);
  await tick(19);
  assert.equal(f.prompts('a1').length, 1);
  await tick(1);
  assert.equal(f.prompts('a1').length, 2);
  assert.ok(f.prompts('a1')[1].includes('未处理的变化'));
});

test('a person joining a failed wake gets one answer and the next identical retry stays quiet', async (t) => {
  const { f, tick, update } = await setup(t);
  update('检查进展');
  await tick(2);
  await f.send({ messageId: 'joined', rootId: 'om_1', content: '有进展吗' });
  await f.settle();
  await upstreamFailure(f);
  assert.equal(f.replies.length, 1);
  assert.ok(JSON.stringify(f.replies[0][3]).includes('Quota exhausted'));
  await tick(20);
  assert.ok(f.prompts('a1').at(-1)!.includes('检查进展'));
  await upstreamFailure(f);
  assert.equal(f.replies.length, 1);
});

test('an adopted topic whose agent is adopted again still belongs to its goal; it leads it no more until it is made the lead again', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const topic = f.holding('w2:p1');
  const db = new GoalStore(
    ':memory:',
    () => f.topics.now(),
    undefined,
    (session, input) => f.sessions.inputAcceptedAt(session, input),
  );
  const agent = { session: 'A', topicId: topic.id };
  const id = db.create(agent, { name: '交付', goal: '完成' }, topic.id);
  const monitor = new GoalMonitor(db, {
    topics: f.topics,
    asks: f.asks,
    refs: f.store.taskRefs,
    residents: () => false,
    log: (message) => assert.fail(message),
  });
  db.assign(agent, id, topic.id);
  const wake = async (head: string) => {
    db.edit({ session: 'other' }, id, { head });
    f.later(3 * 60000);
    await monitor.tick();
    await f.settle();
    return f.prompts('w2:p7').filter((prompt) => prompt.includes(head)).length;
  };
  await f.quit('w2:p1');
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').id, topic.id);
  assert.deepEqual(db.read(id).topicIds, [topic.id]);
  assert.equal(db.read(id).leadTopicId, undefined);
  assert.equal(await wake('没有负责会话时的进展'), 0);
  db.assign(agent, id, topic.id);
  assert.equal(await wake('重新指定以后的进展'), 1);
});
