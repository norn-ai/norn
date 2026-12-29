import { isDeepStrictEqual } from 'node:util';
import { openDatabase } from '../store/sqlite.ts';
import { uuid } from '../store/core.ts';
import type { DatabaseSync } from 'node:sqlite';

export type Actor = { owner: true } | { session: string };
export type Who = { kind: 'agent' | 'owner' } | { kind: 'person'; name: string };
export type NewTodo = { who: Who; text: string; options?: string[]; url?: string; topicId?: string };
export type Todo = NewTodo & {
  id: string;
  askedAt: number;
  pendingId?: string;
  done?: { at: number; answer?: string };
};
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
};
type Change = { goalId: string; kind: string; item: string; before: unknown; after: unknown };
type Write = { at: number; actor: Actor; changes: Change[] };
type Row = Record<string, any>;
const week = 7 * 86400000;

function rank(todo: Todo) {
  return todo.done ? 2 : todo.who.kind === 'owner' ? 0 : 1;
}
function groupOf(state: State, todos: Todo[]): Goal['group'] {
  if (state !== 'open') return 'done';
  const waiting = todos.filter((t) => !t.done);
  if (waiting.some((t) => t.who.kind === 'owner')) return 'waiting_owner';
  if (waiting.some((t) => t.who.kind === 'person')) return 'waiting_other';
  return 'in_progress';
}

const schema = `
create table if not exists goals(
 id text primary key,name text not null,goal text not null,head text not null,state text not null,
 updatedAt integer not null, endedAt integer, merged text, creationKey text unique);
create table if not exists goal_todos(id text primary key,goalId text not null,data text not null);
create index if not exists goal_todos_by_goal on goal_todos(goalId);
create table if not exists goal_links(goalId text,url text,title text not null,primary key(goalId,url));
create table if not exists goal_places(goalId text,topicId text,excluded integer not null,primary key(goalId,topicId));
create index if not exists goal_places_by_topic on goal_places(topicId);
create table if not exists goal_history(at integer not null,actor text not null,changes text not null);
`;

// One transaction per command. Take the write lock before reading an item, even when another
// connection is writing to tasks.db. No request writes a snapshot of the whole goal back.
export class GoalStore {
  #db: DatabaseSync;
  #now: () => number;
  constructor(path: string, now = Date.now) {
    this.#db = openDatabase(path);
    this.#db.exec(schema);
    this.#now = now;
  }

