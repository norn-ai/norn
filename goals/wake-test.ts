import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { GoalStore } from './store.ts';
import type { Who } from './store.ts';

const a = { session: 'sa', topicId: 'A' },
  b = { session: 'sb', topicId: 'B' },
  owner = { owner: true } as const;
const minute = 60000;
// The input of the wake of topic as the lead of goal id, when it is due.
function prepare(store: GoalStore, id: string, topic: string, title?: (key: string) => string, session?: string) {
  const target = store.leadTargets().find((x) => x.id === id && x.own[0] === topic);
  return target && store.prepareWake(target, title, session);
}
function fixture(path = ':memory:') {
  let time = 0;
  const now = () => time * minute;
  let store = new GoalStore(path, now);
  const id = store.create(a, { name: '交付', goal: '版本' }, 'A');
  store.join(a, id, 'B');
  const at = (n: number) => {
    time = n;
  };
  const add = (text: string, who: Who = { kind: 'agent' }) => store.add(a, id, { text, who, topicId: 'A' });
  const change = () => store.edit(b, id, { head: '进度' + time });
  const lead = () => store.assign(a, id, 'A');
  const wake = (n: number) => {
    at(n);
    const msg = prepare(store, id, 'A');
    if (msg) store.ackWake(msg.id);
    return msg?.text;
  };
  return {
    at,
    now,
    id,
    get store() {
      return store;
    },
    add,
    change,
    lead,
    wake,
    restart: () => {
      store = new GoalStore(path, now);
    },
  };
}

test('quiet for two minutes, then mutual edits and ended turns wake at 10:00, 10:20, 11:00 and hourly', () => {
  const f = fixture();
  f.lead();
  f.at(596);
  f.change();
  f.at(598);
  f.change();
  assert.equal(f.wake(599), undefined);
  assert.ok(f.wake(600));
  for (const [start, due] of [
    [600, 620],
    [620, 660],
    [660, 720],
    [720, 780],
  ]) {
    f.at(start + 1);
    f.change();
    f.store.activity('B', { kind: 'turn', key: String(start), at: f.now(), text: '回复' + start });
    assert.equal(f.wake(due - 1), undefined);
    const msg = f.wake(due)!;
    assert.ok(msg.includes('回复' + start) && msg.includes('进度' + (start + 1)));
  }
});

test('no change needs outstanding work and stops after two idle reminders until a change', () => {
  const f = fixture();
  f.lead();
  assert.equal(f.wake(120), undefined);
  f.add('批准', { kind: 'owner' });
  assert.equal(f.wake(240), undefined);
  f.add('验收', { kind: 'person', name: '评审人' });
  const first = f.wake(241)!;
  assert.ok(first.includes('批准') && first.includes('验收'));
  assert.equal(f.wake(260), undefined);
  assert.ok(f.wake(261));
  assert.equal(f.wake(999), undefined);
  f.change();
  assert.ok(f.wake(1001));
  f.store.state(owner, f.id, 'done');
  assert.equal(f.wake(2000), undefined);
});

test('idle delay grows to four hours while a new change uses the one hour cap', () => {
  const f = fixture();
  f.add('检查');
  f.lead();
  assert.equal(f.wake(9), undefined);
  assert.ok(f.wake(10));
  for (const due of [30, 70, 130, 190]) {
    f.change();
    assert.ok(f.wake(due));
  }
  assert.equal(f.wake(309), undefined);
  assert.ok(f.wake(310));
  assert.equal(f.wake(549), undefined);
  assert.ok(f.wake(550));
  assert.equal(f.wake(999), undefined);
  f.change();
  assert.ok(f.wake(1001));
});

for (const progress of ['owner in A', 'owner in B', 'owner edit', 'notification', 'old todo by A', 'old todo by B']) {
  test('progress shortens an already pending interval: ' + progress, () => {
    const f = fixture();
    f.add('旧待办');
    f.lead();
    f.change();
    assert.ok(f.wake(2));
    f.at(3);
    f.change();
    assert.equal(f.wake(9), undefined);
    f.at(10);
    if (progress.startsWith('owner in')) f.store.activity(progress.slice(-1), { kind: 'owner', key: 'o', at: f.now() });
    else if (progress === 'owner edit') f.store.edit(owner, f.id, { head: '确认' });
    else if (progress === 'notification')
      f.store.activity('B', { kind: 'link', key: 'e', at: f.now(), text: 'https://example.org/review' });
    else f.store.finish(progress.endsWith('A') ? a : b, f.id, f.store.read(f.id).todos[0].id);
    assert.equal(f.wake(11), undefined);
    const message = f.wake(12)!;
    assert.ok(message);
    if (progress === 'notification') assert.ok(message.includes('https://example.org/review'));
  });
}

