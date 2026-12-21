import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { digest } from '../../machines/cutover.ts';
import type { ImportKey, LegacyProcess, Plan, Receipt } from '../../machines/cutover.ts';
import { findTranscript, isPlainSessionId } from '../../machines/transcript.ts';
import { isRecord } from '../../store/core.ts';
import { agentState } from './mapping.ts';
import type { HerdrAgent } from './mapping.ts';
import { assess, unopened } from './preflight.ts';
import { askHerdr, herdrSocket } from './relay.ts';
import { databasePath, RuntimeStore } from './runtime-store.ts';
import type { Registration, Scope } from './runtime-store.ts';

type Options = Scope & { env: NodeJS.ProcessEnv };
type Source = { terminal: string; file: string; bytes: number; instance: string; log?: string; binding?: object };
type Stage = {
  plan: Plan;
  server: string;
  sources: Record<string, Source>;
  journal?: string | null;
  receipt?: Receipt;
  closing?: boolean;
  closed?: boolean;
};
export type Frozen = {
  machine: string;
  session: string;
  info: unknown;
  planDigest: string;
  key: ImportKey;
  stream: string;
};

function api(options: Options) {
  return async (method: string, params: object = {}) => {
    const id = randomUUID();
    const answer = await askHerdr(herdrSocket(options.session, options.env), { method, params, id }, 12000);
    if (!isRecord(answer) || answer.id !== id) throw Error(method + ' 响应无效');
    if (isRecord(answer.error)) throw Error(method + ' ' + answer.error.code);
    if (!isRecord(answer.result)) throw Error(method + ' 响应无效');
    return answer.result;
  };
}
type Call = ReturnType<typeof api>;

async function stream(call: Call, method: string, params: object) {
  const result = await call(method, params);
  if (result.type !== 'agent_events' || !isRecord(result.stream)) throw Error(method + ' 响应无效');
  return result.stream;
}
async function info(call: Call) {
  const { info } = await call('agent.events.info');
  if (!isRecord(info) || !info.server_instance || !isRecord(info.journal)) throw Error('无法核对 Herdr 服务身份');
  return info;
}
function save(store: RuntimeStore, stage: Stage) {
  store.db.prepare('insert or replace into cutover values(1,?)').run(JSON.stringify(stage));
}
function load(store: RuntimeStore): Stage | undefined {
  const row = store.db.prepare('select data from cutover where id=1').get();
  return row && JSON.parse(String(row.data));
}
function problem(p: LegacyProcess, reason: string): never {
  throw Error('进程 ' + p.process + ' 无法导入，' + reason + '。请核对终端和冻结记录');
}
async function observe(call: Call, env: NodeJS.ProcessEnv, plan: Plan, previous?: Stage) {
  const { snapshot } = await call('session.snapshot');
  if (!isRecord(snapshot) || !Array.isArray(snapshot.agents)) throw Error('无法核对 Herdr 终端');
  const sources: Record<string, Source> = Object.create(null);
  const terminals = new Set<string>();
  for (const p of plan.processes) {
    if (p.state === 'exited') continue;
    const raw = snapshot.agents.filter((a) => a.pane_id === p.ref);
    if (raw.length !== 1 || !raw[0].terminal_id) problem(p, '原终端不存在或不唯一');
    const a = agentState(raw[0] as HerdrAgent),
      terminal = raw[0].terminal_id;
    const old = previous?.sources[p.process];
    if (
      terminals.has(terminal) ||
      !a.claimed ||
      a.kind !== p.kind ||
      !a.session ||
      !isPlainSessionId(a.session) ||
      a.session !== p.resume ||
      (old && old.terminal !== terminal)
    )
      problem(p, '实例、对话或认领已变化');
    terminals.add(terminal);
    if (!['idle', 'done'].includes(a.status) || a.requestIds.length || raw[0].launch_pending)
      problem(p, '终端尚未空闲');
    if (
      a.stateSeq !== p.lastStateSeq ||
      (a.replySeq ?? 0) !== p.replySeq ||
      (a.toolCallSeq ?? 0) !== (p.toolCallSeq ?? 0)
    )
      problem(p, '6A 最后观察位置已变化');
    const path = await findTranscript(env, p.kind, a.session, p.cwd);
    if (!path) problem(p, '无法定位对话文件');
    const stat = fs.statSync(path, { bigint: true });
    const file = digest([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String));
    if (old && old.file !== file) problem(p, '对话文件或来源位置已变化');
    sources[p.process] = old ?? { terminal, file, bytes: Number(stat.size), instance: randomUUID() };
  }
  return sources;
}

