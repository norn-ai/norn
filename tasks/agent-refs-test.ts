import test from 'node:test';
import {
  askFixture,
  assert,
  at,
  bash,
  commandsOf,
  openerFixture,
  readyTopic,
  requestTopic,
  residentFixture,
  topicFixture,
  webapp,
  withProjects,
} from '../testing/fixtures.ts';
import { readoptFixture } from '../testing/readopt.ts';
import { AgentRefs } from './agent-refs.ts';
import type { DepsOf } from '../testing/fixtures.ts';
import type { RefAnswer, RefMatch, RefsAnswer, UnrefAnswer } from './agent-refs.ts';
import type { ScheduleRun } from '../schedules/schedules.ts';

// The links that the tasks of topics and background asks hold (see agent-refs.ts): norn task ref, unref and refs, the holders that the links
// of an event find, and the input handed to a holder. The topic is f.t, whose agent is a1; the agent of the first background ask is a2.

type AskFixture = Awaited<ReturnType<typeof askFixture>>;

const mr = 'https://code.example.com/team/app/merge_requests/12';
const now = at('2026-12-23T10:00:00+08:00');

// A fixture without background asks has none to hold a link or to hand an input to.
const noAsks: DepsOf<typeof AgentRefs>['asks'] = {
  askOf: () => undefined,
  find: () => undefined,
  handOff: async () => false,
};

// The links of fixture f as the composition root builds them: the records in the collection of the store of f, which forgets those of a topic
// with the record of the topic, and the commands registered with those of f, its topics and its background asks when it has them. runs and
// apiRuns say which callers are runs of automation tasks and runs through the interface; none are by default. The sessions of f ask the links
// whether their agents may read the full text of an input, as server.ts has them do. refs.attach, detach and listed run norn task ref, unref
// and refs as an agent.
function refsOf(
  f: Parameters<typeof commandsOf>[0] &
    Pick<Awaited<ReturnType<typeof readyTopic>>, 'm' | 'store' | 'tasks' | 'dir' | 'fake'>,
  {
    runs = { runOf: () => undefined },
    apiRuns = { holds: () => false },
  }: Partial<Pick<DepsOf<typeof AgentRefs>, 'runs' | 'apiRuns'>> = {},
) {
  const records = f.store.taskRefs;
  const refs = new AgentRefs(records, {
    topics: f.topics,
    topicTasks: f.store.links,
    tasks: f.tasks,
    asks: f.asks ?? noAsks,
    runs,
    apiRuns,
    now: () => now,
  });
  f.fake.readsFull = (session) => refs.readsFull(session);
  const commands = commandsOf(f, [refs]);
  const run = (agent: string, op: 'ref' | 'unref' | 'refs', body: object = {}) =>
    commands.run(f.m, 'tasks', op, { agent, ...body });
  return Object.assign(refs, {
    records,
    attach: (agent: string, body: object) => run(agent, 'ref', body) as Promise<RefAnswer>,
    detach: (agent: string, body: object) => run(agent, 'unref', body) as Promise<UnrefAnswer>,
    listed: (agent: string) => run(agent, 'refs') as Promise<RefsAnswer>,
  });
}

// The agent of the asking topic is at work on a turn, which what comes back goes into at once.
async function makeBusy(f: AskFixture) {
  f.rt.stream(f.agentOf('a1').ref).terminalTurn();
  await f.commit();
}
// The agent of the asking topic ends its turn without a reply of its own, so that what waited for it is given to it.
async function free(f: AskFixture) {
  f.endTurn('a1');
  await f.commit();
  await f.commit();
}
// What the agent of the asking topic got from other sessions, one text each.
const handedOver = (f: AskFixture) => f.prompts('a1').flatMap((prompt) => prompt.split('\n\n'));
// The agent of the asking topic asks in the background; resolves to the id of the ask once its agent a2 answered the request.
async function askAway(f: AskFixture) {
  await makeBusy(f);
  const answer = await f.ask({ chat: undefined });
  await f.settle();
  f.endTurn('a2', '收到，开始评审');
  await f.commit();
  return answer.topicId;
}
const askOf = (f: AskFixture, id: string) => f.store.data.asks.find((a) => a.id === id)!;
const taskOf = (f: Awaited<ReturnType<typeof readyTopic>>) => f.store.links.idFor(f.t.id)!;
// The links of a holder that the links of an event matched.
const urlsOf = (match: RefMatch) => match.refs.map((ref) => ref.url);
// The binding of the group of the topic of f, whose access a test changes.
const groupOf = (f: Awaited<ReturnType<typeof readyTopic>>) =>
  f.store.data.bindings.find((b) => b.id === f.t.bindingId)!;