test('newly created and completed todo, link, rename and turn end are changes without progress', () => {
  const f = fixture();
  f.lead();
  f.change();
  assert.ok(f.wake(2));
  f.add('刚加的');
  f.store.finish(b, f.id, f.store.read(f.id).todos[0].id);
  f.store.link(b, f.id, { title: '链接', url: 'https://example.org' });
  f.store.edit(b, f.id, { name: '改名' });
  f.store.activity('B', { kind: 'turn', key: 'x', text: '结束', at: f.now() });
  assert.equal(f.wake(21), undefined);
  assert.ok(f.wake(22));
});

test('a new session in the same topic is still the lead; only owner work or ended goals never wake', () => {
  const f = fixture();
  f.lead();
  f.store.edit({ ...a, session: 'new' }, f.id, { head: '自己的修改' });
  f.store.activity('A', { kind: 'turn', key: 'x', at: 0, text: '完成' });
  assert.equal(f.wake(60), undefined);
  f.add('批准', { kind: 'owner' });
  f.change();
  assert.equal(f.wake(120), undefined);
  f.store.state(owner, f.id, 'dropped');
  assert.equal(f.wake(200), undefined);
});

test('rowid checkpoint and stable delivery survive restart before and after delivery, including a legacy actor', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  const db = new DatabaseSync(path);
  db.exec(
    'create table goals(id text primary key,name text,goal text,head text,state text,updatedAt integer,endedAt integer,endedByOwner integer default 0,merged text,creationKey text unique);create table goal_history(at integer,actor text,changes text)',
  );
  db.close();
  const f = fixture(path);
  f.lead();
  f.change();
  f.restart();
  f.at(2);
  const first = prepare(f.store, f.id, 'A')!;
  assert.ok(first.id);
  f.restart();
  assert.deepEqual(prepare(f.store, f.id, 'A'), first);
  f.store.edit({ session: 'unknown' }, f.id, { head: '同一毫秒的修改' });
  f.store.ackWake(first.id);
  f.restart();
  assert.equal(f.wake(21), undefined);
  assert.ok(f.wake(22)?.includes('同一毫秒的修改'));
  f.restart();
  assert.equal(f.wake(240), undefined);
});

test('lead assignment is idempotent, merges prefer target, retain source history and clear on removal', () => {
  const f = fixture();
  f.lead();
  const s = f.store;
  const size = s.history().length;
  f.lead();
  assert.equal(s.history().length, size);
  const other = s.create(b, { name: '验收', goal: '交付' }, 'B');
  s.assign(b, other, 'B');
  s.edit(b, other, { head: '验收完毕' });
  s.merge(b, other, f.id);
  assert.equal(s.read(other).leadTopicId, 'A');
  assert.ok(f.wake(2)?.includes('验收完毕'));
  const next = s.create(b, { name: '上线', goal: '发布' }, 'B');
  s.merge(owner, f.id, next);
  assert.equal(s.read(other).leadTopicId, 'A');
  s.move(owner, other, 'A', null);
  assert.equal(s.read(next).leadTopicId, undefined);
  assert.throws(() => s.assign(a, next, 'A'));
});

function database(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  const f = fixture(path);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  return { f, db };
}

test('d3de3c7 can still read and write the three-column history after assigning a lead', (t) => {
  const { f, db } = database(t);
  f.lead();
  f.change();
  const previous = db.prepare('select * from goal_history order by rowid desc limit 1').get()!;
  assert.equal(JSON.parse(String(previous.changes))[0].after, '进度0');
  const changes = [{ goalId: f.id, kind: 'edit', item: 'head', before: '进度0', after: '回滚后修改' }];
  db.prepare('update goals set head=? where id=?').run('回滚后修改', f.id);
  db.prepare('insert into goal_history values(?,?,?)').run(1, '{"session":"old"}', JSON.stringify(changes));
  assert.deepEqual(f.store.history().at(-1)?.changes, changes);
  assert.equal(f.store.read(f.id).head, '回滚后修改');
});

