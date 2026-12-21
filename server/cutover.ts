import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { position } from '../machines/agent-runtime.ts';
import { digest } from '../machines/cutover.ts';
import type { Plan, Receipt, ImportKey } from '../machines/cutover.ts';
import type { Frozen } from '../runtimes/herdr/cutover.ts';
import { assess } from '../runtimes/herdr/preflight.ts';
import { checkSnapshot } from './preflight.ts';
import { inspection, refuseOlderState } from './migration.ts';

const sealName = 'runtime-seal.json';
function plans(dir: string, batch: string, reports?: Frozen[]) {
  const checks = checkSnapshot(
    dir,
    (reports ?? []).map((r) => assess(r.machine, r.session, r.info)),
    reports ? 'seal' : 'plan',
  );
  if (!checks.allowed) throw Error('6A 尚未满足迁移条件：' + checks.blockers.join(', '));
  const db = new DatabaseSync(path.join(dir, 'tasks.db'), { readOnly: true });
  try {
    const plans: Plan[] = [];
    for (const { machine, processes, sessions } of checks.inventory) {
      if (!processes) continue;
      const rows = db.prepare(`select * from runtime_processes where machine=? order by process`).all(machine);
      plans.push({
        batch,
        machine,
        snapshot: checks.digest,
        processes: rows.map(({ process, ref, state, exited_at, data }) => ({
          ...JSON.parse(String(data)),
          ...(state === 'live' && { title: sessions.find((s) => s.process === process)!.title }),
          process,
          ref,
          state,
          exitedAt: exited_at,
        })),
        deliveries: db
          .prepare(
            'select process,input,d.state from runtime_deliveries d join runtime_processes using(process) where machine=? order by process,input',
          )
          .all(machine)
          .map((row) => ({ ...row })) as Plan['deliveries'],
      });
    }
    return { plans, checks };
  } finally {
    db.close();
  }
}
export function prepare(dir: string) {
  return plans(dir, randomUUID()).plans;
}

// Keep the revocation beside the control directory so restoring the 6A
// backup cannot make an already cancelled seal usable again.
function revocation(dir: string, batch: string) {
  return path.join(path.dirname(path.resolve(dir)), '.norn-cancelled-' + digest(batch));
}
function checkBatch(dir: string, batch: string) {
  if (fs.existsSync(revocation(dir, batch))) throw Error('迁移批次已撤销，请恢复完整备份并重新生成清单');
}
export function cancel(dir: string, batch: string) {
  const file = path.join(dir, 'tasks.db');
  if (!batch || !fs.existsSync(file)) throw Error('缺少迁移批次或控制面数据库');
  const db = new DatabaseSync(file);
  try {
    db.exec('begin immediate');
    const active =
      db.prepare("select 1 from sqlite_schema where name='runtime_migration'").get() &&
      db.prepare('select batch,paused from runtime_migration').get();
    if (active && !active.paused) throw Error('业务已开放，不能保证无损回滚，请优先向前修复');
    const seal = path.join(dir, sealName);
    if (
      (active && active.batch !== batch) ||
      (fs.existsSync(seal) && JSON.parse(fs.readFileSync(seal, 'utf8')).batch !== batch)
    )
      throw Error('迁移批次不匹配');
    const proof = { cancelled: batch };
    fs.writeFileSync(revocation(dir, batch), JSON.stringify(proof), { mode: 0o600, flush: true });
    db.exec('commit');
    return proof;
  } finally {
    db.close();
  }
}
function verify(dir: string, reports: Frozen[], batch: string) {
  checkBatch(dir, batch);
  const { plans: expected, checks } = plans(dir, batch, reports);
  if (!batch) throw Error('缺少冻结批次');
  const streams = new Set<string>();
  for (const r of reports) {
    if (!expected.some((p) => p.machine === r.machine) || streams.has(r.stream))
      throw Error(r.machine + ' 的机器清单或日志不匹配');
    streams.add(r.stream);
  }
  const imports = expected.map((plan) => {
    const report = reports.find((r) => r.machine === plan.machine);
    if (
      report &&
      (report.key.batch !== batch || report.planDigest !== digest(plan) || !report.key.digest || !report.stream)
    )
      throw Error(plan.machine + ' 冻结摘要不匹配');
    const { cursor, max } = checks.inventory.find((r) => r.machine === plan.machine)!;
    const receipt = {
      batch,
      digest: report?.key.digest ?? digest(plan),
      processes: plan.processes.length,
      deliveries: plan.deliveries.length,
      ...(report && { cursor: report.stream + ':0' }),
    };
    const sessions = plan.processes
      .filter((p) => p.state === 'live')
      .map(({ process, title }) => ({ process, title: title ?? process }));
    return {
      machine: plan.machine,
      cursor,
      max,
      receipt,
      sessions,
      ...(report ? { evidence: digest(report) } : { plan }),
    };
  });
  return { imports, snapshot: checks.digest, batch };
}
export function seal(dir: string, reports: Frozen[], batch = reports[0]?.key.batch ?? randomUUID()) {
  const verified = verify(dir, reports, batch);
  fs.writeFileSync(path.join(dir, sealName), JSON.stringify({ ...verified, reports }), {
    mode: 0o600,
    flag: 'wx',
    flush: true,
  });
  return verified;
}