// Herdr commits an open before its reply. Save the instance and reader first so
// retry finds that exact log even if the process dies between these two commits.
async function checkLogs(store: RuntimeStore, stage: Stage, options: Options, initial: boolean) {
  const call = api(options);
  const { plan, sources } = stage;
  const before = await info(call);
  if (before.server_instance !== stage.server || (stage.journal && before.log_id !== stage.journal))
    throw Error('Herdr 服务或日志身份已变化');
  await observe(call, options.env, plan, stage);
  for (const p of plan.processes) {
    if (p.state !== 'live') continue;
    const source = sources[p.process];
    if (
      !initial &&
      (!isRecord(before.journal) ||
        !Array.isArray(before.journal.streams) ||
        !before.journal.streams.some((row) => row.log_id === source.log))
    )
      problem(p, '冻结的日志不存在');
    try {
      const opened = await stream(call, 'agent.events.open', {
        target: source.terminal,
        instance: source.instance,
        session_id: p.resume,
        reader: store.stream,
        start: 'takeover',
      });
      const b = opened.binding;
      if (
        !isRecord(b) ||
        !opened.log_id ||
        typeof opened.log_id !== 'string' ||
        opened.instance !== source.instance ||
        b.cli !== p.kind ||
        b.session !== p.resume ||
        b.start !== 'takeover'
      )
        throw Error('日志绑定不匹配');
      if (!source.log && initial) {
        source.log = opened.log_id;
        source.binding = b;
        store.tx(() => save(store, stage));
      }
      if (source.log !== opened.log_id || digest(source.binding) !== digest(b)) throw Error('进程实例已变化');
      if (opened.last_seq !== 0 || opened.floor !== 0 || opened.ack !== 0) throw Error('冻结后已有新事件');
    } catch (e) {
      problem(p, e.message);
    }
  }
  for (let attempt = 0; ; attempt++) {
    const current = await info(call);
    if (
      current.server_instance === stage.server &&
      plan.processes.every((p) => p.state === 'exited') &&
      unopened(current) &&
      !stage.journal
    )
      return current;
    if (
      current.server_instance !== stage.server ||
      !isRecord(current.journal) ||
      !current.log_id ||
      current.log_id !== current.journal.journal_id ||
      (stage.journal && stage.journal !== current.log_id)
    )
      throw Error('Herdr 服务或日志身份已变化');
    const report = assess(plan.machine, options.session, current, true);
    const missing = report.missing.filter((key) => key !== 'ready');
    if (missing.length) throw Error('Herdr 缺少 ' + missing.join(', '));
    let waiting: LegacyProcess | undefined;
    for (const p of plan.processes) {
      if (report.kinds[p.kind].length || report.progressOnly.includes(p.kind))
        problem(p, '缺少 ' + p.kind + ' 的读取或结算能力');
      if (p.state !== 'live') continue;
      const s = sources[p.process];
      const list = current.journal.streams;
      const row = Array.isArray(list) && list.find((r) => r.log_id === s.log);
      if (!row || row.recovery === 'retry') {
        waiting = p;
        break;
      }
      if (
        row.paused !== null ||
        row.continuity_verified !== true ||
        row.session_id !== p.resume ||
        row.cli !== p.kind ||
        row.position !== s.bytes
      )
        problem(p, '日志暂停或来源位置已变化');
      const page = await stream(call, 'agent.events', { log_id: s.log, reader: store.stream, after_seq: 0 });
      if (
        page.log_id !== s.log ||
        page.last_seq !== 0 ||
        page.through !== 0 ||
        page.ack !== 0 ||
        page.floor !== 0 ||
        page.continuity_verified !== true ||
        page.paused !== null ||
        page.gap_from_byte != null
      )
        problem(p, '日志不连续或已有新事件');
    }
    if (!waiting) {
      await observe(call, options.env, plan, stage);
      store.journal(String(current.log_id));
      return current;
    }
    if (attempt >= 60) problem(waiting, '日志尚未就绪');
    await delay(200);
  }
}
function key(stage: Stage, stream: string) {
  const { plan, server, sources, journal } = stage;
  return { batch: plan.batch, digest: digest({ plan, server, sources, journal, stream }) };
}
export async function freeze(options: Options, plan: Plan): Promise<Frozen> {
  if (!plan.batch || plan.machine !== options.machine) throw Error('机器或批次不匹配');
  const call = api(options);
  const first = await info(call);
  const sources = await observe(call, options.env, plan);
  const store = new RuntimeStore(options, !fs.existsSync(databasePath(options)));
  try {
    if (store.db.prepare('select 1 from processes').get() || store.db.prepare('select 1 from events').get())
      throw Error('本机已有运行记录');
    store.db.exec('create table if not exists cutover(id integer primary key,data text not null)');
    const stage = load(store) ?? { plan, server: String(first.server_instance), sources };
    if (stage.closing || digest(stage.plan) !== digest(plan) || stage.server !== first.server_instance)
      throw Error('冻结批次或实例冲突');
    store.tx(() => save(store, stage));
    const current = await checkLogs(store, stage, options, true);
    stage.journal = unopened(current) ? null : String(current.log_id);
    store.tx(() => save(store, stage));
    return {
      machine: plan.machine,
      session: options.session,
      info: current,
      planDigest: digest(plan),
      key: key(stage, store.stream),
      stream: store.stream,
    };
  } finally {
    store.db.close();
  }
}
export async function importRuntime(store: RuntimeStore, options: Options, request: ImportKey) {
  const stage = load(store);
  if (
    !stage ||
    stage.closing ||
    stage.journal === undefined ||
    stage.plan.machine !== options.machine ||
    request.batch !== stage.plan.batch ||
    request.digest !== key(stage, store.stream).digest
  )
    throw Error('迁移批次或摘要冲突');
  if (stage.receipt) return stage.receipt;
  await checkLogs(store, stage, options, false);
  const { processes, deliveries } = stage.plan;
  const receipt = {
    batch: request.batch,
    digest: request.digest,
    cursor: store.stream + ':0',
    processes: processes.length,
    deliveries: deliveries.length,
  };
  store.tx(() => {
    if (store.db.prepare('select 1 from processes').get() || store.db.prepare('select 1 from events').get())
      throw Error('本机已有运行记录');
    for (const p of processes) {
      const source = stage.sources[p.process];
      const record: Registration = {
        process: p.process,
        operation: '6A/' + p.process,
        kind: p.kind,
        cwd: p.cwd,
        ref: p.ref ?? undefined,
        attached: p.attached,
        exitedAt: p.exitedAt ?? undefined,
        state: p.state,
        position: 0,
        ack: 0,
        requests: [],
        session: p.resume,
        terminal: source?.terminal,
        log: source?.log,
        binding: source?.binding,
        instance: source?.instance,
      };
      store.save(record);
    }
    const insert = store.db.prepare('insert into deliveries values(?,?,?)');
    for (const d of deliveries) insert.run(d.process, d.input, d.state);
    stage.receipt = receipt;
    save(store, stage);
  });
  return receipt;
}

