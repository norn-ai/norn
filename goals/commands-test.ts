import test from 'node:test';
import assert from 'node:assert/strict';
import {
  askFixture,
  bash,
  coded,
  residentOpener,
  scheduleFixture,
  daily,
  commandsOf,
  wholeReads,
  readyTopic,
  agentTasksOf,
  topicViewsOf,
  refOf,
} from '../testing/fixtures.ts';
import { beginPrompted } from '../topics/api-topics.ts';
import { GoalStore } from './store.ts';
import { AgentGoals } from './agent-goals.ts';
import { waitingNote } from './waiting-note.ts';

const spec = { name: '检查', goal: '交付检查表' };
async function setup(t: test.TestContext, kind?: 'claude' | 'codex' | 'agy') {
  const f = await askFixture(kind);
  t.after(() => f.close());
  const store = new GoalStore(':memory:');
  const build = () => {
    const agentGoals = new AgentGoals(store, {
      topics: f.topics,
      asks: f.asks,
      views: topicViewsOf(f),
      runs: { inDirectChat: () => false },
    });
    f.api.tasks.deps.hooks = agentGoals;
    return { agentGoals, commands: commandsOf(f, [agentGoals]) };
  };
  let built = build();
  const run = async (op: string, body: object = {}, agent = 'a1') =>
    (await built.commands.run(f.m, 'goals', op, { agent, ...body })) as any;
  // The control plane stops and starts again, and the commands of the agents reach what runs now.
  const restart = async () => {
    await f.restartAsks();
    built = build();
  };
  return { f, store, run, agentGoals: built.agentGoals, restart };
}
test('topic scope rejects other goals without an existence oracle, requires a local ID only for ambiguous changes', async (t) => {
  const { f, run, store } = await setup(t);
  const hidden = store.create({ session: 'other' }, spec, 'other');
  assert.deepEqual((await run('show')).goals, []);
  const id = (await run('new', spec)).goals[0].id;
  const id2 = (await run('new', { ...spec, name: '复查' })).goals[0].id;
  assert.deepEqual((await run('show')).goals.map((g: any) => g.id).sort(), [id, id2].sort());
  await assert.rejects(
    run('head', { text: '就绪' }),
    (e) => e instanceof Error && e.message.includes(id) && e.message.includes(id2) && !e.message.includes(hidden),
  );
  for (const op of [
    'list',
    'topics',
    'rename',
    'merge',
    'leave',
    'join',
    'head',
    'show',
    'todo',
    'done',
    'end',
    'link',
  ]) {
    const attempt = (id: string) =>
      run(op, { id, into: id2, text: '修改', name: '修改', who: 'owner', topic: f.t.id, since: 0 }).then(
        () => assert.fail(op),
        (e) => e.message,
      );
    assert.equal(await attempt(hidden), await attempt('missing'));
  }
  assert.deepEqual(store.ids('other'), [hidden]);
  await assert.rejects(run('todo', { id, who: 'owner', text: '确认', topic: 'other' }));
  store.join({ owner: true }, id, 'removed');
  assert.deepEqual((await run('show', { id })).goals[0].topicIds, [f.t.id]);
  await run('head', { id, text: '就绪' });
  assert.equal(store.read(id).head, '就绪');
  await assert.rejects(run('new', { ...spec, name: '字'.repeat(17) }));
  await assert.rejects(run('head', { id, text: '两\n行' }));
  await assert.rejects(run('link', { id, url: 'javascript:alert(1)', title: '链接' }));
});

test('member turn can record work and finish agent items, but cannot end or answer for the owner', async (t) => {
  const { f, run, store } = await setup(t);
  f.t.memberMessages = [{ messageId: 'om_member', sender: { id: 'member', owner: false } }];
  const id = (await run('new', spec)).goals[0].id;
  await run('head', { text: '等确认' });
  await run('todo', { who: 'owner', text: '是否继续', options: ['继续', '暂停'] });
  await run('todo', { who: 'agent', text: '核对' });
  await assert.rejects(run('todo', { who: '未定', text: '核对' }));
  const [x, y] = store.read(id).todos;
  assert.deepEqual(x.options, ['继续', '暂停']);
  assert.equal(x.topicId, f.t.id);
  await assert.rejects(run('done', { todo: x.id }));
  await run('done', { todo: y.id });
  for (const outcome of ['achieved', 'dropped']) await assert.rejects(run('end', { outcome, reason: '完成' }));
  assert.equal(store.read(id).state, 'open');
  delete f.t.memberMessages;
  await run('done', { todo: x.id, answer: '继续' });
  await run('end', { outcome: 'achieved', reason: '完成' });
  assert.equal(store.read(id).state, 'done');
});

test("a turn that merges the owner's message, which brings the todos, with a member's lets the agent complete no todo of the owner; the next turn of the owner does", async (t) => {
  const { f, run, store } = await setup(t);
  f.store.data.bindings.find((b) => b.id === f.t.bindingId)!.access = 'replies';
  f.deps.turnNote = (topicId, said) => waitingNote(store, topicId, said);
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '默认用哪种格式？' });
  const [todo] = store.read(id).todos;
  // The terminal takes the first message only at the second try, by when the other one waits too, so that both go to the agent as one prompt.
  f.rt.on.prompt = () => {
    throw coded('agent_busy', '输入框里有内容');
  };
  await f.send({ messageId: 'om_owner', rootId: f.t.rootId, content: '先看一下' });
  const member = { senderId: 'ou_member', senderName: '赵六' };
  await f.send({ messageId: 'om_member', rootId: f.t.rootId, content: '用 CSV', ...member });
  await f.commit();
  await f.tick();
  await f.commit();
  const prompt = f.prompts('a1').at(-1)!;
  assert.ok(prompt.includes('先看一下') && prompt.includes(todo.id) && prompt.includes('用 CSV'), prompt);
  await assert.rejects(run('done', { todo: todo.id, answer: '用 CSV' }), /替群成员做事时不能完成所有者的待办/);
  assert.equal(store.read(id).todos[0].done, undefined);

  f.endTurn('a1', '好的');
  await f.commit();
  await f.send({ messageId: 'om_owner_2', rootId: f.t.rootId, content: '用 CSV' });
  await f.settle();
  await run('done', { todo: todo.id, answer: '用 CSV' });
  assert.equal(store.read(id).todos[0].done?.answer, '用 CSV');
});

