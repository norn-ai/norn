import type { DatabaseSync } from 'node:sqlite';
import { uuid } from '../store/core.ts';
import type { Actor, Change, Todo } from './store.ts';
import { describe, prompt } from './wake-text.ts';

const minute = 60000;
const minimum = 10 * minute;
const maxEntries = 30;
// The same filter controls both the quiet period and the quoted changes.
const visible = "kind not in ('owner','repair') and (topicId is not ? or kind='link')";
const progressCandidate = "kind in ('owner','ownerEdit','link') or completed is not null";
export type Activity = { kind: 'turn' | 'link' | 'owner'; at: number; key: string; text?: string };
type Title = (id: string) => string;
type Work = 'none' | 'owner' | 'active';
type Watch = {
  goalId: string;
  name: string;
  leadTopicId: string;
  at: number;
  interval: number;
  reminders: number;
  work: Work;
  // The last delivered digest covers through cursor. We can check later
  // events once, leaving them available for the digest until it is due.
  cursor: number;
  checked: number;
  changedAt: number | null;
  progress: number;
  previous: string | null;
  pendingId: string | null;
  pendingText: string | null;
};

function workOf(todos: Todo[]): Work {
  const outstanding = todos.filter((t) => !t.done);
  if (!outstanding.length) return 'none';
  return outstanding.some((t) => t.who.kind !== 'owner') ? 'active' : 'owner';
}

function completed(change: Change) {
  if (change.kind !== 'todo' || (change.before as Todo | null)?.done) return null;
  return (change.after as Todo).done ? change.item : null;
}

function intervalFor(w: Watch, now: number) {
  if (w.work === 'owner') return;
  if (w.pendingId) return w.interval;
  const changed = w.changedAt !== null;
  if (!changed && (w.work === 'none' || (w.reminders >= 2 && !w.progress))) return;
  if (w.changedAt !== null && now - w.changedAt < 2 * minute) return;
  const initial = w.previous === null;
  const cap = (changed ? 60 : 240) * minute;
  const interval = initial || w.progress ? minimum : Math.min(w.interval * 2, cap);
  if ((!initial || !changed) && now - w.at < interval) return;
  return interval;
}

// goal_history is the audit log. Its three-column INSERT must keep working
// after rollback. The separate stream has one row per change, including
// changes made before the goal is merged into a watched goal.
export class WakeRecords {
  #db: DatabaseSync;
  #todos: (id: string) => Todo[];
  constructor(db: DatabaseSync, todos: (id: string) => Todo[]) {
    this.#db = db;
    this.#todos = todos;
    if (
      !db
        .prepare('pragma table_info(goals)')
        .all()
        .some((c) => c.name === 'leadTopicId')
    )
      db.exec('alter table goals add column leadTopicId text');
    db.exec(`
      create index if not exists goals_with_lead on goals(leadTopicId) where leadTopicId is not null;
      create table if not exists goal_changes(
        id integer primary key autoincrement, goalId text not null, topicId text,
        at integer not null, kind text not null, eventKey text, text text,
        historyId integer, actor text, completed text,
        unique(goalId,topicId,kind,eventKey));
      create index if not exists goal_changes_by_goal on goal_changes(goalId,id,topicId,kind,at);
      create index if not exists goal_changes_by_progress on goal_changes(goalId,id,completed)
        where ${progressCandidate};
      create index if not exists goal_changes_by_history on goal_changes(historyId);
      create table if not exists goal_watches(
        goalId text primary key, at integer not null, interval integer not null,
        cursor integer not null, checked integer not null, work text not null,
        changedAt integer, progress integer not null default 0, reminders integer not null default 0,
        previous text, pendingId text, pendingText text)`);
  }

