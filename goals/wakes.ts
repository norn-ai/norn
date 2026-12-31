import type { DatabaseSync } from 'node:sqlite';
import { uuid } from '../store/core.ts';
import type { Actor, Change, Todo } from './store.ts';
import { describe, leadPrompt, residentPrompt, type GoalNews } from './wake-text.ts';
import { firstInterval, leadWake, residentWake, type News, type Pace } from './wake-times.ts';

export type Activity = { kind: 'turn' | 'link' | 'owner'; at: number; key: string; text?: string };
export type AcceptedAt = (session: string, input: string) => number | null | undefined;
type Title = (topicId: string) => string;
type TodosOf = (goalId: string) => Todo[];

// Whoever is woken for goals: the lead of a goal for that goal, whose id is its id, or the resident of a direct chat for the open goals of the
// chat that no session leads, whose id is residentId. What happens in own, the topics of whoever is woken, is its own doing and wakes
// nobody. led are the open goals of the chat of a resident that a session leads, which only its daily overview names.
export type WakeTarget = {
  kind: 'lead' | 'resident';
  id: string;
  goals: string[];
  own: string[];
  led: string[];
};
const residentPrefix = 'chat:';
export const residentId = (bindingId: string) => residentPrefix + bindingId;

type Facts = { pace: Pace; news?: News; progress: boolean };
type Wake = { interval: number; reminders: number; overview: boolean };

// A change is either untold (toldIn is null), or told by the input toldIn, or left out ('') since it happened before whoever is woken now
// became responsible. The first wake after it tells it, and marks it when the session took the input; a wake whose turn fails marks its
// changes untold again. Nothing else decides what the next wake says, so no change gets lost or told twice when goals merge, a lead comes
// or goes, or the control plane restarts between any two of these steps.
const untold = 'toldIn is null and goalId in (select value from json_each(?))';
const foreign =
  "(kind='link' or (kind!='owner' and (topicId is null or topicId not in (select value from json_each(?)))))";
const maxChanges = 30;

const schema = `
create table if not exists goal_changes(
  id integer primary key autoincrement, goalId text not null, topicId text,
  at integer not null, kind text not null, eventKey text, text text,
  historyId integer, actor text, completed text,
  unique(goalId,topicId,kind,eventKey));
create index if not exists goal_changes_by_history on goal_changes(historyId);
-- When target was woken last and what it left open then: todos is null until its first wake. through is the last change that there was at that
-- wake, input the input of the wake until its turn fails, and overviewAt the time of its last daily overview.
create table if not exists goal_wake_targets(
  target text primary key, at integer not null, interval integer not null, through integer not null, todos text,
  reminders integer not null default 0, overviewAt integer not null default 0, input text,
  failed integer not null default 0);
-- The wake that is about to be given to a session, kept until the session took it.
create table if not exists goal_wake_drafts(
  target text primary key, input text unique not null, session text, goals text not null, through integer not null,
  todos text not null, interval integer not null, reminders integer not null, overview integer not null);
`;

function workOf(todos: Todo[]) {
  const open = todos.filter((t) => !t.done);
  if (!open.length) return 'none';
  return open.some((t) => t.who.kind !== 'owner') ? 'active' : 'owner';
}

function completed(change: Change) {
  if (change.kind !== 'todo' || (change.before as Todo | null)?.done) return null;
  return (change.after as Todo).done ? change.item : null;
}

const waitsOnOwner = (todo: Todo | null | undefined) => Boolean(todo && !todo.done && todo.who.kind === 'owner');
// The todo that change newly puts before the owner.
function asked(change: Change) {
  if (change.kind !== 'todo' || waitsOnOwner(change.before as Todo | null)) return null;
  return waitsOnOwner(change.after as Todo) ? change.item : null;
}