// An input of events as the schedules hand it over: what any agent may read, and the full text, which only the owners may read.
const changed = '[Bridge] 外部事件：你挂的链接有变化';
const content = '[Bridge] 外部事件：评审人说改一下';
const eventInput = (id: string) => ({ id, text: changed, full: content });
// Which of the two texts of such an input agent got, in order.
const eventsTo = (f: Awaited<ReturnType<typeof readyTopic>>, agent: string) =>
  f.prompts(agent).flatMap((prompt) => prompt.split('\n\n').filter((text) => text === changed || text === content));

test('the agent of a topic attaches a link with a label and lists it; an event on a sub-page of the link finds the topic, until the task of the topic ended, and again once it opened again', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    const answer = await refs.attach('a1', { url: mr, label: '登录修复 MR' });
    assert.deepEqual(answer, { url: mr, shared: 0, refs: [{ url: mr, label: '登录修复 MR', at: now }] });
    assert.deepEqual(await refs.listed('a1'), { refs: answer.refs });
    const found = refs.holdersOf([mr + '/diffs', '评论里提到 ' + mr]);
    assert.deepEqual(
      found.map((match) => match.refs),
      [[{ url: mr, label: '登录修复 MR' }]],
    );
    f.tasks.end(taskOf(f), 'achieved', '修好了');
    assert.deepEqual(refs.holdersOf([mr + '/diffs']), []);
    f.tasks.reopen(taskOf(f), 'the owner wrote again');
    assert.deepEqual(refs.holdersOf([mr + '/diffs']), found);
  } finally {
    f.close();
  }
});

test('an input handed to the holder that a link found reaches the agent of the topic while its thread shows nothing, and the link keeps when it last got an event; a holder whose task ended takes nothing', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    const [match] = refs.holdersOf([mr]);
    const event = { id: 'event-1', text: '[Bridge] 外部事件：流水线失败' };
    assert.equal(await refs.deliver(match.holder, urlsOf(match), event), true);
    await f.commit();
    assert.ok(
      f.prompts('a1').some((prompt) => prompt.includes(event.text)),
      f.prompts('a1').join('\n'),
    );
    assert.deepEqual(f.replies, []);
    assert.deepEqual((await refs.listed('a1')).refs, [{ url: mr, at: now, deliveredAt: now }]);
    f.tasks.end(taskOf(f), 'dropped', '不做了');
    const late = { id: 'event-2', text: '[Bridge] 外部事件：评审通过' };
    assert.equal(await refs.deliver(match.holder, urlsOf(match), late), false);
    await f.commit();
    assert.ok(!f.prompts('a1').some((prompt) => prompt.includes(late.text)));
  } finally {
    f.close();
  }
});

test('the agent of a background ask holds links too: an input handed to it reaches its agent, and what the agent concludes on it goes to the topic that asked', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    const id = await askAway(f);
    assert.deepEqual((await refs.attach('a2', { url: mr, label: 'MR' })).refs, [{ url: mr, label: 'MR', at: now }]);
    const [match] = refs.holdersOf([mr + '/diffs']);
    const before = askOf(f, id).lastInputAt;
    f.later(60000);
    assert.equal(
      await refs.deliver(match.holder, urlsOf(match), { id: 'event-1', text: '[Bridge] 外部事件：CI 失败' }),
      true,
    );
    await f.commit();
    assert.ok(f.prompts('a2').some((prompt) => prompt.includes('[Bridge] 外部事件：CI 失败')));
    assert.ok(askOf(f, id).lastInputAt > before);
    f.endTurn('a2', 'CI 挂在 lint，已经修好');
    await f.commit();
    await free(f);
    assert.equal(handedOver(f).at(-1), `[Bridge] 会话「评审 MR」（ID ${id}）最终回复：\nCI 挂在 lint，已经修好`);
  } finally {
    f.close();
  }
});

