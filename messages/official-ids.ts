import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';

// What the messages and people of an owner channel are called on Feishu's open platform. The two give the same thing different ids, and once
// the ids of a thing are known they never change. The table can be lost: what it held is found again (see OfficialLookup). It lives in the
// database of the task core, and only this class reads and writes it.
//
// Only what is certain belongs here, since a wrong row would go on to name the wrong person. The way in which a row was found is one of:
//   time     the only message of the chat, or of the thread, that was sent at that millisecond
//   sender   the sender of a message that was found by its time
// A person found by the name in a list of members is not certain, and is never recorded. The channel gives the official id of a chat with
// every chat that it reads, so that one is not kept either.
export type FoundBy = 'time' | 'sender';
// Whose ids they are: a person has another open_id in every app, by which app is its App ID (cli_…).
export type Source = { app: string; channel: string };
export type Realm = Source & { kind: 'message' | 'user' };
// What the channel calls id, and Feishu official. Of a person also the name that the channel gave with the id, as the message of theirs that
// was found last has it: people change their names, and never their ids.
export type Found = { id: string; official: string; foundBy: FoundBy } & (
  { kind: 'message' } | { kind: 'user'; name: string }
);

const schema = `
create table if not exists official_ids(
  app text not null,
  channel text not null,
  kind text not null,
  id text not null,
  name text,
  official text not null,
  found_by text not null,
  primary key(app, channel, kind, id)) without rowid;
create index if not exists official_ids_official on official_ids(app, channel, kind, official);`;

export class OfficialIds {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core.
  constructor(path: string) {
    this.#db = openDatabase(path);
    this.#db.exec(schema);
  }
  close() {
    this.#db.close();
  }
  // The official id of what the channel calls id, if it is known.
  of({ app, channel, kind }: Realm, id: string): string | undefined {
    const row = this.#db
      .prepare('select official from official_ids where app=? and channel=? and kind=? and id=?')
      .get(app, channel, kind, id);
    return row?.official as string | undefined;
  }
  // The official id of the person whom the channel calls id, if they are known, and by that name.
  named({ app, channel }: Source, { id, name }: { id: string; name: string }): string | undefined {
    const row = this.#db
      .prepare("select official from official_ids where app=? and channel=? and kind='user' and id=? and name=?")
      .get(app, channel, id, name);
    return row?.official as string | undefined;
  }
  // What the channel calls the thing with an official id, if it is known.
  channelId({ app, channel, kind }: Realm, official: string): string | undefined {
    const row = this.#db
      .prepare('select id from official_ids where app=? and channel=? and kind=? and official=?')
      .get(app, channel, kind, official);
    return row?.id as string | undefined;
  }
  // Adds what was found together, or the new name of a person who was known, and returns whether it agrees with itself and with what was
  // known. When either id of a thing belongs to another one of the two is wrong, and nothing tells which, or what else was found by it: then
  // all that was known of any of these goes, and nothing is added.
  record(source: Source, found: Found[]): boolean {
    const known = found.flatMap((x) => this.#rows(source, x));
    const agrees = found.every((x) =>
      [...known, ...found].every((y) => x.kind !== y.kind || (x.id === y.id) === (x.official === y.official)),
    );
    if (!agrees) {
      this.forget(source, found);
      return false;
    }
    const add = this.#db.prepare(
      `insert into official_ids(app,channel,kind,id,name,official,found_by) values(?,?,?,?,?,?,?)
       on conflict do update set name=excluded.name`,
    );
    this.#together(() => {
      for (const x of found) {
        const name = x.kind === 'user' ? x.name : null;
        add.run(source.app, source.channel, x.kind, x.id, name, x.official, x.foundBy);
      }
    });
    return true;
  }
  // Removes what is known of things by either of their ids.
  forget({ app, channel }: Source, things: { kind: Realm['kind']; id: string; official?: string }[]): void {
    const remove = this.#db.prepare(
      'delete from official_ids where app=? and channel=? and kind=? and (id=? or official=?)',
    );
    this.#together(() => {
      for (const { kind, id, official } of things) remove.run(app, channel, kind, id, official ?? null);
    });
  }
  #rows({ app, channel }: Source, { kind, id, official }: Found) {
    return this.#db
      .prepare(
        'select kind, id, official from official_ids where app=? and channel=? and kind=? and (id=? or official=?)',
      )
      .all(app, channel, kind, id, official) as Pick<Found, 'kind' | 'id' | 'official'>[];
  }
  // Does work whole or, when Bridge stops or work fails, not at all.
  #together(work: () => void) {
    this.#db.exec('begin immediate');
    try {
      work();
      this.#db.exec('commit');
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
  }
}