  modified(historyId: number | bigint, at: number, actor: Actor, changes: Change[]) {
    const topic = 'session' in actor ? (actor.topicId ?? null) : null;
    let who = 'Bridge';
    if ('owner' in actor) who = '所有者';
    if ('session' in actor) who = '会话 ' + actor.session;
    const insert = this.#db.prepare(`insert into goal_changes(goalId,topicId,at,kind,text,historyId,actor,completed)
        values(?,?,?,?,?,?,?,?)`);
    // Restoring an assignment after rollback is audited, but the actual
    // merge or removal already sets the start of the quiet period.
    let kind = 'edit';
    if ('owner' in actor) kind = 'ownerEdit';
    if ('system' in actor) kind = 'repair';
    for (const change of changes) {
      insert.run(change.goalId, topic, at, kind, describe(change), historyId, who, completed(change));
    }
  }
  record(topicId: string, event: Activity) {
    this.#db
      .prepare(
        `insert or ignore into goal_changes(goalId,topicId,kind,eventKey,at,text)
      select goalId,topicId,?,?,?,? from goal_places join goals on goalId=id
      where topicId=? and membership!='owner_removed' and leadTopicId is not null and state='open'`,
      )
      .run(event.kind, event.key, event.at, event.text ?? null, topicId);
  }
  start(id: string, at: number) {
    const position = Number(this.#db.prepare('select max(id) as n from goal_changes').get()!.n);
    this.#db
      .prepare('insert or replace into goal_watches(goalId,at,interval,cursor,checked,work) values(?,?,?,?,?,?)')
      .run(id, at, minimum, position, position, workOf(this.#todos(id)));
  }
  stop(id: string) {
    this.#db.prepare('delete from goal_watches where goalId=?').run(id);
  }
  merge(source: string, target: string) {
    // Preserve event IDs and deduplicate deliveries already common to both
    // goals. The surviving lead reviews both streams since its last wake.
    this.#db.prepare('update or ignore goal_changes set goalId=? where goalId=?').run(target, source);
    this.#db.prepare('delete from goal_changes where goalId=?').run(source);
    this.#db.prepare('update or ignore goal_watches set goalId=? where goalId=?').run(target, source);
    this.stop(source);
    this.#db.prepare('update goal_watches set checked=cursor where goalId=?').run(target);
  }

  #progress(w: Watch, through: number) {
    // Most edits cannot shorten an interval. Only a completion needs
    // the snapshot of outstanding todo IDs from the previous wake.
    const events = this.#db.prepare(`select completed from goal_changes
        where goalId=? and id>? and id<=? and (${progressCandidate})`);
    let previous: Set<string> | undefined;
    for (const row of events.iterate(w.goalId, w.checked, through)) {
      if (row.completed === null) return true;
      if (!w.previous) continue;
      previous ??= new Set<string>(JSON.parse(w.previous));
      if (previous.has(String(row.completed))) return true;
    }
    return false;
  }

  #advance(w: Watch, now: number) {
    const latest = this.#db
      .prepare('select max(id) as n from goal_changes where goalId=? and id>?')
      .get(w.goalId, w.checked)!;
    if (latest.n === null) return;
    const through = Number(latest.n);
    const row = this.#db
      .prepare(
        `select max(at) as last from goal_changes
          where goalId=? and id>? and id<=? and ${visible}`,
      )
      .get(w.goalId, w.checked, through, w.leadTopicId)!;
    if (row.last !== null) {
      const time = Math.min(now, Number(row.last));
      w.changedAt = Math.max(w.changedAt ?? time, time);
    }
    if (!w.progress && this.#progress(w, through)) w.progress = 1;
    w.checked = through;
    w.work = workOf(this.#todos(w.goalId));
  }

  // An unchanged watch needs two indexed reads, no JSON and no write.
  // Keep all the reads outside the transaction used to publish checkpoints.
  #review(id: string, topic: string, now: number, updates: Array<() => void>) {
    const w = this.#db
      .prepare(
        `select goal_watches.*,name,leadTopicId from goal_watches join goals on goalId=id
      where goalId=? and leadTopicId=? and merged is null and state='open'`,
      )
      .get(id, topic) as Watch | undefined;
    if (!w) return;
    const checked = w.checked;
    const at = w.at,
      changedAt = w.changedAt;
    w.at = Math.min(w.at, now);
    if (w.changedAt !== null) w.changedAt = Math.min(w.changedAt, now);
    this.#advance(w, now);
    if (w.checked !== checked || w.at !== at || w.changedAt !== changedAt) {
      updates.push(() => {
        this.#db
          .prepare(
            `update goal_watches set checked=?,at=?,changedAt=?,progress=?,work=?
          where goalId=? and checked=? and cursor=? and at=?`,
          )
          .run(w.checked, w.at, w.changedAt, w.progress, w.work, id, checked, w.cursor, at);
      });
    }
    return w;
  }

  // A burst of changes to different goals needs just one commit. The
  // topic queue checks the decision again before accepting an input.
  due(leads: { id: string; topicId: string }[], now: number) {
    const updates: Array<() => void> = [];
    const due = new Set<string>();
    for (const { id, topicId } of leads) {
      const watch = this.#review(id, topicId, now, updates);
      if (watch && intervalFor(watch, now)) due.add(id);
    }
    if (!updates.length) return due;
    this.#db.exec('begin immediate');
    try {
      for (const update of updates) update();
      this.#db.exec('commit');
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
    return due;
  }
  #lines(w: Watch, title: Title) {
    const lines: string[] = [];
    const range = `from goal_changes where goalId=? and id>? and id<=? and ${visible}`;
    const args = [w.goalId, w.cursor, w.checked, w.leadTopicId];
    const events = this.#db.prepare(`select topicId,kind,text,actor ${range} order by id desc limit ?`);
    for (const row of events.iterate(...args, maxEntries)) {
      const who = row.topicId ? title(String(row.topicId)) : String(row.actor);
      if (row.kind === 'link') lines.push(who + ' 收到链接通知 ' + row.text);
      else if (row.kind === 'turn') lines.push(who + ' 的 Agent 结束了一轮 ' + (row.text ?? ''));
      else lines.push(who + ' ' + row.text);
    }
    let total = lines.length;
    if (total === maxEntries) total = Number(this.#db.prepare('select count(*) as n ' + range).get(...args)!.n);
    return { lines, total };
  }
  prepare(id: string, topic: string, now: number, title: Title) {
    const updates: Array<() => void> = [];
    const w = this.#review(id, topic, now, updates);
    for (const update of updates) update();
    if (!w) return;
    const interval = intervalFor(w, now);
    if (!interval) return;
    if (w.pendingId) return { id: w.pendingId, text: w.pendingText! };
    const todos = this.#todos(id).filter((t) => !t.done);
    const pending = { id: 'goal:' + uuid(), text: prompt(id, w.name, this.#lines(w, title), todos) };
    let reminders = 0;
    if (w.changedAt === null) reminders = w.progress ? 1 : w.reminders + 1;
    // A single conditional update checkpoints the digest and its stable
    // input ID. Retry the same input if relay failed or the process stopped.
    const saved = this.#db
      .prepare(
        `update goal_watches set cursor=checked,at=?,interval=?,reminders=?,
      previous=?,pendingId=?,pendingText=?,changedAt=null,progress=0
      where goalId=? and cursor=? and checked=? and pendingId is null`,
      )
      .run(
        now,
        interval,
        reminders,
        JSON.stringify(todos.map((t) => t.id)),
        pending.id,
        pending.text,
        id,
        w.cursor,
        w.checked,
      );
    if (saved.changes) return pending;
  }
  acknowledge(id: string, input: string) {
    this.#db
      .prepare('update goal_watches set pendingId=null,pendingText=null where goalId=? and pendingId=?')
      .run(id, input);
  }
}