  #write<T>(actor: Actor, fn: (w: Write) => T) {
    const db = this.#db;
    db.exec('begin immediate');
    try {
      const w: Write = { actor, at: this.#now(), changes: [] };
      const result = fn(w);
      if (w.changes.length) {
        for (const id of new Set(w.changes.map((c) => c.goalId)))
          db.prepare('update goals set updatedAt=? where id=?').run(w.at, id);
        db.prepare('insert into goal_history values(?,?,?)').run(
          w.at,
          JSON.stringify(actor),
          JSON.stringify(w.changes),
        );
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
      .prepare('select * from goal_history order by rowid')
      .all()
      .map((r) => ({ at: r.at, actor: JSON.parse(String(r.actor)), changes: JSON.parse(String(r.changes)) }));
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
      .prepare('select goalId from goal_places where topicId=? and excluded=0')
      .all(topicId)
      .map((r) => String(r.goalId));
  }
  #todos(id: string): Todo[] {
    return this.#db
      .prepare('select data from goal_todos where goalId=? order by rowid')
      .all(id)
      .map((r) => JSON.parse(String(r.data)));
  }
  read(key: string, pending: Todo[] = []): Goal {
    const id = this.resolve(key);
    const row: Row = this.#db.prepare('select name,goal,head,state,updatedAt from goals where id=?').get(id)!;
    const topicIds = this.#db
      .prepare('select topicId from goal_places where goalId=? and excluded=0')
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
      todos,
      group,
      since: group === 'waiting_owner' ? todos[0].askedAt : row.updatedAt,
    };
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
      if (topicId) this.#place(w, id, topicId, true);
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
      for (const topicId of topicIds) this.#place(w, id, topicId, true);
      for (const link of links) this.#link(w, id, link);
      for (const todo of todos) {
        if (todo.topicId && !this.ids(todo.topicId).includes(id)) throw Error('待办的话题不属于这个任务');
        if (todo.id) {
          const before = this.#todo(id, todo.id);
          const after = { ...before, ...todo };
          if (!isDeepStrictEqual(before, after)) this.#updateTodo(w, id, before, after);
        } else this.#add(w, id, todo);
      }
      return id;
    });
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
    this.#write(actor, (w) => this.#state(w, this.resolve(id), state, reason));
  }
  #state(w: Write, id: string, state: State, reason?: string) {
    const before = this.#db.prepare('select state from goals where id=?').get(id)!.state;
    if (before === state) return;
    this.#db.prepare('update goals set state=?,endedAt=? where id=?').run(state, state === 'open' ? null : w.at, id);
    w.changes.push({ goalId: id, kind: 'state', item: id, before, after: { state, reason } });
  }

  add(actor: Actor, id: string, todo: NewTodo) {
    this.#write(actor, (w) => this.#add(w, this.resolve(id), todo));
  }
  #add(w: Write, id: string, todo: NewTodo & { askedAt?: number }) {
    const same = this.#todos(id).find(
      (t) => t.text === todo.text && t.topicId === todo.topicId && JSON.stringify(t.who) === JSON.stringify(todo.who),
    );
    if (same) return;
    const item = uuid();
    const after = { ...todo, id: item, askedAt: todo.askedAt ?? w.at };
    this.#db.prepare('insert into goal_todos values(?,?,?)').run(item, id, JSON.stringify(after));
    w.changes.push({ goalId: id, kind: 'todo', item, before: null, after });
    this.#state(w, id, 'open');
  }
  #todo(id: string, item: string): Todo {
    const row = this.#db.prepare('select data from goal_todos where id=? and goalId=?').get(item, id);
    if (!row) throw Error('待办不存在，待处理项请在原处处理');
    return JSON.parse(String(row.data));
  }
  #updateTodo(w: Write, id: string, before: Todo, after: Todo) {
    this.#db.prepare('update goal_todos set data=? where id=?').run(JSON.stringify(after), before.id);
    w.changes.push({ goalId: id, kind: 'todo', item: before.id, before, after });
  }
  finish(actor: Actor, key: string, item: string, answer?: string, member = false) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      const before = this.#todo(id, item);
      if (member && before.who.kind === 'owner') throw Error('替群成员做事时不能完成所有者的待办');
      if (before.done) return;
      const after = { ...before, done: { at: w.at, answer } };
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
  join(actor: Actor, id: string, topic: string) {
    this.#write(actor, (w) => this.#place(w, this.resolve(id), topic, true));
  }
  move(actor: Actor, key: string, topic: string, into: string | null) {
    this.#write(actor, (w) => {
      const id = this.resolve(key);
      const target = into === null ? null : this.resolve(into);
      if (target === id || !this.ids(topic).includes(id)) return;
      this.#place(w, id, topic, false);
      if (target) this.#place(w, target, topic, true);
    });
  }
  // Keep owner removals as exclusions. Neither a new parent nor an alias can bypass them.
  #place(w: Write, id: string, topic: string, join: boolean) {
    const old = this.#db.prepare('select excluded from goal_places where goalId=? and topicId=?').get(id, topic);
    const before = old ? (old.excluded ? 'excluded' : 'joined') : null;
    const after = join ? 'joined' : 'owner' in w.actor ? 'excluded' : null;
    if (before === after) return;
    if (before === 'excluded' && !('owner' in w.actor)) throw Error('所有者已移走这个话题，只有所有者可以加回');
    if (after) this.#db.prepare('insert or replace into goal_places values(?,?,?)').run(id, topic, join ? 0 : 1);
    else this.#db.prepare('delete from goal_places where goalId=? and topicId=?').run(id, topic);
    w.changes.push({ goalId: id, kind: 'place', item: topic, before, after });
  }
  inherit(actor: Actor, parent: string, child: string, resident: boolean) {
    if (resident) return;
    this.#write(actor, (w) => {
      const rows = this.#db
        .prepare(
          "select goalId from goal_places join goals on goalId=id where topicId=? and excluded=0 and state='open'",
        )
        .all(parent);
      if (rows.length !== 1) return;
      const id = String(rows[0].goalId);
      if (!this.#db.prepare('select 1 from goal_places where goalId=? and topicId=?').get(id, child))
        this.#place(w, id, child, true);
    });
  }

  merge(actor: Actor, key: string, into: string) {
    this.#write(actor, (w) => {
      const id = this.resolve(key),
        target = this.resolve(into);
      if (id === target) return;
      const before = this.read(id);
      const db = this.#db;
      // Retain every todo ID, and let exclusions on either side win over membership.
      db.prepare('update goal_todos set goalId=? where goalId=?').run(target, id);
      db.prepare('insert or ignore into goal_links select ?,url,title from goal_links where goalId=?').run(target, id);
      db.prepare(
        `insert into goal_places select ?,topicId,excluded from goal_places where goalId=?
 on conflict(goalId,topicId) do update set excluded=max(goal_places.excluded,excluded.excluded)`,
      ).run(target, id);
      db.prepare('delete from goal_places where goalId=?').run(id);
      db.prepare('delete from goal_links where goalId=?').run(id);
      db.prepare('update goals set merged=? where id=? or merged=?').run(target, id, id);
      w.changes.push({ goalId: target, kind: 'merge', item: id, before, after: target });
      if (before.todos.some((t) => !t.done)) this.#state(w, target, 'open');
    });
  }
}