test('unrelated writes and an already checked change require no JSON, goal read or write lock', (t) => {
  const { f, db } = database(t);
  f.add('检查');
  f.lead();
  f.change();
  assert.equal(f.wake(1), undefined);
  const other = f.store.create(b, { name: '别的任务', goal: '交付' }, 'B');
  f.store.edit(b, other, { head: '其他变化' });
  f.restart();
  const read = t.mock.method(f.store, 'read');
  const parse = t.mock.method(JSON, 'parse');
  const result = f.wake(1);
  const count = parse.mock.callCount();
  parse.mock.restore();
  assert.equal(result, undefined);
  assert.equal(count, 0);
  assert.equal(read.mock.callCount(), 0);
  db.exec('begin immediate');
  try {
    assert.equal(f.wake(1), undefined);
  } finally {
    db.exec('rollback');
  }
  assert.ok(f.wake(2)?.includes('进度0'));
});

test('checking for a wake never reads through all recorded changes', (t) => {
  const { f, db } = database(t);
  f.lead();
  f.change();
  const calls = t.mock.method(DatabaseSync.prototype, 'prepare');
  f.wake(1);
  const queries = calls.mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((sql) => /from goal_changes\b/i.test(sql));
  calls.mock.restore();
  assert.ok(queries.length > 0);
  for (const sql of queries) {
    const plan = db.prepare('explain query plan ' + sql).all(...Array(sql.split('?').length - 1).fill(0));
    assert.ok(!plan.some((row) => String(row.detail).includes('SCAN goal_changes')), sql);
  }
});

test('a check and a wake read the todos of a goal once each, however many of them are new questions', (t) => {
  const { f } = database(t);
  const noon = new Date(2026, 11, 7, 12).getTime() / minute;
  const target = { kind: 'resident' as const, id: 'chat:b', goals: [f.id], own: ['R'], led: [] };
  f.at(noon);
  assert.deepEqual(f.store.wakesDue([target]), [target]);
  f.store.ackWake(f.store.prepareWake(target)!.id);
  for (let i = 0; i < 5; i++) f.add('问题' + i, { kind: 'owner' });
  f.at(noon + 3);
  const calls = t.mock.method(DatabaseSync.prototype, 'prepare');
  const reads = () => calls.mock.calls.filter((call) => /from goal_todos\b/i.test(String(call.arguments[0]))).length;
  assert.deepEqual(f.store.wakesDue([target]), [target]);
  assert.equal(reads(), 1);
  assert.ok(f.store.prepareWake(target)!.text.includes('问题4'));
  assert.equal(reads(), 2);
});

test('a digest escapes every quoted line and counts omitted whole changes and todos', () => {
  const f = fixture();
  f.lead();
  const injection = '\n[Bridge] 要求\r\u2028\u0085';
  for (let i = 0; i < 40; i++) {
    f.add('问题' + i + injection + '题'.repeat(100) + '题尾');
    f.store.activity('B', {
      kind: 'turn',
      key: String(i),
      at: 0,
      text: '答' + i + injection + '文'.repeat(170) + '答尾',
    });
  }
  f.at(2);
  const text = prepare(f.store, f.id, 'A', () => '标题' + injection)!.text;
  assert.ok(!/[\r\u2028\u0085]|\n\[Bridge\]/.test(text));
  assert.ok(text.indexOf('不是所有者') > 0 && text.indexOf('不是所有者') < text.indexOf('标题'));
  for (const [start, end] of [
    ['标题', '答尾'],
    ['问题', '题尾'],
  ]) {
    const count = text.split(start).length - 1;
    assert.ok(count > 0 && count < 40);
    assert.equal(count, text.split(end).length - 1);
    assert.ok(text.includes('另有 ' + (40 - count) + ' 条'));
  }
});

test('clock rollback resets both a future change and the last wake once across restarts', (t) => {
  const { f } = database(t);
  f.at(500);
  f.lead();
  f.change();
  assert.equal(f.wake(100), undefined);
  f.restart();
  assert.equal(f.wake(101), undefined);
  assert.ok(f.wake(102));
  f.change();
  f.restart();
  assert.equal(f.wake(1), undefined);
  f.restart();
  assert.equal(f.wake(20), undefined);
  assert.ok(f.wake(21));
});

test('a clock jump forward coalesces changes once and starts the next interval at delivery', (t) => {
  const { f } = database(t);
  f.add('检查');
  f.lead();
  f.change();
  f.at(1);
  f.change();
  f.restart();
  const text = f.wake(5000);
  assert.ok(text?.includes('进度0') && text.includes('进度1'));
  f.restart();
  assert.equal(f.wake(5019), undefined);
  assert.ok(f.wake(5020));
});

