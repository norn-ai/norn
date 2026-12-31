import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { askFixture } from '../testing/fixtures.ts';
import { PluginJournal } from './journal.ts';
import { PluginInputs } from './inputs.ts';

async function setup(t: test.TestContext) {
  const f = await askFixture();
  const open = () => new PluginJournal(path.join(f.store.dir, 'tasks.db'));
  let journal = open();
  let inputs = new PluginInputs(f, journal);
  t.after(() => {
    f.close();
    journal.db.close();
  });
  const request = { topicId: f.t.id, id: 'one', text: '检查记录' };
  return {
    f,
    request,
    get journal() {
      return journal;
    },
    get inputs() {
      return inputs;
    },
    async restart() {
      journal.db.close();
      await f.restartAsks();
      journal = open();
      inputs = new PluginInputs(f, journal);
    },
    pause() {
      f.sessions.unavailable(f.m.id, 'machine_offline', 'offline');
    },
    async resume() {
      f.sessions.reconnect(f.m.id, f.rt.log(f.m.id).head(), () => {});
      await f.settle();
    },
  };
}

test('concurrent send and replay after restart share one receipt and one delivery', async (t) => {
  const g = await setup(t);
  const { f, request } = g;
  const [a, b] = await Promise.all([1, 2].map(() => g.inputs.send('sample', request)));
  assert.ok('created' in a && a.created);
  assert.deepEqual(b, { ...a, created: false });
  await f.settle();
  assert.deepEqual(f.prompts('a1'), [request.text]);
  f.endTurn('a1', '完成');
  await f.commit();
  await g.restart();
  assert.deepEqual(await g.inputs.send('sample', request), b);
  assert.partialDeepStrictEqual(await g.inputs.send('sample', { ...request, text: '其他' }), { code: 'id_conflict' });
  await f.settle();
  assert.deepEqual(f.prompts('a1'), [request.text]);
  assert.partialDeepStrictEqual(g.journal.next('sample'), {
    type: 'turn.ended',
    kind: 'topic',
    inputs: ['one'],
    finalReply: { text: '完成' },
  });
});

test('send refuses busy or public sessions without consuming the id', async (t) => {
  const { f, inputs, request } = await setup(t);
  const send = () => inputs.send('sample', { ...request, onlyWhenIdle: true, ownerOnly: true });
  assert.partialDeepStrictEqual(await send(), { code: 'private_output_required' });
  f.store.data.bindings[0].chatType = 'p2p';
  await inputs.send('other', request);
  await f.settle();
  assert.partialDeepStrictEqual(await send(), { code: 'busy' });
  f.endTurn('a1', '完成');
  await f.commit();
  assert.partialDeepStrictEqual(await send(), { created: true, privateOutput: true });
});

for (const why of ['visibility change', 'disable', 'withdraw']) {
  test('queued plugin input is withdrawn on ' + why, async (t) => {
    const { f, request, journal, inputs, pause, resume } = await setup(t);
    f.store.data.bindings[0].chatType = 'p2p';
    pause();
    assert.partialDeepStrictEqual(await inputs.send('sample', { ...request, ownerOnly: true }), { created: true });
    await f.settle();
    assert.deepEqual(f.prompts('a1'), []);
    if (why === 'disable') await inputs.disable('sample');
    if (why === 'visibility change') f.store.data.bindings[0].chatType = 'group';
    if (why === 'withdraw') {
      assert.deepEqual(await inputs.withdraw('other', { inputs: ['one'] }), []);
      assert.deepEqual(await inputs.withdraw('sample', { inputs: ['one', 'one'] }), ['one']);
    }
    await resume();
    assert.deepEqual(f.prompts('a1'), []);
    assert.partialDeepStrictEqual(journal.next('sample'), {
      type: 'input.failed',
      kind: 'topic',
      reason: 'withdrawn',
      inputs: ['one'],
    });
  });
}

