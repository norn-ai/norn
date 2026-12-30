import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TaskStore } from '../tasks/task-store.ts';
import { GoalStore } from './store.ts';
import type { Todo } from './store.ts';

const first = { session: 's1' },
  second = { session: 's2' },
  owner = { owner: true } as const;
const spec = { name: '发布', goal: '交付版本' };
const todo = (kind: 'person' | 'agent' | 'owner') => ({
  who: kind === 'person' ? { kind, name: '评审人' } : { kind },
  text: kind,
});

test('groups and since follow unfinished todos, pending items disappear, only a new todo reopens', () => {
  let now = 1;
  const store = new GoalStore(':memory:', () => now++);
  const id = store.create(first, spec, 'A');
  const read = () => store.read(id);
  assert.equal(read().group, 'in_progress');
  const add = (kind: 'person' | 'agent' | 'owner') => store.add(first, id, todo(kind));
  add('person');
  assert.equal(read().group, 'waiting_other');
  add('agent');
  assert.equal(read().group, 'waiting_other');
  add('owner');
  const asked = read().todos[0];
  store.add(first, id, { ...todo('owner'), text: '确认' });
  assert.equal(read().group, 'waiting_owner');
  assert.equal(read().since, asked.askedAt);
  store.finish(second, id, asked.id);
  assert.ok(read().todos.at(-1)?.done);
  assert.equal(read().since, read().todos[0].askedAt);
  const pending: Todo = { ...todo('owner'), id: 'p', pendingId: 'p', askedAt: 0, topicId: 'A' };
  assert.equal(store.read(id, [pending]).since, 0);
  assert.equal(read().todos.length, 4);
  store.state(first, id, 'done', '交付');
  assert.equal(read().group, 'done');
  assert.equal(read().since, read().updatedAt);
  add('agent');
  assert.equal(read().state, 'done');
  store.add(second, id, { ...todo('agent'), text: '再检查' });
  assert.equal(read().state, 'open');
  store.state(owner, id, 'dropped');
  assert.equal(read().group, 'done');
  store.add(first, id, { ...todo('person'), text: '签字' });
  assert.equal(read().state, 'open');
});

test('existing task database, independent writers and retries preserve both answers and one audit per change', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  new TaskStore(path).close();
  const a = new GoalStore(path, () => 123),
    b = new GoalStore(path, () => 124);
  const id = a.create(first, spec, 'A');
  assert.equal(b.create(first, spec, 'A'), id);
  for (const store of [a, b]) {
    store.add(first, id, todo('agent'));
    store.add(first, id, todo('owner'));
    store.link(second, id, { title: '说明', url: 'https://example.org' });
    store.edit(second, id, { head: '评审' });
  }
  const [x, y] = a.read(id).todos;
  await Promise.all([
    Promise.resolve().then(() => a.finish(first, id, x.id, '好')),
    Promise.resolve().then(() => b.finish(second, id, y.id)),
  ]);
  b.finish(second, id, x.id);
  assert.equal(a.read(id).todos.filter((x) => x.done).length, 2);
  assert.equal(a.read(id).todos.find((t) => t.id === x.id)?.done?.answer, '好');
  const history = a.history();
  assert.equal(history.length, 7);
  assert.deepEqual(history.at(-1)?.actor, second);
  assert.equal(history.at(-1)?.at, 124);
  assert.equal(history.at(-1)?.changes[0].item, y.id);
  assert.equal(history.at(-1)?.changes[0].before.done, undefined);
  assert.equal(history.at(-1)?.changes[0].after.done.at, 124);
});

test('owner removals survive inheritance and merges in either direction, old IDs resolve transitively', () => {
  const store = new GoalStore(':memory:');
  const a = store.create(first, spec, 'A'),
    b = store.create(first, spec, 'B'),
    c = store.create(first, spec, 'C');
  store.join(first, a, 'B');
  store.move(owner, a, 'B', null);
  assert.throws(() => store.join(second, a, 'B'));
  store.inherit(first, 'A', 'B', false);
  assert.deepEqual(store.ids('B'), [b]);
  store.add(first, a, todo('agent'));
  store.link(first, a, { title: '说明', url: 'https://example.org' });
  store.merge(second, b, a);
  assert.deepEqual(store.ids('B'), []);
  store.join(first, c, 'B');
  store.merge(second, a, c);
  const n = store.history().length;
  store.merge(second, a, c);
  assert.equal(store.history().length, n);
  assert.deepEqual(store.ids('B'), []);
  assert.throws(() => store.join(second, b, 'B'));
  store.join(owner, b, 'B');
  assert.deepEqual(store.ids('B'), [c]);
  store.edit(second, b, { head: '修改' });
  assert.equal(store.read(c).head, '修改');
  assert.equal(store.read(b).id, c);
  assert.equal(store.read(c).todos.length, 1);
  assert.equal(store.read(c).links.length, 1);
  assert.deepEqual(store.list(true), [c]);
});

