import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../store/sqlite.ts';
import type { PluginEvent } from './api.ts';

type WithoutCursor<E> = E extends PluginEvent ? Omit<E, 'cursor'> : never;
export type Fact = WithoutCursor<PluginEvent>;
type Receipt = Extract<Fact, { type: 'message.received' }>;
export type Transfer = { id: string; event: Fact };

export function inputPrefix(name: string) {
  return 'plugin:' + name + ':';
}

// Assignment happens at commit, so a slow or restarting reader cannot lose its place to a later subscriber.
export class PluginJournal {
  readonly db: DatabaseSync;
  readonly subscriptions = new Map<string, Set<PluginEvent['type']>>();
  wake: () => void = () => {};
  constructor(file: string) {
    this.db = openDatabase(file);
    this.db.exec(`
      create table if not exists plugin_events(cursor integer primary key autoincrement, body text not null);
      create table if not exists plugin_deliveries(name text, cursor integer, failures integer default 0, primary key(name,cursor));
      create index if not exists plugin_by_cursor on plugin_deliveries(cursor);
      create table if not exists plugin_positions(name text primary key, cursor integer default 0, error text, skipped integer, skippedError text);
      create table if not exists plugin_messages(appId text,messageId text,body text,primary key(appId,messageId));
      create index if not exists plugin_unrouted on plugin_messages(appId,messageId) where body is not null;
      create table if not exists plugin_transfer(slot integer primary key, lastId text);
      create table if not exists plugin_skips(name text, cursor integer, error text, at integer);
    `);
    // Existing keys have no timestamp. Give them a full retention window from this upgrade.
    if (!this.db.prepare("select 1 from pragma_table_info('plugin_messages') where name='publishedAt'").get()) {
      this.db.exec('alter table plugin_messages add column publishedAt integer');
      this.db.prepare('update plugin_messages set publishedAt=? where body is null').run(Date.now());
    }
    this.db.exec('create index if not exists plugin_published on plugin_messages(publishedAt) where body is null');
    this.pruneMessages(Date.now());
  }
  pruneMessages(now: number) {
    this.db.prepare('delete from plugin_messages where body is null and publishedAt < ?').run(now - 7 * 86400000);
  }