// A turn of the agent of topic f.t that took a message of the owner and then one of a member, which first sends, while a todo of the owner
// waits. Then 50 more messages of members came, more than the topic remembers, and were taken back before the agent had them. The agent waits
// on a request meanwhile, so that they stay in the queue. refused says that the agent may not complete the todo now.
async function crowdedTurn(t: test.TestContext, first: (f: Awaited<ReturnType<typeof setup>>['f']) => Promise<void>) {
  const s = await setup(t);
  const { f, run, store } = s;
  f.store.data.bindings.find((b) => b.id === f.t.bindingId)!.access = 'replies';
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '默认用哪种格式？' });
  const [todo] = store.read(id).todos;
  const done = () => run('done', { todo: todo.id, answer: '用 CSV' });
  const refused = async () => {
    await assert.rejects(done(), /替群成员做事时不能完成所有者的待办/);
    assert.equal(store.read(id).todos[0].done, undefined);
  };
  f.rt.on.prompt = () => {
    throw coded('agent_busy', '输入框里有内容');
  };
  await f.send({ messageId: 'om_owner', rootId: f.t.rootId, content: '先看一下' });
  await first(f);
  await f.commit();
  await f.tick();
  await f.commit();
  assert.ok(f.prompts('a1').at(-1)!.includes('先看一下'));
  await refused();

  f.rt.requests.a1 = [bash];
  f.rt.stream('a1').open(bash.id as number);
  await f.commit();
  const later = Array.from({ length: 50 }, (_, i) => 'om_later_' + i);
  for (const messageId of later)
    await f.send({ messageId, rootId: f.t.rootId, content: '看看', senderId: 'ou_other', senderName: '钱七' });
  await f.topics.withdraw(
    f.t,
    later.map((x) => 'msg:' + x),
  );
  f.rt.requests.a1 = [];
  f.rt.stream('a1').emit({ type: 'request.closed', request: String(bash.id), how: 'answered' });
  await f.commit();
  const state = await f.sessions.get(f.t.session!);
  assert.deepEqual([state.current[0], state.queued], ['msg:om_owner', []]);
  assert.ok(f.t.memberMessages!.every((m) => later.includes(m.messageId)));
  return { ...s, done, refused, todo: () => store.read(id).todos[0] };
}

// In the turn under way, after a restart of the control plane, and in the turn with which the agent goes on by itself.
async function refusedThroughout({ f, refused, restart }: Awaited<ReturnType<typeof crowdedTurn>>) {
  await refused();
  await restart();
  await refused();
  const log = f.rt.log(f.m.id);
  const turn = log.log.findLast((e) => e.process === 'a1' && e.type === 'turn.started')!.turnId!;
  f.rt.stream('a1').emit({ type: 'turn.ended', input: log.turnInput('a1')!, backgroundPending: true });
  await f.commit();
  await f.commit();
  f.rt.stream('a1').emit({ type: 'turn.started', continuesTurnId: turn, deliveries: [] });
  await f.commit();
  await refused();
}

test("a member's message that only mentions the bot is that member's, though Bridge wrote its text: the owner's todo stays open however many messages of members come after it", async (t) => {
  const s = await crowdedTurn(t, async (f) => {
    const member = { senderId: 'ou_member', senderName: '赵六' };
    await f.send({ messageId: 'om_bare', rootId: f.t.rootId, content: '', mentionedBot: true, ...member });
  });
  assert.match(s.f.prompts('a1').at(-1)!, /赵六（群成员）\] （只 @ 了机器人/);
  assert.equal((await s.f.topics.actingMember(s.f.t))?.id, 'ou_member');
  await refusedThroughout(s);
  assert.equal((await s.f.topics.actingMember(s.f.t))?.id, 'ou_member');
});

test("a message that reached the agent without a record of its sender counts as a member's in a topic where members talk", async (t) => {
  const s = await crowdedTurn(t, async (f) => {
    const addInput = f.tasks.addInput.bind(f.tasks);
    f.tasks.addInput = () => {
      throw Error('disk I/O error');
    };
    await f.send({ messageId: 'om_unrecorded', rootId: f.t.rootId, content: '用 CSV', senderId: 'ou_member' });
    f.tasks.addInput = addInput;
  });
  assert.ok(s.f.prompts('a1').at(-1)!.includes('用 CSV'));
  assert.equal(s.f.tasks.inputByRef(s.f.topics.task(s.f.t), 'feishu:om_unrecorded'), undefined);
  await refusedThroughout(s);
});

test("a message that an earlier release recorded with its role alone is still its sender's: a member's keeps the owner's todo open, and the owner's lets the agent complete it", async (t) => {
  // Such a record has no more than the role, which says who wrote the text and so who sent it.
  const asEarlier = async (f: Awaited<ReturnType<typeof setup>>['f'], send: () => Promise<unknown>) => {
    const addInput = f.tasks.addInput.bind(f.tasks);
    let recorded = 0;
    f.tasks.addInput = (task, body, ref) => {
      const { source, ...rest } = body as { source: { topicId: string; role: string } };
      const input = addInput(task, { ...rest, source: { topicId: source.topicId, role: source.role } }, ref);
      recorded++;
      return input;
    };
    await send();
    f.tasks.addInput = addInput;
    assert.equal(recorded, 1);
  };
  const s = await crowdedTurn(t, (f) =>
    asEarlier(f, () =>
      f.send({ messageId: 'om_earlier', rootId: f.t.rootId, content: '用 CSV', senderId: 'ou_member' }),
    ),
  );
  const { f } = s;
  await s.refused();
  f.endTurn('a1', '好的');
  await f.commit();
  await asEarlier(f, () => f.send({ messageId: 'om_owner_2', rootId: f.t.rootId, content: '用 CSV' }));
  await f.settle();
  await s.done();
  assert.equal(s.todo().done?.answer, '用 CSV');
});

