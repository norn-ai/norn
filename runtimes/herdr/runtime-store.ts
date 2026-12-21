import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Kind } from '../../machines/contracts.ts';
import type { RuntimeEvent, RuntimeEventBody, SourceId } from '../../machines/agent-runtime.ts';

export type Scope = { root?: string; address: string; machine: string; session: string };
export function databasePath({
  root = path.join(os.homedir(), '.local/state/herdr-bridge'),
  address,
  machine,
  session,
}: Scope) {
  const key = createHash('sha256')
    .update(JSON.stringify([address, machine, 'herdr', session]))
    .digest('hex');
  return path.join(root, key, 'runtime.db');
}

export type Registration = {
  process: string;
  operation: string;
  selector?: string;
  kind: Kind;
  cwd: string;
  name?: string;
  ref?: string;
  terminal?: string;
  session?: string;
  resume?: string;
  state: 'creating' | 'claiming' | 'claimed' | 'live' | 'cleanup' | 'failed' | 'exited';
  cleanup?: 'closed' | 'detached';
  log?: string;
  binding?: object;
  position: number;
  ack: number;
  paused?: string;
  turn?: { id?: string; input?: string; joined: string[] };
  requests: string[];
};

export class RuntimeStore {
  readonly db: DatabaseSync;
  readonly file: string;
  readonly stream: string;
  readonly identity: fs.Stats;
  failed = false;
  constructor(scope: Scope, create = false) {
    const file = (this.file = databasePath(scope));
    const dir = path.dirname(file);
    if (create) {
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.closeSync(fs.openSync(file, 'wx', 0o600));
    }
    const stat = (this.identity = fs.lstatSync(file));
    const parent = fs.lstatSync(dir);
    if (
      !parent.isDirectory() ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      (parent.mode & 0o777) !== 0o700 ||
      (!create && !stat.size)
    )
      throw Error('unsafe or empty runtime.db');
    const db = (this.db = new DatabaseSync(file));
    try {
      // EXTRA also syncs the directory after removing the rollback journal.
      db.exec(
        'pragma busy_timeout=0; pragma locking_mode=exclusive; pragma journal_mode=delete; pragma synchronous=extra; begin exclusive; commit',
      );
      if (create) {
        this.tx(() => {
          db.exec(`
            create table confirmation(seq integer not null);
            insert into confirmation values(0);
            create table metadata(stream text primary key,journal text);
            create table processes(process text primary key,operation text unique,record text not null);
            create table deliveries(process text,input text,status text,primary key(process,input));
            create table sources(log text,position integer,identity text,digest text,turn text,primary key(log,position));
            create index by_identity on sources(identity);
            create table events(seq integer primary key autoincrement,process text,at integer,body text);
          `);
          db.prepare('insert into metadata(stream) values(?)').run(randomUUID());
        });
        for (const directory of [dir, path.dirname(dir)]) {
          const fd = fs.openSync(directory, 'r');
          try {
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
      }
      const stream = db.prepare('select stream from metadata').get()?.stream;
      if (typeof stream !== 'string' || !stream) throw Error('invalid runtime.db');
      this.stream = stream;
      db.exec("update deliveries set status='unknown' where status='sending'");
    } catch (error) {
      db.close();
      throw error;
    }
  }
  check() {
    const stat = fs.lstatSync(this.file, { throwIfNoEntry: false });
    if (this.failed || !stat || stat.ino !== this.identity.ino || stat.dev !== this.identity.dev) {
      this.failed = true;
      throw Error('runtime.db unavailable');
    }
  }
  tx(work: () => void) {
    this.check();
    try {
      this.db.exec('begin immediate');
      work();
      this.db.exec('commit');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('rollback');
      if (error.code === 'ERR_SQLITE_ERROR') this.failed = true;
      throw error;
    }
  }
  journal(id: string) {
    const saved = this.db.prepare('select journal from metadata').get()!.journal;
    if (saved === null)
      this.tx(() => {
        this.db.prepare('update metadata set journal=?').run(id);
      });
    else if (saved !== id) throw Error('journal identity changed');
  }
  records(): Registration[] {
    return this.db
      .prepare(
        "select record from processes where json_extract(record,'$.state') not in ('failed','exited') or json_extract(record,'$.ack') < json_extract(record,'$.position')",
      )
      .all()
      .map((r) => JSON.parse(String(r.record)));
  }
  get(key: 'process' | 'operation', id: string): Registration | undefined {
    const row = this.db.prepare('select record from processes where ' + key + '=?').get(id);
    return row && JSON.parse(String(row.record));
  }
  save(p: Registration) {
    this.db
      .prepare('insert into processes values(?,?,?) on conflict(process) do update set record=excluded.record')
      .run(p.process, p.operation, JSON.stringify(p));
  }
  append(p: Registration, body: RuntimeEventBody) {
    this.db
      .prepare('insert into events(process,at,body) values(?,?,?)')
      .run(p.process, Date.now(), JSON.stringify(body));
  }
  // Positions identify replay boundaries. Native IDs survive a new log for the same conversation.
  remember(log: string, position: number, id: SourceId, event: Record<string, unknown>) {
    // Exit is specific to a process, even when two launches use the same conversation.
    const identity = JSON.stringify(event.type === 'exited' ? [log, id] : id);
    // Replay may observe the same source at a different time.
    const { source_at_ms, observed_at_ms, committed_at_ms, ...content } = event;
    const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const previous = this.db.prepare('select digest from sources where identity=? limit 1').get(identity);
    if (previous && previous.digest !== digest) throw Error('source_conflict');
    this.db
      .prepare('insert into sources values(?,?,?,?,?)')
      .run(log, position, identity, digest, typeof event.turn_id === 'string' ? event.turn_id : null);
    return !previous;
  }
  read(after?: string): RuntimeEvent[] {
    this.check();
    const position = after === undefined ? 0 : Number(after.split(':')[1]);
    if (
      after !== undefined &&
      (after !== this.stream + ':' + position ||
        !Number.isSafeInteger(position) ||
        position < 0 ||
        (position !== 0 && !this.db.prepare('select 1 from events where seq=?').get(position)))
    )
      throw Object.assign(Error('invalid cursor'), { code: 'invalid_params' });
    return this.db
      .prepare('select * from events where seq>? order by seq limit 100')
      .all(position)
      .map((row) => ({
        ...JSON.parse(String(row.body)),
        process: row.process,
        at: row.at,
        cursor: this.stream + ':' + row.seq,
      }));
  }
}