test('only one open goal of a non-resident topic is inherited, even with closed goals', () => {
  const s = new GoalStore(':memory:');
  const open = () => s.inherit(first, 'A', 'child', false);
  open();
  const a = s.create(first, spec, 'A');
  s.inherit(first, 'A', 'child', true);
  assert.deepEqual(s.ids('child'), []);
  const b = s.create(first, { ...spec, name: '检查' }, 'A');
  open();
  assert.deepEqual(s.ids('child'), []);
  s.state(first, b, 'done', '完成');
  open();
  open();
  assert.deepEqual(s.ids('child'), [a]);
  assert.deepEqual(s.list(false), [a]);
});

for (const direction of ['forward', 'reverse']) {
  test('owner move beats removal on merge ' + direction, () => {
    const s = new GoalStore(':memory:');
    const a = s.create(first, spec, 'T');
    const b = s.create(second, spec, 'U');
    s.join(second, b, 'T');
    s.move(owner, a, 'T', b);
    if (direction === 'forward') s.merge(first, a, b);
    else s.merge(first, b, a);
    assert.deepEqual(s.ids('T'), [s.resolve(a)]);
    s.join(second, b, 'T');
    assert.throws(() => s.move(first, a, 'T', null));
    assert.deepEqual(s.ids('T'), [s.resolve(a)]);
    s.move(owner, b, 'T', null);
    assert.throws(() => s.join(first, a, 'T'));
  });
}

test('an owner import protects membership even after an agent join', () => {
  const s = new GoalStore(':memory:');
  const id = s.save({ key: 'import', fields: spec, topicIds: ['T'], todos: [], links: [] });
  s.join(first, id, 'T');
  assert.throws(() => s.move(second, id, 'T', null));
  assert.deepEqual(s.ids('T'), [id]);
});

test('ask again after completion keeps the first answer and deduplicates retries', () => {
  let now = 0;
  const s = new GoalStore(':memory:', () => now);
  const id = s.create(first, spec, 'T');
  const ask = () => s.add(first, id, todo('owner'));
  ask();
  const original = s.read(id).todos[0];
  s.finish(second, id, original.id, '一次');
  ask();
  assert.equal(s.read(id).todos.length, 1);
  now += 5000;
  ask();
  now += 5000;
  ask();
  const [next, previous] = s.read(id).todos;
  assert.notEqual(next.id, original.id);
  assert.equal(next.done, undefined);
  assert.equal(previous.done?.answer, '一次');
  assert.equal(s.history().length, 4);
});

test('one malformed todo is logged and skipped without losing the other todos', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  const logged: string[] = [];
  const s = new GoalStore(path, Date.now, (message) => logged.push(message));
  const id = s.create(first, spec, 'T');
  s.add(first, id, todo('agent'));
  const db = new DatabaseSync(path);
  const insert = db.prepare('insert into goal_todos(id,goalId,data) values(?,?,?)');
  for (const data of ['{', '{}', 'null', '{"who":{"kind":"person"}}']) insert.run(data, id, data);
  db.close();
  assert.equal(s.read(id).todos.length, 1);
  assert.equal(logged.length, 4);
  s.add(second, id, todo('owner'));
  assert.equal(s.read(id).todos.length, 2);
  assert.equal(logged.length, 4);
});

for (const direction of ['source', 'target']) {
  test('agent merge cannot use an owner-ended ' + direction + ' even through an alias', () => {
    for (const state of ['done', 'dropped'] as const) {
      const s = new GoalStore(':memory:');
      const id = s.create(first, spec, 'T');
      const alias = s.create(first, spec, 'U');
      const other = s.create(second, spec, 'V');
      s.merge(first, alias, id);
      s.add(second, other, todo('agent'));
      s.state(owner, id, state);
      const history = s.history().length;
      const merge = (actor: typeof first | typeof owner) =>
        direction === 'source' ? s.merge(actor, alias, other) : s.merge(actor, other, alias);
      assert.throws(() => merge(second));
      assert.equal(s.history().length, history);
      assert.equal(s.resolve(alias), id);
      assert.equal(s.resolve(other), other);
      assert.equal(s.read(id).state, state);
      merge(owner);
      assert.equal(s.resolve(id), s.resolve(other));
    }
  });
}