test("what Bridge itself gives the agent is no member's, however many members talk: a result, a schedule's run and a reminder leave the owner's todo to the agent", async (t) => {
  const { f, run, store } = await setup(t);
  f.store.data.bindings.find((b) => b.id === f.t.bindingId)!.access = 'replies';
  const id = (await run('new', spec)).goals[0].id;
  await f.send({ messageId: 'om_member', rootId: f.t.rootId, content: '看看', senderId: 'ou_other' });
  await f.settle();
  f.endTurn('a1', '好的');
  await f.commit();
  const gives = [
    () => f.topics.relay(f.t, { id: 'result', text: '另一个会话的结果' }),
    () => f.topics.promptRun(f.t, { messageId: 'om_run', content: '到点了' }),
    () => f.topics.tell(f.t, { id: 'reminder', text: '还有待办没处理' }),
  ];
  for (const give of gives) {
    await give();
    await f.commit();
    await run('todo', { who: 'owner', text: '默认用哪种格式？' });
    const todo = store.read(id).todos.at(-1)!;
    await run('done', { todo: todo.id, answer: '用 CSV' });
    assert.equal(store.read(id).todos.at(-1)!.done?.answer, '用 CSV');
    f.endTurn('a1', '好的');
    await f.commit();
  }
});

test('a todo is completed by its ID alone in a topic of several goals, and one of another goal is refused like one that does not exist', async (t) => {
  const { f, run, store } = await setup(t);
  await run('new', spec);
  const second = (await run('new', { ...spec, name: '复查' })).goals[0].id;
  await run('todo', { id: second, who: 'owner', text: '确认' });
  const [todo] = store.read(second).todos;
  assert.equal((await run('done', { todo: todo.id, answer: '可以' })).goals[0].id, second);
  assert.equal(store.read(second).todos[0].done?.answer, '可以');
  const hidden = store.create({ session: 'other' }, spec, 'other');
  store.add({ session: 'other' }, hidden, { who: { kind: 'owner' }, text: '别的任务', topicId: 'other' });
  const attempt = (todo: string) =>
    run('done', { todo }).then(
      () => assert.fail(),
      (e) => e.message,
    );
  assert.equal(await attempt(store.read(hidden).todos[0].id), await attempt('missing'));
  assert.equal(store.read(hidden).todos[0].done, undefined);
  assert.equal(f.t.state, 'open');
});

test('direct organizers manage any goal and page through local topic messages, a group follower blocks access', async (t) => {
  const { f, run, store, agentGoals } = await setup(t);
  const other = store.create({ session: 'other' }, spec, 'other');
  const child = await f.ask({ chat: '私聊' });
  const asked = await f.asked();
  await assert.rejects(run('list', {}, refOf(f, asked)));
  f.store.data.bindings[0].chatType = 'p2p';
  assert.equal((await run('list')).goals[0].id, other);
  await run('rename', { id: other, name: '改名' });
  await run('join', { id: other, topic: f.t.id });
  await run('link', { id: other, title: '产出', url: 'https://example.org' });
  assert.equal(store.read(other).links.length, 1);
  const reads = wholeReads(f.tasks);
  const task = f.store.links.idFor(f.t.id)!;
  f.tasks.addOutput(task, { text: '回复' });
  const page = await run('topics', { since: 0, limit: 1 });
  const next = await run('topics', { since: 0, limit: 1, offset: page.nextOffset });
  const both = [...page.topics, ...next.topics];
  assert.deepEqual(both.map((x) => x.topicId).sort(), [f.t.id, child.topicId].sort());
  const here = both.find((x) => x.topicId === f.t.id);
  assert.equal(here.goals[0].name, '改名');
  assert.deepEqual(
    here.messages.map((m: any) => m.text),
    ['one', '回复'],
  );
  assert.deepEqual(reads, []);
  await run('leave', { id: other, topic: f.t.id });
  const id = (await run('new', spec)).goals[0].id;
  await run('merge', { id, into: other });
  assert.equal((await run('show', { id })).goals[0].id, other);
  await run('end', { id, outcome: 'dropped', reason: '取消' });
  assert.deepEqual((await run('list')).goals, []);
  assert.equal((await run('list', { all: true })).goals.length, 1);
  const caller = { session: 'run', labels: {}, process: 'test', machine: f.m };
  await assert.rejects(agentGoals.run(caller, 'list', {}));
  const directRun = new AgentGoals(store, {
    topics: f.topics,
    asks: f.asks,
    views: topicViewsOf(f),
    runs: { inDirectChat: () => true },
  });
  await directRun.run(caller, 'head', { id, text: '检查' });
  assert.equal(store.read(id).head, '检查');
});

test('open and chat ask inherit, nested background ask and delegate use their initiating topic', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  await f.ask({ chat: undefined });
  await f.settle();
  await f.api.run(f.m, 'delegate', { agent: 'a2', title: '交办', text: '检查' });
  await f.settle();
  await run('todo', { who: 'owner', text: '确认' }, 'a3');
  assert.equal(store.read(id).todos[0].topicId, f.t.id);
  await assert.rejects(run('list', {}, 'a3'));
  const child = await f.api.run(f.m, 'open', { agent: 'a3', title: '派出', prompt: '执行' });
  const asked = await f.ask();
  await f.settle();
  assert.deepEqual(store.ids(child.topicId), [id]);
  assert.deepEqual(store.ids(asked.topicId), [id]);
});