test('plugin-only turn errors are announced once until success', async (t) => {
  const { f, inputs, request } = await setup(t);
  f.store.data.bindings[0].chatType = 'p2p';
  const log = f.rt.log(f.m.id);
  let n = 0;
  async function run(ok = false) {
    await inputs.send('sample', { ...request, id: String(++n) });
    await f.settle();
    if (ok) f.endTurn('a1', '[[NORN_SILENT]]');
    else
      log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'Quota exhausted', category: 'quota' } });
    await f.commit();
  }
  await run();
  await run();
  assert.equal(f.replies.length, 1);
  await run(true);
  await run();
  assert.equal(f.replies.length, 2);
});

test('a different error does not reset earlier plugin notices and a human still gets an answer', async (t) => {
  const { f, inputs, request } = await setup(t);
  f.store.data.bindings[0].chatType = 'p2p';
  const log = f.rt.log(f.m.id);
  for (const [id, message] of ['First', 'Second', 'First'].entries()) {
    await inputs.send('sample', { ...request, id: String(id) });
    await f.settle();
    log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message, category: 'quota' } });
    await f.commit();
  }
  assert.equal(f.replies.length, 2);
  await f.topics.sendMessage(f.deps.app('a'), f.store.data.bindings[0], f.t, {
    messageId: 'person',
    content: '继续',
    sender: { id: 'owner', owner: true },
  });
  await f.settle();
  log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'First', category: 'quota' } });
  await f.commit();
  assert.equal(f.replies.length, 3);
});

test('an invalid withdrawal never cancels queued work', async (t) => {
  const { inputs, request, pause } = await setup(t);
  pause();
  await inputs.send('sample', request);
  await assert.rejects(inputs.withdraw('sample', undefined as never));
  assert.deepEqual(await inputs.withdraw('sample', { inputs: ['one'] }), ['one']);
});

test('a mixed turn reports the error once and counts it for following automatic retries', async (t) => {
  const { f, inputs, request } = await setup(t);
  f.store.data.bindings[0].chatType = 'p2p';
  const log = f.rt.log(f.m.id);
  for (const id of ['first', 'again']) {
    await inputs.send('sample', { ...request, id });
    await f.settle();
    if (id === 'first') {
      await f.topics.sendMessage(f.deps.app('a'), f.store.data.bindings[0], f.t, {
        messageId: 'person',
        content: '继续',
        sender: { id: 'owner', owner: true },
      });
      await f.settle();
    }
    log.endTurn('a1', log.turnInput('a1'), undefined, { error: { message: 'quota', category: 'quota' } });
    await f.commit();
    assert.equal(f.replies.length, 1);
  }
});

test('input outcomes identify the session kind even after its holder disappears', async (t) => {
  const { f, journal } = await setup(t);
  journal.subscriptions.set('sample', new Set(['input.failed']));
  for (const kind of ['topic', 'ask', 'schedule', 'run']) {
    const labels: Record<string, string> = { plugin: kind };
    if (kind === 'topic') labels.topic = 'gone';
    f.sessions.onOutcome!(journal.db, { session: 'gone', labels }, 1, {
      type: 'failed',
      inputs: ['unknown'],
      reason: 'closed',
    });
    const event = journal.next('sample')!;
    assert.partialDeepStrictEqual(event, { type: 'input.failed', session: 'gone', kind });
    journal.finish('sample', event.cursor);
  }
});

test('a replaced session cannot attribute a late turn to the current topic', async (t) => {
  const { f, journal } = await setup(t);
  journal.subscriptions.set('sample', new Set(['turn.ended']));
  f.sessions.onOutcome!(journal.db, { session: 'old', labels: { plugin: 'topic', topic: f.t.id } }, 1, {
    type: 'turn.ended',
    inputs: [],
    replied: true,
    interrupted: false,
    reason: 'completed',
  });
  const event = journal.next('sample')!;
  assert.partialDeepStrictEqual(event, { type: 'turn.ended', kind: 'topic', session: 'old' });
  assert.equal(event.topicId, undefined);
});
