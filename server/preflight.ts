import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { agentKinds } from '../machines/contracts.ts';
import type { Kind } from '../machines/contracts.ts';
import { unopened, assess, sourceInstances, reportEvidence, unverifiedMessage } from '../runtimes/herdr/preflight.ts';
import type { Report } from '../runtimes/herdr/preflight.ts';
import { consumerOf } from '../topics/api-runs.ts';
import { runIdOf } from '../schedules/schedules.ts';
import { refuseOlderState } from './migration.ts';
import type { State } from './storage.ts';

// Check a frozen copy without constructing any store. Store constructors create
// tables and some recover unfinished work, which would destroy evidence.
export function checkSnapshot(dir: string, reports: Report[], mode: 'preflight' | 'plan' | 'seal' = 'preflight') {
  refuseOlderState(dir);
  const json = fs.readFileSync(path.join(dir, 'state.json'));
  const state: State = JSON.parse(json.toString());
  const file = path.join(dir, 'tasks.db');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('begin');
    const blockers: string[] = [];
    const disabled: { machine: string; kind: Kind }[] = [];
    const machines = new Set(state.machines.map((m) => m.id));
    const byMachine = new Map<string, Report>();
    for (const { machine, session, info } of reports) {
      if (!machines.has(machine) || byMachine.has(machine) || !session) blockers.push('report:' + machine);
      const checked = assess(machine, session, info, mode === 'seal');
      if (mode === 'seal') {
        checked.missing = checked.missing.filter((key) => key !== 'ready');
        for (const kind of checked.progressOnly) checked.kinds[kind].push('complete');
      }
      byMachine.set(machine, checked);
    }
    checkIdle(state, db, blockers);
    const historicalRuntime = db
      .prepare(
        `select machine,sum(processes) processes,sum(events) events from (
      select machine,count(*) processes,0 events from runtime_processes where state='exited' group by machine
      union all select machine,0,count(*) from runtime_events group by machine
    ) group by machine order by machine`,
      )
      .all()
      .filter((row) => !machines.has(String(row.machine)))
      .map(({ machine, processes, events }) => ({ machine, processes, events }));
    const historicalCursors = db
      .prepare('select machine,cursor from session_runtime_cursors order by machine')
      .all()
      .filter((row) => !machines.has(String(row.machine)))
      .map(({ machine, cursor }) => ({ machine, cursor }));
    const inventory = checkMachines(db, machines, byMachine, blockers, disabled, mode);
    const digest = snapshotDigest(json, db);
    return {
      allowed: !blockers.length,
      hasUnverified: inventory.some((row) => !!row.unverified),
      blockers,
      disabled,
      inventory,
      historicalCursors,
      historicalRuntime,
      digest,
    };
  } finally {
    db.close();
  }
}