test('task end adds only unfinished items and leaves the goal open, without a goal it adds nothing', async (t) => {
  const f = await readyTopic();
  t.after(() => f.close());
  const store = new GoalStore(':memory:');
  const hooks = new AgentGoals(store, {
    topics: f.topics,
    views: topicViewsOf(f),
    asks: { askOf: () => undefined, find: () => undefined, originTopic: () => undefined },
    runs: { inDirectChat: () => false },
  });
  const api = agentTasksOf(f, async () => 'root', { hooks });
  const end = () => api.run(f.m, 'end', { agent: 'a1', outcome: 'achieved', reason: '完成' });
  assert.equal((await end()).note, undefined);
  const id = store.create({ session: 's' }, spec, f.t.id);
  for (const text of ['检查表', '核对表'])
    store.add({ session: 's' }, id, { who: { kind: 'owner' }, text, topicId: f.t.id });
  store.finish({ session: 's' }, id, store.read(id).todos[0].id);
  const note = (await end()).note!;
  assert.ok(note.includes(id) && note.includes('核对表') && !note.includes('检查表') && note.includes('norn goal end'));
  assert.equal(store.read(id).state, 'open');
});
test('only active schedule runs in a direct chat have organizing access', async (t) => {
  const f = scheduleFixture();
  t.after(() => f.close());
  const s = f.schedules.add(daily);
  const caller = { labels: { plugin: 'schedule', schedule: s.id, run: '1' } };
  f.at('2026-11-06T09:00:00+08:00');
  await f.tick();
  await f.settle();
  assert.equal(f.schedules.inDirectChat(caller), false);
  f.store.data.bindings[0].chatType = 'p2p';
  assert.equal(f.schedules.inDirectChat(caller), true);
  caller.labels.run = '2';
  assert.equal(f.schedules.inDirectChat(caller), false);
});
test('resident organizes but its child does not inherit', async (t) => {
  const f = residentOpener();
  t.after(() => f.close());
  await f.send({ messageId: 'om_1', content: '检查' });
  await f.settle();
  const store = new GoalStore(':memory:');
  const hooks = new AgentGoals(store, {
    topics: f.topics,
    views: topicViewsOf(f),
    asks: { askOf: () => undefined, find: () => undefined, originTopic: () => undefined },
    runs: { inDirectChat: () => false },
  });
  f.api.tasks.deps.hooks = hooks;
  const commands = commandsOf(f, [hooks]);
  await commands.run(f.m, 'goals', 'list', { agent: 'a1' });
  await commands.run(f.m, 'goals', 'new', { agent: 'a1', ...spec });
  const child = await f.api.run(f.m, 'open', { agent: 'a1', title: '检查', prompt: '核对' });
  await f.settle();
  assert.deepEqual(store.ids(child.topicId), []);
});

test('a question to the owner that an agent decides by a convention says so, and only the owner decides it for good', async (t) => {
  const f = residentOpener();
  t.after(() => f.close());
  for (const messageId of ['om_1', 'om_2']) {
    await f.send({ messageId, content: '检查' });
    await f.settle();
    if (messageId === 'om_1') f.endTurn('a1', '好');
    await f.commit();
    await f.commit();
  }
  const store = new GoalStore(':memory:');
  const hooks = new AgentGoals(store, {
    topics: f.topics,
    views: topicViewsOf(f),
    asks: { askOf: () => undefined, find: () => undefined, originTopic: () => undefined },
    runs: { inDirectChat: () => false },
  });
  const commands = commandsOf(f, [hooks]);
  const run = async (op: string, body: object) =>
    ((await commands.run(f.m, 'goals', op, { agent: 'a1', ...body })) as any).goals[0];
  await run('new', spec);
  await run('todo', { who: 'owner', text: '先发哪台' });
  const { id, todos } = await run('todo', { who: 'agent', text: '写说明' });
  const [question, chore] = todos.map((todo: any) => todo.id);
  const convention = '发布先灰度一台';
  await assert.rejects(run('done', { todo: question, convention }), /--answer/);
  await assert.rejects(run('done', { todo: chore, answer: '写好了', convention }), /所有者的待办/);
  const doneOf = (goal: any) => {
    const { at, ...done } = goal.todos.find((todo: any) => todo.id === question).done;
    return done;
  };
  const byResident = { answer: '先发一台', decided: { by: 'resident', convention } };
  assert.deepEqual(doneOf(await run('done', { todo: question, answer: '先发一台', convention })), byResident);
  assert.deepEqual(doneOf(await run('done', { todo: question, answer: '发两台', convention })), byResident);
  assert.deepEqual(doneOf(await run('done', { todo: question })), byResident);
  // The owner says otherwise, in the direct chat as here or on a page.
  assert.deepEqual(doneOf(await run('done', { todo: question, answer: '全部一起发' })), { answer: '全部一起发' });
  await run('done', { todo: question, answer: '先发一台', convention });
  store.finish({ owner: true }, id, question, '不发了');
  assert.deepEqual(doneOf(await run('show', { id })), { answer: '全部一起发' });
});

test('open, chat ask and follow-up inputs identify their agent in both views', async (t) => {
  const { f } = await setup(t);
  f.t.opener = { owner: true, id: 'owner', name: 'owner-name' };
  const views = topicViewsOf(f);
  const roles: string[] = [];
  const senders: (string | undefined)[] = [];
  const inspect = (topic: typeof f.t) => {
    roles.push(views.recentMessages(topic).at(-1)!.role);
    senders.push(views.places(new Set([topic.id]), { cached: () => ({}) }).get(topic.id)?.lastMessage?.senderName);
  };
  await f.api.run(f.m, 'open', { agent: 'a1', title: '派出', prompt: '执行' });
  inspect(await f.asked());
  const child = await f.ask();
  const asked = await f.asked();
  inspect(asked);
  await f.again({ topic: child.topicId, text: '再核对' });
  await f.settle();
  inspect(asked);
  assert.deepEqual(roles, ['agent', 'agent', 'agent']);
  assert.deepEqual(senders, ['Agent', 'Agent', 'Agent']);
});

