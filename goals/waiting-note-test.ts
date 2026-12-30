import test from 'node:test';
import assert from 'node:assert/strict';
import { coded, promptsOf, readyTopic, topicViewsOf, type TopicOptions } from '../testing/fixtures.ts';
import { topicConsumer } from '../topics/topics.ts';
import { GoalStore } from './store.ts';
import { waitingNote } from './waiting-note.ts';
import type { NewTodo } from './store.ts';

const agent = { session: 'organizer' };
const member = { senderId: 'ou_member', senderName: '赵六' };
const forMembers: TopicOptions = { config: { openToMembers: true }, binding: { access: 'members' } };

// An open topic whose agent is free, and a goal that the topic belongs to, with the note wired as server.ts wires it. ask records a todo of
// the owner that was asked in the topic, unless the fields say otherwise; say sends a message of the owner in the thread, and got
// resolves to what the agent has been given since the start.
async function setup(t: test.TestContext, options?: TopicOptions) {
  const f = await readyTopic(options);
  t.after(() => f.close());
  const store = new GoalStore(':memory:');
  f.deps.turnNote = (topicId, said) => waitingNote(store, topicId, said);
  const goal = store.create(agent, { name: '导出报表', goal: '交付按月导出' }, f.t.id);
  const endTurn = async () => {
    f.endTurn('a1', '好的');
    await f.commit();
  };
  await endTurn();
  f.rt.calls.length = 0;
  f.replies.length = 0;
  let n = 1;
  return {
    f,
    store,
    goal,
    endTurn,
    ask(text: string, fields: Partial<NewTodo> = {}) {
      store.add(agent, goal, { who: { kind: 'owner' }, topicId: f.t.id, text, ...fields });
      return store.read(goal).todos.find((todo) => todo.text === text)!.id;
    },
    async say(content: string, fields: object = {}) {
      await f.send({ messageId: 'om_say_' + ++n, rootId: 'om_1', content, ...fields });
      await f.settle();
    },
    got: () => promptsOf(f),
  };
}

test('a message that starts a turn brings the open todos of the owner that were asked in this topic, and only those', async (t) => {
  const { f, store, goal, ask, say, got, endTurn } = await setup(t);
  await say('先看一下');
  assert.deepEqual(got(), ['先看一下']);
  await endTurn();

  const format = ask('默认用哪种格式？');
  const done = ask('要不要表头？');
  store.finish(agent, goal, done);
  store.join(agent, goal, 'other');
  ask('别的话题里的问题', { topicId: 'other' });
  ask('没有话题的问题', { topicId: undefined });
  ask('Agent 自己的事', { who: { kind: 'agent' } });
  ask('同事的事', { who: { kind: 'person', name: '赵六' } });
  await say('用 CSV');
  const [, prompt] = got();
  assert.ok(prompt.startsWith('用 CSV\n\n'));
  assert.ok(prompt.includes(format) && prompt.includes('默认用哪种格式？'));
  assert.ok(prompt.includes('norn goal done --todo <ID>'));
  for (const text of ['要不要表头', '别的话题', '没有话题', 'Agent 自己的事', '同事的事'])
    assert.ok(!prompt.includes(text), text);

  // What joins the turn under way brings nothing, and nor does the next turn once the todo is done.
  await say('再快一点');
  assert.equal(got()[2], '再快一点');
  store.finish(agent, goal, format);
  await endTurn();
  await say('下一件');
  assert.equal(got()[3], '下一件');
});

test('the todos of a goal that ended, and of one that the topic no longer belongs to, are not brought', async (t) => {
  const { f, store, goal, ask, say, got, endTurn } = await setup(t);
  ask('默认用哪种格式？');
  store.state(agent, goal, 'dropped');
  await say('一');
  await endTurn();
  store.state(agent, goal, 'open');
  store.move({ owner: true }, goal, f.t.id, null);
  await say('二');
  assert.deepEqual(got(), ['一', '二']);
});

test('only the agent sees the todos: not the thread, the session as the console reads it, the task or the messages of the topic', async (t) => {
  const { f, ask, say, got } = await setup(t);
  const id = ask('默认用哪种格式？');
  await say('先看一下');
  assert.ok(got()[0].includes(id));
  const { events } = await f.sessions.events([f.t.session!], { types: ['input'], limit: 10 });
  const task = f.tasks.get(f.store.links.idFor(f.t.id)!);
  const messages = topicViewsOf(f).recentMessages(f.t);
  assert.deepEqual(
    messages.map(({ role, text }) => [role, text]),
    [
      ['owner', 'one'],
      ['agent', '好的'],
      ['owner', '先看一下'],
    ],
  );
  for (const seen of [events, task, f.replies, f.api, f.store.data]) {
    const text = JSON.stringify(seen);
    assert.ok(!text.includes(id) && !text.includes('默认用哪种格式'), text);
  }
  assert.equal(await f.topics.turnSender(f.t), 'owner');
});