test('the agent of a delegation holds links', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录修好' });
    await f.settle();
    assert.deepEqual((await refs.attach('a2', { url: mr })).refs, [{ url: mr, at: now }]);
    assert.equal(refs.holdersOf([mr]).length, 1);
  } finally {
    f.close();
  }
});

test('the resident agent, the agent of a run of an automation task or of a run through the interface, and a topic whose task ended hold no link, each told why and what to do', async () => {
  const r = residentFixture();
  try {
    await r.send({ messageId: 'om_1', content: '帮我盯一下这个 MR' });
    await r.settle();
    await assert.rejects(refsOf(r).attach('a1', { url: mr }), /常驻 Agent 不能挂链接.*norn task open 另开话题/);
  } finally {
    r.close();
  }
  const f = await readyTopic();
  try {
    const run = { scheduleId: 's1', run: 1 } as ScheduleRun;
    await assert.rejects(
      refsOf(f, { runs: { runOf: () => run } }).attach('a1', { url: mr }),
      /独立运行.*运行结束时 Agent 就关掉了.*norn task bind/,
    );
    await assert.rejects(
      refsOf(f, { apiRuns: { holds: () => true } }).attach('a1', { url: mr }),
      /接口运行.*运行结束时 Agent 就关掉了/,
    );
    const refs = refsOf(f);
    f.tasks.end(taskOf(f), 'achieved', '修好了');
    await assert.rejects(
      refs.attach('a1', { url: mr }),
      /任务已经结束，或者已经用 norn task end 报告了结束，挂上也收不到事件/,
    );
    assert.deepEqual(refs.records.all(), []);
  } finally {
    f.close();
  }
});

// In a group where only the owner opens topics (replies), every member still talks in the owner's topics and reads their threads, so its
// topics count as open to the members (see Chats.ownersOnly) as those of a group where every member opens topics (members) do.
for (const access of ['members', 'replies'] as const)
  test(`a topic of a group open to its members (access ${access}), and a background ask that it asked, hold links and are told that they changed, never what the events say; once the group is for the owners alone, they get it all`, async () => {
    const f = await askFixture();
    const refs = refsOf(f);
    try {
      await askAway(f);
      groupOf(f).access = access;
      const attached = await refs.attach('a1', { url: mr });
      assert.deepEqual(attached, { url: mr, shared: 0, withoutContent: true, refs: [{ url: mr, at: now }] });
      assert.equal((await refs.attach('a2', { url: mr + '/diffs' })).withoutContent, true);
      const [topic] = refs.holdersOf([mr]);
      const [ask] = refs.holdersOf([mr + '/diffs']);
      assert.deepEqual([urlsOf(topic), urlsOf(ask)], [[mr], [mr + '/diffs']]);
      assert.equal(await refs.deliver(topic.holder, urlsOf(topic), eventInput('event-1')), true);
      assert.equal(await refs.deliver(ask.holder, urlsOf(ask), eventInput('event-2')), true);
      await f.commit();
      assert.deepEqual([eventsTo(f, 'a1'), eventsTo(f, 'a2')], [[changed], [changed]]);

      delete groupOf(f).access;
      assert.equal('withoutContent' in (await refs.attach('a1', { url: mr })), false);
      assert.equal(await refs.deliver(topic.holder, urlsOf(topic), eventInput('event-3')), true);
      assert.equal(await refs.deliver(ask.holder, urlsOf(ask), eventInput('event-4')), true);
      await f.commit();
      assert.deepEqual(
        [eventsTo(f, 'a1'), eventsTo(f, 'a2')],
        [
          [changed, content],
          [changed, content],
        ],
      );
    } finally {
      f.close();
    }
  });