test('a legacy input without provenance is unknown even with an owner opener', async (t) => {
  const { f } = await setup(t);
  f.t.opener = { owner: true, id: 'owner', name: 'owner-name' };
  const views = topicViewsOf(f);
  f.t.rootId = 'old';
  f.t.messageIds.push('old');
  f.tasks.addInput(f.topics.task(f.t), { text: '旧消息' }, 'feishu:old');
  assert.deepEqual(
    [
      views.recentMessages(f.t).at(-1)!.role,
      views.places(new Set([f.t.id]), { cached: () => ({}) }).get(f.t.id)?.lastMessage?.senderName,
    ],
    ['unknown', undefined],
  );
});

test('a long message keeps its end, where an agent asks its question', async (t) => {
  const { f } = await setup(t);
  const views = topicViewsOf(f);
  const task = f.topics.task(f.t);
  const long = '开头。' + '过程。'.repeat(2000) + '要不要现在上线？';
  f.tasks.addOutput(task, { text: long });
  f.tasks.addOutput(task, { text: '完'.repeat(2000) });
  const [shortened, whole] = views.recentMessages(f.t).slice(-2);
  assert.ok(shortened.text.length <= 2000);
  assert.ok(shortened.text.startsWith('开头。'));
  assert.ok(shortened.text.endsWith('要不要现在上线？'));
  assert.match(shortened.text, /（中间省略 \d+ 个字符）/);
  assert.equal(whole.text, '完'.repeat(2000));
});

test('only explicit owner input counts as owner, including after member history expires', async (t) => {
  const { f } = await setup(t);
  const views = topicViewsOf(f);
  for (const [id, owner] of [
    ['member', false],
    ['owner', true],
  ] as const) {
    f.t.messageIds.push(id);
    f.topics.record(f.t, { messageId: id, content: id, sender: { id, name: id, owner } });
  }
  delete f.t.memberMessages;
  await f.topics.promptRun(f.t, { messageId: 'run', content: '检查' });
  await f.settle();
  assert.deepEqual(
    views.recentMessages(f.t).map((m) => [m.text, m.role]),
    [
      ['one', 'owner'],
      ['owner', 'owner'],
      ['检查', 'schedule'],
    ],
  );
});

test('Bridge prompts and schedule context do not become owner statements', async (t) => {
  const { f } = await setup(t);
  const views = topicViewsOf(f);
  f.t.messageIds.push('o');
  f.topics.record(f.t, {
    messageId: 'o',
    sender: { id: 'owner', owner: true },
    content: '确认',
    context: '自动化任务的消息',
  });
  const topic = beginPrompted(f.topics, f.deps.app(f.t.appId), f.store.data.bindings[0], 'api', {
    title: '接口',
    prompt: '执行',
    source: 'bridge',
  });
  await f.settle();
  assert.equal(views.recentMessages(topic)[0].role, 'bridge');
  assert.equal(views.recentMessages(f.t).at(-1)?.text, '确认');
});

test('an owner reply in a member topic can answer, mixed turns cannot, actingMember stays unchanged', async (t) => {
  const { f, run, store } = await setup(t);
  const member = { id: 'member', owner: false };
  f.t.opener = member;
  f.t.memberMessages = [{ messageId: 'm', sender: member }];
  f.topics.record(f.t, { messageId: 'o', content: '同意', sender: { id: 'owner', owner: true } });
  f.topics.record(f.t, { messageId: 'm', content: '继续', sender: member });
  const state = await f.sessions.get(f.t.session!);
  f.sessions.get = async () => state;
  state.current = ['msg:o'];
  state.turn = { confirmed: state.current };
  state.queued = ['msg:m'];
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '确认' });
  const todo = store.read(id).todos[0].id;
  await assert.rejects(run('done', { todo }));
  state.queued = [];
  assert.deepEqual(await f.topics.actingMember(f.t), member);
  await run('done', { todo });
  assert.ok(store.read(id).todos[0].done);
});

test('shared replies hide foreign todos and direct chat IDs on reads, writes and task end', async (t) => {
  const { f, run, store, agentGoals } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  const child = await f.api.run(f.m, 'open', { agent: 'a1', title: '私密标题', prompt: '执行' });
  await f.settle();
  for (const topicId of [child.topicId, undefined])
    store.add({ session: 's' }, id, { who: { kind: 'owner' }, text: '私密问题', topicId });
  const hidden = store.read(id).todos[0].id;
  await run('todo', { who: 'agent', text: '核对' });
  for (const result of [await run('show'), await run('head', { text: '已上线' })]) {
    const goal = result.goals[0];
    assert.deepEqual(
      goal.todos.map((x: any) => x.text),
      ['核对'],
    );
    assert.equal(goal.otherTodoCount, 2);
    assert.equal(goal.privateTopicCount, 1);
    assert.ok(!JSON.stringify(goal).includes(child.topicId));
  }
  assert.ok(!agentGoals.endNote(f.t.id).includes('私密问题'));
  await assert.rejects(run('done', { todo: hidden }));
  f.store.data.bindings[0].chatType = 'p2p';
  assert.equal((await run('show')).goals[0].todos.length, 3);
});

