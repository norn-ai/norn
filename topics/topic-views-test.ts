// What the topics tell the console's graph of root sessions and their trees (see TopicViews.graphFacts and tasks/graph.ts).
import test from 'node:test';
import { assert, openerFixture, residentOpener, topicViewsOf } from '../testing/fixtures.ts';
import type { Topic } from './contracts.ts';

type Fixture = Parameters<typeof topicViewsOf>[0];
const hour = 60 * 60 * 1000;

// The facts of topic id in fixture f.
const factsOf = async (f: Fixture, id: string) => (await topicViewsOf(f).graphFacts()).find((t) => t.id === id)!;

test('the graph reads who opened each topic and who asked it in its chat, each a topic or a background ask; who only follows how a topic goes did not ask it', async () => {
  const f = await openerFixture();
  try {
    const { topicId: ask } = await f.ask({ chat: undefined, agentConfig: '评审用' });
    await f.settle();
    const relations = async (id: string) => {
      const { openedBy, askers } = await factsOf(f, id);
      return { openedBy, askers };
    };
    const topic = f.t.id;
    assert.deepEqual(await relations(topic), { openedBy: undefined, askers: [] });
    assert.deepEqual(await relations((await f.open()).id), { openedBy: { topic }, askers: [] });
    assert.deepEqual(await relations((await f.open({ agent: 'a2' })).id), { openedBy: { ask }, askers: [] });
    await f.ask();
    assert.deepEqual(await relations((await f.asked()).id), { openedBy: undefined, askers: [{ topic }] });
    await f.ask({ agent: 'a2' });
    assert.deepEqual(await relations((await f.asked()).id), { openedBy: undefined, askers: [{ ask }] });
  } finally {
    f.close();
  }
});

test('the graph reads how a topic stands and when it last did something from the task log, whatever its session did since', async () => {
  const f = await openerFixture();
  try {
    const before = await factsOf(f, f.t.id);
    const task = f.store.links.idFor(f.t.id)!;
    assert.deepEqual(
      [before.title, before.bindingId, before.state, before.status, before.taskState, before.taskId],
      [f.t.title, f.t.bindingId, 'ready', 'idle', 'open', task],
    );
    assert.equal(before.activeAt, f.tasks.journal(task).at(-1)!.at);
    f.later(hour);
    f.rt.stream('a1').emit({ type: 'stuck' });
    await f.commit();
    assert.ok((await f.sessions.get(f.t.session!)).lastActiveAt >= before.activeAt + hour);
    const stuck = await factsOf(f, f.t.id);
    assert.deepEqual([stuck.status, stuck.activeAt], ['stuck', before.activeAt]);
    f.tasks.end(task, 'achieved', '好了');
    const ended = await factsOf(f, f.t.id);
    assert.deepEqual([ended.taskState, ended.activeAt], ['achieved', f.tasks.journal(task).at(-1)!.at]);
    assert.ok(ended.activeAt >= before.activeAt + hour);
    // The session layer still keeps the session of a topic that ended, whose status is no longer that of the topic.
    await f.sessions.close(f.t.session!);
    await f.settle();
    const closed = await factsOf(f, f.t.id);
    assert.deepEqual([closed.state, closed.status], ['closed', undefined]);
  } finally {
    f.close();
  }
});

test('the graph reads which topics were taken over, opened through the API or bound by a run, and the time of one without a task; a topic of a removed binding is not there', async () => {
  const f = await openerFixture();
  try {
    const { task: _task, session: _session, ...record } = f.t;
    const add = (id: string, fields: Partial<Topic>) =>
      f.store.data.topics.push({ ...record, id, state: 'closed', createdAt: 7, ...fields });
    add('adopted', { adopted: { kind: 'claude' } });
    add('api', { openKey: 'oc_new' });
    add('bound', { openedBy: { schedule: 's', run: 3 }, workspace: 'schedule-s-3' });
    add('removed', { going: true });
    const marks = async (id: string) => {
      const { adopted, viaApi, tookOverRun, openedBy, resident, state, status, activeAt, taskId } = await factsOf(
        f,
        id,
      );
      assert.deepEqual([state, status, activeAt, taskId, resident], ['closed', undefined, 7, undefined, false]);
      return { adopted, viaApi, tookOverRun, openedBy };
    };
    const none = { adopted: false, viaApi: false, tookOverRun: false, openedBy: undefined };
    assert.deepEqual(await marks('adopted'), { ...none, adopted: true });
    assert.deepEqual(await marks('api'), { ...none, viaApi: true });
    assert.deepEqual(await marks('bound'), { ...none, tookOverRun: true, openedBy: { schedule: 's', run: 3 } });
    assert.equal(await factsOf(f, 'removed'), undefined);
  } finally {
    f.close();
  }
});

test('the graph reads which topic is that of the resident agent', async () => {
  const f = residentOpener();
  try {
    await f.send({ messageId: 'om_1', content: '开个话题修登录页' });
    await f.settle();
    await f.api.run(f.m, 'open', { agent: 'a1', title: '修登录', prompt: '把登录页的报错修掉' });
    await f.settle();
    const [resident, opened] = f.store.data.topics;
    assert.equal((await factsOf(f, resident.id)).resident, true);
    const { resident: marked, openedBy } = await factsOf(f, opened.id);
    assert.deepEqual([marked, openedBy], [false, { topic: resident.id }]);
  } finally {
    f.close();
  }
});
