import test from 'node:test';
import { assert, promptsOf } from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';

// What an agent asked and delegated in a topic that adopted it stays its own once the owner adopts its conversation again (see
// readoptFixture): the report comes back once, and the agent may go on with it. A result that nobody can take reaches the owner.

type Fixture = Awaited<ReturnType<typeof readoptFixture>>;

const minutes = (n: number) => n * 60000;

// The agent ref delegates 修登录, whose agent is a2 in a fixture without another topic; resolves to the id of the background session.
async function delegate(f: Fixture, ref: string) {
  const { topicId } = await f.api.run(f.m, 'delegate', { agent: ref, title: '修登录', text: '把登录修好' });
  await f.settle();
  return topicId;
}
// The delegated agent a2 reports what and ends its turn.
async function report(f: Fixture, what: string) {
  await f.api.run(f.m, 'end', { agent: 'a2', outcome: 'achieved', reason: what });
  f.endTurn('a2', '改动都合并了');
}
const owed = (f: Fixture, id: string) => f.store.data.asks.find((a) => a.id === id)!.delegation!.owed;
// What the bot sent into the direct chat of the owner outside any thread since the last call.
function inPerson(f: Fixture) {
  const sent = f.feishu().filter((x) => Array.isArray(x) && x[1] === 'oc_dm' && x.length === 3) as unknown[][];
  return sent.map((x) => JSON.stringify(x[2]));
}

test('the report of a delegation reaches the agent once, whether it comes before its conversation is adopted again or after, and is owed no more', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const id = await delegate(f, 'w2:p1');
  await f.quit('w2:p1');
  await report(f, '登录修好了');
  await f.commit();
  await f.restartAsks();
  f.start('w2:p7');
  const root = f.store.data.topics.find((x) => x.adopted)!.rootId;
  await f.adopt('私聊', 'w2:p7');
  assert.equal(f.holding('w2:p7').rootId, root);
  assert.deepEqual([f.times('登录修好了'), owed(f, id)], [1, false]);
  f.endTurn('w2:p7');
  await f.commit();
  // The agent goes on with the delegation that it made before it quit, and hears of it as before.
  await f.api.run(f.m, 'delegate', { agent: 'w2:p7', topic: id, text: '再加上注销' });
  await f.settle();
  await report(f, '注销也加好了');
  await f.commit();
  await f.restartAsks();
  assert.deepEqual([f.times('登录修好了'), f.times('注销也加好了'), owed(f, id)], [1, 1, false]);
});

test('a report on its way to the delegator as the control plane stops is handed over when it is back', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  const id = await delegate(f, 'w2:p1');
  await report(f, '登录修好了');
  // The hand-over begins and never ends, as in a control plane that is killed then.
  await new Promise<void>((begun) => {
    f.topics.handOff = () => {
      begun();
      return new Promise(() => {});
    };
    void f.runtimes.commit(f.m);
  });
  await f.restartAsks();
  assert.deepEqual([f.times('登录修好了'), owed(f, id)], [1, false]);
});

test('what comes of a delegation whose delegator is gone is told to the owner in person, once, also when Feishu refuses it at first and the control plane restarts', async (t) => {
  const f = await readoptFixture(t);
  await f.ended('评审群');
  f.start('w2:p7');
  await f.adopt('评审群', 'w2:p7');
  const id = await delegate(f, 'w2:p7');
  const { send } = f.deps;
  let refused = 0;
  f.deps.send = async () => {
    refused++;
    throw Error('network error');
  };
  f.store.data.bindings = f.store.data.bindings.filter((b) => b.name !== '评审群');
  await f.topics.lifecycle.unbind('review');
  await report(f, '登录修好了');
  await f.commit();
  assert.ok(refused > 0);
  assert.equal(owed(f, id), false);
  f.deps.send = send;
  await f.restartAsks();
  f.later(minutes(11));
  await f.tick();
  await f.tick();
  await f.restartAsks();
  f.later(minutes(61));
  await f.tick();
  const told = inPerson(f);
  assert.equal(told.length, 1);
  assert.ok(told[0].includes('修登录') && told[0].includes('登录修好了') && told[0].includes('改动都合并了'), told[0]);
});