test('owner end is final for agent end, a new todo reopens except on a member turn', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  const end = () => run('end', { outcome: 'achieved', reason: '交付' });
  store.state({ owner: true }, id, 'dropped');
  const n = store.history().length;
  const reply = await end();
  assert.equal(store.read(id).state, 'dropped');
  assert.ok(reply.note);
  assert.equal(store.history().length, n);
  await run('todo', { who: 'owner', text: '复查' });
  assert.equal(store.read(id).state, 'open');
  await end();
  store.state({ owner: true }, id, 'done');
  await run('end', { outcome: 'dropped', reason: '取消' });
  assert.equal(store.read(id).state, 'done');
});

test('a member turn cannot reopen any ended goal', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  f.t.opener = { owner: false, id: 'member' };
  for (const actor of [{ session: 'other' }, { owner: true } as const]) {
    store.state(actor, id, 'done');
    await assert.rejects(run('todo', { who: 'agent', text: '继续' }));
    assert.equal(store.read(id).todos.length, 0);
    assert.equal(store.read(id).state, 'done');
  }
});

for (const op of ['open', 'ask', 'end'] as const)
  test('hook failures are logged after task ' + op, async (t) => {
    const { f } = await setup(t);
    const fail = () => {
      throw Error('hook-error');
    };
    f.api.tasks.deps.hooks = { opened: fail, endNote: fail };
    if (op === 'ask') await f.ask();
    if (op === 'open') await f.api.run(f.m, 'open', { agent: 'a1', title: '派出', prompt: '执行' });
    if (op === 'end') await f.api.run(f.m, 'end', { agent: 'a1', outcome: 'achieved', reason: '交付' });
    await f.settle();
    assert.ok(f.store.data.logs.some((x) => x.level === 'error' && x.message.includes('hook-error')));
    await f.ask({ chat: undefined });
    await f.api.run(f.m, 'delegate', { agent: 'a1', title: '交办', text: '处理' });
    await f.settle();
  });

test('closed intermediate ask preserves the origin of a live delegation', async (t) => {
  const { f, run } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  const mid = await f.ask({ chat: undefined });
  await f.settle();
  await f.api.run(f.m, 'delegate', { agent: 'a2', title: '交办', text: '处理' });
  await f.settle();
  f.asks.find(mid.topicId)!.state = 'closed';
  assert.equal((await run('show', {}, 'a3')).goals[0].id, id);
});

test('a direct topic followed by a group only sees its own todos, even by alias', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '他处的问题' });
  const hidden = store.read(id).todos[0].id;
  await f.ask({ chat: '私聊' });
  const agent = refOf(f, await f.asked());
  const target = store.create({ session: 'other' }, spec, 'other');
  store.merge({ session: 's' }, id, target);
  const attempt = (todo: string) =>
    run('done', { id, todo }, agent).then(
      () => assert.fail(),
      (e) => e.message,
    );
  assert.equal(await attempt(hidden), await attempt('missing'));
  const g = (await run('show', { id }, agent)).goals[0];
  assert.deepEqual(g.todos, []);
  assert.equal(g.otherTodoCount, 1);
});

const endedTurn = {
  type: 'turn.ended',
  session: 'test',
  cursor: '1',
  at: 1,
  reason: 'completed',
  replied: false,
  interrupted: false,
} as const;

test('an owner interjection cannot override a member turn through a chain of continuations', async (t) => {
  const { f, run, store } = await setup(t);
  const member = { id: 'member', owner: false };
  f.t.memberMessages = [{ messageId: 'm', sender: member }];
  f.topics.record(f.t, { messageId: 'm', content: '继续', sender: member });
  f.topics.record(f.t, { messageId: 'o', content: '确认', sender: { id: 'owner', owner: true } });
  f.topics.turnEnded(f.t, { ...endedTurn, turnId: 'first', inputs: ['msg:m'] });
  f.topics.turnEnded(f.t, { ...endedTurn, turnId: 'second', inputs: [], continuesTurnId: 'first' });
  const state = await f.sessions.get(f.t.session!);
  f.sessions.get = async () => state;
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '是否交付' });
  const todo = store.read(id).todos[0].id;
  for (const parent of ['first', 'second']) {
    state.turn = { continues: parent, confirmed: ['msg:o'] };
    state.current = ['msg:o'];
    await assert.rejects(run('done', { todo }));
    state.current = [];
    state.queued = ['msg:o'];
    await assert.rejects(run('end', { outcome: 'achieved', reason: '交付' }));
    state.queued = [];
  }
  state.turn = { confirmed: ['msg:o'] };
  state.current = ['msg:o'];
  await run('done', { todo });
  assert.ok(store.read(id).todos[0].done);
});

test('an owner turn in a member topic remains an owner turn when continued', async (t) => {
  const { f } = await setup(t);
  const member = { id: 'm', owner: false };
  f.t.opener = member;
  f.t.memberMessages = [{ messageId: 'm', sender: member }];
  f.topics.record(f.t, { messageId: 'o', content: '确认', sender: { id: 'owner', owner: true } });
  f.topics.turnEnded(f.t, { ...endedTurn, turnId: 'one', inputs: ['msg:o'] });
  f.topics.turnEnded(f.t, { ...endedTurn, turnId: 'two', inputs: [], continuesTurnId: 'one' });
  const state = await f.sessions.get(f.t.session!);
  f.sessions.get = async () => state;
  state.turn = { continues: 'two', confirmed: [] };
  state.current = [];
  state.queued = [];
  assert.equal(await f.topics.turnSender(f.t), 'owner');
  state.queued = ['msg:m'];
  assert.equal(await f.topics.turnSender(f.t), 'member');
});