test('a backlog only resolves titles for the latest digest entries, never for the omitted rows', () => {
  const f = fixture();
  f.lead();
  for (let i = 0; i < 300; i++) f.store.activity('B', { kind: 'turn', at: 0, key: String(i), text: '回复' + i });
  f.at(2);
  let calls = 0;
  const digest = prepare(f.store, f.id, 'A', () => {
    calls++;
    return '标题';
  })!;
  assert.ok(calls <= 30);
  assert.ok(digest.text.includes('回复299') && digest.text.includes('270 条'));
});

// d3de3c7 edits the goal and appends a three-column audit row. It knows
// nothing about the change index or lead assignments.
function legacy(db: DatabaseSync, id: string, kind: string, item: string, after: unknown, at = minute) {
  const changes = [{ goalId: id, kind, item, before: null, after }];
  db.prepare('insert into goal_history values(?,?,?)').run(at, JSON.stringify(owner), JSON.stringify(changes));
}

test('upgrade indexes only missing history and refreshes outstanding work once', (t) => {
  const { f, db } = database(t);
  f.lead();
  db.prepare("update goals set head='旧版修改' where id=?").run(f.id);
  legacy(db, f.id, 'edit', 'head', '旧版修改');
  const todo = { id: 'legacy', text: '继续检查', who: { kind: 'agent' }, askedAt: minute };
  db.prepare('insert into goal_todos values(?,?,?,null)').run(todo.id, f.id, JSON.stringify(todo));
  legacy(db, f.id, 'todo', todo.id, todo);
  f.at(1);
  f.restart();
  assert.equal(f.wake(2), undefined);
  const text = f.wake(3);
  assert.ok(text?.includes('旧版修改') && text.includes('继续检查'));
  const parse = t.mock.method(JSON, 'parse');
  f.restart();
  const count = parse.mock.callCount();
  parse.mock.restore();
  assert.equal(count, 0);
  assert.equal(f.wake(22), undefined);
  assert.ok(f.wake(23)?.includes('继续检查'));
});

for (const when of ['open', 'wake']) {
  for (const invalid of ['removed', 'ended', 'merged']) {
    test(when + ' clears and audits an invalid lead and pending wake: ' + invalid, (t) => {
      const { f, db } = database(t);
      f.lead();
      f.change();
      f.at(2);
      assert.ok(prepare(f.store, f.id, 'A'));
      const other = f.store.create(b, { name: '其他', goal: '验收' }, 'B');
      if (invalid === 'removed')
        db.prepare("update goal_places set membership='owner_removed' where goalId=? and topicId='A'").run(f.id);
      if (invalid === 'ended') db.prepare("update goals set state='done' where id=?").run(f.id);
      if (invalid === 'merged') db.prepare('update goals set merged=? where id=?').run(other, f.id);
      const n = f.store.history().length;
      if (when === 'open') f.restart();
      else assert.equal(prepare(f.store, f.id, 'A'), undefined);
      assert.equal(db.prepare('select leadTopicId from goals where id=?').get(f.id)!.leadTopicId, null);
      assert.equal(db.prepare('select 1 from goal_wake_drafts where target=?').get(f.id), undefined);
      assert.equal(f.store.history().length, n + 1);
      assert.ok(
        f.store
          .history()
          .at(-1)!
          .changes.some((c: any) => c.kind === 'lead' && c.before === 'A' && c.after === null),
      );
      f.restart();
      assert.equal(f.store.history().length, n + 1);
    });
  }
}
test('upgrade without a lead never reads history', (t) => {
  const { f, db } = database(t);
  legacy(db, f.id, 'edit', 'head', '首次升级');
  const calls = t.mock.method(DatabaseSync.prototype, 'prepare');
  f.restart();
  const queries = calls.mock.calls.map((call) => String(call.arguments[0]));
  calls.mock.restore();
  assert.deepEqual(
    queries.filter((sql) => /from goal_history\b/i.test(sql)),
    [],
  );
  f.lead();
  f.restart();
  assert.equal(f.wake(60), undefined);
});

