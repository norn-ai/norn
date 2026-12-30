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
// What the channel calls id, and Feishu official.
export type Found = { kind: Realm['kind']; id: string; official: string; foundBy: FoundBy };

const schema = `
create table if not exists official_ids(
  app text not null,
  channel text not null,
  kind text not null,
  id text not null,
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
  // What the channel calls the thing with an official id, if it is known.
  channelId({ app, channel, kind }: Realm, official: string): string | undefined {
    const row = this.#db
      .prepare('select id from official_ids where app=? and channel=? and kind=? and official=?')
      .get(app, channel, kind, official);
    return row?.id as string | undefined;
  }
  // Adds what was found together, and returns whether it agrees with itself and with what was known. When either id of a thing belongs to another
  // one of the two is wrong, and nothing tells which, or what else was found by it: then all that was known of any of these goes, and nothing
  // is added.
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
      'insert or ignore into official_ids(app,channel,kind,id,official,found_by) values(?,?,?,?,?,?)',
    );
    this.#together(() => {
      for (const { kind, id, official, foundBy } of found)
        add.run(source.app, source.channel, kind, id, official, foundBy);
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