test('an event that finds a topic of a group open to its members and one of the direct chat of the owner gives each its own: the first that its link changed, the second all of it', async () => {
  const f = await openerFixture();
  const refs = refsOf(f);
  try {
    const direct = await f.open();
    assert.equal(direct.bindingId, 'dm');
    groupOf(f).access = 'members';
    await refs.attach('a1', { url: mr });
    await refs.attach('a2', { url: mr });
    const found = refs.holdersOf([mr + '/diffs']);
    assert.equal(found.length, 2);
    for (const match of found)
      assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-1')), true);
    await f.commit();
    assert.deepEqual([eventsTo(f, 'a1'), eventsTo(f, 'a2')], [[changed], [content]]);
  } finally {
    f.close();
  }
});

// Whether the agent may read what the events say is asked as the input goes to it, wherever the input waited until then.
test('an event that waited in the queue of the topic, or in its session behind a request of the agent, goes without its content once the group opened to its members meanwhile, and the same input handed over again adds nothing', async () => {
  const f = await requestTopic(bash);
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    const [match] = refs.holdersOf([mr]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    void f.topics.queue(f.t, () => gate);
    const queued = refs.deliver(match.holder, urlsOf(match), eventInput('event-1'));
    groupOf(f).access = 'members';
    release();
    assert.equal(await queued, true);
    await f.commit();
    assert.deepEqual(eventsTo(f, 'a1'), [changed]);

    delete groupOf(f).access;
    await f.openRequests();
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-2')), true);
    await f.commit();
    assert.deepEqual((await f.sessions.get(f.t.session!)).queued, ['event-2']);
    groupOf(f).access = 'replies';
    // The caller may not know whether the holder took it, and hands it over again with its id.
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-2')), true);
    await f.withdrawRequest(1);
    assert.deepEqual(eventsTo(f, 'a1'), [changed, changed]);
    delete groupOf(f).access;
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-2')), true);
    await f.commit();
    assert.deepEqual(eventsTo(f, 'a1'), [changed, changed]);
  } finally {
    f.close();
  }
});

for (const access of ['members', undefined] as const)
  test(`an event that waits for a topic to open again waits over a restart of the control plane, and goes ${access ? 'without its content when the group opened to its members by then' : 'whole when the group is still for the owners alone'}`, async () => {
    const clock = { at: Date.parse('2026-03-01T08:00:00Z') };
    const f = topicFixture({ now: () => clock.at });
    withProjects(f, webapp);
    f.b.defaultProjectId = 'g';
    f.fake.sessions.push('s-1');
    let refs = refsOf(f);
    try {
      await f.send({ messageId: 'om_1', content: '修复登录页' });
      await f.settle();
      f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
      await refs.attach('a1', { url: mr });
      f.endTurn('a1', '提了 MR');
      await f.commit();
      clock.at += 7 * 24 * 3600000 + 1;
      await f.topics.lifecycle.sweep();
      // The skills of the agent are not placed before the control plane stops, so the event waits for the session that the topic opens.
      f.fake.placing = new Promise(() => {});
      const [match] = refs.holdersOf([mr]);
      assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-1')), true);
      assert.equal(f.store.data.topics[0].state, 'starting');
      if (access) f.store.data.bindings[0].access = access;
      f.store.save();
      await f.restart(() => {
        delete f.fake.placing;
        // The links are built over the new topics before the sessions start to deliver, as server.ts builds them.
        f.fake.readsFull = (session) => (refs = refsOf(f)).readsFull(session);
      });
      await f.tick();
      assert.equal(f.store.data.topics[0].state, 'open');
      assert.deepEqual(f.prompts('a2'), [access ? changed : content]);
    } finally {
      f.close();
    }
  });

