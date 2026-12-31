import { WakeRecords, type Activity, type AcceptedAt, type WakeTarget } from './wakes.ts';
import { isDeepStrictEqual } from 'node:util';
import { openDatabase } from '../store/sqlite.ts';
import { retryOwner } from '../topics/owner-turn.ts';
import { isRecord, oneOf, uuid } from '../store/core.ts';
import type { DatabaseSync } from 'node:sqlite';

export type Actor = { owner: true } | { session: string; topicId?: string } | { system: true };
export type Who = { kind: 'agent' | 'owner' } | { kind: 'person'; name: string };
export type NewTodo = { who: Who; text: string; options?: string[]; url?: string; topicId?: string };
export type Todo = NewTodo & {
  id: string;
  askedAt: number;
  pendingId?: string;
  done?: { at: number; answer?: string; decided?: Decided };
};
// An agent answered a question to the owner itself, since a convention that the owner agreed to allows it. A done without this is as the
// owner said, or no question to the owner.
export type Decided = { by: 'resident' | 'agent'; convention: string };
type TodoAccess = { member: boolean; pendingOwner?: boolean };
export class TodoChanged extends Error {}
export type SavedTodo = NewTodo & { id?: string; askedAt?: number };
type Save = ({ key: string; fields: Fields } | { goalId: string; fields: Partial<Fields> }) & {
  topicIds: string[];
  links: Link[];
  todos: SavedTodo[];
};
export type Link = { title: string; url: string };
export type State = 'open' | 'done' | 'dropped';
export type Fields = { name: string; goal: string; head?: string };
export type Goal = Required<Fields> & {
  id: string;
  state: State;
  updatedAt: number;
  group: 'waiting_other' | 'waiting_owner' | 'in_progress' | 'done';
  since: number;
  todos: Todo[];
  links: Link[];
  topicIds: string[];
  // Short names of what each session does in this goal, keyed by topic ID.
  labels: Record<string, string>;
  leadTopicId?: string;
};
export type Change = { goalId: string; kind: string; item: string; before: unknown; after: unknown };
type Write = { at: number; actor: Actor; changes: Change[]; startWatching?: string };
type Row = Record<string, any>;
const week = 7 * 86400000;

function rank(todo: Todo) {
  if (todo.done) return 2;
  return todo.who.kind === 'owner' ? 0 : 1;
}
function groupOf(state: State, todos: Todo[]): Goal['group'] {
  if (state !== 'open') return 'done';
  const waiting = todos.filter((t) => !t.done);
  if (waiting.some((t) => t.who.kind === 'owner')) return 'waiting_owner';
  if (waiting.some((t) => t.who.kind === 'person')) return 'waiting_other';
  return 'in_progress';
}

// No row means the agent is free to join or leave. An owner addition pins a topic,
// an owner removal blocks agents from joining it again. A move records both decisions.
type Membership = 'owner_added' | 'owner_removed' | 'agent_added';
function addition(actor: Actor): Membership {
  return 'owner' in actor ? 'owner_added' : 'agent_added';
}
function mergedMembership(a: Membership, b: Membership | null): Membership {
  if (a === 'owner_added' || b === 'owner_added') return 'owner_added';
  if (a === 'owner_removed' || b === 'owner_removed') return 'owner_removed';
  return 'agent_added';
}

function validTodo(value: unknown, id: string): value is Todo {
  if (!isRecord(value) || value.id !== id || !Number.isSafeInteger(value.askedAt)) return false;
  const { who, text, options, url, topicId, done } = value;
  if (!isRecord(who) || !oneOf(['agent', 'owner', 'person'], who.kind)) return false;
  if (who.kind === 'person' && typeof who.name !== 'string') return false;
  if (typeof text !== 'string' || !text.trim()) return false;
  if (options !== undefined && (!Array.isArray(options) || options.some((x) => typeof x !== 'string'))) return false;
  if (url !== undefined && typeof url !== 'string') return false;
  if (topicId !== undefined && typeof topicId !== 'string') return false;
  if (done === undefined) return true;
  if (!isRecord(done) || !Number.isSafeInteger(done.at)) return false;
  const { answer, decided } = done;
  if (decided !== undefined && (!isRecord(decided) || typeof decided.convention !== 'string')) return false;
  return answer === undefined || typeof answer === 'string';
}