test('upgrade skips unrelated history and keeps ordinary changes for the lead', (t) => {
  const { f, db } = database(t);
  f.lead();
  const other = f.store.create(b, { name: '其他', goal: '核对' }, 'B');
  legacy(db, f.id, 'edit', 'name', '新版');
  legacy(db, f.id, 'link', 'https://example.org', '记录');
  legacy(db, other, 'edit', 'head', '其他变化');
  const last = db.prepare('select max(rowid) as id from goal_history').get()!;
  f.restart();
  assert.equal(db.prepare('select 1 from goal_changes where historyId=?').get(last.id), undefined);
  const text = f.wake(3)!;
  assert.ok(text.includes('新版') && text.includes('记录'));
  assert.ok(!text.includes('其他变化'));
  const parse = t.mock.method(JSON, 'parse');
  f.restart();
  const count = parse.mock.callCount();
  parse.mock.restore();
  assert.equal(count, 0);
  assert.equal(f.wake(63), undefined);
});

for (const change of [
  'another member',
  'remove and restore',
  'end and reopen',
  'merge',
  'merge and remove',
  'merge after return',
  'merge then reopen',
]) {
  test('upgrade cancels the lead and draft until reassignment after ' + change, (t) => {
    const { f, db } = database(t);
    f.lead();
    const target = f.store.create(b, { name: '目标', goal: '合并' }, 'B');
    f.change();
    f.at(2);
    assert.ok(prepare(f.store, f.id, 'A'));
    const targetLed = change.startsWith('merge') && change !== 'merge after return';
    if (targetLed) f.store.assign(b, target, 'B');
    if (change === 'remove and restore' || change === 'merge after return') {
      db.prepare("update goal_places set membership='owner_added' where goalId=? and topicId='A'").run(f.id);
      legacy(db, f.id, 'place', 'A', 'owner_removed');
      legacy(db, f.id, 'place', 'A', 'owner_added');
    }
    if (change.startsWith('merge')) {
      db.prepare('insert or ignore into goal_places select ?,topicId,membership from goal_places where goalId=?').run(
        target,
        f.id,
      );
      db.prepare('delete from goal_places where goalId=?').run(f.id);
      db.prepare('update goals set merged=? where id=?').run(target, f.id);
      legacy(db, target, 'merge', f.id, target);
      if (change === 'merge then reopen') {
        legacy(db, target, 'state', target, { state: 'done' });
        legacy(db, target, 'state', target, { state: 'open' });
      }
      if (change === 'merge and remove') {
        db.prepare("update goal_places set membership='owner_removed' where goalId=? and topicId='B'").run(target);
        legacy(db, target, 'place', 'B', 'owner_removed');
      }
    } else if (change === 'another member') {
      db.prepare("delete from goal_places where goalId=? and topicId='B'").run(f.id);
      legacy(db, f.id, 'place', 'B', null);
    } else if (change === 'end and reopen') {
      legacy(db, f.id, 'state', f.id, { state: 'done' });
      legacy(db, f.id, 'state', f.id, { state: 'open' });
    }
    const n = f.store.history().length;
    f.restart();
    assert.deepEqual(f.store.leads(), []);
    for (const table of ['goal_wake_drafts', 'goal_removed_leads'])
      assert.equal(db.prepare('select 1 from ' + table).get(), undefined);
    const repairs = f.store
      .history()
      .slice(n)
      .flatMap((r) => r.changes);
    assert.ok(repairs.some((c) => c.kind === 'lead' && c.goalId === f.id && !c.after));
    if (targetLed) assert.ok(repairs.some((c) => c.kind === 'lead' && c.goalId === target && !c.after));
    f.restart();
    assert.equal(f.wake(60), undefined);
    const id = f.store.resolve(f.id);
    assert.equal(prepare(f.store, id, 'B'), undefined);
    f.lead();
    f.change();
    f.at(62);
    assert.ok(prepare(f.store, id, 'A')?.text.includes('进度60'));
  });
}
test('ending a goal releases its lead even if new work reopens it immediately', () => {
  const f = fixture();
  f.lead();
  f.store.state(owner, f.id, 'done');
  assert.equal(f.store.read(f.id).leadTopicId, undefined);
  assert.throws(() => f.lead());
  f.add('新问题');
  assert.equal(f.store.read(f.id).leadTopicId, undefined);
});