test('a task holds at most 20 links; attaching a link that it holds, however it is written, only changes its label; unref takes one link or all of them', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr, label: '修复' });
    const again = await refs.attach('a1', {
      url: 'http://CODE.example.com/team/app/merge_requests/12/#note_1',
      label: '登录修复',
    });
    assert.deepEqual(again.refs, [{ url: mr, label: '登录修复', at: now }]);
    assert.deepEqual((await refs.attach('a1', { url: mr })).refs, again.refs);
    for (let n = 2; n <= 20; n++) await refs.attach('a1', { url: `https://ci.example.com/pipelines/${n}` });
    await assert.rejects(refs.attach('a1', { url: 'https://ci.example.com/pipelines/21' }), /最多挂 20 个链接/);
    assert.equal((await refs.attach('a1', { url: mr, label: '仍然能改说明' })).refs.length, 20);
    const removed = await refs.detach('a1', { url: 'http://code.example.com/team/app/merge_requests/12/' });
    assert.equal(removed.removed, 1);
    assert.equal(removed.refs.length, 19);
    assert.ok(!removed.refs.some((ref) => ref.url === mr));
    await assert.rejects(refs.detach('a1', { url: mr }), /没有挂这个链接/);
    assert.deepEqual(await refs.detach('a1', { all: true }), { removed: 19, refs: [] });
    assert.deepEqual(refs.holdersOf(['https://ci.example.com/pipelines/2']), []);
  } finally {
    f.close();
  }
});

test('ref takes only a whole http or https link of at most 2000 characters without a user name, and a label of one line of at most 60 characters; unref takes a link or all of them', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    for (const url of [
      undefined,
      '',
      'ftp://code.example.com/x',
      `请看 ${mr}`,
      'https://bot:secret@code.example.com/x',
    ])
      await assert.rejects(refs.attach('a1', { url }), /url/, String(url));
    await assert.rejects(refs.attach('a1', { url: 'https://code.example.com/' + 'a'.repeat(2000) }), /2000/);
    await assert.rejects(refs.attach('a1', { url: mr, label: '说'.repeat(61) }), /60/);
    await assert.rejects(refs.attach('a1', { url: mr, label: '  ' }), /label/);
    assert.deepEqual((await refs.attach('a1', { url: mr, label: ' 登录\n修复 ' })).refs, [
      { url: mr, label: '登录 修复', at: now },
    ]);
    await assert.rejects(refs.detach('a1', {}), /url.*all/);
    await assert.rejects(refs.detach('a1', { url: mr, all: true }), /url.*all/);
  } finally {
    f.close();
  }
});

test('attaching a link that another task holds says how many others hold it, and an event on it finds each holder once, with every link of the holder that the event matched', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await askAway(f);
    assert.equal((await refs.attach('a1', { url: mr })).shared, 0);
    const other = 'https://code.example.com/team/web/merge_requests/4';
    await refs.attach('a1', { url: other });
    assert.equal((await refs.attach('a2', { url: 'http://code.example.com/team/app/merge_requests/12/' })).shared, 1);
    assert.equal((await refs.attach('a1', { url: mr, label: '登录修复' })).shared, 1);
    const found = refs.holdersOf([mr + '/diffs', other]);
    assert.deepEqual(found.map(urlsOf), [[mr, other], ['http://code.example.com/team/app/merge_requests/12/']]);
    assert.notEqual(found[0].holder, found[1].holder);
  } finally {
    f.close();
  }
});

test('the links of a background ask go once its session closed, and those of a topic once the record of the topic is forgotten', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    const id = await askAway(f);
    const pipeline = 'https://ci.example.com/pipelines/7';
    await refs.attach('a1', { url: mr });
    await refs.attach('a2', { url: pipeline });
    await f.sessions.close(id);
    await f.settle();
    assert.equal(askOf(f, id).state, 'closed');
    assert.deepEqual(refs.holdersOf([pipeline]), []);
    assert.deepEqual(
      refs.records.all().map((ref) => ref.url),
      [mr],
    );
    // The binding of the topic is removed: the record of the topic goes once it is cleaned up, and its links go with it.
    f.store.data.bindings = f.store.data.bindings.filter((b) => b.id !== f.t.bindingId);
    await f.topics.lifecycle.unbind(f.t.bindingId);
    await f.settle();
    assert.ok(!f.store.data.topics.some((t) => t.id === f.t.id));
    assert.deepEqual(refs.holdersOf([mr]), []);
    assert.deepEqual(refs.records.all(), []);
  } finally {
    f.close();
  }
});