const schema = `
create table if not exists goals(
 id text primary key,name text not null,goal text not null,head text not null,state text not null,
 updatedAt integer not null, endedAt integer, endedByOwner integer not null default 0, merged text, creationKey text unique);
create table if not exists goal_todos(id text primary key,goalId text not null,data text not null,session text);
create index if not exists goal_todos_by_goal on goal_todos(goalId);
create table if not exists goal_links(goalId text,url text,title text not null,primary key(goalId,url));
create table if not exists goal_places(goalId text,topicId text,membership text not null,primary key(goalId,topicId));
create index if not exists goal_places_by_topic on goal_places(topicId);
-- Names are not a column of goal_places: earlier releases insert into that table without naming columns,
-- so a fourth column would make every membership write fail after a rollback.
create table if not exists goal_place_labels(goalId text,topicId text,label text not null,primary key(goalId,topicId));
create table if not exists goal_removed_leads(goalId text primary key, topicId text not null);
create table if not exists goal_history_cursor(id integer primary key, through integer not null);
create table if not exists goal_history(at integer not null,actor text not null,changes text not null);
`;

// One transaction per command. Take the write lock before reading an item, even when another
// connection is writing to tasks.db. No request writes a snapshot of the whole goal back.
export class GoalStore {
  #db: DatabaseSync;
  #wakes: WakeRecords;
  #now: () => number;
  #log: (message: string) => void;
  #reportedDamage = new Set<string>();
  constructor(path: string, now = Date.now, log: (message: string) => void = console.error, acceptedAt?: AcceptedAt) {
    this.#log = log;
    this.#db = openDatabase(path);
    this.#db.exec(schema);
    this.#wakes = new WakeRecords(this.#db, (id) => this.#todos(id), acceptedAt);
    this.#now = now;
    this.#recover();
  }