// goal_history is the audit log, whose three-column INSERT must keep working after a rollback. goal_changes is a separate stream with one row
// per change, from which the wakes are made.
export class WakeRecords {
  #db: DatabaseSync;
  #todos: TodosOf;
  #acceptedAt?: AcceptedAt;
  constructor(db: DatabaseSync, todos: TodosOf, acceptedAt?: AcceptedAt) {
    this.#acceptedAt = acceptedAt;
    this.#db = db;
    this.#todos = todos;
    this.#addColumn('goals', 'leadTopicId');
    db.exec('create index if not exists goals_with_lead on goals(leadTopicId) where leadTopicId is not null');
    db.exec(schema);
    this.#addColumn('goal_changes', 'asked');
    this.#addColumn('goal_changes', 'toldIn');
    db.exec('create index if not exists goal_changes_by_wake on goal_changes(toldIn,goalId,id)');
    this.#dropCursors();
  }
  #addColumn(table: string, column: string) {
    const columns = this.#db.prepare(`pragma table_info(${table})`).all();
    if (!columns.some((c) => c.name === column)) this.#db.exec(`alter table ${table} add column ${column} text`);
  }
  // Releases before the residents kept a cursor into the stream for each lead, in tables that they make again after a rollback. A lead that
  // was assigned under them starts anew (see begin).
  #dropCursors() {
    for (const table of ['goal_watches', 'goal_wake_attempts', 'goal_wake_turns', 'goal_wake_receipts'])
      this.#db.exec('drop table if exists ' + table);
    for (const index of ['goal_changes_by_goal', 'goal_changes_by_progress'])
      this.#db.exec('drop index if exists ' + index);
  }

  modified(historyId: number | bigint, at: number, actor: Actor, changes: Change[]) {
    const topic = 'session' in actor ? (actor.topicId ?? null) : null;
    let who = 'Bridge';
    if ('owner' in actor) who = '所有者';
    if ('session' in actor) who = '会话 ' + actor.session;
    const insert = this.#db
      .prepare(`insert into goal_changes(goalId,topicId,at,kind,text,historyId,actor,completed,asked)
        values(?,?,?,?,?,?,?,?,?)`);
    const kind = 'owner' in actor ? 'ownerEdit' : 'edit';
    for (const change of changes) {
      const text = describe(change);
      insert.run(change.goalId, topic, at, kind, text, historyId, who, completed(change), asked(change));
    }
  }
  // What happens in a topic is recorded for its goals that somebody is woken for.
  record(topicId: string, event: Activity) {
    this.#db
      .prepare(
        `insert or ignore into goal_changes(goalId,topicId,kind,eventKey,at,text)
      select goalId,topicId,?,?,?,? from goal_places join goals on goalId=id
      where topicId=? and membership!='owner_removed' and state='open'
        and (leadTopicId is not null or exists(${this.#residents}))`,
      )
      .run(event.kind, event.key, event.at, event.text ?? null, topicId);
  }
  // Whether the end of a turn in topic is a change for somebody else.
  watched(topicId: string) {
    return Boolean(
      this.#db
        .prepare(
          `select 1 from goal_places join goals on goalId=id
          where topicId=? and membership!='owner_removed' and state='open'
            and (leadTopicId!=topicId or (leadTopicId is null and exists(${this.#residents}))) limit 1`,
        )
        .get(topicId),
    );
  }
  #residents = `select 1 from goal_wake_targets where target like '${residentPrefix}%'`;

  #last() {
    return Number(this.#db.prepare('select max(id) as n from goal_changes').get()!.n);
  }
  // Session topic starts to lead goal id: it reads the goal itself, so what happened before is left out. When it was woken last still counts,
  // so that changing the lead does not bypass the interval.
  start(id: string, at: number) {
    const before = this.#db.prepare('select input from goal_wake_targets where target=?').get(id);
    this.stop(id);
    this.#db
      .prepare("update goal_changes set toldIn='' where goalId=? and (toldIn is null or toldIn=?)")
      .run(id, before?.input ?? null);
    this.#db
      .prepare(
        `insert into goal_wake_targets(target,at,interval,through) values(?,?,?,?)
        on conflict(target) do update set reminders=0, at=case when todos is null then excluded.at else at end`,
      )
      .run(id, at, firstInterval.lead, this.#last());
  }
  // What nobody was told of when a goal loses its lead stays untold, for the resident or for nobody.
  stop(id: string) {
    this.#db.prepare('delete from goal_wake_drafts where target=?').run(id);
    this.#db.prepare('update goal_wake_targets set input=null where target=?').run(id);
  }
  // A target that is seen for the first time starts now, like a lead that is assigned: a resident when the owner turns its setting on or
  // gives the chat one, and a lead of an earlier release.
  begin(targets: WakeTarget[], now: number) {
    const known = this.#db.prepare('select 1 from goal_wake_targets where target=?');
    const added = targets.filter(({ id }) => !known.get(id));
    if (!added.length) return;
    this.#commit(() => {
      const leaveOut = this.#db.prepare(`update goal_changes set toldIn='' where ${untold}`);
      // Leave overviewAt unset so a new resident can read today's overview even if it is already past ten.
      const add = this.#db.prepare('insert into goal_wake_targets(target,at,interval,through) values(?,?,?,?)');
      for (const { kind, id, goals } of added) {
        leaveOut.run(JSON.stringify(goals));
        add.run(id, now, firstInterval[kind], this.#last());
      }
    });
  }
  // Nobody is woken for goals without a lead any more: what was recorded for it goes. Returns the last wake of each resident, as its target
  // and input, which its agent may not have yet.
  endResidents() {
    if (!this.#db.prepare(this.#residents).get()) return [];
    return this.#commit(() => {
      const ended = this.#db
        .prepare(`delete from goal_wake_targets where target like '${residentPrefix}%' returning target,input`)
        .all();
      this.#db.exec(`delete from goal_wake_drafts where target like '${residentPrefix}%';
        delete from goal_changes where historyId is null
          and goalId in (select id from goals where leadTopicId is null)`);
      return ended.flatMap(({ target, input }) =>
        input === null ? [] : [{ target: String(target), input: String(input) }],
      );
    });
  }
  // The changes of both goals are those of target from now on, with the event that both had once, and so is the later wake of their leads.
  merge(source: string, target: string) {
    this.#db.prepare('update or ignore goal_changes set goalId=? where goalId=?').run(target, source);
    this.#db.prepare('delete from goal_changes where goalId=?').run(source);
    this.#db.prepare('delete from goal_wake_drafts where target in (?,?)').run(source, target);
    this.#db
      .prepare(
        `insert into goal_wake_targets(target,at,interval,through,todos,reminders,input)
        select ?,at,interval,through,todos,reminders,input from goal_wake_targets where target=?
        on conflict(target) do update set at=excluded.at, interval=excluded.interval, through=excluded.through,
          todos=excluded.todos, reminders=excluded.reminders, input=excluded.input
          where excluded.todos is not null
            and (goal_wake_targets.todos is null or excluded.at>goal_wake_targets.at)`,
      )
      .run(target, source);
    this.#db.prepare('delete from goal_wake_targets where target=?').run(source);
  }

  // The todos for one check or one wake, which reads those of a goal once however often it asks for them.
  #todosOnce(): TodosOf {
    const read = new Map<string, Todo[]>();
    return (id) => {
      const todos = read.get(id) ?? this.#todos(id);
      read.set(id, todos);
      return todos;
    };
  }

  // Nothing here writes unless the clock was set back: a time that lies ahead counts as now, since it would hold the wakes back until the
  // clock caught up with it. Keep the date of the overview even across ten, or the resident would get the same day twice.
  #facts(target: WakeTarget, now: number, todosOf: TodosOf): Facts | undefined {
    const row = this.#db.prepare('select * from goal_wake_targets where target=?').get(target.id);
    if (!row) return;
    const goals = JSON.stringify(target.goals);
    const own = JSON.stringify(target.own);
    const news = this.#db
      .prepare(`select min(at) as first, max(at) as last from goal_changes where ${untold} and ${foreign}`)
      .get(goals, own)!;
    if (Math.max(Number(row.at), Number(news.last)) > now) {
      this.#turnBack(target.id, goals, now);
      return this.#facts(target, now, todosOf);
    }
    const progress = this.#db
      .prepare(
        `select 1 from goal_changes where ${untold} and id>? and (kind in ('owner','ownerEdit','link')
          or completed in (select value from json_each(?))) limit 1`,
      )
      .get(goals, row.through, row.todos ?? '[]');
    return {
      pace: {
        at: Number(row.at),
        interval: Number(row.interval),
        woken: row.todos !== null,
        failed: Boolean(row.failed),
        reminders: Number(row.reminders),
        overviewAt: Number(row.overviewAt),
      },
      ...(news.last !== null && {
        news: {
          first: Number(news.first),
          last: Number(news.last),
          asked: target.kind === 'resident' ? this.#questions(goals, own, todosOf)[0]?.at : undefined,
        },
      }),
      progress: Boolean(progress),
    };
  }
  #turnBack(target: string, goals: string, now: number) {
    this.#commit(() => {
      this.#db.prepare(`update goal_changes set at=? where ${untold} and at>?`).run(now, goals, now);
      this.#db.prepare('update goal_wake_targets set at=min(at,?) where target=?').run(now, target);
    });
  }
  // The questions to the owner among what nobody was told of, the oldest first, without those that are answered by now.
  #questions(goals: string, own: string, todosOf: TodosOf) {
    return this.#db
      .prepare(
        `select goalId,asked,at from goal_changes where ${untold} and ${foreign} and asked is not null order by id`,
      )
      .all(goals, own)
      .map((row) => ({ goal: String(row.goalId), todo: String(row.asked), at: Number(row.at) }))
      .filter(({ goal, todo }) => todosOf(goal).some((t) => t.id === todo && waitsOnOwner(t)));
  }

  #wake(target: WakeTarget, now: number, todosOf: TodosOf): Wake | undefined {
    const facts = this.#facts(target, now, todosOf);
    if (!facts) return;
    const { pace, news, progress } = facts;
    if (target.kind === 'lead') {
      const work = () => workOf(todosOf(target.id));
      const interval = leadWake(pace, { news, progress, work }, now);
      let reminders = 0;
      if (!news) reminders = progress ? 1 : pace.reminders + 1;
      return interval === undefined ? undefined : { interval, reminders, overview: false };
    }
    const wake = residentWake(pace, { news, progress }, now);
    if (!wake) return;
    // A resident's only reminder is its daily overview. Remember it even if a clock rollback later changes at.
    if (target.goals.length || target.led.length) return { ...wake, reminders: Number(wake.overview) };
    // A day without an open goal has its overview, which nobody has to read.
    this.#db.prepare('update goal_wake_targets set overviewAt=? where target=?').run(now, target.id);
  }
  due(targets: WakeTarget[], now: number) {
    const todosOf = this.#todosOnce();
    return targets.filter((target) => this.#wake(target, now, todosOf));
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

  // The goals of the wake of target, with the latest of their changes that nobody was told of.
  #news({ goals, own, led }: WakeTarget, title: Title, todosOf: TodosOf, all: boolean): GoalNews[] {
    const args = [JSON.stringify(goals), JSON.stringify(own)] as const;
    const changes = Map.groupBy(
      this.#db
        .prepare(
          `select goalId,topicId,kind,text,actor from goal_changes where ${untold} and ${foreign}
          order by id desc limit ${maxChanges}`,
        )
        .all(...args),
      (row) => String(row.goalId),
    );
    const totals = new Map(
      this.#db
        .prepare(`select goalId,count(*) as n from goal_changes where ${untold} and ${foreign} group by goalId`)
        .all(...args)
        .map((row) => [String(row.goalId), Number(row.n)]),
    );
    const named = this.#db.prepare('select name from goals where id=?');
    const lead = this.#db.prepare('select leadTopicId from goals where id=?');
    return [...goals.filter((id) => all || totals.has(id)), ...(all ? led : [])].map((id) => ({
      id,
      name: String(named.get(id)!.name),
      ...(led.includes(id) && { lead: String(lead.get(id)!.leadTopicId) }),
      changes: (changes.get(id) ?? []).map((row) => {
        const who = row.topicId ? title(String(row.topicId)) : String(row.actor);
        if (row.kind === 'link') return who + ' 收到链接通知 ' + row.text;
        if (row.kind === 'turn') return who + ' 的 Agent 结束了一轮 ' + (row.text ?? '');
        return who + ' ' + row.text;
      }),
      total: totals.get(id) ?? 0,
      todos: todosOf(id).filter((todo) => !todo.done),
    }));
  }

  // The input of the wake of target that is due now, for session. Until the session took it, it keeps its ID, never its text: each attempt says
  // what is so then.
  prepare(target: WakeTarget, now: number, title: Title, session?: string) {
    const todosOf = this.#todosOnce();
    const wake = this.#wake(target, now, todosOf);
    if (!wake) return;
    const resident = target.kind === 'resident';
    const goals = this.#news(target, title, todosOf, !resident || wake.overview);
    let text: string;
    if (resident) {
      const questions = this.#questions(JSON.stringify(target.goals), JSON.stringify(target.own), todosOf);
      const fresh = new Set(questions.map((question) => question.todo));
      text = residentPrompt(goals, { overview: wake.overview, fresh, now });
    } else text = leadPrompt(goals[0], now);
    const open = target.goals.flatMap(todosOf).filter((todo) => !todo.done);
    const draft = this.#db
      .prepare(
        `insert into goal_wake_drafts(target,input,session,goals,through,todos,interval,reminders,overview)
        values(?,?,?,?,?,?,?,?,?)
        on conflict(target) do update set session=excluded.session, goals=excluded.goals, through=excluded.through,
          todos=excluded.todos, interval=excluded.interval, reminders=excluded.reminders, overview=excluded.overview
        returning input`,
      )
      .get(
        target.id,
        'goal:' + uuid(),
        session ?? null,
        JSON.stringify(target.goals),
        this.#last(),
        JSON.stringify(open.map((todo) => todo.id)),
        wake.interval,
        wake.reminders,
        Number(wake.overview),
      )!;
    return { id: String(draft.input), text };
  }

  // A crash can leave an input that its session took without the record of it here. A session that is gone took its inbox with it: the wake
  // counts as given now, since giving it to another session could tell it twice.
  recover(now: number) {
    if (!this.#acceptedAt) return;
    for (const { input, session } of this.#db
      .prepare('select input,session from goal_wake_drafts where session is not null')
      .all()) {
      const at = this.#acceptedAt(String(session), String(input));
      if (at !== null) this.#given(String(input), at ?? now);
    }
  }
  acknowledge(input: string, now: number) {
    const draft = this.#db.prepare('select session from goal_wake_drafts where input=?').get(input);
    if (!draft) return;
    const at = draft.session && this.#acceptedAt ? this.#acceptedAt(String(draft.session), input) : now;
    this.#given(input, at ?? now);
  }
  #given(input: string, at: number) {
    this.#commit(() => {
      const draft = this.#db.prepare('delete from goal_wake_drafts where input=? returning *').get(input);
      if (!draft) return;
      // A change after the input was put together belongs to the next one.
      this.#db
        .prepare(`update goal_changes set toldIn=? where ${untold} and id<=?`)
        .run(input, draft.goals, draft.through);
      this.#db
        .prepare(
          `update goal_wake_targets set at=?, interval=?, through=?, todos=?, reminders=?, input=?, failed=0,
            overviewAt=case when ? then ? else overviewAt end where target=?`,
        )
        .run(at, draft.interval, draft.through, draft.todos, draft.reminders, input, draft.overview, at, draft.target);
    });
  }

  // The agent did not get through the turn of input: its changes, its reminder and its overview are to be told again. Its interval stays, and
  // the changes that were progress at that wake are none at the next (see through), so that a turn that keeps failing is tried ever more
  // rarely. The input of a goal that got another lead since tells nobody anything.
  fail(input: string) {
    return this.#commit(() => {
      const restored = this.#db.prepare('update goal_changes set toldIn=null where toldIn=?').run(input).changes;
      const again = this.#db
        .prepare(
          `update goal_wake_targets set failed=1, input=null, reminders=max(0,reminders-1),
            overviewAt=case when target like '${residentPrefix}%' and reminders>0 then 0 else overviewAt end where input=?`,
        )
        .run(input).changes;
      return Boolean(restored || again);
    });
  }
}