test('a task whose agent reported its end holds no link that counts from then on, though the turn of the report has not ended: an event finds nothing, nothing is handed to it, and it attaches no new link', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    // What norn task end does for the agent of a topic: the report waits on the topic until its turn ends (see AgentTasks.end).
    await f.sessions.end(f.t.session!, { achieved: true, summary: '修好了' });
    await f.settle();
    assert.equal(f.tasks.get(taskOf(f)).state, 'open');
    assert.deepEqual(refs.holdersOf([mr]), []);
    const event = { id: 'event-1', text: '[Bridge] 外部事件：评审通过' };
    assert.equal(await refs.deliver('topic:' + f.t.id, [mr], event), false);
    await f.commit();
    assert.ok(!f.prompts('a1').some((prompt) => prompt.includes(event.text)));
    await assert.rejects(refs.attach('a1', { url: mr + '/commits' }), /报告了结束/);
  } finally {
    f.close();
  }
});

test('an input that waits in the queue of the topic behind the report of its end is not handed over: the holder is checked again where the topic does things one after another', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    const [match] = refs.holdersOf([mr]);
    // The topic is busy with what reports the end of its task, as the event of norn task end does, before the hand-over gets its turn.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    void f.topics.queue(f.t, async () => {
      await gate;
      f.store.links.reportFor(f.t.id, { achieved: true, summary: '修好了' });
    });
    const event = { id: 'event-1', text: '[Bridge] 外部事件：评审通过' };
    const delivered = refs.deliver(match.holder, urlsOf(match), event);
    release();
    assert.equal(await delivered, false);
    await f.commit();
    assert.ok(!f.prompts('a1').some((prompt) => prompt.includes(event.text)));
  } finally {
    f.close();
  }
});

test('the links of a topic whose record is gone go at the next match, also when nothing forgot them', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    f.store.data.topics = f.store.data.topics.filter((t) => t.id !== f.t.id);
    assert.deepEqual(refs.holdersOf([mr]), []);
    assert.deepEqual(refs.records.all(), []);
  } finally {
    f.close();
  }
});

test('ref refuses the link of a whole site, which has neither a path nor a query, with why', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    for (const url of [
      'https://code.example.com',
      'https://code.example.com/',
      'https://code.example.com/#/',
      'https://code.example.com/#top',
    ])
      await assert.rejects(refs.attach('a1', { url }), /只有站点的地址.*所有事件/, url);
    assert.equal((await refs.attach('a1', { url: 'https://ci.example.com/#/pipelines/7' })).refs.length, 1);
    assert.equal((await refs.attach('a1', { url: 'https://ci.example.com/?pipeline=7' })).refs.length, 2);
  } finally {
    f.close();
  }
});

test('an event that carries a merge request and a pipeline reaches both the topic that holds the merge request and the delegation that holds the pipeline', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修流水线', text: '把流水线修好' });
    await f.settle();
    const pipeline = 'https://ci.example.com/pipelines/7';
    await refs.attach('a1', { url: mr });
    await refs.attach('a2', { url: pipeline });
    assert.deepEqual(refs.holdersOf([mr, pipeline + '/jobs/3']).map(urlsOf), [[mr], [pipeline]]);
  } finally {
    f.close();
  }
});

test('a link of a background ask counts only while every ask up the chain of askers is open, and its events come without their content while the topic at the end of the chain is of a group open to its members, two levels up', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    const outer = await askAway(f);
    await f.api.run(f.m, 'ask', { agent: 'a2', title: '二审', text: '帮我再看一遍' });
    await f.settle();
    f.endTurn('a3', '收到');
    await f.commit();
    assert.equal('withoutContent' in (await refs.attach('a3', { url: mr })), false);
    groupOf(f).access = 'members';
    assert.equal((await refs.attach('a3', { url: mr })).withoutContent, true);
    const [match] = refs.holdersOf([mr]);
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-1')), true);
    await f.commit();
    assert.deepEqual(eventsTo(f, 'a3'), [changed]);
    await f.sessions.close(outer);
    await f.settle();
    assert.deepEqual(refs.holdersOf([mr]), []);
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-2')), false);
    await assert.rejects(refs.attach('a3', { url: mr + '/commits' }), /已经不在或者已经结束/);
  } finally {
    f.close();
  }
});