  #recover() {
    // Include merged sources here. Old versions leave their assignments intact.
    const db = this.#db;
    this.#wakes.recover(this.#now());
    const assigned = db.prepare('select id from goals where leadTopicId is not null').all();
    if (!assigned.length) return;
    this.#wakes.begin(this.#leadTargets(), this.#now());
    const last = Number(db.prepare('select max(rowid) as n from goal_history').get()!.n);
    const seen = Math.max(
      Number(db.prepare('select max(historyId) as n from goal_changes').get()!.n),
      Number(db.prepare('select through from goal_history_cursor').get()?.through ?? 0),
    );
    if (last === seen) return this.#checkLeads();
    const leads = new Set(assigned.map((r) => r.id));
    this.#write({ system: true }, (w) => {
      const history = db.prepare('select rowid,at,actor,changes from goal_history where rowid>? order by rowid');
      for (const row of history.iterate(seen)) {
        if (!leads.size) break;
        const changes: Change[] = JSON.parse(String(row.changes));
        for (const c of changes) {
          if (c.kind === 'merge' && leads.delete(c.item)) this.#endLead(w, c.item);
          if (!leads.has(c.goalId)) continue;
          if (['merge', 'place', 'state'].includes(c.kind)) {
            leads.delete(c.goalId);
            this.#endLead(w, c.goalId);
          } else this.#wakes.modified(Number(row.rowid), Number(row.at), JSON.parse(String(row.actor)), [c]);
        }
      }
      // Even a tail consisting entirely of unrelated changes has been checked.
      db.prepare('insert or replace into goal_history_cursor values(1,?)').run(last);
      this.#clearInvalid(w);
    });
  }

  #invalidLeads(id?: string) {
    const sql = `select id from goals where leadTopicId is not null
      ${id === undefined ? '' : 'and id=?'}
      and (state!='open' or merged is not null or not exists (
        select 1 from goal_places where goalId=goals.id and topicId=goals.leadTopicId and membership!='owner_removed'))`;
    return this.#db.prepare(sql).all(...(id === undefined ? [] : [id]));
  }
  #clearInvalid(w: Write, id?: string) {
    for (const row of this.#invalidLeads(id)) this.#setLead(w, String(row.id), null);
  }
  #checkLeads(id?: string) {
    if (this.#invalidLeads(id).length) this.#write({ system: true }, (w) => this.#clearInvalid(w, id));
  }

  #write<T>(actor: Actor, fn: (w: Write) => T) {
    const db = this.#db;
    db.exec('begin immediate');
    try {
      const w: Write = { actor, at: this.#now(), changes: [] };
      const result = fn(w);
      if (w.changes.length) {
        // Naming a session is bookkeeping. It is audited, but it neither reorders goals nor wakes a lead.
        const changed = w.changes.filter((c) => c.kind !== 'label');
        for (const id of new Set(changed.map((c) => c.goalId)))
          db.prepare('update goals set updatedAt=? where id=?').run(w.at, id);
        const history = db
          .prepare('insert into goal_history values(?,?,?)')
          .run(
            w.at,
            JSON.stringify('session' in actor ? { session: actor.session } : actor),
            JSON.stringify(w.changes),
          );
        if (changed.length) this.#wakes.modified(history.lastInsertRowid, w.at, actor, changed);
        // Recovery replays history rows past this cursor as modifications, also in earlier releases.
        else db.prepare('insert or replace into goal_history_cursor values(1,?)').run(history.lastInsertRowid);
        // Baseline the new lead after recording its assignment, in this transaction.
        if (w.startWatching) this.#wakes.start(w.startWatching, w.at);
      }
      db.exec('commit');
      return result;
    } catch (e) {
      db.exec('rollback');
      throw e;
    }
  }

  history() {
    return this.#db
      .prepare(
        `select h.*, (select topicId from goal_changes where historyId=h.rowid limit 1) as topicId
        from goal_history h order by h.rowid`,
      )
      .all()
      .map((r) => ({
        at: r.at,
        topicId: r.topicId,
        actor: JSON.parse(String(r.actor)),
        changes: JSON.parse(String(r.changes)),
      }));
  }

  resolve(id: string): string {
    const row = this.#db.prepare('select merged from goals where id=?').get(id);
    if (!row) throw Error('找不到任务');
    return row.merged ? String(row.merged) : id;
  }

  list(all: boolean) {
    return this.#db
      .prepare('select id from goals where merged is null and (state=? or endedAt>=?) order by updatedAt desc')
      .all('open', all ? this.#now() - week : Number.MAX_SAFE_INTEGER)
      .map((r) => String(r.id));
  }
  ids(topicId: string) {
    return this.#db
      .prepare("select goalId from goal_places where topicId=? and membership!='owner_removed'")
      .all(topicId)
      .map((r) => String(r.goalId));
  }
  #decode(row: Row): Todo | undefined {
    let value: unknown;
    try {
      value = JSON.parse(String(row.data));
    } catch {
      /* Report malformed JSON and invalid fields alike. */
    }
    if (validTodo(value, String(row.id))) return value;
    const id = String(row.id);
    if (this.#reportedDamage.has(id)) return;
    this.#reportedDamage.add(id);
    this.#log('待办 ' + id + ' 的记录损坏，已跳过');
  }
  #todos(id: string): Todo[] {
    return this.#db
      .prepare('select id,data from goal_todos where goalId=? order by rowid')
      .all(id)
      .flatMap((row) => this.#decode(row) ?? []);
  }
  read(key: string, pending: Todo[] = []): Goal {
    const id = this.resolve(key);
    const row: Row = this.#db
      .prepare('select name,goal,head,state,updatedAt,leadTopicId from goals where id=?')
      .get(id)!;
    const topicIds = this.#db
      .prepare("select topicId from goal_places where goalId=? and membership!='owner_removed'")
      .all(id)
      .map((r) => String(r.topicId));
    const links = this.#db
      .prepare('select title,url from goal_links where goalId=?')
      .all(id)
      .map((r) => ({ title: String(r.title), url: String(r.url) }));
    const todos = this.#todos(id)
      .concat(pending.filter((t) => t.topicId && topicIds.includes(t.topicId)))
      .sort((a, b) => rank(a) - rank(b) || a.askedAt - b.askedAt);
    const group = groupOf(row.state, todos);
    return {
      id,
      name: row.name,
      goal: row.goal,
      head: row.head,
      state: row.state,
      updatedAt: row.updatedAt,
      links,
      topicIds,
      labels: this.#labels(id),
      ...(row.leadTopicId && { leadTopicId: row.leadTopicId }),
      todos,
      group,
      since: group === 'waiting_owner' ? todos[0].askedAt : row.updatedAt,
    };
  }

  // The open todos of the owner that were asked in topic topicId, the earliest first, in the open goals that the topic belongs to: those
  // that its agent can complete with norn goal done.
  waitingOnOwner(topicId: string) {
    return this.ids(topicId)
      .filter((id) => this.#db.prepare('select state from goals where id=?').get(id)?.state === 'open')
      .flatMap((id) => this.#todos(id))
      .filter((todo) => !todo.done && todo.who.kind === 'owner' && todo.topicId === topicId)
      .sort((a, b) => a.askedAt - b.askedAt);
  }
  // The goal that holds todo item, or nothing when there is none.
  goalOfTodo(item: string) {
    const row = this.#db.prepare('select goalId from goal_todos where id=?').get(item);
    return row && String(row.goalId);
  }

  create(actor: Actor, fields: Fields, topicId?: string) {
    return this.#write(actor, (w) => {
      const key = JSON.stringify(['new', topicId, fields.name, fields.goal]);
      const old = this.#byKey(key);
      if (old) {
        if (topicId && !this.ids(topicId).includes(old)) throw Error('话题已移出任务，请联系所有者');
        return old;
      }
      const id = this.#create(w, key, fields);
      if (topicId) this.#place(w, id, topicId, addition(w.actor));
      return id;
    });
  }
  // Import is a patch. An omitted collection cannot erase work recorded by another session.
  save(input: Save) {
    return this.#write({ owner: true }, (w) => {
      const { fields, topicIds, links, todos } = input;
      let id: string;
      if ('goalId' in input) id = this.resolve(input.goalId);
      else {
        const creationKey = JSON.stringify(['save', input.key]);
        id = this.#byKey(creationKey) ?? this.#create(w, creationKey, input.fields);
      }
      this.#edit(w, id, fields);
      for (const topicId of topicIds) this.#place(w, id, topicId, addition(w.actor));
      for (const link of links) this.#link(w, id, link);
      const mode = 'key' in input ? 'import' : 'add';
      for (const todo of todos) this.#saveTodo(w, id, todo, mode);
      return id;
    });
  }
  #saveTodo(w: Write, id: string, todo: SavedTodo, mode: 'import' | 'add') {
    if (todo.topicId && !this.ids(todo.topicId).includes(id)) throw Error('待办的话题不属于这个任务');
    if (!todo.id) return this.#add(w, id, todo, mode);
    const before = this.#todo(id, todo.id);
    const after = { ...before, ...todo };
    if (!isDeepStrictEqual(before, after)) this.#updateTodo(w, id, before, after);
  }
  #byKey(key: string) {
    const row = this.#db.prepare('select id from goals where creationKey=?').get(key);
    return row && this.resolve(String(row.id));
  }
  #create(w: Write, key: string, { name, goal, head = '' }: Fields) {
    const id = uuid();
    this.#db
      .prepare("insert into goals(id,name,goal,head,state,updatedAt,creationKey) values(?,?,?,?,'open',?,?)")
      .run(id, name, goal, head, w.at, key);
    w.changes.push({ goalId: id, kind: 'create', item: id, before: null, after: { name, goal, head, state: 'open' } });
    return id;
  }
  edit(actor: Actor, id: string, fields: Partial<Fields>) {
    this.#write(actor, (w) => this.#edit(w, this.resolve(id), fields));
  }
  #edit(w: Write, id: string, fields: Partial<Fields>) {
    const row = this.#db.prepare('select name,goal,head from goals where id=?').get(id)!;
    for (const item of ['name', 'goal', 'head'] as const) {
      const after = fields[item];
      if (after === undefined || after === row[item]) continue;
      this.#db.prepare('update goals set ' + item + '=? where id=?').run(after, id);
      w.changes.push({ goalId: id, kind: 'edit', item, before: row[item], after });
    }
  }
  state(actor: Actor, id: string, state: State, reason?: string) {
    return this.#write(actor, (w) => this.#state(w, this.resolve(id), state, reason));
  }
  #state(w: Write, id: string, state: State, reason?: string) {
    const row = this.#db.prepare('select state,endedByOwner from goals where id=?').get(id)!;
    if (row.endedByOwner && state !== 'open' && 'session' in w.actor) return 'owner_decided';
    const endedByOwner = state !== 'open' && 'owner' in w.actor;
    const before = { state: row.state, endedByOwner: Boolean(row.endedByOwner) };
    if (before.state === state && before.endedByOwner === endedByOwner) return;
    this.#db
      .prepare('update goals set state=?,endedAt=?,endedByOwner=? where id=?')
      .run(state, state === 'open' ? null : w.at, Number(endedByOwner), id);
    w.changes.push({ goalId: id, kind: 'state', item: id, before, after: { state, reason, endedByOwner } });
    if (state !== 'open') this.#endLead(w, id);
  }

  add(actor: Actor, id: string, todo: NewTodo, access: TodoAccess = { member: false }) {
    this.#write(actor, (w) => this.#add(w, this.resolve(id), todo, 'add', access));
  }
  #duplicate(w: Write, id: string, todo: NewTodo, importing: boolean) {
    for (const previous of this.#todos(id)) {
      if (
        previous.text !== todo.text ||
        previous.topicId !== todo.topicId ||
        !isDeepStrictEqual(previous.who, todo.who)
      )
        continue;
      if (!previous.done || importing) return true;
      // Commands have no stable request ID. Treat a repeat from the same session within
      // one second of submission (not completion) as a transport retry.
      const elapsed = w.at - previous.askedAt;
      if (
        'session' in w.actor &&
        elapsed >= 0 &&
        elapsed < 1000 &&
        this.#db.prepare('select session from goal_todos where id=?').get(previous.id)?.session === w.actor.session
      )
        return true;
    }
    return false;
  }
  #add(w: Write, id: string, todo: NewTodo & { askedAt?: number }, mode: 'import' | 'add', access?: TodoAccess) {
    if (
      (access?.pendingOwner || access?.member) &&
      this.#db.prepare('select state from goals where id=?').get(id)!.state !== 'open'
    )
      throw Error(access.pendingOwner ? retryOwner : '替群成员做事时不能重新打开已结束的任务');
    if (this.#duplicate(w, id, todo, mode === 'import')) return;
    const item = uuid();
    const after = { ...todo, id: item, askedAt: todo.askedAt ?? w.at };
    const session = 'session' in w.actor ? w.actor.session : null;
    this.#db.prepare('insert into goal_todos values(?,?,?,?)').run(item, id, JSON.stringify(after), session);
    w.changes.push({ goalId: id, kind: 'todo', item, before: null, after });
    this.#state(w, id, 'open');
  }
  #todo(id: string, item: string, visibleTopic?: string): Todo {
    const row = this.#db.prepare('select id,data from goal_todos where id=? and goalId=?').get(item, id);
    const todo = row && this.#decode(row);
    if (!todo || (visibleTopic !== undefined && todo.topicId !== visibleTopic))
      throw Error('待办不存在，待处理项请在原处处理');
    return todo;
  }
  #updateTodo(w: Write, id: string, before: Todo, after: Todo) {
    this.#db.prepare('update goal_todos set data=? where id=?').run(JSON.stringify(after), before.id);
    w.changes.push({ goalId: id, kind: 'todo', item: before.id, before, after });
  }
  finish(
    actor: Actor,
    key: string,
    item: string,
    answer?: string,
    access: TodoAccess & {
      visibleTopic?: string;
      expect?: { text: string; topicId: string };
      decided?: Decided;
    } = { member: false },
  ) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      const before = this.#todo(id, item, access.visibleTopic);
      if (access.pendingOwner && before.who.kind === 'owner') throw Error(retryOwner);
      if (access.member && before.who.kind === 'owner') throw Error('替群成员做事时不能完成所有者的待办');
      const { expect, decided } = access;
      if (decided && before.who.kind !== 'owner') throw Error('只有所有者的待办才写按哪条约定决定');
      if (decided && answer === undefined) throw Error('按约定决定时，用 --answer 写清决定了什么');
      // The first answer stands, but one that an agent gave by a convention gives way to the owner's.
      if (before.done && (!before.done.decided || decided || answer === undefined)) return;
      if (expect && (before.text !== expect.text || before.topicId !== expect.topicId))
        throw new TodoChanged('待办的问题或提问话题已更改，未标记完成。请刷新后核对，已发出的回答无需重发。');
      const after = { ...before, done: { at: w.at, answer, ...(decided && { decided }) } };
      this.#updateTodo(w, id, before, after);
    });
  }
  link(actor: Actor, id: string, link: Link) {
    this.#write(actor, (w) => this.#link(w, this.resolve(id), link));
  }
  #link(w: Write, id: string, { title, url }: Link) {
    const before =
      this.#db.prepare('select title from goal_links where goalId=? and url=?').get(id, url)?.title ?? null;
    if (before === title) return;
    this.#db.prepare('insert or replace into goal_links values(?,?,?)').run(id, url, title);
    w.changes.push({ goalId: id, kind: 'link', item: url, before, after: title });
  }
  join(actor: Actor, key: string, topic: string, label?: string) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      this.#place(w, id, topic, addition(actor));
      if (label !== undefined) this.#label(w, id, topic, label);
    });
  }
  // Only a member can be named, so a name never brings back a removed topic.
  label(actor: Actor, key: string, topic: string, label: string) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      if (!this.ids(topic).includes(id)) throw Error('话题不在这个任务里，请先用 join 加入');
      this.#label(w, id, topic, label);
    });
  }
  #labels(id: string): Record<string, string> {
    const rows = this.#db.prepare('select topicId,label from goal_place_labels where goalId=?').all(id);
    return Object.fromEntries(rows.map((r) => [String(r.topicId), String(r.label)]));
  }
  #label(w: Write, id: string, topic: string, after: string) {
    const before = this.#labels(id)[topic] ?? null;
    if (before === after) return;
    this.#db.prepare('insert or replace into goal_place_labels values(?,?,?)').run(id, topic, after);
    w.changes.push({ goalId: id, kind: 'label', item: topic, before, after });
  }
  move(actor: Actor, key: string, topic: string, into: string | null) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      const target = into === null ? null : this.resolve(into);
      if (target === id || !this.ids(topic).includes(id)) return;
      this.#place(w, id, topic, 'owner' in actor ? 'owner_removed' : null);
      if (target) this.#place(w, target, topic, addition(actor));
    });
  }
  #membership(id: string, topic: string): Membership | null {
    const row = this.#db.prepare('select membership from goal_places where goalId=? and topicId=?').get(id, topic);
    return row ? (row.membership as Membership) : null;
  }
  #place(w: Write, id: string, topic: string, after: Membership | null) {
    const before = this.#membership(id, topic);
    if (before === after) return;
    const agent = 'session' in w.actor;
    if (agent && before === 'owner_removed') throw Error('所有者已移走这个话题，只有所有者可以加回');
    if (agent && before === 'owner_added' && after === null) throw Error('所有者加入的话题只有所有者可以移走');
    if (agent && before === 'owner_added') return;
    // Only explicit owner moves are reversible. Merging the same memberships
    // must not restore a former lead.
    if (after === 'owner_removed' && this.#lead(id) === topic)
      this.#db.prepare('insert into goal_removed_leads values(?,?)').run(id, topic);
    this.#setMembership(w, id, topic, before, after);
    if (after !== 'owner_added') return;
    const undo = this.#db.prepare('select 1 from goal_removed_leads where goalId=? and topicId=?').get(id, topic);
    if (undo && this.#setLead(w, id, topic)) w.startWatching = id;
  }
  #setMembership(w: Write, id: string, topic: string, before: Membership | null, after: Membership | null) {
    if (after) this.#db.prepare('insert or replace into goal_places values(?,?,?)').run(id, topic, after);
    else {
      this.#db.prepare('delete from goal_places where goalId=? and topicId=?').run(id, topic);
      this.#db.prepare('delete from goal_place_labels where goalId=? and topicId=?').run(id, topic);
    }
    if ((!after || after === 'owner_removed') && this.#lead(id) === topic) this.#setLead(w, id, null);
    w.changes.push({ goalId: id, kind: 'place', item: topic, before, after });
  }
  inherit(actor: Actor, parent: string, child: string, resident: boolean) {
    if (resident) return;
    this.#write(actor, (w) => {
      const rows = this.#db
        .prepare(
          "select goalId from goal_places join goals on goalId=id where topicId=? and membership!='owner_removed' and state='open'",
        )
        .all(parent);
      if (rows.length !== 1) return;
      const id = String(rows[0].goalId);
      if (!this.#membership(id, child)) this.#place(w, id, child, 'agent_added');
    });
  }

  #forgetRemovedLead(id: string) {
    this.#db.prepare('delete from goal_removed_leads where goalId=?').run(id);
  }
  #endLead(w: Write, id: string) {
    this.#forgetRemovedLead(id);
    this.#setLead(w, id, null);
  }
  #lead(id: string) {
    return this.#db.prepare('select leadTopicId from goals where id=?').get(id)!.leadTopicId as string | null;
  }
  #setLead(w: Write, id: string, topic: string | null) {
    const before = this.#lead(id);
    if (before === topic) return false;
    if (topic) this.#forgetRemovedLead(id);
    this.#wakes.recover(w.at);
    this.#db.prepare('update goals set leadTopicId=? where id=?').run(topic, id);
    if (!topic) this.#wakes.stop(id);
    w.changes.push({ goalId: id, kind: 'lead', item: id, before, after: topic });
    return true;
  }
  assign(actor: Actor, key: string, topic: string | null) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      if (topic) {
        if (this.#db.prepare('select state from goals where id=?').get(id)!.state !== 'open')
          throw Error('任务已经结束，请先重新打开任务');
        this.#place(w, id, topic, addition(actor));
      }
      if (this.#setLead(w, id, topic) && topic) w.startWatching = id;
    });
  }
  leads() {
    return this.#db
      .prepare('select id,leadTopicId from goals where merged is null and leadTopicId is not null')
      .all()
      .map((row) => ({ id: String(row.id), topicId: String(row.leadTopicId) }));
  }
  retire(topic: string) {
    this.#write({ system: true }, (w) => {
      for (const { id, topicId } of this.leads()) if (topicId === topic) this.#setLead(w, id, null);
    });
  }
  #leadTargets(): WakeTarget[] {
    return this.leads().map(({ id, topicId }) => ({ kind: 'lead', id, goals: [id], own: [topicId], led: [] }));
  }
  // The leads that can be woken, once those that may not lead any more, as after a rollback, are cleared.
  leadTargets() {
    this.#checkLeads();
    return this.#leadTargets();
  }
  // The open goals with what tells whose they are (see residentTargets).
  open() {
    const places = Map.groupBy(
      this.#db
        .prepare(
          `select goalId,topicId from goal_places join goals on goalId=id
          where membership!='owner_removed' and merged is null and state='open'`,
        )
        .all(),
      (row) => String(row.goalId),
    );
    return this.#db
      .prepare("select id,leadTopicId from goals where merged is null and state='open'")
      .all()
      .map((row) => ({
        id: String(row.id),
        led: row.leadTopicId !== null,
        topicIds: (places.get(String(row.id)) ?? []).map((place) => String(place.topicId)),
      }));
  }

  watched(topicId: string) {
    return this.#wakes.watched(topicId);
  }
  activity(topicId: string, event: Activity) {
    this.#wakes.record(topicId, event);
  }
  // Those of targets that are to be woken now.
  wakesDue(targets: WakeTarget[]) {
    this.#wakes.recover(this.#now());
    this.#wakes.begin(targets, this.#now());
    return this.#wakes.due(targets, this.#now());
  }
  prepareWake(target: WakeTarget, title = (topicId: string) => topicId, session?: string) {
    this.#wakes.recover(this.#now());
    return this.#wakes.prepare(target, this.#now(), title, session);
  }
  ackWake(input: string) {
    this.#wakes.acknowledge(input, this.#now());
  }
  failWake(input: string) {
    // The session can report the outcome before an acknowledgement was saved.
    this.#wakes.recover(this.#now());
    return this.#wakes.fail(input);
  }
  endResidents() {
    this.#wakes.recover(this.#now());
    return this.#wakes.endResidents();
  }
  #mergeLead(w: Write, id: string, target: string) {
    this.#wakes.recover(w.at);
    const source = this.#lead(id);
    if (source && !this.#lead(target) && this.ids(source).includes(target)) this.#setLead(w, target, source);
    if (!this.#lead(target)) this.#wakes.stop(id);
    this.#wakes.merge(id, target);
    this.#endLead(w, id);
  }
  #mergeMemberships(w: Write, id: string, target: string) {
    const db = this.#db;
    for (const row of db.prepare('select topicId,membership from goal_places where goalId=?').all(id)) {
      const topic = String(row.topicId);
      const old = this.#membership(target, topic);
      const membership = mergedMembership(row.membership as Membership, old);
      if (old === membership) continue;
      if (membership === 'owner_added')
        db.prepare('delete from goal_removed_leads where goalId=? and topicId=?').run(target, topic);
      this.#setMembership(w, target, topic, old, membership);
    }
    db.prepare('delete from goal_places where goalId=?').run(id);
    // A session named in both goals keeps the name it has in the target.
    db.prepare(
      'insert or ignore into goal_place_labels select ?,topicId,label from goal_place_labels where goalId=?',
    ).run(target, id);
    db.prepare('delete from goal_place_labels where goalId=?').run(id);
  }

  merge(actor: Actor, key: string, into: string) {
    this.#write(actor, (w) => {
      const id = this.resolve(key),
        target = this.resolve(into);
      if (id === target) return;
      const db = this.#db;
      // Merging can remove the source or reopen the target. Check both
      // resolved IDs under the same write lock before moving any records.
      if ('session' in actor && db.prepare('select 1 from goals where id in (?,?) and endedByOwner=1').get(id, target))
        throw Error('只有所有者可以合并由他结束的任务，请让所有者处理');
      const before = this.read(id);
      // Retain every todo ID, including completed questions asked again later.
      db.prepare('update goal_todos set goalId=? where goalId=?').run(target, id);
      db.prepare('insert or ignore into goal_links select ?,url,title from goal_links where goalId=?').run(target, id);
      this.#mergeMemberships(w, id, target);
      db.prepare('delete from goal_links where goalId=?').run(id);
      db.prepare('update goals set merged=? where id=? or merged=?').run(target, id, id);
      w.changes.push({ goalId: target, kind: 'merge', item: id, before, after: target });
      if (before.todos.some((t) => !t.done)) this.#state(w, target, 'open');
      this.#mergeLead(w, id, target);
      this.#clearInvalid(w, target);
    });
  }
}
