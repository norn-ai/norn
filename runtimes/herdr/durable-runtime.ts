import { stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { getSystemErrorMessage, getSystemErrorName, isDeepStrictEqual } from 'node:util';
import { local } from '../../machines/machine-tools.ts';
import { isRecord } from '../../store/core.ts';
import { conversationRequired, conversationUnreadable, decisions } from '../../machines/agent-runtime.ts';
import { agentKinds } from '../../machines/contracts.ts';
import type { Kind } from '../../machines/contracts.ts';
import type {
  AgentRuntime,
  Answer,
  DeliverResult,
  Input,
  ProcessInfo,
  RuntimeErrorCode,
  StartSpec,
} from '../../machines/agent-runtime.ts';
import { RuntimeStore } from './runtime-store.ts';
import type { Scope, Registration } from './runtime-store.ts';
import {
  appendRetained,
  bindSession,
  commitPage,
  endsWithoutReply,
  exit,
  finishRetired,
  opened,
  outstanding,
  restoredRef,
  streamFault,
  succeededBy,
  withdraw,
} from './journal.ts';
import type { RetainedReply } from './journal.ts';
import { askHerdr, herdrSocket } from './relay.ts';
import { launchArgs } from './launch.ts';
import { listedAgents, request } from './mapping.ts';
import type { HerdrAgent, HerdrSnapshot, HerdrRequest } from './mapping.ts';
import {
  unopened,
  assess,
  transferring,
  journalFeatures,
  journalWaitMs,
  openFeatures,
  socketFeatures,
} from './admission.ts';

type Options = Scope & {
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
  watchesCommands?: () => Promise<boolean>;
  automatic?: boolean;
  changed?: (error?: string, unavailableMs?: number) => void;
  preview?: (ref: string, seq: number) => Promise<{ text: string; truncated: boolean } | null>;
};
type Agent = HerdrAgent & { terminal_id: string; title?: string };
// herdr lists every pane, and as agents those whose program it recognizes as one or that have a name.
type Snapshot = Omit<HerdrSnapshot, 'agents' | 'panes'> & {
  agents: Agent[];
  panes: (HerdrSnapshot['panes'][number] & { terminal_id: string })[];
};
// The pane of a start, the agent that herdr lists in it, and whether that agent takes prompts (see #paneOfStart).
type StartPane = { pane: Snapshot['panes'][number]; agent?: Agent; ready: boolean };
// A selector binds an unclaimed pane to the instance shown by the picker.
const instance = (a: Agent) =>
  createHash('sha256')
    .update(JSON.stringify([a.terminal_id, a.agent, a.agent_session?.value]))
    .digest('base64url');
const selector = (a: Agent, server: string) =>
  instance(a) + ':' + (a.reply_seq ?? 0) + ':' + encodeURIComponent(server);
// Whether server is the one of herdr that listed the agent which selector ref names.
const listedOn = (server: string, ref: string) => ref.split(':')[2] === encodeURIComponent(server);
function registration(p: Registration) {
  return { process: p.process, ...(p.repliesIncomplete && { repliesIncomplete: true as const }) };
}
function boundary(ref: string, a: Agent) {
  const [key, cursor, server, ...rest] = ref.split(':');
  if (
    server === undefined ||
    rest.length ||
    key !== instance(a) ||
    !/^([1-9]\d*|0)$/.test(cursor) ||
    !Number.isSafeInteger(Number(cursor))
  )
    return;
  return Number(cursor);
}
export function callerSession(env: NodeJS.ProcessEnv, session: string, optional = false) {
  if ((env.HERDR_SESSION || 'default') === session) return;
  if (optional) return { reason: 'Herdr session 不匹配' };
  throw failure('invalid_params', 'Herdr session 不匹配');
}
const failure = (code: RuntimeErrorCode, message: string) => Object.assign(Error(message), { code });
const unreachable = (message: string) => failure('runtime_unreachable', message);
const sameTerminal = (p: Registration, a: Agent) => a.terminal_id === p.terminal && a.agent === p.kind;
const same = (p: Registration, a: Agent) =>
  sameTerminal(p, a) && (!p.session || !a.agent_session?.value || a.agent_session.value === p.session);
// Whether process p is over.
const ended = (p: Registration) => p.state === 'exited' || p.state === 'failed';
// Whether the runtime has recorded that process p is over. Its last records may still have to be read then (see #retire).
const over = (p: Registration) => ended(p) || p.ending !== undefined;
const transient = (e: Error & { code?: string }) => e.code === 'runtime_unreachable' || e.code === 'timed_out';
// Whether the terminal of agent a, whose process is p, has no work left, for
// the quiet window of #reconcile. herdr reports an idle agent as done until
// someone views its pane after a finished turn. Bridge starts its agents in
// hidden workspaces that nobody views, so an agent that has finished a turn
// stays done rather than idle. But done does not prove that the agent has not
// started on a typed prompt: on 2026-12-22 the window settled the prompt of an
// agy agent that herdr reported done while it worked on it, because its journal
// showed nothing for 85 seconds. Without a root turn.started, the first record
// of a Claude or agy turn is its first text. So done counts only when the open
// of the journal asked for turn_started. That record follows the prompt within
// about a second, so 30 quiet seconds without a turn then mean none started.
const withoutWork = (a: Agent, p: Registration) =>
  (a.agent_status === 'idle' || (a.agent_status === 'done' && p.features?.includes('turn_started'))) &&
  !a.request_ids?.length;

// The journal worker encodes its recovery class in error.message. Only
// interpret protocol tokens here. Never forward arbitrary peer text.
function retryable(code: unknown, category: unknown) {
  if (category === 'retry') return true;
  if (category === 'register' || category === 'review' || category === 'rejected') return false;
  if (category === 'unavailable')
    return code === 'journal_failed' || code === 'writer_lock_stalled' || code === 'journal_checking';
  return [
    'checking',
    'agy_help_unavailable',
    'agy_launch_excluded',
    'ownership_unverified',
    'source_changed',
    'writer_conflict',
    'writer_check_failed',
    'read_failed',
    'journal_checking',
    'journal_failed',
    'writer_lock_stalled',
    'server_unavailable',
    'retry_storage',
    'checkpoint_changed',
    'writer_busy',
    'journal_busy',
  ].includes(String(code));
}
const diagnostic = (value: unknown) =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : 'invalid_event';
// What went wrong in e, for the log. Only the errors with a code are written here; the message of another may hold text of the peer.
const faultOf = (e: Error & { code?: unknown; refusal?: unknown; fault?: string }) =>
  e.fault ?? (e.refusal || !e.code ? diagnostic(e.refusal ?? e.message) : e.message);
// Launch diagnostics go to the requester as well as the console. Use system error descriptions without paths, and never echo argv,
// terminal output or a peer's free-form message.
function preparationReason(e: NodeJS.ErrnoException) {
  if (e.errno !== undefined && e.errno < 0)
    return `${getSystemErrorName(e.errno)}（${getSystemErrorMessage(e.errno)}）`;
  if (e.code === 'timed_out') return '准备命令执行超时';
  if (e.code === 'refused') return '项目的 .codex/config.toml 已存在，无法写入项目说明';
  if (e.code === 'invalid_params') {
    const field = /^参数无效：(kind|model|permissionMode|allowedCommands|resume|prompt)(?:：|$)/.exec(e.message);
    return field ? `参数 ${field[1]} 无效` : '启动参数或工作目录无效';
  }
  if (e.message.endsWith('不是有效的 JSON，没有改动它')) return '.claude.json 不是有效的 JSON';
  if (e.message.endsWith('的内容不是预期的格式，没有改动它')) return '.claude.json 格式不正确';
  return '无法准备 Agent 配置';
}
const launchRefusals = new Map([
  ['agent_pane_busy', '目标终端尚不能接收命令'],
  ['agent_pane_unavailable', '目标终端不可用'],
  ['agent_pane_not_found', '找不到目标终端'],
  ['agent_start_input_failed', '无法向终端写入启动命令'],
  ['workspace_create_failed', '无法创建工作区'],
  ['agent_cwd_not_found', '找不到工作目录'],
  ['agent_name_taken', 'Agent 名称已被占用'],
  ['invalid_agent_name', 'Agent 名称无效'],
  ['invalid_agent_argument', '无法安全地传递启动参数'],
  ['invalid_agent_timeout', '启动时限无效'],
  ['unsupported_agent_kind', '不支持该 Agent 类型'],
]);
function launchReason(code: unknown) {
  switch (code) {
    case 'timeout':
    case 'launch_timeout':
      return `等待 Agent 就绪超时（${code}）`;
    case 'agent_not_ready':
      return '等待 Agent 就绪时遇到阻塞（agent_not_ready）';
    case 'agent_kind_mismatch':
      return '等待 Agent 就绪时检测到类型不符（agent_kind_mismatch）';
    case 'agent_name_not_found':
      return '等待 Agent 就绪时丢失了目标终端（agent_name_not_found）';
    case 'agent_start_failed':
      return '等待 Agent 就绪失败，未能确认交互状态（agent_start_failed）';
  }
  const reason = typeof code === 'string' && launchRefusals.get(code);
  return reason ? `Herdr 拒绝启动：${reason}（${code}）` : 'Herdr 拒绝启动，未返回可识别的错误码';
}
const launchTimeout = 90000;
// How often the runtime looks for the terminal of an agent while herdr launches it (see #pinLaunch).
const launchPollMs = 100;
const backoff = 5000;
const exitWait = 25000;
// How long a takeover waits for the first sample of the agent's records. The journal takes one within about 250 ms, so 3 seconds is ample
// for a busy machine, and it leaves room in the 12 seconds that the control plane gives a takeover.
const firstSampleMs = 3000;
// How long after an agent reported a reply a takeover takes it to be in the transcript. The Stop hook of Claude Code 2.1.357 reported each
// reply 15 to 71 ms before the transcript had it, in 25 turns. Codex writes the reply first and reports it after that.
const transcriptLagMs = 500;
// How long a takeover waits at most for an agent that goes on reporting replies.
const newestReplyMs = 3000;
// The faults of a stream that say nothing about the records: the agent went on in another conversation or file, which a new stream reads.
const movedFaults: unknown[] = ['binding_changed', 'source_changed'];
// How long herdr may answer the runtime with its own failures, or not in time, before the runtime asks whether its server is there at all.
// herdr gives its app 5 seconds for each answer and answers server_unavailable after that, and a long journal read takes up to 25 seconds
// and then that much again, so a busy machine can fail one read or two in a row; herdr itself calls a writer stalled after 10 seconds, and a
// live handoff takes a few. A minute is twice the longest read, so a single slow read never starts a probe, and a server that hangs is
// still found within about a minute and a half.
const troubleWindowMs = 60000;
// How long the probe waits for herdr's answer to a ping. The socket thread of herdr's server answers a ping itself, without the app or
// the journal (see handle_request in src/api/server.rs), so a server that is there answers it at once even while its journal reads time
// out; 5 seconds is herdr's own limit for reading a request.
const probeTimeoutMs = 5000;
type Health = {
  server: string;
  report: ReturnType<typeof assess>;
  streams: Map<string, Record<string, unknown>>;
  bootstrap: boolean;
};

function requireIntegration(health: Health, kind: Kind) {
  const { report } = health;
  if (!agentKinds.includes(kind)) throw failure('kind_unsupported', '机器不支持 Agent 类型 ' + kind);
  if (report.kinds[kind].length || (!health.bootstrap && report.progressOnly.includes(kind))) {
    const fixed = report.kinds[kind].filter((key) => key !== 'failures' && key !== 'ready');
    if (report.progressOnly.includes(kind)) fixed.push('complete');
    if (fixed.length) throw failure('kind_unsupported', '当前 Herdr 不支持 ' + kind + '，缺少 ' + fixed.join(', '));
    throw failure('kind_unavailable', kind + ' missing ' + report.kinds[kind].join(', '));
  }
}
// A single queue also serializes resume reservations with launches and releases.
// No transaction spans a socket request.
export class DurableRuntime implements AgentRuntime {
  readonly store: RuntimeStore;
  readonly #options: Options;
  #queue = Promise.resolve();
  #registering = new Set<{ operation: string; controller: AbortController }>();
  #readers = new Map<string, AbortController>();
  #verified = new Map<string, string>();
  // The reason that the log gives for the interruption of each process that goes on (see interrupted).
  #interruptions = new Map<string, string>();
  #health?: Health;
  #server?: string;
  // The server of herdr that has no pane left which it restored from a process of this runtime (see #clearRestored).
  #cleared?: string;
  #clearing = false;
  // herdr may not be the server that answered last: it was out of reach or failed since, and may have restarted meanwhile. Its next answer
  // to a read is taken only after the runtime asked it again which server and journal it is (see refresh).
  #recheck = false;
  // Whether the runtime told the client that herdr is out of reach (see changed), until it says that herdr answers again.
  #reportedLost = false;
  #lastContact = Date.now();
  // Since when herdr has answered the runtime only with its own failures, or not in time; undefined once it answers a request.
  #troubleSince?: number;
  // The ping to herdr under way, which every request that fails meanwhile waits for (see troubled).
  #probing?: Promise<void>;
  // herdr is out of reach: nothing listens on its socket, it closed a connection without an answer as a live handoff does, its journal is
  // being handed over, or it went on failing and did not answer a ping either (see troubled). The machine reports it once, until herdr
  // answers again.
  #lostConnection() {
    this.#recheck = true;
    if (this.#reportedLost || this.#stopped || !this.#published) return;
    this.#reportedLost = true;
    this.#options.changed?.('norn 客户端与 herdr 断开连接', Date.now() - this.#lastContact);
  }
  // herdr answered a request with a failure of its own, such as a journal read that took longer than it gives its app, or did not answer in
  // time. Its server answers that, so it is no outage by itself: on 2026-12-23 a saturated disk made herdr's journal reads time out for
  // minutes while prompts went through and the agents worked on. The runtime goes on retrying, and only once herdr has failed this way for
  // troubleWindowMs does it ping the server: no answer means that herdr is out of reach. A server that answers the ping while its journal
  // never advances is not told apart (see docs/machines.md). Resolves once the ping, when there is one, is answered or not.
  #troubled(since = Date.now()) {
    this.#recheck = true;
    this.#troubleSince ??= since;
    if (this.#probing) return this.#probing;
    if (this.#stopped || Date.now() - this.#troubleSince < troubleWindowMs) return Promise.resolve();
    this.#probing = this.#probe().finally(() => {
      this.#probing = undefined;
    });
    return this.#probing;
  }
  // Pings herdr once it failed for troubleWindowMs: a server that does not answer is out of reach, and one that answers is there. The window
  // starts again for the next ping.
  async #probe() {
    const { env, session } = this.#options;
    const id = randomUUID();
    const answer = await askHerdr(herdrSocket(session, env), { id, method: 'ping', params: {} }, probeTimeoutMs).catch(
      () => undefined,
    );
    const pong = isRecord(answer) && answer.id === id && isRecord(answer.result) && answer.result.type === 'pong';
    if (!pong) return this.#lostConnection();
    if (this.#troubleSince !== undefined) this.#troubleSince = Date.now();
  }
  #transferring = false;
  // The claim of a process that is over could not be released at the last try (see #releaseEnded).
  #claimsLeft = false;
  #stopped = false;
  #waiters = new Set<() => void>();
  private constructor(options: Options, create: boolean) {
    this.#options = options;
    this.store = new RuntimeStore(options, create);
  }
  static async open(options: Options, create = false) {
    const runtime = new DurableRuntime(options, create);
    try {
      await runtime.collect(true);
      runtime.#published = runtime.head();
      return runtime;
    } catch (e) {
      await runtime.stop();
      throw e;
    }
  }
  unavailable: Record<string, string> = {};
  #published?: string;
  // Never hold the operation queue while waiting for a commit. A foreground
  // drain can advance the same log, so recheck its cursor inside the queue.
  #schedule() {
    if (this.#stopped || this.store.failed || this.#options.automatic === false) return;
    const active = new Set<string>();
    for (const p of this.store.records()) {
      if (p.paused && !p.closePending && !p.replacement && !(ended(p) && p.claim)) continue;
      active.add(p.process);
      if (this.#readers.has(p.process)) continue;
      const controller = new AbortController();
      this.#readers.set(p.process, controller);
      void this.#listen(p, controller.signal).finally(() => {
        this.#readers.delete(p.process);
        this.#schedule();
      });
    }
    for (const known of [this.#verified, this.#interruptions])
      for (const id of known.keys()) if (!active.has(id)) known.delete(id);
    for (const [id, c] of this.#readers) if (!active.has(id)) c.abort();
    if (!this.#clearing && this.#server !== this.#cleared) void this.#clearRestored();
  }
  // Closes the panes that the present server of herdr restored from processes of this runtime (see #restored), also when no input ever asks
  // for their conversations. Only a server that starts anew restores panes, so each server needs this once; the runtime hears of a new one
  // when it asks about the journal (see #info). It goes on until none is left: a process that ended with the server before is over only once
  // its records are read, and herdr can fail to close a pane. Each pane takes its own turn in the queue, so that nothing else waits for all.
  async #clearRestored() {
    this.#clearing = true;
    let logged: string | undefined;
    while (!this.#stopped && !this.store.failed && this.#server !== this.#cleared) {
      const server = this.#server;
      try {
        const found = await this.#run(async () => this.#restored((await this.#snapshot()).agents));
        let left: Error | undefined;
        for (const { agent } of found)
          await this.#run(async () =>
            this.#closeRestored((await this.#snapshot()).agents, (a) => a.terminal_id === agent.terminal_id),
          ).catch((e) => {
            left ??= e;
          });
        if (left) throw left;
        this.#cleared = server;
      } catch (e) {
        const reason = faultOf(e);
        if (reason !== logged && !this.#stopped) this.#options.log('restored panes left: ' + reason);
        logged = reason;
        await delay(backoff, undefined, { ref: false });
      }
    }
    this.#clearing = false;
  }
  async #listen(previous: Registration, signal: AbortSignal) {
    try {
      if (ended(previous) && previous.claim) {
        await delay(backoff, undefined, { signal, ref: false });
        if (!signal.aborted) await this.#run(() => this.#releaseEnded());
        return;
      }
      if ((previous.replacement || previous.retired) && !previous.cleanup) {
        await delay(backoff, undefined, { signal, ref: false });
        await this.#run(async () => {
          const p = this.#record(previous.process);
          if (
            !signal.aborted &&
            p.state === 'live' &&
            !p.cleanup &&
            (p.replacement || p.retired || p.recovery === 'new_binding')
          )
            await this.#replaceStream(p);
        });
        return;
      }
      if (previous.unverified) {
        await delay(backoff, undefined, { signal, ref: false });
        if (!signal.aborted)
          await this.#run(async () => {
            const p = this.#record(previous.process);
            if (p.unverified && p.state === 'live') {
              await this.#drain(p, undefined, true);
              if (this.#health) await this.#verifyHandoff(p, this.#health.server);
            }
          });
        return;
      }
      if (
        !previous.log ||
        previous.state === 'cleanup' ||
        previous.state === 'claimed' ||
        (previous.cleanup && !previous.ending)
      ) {
        await delay(backoff, undefined, { signal, ref: false });
        if (!signal.aborted)
          await this.#run(async () => {
            const p = this.#record(previous.process);
            if (p.state === 'cleanup' || (p.state === 'live' && p.cleanup && !p.ending)) await this.#cleanup(p);
            else if (!['live', 'failed', 'exited'].includes(p.state)) await this.#finish(p);
          });
        return;
      }
      const response =
        previous.position > previous.ack
          ? undefined
          : await this.#stream(
              'agent.events',
              {
                log_id: previous.log,
                reader: this.store.stream,
                after_seq: previous.position,
                wait_ms: previous.recovery === 'new_binding' ? backoff : journalWaitMs,
                wait_while_paused: previous.streamPause,
              },
              signal,
            ).catch((error: Error) => error);
      if (signal.aborted) return;
      await this.#run(async () => {
        const p = this.#record(previous.process);
        if (
          p.paused ||
          p.log !== previous.log ||
          p.position !== previous.position ||
          p.streamPause !== previous.streamPause ||
          p.recovery !== previous.recovery ||
          p.unverified !== previous.unverified ||
          p.awaitingIdle !== previous.awaitingIdle ||
          signal.aborted
        )
          return;
        if (this.#transferring || (this.#recheck && !(response instanceof Error))) {
          try {
            await this.#refresh();
          } catch (e) {
            if (this.store.failed || this.#transferring) throw e;
            this.#pause(p, 'journal_changed');
          }
        }
        await this.#drain(p, response, true);
        if (
          p.state === 'live' &&
          !p.cleanup &&
          (p.retired ||
            (previous.recovery === 'new_binding' &&
              p.recovery === 'new_binding' &&
              previous.streamPause === p.streamPause))
        )
          return this.#replaceStream(p);
        if (!p.ending && this.#health) await this.#verifyHandoff(p, this.#health.server);
      });
      this.#interruptions.delete(previous.process);
    } catch (e) {
      if (signal.aborted) return;
      this.#interrupted(previous.process, e);
      // Back off only on communication failures. Empty pages immediately renew the wait.
      await delay(backoff, undefined, { signal, ref: false }).catch(() => {});
    }
  }
  // Logs why the records of process cannot be collected now. The runtime tries again every few seconds, for days when a transcript is
  // damaged, so a reason that goes on is logged once, until a try works or fails for another reason.
  #interrupted(process: string, e: Error) {
    const reason = faultOf(e);
    if (this.#interruptions.get(process) === reason) return;
    this.#interruptions.set(process, reason);
    this.#options.log(`collection interrupted ${process} ${reason}`);
  }
  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    for (const pending of this.#registering) pending.controller.abort();
    for (const c of this.#readers.values()) c.abort();
    this.#wake();
    await this.#queue;
    this.store.db.close();
  }
  #wake() {
    for (const wake of this.#waiters) wake();
  }
  #checkOpen() {
    if (this.#stopped) throw unreachable('runtime stopped');
    this.store.check();
  }
  #run<T>(work: () => Promise<T>) {
    const next = this.#queue
      .then(async () => {
        this.#checkOpen();
        try {
          return await work();
        } finally {
          // A herdr that did not do it before is asked again later, rather than by everyone who wants something of the runtime.
          if (!this.#claimsLeft) await this.#releaseEnded();
        }
      })
      .catch((e) => {
        if (e.code === 'ERR_SQLITE_ERROR' || this.store.failed) {
          this.store.failed = true;
          this.#options.log('runtime.db unavailable');
          throw unreachable('runtime.db unavailable');
        }
        if (e.refusal === 'request_not_found') throw failure('request_not_found', 'request no longer pending');
        if (e.refusal || !e.code) throw Object.assign(unreachable('Herdr operation failed'), { fault: faultOf(e) });
        throw e;
      })
      .finally(() => {
        this.#wake();
        this.#schedule();
        if (!this.#stopped && this.#published && this.#options.changed) {
          if (this.store.failed) this.#options.changed('runtime.db unavailable');
          else if (this.#reportedLost && !this.#recheck) {
            this.#reportedLost = false;
            this.#published = this.head();
            this.#options.changed();
          } else if (!this.#reportedLost && this.head() !== this.#published) {
            this.#published = this.head();
            this.#options.changed();
          }
        }
      });
    this.#queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async #call(method: string, params: object = {}, signal?: AbortSignal, id: string = randomUUID()) {
    const { env, session } = this.#options;
    // Long reads normally renew at 25 seconds. Silence while the socket is still open counts from the start of
    // the read, so that its transport timeout does not start the window of troubled again.
    const started = Date.now();
    const watchdog = signal
      ? setTimeout(() => {
          if (!signal.aborted && this.#lastContact <= started) void this.#troubled(started);
        }, 30000).unref()
      : undefined;
    const response = await askHerdr(
      herdrSocket(session, env),
      { id, method, params },
      method === 'agent.start_in_new_workspace' ? launchTimeout : signal ? 37000 : 12000,
      signal,
    )
      .catch(async (error) => {
        if (!signal?.aborted) {
          if (error.code === 'herdr_unreachable') this.#lostConnection();
          else await this.#troubled(started);
        }
        throw Object.assign(unreachable(method), { notSent: error.notSent === true });
      })
      .finally(() => clearTimeout(watchdog));
    if (!isRecord(response) || response.id !== id) throw unreachable(method);
    if (isRecord(response.error)) {
      const code = response.error.code;
      // A failed read on one log cannot establish machine health. Foreground retries
      // retain their delivery ID, while its reader publishes a pause on that stream.
      if (code === 'journal_failed' && 'log_id' in params)
        throw Object.assign(unreachable(code), { journalFault: code });
      if (['server_unavailable', 'journal_failed', 'writer_lock_stalled', 'journal_checking'].includes(String(code)))
        await this.#troubled();
      if (
        code === 'server_unavailable' &&
        method === 'agent.control' &&
        'operation' in params &&
        params.operation === 'agent.prompt'
      )
        throw Object.assign(unreachable(code), { notSent: true });
      if (retryable(code, response.error.message)) throw unreachable(diagnostic(code));
      // The peer's message can contain terminal text.
      throw Object.assign(Error(method), { refusal: code });
    }
    if (!isRecord(response.result)) throw unreachable(method);
    this.#lastContact = Date.now();
    this.#troubleSince = undefined;
    return response.result;
  }
  async #stream(method: string, params: object, signal?: AbortSignal) {
    const result = await this.#call(method, params, signal);
    if (result.type !== 'agent_events' || !isRecord(result.stream)) throw unreachable(method);
    return result.stream;
  }
  async #control(p: Registration, operation: string, params: object, requestId?: string) {
    try {
      return await this.#call('agent.control', { terminal_id: p.terminal, operation, params }, undefined, requestId);
    } catch (e) {
      if (e.refusal !== 'instance_mismatch') throw e;
      // A rejected prompt must not appear among the deliveries terminated
      // by an exit that is already waiting on the old stream.
      if (requestId) this.#rejectPrompt(p, requestId);
      if (p.state === 'live' && !p.paused) {
        try {
          await this.#retire(p);
        } catch {
          // The rejection is definitive even if the final journal read fails.
          this.#options.log(p.process + ' pending final drain');
        }
      }
      throw failure('process_not_found', 'instance_mismatch');
    }
  }
  #enableAnswers(p: Registration) {
    return this.#control(p, 'pane.set_remote_answers', { pane_id: p.ref, enabled: true });
  }
  #rejectPrompt(p: Registration, request: string, busy = false) {
    this.store.tx(() => {
      const prompt = p.pending?.find((item) => item.request === request);
      if (!prompt) throw Error('missing prompt reservation');
      this.store.db.prepare('delete from deliveries where process=? and input=?').run(p.process, prompt.input);
      p.pending = p.pending?.filter((item) => item.request !== request);
      if (busy && !p.promptBlocked) {
        p.promptBlocked = true;
        this.store.append(p, { type: 'journal', status: 'paused', reason: 'agent_busy', recovery: 'retry' });
      }
      this.store.save(p);
    });
  }
  #accepted(p: Registration) {
    if (!p.promptBlocked) return;
    delete p.promptBlocked;
    this.store.append(p, { type: 'journal', status: 'resumed', reason: 'agent_busy' });
    this.store.save(p);
  }
  #markPaused(p: Registration, reason: string) {
    if (!p.paused && !this.#record(p.process).paused)
      this.store.tx(() => {
        p.paused = reason;
        this.store.append(p, { type: 'journal', status: 'paused', reason });
        this.store.save(p);
      });
    this.#options.log(p.process + ' ' + reason);
  }
  #pause(p: Registration, reason: string): never {
    this.#markPaused(p, reason);
    throw unreachable(reason);
  }
  async #snapshot() {
    const { snapshot } = await this.#call('session.snapshot');
    if (
      !isRecord(snapshot) ||
      !Array.isArray(snapshot.agents) ||
      !Array.isArray(snapshot.panes) ||
      snapshot.agents.some((a) => !a.terminal_id || !a.pane_id)
    )
      throw unreachable('snapshot');
    return snapshot as Snapshot;
  }
  async #info(allowFirstOpen = false, admission = false): Promise<Health> {
    const response = await this.#call('agent.events.info');
    if (response.type !== 'agent_events_info') throw unreachable('invalid agent.events.info');
    const { info } = response;
    const report = assess(info);
    const streams = new Map<string, Record<string, unknown>>();
    if (isRecord(info) && isRecord(info.journal) && Array.isArray(info.journal.streams)) {
      for (const stream of info.journal.streams.filter(isRecord))
        if (typeof stream.log_id === 'string') streams.set(stream.log_id, stream);
    }
    const capabilities = {
      report,
      streams,
      server: isRecord(info) ? String(info.server_instance) : '',
      bootstrap: false,
    };
    this.#server = capabilities.server;
    if (isRecord(info) && isRecord(info.journal)) {
      this.#transferring = transferring(info.journal);
      if (this.#transferring) {
        this.#lostConnection();
        throw unreachable('journal handoff');
      }
    }
    if (
      isRecord(info) &&
      isRecord(info.journal) &&
      (info.journal.loading === true ||
        (info.generation === 2 && !Array.isArray(info.journal.streams) && info.journal.loading === undefined))
    )
      throw Object.assign(unreachable('journal loading'), { loading: true });
    // A new Herdr session creates its database on the first open. An existing
    // reader must never bootstrap a replacement for a lost journal.
    const bootstrap =
      allowFirstOpen && unopened(info) && this.store.db.prepare('select journal from metadata').get()?.journal === null;
    if (
      !bootstrap &&
      isRecord(info) &&
      isRecord(info.journal) &&
      ['journal_not_open', 'journal_missing', 'journal_changed', 'journal_invalid'].includes(String(info.journal.error))
    )
      throw unreachable('journal identity changed');
    if (admission && isRecord(info)) {
      // While the worker checks storage even a current server advertises
      // generation one. Preserve its transient failure for the caller.
      if (!bootstrap && info.generation === 1 && isRecord(info.journal) && info.journal.error != null)
        throw unreachable(diagnostic(info.journal.error));
      const missing = report.missing.filter(
        (key) =>
          socketFeatures.includes(key) || (!bootstrap && (key === 'generation' || journalFeatures.includes(key))),
      );
      if (missing.length) throw failure('kind_unsupported', 'Herdr 版本不满足要求，缺少 ' + missing.join(', '));
    }
    this.unavailable = Object.fromEntries(
      agentKinds.flatMap((kind) => {
        const missing = [...report.kinds[kind]];
        if (!bootstrap && report.progressOnly.includes(kind)) missing.push('complete');
        return missing.length ? [[kind, missing.join(', ')]] : [];
      }),
    );
    if (bootstrap) return { ...capabilities, bootstrap: true };
    // Health reflects completed reads, so it cannot authorize the first read.
    if (
      !isRecord(info) ||
      report.missing.some((key) => key !== 'ready' && key !== 'retiring' && key !== 'active' && key !== 'registered') ||
      !isRecord(info.journal) ||
      !Array.isArray(info.journal.streams) ||
      info.journal.journal_id !== info.log_id
    ) {
      this.#options.log('agent.events.info unavailable');
      throw unreachable('agent.events.info ' + report.missing.join(', '));
    }
    try {
      this.store.journal(String(info.log_id));
    } catch {
      this.#options.log('journal identity changed');
      throw unreachable('journal identity changed');
    }
    this.#health = capabilities;
    this.#recheck = false;
    return capabilities;
  }
  async #refresh() {
    try {
      return await this.#info(true);
    } catch (e) {
      if (this.store.failed || this.#transferring || e.message === 'journal identity changed') throw e;
      // An unavailable publication does not revoke an existing log or its reader.
      return this.#health ? { ...this.#health, streams: new Map<string, Record<string, unknown>>() } : undefined;
    }
  }
  #checkStream(p: Registration, streams: Map<string, Record<string, unknown>>) {
    if (p.paused) throw unreachable(p.paused);
    if (!p.log) return;
    const stream = streams.get(p.log);
    if (!stream) return;
    if (stream.paused === 'history_conflict') this.#pause(p, 'history_conflict');
    const session = stream.session_id;
    if (typeof session !== 'string' || !session) return;
    if (p.session && session !== p.session) this.#pause(p, 'binding_changed');
    if (!p.session && p.state === 'live') {
      this.store.tx(() => {
        bindSession(this.store, p, session);
        this.store.save(p);
      });
    }
  }
  // The panes among agents that herdr restored from processes of this runtime, each with its process.
  //
  // herdr saves its layout, hidden panes included. When its server starts anew, as after a reboot, it restores the panes and resumes the
  // conversation in each by itself, without the permission mode, the instructions and the other launch options of the runtime. The runtime
  // cannot use such an agent, which only stands in the way of its conversation.
  //
  // This is the only place that says whether a pane is the runtime's to close. The proof is the name: the runtime made it up at random for
  // one process and saved it. herdr lists a restored pane under its name at once, even while it does not yet report the conversation or the
  // kind of its agent. The terminal tells a restored pane from an agent that goes on: a live handoff keeps the terminal ID, and a restored
  // pane gets a new one. A pane stops being the runtime's when its agent was let go of, or when someone took it over later: then the last
  // process of the pane is that takeover, which has no name of its own.
  #restored(agents: Agent[]) {
    const processes = this.store.processesOf(agents.flatMap((a) => a.name ?? []));
    return agents.flatMap((agent) => {
      const { name, terminal_id } = agent;
      const process = name === undefined ? undefined : processes.findLast((p) => (p.name ?? p.paneName) === name);
      if (!process?.name || process.terminal === terminal_id) return [];
      const exited = process.state === 'exited' ? this.store.exitReason(process.process) : process.cleanup;
      return exited === 'detached' ? [] : [{ agent, process }];
    });
  }
  // Closes the panes among agents that herdr restored from processes of this runtime, as far as concerned says, and returns the agents that
  // run after that. It rejects as unreachable while one is left, so whoever needs the conversation tries again instead of starting a second
  // process on it or giving it up. That is also the case when the runtime does not yet know that the process of the pane is over.
  //
  // herdr answers pane.close only after every process of the terminal ended (see shutdown_pane_processes in src/pane.rs of herdr), and it
  // answers one request after the other. So once it answered, or no longer lists the pane after its answer was lost, the old agent neither
  // writes its transcript nor holds the conversation.
  async #closeRestored(agents: Agent[], concerned: (agent: Agent, process: Registration) => boolean) {
    const find = (agents: Agent[]) => this.#restored(agents).filter(({ agent, process }) => concerned(agent, process));
    const found = find(agents);
    if (!found.length) return agents;
    let refusal: unknown;
    for (const { agent, process } of found.filter(({ process }) => over(process))) {
      const { terminal_id, pane_id } = agent;
      this.#checkOpen();
      try {
        await this.#call('agent.control', { terminal_id, operation: 'pane.close', params: { pane_id } });
        this.#options.log(process.process + ' restored pane closed');
      } catch (e) {
        // A refusal can mean that the pane is gone. The agents that are left tell.
        if (transient(e)) throw e;
        refusal = e.refusal;
      }
    }
    const left = (await this.#snapshot()).agents;
    if (find(left).length) throw unreachable(refusal ? diagnostic(refusal) : 'restored_pane_open');
    return left;
  }
  // Closes the restored panes among agents that are on conversation, by what herdr reports or by what the runtime knows of their processes.
  #freeConversation(agents: Agent[], conversation: string) {
    return this.#closeRestored(agents, (a, p) => [a.agent_session?.value, p.session, p.resume].includes(conversation));
  }
  #save(p: Registration) {
    this.store.tx(() => this.store.save(p));
  }
  #record(process: string) {
    const p = this.store.get('process', process);
    if (!p) throw failure('process_not_found', 'unknown process');
    return p;
  }
  // Read-only agent methods resolve a pane or a name. Recheck the returned
  // terminal and session before accepting data from a possibly reused pane.
  async #requests(p: Registration, pane = p.ref) {
    const { agent, requests } = await this.#call('agent.requests', { target: pane });
    if (!isRecord(agent) || !same(p, agent as Agent) || !Array.isArray(requests)) throw unreachable('agent.requests');
    return (requests as HerdrRequest[]).map((raw) => {
      const r = request(raw);
      const id = String(r.id);
      if (r.kind === 'permission') return { ...r, id };
      return { ...r, id, questions: r.questions.map(({ multiSelect, ...q }) => ({ ...q, multiple: multiSelect })) };
    });
  }
  // The replies that agent.replies keeps of the agent of p, in pane, after the reply with seq after, oldest first. It keeps the last 8 of an
  // agent, in the memory of herdr's server. The seqs count the replies of every agent, so a step between two of them says nothing.
  async #retained(p: Registration, pane: string, after: number) {
    const { agent, replies } = await this.#call('agent.replies', { target: pane, after_seq: after });
    if (!isRecord(agent) || !same(p, agent as Agent)) throw Error('Agent 已更换');
    if (!Array.isArray(replies)) throw unreachable('agent.replies');
    return (replies as RetainedReply[]).filter((r) => r.seq > after);
  }
  // The replies that the agent of p reported after the ones that came with its takeover, oldest first: none when the terminal has another
  // agent or conversation, or none. A herdr that does not answer now is asked again later.
  async #repliesSinceTakeover(p: Registration) {
    const a = (await this.#snapshot()).agents.find((a) => same(p, a));
    if (!a) return [];
    try {
      return await this.#retained(p, a.pane_id, p.takeover!.through);
    } catch (e) {
      if (transient(e) || this.store.failed) throw e;
      return [];
    }
  }
  // The final reply of the turn that ran at the takeover of p, for a page that ends it without one (see endsWithoutReply): the oldest one
  // reported since. The replies of the turns that page ends later came after it, and the stream has those. With no more replies than such
  // turns, the agent reported none for this turn since the takeover.
  async #replyBeforeTakeover(p: Registration, page: Record<string, unknown>) {
    const later = endsWithoutReply(p, page);
    if (later === undefined) return;
    const replies = await this.#repliesSinceTakeover(p);
    return replies.length > later ? replies[0] : undefined;
  }
  // The agent of a takeover is free, and the stream has not shown a turn since: the agent was free all along, or herdr does not follow the
  // turn that ran, as an older one never does and a newer one does not when an older record of the turn cannot be read. What the agent
  // reported since the takeover is in agent.replies alone then.
  async #settleTakeover(p: Registration) {
    if (!p.takeover || p.awaitingIdle || p.turn || p.continuation) return;
    if (p.state !== 'live' || p.cleanup || p.ending || p.retired || p.unverified || p.streamPause) return;
    const replies = await this.#repliesSinceTakeover(p);
    this.store.tx(() => {
      for (const reply of replies) appendRetained(this.store, p, reply);
      delete p.takeover;
      this.store.save(p);
    });
    this.#wake();
  }
  // Divides the replies of the agent of p between the two places that they come from, before the stream of its takeover opens. The stream
  // publishes what the agent writes to its transcript from then on. A reply written before comes from agent.replies, which has it once the
  // Stop hook of the agent reported it. So the replies up to the newest one of now come from agent.replies, and the stream opens when that
  // one is in the transcript for certain, or it would publish it as well: a reply newer than the picker has to stay the newest for
  // transcriptLagMs. The wait does not hold the operation queue (see #register). Once saved, the division stays as it is, since a first
  // attempt may have opened the stream although its answer was lost.
  async #divideReplies(p: Registration) {
    if (p.takeover) return;
    const a = (await this.#snapshot()).agents.find((a) => same(p, a));
    const through = a?.reply_seq ?? 0;
    const now = Date.now();
    if (a && through > (boundary(p.selector!, a) ?? through)) {
      if (p.newestReply?.seq !== through) {
        p.newestReply = { seq: through, seenAt: now, until: p.newestReply?.until ?? now + newestReplyMs };
        this.#save(p);
      }
      const { seenAt, until } = p.newestReply;
      if (now < Math.min(seenAt + transcriptLagMs, until))
        throw Object.assign(unreachable('reply_not_written'), { loading: true });
    }
    delete p.newestReply;
    p.takeover = { through };
    this.#save(p);
  }
  async #open(p: Registration) {
    // A process that the cutover from the polled runtime of 6A imported has an instance of its own, but was
    // frozen with a takeover binding. Reopen the persisted binding in its original mode.
    const start = isRecord(p.binding) ? p.binding.start : p.name || p.instance ? 'process' : 'takeover';
    if (start !== 'process' && start !== 'takeover') throw unreachable('invalid_binding');
    // Ask for the opt-in records the running herdr lists for this kind. Every open asks again, so a
    // reopen after a handoff to a herdr that lists more or fewer of them follows it.
    const features = openFeatures(this.#health?.report.info, p.kind);
    const stream = await this.#stream('agent.events.open', {
      target: p.terminal,
      instance: p.instance ?? p.process,
      session_id: p.session,
      reader: this.store.stream,
      start,
      ...(features.length > 0 && { features }),
    });
    const b = stream.binding;
    // Herdr advances the epoch after verifying the resumed owner and file.
    // All other identity fields must still match the original log.
    let resumed = false;
    const expected = isRecord(p.binding) ? { ...p.binding } : undefined;
    if (expected && isRecord(b)) {
      if (!p.session && b.session) expected.session = b.session;
      if (
        typeof expected.epoch === 'number' &&
        typeof b.epoch === 'number' &&
        Number.isSafeInteger(b.epoch) &&
        b.epoch > expected.epoch
      ) {
        expected.epoch = b.epoch;
        resumed = true;
      }
    }
    if (
      !isRecord(b) ||
      (p.session
        ? b.session !== p.session
        : b.session !== undefined && (typeof b.session !== 'string' || !b.session)) ||
      b.cli !== p.kind ||
      b.start !== start ||
      stream.instance !== (p.instance ?? p.process) ||
      typeof stream.log_id !== 'string' ||
      !stream.log_id ||
      (p.log && (p.log !== stream.log_id || !isDeepStrictEqual(expected, b))) ||
      !Number.isSafeInteger(stream.floor) ||
      typeof stream.floor !== 'number' ||
      stream.floor < 0 ||
      !Number.isSafeInteger(stream.ack) ||
      typeof stream.ack !== 'number' ||
      stream.floor > stream.ack ||
      stream.ack < p.ack ||
      !Number.isSafeInteger(stream.last_seq) ||
      stream.ack > p.position ||
      typeof stream.last_seq !== 'number' ||
      stream.last_seq < p.position
    )
      throw Error('binding_changed');
    const session = b.session;
    if (!p.session && typeof session === 'string') {
      if (p.state === 'live')
        this.store.tx(() => {
          bindSession(this.store, p, session);
          this.store.save(p);
        });
      else p.session = session;
    }
    p.log = stream.log_id;
    p.binding = b;
    if (features.length) p.features = features;
    else delete p.features;
    return resumed;
  }
  // Only a committed position can be acknowledged. Resend an outstanding
  // acknowledgement even if the last page ended the process.
  async #drain(p: Registration, first?: Record<string, unknown> | Error, observing = false) {
    if (p.paused) throw unreachable(p.paused);
    if (!p.log) return;
    const identity = { log_id: p.log, reader: this.store.stream };
    try {
      let more = true;
      let blocked: string | undefined;
      do {
        if (p.position > p.ack) {
          this.store.check();
          const ack = await this.#stream('agent.ack', { ...identity, through: p.position });
          if (
            ack.log_id !== p.log ||
            ack.ack !== p.position ||
            typeof ack.floor !== 'number' ||
            !Number.isSafeInteger(ack.floor) ||
            ack.floor < 0 ||
            ack.floor > p.position
          )
            throw Error('invalid_ack');
          p.ack = p.position;
          this.#save(p);
        }
        if (p.state === 'exited' || p.retired) return;
        if (blocked) throw Error(blocked);
        if (!more) break;
        if (first instanceof Error) throw first;
        const page = first ?? (await this.#stream('agent.events', { ...identity, after_seq: p.position }));
        first = undefined;
        // The terminal can disappear before we replay its last requests. Only
        // a request that still waits on this instance can be answered.
        const owner =
          Array.isArray(page.events) &&
          page.events.some((i) => i?.event?.action === 'request_open') &&
          (await this.#snapshot()).agents.find((a) => same(p, a) && a.remote_answers);
        const waiting = owner
          ? await this.#requests(p, owner.pane_id).catch((e) => {
              if (e.refusal === 'agent_not_found' || e.refusal === 'pane_not_found') return [];
              throw e;
            })
          : [];
        const retained = await this.#replyBeforeTakeover(p, page);
        const exited = Array.isArray(page.events) && page.events.find((i) => i?.event?.type === 'exited')?.event;
        if (exited && exited.reason !== 'binding_changed') await this.#noteRestart(p);
        more = commitPage(this.store, p, page, { waiting, retained });
        if (!more && p.state === 'live') {
          if (
            p.retired ||
            (p.recovery === 'new_binding' && page.through === page.last_seq && page.paused !== 'history_conflict')
          )
            continue;
          if (page.paused === 'history_conflict') blocked = 'history_conflict';
          else if (page.gap_from_byte != null) blocked = 'journal_gap';
          else if (!p.unverified && p.ending && page.through === page.after_seq && Date.now() - p.ending >= exitWait) {
            this.store.tx(() => {
              this.store.append(p, { type: 'journal', status: 'gap', reason: 'exit_timeout' });
              exit(this.store, p, p.cleanup ?? 'gone');
              this.store.save(p);
            });
          }
        }
        this.#wake();
      } while (more || blocked || p.position > p.ack);
      await this.#settleTakeover(p);
      await this.#reconcile(p);
      // A sampled fault blocks foreground work, but the reader must keep
      // waiting for changes at the same committed cursor.
      const fault = streamFault(p);
      if (fault && !observing && !p.ending && (!p.awaitingIdle || p.unverified) && p.state === 'live')
        throw unreachable(fault);
    } catch (e) {
      if (observing && e.journalFault && !this.store.failed) this.#pause(this.#record(p.process), e.journalFault);
      if (transient(e) || this.store.failed) throw e;
      const saved = this.#record(p.process);
      const reason = diagnostic(e.refusal ?? e.message);
      this.#pause(saved, reason);
    }
  }
  // A typed prompt need not start a turn. A busy CLI may keep it for the next
  // turn, and a key pressed in the pane can eat the Enter that submits it,
  // which leaves the text in the composer (Esc on 2026-12-22). Start a quiet
  // window only after the stream is caught up and the terminal has no work
  // left (see withoutWork). After 30 quiet seconds, the deliveries that no turn
  // claimed settle once as unconfirmed, so that their consumers hear of it and
  // the session can give the agent its next inputs. The reader samples after
  // each long wait of 25 seconds, so this happens at most about 80 seconds
  // after typing. A journal without turn_started never starts the window for
  // an agent that herdr reports done.
  //
  // The prompt is never submitted again. herdr shows the composer only as
  // screen text, and Claude shows a paste of more than two lines as
  // "[Pasted text #N +M lines]". Nothing proves that the composer still holds
  // exactly this prompt: Esc can also bring back an older message, or a
  // person can leave a draft there, and Enter would submit that instead. A
  // draft that stays makes herdr refuse the next prompt (agent_busy), and the
  // session then tells the owner once to send or clear it.
  //
  // A prompt typed into a working agent after its last reply takes part too:
  // the turn under way did not answer it, and when no turn follows, nothing
  // else would ever settle it.
  async #reconcile(p: Registration) {
    const unclaimed = p.pending ?? [];
    if (!unclaimed.length || p.state !== 'live' || p.cleanup || p.ending || p.retired) return;
    const a =
      !p.turn &&
      !p.continuation &&
      !p.requests.length &&
      !streamFault(p) &&
      (await this.#snapshot()).agents.find((a) => same(p, a));
    if (!a || !withoutWork(a, p)) {
      if (p.unmatchedSince !== undefined) {
        delete p.unmatchedSince;
        this.#save(p);
      }
      return;
    }
    if (p.unmatchedSince === undefined) {
      p.unmatchedSince = Date.now();
      this.#save(p);
      return;
    }
    if (Date.now() - p.unmatchedSince < 30000) return;
    // The long wait may have completed before this operation reached the
    // queue. Check the tail again before retiring its reservations.
    const page = await this.#stream('agent.events', {
      log_id: p.log,
      reader: this.store.stream,
      after_seq: p.position,
    });
    if (
      page.last_seq !== p.position ||
      page.continuity_verified !== true ||
      page.gap_from_byte != null ||
      page.paused !== (p.streamPause ?? null)
    )
      return;
    this.store.tx(() => {
      this.#unconfirmed(
        p,
        unclaimed.map((item) => item.input),
        'unmatched',
      );
      this.store.save(p);
    });
  }
  #unconfirmed(p: Registration, deliveries: string[], evidence: 'command' | 'unmatched') {
    p.pending = p.pending?.filter((item) => !deliveries.includes(item.input));
    delete p.unmatchedSince;
    this.store.append(p, {
      type: 'turn.ended',
      reason: 'unconfirmed',
      evidence,
      final: null,
      input: deliveries[0],
      joined: deliveries.slice(1),
      deliveries,
    });
  }
  // A missing terminal can precede the final commit. Persist the pending
  // exit and keep its normal reader alive without holding the operation queue.
  async #retire(p: Registration) {
    if (!p.ending) {
      await this.#noteRestart(p);
      p.ending = Date.now();
      this.#save(p);
    }
    await this.#drain(p);
  }
  // Notes on takeover p, which is over, whether a restart of herdr ended it. That is asked as soon as the runtime learns that p is over: a
  // process whose terminal was gone before herdr restarted did not end with the restart. Neither did one that had left its conversation, or
  // whose terminal another agent had taken, which its stream tells with binding_changed.
  async #noteRestart(p: Registration) {
    if (p.ending || p.streamPause === 'binding_changed') return;
    p.restarted = await this.#restoredOn(p);
  }
  // The server of herdr that restored the agent of takeover p, which is over, because the one before went away with it, as at a reboot. herdr
  // restores such an agent in its pane, on its conversation, under a new terminal ID. The runtime starts the agents that are its own anew
  // itself (see #restored), so this is only about those that it took over, which have a selector. Whenever it cannot tell, it returns
  // undefined, and the takeover ends as when its agent exits.
  //
  // The pane of the agent on another terminal is what proves it. A pane keeps its terminal as long as a server and those that it hands over
  // to run, and herdr has restored its panes before it answers anything. That another server runs and does not have the terminal proves
  // nothing: the agent can have exited, or its pane can have been closed, before that server started. On the server on which the runtime saw
  // the agent last, the agent ended without a restart, whatever became of its pane.
  //
  // Only its ID says which pane it is. A name can be given again, also to a pane in which someone goes on with the same conversation. A pane
  // that moves to another workspace gets another ID, though, and the runtime sees that only when it looks at the agent again (see #verify).
  // When herdr restarts before that, the takeover ends as when its agent exits.
  async #restoredOn(p: Registration) {
    if (!p.selector) return;
    const { server } = await this.#info(true);
    if (server === p.seenOn) return;
    const pane = (await this.#snapshot()).panes.find((pane) => pane.pane_id === p.ref);
    if (pane && pane.terminal_id !== p.terminal) return server;
  }
  async #verifyHandoff(p: Registration, server: string) {
    // A suspended agent may be absent from the snapshot. A takeover waiting
    // for idle still needs to reconcile its outstanding permission requests.
    if (streamFault(p) && !p.awaitingIdle) return;
    // A request already waiting at takeover can be answered in the terminal without a withdrawal in this journal.
    // Recheck it after each read, including an empty page on the same server.
    const pending = p.selector && p.requests.length > 0;
    if (!p.unverified && !p.ending && p.state === 'live' && (pending || this.#verified.get(p.process) !== server)) {
      await this.#verify(p);
      this.#verified.set(p.process, server);
    }
  }
  // Makes sure that the runtime still holds the agent of p, and claims it again when it was away from the foreground meanwhile.
  //
  // This is not for a process that is being closed or let go of. Its agent may be let go of already, and a claim made now would stay when
  // the process ends. What is left to do for it is for cleanup, which needs no verified agent.
  async #verify(p: Registration) {
    if (p.cleanup) return;
    const agent = (await this.#snapshot()).agents.find((a) => same(p, a));
    if (!agent) {
      await this.#retire(p);
      return;
    }
    if (p.ref !== agent.pane_id || p.seenOn !== this.#server) {
      p.ref = agent.pane_id;
      p.seenOn = this.#server;
      this.#save(p);
    }
    const requested = p.features;
    let resumed: boolean;
    try {
      resumed = await this.#open(p);
    } catch (e) {
      if (transient(e)) throw e;
      // During fg the pane can precede the worker's verified epoch update.
      // Resample only an existing log. Initial ownership conflicts stay final.
      if (e.refusal === 'instance_conflict' || e.refusal === 'binding_mismatch') {
        await this.#drain(p);
        if (p.state === 'exited') return;
        throw unreachable(e.refusal);
      }
      this.#pause(p, e.refusal === 'history_conflict' ? 'history_conflict' : 'binding_changed');
    }
    // Leaving the foreground clears remote answers. A disabled flag in the
    // same epoch is a lost claim and must not be overridden.
    if (!agent.remote_answers) {
      if (!resumed) {
        await this.#retire(p);
        return;
      }
      await this.#enableAnswers(p);
    }
    // The journal reads a root turn.started only from a log whose open asked for it.
    if (resumed || !isDeepStrictEqual(requested, p.features)) this.#save(p);
    if (p.requests.length) {
      const waiting = await this.#requests(p);
      const stale = p.requests.filter((id) => !waiting.some((r) => r.id === id));
      if (stale.length)
        this.store.tx(() => {
          for (const id of stale) withdraw(this.store, p, id);
          this.store.save(p);
        });
    }
    return agent;
  }
  collect(recovering = false) {
    return this.#run(async () => {
      const records = this.store.records();
      if (!records.length) return;
      let health: Health | undefined;
      try {
        health = await this.#refresh();
      } catch (e) {
        if (this.store.failed) throw e;
        if (this.#transferring) {
          if (!recovering) throw e;
          return;
        }
        for (const p of records) if (p.log && !p.paused) this.#markPaused(p, 'journal_changed');
        if (!recovering) throw e;
        return;
      }
      let error: Error | undefined;
      for (const p of records) {
        try {
          if (p.state === 'cleanup' || (p.state === 'live' && p.cleanup && !p.ending)) await this.#cleanup(p);
          else if (!ended(p) && (p.replacement || p.retired)) await this.#replaceStream(p);
          else if (p.paused || p.state === 'failed') continue;
          else if (p.state === 'live' || p.state === 'exited') {
            if (health && !health.bootstrap && p.state === 'live') {
              this.#checkStream(p, health.streams);
              if (health.report.kinds[p.kind].length || health.report.progressOnly.includes(p.kind))
                this.#pause(p, 'missing_capability');
            }
            await this.#drain(p);
            if (health) await this.#verifyHandoff(p, health.server);
          } else await this.#finish(p, health);
          this.#interruptions.delete(p.process);
        } catch (e) {
          if (this.store.failed) throw e;
          this.#interrupted(p.process, e);
          error = e;
        }
      }
      await this.#releaseEnded();
      if (error && !recovering) throw unreachable(error.message);
    });
  }
  // The process ID remains stable for the control plane. Only the journal
  // instance changes. Persist its nonce before close/open so either response
  // can be lost without creating a second registration.
  async #replaceStream(p: Registration) {
    const a = (await this.#snapshot()).agents.find((a) => sameTerminal(p, a));
    if (!a) {
      if (p.position > p.ack && !p.paused) await this.#drain(p, undefined, true);
      if (p.state !== 'live') return;
      await this.#noteRestart(p);
      this.store.tx(() => {
        exit(this.store, p, 'gone');
        this.store.save(p);
      });
      return;
    }
    p.ref = a.pane_id;
    if (p.paused) throw unreachable(p.paused);
    const reason = p.streamPause ?? 'binding_changed';
    // A new reader can encounter the same corrupt record in the same
    // transcript. Keep observing that reader and the live terminal. Opening
    // another log at the same boundary would loop and repeat the gap notice.
    // Report once that nothing more can be done here: until the records are
    // readable again, what the agent says does not arrive.
    if (
      !p.replacement &&
      !p.retired &&
      p.replacedFault?.reason === reason &&
      p.replacedFault.offset === p.faultOffset &&
      a.agent_session?.value === p.session
    ) {
      const fault = p.replacedFault;
      if (!fault.told)
        this.store.tx(() => {
          fault.told = true;
          this.store.append(p, { type: 'journal', status: 'paused', reason, recovery: 'unreadable' });
          this.store.save(p);
        });
      throw unreachable(reason);
    }
    const change = (p.replacement ??= { instance: randomUUID(), reason });
    this.#save(p);
    try {
      if (a.remote_answers) await this.#control(p, 'pane.set_remote_answers', { pane_id: a.pane_id, enabled: false });
      await this.#seal(p);
      await this.#drain(p, undefined, true);
      if (p.state !== 'live') return;
      if (!p.retired) throw unreachable('pending journal close');
      if (!a.agent_session?.value) throw Error('session_required');
      const next: Registration = {
        ...p,
        session: a.agent_session.value,
        instance: change.instance,
        replacedFault: { reason: change.reason, offset: p.faultOffset },
        faultOffset: undefined,
        log: undefined,
        binding: undefined,
        position: 0,
        ack: 0,
        streamPause: undefined,
        recovery: undefined,
        unverified: undefined,
        retired: undefined,
        replacement: undefined,
        awaitingIdle: undefined,
        // The last stream may have published some of the replies reported since the takeover, and nothing tells which.
        takeover: undefined,
      };
      await this.#open(next);
      if (!isRecord(p.binding) || !isRecord(next.binding)) throw Error('invalid_binding');
      const old = p.binding,
        current = next.binding;
      if (['pid', 'start_ticks', 'boot', 'child', 'born'].some((key) => current[key] !== old[key])) {
        await this.#seal(next);
        this.store.tx(() => {
          exit(this.store, p, 'gone');
          this.store.save(p);
        });
        return;
      }
      await this.#enableAnswers(next);
      this.store.tx(() => {
        finishRetired(this.store, next);
        if (next.session !== p.session) this.store.append(next, { type: 'resume', resume: next.session! });
        this.store.append(next, { type: 'journal', status: 'gap', reason: change.reason, recovery: 'new_binding' });
        this.store.append(next, { type: 'journal', status: 'resumed', reason: change.reason });
        this.store.save(next);
      });
      this.#verified.delete(p.process);
      this.#readers.get(p.process)?.abort();
      Object.assign(p, next);
    } catch (e) {
      if (this.store.failed || transient(e)) throw e;
      this.#pause(this.#record(p.process), diagnostic(e.refusal ?? e.message));
    }
  }
  retry(process: string) {
    return this.#run(async () => {
      const p = this.#record(process);
      if (p.state === 'live' && !p.cleanup && (p.replacement || p.retired || p.recovery === 'new_binding'))
        return this.#replaceStream(p);
      if (!p.paused) {
        if (p.state !== 'live') return;
        await this.#drain(p, undefined, true);
        const fault = streamFault(p);
        if (fault && !p.unverified && p.recovery !== 'retry') throw unreachable(fault);
        return;
      }
      const reason = p.paused;
      const health = await this.#info();
      requireIntegration(health, p.kind);
      delete p.paused;
      this.#checkStream(p, health.streams);
      await this.#drain(p);
      if (p.state === 'live' && !p.ending) await this.#verify(p);
      this.store.tx(() => {
        this.store.save(p);
        if (p.state === 'live') this.store.append(p, { type: 'journal', status: 'resumed', reason });
      });
    });
  }
  start(spec: StartSpec, operationId: string = randomUUID()) {
    return this.#register(operationId, spec);
  }
  attach(ref: string, operationId: string = randomUUID()) {
    return this.#register(operationId, ref);
  }
  async #register(operation: string, target: StartSpec | string) {
    // Yield the queue during loading. The saved operation and reader make
    // the retry idempotent, even if the first open created the journal.
    const pending = { operation, controller: new AbortController() };
    this.#registering.add(pending);
    const { signal } = pending.controller;
    try {
      for (let wait = 50; ; wait = Math.min(wait * 2, backoff)) {
        try {
          return await this.#registerOnce(operation, target, signal);
        } catch (e) {
          if (!e.loading) throw e;
          await delay(wait, undefined, { signal }).catch(() => {});
        }
      }
    } finally {
      this.#registering.delete(pending);
    }
  }
  #registerOnce(operation: string, target: StartSpec | string, signal: AbortSignal) {
    return this.#run(async () => {
      if (signal.aborted) throw failure('start_failed', 'operation cancelled');
      const old = this.store.get('operation', operation);
      if (old) {
        if (old.paused) throw unreachable(old.paused);
        const taken = old.succeeds ? restoredRef(old.succeeds) : old.selector;
        if (!!old.name === (typeof target === 'string') || (typeof target === 'string' && taken !== target))
          throw failure('invalid_params', 'operation already used');
        if (old.state === 'failed' || old.state === 'cleanup')
          throw failure(old.failureCode ?? 'start_failed', old.failure ?? 'operation failed');
        if (old.state !== 'live' && old.state !== 'exited') await this.#finish(old);
        return registration(old);
      }
      const health = await this.#info(true, true);
      const agents = (await this.#snapshot()).agents;
      const ended = typeof target === 'string' ? this.#endedTakeover(target) : undefined;
      const manual = ended
        ? this.#broughtBack(ended, agents)
        : typeof target === 'string'
          ? this.#unheld(target, agents)
          : undefined;
      const kind = (typeof target === 'string' ? manual?.agent : target.kind) as Kind;
      requireIntegration(health, kind);
      if (manual && !manual.agent_session?.value) throw failure('start_failed', conversationRequired);
      // Herdr silently falls back to home for an absent directory. Use the
      // same expanded path for launch preparation, the socket and replay.
      let cwd: string;
      try {
        const listed = manual?.foreground_cwd ?? manual?.cwd ?? ended?.cwd;
        cwd = local(typeof target === 'string' ? listed : target.cwd, 'cwd');
        if (!(await stat(cwd)).isDirectory()) throw Error('not a directory');
      } catch {
        throw failure('start_failed', 'working directory unavailable');
      }
      const p: Registration = {
        process: randomUUID(),
        operation,
        kind,
        cwd,
        state: 'creating',
        position: 0,
        ack: 0,
        requests: [],
      };
      if (typeof target === 'string') {
        // The server that restored an agent counts the replies of its agents from 1. Every one of them came after the restart, and nobody
        // had it yet. Those of a server that went away since are lost, which this selector tells as well (see #finish).
        p.selector = ended ? selector({ ...manual!, reply_seq: 0 }, ended.restarted!) : target;
        p.succeeds = ended?.process;
        p.ref = manual!.pane_id;
        p.terminal = manual!.terminal_id;
        p.session = manual!.agent_session?.value;
        p.paneName = manual!.name;
        p.seenOn = health.server;
        this.#save(p);
      } else {
        // Herdr accepts a unique agent name of at most 32 bytes. Persist the entire random name before starting.
        p.name = 'n' + randomBytes(15).toString('hex');
        // A conversation never gets a second process: when an agent that is not the runtime's to close has it, this one starts on a new
        // conversation. The registration is saved only with the launch request, so that a start that ends before that, when a pane does not
        // close or the client is killed, leaves nothing behind and a retry of the operation begins anew.
        const { resume } = target;
        const taken = (agents: Agent[]) => agents.some((a) => a.agent === kind && a.agent_session?.value === resume);
        const free = resume !== undefined && !taken(await this.#freeConversation(agents, resume));
        const launch = await launchArgs(this.#options.env, {
          kind,
          dir: p.cwd,
          model: target.model,
          permissionMode: kind === 'claude' ? target.permissionMode : undefined,
          allowedCommands: target.allowedCommands,
          prompt: target.instructions,
          resume: free ? resume : undefined,
          commandHook: await this.#options.watchesCommands?.(),
          timeoutMs: 60000,
        }).catch((e) => {
          // A preparation that did not finish in time fails for good as well, so that no retry holds up the queue for as long again.
          if (this.store.failed) throw e;
          return this.#failLaunch(p, '准备启动参数失败：' + preparationReason(e), false);
        });
        // The preparation can take a minute. What the start found before must still hold as the launch goes out: a server that started anew
        // meanwhile may have restored the closed pane again, since herdr saves its layout only 5 seconds after a change, and someone may
        // have opened the conversation. The snapshot comes first: when the server is still the same after it, it is of that server.
        if (launch.resumed) {
          p.resume = resume;
          if (taken((await this.#snapshot()).agents)) throw unreachable('conversation_taken');
        }
        p.server = health.server;
        if ((await this.#info(true)).server !== p.server) throw unreachable('herdr_restarted');
        try {
          // Save the same deadline used by the socket before the request
          // can reach Herdr. Recovery never sends another launch.
          p.launchUntil = Date.now() + launchTimeout;
          this.#save(p);
          const launching = this.#call('agent.start_in_new_workspace', {
            name: p.name,
            kind,
            cwd: p.cwd,
            hidden: true,
            label: (target.group ?? 'norn') + ' · ' + target.title,
            args: launch.args,
            timeout_ms: 60000,
          });
          await this.#pinLaunch(p, launching);
          const result = await launching;
          if (!isRecord(result.agent) || result.agent.name !== p.name || typeof result.agent.terminal_id !== 'string')
            throw unreachable('start result');
          p.terminal = result.agent.terminal_id;
          this.#save(p);
        } catch (e) {
          // The request did not reach Herdr, so there is no launch to look for.
          if (e.notSent) this.#releaseOperation(p);
          if (transient(e) || this.store.failed) throw e;
          delete p.launchUntil;
          return this.#failLaunch(p, launchReason(e.refusal), Boolean(e.refusal) && e.refusal !== 'agent_name_taken');
        }
      }
      await this.#finish(p, health);
      return registration(p);
    });
  }
  // Whether the terminal or the pane of agent a has a process of the runtime that is not over. Its agent may have exited already, and a may
  // be the next one there. a is not taken over before the runtime has read that: two processes would have a claim in one terminal then, and
  // nothing would tell whose the remote answers there are.
  #unfinishedAt(a: Agent) {
    return this.store.records().some((p) => (p.ref === a.pane_id || p.terminal === a.terminal_id) && !ended(p));
  }
  // The agent among agents that ref names, as the list of the agents gave it, while nobody holds it. Nothing is saved when it is refused, so
  // that the same operation can be tried again.
  #unheld(ref: string, agents: Agent[]) {
    const a = agents.find((a) => boundary(ref, a) !== undefined);
    if (!a || a.remote_answers || this.#unfinishedAt(a)) throw failure('start_failed', 'Agent 已更换或已被接管');
    return a;
  }
  // The takeover that a restart of herdr ended and whose agent ref asks for, or undefined when ref names an agent of the list.
  #endedTakeover(ref: string) {
    const process = succeededBy(ref);
    if (process === undefined) return;
    const p = this.store.get('process', process);
    if (!p?.restarted || p.state !== 'exited') throw failure('start_failed', 'unknown process');
    return p;
  }
  // The agent among agents that herdr restored from ended takeover p: the one of its kind on its conversation in the pane that p had, which
  // nobody holds. One that someone started on the conversation in another pane is theirs. While it is not there, this rejects as unreachable,
  // and the operation is tried again: herdr lists a restored pane before its agent is up, and may lose its conversation or its kind for a
  // moment while the agent starts.
  //
  // An agent that another process of the runtime went on with since is not taken away from it, nor taken once that process let it go: whoever
  // took it over decided what becomes of it.
  #broughtBack(p: Registration, agents: Agent[]) {
    const since = this.store.successorsOf(p);
    if (since.some((x) => x.state === 'live' || x.state === 'exited')) throw failure('start_failed', 'Agent 已被接管');
    // An earlier try still has to let go of the agent, or a takeover under way to go through.
    if (since.length) throw unreachable('takeover_pending');
    const a = agents.find((a) => a.pane_id === p.ref && a.agent === p.kind && a.agent_session?.value === p.session);
    if (!a) throw unreachable('agent_not_restored');
    if (a.remote_answers) throw failure('start_failed', 'Agent 已被接管');
    if (this.#unfinishedAt(a)) throw unreachable('takeover_pending');
    return a;
  }
  // Saves the terminal of start p as soon as herdr lists its agent. herdr answers launching only once the agent is ready, up to a minute
  // later. A live handoff before that ends the request without an answer and takes the name from the agent, which goes on: herdr carries
  // names over as it saves them, without those of agents that are not ready (see capture_tab in src/persist/snapshot.rs of herdr). Then
  // only the terminal still says which agent it is.
  async #pinLaunch(p: Registration, launching: Promise<unknown>) {
    let answered = false;
    const answer = launching.then(
      () => (answered = true),
      () => (answered = true),
    );
    while (!answered) {
      await Promise.race([answer, delay(launchPollMs, undefined, { ref: false })]);
      if (answered) return;
      const { agents } = await this.#snapshot().catch(() => ({ agents: [] as Agent[] }));
      const a = agents.find((a) => a.name === p.name);
      if (!a) continue;
      p.ref = a.pane_id;
      p.terminal = a.terminal_id;
      return this.#save(p);
    }
  }
  // Lets a retry of the operation of start p launch an agent anew. The record of p stays, under an operation of its own: its name is what
  // proves that a pane is the runtime's, also when herdr restores the pane later from a layout that it saved before.
  #releaseOperation(p: Registration) {
    p.operation = p.process;
    p.state = 'failed';
    delete p.launchUntil;
    this.#save(p);
  }
  // The pane that start p opened, as snapshot shows it, the agent that herdr lists in it, and whether that agent takes prompts. It is
  // undefined when there is no such pane, and also when the agent there has a name that the runtime did not give it: that is another
  // agent, which someone started in the terminal since. An agent without a name still counts, because herdr takes the name from one that
  // was not ready in time, or not yet at a live handoff.
  //
  // herdr knows when an agent that it launched is ready, which is when it was idle for the first time, and says launch_pending until then:
  // without any deadline when the agent asks something as it starts. Of an agent without a name it no longer knows that it starts, and
  // would type a prompt into it, so such an agent is ready only while it is idle.
  #paneOfStart(p: Registration, { agents, panes }: Snapshot): StartPane | undefined {
    const terminal = p.terminal ?? agents.find((a) => a.name === p.name)?.terminal_id;
    const pane = panes.find((pane) => pane.terminal_id === terminal);
    const agent = agents.find((a) => a.terminal_id === terminal);
    if (!pane || (agent?.name && agent.name !== p.name)) return;
    const ready =
      agent?.agent !== undefined &&
      (agent.name ? !agent.launch_pending : ['idle', 'done'].includes(agent.agent_status));
    return { pane, agent, ready };
  }
  // Whether the agent of start p has ended, given what #paneOfStart found in a snapshot right before. herdr lists the agent in its pane
  // until then, at first by its name alone. Only after a live handoff it lists the pane without an agent until it recognizes the program.
  //
  // It rejects as unreachable when another server of herdr than the one that got the launch no longer has the terminal of the launch, or
  // when that terminal was never known. Only a live handoff keeps a terminal. Otherwise the launched agent is gone, or nothing tells it
  // from one that a server restored since, without the launch options of the runtime. No input has reached it yet. So its pane is closed
  // like any restored one, and a retry of the operation launches the agent anew. On the server that got the launch, a missing answer is
  // never a reason for a second launch.
  async #ended(p: Registration, found?: StartPane) {
    if (p.terminal && found?.agent) return false;
    // When the server is still the same now, it is the one that gave the snapshot. A client up to 44ee02c did not save the server; a start
    // that it left waiting for its answer counts as one on the same server, so that the update of the client does not launch a second agent.
    const moved = p.server !== undefined && (await this.#info(true)).server !== p.server;
    if (moved && !(p.terminal && found)) {
      this.#releaseOperation(p);
      throw unreachable('herdr_restarted');
    }
    return p.terminal !== undefined && !moved;
  }
  // The agent of start p, ready for prompts, or undefined when the start has failed. As long as the agent can still become ready it rejects
  // as unreachable, so that the operation is tried again.
  async #startedAgent(p: Registration, snapshot: Snapshot) {
    const found = this.#paneOfStart(p, snapshot);
    if (await this.#ended(p, found)) return;
    if (found?.agent && found.ready)
      return same({ ...p, terminal: found.agent.terminal_id }, found.agent) ? found.agent : undefined;
    if (Date.now() < (p.launchUntil ?? 0)) throw unreachable('launch pending');
    p.failure = launchReason('launch_timeout');
  }
  // Persist the reason before cleanup so a lost reply or a cleanup failure cannot replace it.
  async #failLaunch(p: Registration, reason: string, cleanup: boolean): Promise<never> {
    p.failure = reason;
    if (cleanup) await this.#giveUp(p);
    else {
      p.state = 'failed';
      this.#save(p);
    }
    throw failure('start_failed', reason);
  }
  // Gives up registration p, which failed for good. A lost answer of the cleanup cannot change why it failed: the registration keeps the
  // intent to clean up, which is tried again on its own. A takeover that has not claimed the agent yet has nothing to clean up. One that
  // asked for it may have it, although the answer was lost and also when the agent is no longer the one that it asked for.
  async #giveUp(p: Registration) {
    if (!p.name && p.state === 'creating') {
      p.state = 'failed';
      this.#save(p);
      return;
    }
    p.state = 'cleanup';
    this.#save(p);
    try {
      await this.#cleanup(p);
    } catch (e) {
      if (!p.failure || this.store.failed) throw e;
      this.#options.log(p.process + ' pending cleanup');
    }
  }
  // Reconcile the exact operation name, then pin the terminal and native session.
  async #finish(p: Registration, health?: Health) {
    // Only a real resume or takeover has an existing conversation. Fresh starts
    // let the journal capture its boundary even if the CLI already shows an ID.
    if (p.name) p.session = p.session ?? p.resume;
    else if (!p.session) throw failure('start_failed', conversationRequired);
    const listedIn = (snapshot: Snapshot) =>
      p.name ? this.#paneOfStart(p, snapshot)?.agent : snapshot.agents.find((a) => same(p, a));
    const snapshot = await this.#snapshot();
    const listed = listedIn(snapshot);
    // The agent of a takeover went on to another conversation, so it is not the one that was asked for any more, and it is let go of. When
    // the agent is gone, its last records may still come in the log that was opened.
    const moved = !p.name && !listed && snapshot.agents.some((a) => sameTerminal(p, a));
    if (!listed && !moved && p.state === 'claimed' && p.log) {
      p.state = 'live';
      await this.#noteRestart(p);
      p.ending = Date.now();
      this.store.tx(() => {
        this.store.append(p, {
          type: 'started',
          kind: p.kind,
          cwd: p.cwd,
          operationId: p.operation,
          resume: p.resume,
        });
        if (p.session && !p.resume) this.store.append(p, { type: 'resume', resume: p.session });
        this.store.save(p);
      });
      await this.#drain(p);
      return;
    }
    const a = p.name ? await this.#startedAgent(p, snapshot) : listed;
    if (!a) {
      // Without a log or a started event there is no published process.
      // Retries must observe the original failure, never a successful exit.
      p.failure ??= 'gone_before_registration';
      if (p.succeeds) p.operation = p.process;
      await this.#giveUp(p);
      if (p.succeeds) throw unreachable(p.failure);
      throw failure('start_failed', p.failure);
    }
    // A retry by operation ID can reach this path outside collect().
    // Verify handoff before acquiring a claim, not after opening its log.
    health ??= await this.#info(true);
    p.ref = a.pane_id;
    p.terminal = a.terminal_id;
    // herdr can have restarted right as the launch went out. The agent runs then beside the pane that was restored from the last one.
    if (p.name && p.resume) {
      this.#save(p);
      await this.#freeConversation(snapshot.agents, p.resume);
    }
    let first: Record<string, unknown>;
    try {
      if (p.state === 'creating') {
        if (a.remote_answers) throw Error('already claimed');
        p.state = 'claiming';
        p.claim = true;
        this.#save(p);
      }
      if (p.state === 'claiming') {
        if (!a.remote_answers) await this.#enableAnswers(p);
        p.state = 'claimed';
        this.#save(p);
      }
      if (!p.name) await this.#divideReplies(p);
      await this.#open(p);
      // Recovery can still read this log even if the terminal vanishes before the first page.
      this.#save(p);
      if (health.bootstrap || !p.name) health = await this.#info(false, true);
      if (health.streams.get(p.log!)?.paused === 'history_conflict')
        throw Object.assign(Error('history_conflict'), { refusal: 'history_conflict' });
      requireIntegration(health, p.kind);
      if (!p.name) this.#awaitFirstSample(p, health);
      first = await this.#stream('agent.events', { log_id: p.log, reader: this.store.stream, after_seq: p.position });
      if (first.paused === 'history_conflict')
        throw Object.assign(Error('history_conflict'), { refusal: 'history_conflict' });
      if (!p.name && first.recovery === 'new_binding' && !movedFaults.includes(first.paused)) {
        this.#options.log(`takeover refused ${p.process} ${diagnostic(first.paused)}`);
        p.failure = conversationUnreadable;
        throw Error(p.failure);
      }
      const current = listedIn(await this.#snapshot());
      if (!current) {
        p.ending = Date.now();
      } else if (!current.remote_answers) throw Error('claim lost');
      // The picker remembers a reply cursor independently of the terminal identity. Include the retained interval up to the division of the
      // replies in the same transaction as the takeover (see #divideReplies).
      let missed: RetainedReply[] = [];
      if (!p.name) {
        const after = current && boundary(p.selector!, current);
        if (!current || after === undefined) throw Error('Agent 已更换');
        const through = p.takeover!.through;
        const changed = !listedOn(health.server, p.selector!);
        if (changed || through < after) p.repliesIncomplete = true;
        if (through > after) {
          const replies = await this.#retained(p, current.pane_id, after);
          // The server numbers replies across terminals. Only the tail is known to belong to this one.
          if (replies.length >= 8 || !replies.some((r) => r.seq === through)) p.repliesIncomplete = true;
          missed = replies.filter((r) => r.seq <= through);
        }
      }
      const pending = current?.request_ids?.length ? await this.#requests(p, current.pane_id) : [];
      this.store.tx(() => {
        p.state = 'live';
        p.seenOn = health!.server;
        const resume = p.resume === p.session ? p.resume : undefined;
        this.store.append(p, { type: 'started', operationId: p.operation, kind: p.kind, cwd: p.cwd, resume });
        if (!resume && p.session) this.store.append(p, { type: 'resume', resume: p.session });
        // Herdr takes no prompt from the runtime until the agent is free after the takeover. The turn that runs now goes on in the stream.
        if (!p.name) p.awaitingIdle = true;
        for (const reply of missed) appendRetained(this.store, p, reply);
        for (const r of pending) opened(this.store, p, r);
        this.store.save(p);
      });
      this.#verified.set(p.process, health.server);
      this.#wake();
    } catch (e) {
      if (transient(e) || this.store.failed) throw e;
      if (p.name) await this.#ended(p, this.#paneOfStart(p, await this.#snapshot()));
      if (e.code === 'kind_unavailable' || e.code === 'kind_unsupported') {
        p.failureCode = e.code;
        p.failure = e.message;
      }
      if (e.message === 'Agent 已更换') p.failure = e.message;
      if (e.refusal === 'history_conflict' || e.refusal === 'session_required') p.failure = e.refusal;
      // A conflicting stream still owns this CLI. Persist the refusal before
      // releasing our claim so recovery cannot try a different instance.
      if (e.refusal === 'instance_conflict')
        p.failure = p.name
          ? 'instance_conflict'
          : 'instance_conflict：Herdr 已有未关闭的实例，本机缺少可用的接管记录，runtime.db 可能已丢失';
      // herdr lists a restored agent before it is up, and refuses to follow it until then. So its takeover fails for good only when the
      // reason will not pass, and otherwise a retry of the operation begins anew once this try has let go of the agent.
      const passes =
        p.succeeds !== undefined &&
        p.failureCode !== 'kind_unsupported' &&
        p.failure !== conversationUnreadable &&
        p.failure !== 'history_conflict';
      if (passes) p.operation = p.process;
      await this.#giveUp(p);
      if (passes) throw unreachable(diagnostic(e.refusal ?? e.message));
      throw failure(p.failureCode ?? 'start_failed', p.failure ?? 'registration failed');
    }
    await this.#drain(p, first, true);
  }
  // Until the journal sampled the records of the agent for the first time, the page of a takeover looks as it does while the agent works.
  // Only the sample shows records that no reader can read, and a takeover that did not wait for it would succeed and then forward nothing.
  // The health lists a stream once it was sampled. The wait does not hold the operation queue (see #register). An agent whose sample does not
  // come in time is taken over all the same: nothing speaks against it, and a fault that shows later is reported then (see #replaceStream).
  #awaitFirstSample(p: Registration, health: Health) {
    if (health.streams.has(p.log!)) return;
    if (p.sampleUntil === undefined) {
      p.sampleUntil = Date.now() + firstSampleMs;
      this.#save(p);
    }
    if (Date.now() < p.sampleUntil) throw Object.assign(unreachable('not_sampled'), { loading: true });
  }
  async #seal(p: Registration) {
    const method = 'agent.events.close';
    if (!p.log) throw unreachable(method);
    const result = await this.#stream(method, { log_id: p.log, instance: p.instance ?? p.process }).catch((e) => {
      if ((p.replacement || p.state === 'cleanup') && e.refusal) throw e;
      throw unreachable(e.refusal ? method + ' ' + diagnostic(e.refusal) : method);
    });
    if (result.log_id !== p.log || result.instance !== (p.instance ?? p.process) || result.closed !== true)
      throw unreachable(method);
  }
  async #closeStream(p: Registration) {
    await this.#seal(p);
    if (p.closePending === 'gap') {
      this.#exitWithGap(p);
      return;
    }
    // Closing can flush verified progress immediately before the detached
    // exit. Commit both in source order before acknowledging the final page.
    await this.#drain(p);
    if (p.state !== 'exited') throw unreachable('agent.events.close pending exit');
  }
  #exitWithGap(p: Registration) {
    this.store.tx(() => {
      this.store.append(p, { type: 'journal', status: 'gap', reason: 'closed_while_paused' });
      exit(this.store, p, p.cleanup);
      this.store.save(p);
    });
  }
  // Closes the pane of start p, which failed or was cancelled, whatever the agent there is at. The registration keeps this intent until
  // herdr closed the pane or no longer has it.
  async #closeStart(p: Registration) {
    const found = this.#paneOfStart(p, await this.#snapshot());
    if (found) {
      p.ref = found.pane.pane_id;
      p.terminal = found.pane.terminal_id;
      this.#save(p);
      try {
        await this.#control(p, 'pane.close', { pane_id: p.ref });
      } catch (e) {
        // The pane has moved or gone since the snapshot. The next one tells.
        if (e.code === 'process_not_found') return;
        throw e;
      }
    } else if (!p.terminal && p.launchUntil) {
      // The launch may still arrive. Allow it one more window before giving up on it.
      if (Date.now() < p.launchUntil + launchTimeout) return;
      p.cleanupAbandonedAt = Date.now();
    }
    p.state = 'failed';
    this.#save(p);
  }
  // Turns off the remote answers that process p asked for. herdr keeps them for as long as the agent runs in the terminal, also when it went
  // on to another conversation, so the terminal alone says whose they are. When another process of the runtime asked for those of the agent
  // that runs there now, they are that one's.
  //
  // Once this is done, p has nothing to do with them any more, whoever turns them on: herdr does so by itself for the time of an agent call
  // (see turns_remote_answers_off in src/app/agent_calls.rs of herdr).
  async #releaseClaim(p: Registration, again = false): Promise<void> {
    if (!p.claim) return;
    const { agents, panes } = await this.#snapshot();
    const pane = panes.find((pane) => pane.terminal_id === p.terminal);
    // herdr can list a terminal without its agent, as right after a live handoff, and keeps the remote answers then. So only an agent that is
    // listed without them says that they are off, as when the answer to an earlier try was lost.
    const off = !pane || agents.some((a) => a.terminal_id === p.terminal && !a.remote_answers);
    const others = this.store.records().filter((x) => x.process !== p.process && x.terminal === p.terminal);
    if (!off && !others.some((x) => ['claiming', 'claimed', 'live'].includes(x.state)))
      try {
        const params = { pane_id: pane.pane_id, enabled: false };
        await this.#call('agent.control', { terminal_id: p.terminal, operation: 'pane.set_remote_answers', params });
      } catch (e) {
        // The terminal has gone or moved to another pane since the snapshot. The next one tells.
        if (again || !['instance_mismatch', 'pane_not_found'].includes(e.refusal)) throw e;
        return this.#releaseClaim(p, true);
      }
    p.claim = false;
    this.#save(p);
  }
  // Releases the claims of the processes that are over. A process can end in many ways while its agent goes on in the terminal, and no agent
  // may stay claimed that no process holds: nobody would answer its requests, and nobody could take it over. So this does not depend on how
  // they end. Every operation of the runtime ends with it (see run). What herdr does not do now is left to the readers of these processes,
  // which try again every few seconds (see listen), and to collect.
  async #releaseEnded() {
    this.#claimsLeft = false;
    for (const p of this.store.records().filter((p) => ended(p) && p.claim))
      try {
        await this.#releaseClaim(p);
      } catch (e) {
        if (this.store.failed) throw e;
        this.#claimsLeft = true;
        this.#interrupted(p.process, e);
        if (transient(e)) return;
      }
  }
  // Closes the pane of p while its agent runs there and the runtime holds it.
  async #closePane(p: Registration) {
    const a = (await this.#snapshot()).agents.find((a) => same(p, a));
    if (!a?.remote_answers) return;
    p.ref = a.pane_id;
    await this.#control(p, 'pane.close', { pane_id: p.ref });
  }
  async #cleanup(p: Registration) {
    if (p.closePending) return this.#closeStream(p);
    if (p.state === 'cleanup' && p.name) return this.#closeStart(p);
    // The agent goes on without the runtime. Whoever uses it in its terminal gets its requests there at once, however long the journal takes
    // for the rest. The records that herdr publishes for that are read below.
    if (p.cleanup !== 'closed') await this.#releaseClaim(p);
    if (p.state === 'cleanup') {
      // A takeover that was refused or cancelled. Its stream would be in the way of the next takeover (instance_conflict). A stream that
      // herdr refuses to close is none that this registration holds.
      if (p.log)
        await this.#seal(p).catch((e) => {
          if (!e.refusal) throw e;
        });
      p.state = 'failed';
      this.#save(p);
      return;
    }
    // Its stream is over, so there is nothing left to read.
    if (p.retired || p.replacement) {
      await this.#seal(p);
      return this.#exitWithGap(p);
    }
    if (p.cleanup === 'closed') {
      try {
        await this.#closePane(p);
      } catch (e) {
        if (e.code !== 'process_not_found') throw e;
        if (!p.paused) return;
      }
      return p.paused ? this.#exitWithGap(p) : this.#retire(p);
    }
    // Freeze the remaining delivery set before attempting the remote close.
    if (!p.paused) {
      await this.#drain(p, undefined, true);
      if (p.state === 'exited') return;
      if (p.unverified) throw unreachable('continuity_unverified');
    }
    p.closePending = p.paused ? 'gap' : 'drain';
    this.#save(p);
    this.#readers.get(p.process)?.abort();
    await this.#closeStream(p);
  }
  async #end(p: Registration, how: 'closed' | 'detached') {
    if (p.closePending) return this.#closeStream(p);
    if (p.state === 'exited') {
      if (p.ack < p.position) await this.#drain(p);
      return;
    }
    if (p.state === 'failed') return;
    if (p.state === 'live') {
      if (!p.retired && !p.replacement && !p.paused && !p.ending) {
        try {
          await this.#drain(p, undefined, how === 'detached');
          if (how === 'detached' && p.unverified) throw unreachable('continuity_unverified');
        } catch (e) {
          if (this.store.failed || how === 'detached') throw e;
          p = this.#record(p.process);
        }
        if (p.state !== 'live') return;
      }
      if (how === 'detached') delete p.ending;
      p.cleanup = how;
    } else {
      if (!p.name && p.state === 'creating') {
        p.state = 'failed';
        this.#save(p);
        return;
      }
      p.state = 'cleanup';
    }
    this.#save(p);
    await this.#cleanup(p);
  }
  cancel(operation: string) {
    return this.#run(async () => {
      // Loading may have yielded before a registration could be persisted.
      for (const pending of this.#registering) if (pending.operation === operation) pending.controller.abort();
      const p = this.store.get('operation', operation);
      if (p) await this.#end(p, p.name ? 'closed' : 'detached');
    });
  }
  close(process: string) {
    return this.#run(() => this.#end(this.#record(process), 'closed'));
  }
  detach(process: string) {
    return this.#run(() => this.#end(this.#record(process), 'detached'));
  }
  async #current(p: Registration) {
    if (p.state !== 'live' || p.cleanup || p.ending) return;
    await this.#drain(p);
    if (p.state !== 'live') return;
    if (p.retired || p.replacement) throw unreachable('binding_changed');
    return this.#verify(p);
  }
  // Types the input into the agent's terminal at once, also while it works: the agent's own queue orders
  // it. A prompt typed into a free agent ends with the turn that starts next; one typed into a working agent
  // ends with the turn that answers after it (see claimAtStart and joinAtReply in journal.ts).
  deliver(process: string, input: Input): Promise<DeliverResult> {
    return this.#run<DeliverResult>(async () => {
      const p = this.#record(process);
      const db = this.store.db;
      const earlier = db.prepare('select status from deliveries where process=? and input=?').get(process, input.id);
      if (earlier?.status === 'delivered') return { delivered: true };
      if (earlier) return { delivered: false, reason: 'uncertain' };
      if (p.state === 'live' && (!p.log || !p.binding)) throw unreachable('registration missing');
      const a = await this.#current(p);
      if (!a) return { delivered: false, reason: 'gone' };
      if (p.requests.length || a.request_ids?.length || a.agent_status === 'blocked')
        return { delivered: false, reason: 'waiting' };
      if (p.awaitingIdle || streamFault(p)) return { delivered: false, reason: 'busy' };
      const working = Boolean(p.pending?.length || p.turn || p.continuation || a.agent_status === 'working');
      // An agent takes a command only between turns, and the settlement of a
      // command (see #command) must never end a turn under way.
      const command = input.text.startsWith('/');
      if (working && command) return { delivered: false, reason: 'busy' };
      // Each ID can occur twice on a turn end. Keep both copies well
      // below the event limit even for unusually long, escaped IDs.
      const pending = outstanding(p);
      if (pending.length >= 64 || Buffer.byteLength(JSON.stringify([...pending, input.id])) > 256 * 1024)
        return { delivered: false, reason: 'busy' };
      // A rejected prompt may be retried using the same delivery ID. Use
      // a fresh nonce for each attempt, and never send the raw delivery ID.
      const request = createHash('sha256')
        .update(JSON.stringify([process, input.id, randomUUID()]))
        .digest('hex');
      this.store.tx(() => {
        delete p.unmatchedSince;
        (p.pending ??= []).push({ input: input.id, request, ...(working && { typedIntoWork: Date.now() }) });
        this.store.save(p);
        db.prepare("insert into deliveries values(?,?,'sending')").run(process, input.id);
      });
      try {
        const r = await this.#control(p, 'agent.prompt', { target: p.ref, text: input.text }, request);
        if (r.type !== 'agent_prompted' || !isRecord(r.agent) || r.agent.terminal_id !== p.terminal)
          throw Error('uncertain');
      } catch (e) {
        if (e.code === 'process_not_found') return { delivered: false, reason: 'gone' };
        if (e.notSent) {
          this.#rejectPrompt(p, request);
          throw e;
        }
        const known = new Map<string, 'waiting' | 'busy' | 'gone'>([
          ['agent_blocked', 'waiting'],
          ['agent_not_ready', 'busy'],
          ['agent_busy', 'busy'],
          ['agent_not_found', 'gone'],
          ['pane_not_found', 'gone'],
        ]).get(e.refusal);
        if (known) {
          if (!p.name && e.refusal === 'agent_busy') p.awaitingIdle = true;
          this.#rejectPrompt(p, request, e.refusal === 'agent_busy');
          return { delivered: false, reason: known };
        }
        this.store.tx(() => {
          this.#accepted(p);
          db.prepare("update deliveries set status='unknown' where process=? and input=?").run(process, input.id);
        });
        return { delivered: false, reason: 'uncertain' };
      }
      this.store.tx(() => {
        this.#accepted(p);
        if (command) this.#command(p, input.id);
        db.prepare("update deliveries set status='delivered' where process=? and input=?").run(process, input.id);
      });
      return { delivered: true };
    });
  }
  // Whether the agent takes text that starts with / as a command or as an
  // ordinary prompt is its own decision: Claude reads it as a command only
  // when its first word is a command name, and a command such as /compact
  // starts no turn. A journal that asked for turn_started shows within about
  // a second whether the prompt started a turn, so a command waits like any
  // other delivery for the turn that takes it or for the quiet window of
  // #reconcile. Without turn_started, an agent that herdr reports done never
  // starts that window, so a command settles at once as unconfirmed. It was
  // typed only into a free agent, so it ends no turn under way.
  #command(p: Registration, input: string) {
    if (p.features?.includes('turn_started')) return;
    this.#unconfirmed(p, [input], 'command');
    this.store.save(p);
  }
  answer(process: string, id: string, answer: Answer) {
    return this.#run(async () => {
      if (
        !isRecord(answer) ||
        ('answers' in answer
          ? 'decision' in answer ||
            !isRecord(answer.answers) ||
            !Object.values(answer.answers).every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'))
          : !decisions.includes(answer.decision) ||
            (answer.message !== undefined && typeof answer.message !== 'string'))
      )
        throw failure('invalid_params', 'invalid answer');
      const p = this.#record(process);
      if (!(await this.#current(p)) || !p.requests.includes(id) || !(await this.#requests(p)).some((r) => r.id === id))
        throw failure('request_not_found', 'request no longer pending');
      await this.#control(p, 'agent.answer', { ...answer, target: p.ref, request_id: Number(id) });
      this.store.tx(() => {
        withdraw(this.store, p, id, 'answered');
        this.store.save(p);
      });
    });
  }
  interrupt(process: string) {
    return this.#run(async () => {
      const p = this.#record(process);
      if (!(await this.#current(p))) throw failure('process_not_found', 'gone');
      await this.#control(p, 'agent.send_keys', { target: p.ref, keys: ['esc'] });
    });
  }
  head() {
    this.store.check();
    return this.store.stream + ':' + this.store.db.prepare('select coalesce(max(seq),0) as seq from events').get()!.seq;
  }
  acknowledge(after: string) {
    this.store.read(after);
    this.store.db
      .prepare('update confirmation set seq=? where seq<?')
      .run(Number(after.split(':')[1]), Number(after.split(':')[1]));
  }
  // Snapshot reads must not wait behind a slow launch. Recheck durable claims after the socket round trip.
  async caller(env: NodeJS.ProcessEnv, ref?: string, optional = false) {
    const pane = ref ?? env.HERDR_PANE_ID;
    if (!pane) return { reason: '没有在 Herdr 的 pane 里运行（没有 HERDR_PANE_ID）' };
    if (!ref) {
      const mismatch = callerSession(env, this.#options.session, optional);
      if (mismatch) return mismatch;
    }
    if (this.#stopped) throw unreachable('runtime stopped');
    if (!this.#server) await this.#info(true);
    const snapshot = await this.#snapshot();
    if (this.#stopped) throw unreachable('runtime stopped');
    this.store.check();
    const matches = snapshot.agents.filter((a) => a.pane_id === pane);
    const rows = this.store
      .records()
      .filter((p) => p.ref === pane || (p.terminal === matches[0]?.terminal_id && !!p.terminal));
    if (!matches.length && !rows.length && optional && !ref && snapshot.panes.some((p) => p.pane_id === pane))
      return { reason: '普通终端' };
    if (matches.length !== 1 || rows.length > 1) throw failure('invalid_params', 'Agent 已失效或映射冲突');
    const a = matches[0],
      p = rows[0];
    if (!p && !a.remote_answers) return { agent: selector(a, this.#server!) };
    if (!p || p.state !== 'live' || p.ending || p.cleanup || !a.remote_answers || !same(p, a))
      throw failure('invalid_params', 'Agent 实例已更换、认领冲突或正在接管');
    return { process: p.process };
  }
  async latestReply(ref: string) {
    return this.#run(async () => {
      const a = (await this.#snapshot()).agents.find((a) => boundary(ref, a) !== undefined);
      if (!a || a.remote_answers) throw failure('invalid_params', 'Agent 已更换');
      const seq = boundary(ref, a)!;
      if (!seq) return null;
      if (!listedOn((await this.#info(true)).server, ref)) throw unreachable('preview expired');
      const reply = await this.#options.preview?.(a.terminal_id, seq);
      if (!reply) throw unreachable('preview expired');
      return reply;
    });
  }
  processes(): Promise<ProcessInfo[]> {
    return this.#run(async () => {
      const health = await this.#info(true);
      return this.#processes(await this.#snapshot(), health.server);
    });
  }
  #processes(snapshot: Snapshot, server: string) {
    const records = this.store.records();
    return listedAgents(snapshot).map((a, i): ProcessInfo => {
      const raw = snapshot.agents[i] as Agent;
      const p = records.find((p) => p.state === 'live' && !p.ending && a.claimed && same(p, raw));
      const common = {
        displayRef: a.ref,
        kind: a.kind,
        title: raw.title ?? a.name,
        cwd: a.cwd,
        status: a.status,
        labels: a.labels,
        hidden:
          !!a.hidden || (!p && (a.claimed || records.some((x) => x.ref === a.ref || x.terminal === raw.terminal_id))),
        resume: a.session,
      };
      return p
        ? { ...common, attached: true, process: p.process }
        : { ...common, attached: false, instance: instance(raw), ref: selector(raw, server) };
    });
  }
  async *events(after?: string, { signal }: { signal?: AbortSignal } = {}) {
    while (!this.#stopped && !signal?.aborted) {
      const rows = this.store.read(after);
      for (const row of rows) {
        if (signal?.aborted || this.#stopped) return;
        yield row;
        after = row.cursor;
      }
      if (!rows.length)
        await new Promise<void>((resolve) => {
          const wake = () => {
            this.#waiters.delete(wake);
            signal?.removeEventListener('abort', wake);
            resolve();
          };
          this.#waiters.add(wake);
          signal?.addEventListener('abort', wake);
        });
    }
  }
}
