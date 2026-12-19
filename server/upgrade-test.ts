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