function checkIdle(state: State, db: DatabaseSync, blockers: string[]) {
  if (
    state.topics.some((t) => t.state === 'starting') ||
    state.asks.some((a) => a.state === 'starting' || a.unanswered.length || a.releasing) ||
    state.schedules.some((s) => s.active || s.releasing?.length)
  )
    blockers.push('starting or active');
  if (state.residentSessions.some(({ resident: r }) => r.handoffInput || r.handingOff || r.handoffRequestedAt != null))
    blockers.push('handoff');
  const currentMachines = JSON.stringify(state.machines.map((m) => m.id));
  function blockIf(name: string, sql: string, ...params: string[]) {
    if (db.prepare(sql + ' limit 1').get(...params)) blockers.push(name);
  }
  blockIf(
    'session',
    `select 1 from sessions where closing or json_extract(data,'$.starting') or json_extract(data,'$.inTurn')
or json_array_length(data,'$.requests') or json_extract(data,'$.suspending') or json_extract(data,'$.renewing')
or json_extract(data,'$.renew') is not null`,
  );
  blockIf('input', "select 1 from session_inputs where state in ('current','delivering')");
  blockIf('send', "select 1 from deliveries where state='sending'");
  checkRemovedWork(db, currentMachines, blockers);
  // Keep the ordinary delivery blocker for current machines and orphaned keys.
  blockIf(
    'delivery',
    `select 1 from runtime_deliveries d left join runtime_processes p using(process)
where p.process is null or (p.machine in (select value from json_each(?)) and ${unsettledDelivery})`,
    currentMachines,
  );
  blockIf(
    'owner',
    `select 1 from sessions s left join runtime_processes p using(process)
where s.machine in (select value from json_each(?)) and s.process is not null and (s.closed_at is not null or p.process is null or p.machine!=s.machine or p.state!='live')`,
    currentMachines,
  );
  blockIf(
    'reply',
    `select 1 from session_replies r left join session_consumer_cursors c using(consumer)
where r.seq>coalesce(c.seq,0)`,
  );
  const hasRuns = !!db.prepare("select 1 from sqlite_schema where name='api_runs'").get();
  if (pendingSubscriber(state, db, hasRuns)) blockers.push('subscriber');
  if (hasRuns) blockIf('api_runs', "select 1 from api_runs where state in ('starting','running') or releasing=1");
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Before Sessions.consume, runs kept their own cursor and left subscriptions
// behind. Only the run's own reader can be retired. Never acknowledge an event
// here: other subscribers and explicit session_replies still need it.
function pendingSubscriber(state: State, db: DatabaseSync, hasRuns: boolean) {
  const unread = db.prepare(`select s.session,s.consumer,c.seq,h.closed_at,h.process,h.closing,h.machine,
    json_extract(h.data,'$.spec.labels.plugin') plugin,
    json_extract(h.data,'$.spec.labels.run') run,
    json_extract(h.data,'$.spec.labels.schedule') schedule
    from session_subscriptions s left join sessions h on h.id=s.session
    left join session_consumer_cursors c using(consumer)
    where exists (select 1 from session_events e where e.session=s.session and e.retells is null
      and e.seq>s.from_seq and e.seq>coalesce(c.seq,0) and e.type in (select value from json_each(s.types)))`);
  const finishedSchedule = db.prepare(`select 1 from session_inputs i where i.session=? and i.id=?
    and i.state in ('done','failed') and exists (
      select 1 from session_events e where e.session=i.session and e.type='closed' and e.retells is null)`);
  let finishedApi: StatementSync | undefined;
  for (const row of unread.iterate()) {
    if (row.seq !== null || row.closed_at === null || row.process !== null || row.closing !== 0) return true;
    const { plugin, run, schedule, consumer } = row;
    if (typeof run !== 'string') return true;
    if (plugin === 'api-run') {
      if (!hasRuns || !uuid.test(run) || consumer !== consumerOf(run)) return true;
      finishedApi ??= db.prepare(`select 1 from api_runs where id=? and session=? and machine_id=?
        and state in ('done','failed') and ended_at is not null and releasing=0`);
      if (!finishedApi.get(run, row.session, row.machine)) return true;
      continue;
    }
    if (plugin !== 'schedule' || typeof schedule !== 'string' || !uuid.test(schedule)) return true;
    const n = Number(run);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== run || consumer !== runIdOf({ id: schedule }, n))
      return true;
    // Deleted schedules leave no record, and runs is a bounded history. The
    // session retains both the run's exact input and its final close event.
    if (!finishedSchedule.get(row.session, consumer)) return true;
    const owner = state.schedules.find((s) => s.id === schedule);
    if (!owner) continue;
    if (
      owner.mode !== 'run' ||
      !Number.isSafeInteger(owner.count) ||
      n > owner.count ||
      owner.active?.n === n ||
      owner.releasing?.some((r) => r.n === n)
    )
      return true;
    const retained = owner.runs.find((r) => r.n === n);
    if (retained && (retained.endedAt == null || !['done', 'failed'].includes(retained.outcome))) return true;
  }
  return false;
}

// Only settled delivery keys can be archived. Removing a machine does not
// close sessions or prove that the last input reached its process.
const unsettledDelivery = "d.state not in ('delivered','unknown')";
function checkRemovedWork(db: DatabaseSync, currentMachines: string, blockers: string[]) {
  const sessions = db
    .prepare(
      `select machine,id,closing from sessions
    where (closed_at is null or closing=1) and machine not in (select value from json_each(?))
    order by machine,id`,
    )
    .all(currentMachines);
  for (const s of sessions) blockers.push(`removed:${s.machine}:session:${s.id}:${s.closing ? 'closing' : 'open'}`);

  // Report every owner of a shared process and retain the process ID even
  // when there is no longer a session to identify it. Process IDs are global
  // primary keys, so even inconsistent machine assignments remain diagnosable.
  const work = db
    .prepare(
      `with removed as (
    select machine,process,state from runtime_processes where machine not in (select value from json_each(?))
  ), unfinished as (
    select machine,process,state,null as input from removed where state!='exited'
    union all
    select p.machine,p.process,d.state,d.input from removed p join runtime_deliveries d using(process)
    where ${unsettledDelivery}
  )
  select w.*,s.id as session from unfinished w left join sessions s using(process)
  order by w.machine,w.process,w.input,s.id`,
    )
    .all(currentMachines);
  for (const row of work) {
    const item = row.input === null ? `process:${row.process}` : `delivery:${row.process}:${row.input}`;
    const owner = row.session === null ? '' : `:session:${row.session}`;
    blockers.push(`removed:${row.machine}:${item}:${row.state}${owner}`);
  }
}