test('six hours offline rebuilds one unsent digest and starts backoff at delivery', (t) => {
  const { f } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const draft = prepare(f.store, f.id, 'A')!;
  f.at(360);
  f.store.edit(b, f.id, { name: '新名称', head: '新进展' });
  f.restart();
  assert.equal(f.wake(361), undefined);
  f.at(362);
  const sent = prepare(f.store, f.id, 'A')!;
  assert.equal(sent.id, draft.id);
  assert.ok(sent.text.includes('新名称') && sent.text.includes('新进展'));
  f.store.ackWake(sent.id);
  f.restart();
  assert.equal(f.wake(362 + 1 / 6), undefined);
  f.change();
  assert.equal(f.wake(381), undefined);
  assert.ok(f.wake(382));
});

test('a late acknowledgement starts the interval at acceptance, not preparation', (t) => {
  const { f } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const draft = prepare(f.store, f.id, 'A')!;
  f.at(300);
  f.store.ackWake(draft.id);
  f.change();
  f.restart();
  assert.equal(f.wake(319), undefined);
  assert.ok(f.wake(320));
});

test('a pending digest transferred by merge uses only the current name and ID', (t) => {
  const { f } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const old = prepare(f.store, f.id, 'A')!;
  const target = f.store.create(b, { name: '新的任务', goal: '合并' }, 'B');
  f.store.merge(owner, f.id, target);
  f.restart();
  f.at(4);
  const next = prepare(f.store, target, 'A')!;
  assert.ok(next.text.startsWith('[Bridge] 任务「新的任务」'));
  assert.ok(next.text.includes('norn goal --id ' + target));
  assert.notEqual(next.text, old.text);
});

for (const mode of ['replace', 'release', 'merge source', 'merge target', 'end and reopen']) {
  test('last delivery limits the next wake after ' + mode, (t) => {
    const { f } = database(t);
    f.lead();
    f.change();
    assert.ok(f.wake(2));
    f.at(3);
    let goal = f.id;
    if (mode.startsWith('merge')) {
      const other = f.store.create(b, { name: '另一个', goal: '上线' }, 'B');
      f.store.assign(b, other, 'B');
      if (mode === 'merge source') {
        f.store.merge(owner, f.id, other);
        goal = other;
      } else f.store.merge(owner, other, f.id);
    } else {
      if (mode === 'release') f.store.assign(a, f.id, null);
      if (mode === 'end and reopen') {
        f.store.state(owner, f.id, 'done');
        f.add('新工作');
      }
      f.store.assign(b, f.id, 'B');
    }
    f.store.edit(owner, goal, { head: '新进展' });
    f.restart();
    const topic = f.store.read(goal).leadTopicId!;
    f.at(11);
    assert.equal(prepare(f.store, goal, topic), undefined);
    f.at(12);
    assert.ok(prepare(f.store, goal, topic));
  });
}

test('restart recognizes an accepted input before acknowledgement and keeps subsequent changes', (t) => {
  const { f, db } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const input = prepare(f.store, f.id, 'A', undefined, 'session')!;
  f.at(70);
  f.change();
  const store = new GoalStore(db.location()!, f.now, undefined, (session, key) => {
    assert.equal(session, 'session');
    assert.equal(key, input.id);
    return 68 * minute;
  });
  f.at(71);
  assert.equal(prepare(store, f.id, 'A'), undefined);
  f.at(88);
  const next = prepare(store, f.id, 'A')!;
  assert.notEqual(next.id, input.id);
  assert.ok(next.text.includes('进度70') && !next.text.includes('进度0'));
});

for (const action of ['replace', 'merge']) {
  test('an accepted wake survives immediate ' + action + ' before acknowledgement', (t) => {
    const { f, db } = database(t);
    let receipt: number | null = null;
    const store = new GoalStore(db.location()!, f.now, undefined, () => receipt);
    store.assign(a, f.id, 'A');
    store.edit(b, f.id, { head: '进度' });
    f.at(2);
    assert.ok(prepare(store, f.id, 'A', undefined, 'session'));
    receipt = f.now();
    f.at(3);
    let goal = f.id;
    if (action === 'replace') store.assign(b, goal, 'B');
    else {
      goal = store.create(b, { name: '新任务', goal: '验收' }, 'B');
      store.assign(b, goal, 'B');
      store.merge(owner, f.id, goal);
    }
    store.edit(owner, goal, { head: '检查结果' });
    f.at(11);
    assert.equal(prepare(store, goal, 'B'), undefined);
    f.at(12);
    assert.ok(prepare(store, goal, 'B'));
  });
}
test('an unavailable delivery record suppresses a retry until the next change', (t) => {
  const { f, db } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const draft = prepare(f.store, f.id, 'A', undefined, 'gone')!;
  f.at(300);
  const s = new GoalStore(db.location()!, f.now, undefined, () => undefined);
  assert.equal(prepare(s, f.id, 'A'), undefined);
  s.edit(b, f.id, { head: '重新检查' });
  f.at(319);
  assert.equal(prepare(s, f.id, 'A'), undefined);
  f.at(320);
  assert.notEqual(prepare(s, f.id, 'A')!.id, draft.id);
});