function startup(dir: string) {
  const file = path.join(dir, 'tasks.db');
  if (!fs.existsSync(file) && fs.existsSync(path.join(dir, sealName)))
    throw Error('封存目录缺少 tasks.db，请核对完整备份');
  if (fs.existsSync(file)) {
    const db = inspection(file);
    try {
      const table = (name: string) => db.prepare("select 1 from sqlite_schema where type='table' and name=?").get(name);
      if (!table('runtime_migration') && fs.existsSync(path.join(dir, sealName))) {
        const { reports, ...saved } = JSON.parse(fs.readFileSync(path.join(dir, sealName), 'utf8'));
        const fresh = verify(dir, reports, saved.batch);
        if (!isDeepStrictEqual(saved, fresh)) throw Error('6A 冻结摘要不匹配');
        return fresh;
      }
      if (!table('runtime_migration') && table('runtime_processes') && table('sessions')) {
        const inventory = fs.existsSync(path.join(dir, 'state.json')) ? prepare(dir) : [];
        if (inventory.length || db.prepare('select 1 from sessions limit 1').get())
          throw Error('请先在 6A 停发预检，再用 6B-4 工具冻结并封存状态目录');
      }
    } finally {
      db.close();
    }
  }
  refuseOlderState(dir, true);
}

// The marker and the evidence for each pending import share the very first
// transaction. After that, never rebuild a plan from a changing state directory.
export class Cutover {
  readonly db: DatabaseSync;
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
    const initial = startup(dir);
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, 'tasks.db'));
    try {
      this.tx(() => {
        this.db
          .exec(`create table if not exists runtime_migration(batch text primary key,snapshot text,paused integer,complete integer);
 create table if not exists runtime_imports(machine text primary key,old_cursor text,old_max integer,receipt text,plan text,sessions text,confirmed integer default 0,error text)`);
        const batch = initial?.batch ?? this.db.prepare('select batch from runtime_migration').get()?.batch;
        if (batch) checkBatch(dir, String(batch));
        if (!initial) return;
        this.db.prepare('insert into runtime_migration values(?,?,1,0)').run(initial.batch, initial.snapshot);
        for (const item of initial.imports)
          this.db
            .prepare(
              'insert into runtime_imports(machine,old_cursor,old_max,receipt,plan,sessions) values(?,?,?,?,?,?)',
            )
            .run(
              item.machine,
              item.cursor,
              item.max,
              JSON.stringify(item.receipt),
              'plan' in item ? JSON.stringify(item.plan) : null,
              JSON.stringify(item.sessions),
            );
        this.db.exec('create table runtime_import_cursors(machine text primary key,cursor text not null)');
        this.finish();
      });
    } catch (e) {
      this.close();
      throw e;
    }
  }
  private tx(work: () => void) {
    this.db.exec('begin immediate');
    try {
      work();
      this.db.exec('commit');
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }
  private finish() {
    if (this.db.prepare('select 1 from runtime_imports where confirmed=0').get()) return;
    this.db.exec(`
      delete from session_runtime_cursors;
      insert into session_runtime_cursors select * from runtime_import_cursors;
      drop table runtime_import_cursors;
      drop table runtime_events;
      drop table runtime_deliveries;
      drop table runtime_processes;
      update runtime_migration set complete=1`);
  }
  get paused() {
    return !!this.db.prepare('select paused from runtime_migration').get()?.paused;
  }
  activate() {
    this.tx(() => {
      const batch = this.status().batch;
      if (batch) checkBatch(this.dir, String(batch));
      this.db.exec('update runtime_migration set paused=0');
    });
  }
  waiting(machine: string) {
    return this.db.prepare('select error from runtime_imports where machine=? and confirmed=0').get(machine);
  }
  pending(machine: string): ImportKey | undefined {
    const row = this.db
      .prepare('select receipt,plan from runtime_imports where machine=? and confirmed=0')
      .get(machine);
    if (!row) return;
    const { batch, digest } = JSON.parse(String(row.receipt));
    return { batch, digest, ...(row.plan ? { plan: JSON.parse(String(row.plan)) } : {}) };
  }
  reject(machine: string, reason: string) {
    this.db.prepare('update runtime_imports set error=? where machine=? and confirmed=0').run(reason, machine);
  }
  confirm(machine: string, receipt: Receipt) {
    this.tx(() => {
      const row = this.db
        .prepare('select receipt,confirmed,sessions from runtime_imports where machine=?')
        .get(machine);
      const expected = row && JSON.parse(String(row.receipt));
      const { issues, ...base } = receipt;
      if (
        !row ||
        !Array.isArray(issues) ||
        issues.some(
          (i) =>
            !i?.message || !JSON.parse(String(row.sessions)).some((s: { process: string }) => s.process === i.process),
        ) ||
        position(receipt.cursor).seq !== 0 ||
        !isDeepStrictEqual({ cursor: receipt.cursor, ...expected }, row.confirmed ? receipt : base)
      )
        throw Error('机器导入凭证不匹配');
      if (row.confirmed) return;
      this.db.prepare('insert into runtime_import_cursors(machine,cursor) values(?,?)').run(machine, receipt.cursor);
      this.db
        .prepare('update runtime_imports set confirmed=1,error=null,receipt=?,plan=null where machine=?')
        .run(JSON.stringify(receipt), machine);
      this.finish();
    });
  }
  status() {
    const batch = this.db.prepare('select * from runtime_migration').get();
    return {
      batch: batch?.batch,
      snapshot: batch?.snapshot,
      paused: this.paused,
      complete: !batch || !!batch.complete,
      machines: this.db
        .prepare('select * from runtime_imports order by machine')
        .all()
        .map((r) => ({
          machine: r.machine,
          state: r.confirmed ? '已导入' : r.error ? '导入失败' : '待导入',
          error: r.error,
          sessions: JSON.parse(String(r.sessions)),
          deferred: !!r.plan,
          oldCursor: r.old_cursor,
          oldMax: r.old_max,
          ...JSON.parse(String(r.receipt)),
        })),
    };
  }
  close() {
    this.db.close();
  }
}
