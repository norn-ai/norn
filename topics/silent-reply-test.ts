import test from 'node:test';
import assert from 'node:assert/strict';
import { readyTopic, taskView, replyOf } from '../testing/fixtures.ts';
import { silentReply } from '../sessions/silent-reply.ts';

type Fixture = Awaited<ReturnType<typeof readyTopic>>;
async function start(t: test.TestContext, kind: 'claude' | 'codex' | 'agy') {
  const f = await readyTopic({ config: { kind } });
  t.after(f.close);
  f.endTurn('a1', '收到');
  await f.commit();
  f.replies.length = 0;
  return f;
}

async function answer(f: Fixture, kind: string, text: string, joined = false) {
  const log = f.rt.log(f.m.id);
  const sourceId = ['file', kind, 's', 'reply', null, 'silent', 0];
  log.emit('a1', { type: 'reply', text, phase: kind === 'codex' ? 'final' : 'progress', sourceId });
  log.emit('a1', {
    type: 'turn.ended',
    reason: 'completed',
    input: log.turnInput('a1'),
    joined: joined ? [log.lastInput('a1')!.id] : [],
    final: sourceId,
  });
  await f.settle();
}

for (const kind of ['codex', 'claude', 'agy'] as const) {
  test(kind + ' keeps the exact marker in history without posting for a Bridge input', async (t) => {
    const f = await start(t, kind);
    await f.topics.relay(f.t, { id: 'wake', text: '检查进展' });
    await f.settle();
    const text = ' \n' + silentReply + '  ';
    await answer(f, kind, text);
    assert.equal(f.replies.length, 0);
    assert.equal((taskView(f).outputs.at(-1)?.body as { text: string }).text.trim(), silentReply);
  });
  test(kind + ' sends a plain answer if a person joins a Bridge turn', async (t) => {
    const f = await start(t, kind);
    await f.topics.relay(f.t, { id: 'wake', text: '检查进展' });
    await f.settle();
    await f.send({ messageId: 'om_more', rootId: 'om_1', content: '有变化吗' });
    await f.settle();
    await answer(f, kind, silentReply, true);
    assert.equal(f.replies.length, 1);
    assert.ok(!JSON.stringify(f.replies).includes(silentReply));
  });
}

test('a continuation and a returned result with no waiting person can stay silent', async (t) => {
  const f = await start(t, 'codex');
  const log = f.rt.log(f.m.id);
  const parent = log.log.find((e) => e.type === 'turn.started')!.turnId!;
  const stream = f.rt.stream('a1');
  stream.emit({ type: 'turn.started', continuesTurnId: parent, deliveries: [] });
  stream.emit({ type: 'reply', phase: 'final', text: silentReply });
  stream.emit({ type: 'turn.ended', reason: 'completed' });
  await f.commit();
  await f.topics.relay(f.t, { id: 'returned', text: '其他话题的答复' });
  await f.settle();
  f.endTurn('a1', silentReply);
  await f.commit();
  assert.equal(f.replies.length, 0);
});

test('extra text and truncated marker are never swallowed', async (t) => {
  const f = await start(t, 'codex');
  await f.topics.relay(f.t, { id: 'wake', text: '检查进展' });
  await f.settle();
  f.says('a1', silentReply + '!');
  f.rt.stream('a1').reply(silentReply, true);
  await f.commit();
  assert.deepEqual(f.replies[0][3], replyOf(silentReply + '!'));
  assert.equal(f.replies.length, 2);
});

for (const joins of [false, true]) {
  test('Codex waits for the actual turn inputs when a person ' + (joins ? 'joins' : 'is only queued'), async (t) => {
    const f = await start(t, 'codex');
    await f.topics.relay(f.t, { id: 'wake', text: '检查进展' });
    await f.settle();
    await f.send({ messageId: 'om_more', rootId: 'om_1', content: '请确认' });
    await f.settle();
    const log = f.rt.log(f.m.id);
    const sourceId = ['file', 'codex', 's', 'reply', null, 'final', 0];
    log.emit('a1', { type: 'reply', text: silentReply, phase: 'final', sourceId });
    await f.commit();
    assert.equal(f.replies.length, 0);
    log.emit('a1', {
      type: 'turn.ended',
      reason: 'completed',
      input: log.turnInput('a1'),
      joined: joins ? [log.lastInput('a1')!.id] : [],
      final: sourceId,
    });
    await f.commit();
    assert.equal(f.replies.length, joins ? 1 : 0);
    assert.ok(!JSON.stringify(f.replies).includes(silentReply));
  });
}

test('a silent continuation leaves a completed topic task closed', async (t) => {
  const f = await start(t, 'codex');
  const task = f.topics.task(f.t);
  f.tasks.end(task, 'achieved', '交付');
  const stream = f.rt.stream('a1');
  stream.terminalTurn();
  f.endTurn('a1', silentReply);
  await f.commit();
  assert.equal(f.tasks.state(task), 'achieved');
  assert.equal(f.replies.length, 0);
});

for (const kind of ['claude', 'codex', 'agy'] as const) {
  test(kind + ' answers a person who joined after a silent segment on a completed task', async (t) => {
    const f = await start(t, kind);
    f.tasks.end(f.topics.task(f.t), 'achieved', '交付');
    const log = f.rt.log(f.m.id);
    const parent = log.log.find((e) => e.type === 'turn.started')!.turnId!;
    log.emit('a1', { type: 'turn.started', continuesTurnId: parent, deliveries: [] });
    const sourceId = ['file', kind, 's', 'reply', null, 'silent', 0];
    log.emit('a1', { type: 'reply', phase: kind === 'codex' ? 'final' : 'progress', sourceId, text: silentReply });
    await f.commit();
    assert.equal(f.replies.length, 0);
    await f.send({ messageId: 'om_more', rootId: 'om_1', content: '请确认' });
    await f.settle();
    log.emit('a1', { type: 'turn.ended', reason: 'completed', joined: [log.lastInput('a1')!.id], final: sourceId });
    await f.commit();
    assert.equal(f.replies.length, 1);
    assert.ok(!JSON.stringify(f.replies).includes(silentReply));
    assert.ok(!f.t.awaitingReply?.length);
  });
}
