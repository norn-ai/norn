import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { digest } from '../../machines/cutover.ts';
import type { ImportKey, LegacyProcess, Plan, Receipt, Issue } from '../../machines/cutover.ts';
import { findTranscript, isPlainSessionId } from '../../machines/transcript.ts';
import { isRecord } from '../../store/core.ts';
import { agentState } from './mapping.ts';
import type { HerdrAgent } from './mapping.ts';
import type { AgentState } from './terminal.ts';
import { assess, unopened, transferring } from './preflight.ts';
import { askHerdr, herdrSocket } from './relay.ts';
import { databasePath, RuntimeStore } from './runtime-store.ts';
import type { Registration, Scope } from './runtime-store.ts';

type Options = Scope & { env: NodeJS.ProcessEnv };
type Source = { terminal: string; file: string; bytes: number; instance: string; log?: string; binding?: object };
type Stage = {
  plan: Plan;
  rejected: Record<string, string>;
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

function api(options: Options, remaining = () => 12000) {
  return async (method: string, params: object = {}) => {
    const id = randomUUID();
    const answer = await askHerdr(
      herdrSocket(options.session, options.env),
      { method, params, id },
      Math.min(12000, remaining()),
    ).catch((e) => {
      if (e.code === 'herdr_unreachable' || e.code === 'timed_out')
        throw Error('本机 Herdr 未响应，恢复连接后会自动继续');
      throw e;
    });
    if (isRecord(answer) && isRecord(answer.error) && answer.id === '' && answer.error.code === 'invalid_request')
      throw Error('这台机器的 Herdr 还不支持持久日志，升级后会自动继续');
    if (!isRecord(answer) || answer.id !== id) throw Error(method + ' 响应无效');
    if (isRecord(answer.error)) {
      const code = String(answer.error.code);
      if (
        [
          'instance_conflict',
          'instance_mismatch',
          'unknown_log',
          'unknown_reader',
          'cursor_expired',
          'binding_mismatch',
          'binding_changed',
          'source_changed',
          'invalid_source',
          'invalid_target',
          'cursor_changed',
          'stream_closed',
          'ownership_unverified',
          'agent_not_found',
          'agent_exited',
          'pane_not_found',
          'history_conflict',
          'source_conflict',
          'journal_gap',
          'cursor_not_delivered',
        ].includes(code)
      )
        throw new Changed(code);
      if (['invalid_request', 'unknown_method', 'unsupported'].includes(code))
        throw Error('这台机器的 Herdr 还不支持持久日志，升级后会自动继续');
      throw Error('Herdr 暂时无法读取或写入持久日志（' + code + '），恢复后会自动继续');
    }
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
async function readInfo(call: Call): Promise<Record<string, unknown> & { journal: Record<string, unknown> }> {
  const { info } = await call('agent.events.info');
  if (!isRecord(info) || !isRecord(info.journal)) throw Error('这台机器的 Herdr 还不支持持久日志，升级后会自动继续');
  return { ...info, journal: info.journal };
}
async function info(call: Call) {
  for (let attempt = 0; ; attempt++) {
    const info = await readInfo(call);
    if (
      info.generation === 2 &&
      (info.journal.loading === true || !Array.isArray(info.journal.streams)) &&
      !info.journal.error &&
      attempt < 30
    ) {
      await delay(200);
      continue;
    }
    return info;
  }
}
function save(store: RuntimeStore, stage: Stage) {
  store.db.prepare('insert or replace into cutover values(1,?)').run(JSON.stringify(stage));
}
function load(store: RuntimeStore): Stage | undefined {
  const row = store.db.prepare('select data from cutover where id=1').get();
  return row && JSON.parse(String(row.data));
}
// Only a proven per-process failure can retire a process. A transport or
// storage failure leaves the complete machine batch pending for the next try.
class Changed extends Error {}
function requireJournal(current: Record<string, unknown>, plan: Plan, session: string, allowLoading = false) {
  const journal = current.journal;
  if (!isRecord(journal)) throw Error('无法读取 Herdr 日志状态');
  if (transferring(journal)) throw Error('Herdr 正在交接或交接未完成，恢复后会自动继续');
  // Healthy generation-two snapshots also report the last request error.
  // Only storage faults apply to the whole machine.
  if (
    journal.error &&
    (current.generation !== 2 ||
      !Array.isArray(journal.streams) ||
      [
        'retry_storage',
        'writer_busy',
        'journal_busy',
        'journal_checking',
        'journal_failed',
        'journal_invalid',
        'journal_missing',
        'journal_changed',
      ].includes(String(journal.error)))
  )
    throw Error('Herdr 持久日志暂时不可用（' + journal.error + '），恢复后会自动继续');
  const report = assess(plan.machine, session, current, true);
  const missing = report.missing.filter((k) => k !== 'ready');
  for (const { kind } of plan.processes) {
    if (report.kinds[kind].length || report.progressOnly.includes(kind)) missing.push(kind + ' 轮末结算');
  }
  if (!current.log_id || current.log_id !== journal.journal_id) missing.push('日志标识');
  if (missing.length)
    throw Error(
      '这台机器的 Herdr 还不支持所需的持久日志或集成（' + [...new Set(missing)].join(', ') + '），升级后会自动继续',
    );
  if (!Array.isArray(journal.streams) || journal.loading === true) {
    if (!allowLoading) throw Error('Herdr 持久日志正在加载，完成后会自动继续');
    if (!Array.isArray(journal.streams)) return [];
  }
  return journal.streams;
}
async function agents(call: Call) {
  const { snapshot } = await call('session.snapshot');
  if (!isRecord(snapshot) || !Array.isArray(snapshot.agents)) throw Error('无法核对 Herdr 终端');
  return snapshot.agents;
}
type Agent = HerdrAgent & { terminal_id: string; launch_pending?: boolean };
function identify(list: Agent[], p: LegacyProcess, old?: Source) {
  const matches = list.filter((a) => (old ? a.terminal_id === old.terminal : a.pane_id === p.ref));
  const raw = matches[0];
  if (matches.length !== 1 || !raw.terminal_id) throw new Changed('原终端不存在或不唯一');
  const a = agentState(raw);
  if (!a.claimed || a.kind !== p.kind || !a.session || !isPlainSessionId(a.session) || a.session !== p.resume)
    throw new Changed('进程、对话或认领已变化');
  return { raw, a, terminal: raw.terminal_id, session: a.session };
}
function fileVersion(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
// Hash just the frozen prefix. Appends belong to the durable reader, whereas
// truncation, replacement or a rewrite of the prefix breaks continuity.
async function fingerprint(env: NodeJS.ProcessEnv, p: LegacyProcess, session: string, bytes?: number) {
  const file = await findTranscript(env, p.kind, session, p.cwd);
  if (!file) throw new Changed('找不到原对话文件');
  const fd = await fs.promises.open(file, 'r').catch((e) => {
    if (e.code === 'ENOENT') throw new Changed('原对话文件已不存在');
    throw e;
  });
  try {
    const stat = await fd.stat({ bigint: true });
    const size = bytes ?? Number(stat.size);
    if (stat.size < size) throw new Changed('对话文件被截断');
    const hash = createHash('sha256').update(JSON.stringify([String(stat.dev), String(stat.ino), size]));
    if (size)
      for await (const chunk of fd.createReadStream({ start: 0, end: size - 1, autoClose: false })) hash.update(chunk);
    return { file: hash.digest('hex'), bytes: size, path: file, version: fileVersion(stat) };
  } finally {
    await fd.close();
  }
}
async function openLog(call: Call, store: Pick<RuntimeStore, 'stream'>, p: LegacyProcess, s: Source) {
  const opened = await stream(call, 'agent.events.open', {
    target: s.terminal,
    instance: s.instance,
    session_id: p.resume,
    reader: store.stream,
    start: 'takeover',
  });
  const b = opened.binding;
  if (
    !isRecord(b) ||
    typeof opened.log_id !== 'string' ||
    !opened.log_id ||
    opened.instance !== s.instance ||
    b.cli !== p.kind ||
    b.session !== p.resume ||
    b.start !== 'takeover'
  )
    throw new Changed('日志绑定不匹配');
  if (s.log && (s.log !== opened.log_id || !isDeepStrictEqual(s.binding, b))) throw new Changed('进程实例已变化');
  return { log: opened.log_id, binding: b };
}
function begin(store: RuntimeStore, plan: Plan) {
  store.db.exec('create table if not exists cutover(id integer primary key,data text not null)');
  const previous = load(store);
  if (
    !previous &&
    (store.db.prepare('select 1 from processes').get() || store.db.prepare('select 1 from events').get())
  )
    throw Error('本机已有运行记录');
  const stage: Stage = previous ?? { plan, sources: {}, rejected: {} };
  if (!previous) store.tx(() => save(store, stage));
  if (stage.closing || digest(stage.plan) !== digest(plan)) throw Error('冻结批次或摘要冲突');
  return stage;
}
function failure(p: LegacyProcess, reason: string) {
  return (
    '会话「' + (p.title ?? p.process) + '」迁移时无法确认这个 Agent 仍是原进程（' + reason + '），norn 不再管理它。'
  );
}
export function matchesLegacyPosition(
  p: Pick<LegacyProcess, 'lastStateSeq' | 'replySeq' | 'toolCallSeq'>,
  a: AgentState,
) {
  // Herdr assigns a new state sequence on restore and omits empty event buffers.
  // A 6A poll observes that state but keeps the last sequence for each missing buffer.
  const observedState = Number.isSafeInteger(a.stateSeq) && a.stateSeq > 0 && p.lastStateSeq === a.stateSeq;
  function matches(field: 'replySeq' | 'toolCallSeq', previous: number) {
    if (!Number.isSafeInteger(previous) || previous < 0) return false;
    if (Object.hasOwn(a, field)) return a[field] === previous;
    return previous === 0 || observedState;
  }
  return matches('replySeq', p.replySeq) && matches('toolCallSeq', p.toolCallSeq === undefined ? 0 : p.toolCallSeq);
}
function idleAgent(list: Agent[], p: LegacyProcess, source: Source | undefined, late: boolean) {
  const agent = identify(list, p, source);
  const { raw, a } = agent;
  // Herdr may retain the pane after its foreground CLI has exited.
  if (late && a.status === 'unknown' && !raw.launch_pending) throw new Changed('无法核实终端的前台进程');
  if (!['idle', 'done'].includes(a.status) || a.requestIds.length || raw.launch_pending) throw Error('终端尚未空闲');
  if (!late && !matchesLegacyPosition(p, a)) throw Error('6A 最后观察位置已变化');
  return agent;
}

type Observation = { stateSeq: number; path: string; version: string; position?: number };

function takingOver(paused: unknown) {
  return paused === 'not_sampled' || paused === 'takeover_pending' || paused === 'waiting_for_idle';
}

function sampling(status: Record<string, unknown>) {
  if (status.paused === null && status.recovery == null) return false;
  if (status.recovery === 'retry' && takingOver(status.paused)) return true;
  throw Error('日志不可用（' + status.paused + '）');
}

async function inspectFreeze(
  call: Call,
  reader: string,
  p: LegacyProcess,
  source: Source,
  initial: Observation,
  list: Agent[],
  row: Record<string, unknown> | undefined,
) {
  const { a } = idleAgent(list, p, source, false);
  if (a.ref !== p.ref || a.stateSeq !== initial.stateSeq) throw Error('终端或状态序号已变化');
  const stat = await fs.promises.stat(initial.path, { bigint: true });
  if (fileVersion(stat) !== initial.version) throw Error('对话文件已变化');

  // The published inventory can trail open or the current page by a worker tick.
  // Only an initial absence is expected. Never accept a disappearing stream.
  let waiting = !row;
  if (row) {
    waiting = sampling(row);
    const position = row.position;
    if (
      row.session_id !== p.resume ||
      row.cli !== p.kind ||
      row.continuity_verified !== true ||
      row.gap_from_byte != null ||
      typeof position !== 'number' ||
      !Number.isSafeInteger(position) ||
      position < (initial.position ?? 0) ||
      position > source.bytes ||
      (!waiting && position !== source.bytes)
    )
      throw Error('日志不连续或位置已变化');
    initial.position = position;
  } else if (initial.position !== undefined) throw Error('日志登记已消失');

  const page = await stream(call, 'agent.events', { log_id: source.log, reader, after_seq: 0 });
  if (
    page.log_id !== source.log ||
    page.after_seq !== 0 ||
    !Array.isArray(page.events) ||
    page.events.length ||
    page.through !== 0 ||
    page.last_seq !== 0 ||
    page.floor !== 0 ||
    page.ack !== 0 ||
    page.continuity_verified !== true ||
    page.gap_from_byte != null
  )
    throw Error('冻结期间已有事件或日志不连续');
  return sampling(page) || waiting;
}

async function register(store: RuntimeStore, options: Options, stage: Stage, late: boolean) {
  const { plan, sources } = stage;
  const call = api(options);
  const list = await agents(call);
  const first = await info(call);
  // On a cold journal a failed create may only retry on another open.
  const retryOpen =
    isRecord(first.journal) &&
    first.journal.error === 'retry_storage' &&
    first.generation === 1 &&
    plan.processes.some((p) => p.state === 'live' && !sources[p.process]?.log);
  if (!unopened(first) && !retryOpen) requireJournal(first, plan, options.session);
  const seen = new Set<string>();
  const observations = new Map<string, Observation>();
  for (const p of plan.processes) {
    if (p.state !== 'live' || stage.rejected[p.process]) continue;
    try {
      let source = sources[p.process];
      if (late && source?.log) continue;
      const { a, terminal, session } = idleAgent(list, p, source, late);
      if (seen.has(terminal)) throw new Changed('终端重复');
      seen.add(terminal);
      const { path, version, ...file } = await fingerprint(options.env, p, session);
      observations.set(p.process, { path, version, stateSeq: a.stateSeq });
      if (!source) {
        source = sources[p.process] = { terminal, ...file, instance: randomUUID() };
        // The intent survives a lost response, even before the log ID is known.
        store.tx(() => save(store, stage));
      }
      if (!late && source.file !== file.file) throw new Changed('对话文件已变化');
      const opened = await openLog(call, store, p, source);
      Object.assign(source, opened);
      store.tx(() => save(store, stage));
    } catch (e) {
      if (!late || !(e instanceof Changed)) throw Error('会话「' + (p.title ?? p.process) + '」冻结失败，' + e.message);
      stage.rejected[p.process] = failure(p, e.message);
      store.tx(() => save(store, stage));
    }
  }

  const current = await waitForLogs(store.stream, options, stage, late, observations, first.log_id);
  store.tx(() => save(store, stage));
  return current;
}

async function waitForLogs(
  reader: string,
  options: Options,
  stage: Stage,
  late: boolean,
  observations: Map<string, Observation>,
  initialJournal: unknown,
) {
  const { plan, sources } = stage;
  // An unchanged Claude transcript advances about 16 MiB per two-second
  // conflict sweep. Share one monotonic deadline across all logs and RPCs.
  const started = performance.now();
  const deadline = started + 90000;
  let pending = '等待日志登记';
  function remaining() {
    const ms = deadline - performance.now();
    if (ms <= 0) throw Error('冻结等待超时，' + pending);
    return ms;
  }
  const poll = api(options, remaining);
  let journal = stage.journal ?? initialJournal;
  let confirmed = false;
  for (;;) {
    const current = await readInfo(poll);
    if (!Object.values(sources).some((s) => s.log) && unopened(current)) {
      stage.journal = null;
    } else {
      const rows = requireJournal(current, plan, options.session, true);
      journal ??= current.log_id;
      if (journal !== current.log_id) throw Error('Herdr 持久日志身份已变化');
      const loading = current.journal.loading === true || !Array.isArray(current.journal.streams);
      const snapshot = late ? [] : await agents(poll);
      const waits: string[] = [];
      for (const p of plan.processes) {
        const source = sources[p.process];
        if (!source?.log || stage.rejected[p.process]) continue;
        const row = rows.find((r) => r.log_id === source.log);
        try {
          if (late) {
            // Deferred import can replay a suffix or retire a changed binding.
            // A takeover still scanning history proves neither outcome.
            if (row?.paused === 'retry_storage') throw Error('日志不可用（retry_storage）');
            if (row && row.recovery !== 'retry') continue;
            // Keep the original grace period for absent or faulty logs. An
            // exited process may have only a final page and no inventory row.
            if (!takingOver(row?.paused) && performance.now() - started >= 6000) continue;
          } else {
            const initial = observations.get(p.process)!;
            if (!(await inspectFreeze(poll, reader, p, source, initial, snapshot, row))) continue;
          }
          const name = p.title ?? p.process;
          const reason = row?.paused ?? '等待登记';
          waits.push(`会话「${name}」${reason}（${row?.position ?? 0}/${source.bytes} 字节）`);
        } catch (e) {
          throw Error('会话「' + (p.title ?? p.process) + '」冻结失败，' + e.message);
        }
      }
      if (loading || waits.length) {
        confirmed = false;
        pending = waits.join('、') || '日志正在加载';
        await delay(Math.min(250, remaining()));
        continue;
      }
      if (!late && !confirmed && observations.size) {
        // A snapshot cannot distinguish a replacement CLI in the same pane.
        // Reuse the original instance and reader, then sample all logs again
        // so activity during the final hash cannot go unnoticed.
        for (const p of plan.processes) {
          const source = sources[p.process];
          if (!observations.has(p.process)) continue;
          try {
            const file = await fingerprint(options.env, p, p.resume!);
            if (file.file !== source.file) throw Error('对话文件已变化');
            await openLog(poll, { stream: reader }, p, source);
          } catch (e) {
            throw Error('会话「' + (p.title ?? p.process) + '」冻结失败，' + e.message);
          }
        }
        confirmed = true;
        continue;
      }
      stage.journal = String(current.log_id);
    }
    remaining();
    return current;
  }
}
function key(stage: Stage, reader: string) {
  const { plan, sources, journal } = stage;
  return { batch: plan.batch, digest: digest({ plan, sources, journal, reader }) };
}
export async function freeze(options: Options, plan: Plan): Promise<Frozen> {
  if (!plan.batch || plan.machine !== options.machine) throw Error('机器或批次不匹配');
  const store = new RuntimeStore(options, !fs.existsSync(databasePath(options)));
  try {
    if (store.db.prepare('select 1 from processes').get() || store.db.prepare('select 1 from events').get())
      throw Error('本机已有运行记录');
    const stage = begin(store, plan);
    const current = await register(store, options, stage, false);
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
async function verifyProcess(
  call: Call,
  env: NodeJS.ProcessEnv,
  reader: string,
  p: LegacyProcess,
  s: Source,
  list: Agent[],
  rows: any[],
) {
  let after = 0;
  for (;;) {
    const page = await stream(call, 'agent.events', { log_id: s.log, reader, after_seq: after });
    if (
      page.log_id !== s.log ||
      page.ack !== 0 ||
      page.floor !== 0 ||
      page.after_seq !== after ||
      !Array.isArray(page.events) ||
      page.through !== after + page.events.length ||
      page.events.some((item, i) => item.seq !== after + i + 1)
    )
      throw new Changed('原日志或读者位置不匹配');
    // A terminal can be gone while its last pages are still readable. The
    // normal reader drains those pages, including the exit, before dispatch.
    if (page.events.some((item) => item.event?.type === 'exited')) return;
    if (page.continuity_verified !== true || page.gap_from_byte != null) throw new Changed('原日志不连续');
    if (page.through === page.last_seq) break;
    if (!page.events.length || !Number.isSafeInteger(page.last_seq) || Number(page.last_seq) < Number(page.through))
      throw new Changed('日志位置无效');
    after = Number(page.through);
  }
  const row = rows.find((r) => r.log_id === s.log);
  if (['retry_storage', 'writer_busy', 'journal_busy', 'checkpoint_changed'].includes(row?.paused))
    throw Error('Herdr 日志忙，恢复后会自动继续');
  if (
    !row ||
    row.continuity_verified !== true ||
    row.session_id !== p.resume ||
    row.cli !== p.kind ||
    !Number.isSafeInteger(row.position) ||
    row.position < s.bytes ||
    [
      'binding_changed',
      'file_truncated',
      'history_conflict',
      'source_conflict',
      'source_changed',
      'ownership_unverified',
    ].includes(row.paused)
  )
    throw new Changed('日志缺失或来源位置不连续');
  const { session } = identify(list, p, s);
  const file = await fingerprint(env, p, session, s.bytes);
  if (file.file !== s.file) throw new Changed('原对话文件或已冻结的内容已变化');
  await openLog(call, { stream: reader }, p, s);
}
export async function importRuntime(store: RuntimeStore, options: Options, request: ImportKey) {
  const { plan: deferred } = request;
  if (
    deferred &&
    (digest(deferred) !== request.digest || request.batch !== deferred.batch || deferred.machine !== options.machine)
  )
    throw Error('迁移批次或摘要冲突');
  const stage = deferred ? begin(store, deferred) : load(store);
  if (
    !stage ||
    stage.closing ||
    stage.plan.machine !== options.machine ||
    request.batch !== stage.plan.batch ||
    (!deferred && (stage.journal === undefined || request.digest !== key(stage, store.stream).digest))
  )
    throw Error('迁移批次或摘要冲突');
  if (stage.receipt) return stage.receipt;
  if (deferred && stage.journal === undefined) await register(store, options, stage, true);
  const { processes, deliveries } = stage.plan;
  const call = api(options);
  const current = await info(call);
  const rows = unopened(current) ? [] : requireJournal(current, stage.plan, options.session);
  const list = await agents(call);
  const issues: Issue[] = [];
  const rejected = { ...stage.rejected };
  for (const p of processes) {
    if (p.state !== 'live') continue;
    if (!rejected[p.process]) {
      try {
        if (!stage.journal || current.log_id !== stage.journal) throw new Changed('原日志不存在');
        await verifyProcess(call, options.env, store.stream, p, stage.sources[p.process], list, rows);
      } catch (e) {
        if (!(e instanceof Changed)) throw e;
        rejected[p.process] = failure(p, e.message);
      }
    }
    const message =
      rejected[p.process] ??
      (deferred ? '这台机器在迁移时未能冻结，停发后直接在终端进行的操作可能未同步到话题。' : undefined);
    if (message) issues.push({ process: p.process, message });
  }
  const receipt: Receipt = {
    batch: request.batch,
    digest: request.digest,
    cursor: store.stream + ':0',
    processes: processes.length,
    deliveries: deliveries.length,
    issues,
  };
  store.tx(() => {
    if (store.db.prepare('select 1 from processes').get() || store.db.prepare('select 1 from events').get())
      throw Error('本机已有运行记录');
    for (const p of processes) {
      const lost = rejected[p.process];
      const source = lost ? undefined : stage.sources[p.process];
      const record: Registration = {
        process: p.process,
        operation: '6A/' + p.process,
        kind: p.kind,
        cwd: p.cwd,
        ref: p.ref ?? undefined,
        attached: p.attached,
        exitedAt: p.exitedAt ?? undefined,
        state: lost ? 'exited' : p.state,
        position: 0,
        ack: 0,
        requests: [],
        session: p.resume,
        terminal: source?.terminal,
        log: source?.log,
        binding: source?.binding,
        instance: source?.instance,
      };
      const notice = issues.find((i) => i.process === p.process);
      if (notice) store.append(record, { type: 'migration.notice', message: notice.message });
      if (lost) store.append(record, { type: 'exited', reason: 'migration' });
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
export async function undo(options: Options, batch: string, proof?: { cancelled: string }, journalCopy?: string) {
  if (proof?.cancelled !== batch) throw Error('缺少控制面的本批次撤销凭证，业务开放后不能保证无损回滚，请优先向前修复');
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
          if (!row) throw Error('日志副本中找不到本次登记，没有撤销。请核对冻结后的完整副本');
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