test('a topic whose replies the topic of a group open to its members follows, as one asked there with ask --chat, gets the events on its links without their content, and the agent of such a topic may not read norn task waiting', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    // The topic f.t asks in 评审群, a group for the owners alone; the asked topic's replies go back to f.t.
    await f.ask();
    const asked = await f.asked();
    f.endTurn('a2', '收到');
    await f.commit();
    assert.equal('withoutContent' in (await refs.attach('a2', { url: mr })), false);
    assert.ok(await f.api.run(f.m, 'waiting', { agent: 'a2' }));
    groupOf(f).access = 'members';
    assert.equal(asked.bindingId, 'review');
    assert.equal((await refs.attach('a2', { url: mr })).withoutContent, true);
    const [match] = refs.holdersOf([mr]);
    assert.equal(await refs.deliver(match.holder, urlsOf(match), eventInput('event-1')), true);
    await f.commit();
    assert.deepEqual(eventsTo(f, 'a2'), [changed]);
    await assert.rejects(
      f.api.run(f.m, 'waiting', { agent: 'a2' }),
      /这个话题的回复会转到群成员都能 @机器人 的群里的话题，它的 Agent 不能用 norn task waiting/,
    );
  } finally {
    f.close();
  }
});

test('an event handed to a delegation whose agent already reported owes a report again, as more to do from the delegator does: what the agent cannot report itself reaches the delegator once more', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await makeBusy(f);
    const { topicId: id } = await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录修好' });
    await f.settle();
    await refs.attach('a2', { url: mr });
    await f.api.run(f.m, 'end', { agent: 'a2', outcome: 'achieved', reason: '修好了' });
    f.endTurn('a2', '好了');
    await f.commit();
    const [match] = refs.holdersOf([mr]);
    assert.equal(
      await refs.deliver(match.holder, urlsOf(match), { id: 'event-1', text: '[Bridge] 外部事件：CI 失败' }),
      true,
    );
    await f.settle();
    f.rt.stream(f.agentOf('a2').ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [
      `[Bridge] 会话「修登录」（ID ${id}）报告了结果：已完成。修好了\n这一轮的最终回复：\n好了`,
      `[Bridge] 会话「修登录」（ID ${id}）停在终端里的确认上，在等人到终端里处理。`,
    ]);
  } finally {
    f.close();
  }
});

test('an event handed to a delegation in the turn whose report waits for its end: the report goes as the turn ends, and a report is still owed for the event', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await makeBusy(f);
    const { topicId: id } = await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录修好' });
    await f.settle();
    await refs.attach('a2', { url: mr });
    await f.api.run(f.m, 'end', { agent: 'a2', outcome: 'achieved', reason: '修好了' });
    await f.settle();
    const [match] = refs.holdersOf([mr]);
    assert.equal(
      await refs.deliver(match.holder, urlsOf(match), { id: 'event-1', text: '[Bridge] 外部事件：CI 失败' }),
      true,
    );
    await f.settle();
    f.endTurn('a2', '好了');
    await f.commit();
    assert.equal(f.asks!.find(id)!.delegation!.owed, true);
    f.endTurn('a2', '看了 CI');
    await f.commit();
    f.rt.stream(f.agentOf('a2').ref).emit({ type: 'stuck' });
    await f.commit();
    await f.commit();
    await free(f);
    assert.deepEqual(handedOver(f), [
      `[Bridge] 会话「修登录」（ID ${id}）报告了结果：已完成。修好了\n这一轮的最终回复：\n好了`,
      `[Bridge] 会话「修登录」（ID ${id}）停在终端里的确认上，在等人到终端里处理。`,
    ]);
  } finally {
    f.close();
  }
});

