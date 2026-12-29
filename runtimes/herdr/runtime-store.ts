import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Kind } from '../../machines/contracts.ts';
import type { RuntimeEvent, RuntimeEventBody, SourceId } from '../../machines/agent-runtime.ts';

type Owner = { address: string; machine: string };
export type Scope = { root?: string; session: string; address?: string; machine?: string };

// A single local identity survives reconnects, address changes and machine renames.
// A missing identity inside an existing directory must never select a fresh database.
export function databasePath({ root = path.join(os.homedir(), '.local/state/herdr-bridge'), session }: Scope) {
  const dir = path.join(root, 'runtimes');
  const identity = path.join(dir, 'local-id');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(identity, randomUUID(), { mode: 0o600, flag: 'wx', flush: true });
    for (const path of [dir, root]) {
      const fd = fs.openSync(path, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  const local = fs.readFileSync(identity, 'utf8');
  if (!/^[a-f0-9-]{36}$/.test(local)) throw Error('invalid runtime.db local identity');
  const key = createHash('sha256')
    .update(JSON.stringify([local, session]))
    .digest('hex');
  return path.join(dir, key, 'runtime.db');
}

export type Registration = {
  attached?: true;
  exitedAt?: number;
  process: string;
  operation: string;
  selector?: string;
  kind: Kind;
  cwd: string;
  // The random name under which the runtime started the agent. A takeover has none.
  name?: string;
  // The name that the pane of a takeover had. It can be one that the runtime gave, when herdr restored the pane and someone took it over
  // since. The name stays with the pane wherever it moves, so it says also later that the pane is no longer the runtime's. It does not say
  // that a pane is the one from before, since anyone can give a name again.
  paneName?: string;
  ref?: string;
  repliesIncomplete?: true;
  // A lost launch response can precede the first snapshot containing the terminal.
  launchUntil?: number;
  // The server of herdr that got the launch request (see #ended in durable-runtime.ts).
  server?: string;
  // The server of herdr on which the runtime saw the agent last in its terminal (see #restoredOn in durable-runtime.ts).
  seenOn?: string;
  // Whether herdr may keep the remote answers of the agent in the terminal because this process asked for them, which is its claim on the
  // agent. It is true from before the request until they are off again or another process of the runtime has them. So a process that is over
  // and still has its claim may have left its agent claimed (see #releaseClaim in durable-runtime.ts).
  claim?: boolean;
  // The process of a takeover is over because herdr's server started anew, which its exited event says (see exit in journal.ts): the server
  // that restored its agent (see #restoredOn in durable-runtime.ts).
  restarted?: string;
  // The process that ended so and whose agent this takeover goes on with (see #broughtBack in durable-runtime.ts).
  succeeds?: string;
  // No matching terminal appeared during the bounded cleanup period.
  cleanupAbandonedAt?: number;
  ending?: number;
  // Keep observing the sampled pause even while the source cannot advance.
  // A local verification failure (paused) instead requires an explicit retry.
  streamPause?: string;
  faultOffset?: number;
  // The fault for which the last stream was replaced. told: the new one met it too, and the runtime reported that the records are
  // unreadable.
  replacedFault?: { reason: string; offset?: number; told?: true };
  recovery?: string;
  // Imported and replacement logs have an instance distinct from the stable process ID.
  // Keep the old log and
  // cursor until its final ack, including across a lost close response.
  instance?: string;
  retired?: boolean;
  replacement?: { instance: string; reason: string };
  unverified?: boolean;
  // Only uninterrupted idle samples without native work can expire unmatched requests.
  unmatchedSince?: number;
  // Remember a retryable refusal across reconnects so repeated attempts share one notice.
  promptBlocked?: boolean;
  // The deliveries typed into the agent that have not ended yet, in the order in which they were typed. request is the outer request ID
  // of the agent.prompt that typed the delivery, saved before typing, so that a refusal finds its reservation again. typedIntoWork: when
  // the delivery was typed into an agent that was working, in milliseconds. Which turn takes a delivery follows from these two (see
  // claimAtStart and joinAtReply in journal.ts).
  pending?: { input: string; request: string; typedIntoWork?: number }[];
  // Only a clean, live last page can release the takeover input guard.
  awaitingIdle?: boolean;
  // Which replies of a manual agent its takeover takes from where, until the turn that ran then is over. through is the seq of the newest
  // reply that the agent had reported to agent.replies before its stream opened: the replies up to it come from there, and what the agent
  // writes from then on comes from the stream (see #divideReplies). replied: the stream has a reply of the turn that ran at the takeover,
  // so it has the final one too.
  takeover?: { through: number; replied?: true };
  // The newest reply of the agent while a takeover waits for it to be in the transcript: its seq, when the runtime saw it first, and until
  // when the takeover waits at most, whatever comes.
  newestReply?: { seq: number; seenAt: number; until: number };
  // Until when a takeover waits for the journal to sample the records of the agent for the first time (see #finish).
  sampleUntil?: number;
  failure?: string;
  failureCode?: 'kind_unsupported' | 'kind_unavailable';
  terminal?: string;
  session?: string;
  resume?: string;
  state: 'creating' | 'claiming' | 'claimed' | 'live' | 'cleanup' | 'failed' | 'exited';
  cleanup?: 'closed' | 'detached';
  // After releasing remote answers, retries can only close the same log
  // and drain its final page. A previously broken cursor cannot be advanced.
  closePending?: 'drain' | 'gap';
  log?: string;
  binding?: object;
  // The opt-in records that the last open of the log asked for (see openFeatures). herdr publishes
  // a root turn.started only when turn_started is among them.
  features?: string[];
  position: number;
  ack: number;
  paused?: string;
  // The open turn of the agent, a continuation or a root turn, and the deliveries that it took: input started a root turn, joined lists
  // the others in the order in which they joined. startedAt is when a continuation started, in milliseconds: it takes only deliveries
  // typed after that (see joinAtReply in journal.ts).
  continuation?: { id: string; parent: string; joined: string[]; startedAt?: number };
  turn?: { id?: string; input?: string; joined: string[] };
  requests: string[];
};

const eventLimit = 1024 * 1024;

// Count the JSON representation, including escapes, rather than the size
// of the input string. A cut between surrogate halves would corrupt text.
function prefix(text: string, n: number) {
  if (text.length <= n) return text;
  const last = text.charCodeAt(n - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? n - 1 : n);
}

const displayFields = new Set([
  'text',
  'name',
  'title',
  'toolName',
  'inputPreview',
  'description',
  'header',
  'question',
  'label',
]);

function fitEvent(body: RuntimeEventBody, budget: number) {
  const marked = { ...body, truncated: true, displayTruncated: true, metadataTruncated: undefined as true | undefined };
  // Apply a shared prefix limit so one long preview cannot erase every
  // other field. The original source and its replay digest stay intact.
  let metadata = false;
  function encode(limit: number) {
    return JSON.stringify(marked, function (key, value) {
      // Delivery IDs have a separate admission budget and must survive even
      // when an unrelated native identifier exhausts the metadata budget.
      if (
        key === 'deliveries' ||
        key === 'replyCursor' ||
        key === 'joined' ||
        key === 'input' ||
        this === marked.deliveries ||
        ('joined' in marked && this === marked.joined)
      )
        return value;
      if (Array.isArray(value) && (metadata || key === 'questions' || key === 'options' || key === 'decisions'))
        return value.length > limit ? value.slice(0, limit) : value;
      if (typeof value === 'string' && (metadata || displayFields.has(key))) return prefix(value, limit);
      return value;
    });
  }
  let low = 0,
    high = budget;
  let best = encode(0);
  // Even removing every display field may not suffice for an oversized
  // identifier or list of IDs. Make that distinction explicit so a reader
  // cannot mistake an abbreviated reference for a complete one.
  if (Buffer.byteLength(best) > budget) {
    metadata = true;
    marked.metadataTruncated = true;
    low = 16; // All event discriminants and status values fit unchanged.
    best = encode(low);
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = encode(mid);
    if (Buffer.byteLength(candidate) <= budget) {
      low = mid;
      best = candidate;
    } else high = mid - 1;
  }
  return best;
}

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
      // Exclusive locking retains the rollback journal. SQLite clears its header
      // and syncs it at commit. A process kill tests OS visibility, not power loss.
      db.exec(
        'pragma busy_timeout=0; pragma locking_mode=exclusive; pragma journal_mode=delete; pragma synchronous=extra; begin exclusive; commit',
      );
      if (create) {
        this.tx(() => {
          db.exec(`
            create table confirmation(seq integer not null);
            insert into confirmation values(0);
            create table metadata(stream text primary key,journal text,address text,machine text);
            create table processes(process text primary key,operation text unique,record text not null);
            create table deliveries(process text,input text,status text,primary key(process,input));
            create table sources(log text,position integer,identity text,digest text,turn text,primary key(log,position));
            create index by_identity on sources(identity);
            create table events(seq integer primary key autoincrement,process text,at integer,body text);
          `);
          db.prepare('insert into metadata(stream,address,machine) values(?,?,?)').run(
            randomUUID(),
            scope.address ?? null,
            scope.machine ?? null,
          );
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
      const owner = db.prepare('select * from metadata').get();
      if (
        (scope.address !== undefined && scope.address !== owner?.address) ||
        (scope.machine !== undefined && scope.machine !== owner?.machine)
      )
        throw Error('runtime.db owner identity changed; verify and rebind explicitly');
      const stream = owner?.stream;
      if (typeof stream !== 'string' || !stream) throw Error('invalid runtime.db');
      this.stream = stream;
      // Up to ad87d5b the runtime matched deliveries to turns by the markers of herdr, and kept the native inputs that it had matched
      // (native_inputs) and the replies that waited for the boundary of their turn (pending_replies). Every machine has opened its
      // runtime.db with a release that settled them since, and no control plane reads what they stood for any more.
      db.exec('drop table if exists pending_replies; drop table if exists native_inputs');
      // The cutover from the polled runtime of 6A kept its stage here: the frozen plan, the sources and the receipt of the import. The
      // cutover is done on every machine and nothing reads it any more (see docs/releases.md, 「最早能更新上来的发布版」).
      db.exec('drop table if exists cutover');
      db.exec("update deliveries set status='unknown' where status='sending'");
      // A client up to 8ea1a12 did not save the claims of its processes. Each of these had asked for one, and those whose stream it was
      // about to close (closePending) had given it up before.
      db.exec(`
        update processes set record=json_set(record,'$.claim',json(iif(json_type(record,'$.closePending') is null,'true','false')))
        where json_extract(record,'$.state') in ('claiming','claimed','live','cleanup') and json_type(record,'$.claim') is null
      `);
      // The events are kept forever, and exitReason looks for the end of single processes among them.
      db.exec("create index if not exists exits on events(process) where json_extract(body,'$.type')='exited'");
    } catch (error) {
      db.close();
      if (error.errcode === 5 || error.errcode === 6)
        throw Error('机器「' + scope.machine + '」的运行库正被占用，请检查是否有另一个客户端在运行');
      throw error;
    }
  }
  // A migration must prove which previous owner the operator meant to replace.
  rebind(previous: Owner | null, next: Owner) {
    this.tx(() => {
      const result = this.db
        .prepare('update metadata set address=?,machine=? where address is ? and machine is ?')
        .run(next.address, next.machine, previous?.address ?? null, previous?.machine ?? null);
      if (result.changes !== 1) throw Error('runtime.db owner identity mismatch');
    });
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
  // The processes that the runtime still has something to do for: those that are not over, and those that are but whose last records herdr
  // does not know to be read, or whose agent may still be claimed.
  records(): Registration[] {
    return this.db
      .prepare(
        `select record from processes where json_extract(record,'$.state') not in ('failed','exited')
        or json_extract(record,'$.ack') < json_extract(record,'$.position') or json_extract(record,'$.claim')`,
      )
      .all()
      .map((r) => JSON.parse(String(r.record)));
  }
  get(key: 'process' | 'operation', id: string): Registration | undefined {
    const row = this.db.prepare('select record from processes where ' + key + '=?').get(id);
    return row && JSON.parse(String(row.record));
  }
  // The processes whose pane had one of names, the oldest first: the one that the runtime started under it, and each takeover of its pane. A
  // takeover that failed left the agent as it was and does not count.
  processesOf(names: string[]): Registration[] {
    const among = (key: string) => `json_extract(record,'$.${key}') in (select value from json_each(?))`;
    const list = JSON.stringify(names);
    return this.db
      .prepare(
        `select record from processes
        where ${among('name')} or ${among('paneName')} and json_extract(record,'$.state')<>'failed'
        order by rowid`,
      )
      .all(list, list)
      .map((row) => JSON.parse(String(row.record)));
  }
  // The later processes on the conversation of p, the oldest first, whoever asked for them. A takeover or start that failed left the agent
  // as it was and does not count.
  successorsOf(p: Registration): Registration[] {
    return this.db
      .prepare(
        `select record from processes
        where rowid > (select rowid from processes where process=?) and json_extract(record,'$.kind')=?
        and json_extract(record,'$.session')=? and json_extract(record,'$.state')<>'failed'
        order by rowid`,
      )
      .all(p.process, p.kind, p.session ?? null)
      .map((row) => JSON.parse(String(row.record)));
  }
  // Why process ended, as its exited event says (see RuntimeEventBody); undefined when it has none or did not say.
  exitReason(process: string) {
    const row = this.db
      .prepare(
        `select json_extract(body,'$.reason') as reason from events
        where process=? and json_extract(body,'$.type')='exited' order by seq desc limit 1`,
      )
      .get(process);
    return row?.reason ?? undefined;
  }
  save(p: Registration) {
    this.db
      .prepare(
        'insert into processes values(?,?,?) on conflict(process) do update set operation=excluded.operation, record=excluded.record',
      )
      .run(p.process, p.operation, JSON.stringify(p));
  }
  append(p: Registration, body: RuntimeEventBody) {
    const at = Date.now();
    let json = JSON.stringify(body);
    const bytes = Buffer.byteLength(json);
    // read() adds three fields. Only near the limit do we need the exact
    // next AUTOINCREMENT value, protected by this same write transaction.
    const overhead = (seq: number) =>
      Buffer.byteLength(JSON.stringify({ process: p.process, at, cursor: this.stream + ':' + seq })) - 1;
    if (bytes + overhead(Number.MAX_SAFE_INTEGER) > eventLimit) {
      const seq = Number(this.db.prepare("select seq from sqlite_sequence where name='events'").get()?.seq ?? 0) + 1;
      const budget = eventLimit - overhead(seq);
      if (bytes > budget) json = fitEvent(body, budget);
    }
    return this.db.prepare('insert into events(process,at,body) values(?,?,?)').run(p.process, at, json)
      .lastInsertRowid;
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
