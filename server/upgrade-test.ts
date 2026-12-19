import test from 'node:test';
import fs from 'node:fs';
import { assert, managedStore } from '../testing/fixtures.ts';
import { Store } from './storage.ts';
import { migrateState } from './migration.ts';

function upgrade(dir: string) {
  const store = new Store(dir);
  migrateState(store);
  return store;
}
test('upgrade keeps shared task identities and pending reports independent of sessions', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  const endReport = { achieved: false, summary: 'stop' };
  const topics = [
    { id: 'a', state: 'closed', taskId: 'shared', createdAt: 1 },
    { id: 'b', taskId: 'shared', endReport, createdAt: 1 },
    { id: 'c', endReport },
    { id: 'd', session: 'a' },
  ];
  fs.writeFileSync(store.file, JSON.stringify({ topics }));
  const next = upgrade(dir);
  assert.deepEqual(next.data.topicTasks, [
    { topicId: 'a', taskId: 'shared' },
    { topicId: 'b', taskId: 'shared', endReport },
    { topicId: 'c', endReport },
  ]);
  assert.deepEqual(
    next.data.topics,
    topics.map(({ taskId, endReport, ...topic }) => topic),
  );
  assert.deepEqual(upgrade(dir).data, next.data);
});
test('duplicate topics and competing task links fail before any replacement', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  const topic = { id: 'a', taskId: 'shared' };
  const link = { topicId: 'a', taskId: 'shared' };
  for (const saved of [
    { topics: [topic, topic] },
    { topics: [topic], topicTasks: [link] },
    { topics: [{ id: 'a' }], topicTasks: [link, link] },
  ]) {
    const before = JSON.stringify(saved);
    fs.writeFileSync(store.file, before);
    assert.throws(() => upgrade(dir));
    assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  }
});

test('card migration preserves copies, membership and absent and empty maps independently', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  const fields = {
    deliveryCards: { a: 'first' },
    cardCopies: { a: ['two', 'three'], b: [] },
    cardsInOwnerChat: ['c', 'a'],
  };
  const empty = { deliveryCards: {}, cardCopies: {}, cardsInOwnerChat: [] };
  fs.writeFileSync(
    store.file,
    JSON.stringify({ topics: [{ id: 't', ...fields }, { id: 'u', ...empty }, { id: 'v' }] }),
  );
  const next = upgrade(dir);
  assert.deepEqual(next.data.topics, [{ id: 't' }, { id: 'u' }, { id: 'v' }]);
  assert.deepEqual(next.data.messageCards[0].deliveries, [
    { deliveryId: 'a', primary: 'first', copies: ['two', 'three'] },
    { deliveryId: 'b', copies: [] },
    { deliveryId: 'c' },
  ]);
  assert.deepEqual(next.data.messageCards[0].ownerChat, ['c', 'a']);
  assert.equal(next.data.messageCards.length, 2);
  const before = fs.readFileSync(store.file, 'utf8');
  const conflict = { ...next.data, topics: [{ id: 't', ...fields }] };
  fs.writeFileSync(store.file, JSON.stringify(conflict));
  assert.throws(() => upgrade(dir));
  fs.writeFileSync(store.file, before);
  assert.deepEqual(upgrade(dir).data, next.data);
});

test('upgrade preserves update snapshots, incomplete posts and ordered notice routes', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  const proposal = {
    id: 'change',
    kind: 'update',
    scheduleId: 'schedule',
    before: { cron: '1 2 * * *', task: 'before' },
    fields: { mode: 'run', cron: '2 3 * * *', task: 'after' },
    messageId: '',
    expiresAt: 42,
  };
  const old = { id: 't', appId: 'app', proposal, ownerNotices: ['old', 'new'] };
  fs.writeFileSync(store.file, JSON.stringify({ topics: [old] }));
  const next = upgrade(dir);
  assert.deepEqual(next.data.topics, [{ id: 't', appId: 'app' }]);
  assert.deepEqual(next.data.scheduleProposals, [{ topicId: 't', proposal }]);
  assert.deepEqual(next.data.scheduleNotices, [{ topicId: 't', messageIds: ['old', 'new'] }]);
  assert.deepEqual(upgrade(dir).data, next.data);
  for (const field of ['scheduleProposals', 'scheduleNotices'] as const) {
    const conflict = JSON.stringify({ topics: [old], [field]: next.data[field] });
    fs.writeFileSync(store.file, conflict);
    assert.throws(() => upgrade(dir));
    assert.equal(fs.readFileSync(store.file, 'utf8'), conflict);
  }
});

test('notice replies keep fifty destinations per topic, scoped to the app and independent of the schedule', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  fs.writeFileSync(
    store.file,
    JSON.stringify({
      topics: [{ id: 't', appId: 'app', ownerNotices: Array.from({ length: 50 }, (_, i) => String(i)) }],
    }),
  );
  const next = upgrade(dir);
  next.schedules.routing.keepNotice('t', '50');
  const reopened = new Store(dir);
  const routing = reopened.schedules.routing;
  assert.equal(routing.noticeTopic('app', ['0']), undefined);
  assert.equal(routing.noticeTopic('app', ['1']), 't');
  assert.equal(routing.noticeTopic('other', ['50']), undefined);
  reopened.data.topics[0].going = true;
  assert.equal(routing.noticeTopic('app', ['50']), undefined);
  reopened.topics.forgetTopic('t');
  reopened.data.topics = [];
  routing.keepNotice('t', 'late');
  assert.deepEqual(reopened.data.scheduleNotices, []);
});

test('resident upgrade keeps posted messages, handoff and retry deadlines through restart until topic cleanup', (t) => {
  const { store, dir, close } = managedStore();
  t.after(close);
  const resident = {
    posted: ['one', 'two'],
    replyTo: 'owner',
    handoffInput: 'renew:1',
    handoffRequestedAt: 30,
    handingOff: true,
    renewAt: 33,
  };
  const failed = { posted: [], startFailedAt: 32, ownerTold: true };
  const bindings = [{ id: 'chat', resident: { projectId: 'project', agentConfigId: 'config' } }];
  const topics = [
    { id: 't', state: 'open', resident },
    { id: 'f', going: true, state: 'failed', resident: failed },
  ];
  fs.writeFileSync(store.file, JSON.stringify({ topics, bindings }));
  const first = upgrade(dir);
  assert.deepEqual(first.data.topics, [
    { id: 't', state: 'open' },
    { id: 'f', going: true, state: 'failed' },
  ]);
  const next = upgrade(dir);
  assert.deepEqual(next.data.bindings, bindings);
  assert.deepEqual(next.data.residentSessions, [
    { topicId: 't', resident },
    { topicId: 'f', resident: failed },
  ]);
  assert.equal(next.residents.replyTo('t'), 'owner');
  assert.equal(next.residents.has('f'), true);
  next.topics.forgetTopic('t');
  next.residents.keepPosted('t', 'late');
  assert.equal(next.residents.has('t'), false);
  const conflict = JSON.stringify({ topics, residentSessions: first.data.residentSessions });
  fs.writeFileSync(store.file, conflict);
  assert.throws(() => upgrade(dir));
  assert.equal(fs.readFileSync(store.file, 'utf8'), conflict);
});
