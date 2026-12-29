import type { DatabaseSync } from 'node:sqlite';
import { uuid } from '../store/core.ts';
import type { Actor, Change, Todo } from './store.ts';
import { describe, prompt } from './wake-text.ts';

const minute = 60000;
const minimum = 10 * minute;
const maxEntries = 30;
// The same filter controls both the quiet period and the quoted changes.
const visible = "kind!='owner' and (topicId is not ? or kind='link')";
const progressCandidate = "kind in ('owner','ownerEdit','link') or completed is not null";
export type Activity = { kind: 'turn' | 'link' | 'owner'; at: number; key: string; text?: string };
export type AcceptedAt = (session: string, input: string) => number | null | undefined;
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
  const changed = w.changedAt !== null;
  if (!changed && (w.work === 'none' || (w.reminders >= 2 && !w.progress))) return;
  if (w.changedAt !== null && now - w.changedAt < 2 * minute) return;
  const initial = w.previous === null;
  const cap = (changed ? 60 : 240) * minute;
  let interval = w.interval;
  if (w.progress) interval = minimum;
  else if (!initial) interval = Math.min(w.interval * 2, cap);
  if ((!initial || !changed) && now - w.at < interval) return;
  return interval;
}

// goal_history is the audit log. Its three-column INSERT must keep working
// after rollback. The separate stream has one row per change, including
// changes made before the goal is merged into a watched goal.
export class WakeRecords {
  #db: DatabaseSync;
  #todos: (id: string) => Todo[];
  #acceptedAt?: AcceptedAt;
  constructor(db: DatabaseSync, todos: (id: string) => Todo[], acceptedAt?: AcceptedAt) {
    this.#acceptedAt = acceptedAt;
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
        changedAt integer, progress integer not null default 0, reminders integer not null default 0);
      create table if not exists goal_wake_attempts(
        goalId text primary key, input text not null, session text, position integer not null,
        interval integer not null, reminders integer not null, todos text not null);
      create table if not exists goal_wake_turns(
        goalId text primary key, input text unique not null, cursor integer not null, changedAt integer);
      create table if not exists goal_wake_receipts(
        goalId text primary key, at integer not null, interval integer not null, previous text not null)`);
  }

  modified(historyId: number | bigint, at: number, actor: Actor, changes: Change[]) {
    const topic = 'session' in actor ? (actor.topicId ?? null) : null;
    let who = 'Bridge';
    if ('owner' in actor) who = '所有者';
    if ('session' in actor) who = '会话 ' + actor.session;
    const insert = this.#db.prepare(`insert into goal_changes(goalId,topicId,at,kind,text,historyId,actor,completed)
        values(?,?,?,?,?,?,?,?)`);
    const kind = 'owner' in actor ? 'ownerEdit' : 'edit';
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
    this.stop(id);
    const position = Number(this.#db.prepare('select max(id) as n from goal_changes').get()!.n);
    this.#db
      .prepare('insert into goal_watches(goalId,at,interval,cursor,checked,work) values(?,?,?,?,?,?)')
      .run(id, at, minimum, position, position, workOf(this.#todos(id)));
  }
  // Stopping or replacing the lead invalidates a draft, but does not
  // let the new lead bypass the interval of a delivered wake.
  stop(id: string) {
    this.#db.prepare('delete from goal_wake_attempts where goalId=?').run(id);
    this.#db.prepare('delete from goal_wake_turns where goalId=?').run(id);
    this.#db.prepare('delete from goal_watches where goalId=?').run(id);
  }
  merge(source: string, target: string) {
    // Preserve event IDs and deduplicate deliveries already common to both
    // goals. The surviving lead reviews both streams since its last wake.
    this.#db.prepare('update or ignore goal_changes set goalId=? where goalId=?').run(target, source);
    this.#db.prepare('delete from goal_changes where goalId=?').run(source);
    if (!this.#db.prepare('select 1 from goal_watches where goalId=?').get(target))
      this.#db.prepare('update goal_wake_turns set goalId=? where goalId=?').run(target, source);
    this.#db.prepare('update or ignore goal_watches set goalId=? where goalId=?').run(target, source);
    this.stop(source);
    this.#db.prepare('delete from goal_wake_attempts where goalId=?').run(target);
    // The kept lead may not have been the one most recently notified.
    this.#db
      .prepare(
        `insert into goal_wake_receipts
      select ?,at,interval,previous from goal_wake_receipts where goalId=?
      on conflict(goalId) do update set at=excluded.at, interval=excluded.interval, previous=excluded.previous
        where excluded.at>goal_wake_receipts.at`,
      )
      .run(target, source);
    this.#db.prepare('delete from goal_wake_receipts where goalId=?').run(source);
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
        `select w.goalId,w.cursor,w.checked,w.work,w.changedAt,w.progress,w.reminders,
            name,leadTopicId,coalesce(r.at,w.at) as at,coalesce(r.interval,w.interval) as interval,r.previous
          from goal_watches w join goals on w.goalId=id left join goal_wake_receipts r on w.goalId=r.goalId
          where w.goalId=? and leadTopicId=? and merged is null and state='open'`,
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
        if (w.at !== at) {
          const clamp =
            w.previous === null
              ? 'update goal_watches set at=? where goalId=? and at=?'
              : 'update goal_wake_receipts set at=? where goalId=? and at=?';
          this.#db.prepare(clamp).run(now, id, at);
        }
        this.#db
          .prepare(
            `update goal_watches set checked=?,changedAt=?,progress=?,work=?
          where goalId=? and checked=? and cursor=?`,
          )
          .run(w.checked, w.changedAt, w.progress, w.work, id, checked, w.cursor);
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
    if (updates.length)
      this.#commit(() => {
        for (const update of updates) update();
      });
    return due;
  }

  #commit<T>(write: () => T) {
    if (this.#db.isTransaction) return write();
    this.#db.exec('begin immediate');
    try {
      const result = write();
      this.#db.exec('commit');
      return result;
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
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
  prepare(id: string, topic: string, now: number, title: Title, session?: string) {
    const updates: Array<() => void> = [];
    const w = this.#review(id, topic, now, updates);
    for (const update of updates) update();
    if (!w) return;
    const interval = intervalFor(w, now);
    if (!interval) return;
    const todos = this.#todos(id).filter((t) => !t.done);
    const text = prompt(id, w.name, this.#lines(w, title), todos);
    let reminders = 0;
    if (w.changedAt === null) reminders = w.progress ? 1 : w.reminders + 1;

    // Keep the idempotency key, never the text. Until the inbox accepts
    // this attempt, every check uses today's facts and the old cursor.
    const draft = this.#db
      .prepare(
        `insert into goal_wake_attempts(goalId,input,session,position,interval,reminders,todos)
        select goalId,?,?,checked,?,?,? from goal_watches where goalId=? and cursor=? and checked=?
        on conflict(goalId) do update set session=excluded.session,position=excluded.position,
          interval=excluded.interval,reminders=excluded.reminders,todos=excluded.todos
        returning input`,
      )
      .get(
        'goal:' + uuid(),
        session ?? null,
        interval,
        reminders,
        JSON.stringify(todos.map((t) => t.id)),
        id,
        w.cursor,
        w.checked,
      );
    if (draft) return { id: String(draft.input), text };
  }

  // A crash can leave a committed session input without a receipt. A
  // missing session has lost its deduplication record: skip this attempt
  // and start the interval now instead of replaying it to a new session.
  recover(now: number, goal?: string) {
    if (!this.#acceptedAt) return;
    const sql = 'select goalId,input,session from goal_wake_attempts where session is not null';
    const attempts =
      goal === undefined ? this.#db.prepare(sql).all() : this.#db.prepare(sql + ' and goalId=?').all(goal);
    for (const { goalId, input, session } of attempts) {
      const at = this.#acceptedAt(String(session), String(input));
      if (at !== null) this.#receipt(String(goalId), String(input), at ?? now);
    }
  }

  acknowledge(id: string, input: string, now: number) {
    const attempt = this.#db
      .prepare('select session from goal_wake_attempts where goalId=? and input=?')
      .get(id, input);
    if (!attempt) return;
    const at = attempt.session && this.#acceptedAt ? this.#acceptedAt(String(attempt.session), input) : now;
    this.#receipt(id, input, at ?? now);
  }

  // Retry the digest, not its progress. Keeping checked and the delivery
  // receipt prevents an old owner edit or link from resetting the backoff.
  // Changes checked while the lead was busy still belong to the next digest.
  fail(input: string) {
    return this.#commit(() => {
      const turn = this.#db.prepare('delete from goal_wake_turns where input=? returning *').get(input);
      if (!turn) return false;
      this.#db
        .prepare(
          `update goal_watches set cursor=?, changedAt=coalesce(changedAt,?), reminders=max(0,reminders-1)
          where goalId=?`,
        )
        .run(turn.cursor, turn.changedAt, turn.goalId);
      return true;
    });
  }

  #receipt(id: string, input: string, at: number) {
    this.#commit(() => {
      const draft = this.#db
        .prepare('delete from goal_wake_attempts where goalId=? and input=? returning *')
        .get(id, input);
      if (!draft) return;
      this.#db
        .prepare('insert or replace into goal_wake_receipts(goalId,at,interval,previous) values(?,?,?,?)')
        .run(id, at, draft.interval, draft.todos);
      // Keep one checkpoint per watch. A late outcome for an older input
      // cannot affect a newer delivery or a different lead.
      this.#db
        .prepare(
          `insert or replace into goal_wake_turns(goalId,input,cursor,changedAt)
          select goalId,?,cursor,changedAt from goal_watches where goalId=?`,
        )
        .run(input, id);
      // Updates between preparation and delivery belong to the next digest.
      this.#db
        .prepare(
          `update goal_watches set cursor=?,checked=?,reminders=?,changedAt=null,progress=0
          where goalId=?`,
        )
        .run(draft.position, draft.position, draft.reminders, id);
    });
  }
}