// Run while the client is stopped. Archive the whole runtime directory before
// restoring the original one. Never use detach: that releases remote answers.
export async function undo(options: Options, batch: string, journalCopy?: string) {
  const store = new RuntimeStore(options);
  try {
    const stage = load(store);
    if (!stage || stage.plan.batch !== batch) throw Error('迁移批次不匹配');
    if (stage.closed) return;
    stage.closing = true;
    store.tx(() => save(store, stage));
    const call = api(options);
    const current = await info(call);
    if (stage.journal && stage.journal !== current.log_id) throw Error('日志身份已变化');
    for (const s of Object.values(stage.sources)) {
      let log = s.log;
      if (!log) {
        if (!journalCopy) throw Error('登记未收到确认，请提供停发后的 Herdr events.db 一致副本');
        const db = new DatabaseSync(journalCopy, { readOnly: true });
        try {
          if (db.prepare('select id from identity').get()?.id !== current.log_id) throw Error('日志副本身份不匹配');
          const row = db
            .prepare('select log from streams join readers using(log) where instance=? and reader=?')
            .get(s.instance, store.stream);
          if (!row) continue;
          log = String(row.log);
        } finally {
          db.close();
        }
      }
      const closed = await stream(call, 'agent.events.close', { log_id: log, instance: s.instance });
      if (closed.log_id !== log || closed.instance !== s.instance || closed.closed !== true)
        throw Error('撤销登记失败 ' + log);
    }
    stage.closed = true;
    store.tx(() => save(store, stage));
  } finally {
    store.db.close();
  }
}