test('lead requires an owner speaking in a private topic, joins once, names places, hides private IDs and releases', async (t) => {
  const { f, run, store } = await setup(t);
  const id = store.create({ session: 's' }, spec, 'old');
  await assert.rejects(run('lead', { id }));
  f.store.data.bindings[0].chatType = 'p2p';
  await assert.rejects(run('lead', { id }));
  await f.send({ messageId: 'om_2', rootId: 'om_1', content: '请负责' });
  await f.settle();
  const lead = await run('lead', { id });
  assert.equal(lead.goals[0].leadTopicId, f.t.id);
  assert.equal(lead.goals[0].places[0].title, f.t.title);
  assert.equal(lead.goals[0].places[0].lead, true);
  assert.equal(store.history().at(-1)?.topicId, f.t.id);
  await run('lead');
  const child = await f.ask();
  const asked = await f.asked();
  const visible = (await run('show')).goals[0];
  assert.ok(visible.places.some((p: any) => p.topicId === child.topicId && p.title === asked.title));
  const group = (await run('show', {}, refOf(f, asked))).goals[0];
  assert.equal(group.privateTopicCount, 1);
  assert.ok(!JSON.stringify(group).includes(f.t.id));
  await assert.rejects(run('unlead', { id }, refOf(f, asked)));
  f.t.memberMessages = [{ messageId: 'om_2', sender: { id: 'm', owner: false } }];
  await assert.rejects(run('unlead'));
  delete f.t.memberMessages;
  await run('unlead');
  assert.equal(store.read(id).leadTopicId, undefined);
  assert.deepEqual(store.ids(f.t.id), [id]);
});

test('a decision of a background session is its own, also when the resident asked for it', async (t) => {
  const { f, run, store } = await setup(t);
  f.store.residents.create(f.t.id);
  const id = (await run('new', spec)).goals[0].id;
  await f.ask({ chat: undefined });
  await f.settle();
  const convention = '发布先灰度一台';
  for (const [agent, by] of [
    ['a1', 'resident'],
    ['a2', 'agent'],
  ]) {
    const question = () => store.read(id).todos.find((todo) => todo.text === agent + ' 先发哪台')!;
    await run('todo', { who: 'owner', text: agent + ' 先发哪台' });
    await run('done', { todo: question().id, answer: '先发一台', convention }, agent);
    assert.equal(question().done!.decided!.by, by);
  }
});

test('a background session cannot lead on behalf of its private origin', async (t) => {
  const { f, run } = await setup(t);

  const id = (await run('new', spec)).goals[0].id;
  await f.ask({ chat: undefined });
  await f.settle();
  f.store.data.bindings[0].chatType = 'p2p';
  await assert.rejects(run('lead', { id }, 'a2'));
});

for (const op of ['done', 'end', 'reopen', 'lead', 'unlead']) {
  test('a queued owner message cannot authorize ' + op, async (t) => {
    const { f, run, store } = await setup(t);
    const id = (await run('new', spec)).goals[0].id;
    await run('todo', { who: 'owner', text: '确认上线' });
    const todo = store.read(id).todos[0].id;
    if (op === 'lead' || op === 'unlead') {
      f.store.data.bindings[0].chatType = 'p2p';
      if (op === 'unlead') store.assign({ session: 's' }, id, f.t.id);
    } else f.t.opener = { owner: false, id: 'member' };
    if (op === 'reopen') store.state({ owner: true }, id, 'done');
    f.topics.record(f.t, { messageId: 'later', content: '同意', sender: { id: 'owner', owner: true } });
    const state = await f.sessions.get(f.t.session!);
    state.current = ['bridge'];
    state.queued = ['msg:later'];
    state.turn = { confirmed: ['bridge'] };
    f.sessions.get = async () => state;
    const act = () => {
      if (op === 'reopen') return run('todo', { who: 'agent', text: '继续' });
      if (op === 'done') return run(op, { todo });
      if (op === 'end') return run(op, { outcome: 'achieved', reason: '交付' });
      return run(op);
    };
    await assert.rejects(act());
    state.current.push(...state.queued);
    state.turn.confirmed = state.current;
    state.queued = [];
    await act();
  });
}

test('a silent check stays out of recent goal messages and the place preview', async (t) => {
  const { f } = await setup(t);
  const views = topicViewsOf(f);
  await f.topics.relay(f.t, { id: 'check', text: '检查进展' });
  await f.settle();
  f.endTurn('a1', '[[NORN_SILENT]]');
  await f.commit();
  const place = views.places(new Set([f.t.id]), { cached: () => ({}) }).get(f.t.id);
  assert.ok(!JSON.stringify([place, views.recentMessages(f.t)]).includes('[[NORN_SILENT]]'));
});

for (const kind of ['codex', 'claude', 'agy'] as const) {
  test(kind + ' confirms the starting owner before the first reply', async (t) => {
    const { f, run, store } = await setup(t, kind);
    f.store.data.bindings[0].chatType = 'p2p';
    const id = store.create({ session: 's' }, spec);
    await f.send({ messageId: 'lead', rootId: 'om_1', content: '你来负责' });
    await f.settle();
    assert.deepEqual((await f.sessions.get(f.t.session!)).turn?.confirmed, ['msg:lead']);
    await run('lead', { id });
    assert.equal(store.read(id).leadTopicId, f.t.id);
  });
}