// Historical processes still carry delivery keys. A missing integration can
// only be disabled independently if no record of that kind has to move.
function checkMachines(
  db: DatabaseSync,
  machines: Set<string>,
  byMachine: Map<string, Report>,
  blockers: string[],
  disabled: { machine: string; kind: Kind }[],
  mode: 'preflight' | 'plan' | 'seal',
) {
  const processes = db
    .prepare(
      `select p.machine,p.process,p.state,p.ref,json_extract(p.data,'$.kind') kind,
json_extract(p.data,'$.resume') resume,json_array_length(p.data,'$.requests') requests,json_extract(p.data,'$.turn') turn,
(select coalesce(json_extract(s.data,'$.spec.title'),s.id) from sessions s where s.process=p.process and s.machine=p.machine) title,
(select count(*) from sessions s where s.process=p.process and s.machine=p.machine) owners
from runtime_processes p where p.machine in (select value from json_each(?))`,
    )
    .all(JSON.stringify([...machines]));
  for (const p of processes) {
    if (!agentKinds.some((k) => k === p.kind)) blockers.push('unclassified:' + p.process);
    if (p.state !== 'exited' && (p.state !== 'live' || !p.ref || p.owners !== 1 || p.requests !== 0 || p.turn !== null))
      blockers.push('process:' + p.process);
  }
  return Array.from(machines, (machine) => {
    const report = byMachine.get(machine);
    const rows = processes.filter((p) => p.machine === machine);
    const sources = new Map<string, string>();
    const unmatched: string[] = [];
    for (const p of rows) {
      if (p.state !== 'live') continue;
      const instances = report && typeof p.resume === 'string' ? sourceInstances(report, String(p.kind), p.resume) : [];
      if (!instances.length) unmatched.push(String(p.process));
      else if (instances.length > 1 || sources.has(instances[0])) blockers.push('source:' + p.process);
      else sources.set(instances[0], String(p.process));
    }
    const cursor = db.prepare('select cursor from session_runtime_cursors where machine=?').get(machine)?.cursor ?? '0';
    const max = db.prepare('select coalesce(max(seq),0) seq from runtime_events where machine=?').get(machine)!.seq;
    if (!/^\d+$/.test(String(cursor)) || !Number.isSafeInteger(Number(cursor)) || Number(cursor) < Number(max))
      blockers.push('cursor:' + machine);
    for (const kind of agentKinds) {
      // Global readiness also covers unsupported integrations on this platform.
      // Keep it in the report, but only gate on shared capabilities and this kind.
      if (!report || report.missing.some((key) => key !== 'ready') || report.kinds[kind].length) {
        if (mode === 'plan' || (mode === 'seal' && !report)) continue;
        if (mode === 'seal' && rows.every((p) => p.state === 'exited') && report && unopened(report.info)) continue;
        if (rows.some((p) => p.kind === kind)) blockers.push(machine + ':' + kind);
        else disabled.push({ machine, kind });
      }
    }
    const deliveries = db
      .prepare('select count(*) n from runtime_deliveries join runtime_processes using(process) where machine=?')
      .get(machine)!.n;
    const uncheckedStreams = report?.uncheckedStreams ?? [];
    const declarationOnly = report?.declarationOnly ?? [];
    const evidence = report ? createHash('sha256').update(reportEvidence(report)).digest('hex') : null;
    return {
      machine,
      session: report?.session,
      evidence,
      sessions: rows
        .filter((p) => p.state === 'live')
        .map(({ process, title }) => ({ process, title: title ?? process })),
      sources: Object.fromEntries(sources),
      registered: report?.registered ?? [],
      unmatched: unmatched.sort(),
      uncheckedStreams,
      declarationOnly,
      unverified: unverifiedMessage(uncheckedStreams, declarationOnly, unmatched),
      cursor,
      max,
      processes: rows.length,
      deliveries,
    };
  });
}

// Hash the same read transaction as the inventory. Page placement and WAL
// checkpoints can change even when no application record has changed.
function snapshotDigest(json: Buffer, db: DatabaseSync) {
  const digest = createHash('sha256').update(json);
  for (const row of db.prepare('select type,name,sql from sqlite_schema order by type,name').iterate()) {
    digest.update(JSON.stringify(row));
    if (row.type !== 'table') continue;
    const table = '"' + String(row.name).replaceAll('"', '""') + '"';
    const records = db.prepare('select rowid,* from ' + table + ' order by rowid');
    records.setReadBigInts(true);
    records.setReturnArrays(true);
    for (const record of records.iterate())
      digest.update(JSON.stringify(record, (_, v) => (typeof v === 'bigint' ? { integer: String(v) } : v)));
  }
  return digest.digest('hex');
}