test('a background ask is checked again in its queue just before it gets the event: one whose asker is gone by then takes nothing, and one whose chain reached a group open to its members gets it without its content', async () => {
  const f = await askFixture();
  const refs = refsOf(f);
  try {
    await makeBusy(f);
    await f.api.run(f.m, 'delegate', { agent: 'a1', title: '修登录', text: '把登录修好' });
    await f.settle();
    await refs.attach('a2', { url: mr });
    const [match] = refs.holdersOf([mr]);
    const opened = refs.deliver(match.holder, urlsOf(match), eventInput('event-1'));
    groupOf(f).access = 'members';
    assert.equal(await opened, true);
    await f.settle();
    assert.deepEqual(eventsTo(f, 'a2'), [changed]);
    const gone = refs.deliver(match.holder, urlsOf(match), eventInput('event-2'));
    f.store.data.topics = f.store.data.topics.filter((t) => t.id !== f.t.id);
    assert.equal(await gone, false);
    await f.settle();
    assert.deepEqual(eventsTo(f, 'a2'), [changed]);
  } finally {
    f.close();
  }
});

test('an input handed to a topic that a week without activity closed opens it again, and its agent gets the input while the thread shows nothing', async () => {
  const clock = { at: Date.parse('2026-03-01T08:00:00Z') };
  const f = topicFixture({ now: () => clock.at });
  withProjects(f, webapp);
  f.b.defaultProjectId = 'g';
  f.fake.sessions.push('s-1');
  const refs = refsOf(f);
  try {
    await f.send({ messageId: 'om_1', content: '修复登录页' });
    await f.settle();
    const t = f.store.data.topics[0];
    f.rt.stream('a1').emit({ type: 'resume', resume: 's-1' });
    await refs.attach('a1', { url: mr });
    f.endTurn('a1', '提了 MR');
    await f.commit();
    f.replies.length = 0;
    clock.at += 7 * 24 * 3600000 + 1;
    await f.topics.lifecycle.sweep();
    assert.equal(t.state, 'closed');
    const [match] = refs.holdersOf([mr]);
    assert.equal(
      await refs.deliver(match.holder, urlsOf(match), { id: 'event-1', text: '[Bridge] 外部事件：评审通过' }),
      true,
    );
    await f.settle();
    assert.equal(t.state, 'open');
    assert.deepEqual(f.prompts('a2'), ['[Bridge] 外部事件：评审通过']);
    assert.deepEqual(f.replies, []);
  } finally {
    f.close();
  }
});

test('a topic that can take no input, as one whose root message was withdrawn, holds no link that counts and takes nothing handed to it', async () => {
  const f = await readyTopic();
  const refs = refsOf(f);
  try {
    await refs.attach('a1', { url: mr });
    f.topics.deps.reply = async () => {
      throw Object.assign(Error('飞书接口错误 230011：The message was withdrawn.'), { code: 230011 });
    };
    f.endTurn('a1', '改好了');
    await f.commit();
    assert.equal(f.topics.takesInput(f.t), false);
    assert.deepEqual(refs.holdersOf([mr]), []);
    assert.equal(
      await refs.deliver('topic:' + f.t.id, [mr], { id: 'event-1', text: '[Bridge] 外部事件：评审通过' }),
      false,
    );
  } finally {
    f.close();
  }
});

test('the links of an adopted topic whose agent quit bring no events until its conversation is adopted again, and then reach the agent as before', async (t) => {
  const f = await readoptFixture(t);
  const refs = refsOf(f);
  f.start('w2:p1');
  await f.adopt('私聊', 'w2:p1');
  await refs.attach('w2:p1', { url: mr, label: '登录修复 MR' });
  const [match] = refs.holdersOf([mr]);
  await f.quit('w2:p1');
  assert.deepEqual(refs.holdersOf([mr]), []);
  f.start('w2:p7');
  await f.adopt('私聊', 'w2:p7');
  assert.deepEqual(refs.holdersOf([mr]), [match]);
  assert.deepEqual((await refs.listed('w2:p7')).refs, [{ url: mr, label: '登录修复 MR', at: now }]);
  await refs.deliver(match.holder, urlsOf(match), { id: 'event-1', text: '[Bridge] 外部事件：流水线失败' });
  await f.settle();
  assert.deepEqual(f.prompts('w2:p7'), ['[Bridge] 外部事件：流水线失败']);
});