  transaction<T>(run: () => T) {
    this.db.exec('begin immediate');
    try {
      const answer = run();
      this.db.exec('commit');
      return answer;
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }

  // Only the newest atomic state snapshot can replay. Remember its last ID even after all readers have advanced.
  transfer(batch: Transfer[]) {
    // A caller can still own a write transaction on another connection. Synchronous waiting would
    // prevent that caller from ever releasing it. Restore the connection's timeout for other operations.
    const { timeout } = this.db.prepare('pragma busy_timeout').get()!;
    this.db.exec('pragma busy_timeout=0');
    try {
      this.transaction(() => {
        const last = this.db.prepare('select lastId from plugin_transfer where slot=1').get()?.lastId;
        const start = batch.findIndex((x) => x.id === last) + 1;
        for (const { event } of batch.slice(start)) this.append(this.db, event);
        this.db.prepare('insert or replace into plugin_transfer values(1,?)').run(batch.at(-1)!.id);
      });
      return true;
    } catch (e) {
      if (e.errcode === 5 || e.errcode === 6) return false;
      throw e;
    } finally {
      this.db.exec('pragma busy_timeout=' + Number(timeout));
    }
  }

  // Persist the original message until routing completes. Keep only the key once published, so a later
  // push of the same message cannot produce another event even after the platform retry window.
  receive(db: DatabaseSync, event: Receipt) {
    if (!Array.from(this.subscriptions.values()).some((types) => types.has(event.type))) return false;
    // A task can record a posted message before the same app sees its echo. Both paths claim the same key.
    const added = db
      .prepare('insert or ignore into plugin_messages values(?,?,?,?)')
      .run(
        event.appId,
        event.messageId,
        event.topicId ? null : JSON.stringify(event),
        event.topicId ? Date.now() : null,
      ).changes;
    if (added && event.topicId) this.append(db, event);
    return !!added;
  }
  pendingMessages(): Receipt[] {
    return this.db
      .prepare('select body from plugin_messages where body is not null order by rowid')
      .all()
      .map((row) => JSON.parse(String(row.body)));
  }
  publish(event: Receipt, topicId?: string, now = Date.now()) {
    this.transaction(() => {
      const updated = this.db
        .prepare(
          'update plugin_messages set body=null,publishedAt=? where appId=? and messageId=? and body is not null',
        )
        .run(now, event.appId, event.messageId);
      if (updated.changes) this.append(this.db, { ...event, topicId });
    });
  }

  // The originating SQLite transaction supplies db. The microtask runs after commit or rollback.
  append(db: DatabaseSync, event: Fact) {
    const readers = new Set<string>();
    for (const [name, events] of this.subscriptions) if (events.has(event.type)) readers.add(name);
    if ('inputs' in event)
      for (const id of event.inputs) {
        if (id.startsWith('plugin:')) readers.add(id.split(':', 2)[1]);
      }
    if (!readers.size) return;
    const { lastInsertRowid } = db.prepare('insert into plugin_events(body) values(?)').run(JSON.stringify(event));
    const statement = db.prepare('insert into plugin_deliveries(name,cursor) values(?,?)');
    for (const name of readers) statement.run(name, lastInsertRowid);
    queueMicrotask(this.wake);
  }

  through(name: string) {
    return Number(this.db.prepare('select max(cursor) as n from plugin_deliveries where name=?').get(name)?.n ?? 0);
  }
  next(name: string): PluginEvent | undefined {
    const row = this.db
      .prepare(
        'select cursor,body from plugin_deliveries join plugin_events using(cursor) where name=? order by cursor limit 1',
      )
      .get(name);
    if (!row) return;
    const event: PluginEvent = { ...JSON.parse(String(row.body)), cursor: Number(row.cursor) };
    if ('inputs' in event) {
      const prefix = inputPrefix(name);
      event.inputs = event.inputs.filter((id) => id.startsWith(prefix)).map((id) => id.slice(prefix.length));
    }
    return event;
  }
  status(name: string) {
    const r = this.db.prepare('select * from plugin_positions where name=?').get(name);
    return {
      cursor: Number(r?.cursor ?? 0),
      ...((r?.error && { lastError: String(r.error) }) || {}),
      ...((r?.skipped && { lastSkipped: { cursor: Number(r.skipped), error: String(r.skippedError) } }) || {}),
    };
  }
  error(name: string, error: string) {
    this.db
      .prepare(
        'insert into plugin_positions(name,error) values(?,?) on conflict(name) do update set error=excluded.error',
      )
      .run(name, error);
  }

  // A positive result is the delay before the next attempt. Zero means the cursor advanced.
  // Failed deliveries retain both their identity and their attempt count across process and host restarts.
  finish(name: string, cursor: number, error?: string) {
    return this.transaction(() => {
      if (error) {
        this.error(name, error);
        const row = this.db
          .prepare('update plugin_deliveries set failures=failures+1 where name=? and cursor=? returning failures')
          .get(name, cursor);
        const backoff = [1000, 2000, 5000, 10000][Number(row?.failures) - 1];
        if (backoff) return backoff;
        this.db.prepare('insert into plugin_skips values(?,?,?,?)').run(name, cursor, error, Date.now());
        this.db.prepare('update plugin_positions set skipped=?,skippedError=? where name=?').run(cursor, error, name);
      }
      this.db
        .prepare(
          'insert into plugin_positions(name,cursor) values(?,?) on conflict(name) do update set cursor=excluded.cursor',
        )
        .run(name, cursor);
      this.db.prepare('delete from plugin_deliveries where name=? and cursor=?').run(name, cursor);
      this.db
        .prepare(
          'delete from plugin_events where cursor=? and not exists(select 1 from plugin_deliveries where cursor=?)',
        )
        .run(cursor, cursor);
      return 0;
    });
  }
}