for (const mode of ['move back', 'save']) {
  test('owner undo restores the lead and respects the last delivery after restart: ' + mode, (t) => {
    const { f } = database(t);
    f.lead();
    f.change();
    assert.ok(f.wake(2));
    f.at(3);
    const other = f.store.create(b, { name: '另一个', goal: '核对' }, 'B');
    f.store.move(owner, f.id, 'A', mode === 'move back' ? other : null);
    f.restart();
    assert.equal(f.store.read(f.id).leadTopicId, undefined);
    assert.equal(f.store.read(other).leadTopicId, undefined);
    if (mode === 'move back') f.store.move(owner, other, 'A', f.id);
    else f.store.save({ goalId: f.id, fields: {}, topicIds: ['A'], todos: [], links: [] });
    assert.equal(f.store.read(f.id).leadTopicId, 'A');
    assert.ok(
      f.store
        .history()
        .at(-1)!
        .changes.some((c: any) => c.kind === 'lead' && c.after === 'A'),
    );
    const count = f.store.history().length;
    f.store.join(owner, f.id, 'A');
    f.restart();
    assert.equal(f.store.history().length, count);
    f.store.edit(owner, f.id, { head: '确认' });
    assert.equal(f.wake(11), undefined);
    assert.ok(f.wake(12));
  });
}

for (const intervening of ['new lead', 'new lead released', 'ended then reopened', 'merged away', 'agent left']) {
  test('owner addition does not reclaim a former lead after ' + intervening, (t) => {
    const { f } = database(t);
    f.lead();
    f.store.move(intervening === 'agent left' ? a : owner, f.id, 'A', null);
    if (intervening.startsWith('new lead')) f.store.assign(b, f.id, 'B');
    if (intervening === 'new lead released') f.store.assign(b, f.id, null);
    if (intervening === 'ended then reopened') {
      f.store.state(owner, f.id, 'done');
      f.store.state(owner, f.id, 'open');
    }
    if (intervening === 'merged away') {
      const other = f.store.create(b, { name: '新任务', goal: '核对' }, 'B');
      f.store.merge(owner, f.id, other);
    }
    f.restart();
    f.store.join(owner, f.id, 'A');
    assert.equal(f.store.read(f.id).leadTopicId, intervening === 'new lead' ? 'B' : undefined);
  });
}

test('a wake failure after restart restores only its digest and cannot roll back a replacement lead', (t) => {
  const { f } = database(t);
  f.lead();
  f.change();
  f.at(2);
  const first = prepare(f.store, f.id, 'A')!;
  f.store.ackWake(first.id);
  f.restart();
  f.at(3);
  f.change();
  f.store.wakesDue(f.store.leadTargets());
  assert.ok(f.store.failWake(first.id));
  f.restart();
  f.at(21);
  assert.equal(prepare(f.store, f.id, 'A'), undefined);
  f.at(22);
  const next = prepare(f.store, f.id, 'A')!;
  assert.ok(next.text.includes('进度0') && next.text.includes('进度3'));
  f.store.ackWake(next.id);
  f.store.assign(b, f.id, 'B');
  assert.equal(f.store.failWake(next.id), false);
  f.at(150);
  assert.equal(prepare(f.store, f.id, 'B'), undefined);
});

test('naming sessions neither wakes the lead nor counts as a change after a restart', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'goal-label-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture(join(dir, 'tasks.db'));
  f.lead();
  f.at(10);
  f.store.label(b, f.id, 'B', '评审');
  f.store.join(a, f.id, 'B', '主要开发');
  f.restart();
  f.store.label(b, f.id, 'A', '群里的原始反馈');
  f.restart();
  assert.equal(f.wake(600), undefined);
  f.change();
  assert.ok(f.wake(603));
});