test('a turn for a member of the group brings no todo of the owner, and the next one for the owner does', async (t) => {
  const { f, ask, say, got, endTurn } = await setup(t, forMembers);
  const id = ask('默认用哪种格式？');
  await say('帮我看下', member);
  await endTurn();
  await say('用 CSV');
  assert.equal(got()[0], '[赵六（群成员）] 帮我看下');
  assert.ok(got()[1].includes(id));
  assert.equal(f.replies.length, 1);
});

test('what another session hands to a topic that a member opened brings no todo of the owner', async (t) => {
  const { f, ask, got } = await setup(t, forMembers);
  ask('默认用哪种格式？');
  f.t.opener = { id: 'ou_member', name: '赵六', owner: false };
  await f.topics.handOff({ external: topicConsumer(f.t.id) }, { id: 'report', text: '做完了' });
  await f.settle();
  assert.deepEqual(got(), ['做完了']);
});

test('what another session hands to the topic brings the todos when it starts a turn', async (t) => {
  const { f, ask, got } = await setup(t);
  const id = ask('默认用哪种格式？');
  await f.topics.handOff({ external: topicConsumer(f.t.id) }, { id: 'report', text: '做完了' });
  await f.settle();
  assert.ok(got()[0].startsWith('做完了\n\n') && got()[0].includes(id));
  await f.topics.handOff({ external: topicConsumer(f.t.id) }, { id: 'second', text: '又做完了' });
  await f.settle();
  assert.equal(got()[1], '又做完了');
});

test('an input that goes to the agent again after a restart brings the same todos, whatever became of them meanwhile', async (t) => {
  const { f, store, goal, ask, say, got } = await setup(t);
  const id = ask('默认用哪种格式？');
  f.rt.down = coded('client_offline', '机器离线');
  await say('先看一下');
  await f.restart(() => store.finish(agent, goal, id));
  // The machine got none of the tries so far.
  f.rt.calls.length = 0;
  f.rt.down = undefined;
  await f.tick();
  await f.commit();
  assert.equal(got().length, 1);
  assert.ok(got()[0].startsWith('先看一下\n\n') && got()[0].includes(id));
});

test('a few todos are listed with the beginning of their questions, and the rest are counted', async (t) => {
  const { ask, say, got, store, goal } = await setup(t);
  const ids = Array.from({ length: 8 }, (_, i) => ask(`问题${i}：` + '长'.repeat(180) + '结尾'));
  await say('先看一下');
  const [prompt] = got();
  const listed = ids.filter((id) => prompt.includes(id));
  assert.deepEqual(listed, ids.slice(0, listed.length));
  assert.ok(listed.length > 0 && listed.length < ids.length);
  assert.ok(prompt.includes(`${ids.length - listed.length} 条`));
  assert.ok(prompt.includes('问题0') && !prompt.includes('结尾'));
  assert.ok(prompt.length < 1000, String(prompt.length));
  for (const id of ids.slice(listed.length)) store.finish(agent, goal, id);
});

test('an answer sent from the page does not bring the todo that it answers, which the page has yet to complete', async (t) => {
  const { ask, say, got, endTurn, store, goal } = await setup(t);
  const format = ask('默认用 **哪种** 格式？CSV 还是 Excel，见 [说明](https://example.org/a)。');
  const header = ask('要不要表头？');
  await say('> 默认用 哪种 格式？\n用 CSV');
  assert.ok(!got()[0].includes(format) && got()[0].includes(header));
  await endTurn();
  store.finish(agent, goal, format, '用 CSV');
  await say('要不要表头？\n要');
  assert.equal(got()[1], '要不要表头？\n要');
});

test('an answer that quotes what several todos begin with leaves none of them out, and one that quotes a single todo leaves out that one', async (t) => {
  const { ask, say, got, endTurn } = await setup(t);
  const first = ask('请确认。A 要上线吗？');
  const second = ask('请确认。B 要上线吗？');
  const other = ask('要不要表头？');
  await say('> 请确认。\nA 可以上线');
  for (const id of [first, second, other]) assert.ok(got()[0].includes(id));
  await endTurn();
  await say('> 要不要表头？\n要');
  assert.ok(got()[1].includes(first) && got()[1].includes(second) && !got()[1].includes(other));
});

test('a command for the agent goes alone, and a goal store that cannot be read costs only the note', async (t) => {
  const { f, ask, say, got, endTurn } = await setup(t);
  ask('默认用哪种格式？');
  await say('/compact');
  assert.deepEqual(got(), ['/compact']);
  await endTurn();
  f.deps.turnNote = () => {
    throw Error('database is locked');
  };
  await say('继续');
  assert.equal(got()[1], '继续');
});
