import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/sqlite.ts';
import { clampLimit } from './knowledge.ts';
import type { KnowledgeActor, KnowledgeEntry } from './knowledge.ts';

// The record of the commands that were stopped so that an agent reads an entry first (see before-command.ts), in a table of its own inside
// tasks.db. It says which entry stopped which session and when, which is what tells whether the feature helps, and it is what keeps an
// entry from stopping the same agent twice. It never holds the command.

export type CommandStop = {
  entryId: string;
  // The title of the entry at that time, since the entry can change or go.
  title: string;
  session: string;
  actor: KnowledgeActor;
  at: number;
};
// Where an agent has read an entry: its session, and the context of the agent inside it, which begins anew with each conversation.
export type Reader = { session: string; context: string };

const schema = `
create table if not exists knowledge_command_stops(
  id integer primary key autoincrement,
  entry_id text not null,
  entry_updated_at integer not null,
  title text not null,
  session text not null,
  context text not null,
  actor text not null,
  at integer not null
);
create index if not exists knowledge_command_stops_reader on knowledge_command_stops(session, entry_id, at);
`;

export class CommandStops {
  #db: DatabaseSync;

  constructor(dbPath: string) {
    this.#db = openDatabase(dbPath);
    this.#db.exec(schema);
  }

  close() {
    this.#db.close();
  }

  // Whether entry, as it is now, stopped reader later than since.
  has(entry: KnowledgeEntry, { session, context }: Reader, since: number): boolean {
    const found = this.#db
      .prepare(
        `select 1 from knowledge_command_stops
         where session = ? and context = ? and entry_id = ? and entry_updated_at = ? and at > ? limit 1`,
      )
      .get(session, context, entry.id, entry.updatedAt, since);
    return found !== undefined;
  }

  // Records that entry stopped reader, whom actor names, at that time.
  add(entry: KnowledgeEntry, { session, context }: Reader, actor: KnowledgeActor, at: number) {
    this.#db
      .prepare(
        `insert into knowledge_command_stops(entry_id, entry_updated_at, title, session, context, actor, at)
         values(?,?,?,?,?,?,?)`,
      )
      .run(entry.id, entry.updatedAt, entry.title, session, context, JSON.stringify(actor), at);
  }

  // The stops, newest first: those of one entry when entryId names it, at most limit.
  list({ entryId, limit }: { entryId?: string; limit?: unknown } = {}): CommandStop[] {
    return this.#db
      .prepare(
        `select * from knowledge_command_stops ${entryId === undefined ? '' : 'where entry_id = ?'}
         order by id desc limit ?`,
      )
      .all(...(entryId === undefined ? [] : [entryId]), clampLimit(limit, 50))
      .map((r) => ({
        entryId: String(r.entry_id),
        title: String(r.title),
        session: String(r.session),
        actor: JSON.parse(String(r.actor)),
        at: Number(r.at),
      }));
  }
}