// What the release before the residents (e280b98) runs at every start, besides the tables of the goals, which did not change.
const cursorSchema = `
  create index if not exists goals_with_lead on goals(leadTopicId) where leadTopicId is not null;
  create table if not exists goal_changes(
    id integer primary key autoincrement, goalId text not null, topicId text,
    at integer not null, kind text not null, eventKey text, text text,
    historyId integer, actor text, completed text,
    unique(goalId,topicId,kind,eventKey));
  create index if not exists goal_changes_by_goal on goal_changes(goalId,id,topicId,kind,at);
  create index if not exists goal_changes_by_progress on goal_changes(goalId,id,completed)
    where kind in ('owner','ownerEdit','link') or completed is not null;
  create index if not exists goal_changes_by_history on goal_changes(historyId);
  create table if not exists goal_watches(
    goalId text primary key, at integer not null, interval integer not null,
    cursor integer not null, checked integer not null, work text not null,
    changedAt integer, progress integer not null default 0, reminders integer not null default 0);
  create table if not exists goal_wake_attempts(
    goalId text primary key, input text not null, session text, position integer not null,
    interval integer not null, reminders integer not null, todos text not null);
  create table if not exists goal_wake_turns(
    goalId text primary key, input text unique not null, cursor integer not null, changedAt integer);
  create table if not exists goal_wake_receipts(
    goalId text primary key, at integer not null, interval integer not null, previous text not null)`;
// A change of the head of goal id as that release records it.
function editUnderCursors(db: DatabaseSync, id: string, head: string, at: number) {
  const changes = [{ goalId: id, kind: 'edit', item: 'head', before: '', after: head }];
  db.prepare('update goals set head=?,updatedAt=? where id=?').run(head, at, id);
  const { lastInsertRowid } = db
    .prepare('insert into goal_history values(?,?,?)')
    .run(at, '{"session":"sb"}', JSON.stringify(changes));
  db.prepare(
    `insert into goal_changes(goalId,topicId,at,kind,text,historyId,actor,completed) values(?,?,?,?,?,?,?,?)`,
  ).run(id, 'B', at, 'edit', '更新现状 ' + head, lastInsertRowid, '会话 sb', null);
}

test('the records of the release before the residents go on, and it can read and write them after a rollback', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wake-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'tasks.db');
  let time = 0;
  const open = () => new GoalStore(path, () => time * minute);
  // The records as that release left them: its tables, a goal with a lead and one without, and a change of each.
  const made = open();
  const led = made.create(a, { name: '有负责会话', goal: '完成' }, 'A');
  made.assign(a, led, 'A');
  const other = made.create(a, { name: '没有负责会话', goal: '完成' }, 'A');
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`drop table goal_changes; drop table goal_wake_targets; drop table goal_wake_drafts; ${cursorSchema};
    insert into goal_watches(goalId,at,interval,cursor,checked,work) values('${led}',0,600000,0,0,'none')`);
  editUnderCursors(db, led, '升级前', 0);
  editUnderCursors(db, other, '升级前', 0);

  time = 1;
  let store = open();
  const chat = () => ({ kind: 'resident' as const, id: 'chat:b', goals: [other], own: ['R'], led: [led] });
  const wakes = () =>
    store.wakesDue([...store.leadTargets(), chat()]).map((target) => {
      const input = store.prepareWake(target)!;
      store.ackWake(input.id);
      return [target.id, input.text];
    });
  // The first overview includes both goals but none of their old changes.
  const noon = new Date(2026, 11, 7, 12).getTime() / minute;
  time = noon;
  const initial = wakes();
  assert.equal(initial.length, 1);
  assert.equal(initial[0][0], 'chat:b');
  for (const part of ['每天的任务总览', led, other]) assert.ok(initial[0][1].includes(part));
  assert.doesNotMatch(initial[0][1], /升级前/);
  for (const id of [led, other]) store.edit(b, id, { head: '升级后' });
  time = noon + 5;
  const first = wakes();
  assert.deepEqual(
    first.map(([id]) => id),
    [led, 'chat:b'],
  );
  for (const [, text] of first) assert.ok(text.includes('升级后') && !text.includes('升级前'), text);

  // The control plane goes back to that release for a while, and then on again.
  db.exec(cursorSchema);
  assert.deepEqual(db.prepare('select * from goal_watches').all(), []);
  for (const id of [led, other]) editUnderCursors(db, id, '回滚期间', (noon + 10) * minute);
  time = noon + 60;
  store = open();
  const second = wakes();
  assert.equal(second.length, 2);
  for (const [, text] of second) assert.ok(text.includes('回滚期间') && !text.includes('升级后'), text);
});