for (const accepted of [false, true]) {
  test(`a result on its way to the owner in person as the control plane stops, ${accepted ? 'which Feishu had taken' : 'which Feishu had not got'}, is told once when it is back`, async (t) => {
    const f = await readoptFixture(t);
    f.start('w2:p1');
    await f.adopt('评审群', 'w2:p1');
    const id = await delegate(f, 'w2:p1');
    f.store.data.bindings = f.store.data.bindings.filter((b) => b.name !== '评审群');
    await f.topics.lifecycle.unbind('review');
    await report(f, '登录修好了');
    const { send } = f.deps;
    // The message to the owner begins and never ends, as in a control plane that is killed then.
    await new Promise<void>((begun) => {
      f.deps.send = async (...args) => {
        if (accepted) await send(...args);
        begun();
        return new Promise(() => {});
      };
      void f.runtimes.commit(f.m);
    });
    f.deps.send = send;
    await f.restartAsks();
    await f.tick();
    await f.tick();
    const told = inPerson(f);
    assert.equal(told.length, 1);
    assert.ok(told[0].includes('登录修好了'), told[0]);
    assert.equal(owed(f, id), false);
  });
}

test('two results that nobody takes any more are each told to the owner, also when they say the same', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  await delegate(f, 'w2:p1');
  await delegate(f, 'w2:p1');
  f.store.data.bindings = f.store.data.bindings.filter((b) => b.name !== '评审群');
  await f.topics.lifecycle.unbind('review');
  for (const agent of ['a2', 'a3']) {
    await f.api.run(f.m, 'end', { agent, outcome: 'achieved', reason: '改动都合并了' });
    f.endTurn(agent, '登录修好了');
  }
  await f.commit();
  await f.tick();
  assert.equal(inPerson(f).length, 2);
});

test('a request that could not start, whose asker is gone, is told to the owner in person', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  let fail!: (e: Error) => void;
  const started = new Promise<never>((_, reject) => (fail = reject));
  f.rt.on.start = () => started;
  await f.api.run(f.m, 'ask', { agent: 'w2:p1', title: '查日志', text: '看看昨晚的日志' });
  f.store.data.bindings = f.store.data.bindings.filter((b) => b.name !== '评审群');
  await f.topics.lifecycle.unbind('review');
  fail(Error('no terminal'));
  await f.settle();
  const told = inPerson(f);
  assert.equal(told.length, 1);
  assert.ok(told[0].includes('查日志'), told[0]);
});

test('only the topic that delegated may extend the delegation: an agent of another conversation, and the same conversation in another chat, are strangers to it', async (t) => {
  const f = await readoptFixture(t);
  for (const [i, from, others] of [
    [1, '私聊', ['评审群', '个人助手']],
    [2, '评审群', ['私聊', '个人助手']],
  ] as const) {
    const session = 's-own-' + i;
    f.start(`w${i}:p1`, { session });
    await f.adopt(from, `w${i}:p1`);
    const { topicId } = await f.api.run(f.m, 'delegate', { agent: `w${i}:p1`, title: '修登录', text: '把登录修好' });
    await f.settle();
    await f.quit(`w${i}:p1`);
    const more = (ref: string) => f.api.run(f.m, 'delegate', { agent: ref, topic: topicId, text: '再加上注销' });
    f.start(`w${i}:p2`, { session: 's-other' });
    await f.adopt(from, `w${i}:p2`);
    await assert.rejects(more(`w${i}:p2`), /不是你交办的/);
    for (const [n, name] of others.entries()) {
      f.start(`w${i}:p${n + 3}`, { session });
      await f.adopt(name, `w${i}:p${n + 3}`);
      await assert.rejects(more(`w${i}:p${n + 3}`), /不是你交办的/, `${from} → ${name}`);
      await f.quit(`w${i}:p${n + 3}`);
    }
    // Adopted again in the chat where it delegated, the agent has its topic back and may go on with the delegation.
    f.start(`w${i}:p9`, { session });
    await f.adopt(from, `w${i}:p9`);
    await more(`w${i}:p9`);
    await f.quit(`w${i}:p2`);
  }
  assert.equal(f.times('再加上注销'), 2);
});

test('an agent whose conversation goes on in another chat is another agent to one that it asked there', async (t) => {
  const f = await readoptFixture(t);
  f.start('w2:p1');
  await f.adopt('评审群', 'w2:p1');
  const { topicId: asked } = await f.api.run(f.m, 'ask', {
    agent: 'w2:p1',
    chat: '个人助手',
    title: '评审 MR',
    text: '请评审',
  });
  await f.settle();
  await f.quit('w2:p1');
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  await f.api.run(f.m, 'continue', { agent: 'w2:p7', topic: asked, text: '再看一遍' });
  await f.settle();
  assert.match(f.prompts('a2').at(-1)!, /^\[来自话题「.+」的 Agent\] 再看一遍$/);
});
