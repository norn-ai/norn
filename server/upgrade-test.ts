import test from 'node:test';
import fs from 'node:fs';
import { assert, managedStore } from '../testing/fixtures.ts';
import { Store } from './storage.ts';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { refuseOlderState, migrateState } from './migration.ts';

function upgrade(dir: string) {
  refuseOlderState(dir);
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

const collections = ['topicTasks', 'messageCards', 'scheduleProposals', 'scheduleNotices', 'residentSessions'] as const;
test('fresh state needs no conversion and starts with empty owner collections', (t) => {
  const { dir, store, close } = managedStore();
  t.after(close);
  fs.unlinkSync(store.file);
  const next = upgrade(dir);
  for (const field of collections) assert.deepEqual(next.data[field], []);
  assert.equal(fs.existsSync(store.file), false);
});
test('malformed destinations cannot be silently discarded by a save for another owner', (t) => {
  const { dir, store, close } = managedStore();
  t.after(close);
  const duplicate = { deliveryId: 'd', primary: 'm' };
  for (const fields of [
    ...collections.map((key) => ({ [key]: null })),
    { messageCards: [{ topicId: 'b', deliveries: [duplicate, duplicate] }] },
    { messageCards: [{ topicId: 'b', deliveries: [{ deliveryId: 42 }] }] },
    { topicTasks: [{ topicId: 'b' }] },
    { scheduleProposals: [{ topicId: 'b' }] },
    { scheduleNotices: [{ topicId: 'b', messageIds: null }] },
    { residentSessions: [{ topicId: 'b', resident: null }] },
  ]) {
    const before = JSON.stringify({ topics: [{ id: 'a', taskId: 'shared' }, { id: 'b' }], ...fields });
    fs.writeFileSync(store.file, before);
    assert.throws(() => upgrade(dir), JSON.stringify(fields));
    assert.equal(fs.readFileSync(store.file, 'utf8'), before);
    assert.equal(fs.existsSync(store.file + '.tmp'), false);
  }
});
test('one replacement migrates every owner without changing the task database', (t) => {
  const { dir, store, close } = managedStore();
  t.after(close);
  const dbfile = path.join(dir, 'tasks.db');
  const db = new DatabaseSync(dbfile);
  db.exec("create table tasks (id text primary key, goal text); insert into tasks values ('shared','review')");
  db.close();
  const bytes = fs.readFileSync(dbfile);
  const { topicTasks, messageCards, scheduleProposals, scheduleNotices, residentSessions, ...other } = store.data;
  const proposal = {
    id: 'p',
    kind: 'add',
    fields: { mode: 'run', task: 'review', timeZone: 'UTC', cron: '0 9 * * *' },
    expiresAt: 42,
    messageId: 'card',
  };
  const resident = { posted: ['notice'], handoffRequestedAt: 12, handoffInput: 'renew:1', renewAt: 30 };
  const endReport = { achieved: true, summary: 'done' };
  const topics = [
    { id: 'a', state: 'closed', session: 'first' },
    { id: 'b', state: 'open', session: 'next' },
  ];
  const saved = {
    ...other,
    defaultAgentConfigId: 'config',
    topics: [
      {
        ...topics[0],
        taskId: 'shared',
        deliveryCards: { d: 'primary' },
        cardCopies: { d: ['copy'] },
        cardsInOwnerChat: ['d'],
        ownerNotices: ['notice'],
        proposal,
      },
      { ...topics[1], resident, taskId: 'shared', endReport },
    ],
  };
  fs.writeFileSync(store.file, JSON.stringify(saved));
  const rename = t.mock.method(fs, 'renameSync');
  const next = upgrade(dir);
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);
  assert.deepEqual(next.data, {
    ...saved,
    topics,
    topicTasks: [
      { topicId: 'a', taskId: 'shared' },
      { topicId: 'b', taskId: 'shared', endReport },
    ],
    messageCards: [
      { topicId: 'a', deliveries: [{ deliveryId: 'd', primary: 'primary', copies: ['copy'] }], ownerChat: ['d'] },
    ],
    scheduleProposals: [{ topicId: 'a', proposal }],
    scheduleNotices: [{ topicId: 'a', messageIds: ['notice'] }],
    residentSessions: [{ topicId: 'b', resident }],
  });
  assert.deepEqual(upgrade(dir).data, next.data);
  assert.equal(rename.mock.callCount(), 1);
  assert.deepEqual(fs.readFileSync(dbfile), bytes);
});
for (const after of [false, true]) {
  test('restart recovers from an interruption ' + (after ? 'after' : 'before') + ' replacing the state file', (t) => {
    const { dir, store, close } = managedStore();
    t.after(close);
    const original = JSON.stringify({
      topics: [{ id: 't', taskId: 'shared', conversationLost: true }],
      asks: [{ id: 'q', cursor: 2 }],
      schedules: [{ id: 's', active: { cursor: 1 } }],
    });
    fs.writeFileSync(store.file, original);
    const rename = fs.renameSync;
    const interruption = Error('interrupted');
    const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (after) rename(from, to);
      throw interruption;
    });
    const candidate = new Store(dir);
    assert.throws(
      () => migrateState(candidate),
      (e) => e === interruption,
    );
    if (!after) {
      assert.equal(fs.readFileSync(store.file, 'utf8'), original);
      assert.deepEqual(candidate.data.topics, JSON.parse(original).topics);
    }
    mock.mock.restore();
    const retry = t.mock.method(fs, 'renameSync');
    const next = upgrade(dir);
    assert.equal(retry.mock.callCount(), after ? 0 : 1);
    assert.deepEqual(next.data.topics, [{ id: 't' }]);
    assert.deepEqual(next.data.asks, [{ id: 'q' }]);
    assert.deepEqual(next.data.schedules, [{ id: 's', active: {} }]);
    assert.equal(next.links.idFor('t'), 'shared');
  });
}
// A state of ad87d5b: consumers of topics and background asks name the inputs of their session that what they were handed continued, and a
// topic that asked another follows its replies. The start drops the names and has the topic follow the ends of the turns, which carry the
// final replies, so that the records are what this release reads; once is enough, and every other field stays.
test('upgrade drops the inputs that the consumers of the release before said they continue, and has a topic that followed replies follow the ends of turns', (t) => {
  const { dir, store, close } = managedStore();
  t.after(close);
  const topics = [
    {
      id: 'a',
      state: 'open',
      session: 's-a',
      carry: [{ id: 'relay:7', text: '会话「评审」回复了', continues: ['q1'] }],
      handed: [{ id: 'relay:6', text: '会话「评审」结束了', continues: ['q1'] }],
      pending: [{ id: 'om_1', text: '看一下', replyTo: { external: 'topic:b', continues: ['q2'] } }],
      subscribers: [
        { consumer: { external: 'topic:b', continues: ['q2'] }, types: ['reply', 'failed'] },
        { consumer: { session: 'ask-1' }, types: ['turn.ended', 'reply'] },
      ],
    },
    { id: 'b', state: 'open', session: 's-b' },
  ];
  const asks = [
    {
      id: 'ask-1',
      title: '评审',
      state: 'open',
      asker: { external: 'topic:a', continues: ['q1'] },
      askers: { 'ask-1': { external: 'topic:a', continues: ['q1'] }, again: { session: 's-c' } },
    },
    {
      id: 'ask-2',
      title: '交办',
      state: 'open',
      delegation: { delegator: { session: 'ask-1', continues: ['ask-1'] }, asksBack: true },
    },
  ];
  fs.writeFileSync(store.file, JSON.stringify({ ...store.data, topics, asks }));
  const next = upgrade(dir);
  assert.deepEqual(next.data.topics, [
    {
      id: 'a',
      state: 'open',
      session: 's-a',
      carry: [{ id: 'relay:7', text: '会话「评审」回复了' }],
      handed: [{ id: 'relay:6', text: '会话「评审」结束了' }],
      pending: [{ id: 'om_1', text: '看一下', replyTo: { external: 'topic:b' } }],
      subscribers: [
        { consumer: { external: 'topic:b' }, types: ['failed', 'turn.ended'] },
        { consumer: { session: 'ask-1' }, types: ['turn.ended'] },
      ],
    },
    { id: 'b', state: 'open', session: 's-b' },
  ]);
  assert.deepEqual(next.data.asks, [
    {
      id: 'ask-1',
      title: '评审',
      state: 'open',
      asker: { external: 'topic:a' },
      askers: { 'ask-1': { external: 'topic:a' }, again: { session: 's-c' } },
    },
    { id: 'ask-2', title: '交办', state: 'open', delegation: { delegator: { session: 'ask-1' }, asksBack: true } },
  ]);
  assert.deepEqual(upgrade(dir).data, next.data);
});