test('a session is named per goal, renaming leaves membership and the goal time alone', () => {
  let now = 1;
  const store = new GoalStore(':memory:', () => now++);
  const id = store.create(first, spec, 'A'),
    other = store.create(first, { ...spec, name: '复查' }, 'A');
  store.join(first, id, 'B', '主要开发');
  store.label(first, other, 'A', '群里的原始反馈');
  assert.deepEqual(store.read(id).labels, { B: '主要开发' });
  assert.deepEqual(store.read(other).labels, { A: '群里的原始反馈' });
  const { updatedAt, topicIds } = store.read(id);
  const n = store.history().length;
  store.join(second, id, 'B', '评审 !310');
  store.join(second, id, 'B', '评审 !310');
  store.join(second, id, 'B');
  assert.deepEqual(store.read(id).labels, { B: '评审 !310' });
  assert.deepEqual(store.read(id).topicIds, topicIds);
  assert.equal(store.read(id).updatedAt, updatedAt);
  assert.equal(store.history().length, n + 1);
});

test('writing a name cannot bring back a topic the owner removed, and only members of a goal are named', () => {
  const store = new GoalStore(':memory:');
  const id = store.create(first, spec, 'A');
  assert.throws(() => store.label(first, id, 'B', '评审'));
  store.join(first, id, 'B', '评审');
  store.move(owner, id, 'B', null);
  assert.throws(() => store.join(second, id, 'B', '新名称'));
  assert.throws(() => store.label(second, id, 'B', '新名称'));
  assert.throws(() => store.label(owner, id, 'B', '新名称'));
  assert.deepEqual(store.ids('B'), []);
  store.join(owner, id, 'B');
  assert.deepEqual(store.read(id).labels, { B: '评审' });
  store.join(first, id, 'C', '临时');
  store.move(first, id, 'C', null);
  store.join(first, id, 'C');
  assert.equal(store.read(id).labels.C, undefined);
});

test('merging keeps the target name, lead and inherited memberships do not invent or drop names', () => {
  const store = new GoalStore(':memory:');
  const source = store.create(first, spec, 'A'),
    target = store.create(first, { ...spec, name: '目标' }, 'A');
  store.join(first, source, 'B', '来源独有');
  store.join(first, source, 'C', '来源名称');
  store.join(first, target, 'C', '目标名称');
  store.label(first, source, 'A', '两边一方');
  store.merge(second, source, target);
  assert.deepEqual(store.read(target).labels, { A: '两边一方', B: '来源独有', C: '目标名称' });
  store.assign(owner, target, 'C');
  store.assign(owner, target, 'D');
  store.inherit(first, 'B', 'child', false);
  store.inherit(first, 'B', 'C', false);
  assert.deepEqual(store.read(target).labels, { A: '两边一方', B: '来源独有', C: '目标名称' });
});

test('a database from before names works, and still takes the writes of the previous release after a rollback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  const old = new DatabaseSync(path);
  old.exec(`
    create table goals(id text primary key,name text not null,goal text not null,head text not null,state text not null,
      updatedAt integer not null, endedAt integer, endedByOwner integer not null default 0, merged text, creationKey text unique);
    create table goal_places(goalId text,topicId text,membership text not null,primary key(goalId,topicId));
    insert into goals(id,name,goal,head,state,updatedAt) values('g','发布','交付版本','','open',1);
    insert into goal_places values('g','A','agent_added');`);
  old.close();
  const store = new GoalStore(path);
  assert.deepEqual(store.read('g').topicIds, ['A']);
  assert.deepEqual(store.read('g').labels, {});
  store.label(first, 'g', 'A', '主要开发');
  const previous = new DatabaseSync(path);
  t.after(() => previous.close());
  previous.prepare('insert or replace into goal_places values(?,?,?)').run('g', 'B', 'agent_added');
  assert.deepEqual(store.read('g').topicIds.sort(), ['A', 'B']);
  assert.deepEqual(new GoalStore(path).read('g').labels, { A: '主要开发' });
});