for (const op of ['lead', 'unlead', 'done', 'end', 'reopen']) {
  test('an unconfirmed owner interjection must wait before ' + op, async (t) => {
    const { f, store, run } = await setup(t);
    f.store.data.bindings[0].chatType = 'p2p';
    const id = (await run('new', spec)).goals[0].id;
    await run('todo', { who: 'owner', text: '是否发布' });
    const todo = store.read(id).todos[0].id;
    if (op === 'unlead') store.assign({ session: 's' }, id, f.t.id);
    if (op === 'reopen') store.state({ owner: true }, id, 'done');
    await f.topics.relay(f.t, { id: 'wake', text: '检查' });
    await f.settle();
    const log = f.rt.log(f.m.id);
    log.emit('a1', { type: 'reply', phase: 'progress', text: '核对中' });
    await f.commit();
    await f.send({ messageId: 'later', rootId: 'om_1', content: '其他问题' });
    await f.settle();
    const action = () => {
      if (op === 'reopen') return run('todo', { who: 'agent', text: '补充' });
      if (op === 'done') return run(op, { todo });
      if (op === 'end') return run(op, { outcome: 'achieved', reason: '交付' });
      return run(op);
    };
    assert.ok((await f.sessions.get(f.t.session!)).current.includes('msg:later'));
    await assert.rejects(action(), /稍后|再试/);
    const delivery = log.lastInput('a1')!.id;
    if (op === 'lead') {
      log.emit('a1', { type: 'turn.ended', input: log.turnInput('a1'), joined: [], reason: 'completed' });
      await f.commit();
      await assert.rejects(action());
      log.emit('a1', { type: 'turn.started', input: delivery, deliveries: [delivery] });
    } else log.emit('a1', { type: 'reply', phase: 'progress', text: '已收到', deliveries: log.turnInputs('a1') });
    await f.commit();
    await action();
  });
}
test('a member restricts queued, delivered and confirmed inputs alike', async (t) => {
  const { f } = await setup(t);
  const member = { owner: false, id: 'member' };
  f.topics.record(f.t, { messageId: 'm', sender: member, content: '提问' });
  f.topics.record(f.t, { messageId: 'o', sender: { owner: true, id: 'owner' }, content: '回复' });
  const state = await f.sessions.get(f.t.session!);
  f.sessions.get = async () => state;
  state.turn = { confirmed: ['msg:o'] };
  state.current = ['msg:o'];
  state.queued = ['msg:m'];
  assert.equal(await f.topics.turnSender(f.t), 'member');
  state.current.push(...state.queued);
  state.queued = [];
  assert.equal(await f.topics.turnSender(f.t), 'member');
  state.turn.confirmed.push('msg:m');
  assert.equal(await f.topics.turnSender(f.t), 'member');
});

test('pending owner checks the resolved todo and goal even with padded IDs after a merge', async (t) => {
  const { f, store, run } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  await run('todo', { who: 'owner', text: '是否发布' });
  const todo = store.read(id).todos[0].id;
  const target = store.create({ owner: true }, { ...spec, name: '合并后' });
  store.merge({ owner: true }, id, target);
  store.state({ owner: true }, target, 'done');
  f.topics.record(f.t, { messageId: 'later', content: '其他问题', sender: { id: 'owner', owner: true } });
  const state = await f.sessions.get(f.t.session!);
  state.current = ['bridge', 'msg:later'];
  state.turn = { confirmed: ['bridge'] };
  f.sessions.get = async () => state;
  const n = store.history().length;
  for (const key of [id + ' ', target]) {
    await assert.rejects(run('todo', { id: key, who: 'agent', text: '继续' }), /稍后|再试/);
    await assert.rejects(run('done', { id: key, todo }), /稍后|再试/);
    await assert.rejects(run('done', { id: key, todo: todo + ' ' }), /稍后|再试/);
  }
  assert.equal(store.history().length, n);
  state.turn.confirmed = state.current;
  await run('done', { id: id + ' ', todo: todo + ' ' });
  assert.ok(store.read(target).todos[0].done);
});

test('a topic names itself, organizers name other topics, every topic is listed with its name', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  assert.equal((await run('label', { text: '主要开发' })).goals[0].places[0].label, '主要开发');
  for (const text of ['字'.repeat(17), '两\n行', ' ']) await assert.rejects(run('label', { text }));
  await run('label', { text: '字'.repeat(16) });
  store.join({ owner: true }, id, 'other');
  await assert.rejects(run('label', { text: '评审', topic: 'other' }));
  await assert.rejects(run('join', { id, topic: f.t.id, label: '评审' }));
  f.store.data.bindings[0].chatType = 'p2p';
  await run('join', { id, topic: f.t.id, label: '评审 !310' });
  const goal = (await run('show')).goals[0];
  assert.deepEqual(
    goal.places.map((p: any) => p.label),
    ['评审 !310'],
  );
  assert.equal(goal.labels, undefined);
  await assert.rejects(run('join', { id, topic: f.t.id, label: '字'.repeat(17) }));
  await run('label', { text: '群里的原始反馈', topic: f.t.id });
  assert.deepEqual(store.read(id).labels, { [f.t.id]: '群里的原始反馈' });
  store.move({ owner: true }, id, f.t.id, null);
  await assert.rejects(run('label', { id, text: '加回', topic: f.t.id }));
  await assert.rejects(run('join', { id, topic: f.t.id, label: '加回' }));
  assert.deepEqual(store.ids(f.t.id), []);
});

test('a member turn cannot name sessions', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  await run('label', { text: '主要开发' });
  f.t.memberMessages = [{ messageId: 'om_member', sender: { id: 'member', owner: false } }];
  await assert.rejects(run('label', { text: '改掉' }));
  f.store.data.bindings[0].chatType = 'p2p';
  await assert.rejects(run('join', { id, topic: f.t.id, label: '改掉' }));
  assert.deepEqual(store.read(id).labels, { [f.t.id]: '主要开发' });
});

test('a name is visible only where the topic title is', async (t) => {
  const { f, run, store } = await setup(t);
  const id = (await run('new', spec)).goals[0].id;
  f.store.data.bindings[0].chatType = 'p2p';
  await run('label', { text: '私聊里的名称' });
  await f.ask();
  const agent = refOf(f, await f.asked());
  assert.ok(!JSON.stringify(await run('show', {}, agent)).includes('私聊里的名称'));
  assert.ok(JSON.stringify(await run('show')).includes('私聊里的名称'));
  assert.equal(store.read(id).labels[f.t.id], '私聊里的名称');
});
