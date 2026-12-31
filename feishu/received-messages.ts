import { openDatabase } from '../store/sqlite.ts';
import type { DatabaseSync } from 'node:sqlite';

// How long after a message Feishu may still push its event again, and so how long Bridge takes a pushed message and remembers that it
// took it. Feishu pushes an event again when the app has not acknowledged it within 3 seconds, over HTTP and over the long connection
// alike, 15 seconds, 5 minutes, 1 hour and 6 hours apart, at most 4 times ("事件订阅概述" of the open platform), so the last retry
// comes about 7 hours and 5 minutes after the first push. 8 hours leaves room for the clocks of Feishu and of the machine to differ.
export const retryWindowMs = 8 * 60 * 60 * 1000;

const schema = `
create table if not exists feishu_received_messages(
  app_id text not null,
  message_id text not null,
  received_at integer not null,
  primary key (app_id, message_id)
);
create index if not exists feishu_received_messages_at on feishu_received_messages(received_at);
`;

// The messages that the apps took, by Bridge's id of the app and Feishu's id of the message, for retryWindowMs after they came, so that a
// message that Feishu pushes again is handled once (see Platforms.receive). A retry keeps the id of the message, and can come over another
// connection or after Bridge restarted, so the ids are kept in a table of the database of the task core rather than in memory.
export class ReceivedMessages {
  #db: DatabaseSync;
  // Opens the database at path, the one of the task core (':memory:' for tests). Every write is one synchronous call, so the other
  // stores that open the same file never hold it at the same time.
  constructor(path: string) {
    this.#db = openDatabase(path);
    this.#db.exec(schema);
  }
  // Records that app appId took message messageId at now, and says whether this is the first time within retryWindowMs. Records older
  // than that are dropped on the way.
  add(appId: string, messageId: string, now = Date.now(), recorded?: (db: DatabaseSync) => void) {
    // The handoff must commit with the receipt. Otherwise a crash could suppress the only retry.
    this.#db.exec('begin immediate');
    try {
      this.#db.prepare('delete from feishu_received_messages where received_at <= ?').run(now - retryWindowMs);
      const added = this.#db
        .prepare('insert or ignore into feishu_received_messages(app_id,message_id,received_at) values(?,?,?)')
        .run(appId, messageId, now);
      if (added.changes) recorded?.(this.#db);
      this.#db.exec('commit');
      return added.changes === 1;
    } catch (e) {
      this.#db.exec('rollback');
      throw e;
    }
  }
}
