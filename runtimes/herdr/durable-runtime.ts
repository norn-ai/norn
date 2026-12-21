import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '../../store/core.ts';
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
import { bindSession, commitPage, exit, opened, withdraw } from './journal.ts';
import { askHerdr, herdrSocket } from './relay.ts';
import { launchArgs } from './launch.ts';
import { listedAgents, request } from './mapping.ts';
import type { HerdrAgent, HerdrSnapshot, HerdrRequest } from './mapping.ts';
import { assess } from './preflight.ts';

type Options = Scope & {
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
  automatic?: boolean;
  changed?: (error?: string) => void;
  preview?: (ref: string, seq: number) => Promise<{ text: string; truncated: boolean } | null>;
};
type Agent = HerdrAgent & { terminal_id: string; title?: string };
type Snapshot = Omit<HerdrSnapshot, 'agents'> & { agents: Agent[] };
// A selector binds an unclaimed pane to the instance shown by the picker.
const selector = (a: Agent) =>
  createHash('sha256')
    .update(JSON.stringify([a.pane_id, a.terminal_id, a.agent, a.agent_session?.value, a.reply_seq ?? 0]))
    .digest('base64url');
const failure = (code: RuntimeErrorCode, message: string) => Object.assign(Error(message), { code });
const unreachable = (message: string) => failure('runtime_unreachable', message);
const same = (p: Registration, a: Agent) =>
  a.pane_id === p.ref &&
  a.terminal_id === p.terminal &&
  a.agent === p.kind &&
  (!p.session || !a.agent_session?.value || a.agent_session.value === p.session);
const transient = (e: Error & { code?: string }) => e.code === 'runtime_unreachable' || e.code === 'timed_out';

// A single queue also serializes resume reservations with launches and releases.
// No transaction spans a socket request.
export class DurableRuntime implements AgentRuntime {
  readonly store: RuntimeStore;
  readonly #options: Options;
  #queue = Promise.resolve();
  #readers = new Map<string, AbortController>();
  #verified = new Map<string, string>();
  #stopped = false;
  #waiters = new Set<() => void>();
  private constructor(options: Options, create: boolean) {
    this.#options = options;
    this.store = new RuntimeStore(options, create);
  }
  static async open(options: Options, create = false) {
    const runtime = new DurableRuntime(options, create);
    try {
      await runtime.collect();
      runtime.#watchDisplay();
      return runtime;
    } catch (e) {
      await runtime.stop();
      throw e;
    }
  }
  unavailable: Record<string, string> = {};
  #timer?: NodeJS.Timeout;
  #display?: string;
  #fault?: string;
  #readerFaults = new Map<string, string>();

  // Unmanaged panes and integration readiness can change without a journal event.
  // This local check never advances a cursor or infers a turn from a snapshot.
  #watchDisplay() {
    const changed = this.#options.changed;
    if (!changed || this.#stopped || this.#options.automatic === false) return;
    this.#timer = setTimeout(async () => {
      try {
        const display = await this.#run(async () => {
          await this.#info(true);
          for (const p of this.store.records()) {
            if (p.paused) throw unreachable(p.paused);
            const fault = this.#readerFaults.get(p.process);
            if (fault) throw unreachable(fault);
          }
          return JSON.stringify([this.#processes(await this.#snapshot()), this.unavailable, this.head()]);
        });
        if (!this.#stopped && (display !== this.#display || this.#fault)) changed();
        this.#display = display;
        this.#fault = undefined;
      } catch (e) {
        if (!this.#stopped && e.message !== this.#fault) changed(e.message);
        this.#fault = e.message;
      } finally {
        this.#watchDisplay();
      }
    }, 2000);
    this.#timer.unref();
  }
  // Never hold the operation queue while waiting for a commit. A foreground
  // drain can advance the same log, so recheck its cursor inside the queue.
  #schedule() {
    if (this.#stopped || this.store.failed || this.#options.automatic === false) return;
    const active = new Set<string>();
    for (const p of this.store.records()) {
      if (p.paused || !p.log || !(p.state === 'live' || p.position > p.ack)) continue;
      active.add(p.process);
      if (this.#readers.has(p.process)) continue;
      const controller = new AbortController();
      this.#readers.set(p.process, controller);
      void this.#listen(p, controller.signal).finally(() => {
        this.#readers.delete(p.process);
        this.#schedule();
      });
    }
    for (const id of this.#readerFaults.keys()) if (!active.has(id)) this.#readerFaults.delete(id);
    for (const id of this.#verified.keys()) if (!active.has(id)) this.#verified.delete(id);
    for (const [id, c] of this.#readers) if (!active.has(id)) c.abort();
  }
  async #listen(previous: Registration, signal: AbortSignal) {
    try {
      const response =
        previous.position > previous.ack
          ? undefined
          : await this.#stream(
              'agent.events',
              {
                log_id: previous.log,
                reader: this.store.stream,
                after_seq: previous.position,
                wait_ms: 25000,
              },
              signal,
            ).catch((error: Error) => error);
      if (signal.aborted) return;
      await this.#run(async () => {
        const p = this.#record(previous.process);
        if (p.paused || p.log !== previous.log || p.position !== previous.position || signal.aborted) return;
        const { server, report, streams } = await this.#info();
        this.#checkStream(p, streams);
        if (report.kinds[p.kind].length) throw unreachable('missing integration capability');
        await this.#drain(p, response);
        await this.#verifyHandoff(p, server);
      });
      this.#readerFaults.delete(previous.process);
    } catch (e) {
      if (signal.aborted) return;
      this.#readerFaults.set(previous.process, e.message);
      this.#options.log('collection interrupted ' + previous.process);
      // Back off only on communication failures. Empty pages immediately renew the wait.
      await delay(5000, undefined, { signal, ref: false }).catch(() => {});
    }
  }
  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    clearTimeout(this.#timer);
    for (const c of this.#readers.values()) c.abort();
    this.#wake();
    await this.#queue;
    this.store.db.close();
  }
  #wake() {
    for (const wake of this.#waiters) wake();
  }
  #run<T>(work: () => Promise<T>) {
    const next = this.#queue
      .then(async () => {
        if (this.#stopped) throw unreachable('runtime stopped');
        this.store.check();
        return work();
      })
      .catch((e) => {
        if (e.code === 'ERR_SQLITE_ERROR' || this.store.failed) {
          this.store.failed = true;
          this.#options.log('runtime.db unavailable');
          throw unreachable('runtime.db unavailable');
        }
        if (e.refusal === 'request_not_found') throw failure('request_not_found', 'request no longer pending');
        if (e.refusal || !e.code) throw unreachable('Herdr operation failed');
        throw e;
      })
      .finally(() => {
        this.#wake();
        this.#schedule();
      });
    this.#queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  async #call(method: string, params: object = {}, signal?: AbortSignal) {
    const { env, session } = this.#options;
    const id = randomUUID();
    const response = await askHerdr(
      herdrSocket(session, env),
      { id, method, params },
      method === 'agent.start_in_new_workspace' ? 90000 : signal ? 37000 : 12000,
      signal,
    ).catch(() => {
      throw unreachable(method);
    });
    if (!isRecord(response) || response.id !== id) throw unreachable(method);
    if (isRecord(response.error)) {
      const code = response.error.code;
      if (code === 'journal_busy' || code === 'journal_checking' || code === 'writer_busy') throw unreachable(method);
      // The peer's message can contain terminal text.
      throw Object.assign(Error(method), { refusal: code });
    }
    if (!isRecord(response.result)) throw unreachable(method);
    return response.result;
  }
  async #stream(method: string, params: object, signal?: AbortSignal) {
    const result = await this.#call(method, params, signal);
    if (result.type !== 'agent_events' || !isRecord(result.stream)) throw unreachable(method);
    return result.stream;
  }
  async #control(p: Registration, operation: string, params: object) {
    try {
      return await this.#call('agent.control', { terminal_id: p.terminal, operation, params });
    } catch (e) {
      if (e.refusal !== 'instance_mismatch') throw e;
      if (p.state === 'live') {
        this.store.tx(() => {
          exit(this.store, p, 'gone');
          this.store.save(p);
        });
      }
      throw failure('process_not_found', 'instance_mismatch');
    }
  }
  #pause(p: Registration, reason: string): never {
    p.paused = reason;
    this.#save(p);
    this.#options.log(p.process + ' ' + reason);
    throw unreachable(reason);
  }
  async #snapshot() {
    const { snapshot } = await this.#call('session.snapshot');
    if (
      !isRecord(snapshot) ||
      !Array.isArray(snapshot.agents) ||
      snapshot.agents.some((a) => !a.terminal_id || !a.pane_id)
    )
      throw unreachable('snapshot');
    return snapshot as Snapshot;
  }
  async #info(allowFirstOpen = false) {
    const response = await this.#call('agent.events.info');
    if (response.type !== 'agent_events_info') throw unreachable('invalid agent.events.info');
    const { info } = response;
    const report = assess(this.#options.machine, this.#options.session, info, true);
    const streams = new Map<string, Record<string, unknown>>();
    if (isRecord(info) && isRecord(info.journal) && Array.isArray(info.journal.streams)) {
      for (const stream of info.journal.streams.filter(isRecord))
        if (typeof stream.log_id === 'string') streams.set(stream.log_id, stream);
    }
    const capabilities = {
      report,
      streams,
      server: isRecord(info) ? String(info.server_instance) : '',
      integrations: isRecord(info) && isRecord(info.integrations) ? info.integrations : {},
    };
    this.unavailable = Object.fromEntries(
      agentKinds.flatMap((kind) => {
        const integration = capabilities.integrations[kind];
        const missing = [...report.kinds[kind]];
        if (isRecord(integration) && integration.ready !== true) missing.push('ready');
        if (report.progressOnly.includes(kind)) missing.push('complete');
        return missing.length ? [[kind, missing.join(', ')]] : [];
      }),
    );
    // A new Herdr session creates its database on the first open. An existing
    // reader must never bootstrap a replacement for a lost journal.
    if (
      allowFirstOpen &&
      isRecord(info) &&
      info.generation === 1 &&
      isRecord(info.journal) &&
      info.journal.error === 'journal_not_open' &&
      this.store.db.prepare('select journal from metadata').get()?.journal === null
    )
      return capabilities;
    // Readiness gates new registrations. Existing readers still drain during handoff.
    if (
      !isRecord(info) ||
      typeof info.ready !== 'boolean' ||
      report.missing.some((key) => key !== 'ready') ||
      !isRecord(info.journal) ||
      !Array.isArray(info.journal.streams) ||
      info.journal.loading === true ||
      info.journal.error ||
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
    return capabilities;
  }
  #checkStream(p: Registration, streams: Map<string, Record<string, unknown>>) {
    if (p.paused) throw unreachable(p.paused);
    if (!p.log) return;
    const stream = streams.get(p.log);
    if (!stream) return;
    if (stream.paused === 'history_conflict') this.#pause(p, 'history_conflict');
    if (stream.gap_from_byte != null) this.#pause(p, 'journal_gap');
    if (stream.paused && stream.paused !== 'awaiting_metadata' && stream.paused !== 'awaiting_records')
      throw unreachable('paused');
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
  #save(p: Registration) {
    this.store.tx(() => this.store.save(p));
  }
  #record(process: string) {
    const p = this.store.get('process', process);
    if (!p) throw failure('process_not_found', 'unknown process');
    return p;
  }
  async #requests(p: Registration) {
    const { requests } = await this.#call('agent.requests', { target: p.ref });
    if (!Array.isArray(requests)) throw unreachable('agent.requests');
    return (requests as HerdrRequest[]).map((raw) => {
      const r = request(raw);
      const id = String(r.id);
      if (r.kind === 'permission') return { ...r, id };
      return { ...r, id, questions: r.questions.map(({ multiSelect, ...q }) => ({ ...q, multiple: multiSelect })) };
    });
  }
  async #open(p: Registration) {
    const stream = await this.#stream('agent.events.open', {
      target: p.terminal,
      instance: p.process,
      session_id: p.session,
      reader: this.store.stream,
      start: p.name ? 'process' : 'takeover',
    });
    const b = stream.binding;
    if (
      !isRecord(b) ||
      (p.session
        ? b.session !== p.session
        : b.session !== undefined && (typeof b.session !== 'string' || !b.session)) ||
      b.cli !== p.kind ||
      b.start !== (p.name ? 'process' : 'takeover') ||
      stream.instance !== p.process ||
      typeof stream.log_id !== 'string' ||
      !stream.log_id ||
      (p.log &&
        (p.log !== stream.log_id ||
          !isDeepStrictEqual(!p.session && b.session ? { ...p.binding, session: b.session } : p.binding, b))) ||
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
  }
  // Only a committed position can be acknowledged. Resend an outstanding
  // acknowledgement even if the last page ended the process.
  async #drain(p: Registration, first?: Record<string, unknown> | Error) {
    if (p.paused) throw unreachable(p.paused);
    if (!p.log) return;
    const identity = { log_id: p.log, reader: this.store.stream };
    try {
      let more = true;
      do {
        if (p.position > p.ack) {
          this.store.check();
          const ack = await this.#stream('agent.ack', { ...identity, through: p.position });
          if (ack.log_id !== p.log || ack.ack !== p.position) throw Error('invalid_ack');
          p.ack = p.position;
          this.#save(p);
        }
        if (!more || p.state === 'exited') return;
        if (first instanceof Error) throw first;
        const page = first ?? (await this.#stream('agent.events', { ...identity, after_seq: p.position }));
        first = undefined;
        // The terminal can disappear before we replay its last requests. Only
        // a request that still waits on this instance can be answered.
        const waiting =
          Array.isArray(page.events) &&
          page.events.some((i) => i?.event?.action === 'request_open') &&
          (await this.#snapshot()).agents.some((a) => same(p, a) && a.remote_answers)
            ? await this.#requests(p)
            : [];
        more = commitPage(this.store, p, page, waiting);
        this.#wake();
      } while (more || p.position > p.ack);
    } catch (e) {
      if (transient(e) || this.store.failed) throw e;
      const saved = this.#record(p.process);
      const reason =
        [
          'history_conflict',
          'cursor_expired',
          'cursor_not_delivered',
          'journal_gap',
          'unknown_log',
          'source_conflict',
          'log_identity',
          'turn_mismatch',
          'invalid_ack',
        ].find((code) => code === (e.refusal ?? e.message)) ?? 'invalid_event';
      this.#pause(saved, reason);
    }
  }
  async #verifyHandoff(p: Registration, server: string) {
    if (p.state === 'live' && this.#verified.get(p.process) !== server) {
      await this.#verify(p);
      this.#verified.set(p.process, server);
    }
  }
  async #verify(p: Registration) {
    const agent = (await this.#snapshot()).agents.find((a) => same(p, a));
    if (!agent?.remote_answers) {
      await this.#drain(p);
      if (p.state === 'live')
        this.store.tx(() => {
          exit(this.store, p, 'gone');
          this.store.save(p);
        });
      return;
    }
    try {
      await this.#open(p);
    } catch (e) {
      if (transient(e)) throw e;
      this.#pause(p, e.refusal === 'history_conflict' ? 'history_conflict' : 'binding_changed');
    }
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
  collect() {
    return this.#run(async () => {
      const records = this.store.records();
      if (!records.length && !this.#options.changed) return;
      const { server, report, streams } = await this.#info(true);
      let error: Error | undefined;
      for (const p of records) {
        try {
          if (p.paused) {
            if (this.#options.changed) throw unreachable(p.paused);
            continue;
          }
          this.#checkStream(p, streams);
          if (report.kinds[p.kind].length) throw unreachable('missing integration capability');
          if (p.state === 'cleanup' || p.cleanup) await this.#cleanup(p);
          else if (p.state === 'live' || p.state === 'exited') {
            await this.#drain(p);
            await this.#verifyHandoff(p, server);
          } else await this.#finish(p);
        } catch (e) {
          this.#options.log('collection interrupted ' + p.process);
          error = e;
        }
      }
      if (error) throw unreachable(error.message);
    });
  }
  start(spec: StartSpec, operationId: string = randomUUID()) {
    return this.#register(operationId, spec);
  }
  attach(ref: string, operationId: string = randomUUID()) {
    return this.#register(operationId, ref);
  }
  #register(operation: string, target: StartSpec | string) {
    return this.#run(async () => {
      const old = this.store.get('operation', operation);
      if (old) {
        if (old.paused) throw unreachable(old.paused);
        if (!!old.name === (typeof target === 'string') || (typeof target === 'string' && old.selector !== target))
          throw failure('invalid_params', 'operation already used');
        if (old.state === 'failed' || old.state === 'cleanup') throw failure('start_failed', 'operation failed');
        if (old.state !== 'live' && old.state !== 'exited') await this.#finish(old);
        return { process: old.process };
      }
      const { report, integrations } = await this.#info(true);
      const agents = (await this.#snapshot()).agents;
      const manual = typeof target === 'string' ? agents.find((a) => selector(a) === target) : undefined;
      if (
        typeof target === 'string' &&
        (!manual ||
          manual.remote_answers ||
          this.store.records().some((p) => p.ref === manual.pane_id && p.state !== 'exited'))
      )
        throw failure('start_failed', 'agent unavailable');
      const kind = (typeof target === 'string' ? manual?.agent : target.kind) as Kind;
      if (!agentKinds.includes(kind) || report.kinds[kind].length || report.progressOnly.includes(kind))
        throw failure('start_failed', kind + ' missing ' + (report.kinds[kind]?.join(', ') || 'complete'));
      const integration = integrations[kind];
      if (!isRecord(integration) || integration.ready !== true) throw failure('start_failed', kind + ' not ready');
      if (manual && !manual.agent_session?.value) throw failure('start_failed', 'session_required');
      const p: Registration = {
        process: randomUUID(),
        operation,
        kind,
        cwd: typeof target === 'string' ? (manual?.foreground_cwd ?? manual?.cwd ?? '') : target.cwd,
        state: 'creating',
        position: 0,
        ack: 0,
        requests: [],
      };
      if (typeof target === 'string') {
        p.selector = target;
        p.ref = manual!.pane_id;
        p.terminal = manual!.terminal_id;
        p.session = manual!.agent_session?.value;
      } else {
        // Herdr accepts a unique agent name of at most 32 bytes. Persist the entire random name before starting.
        p.name = 'n' + randomBytes(15).toString('hex');
      }
      this.#save(p);
      if (typeof target !== 'string') {
        const resume = agents.some((a) => a.agent === kind && a.agent_session?.value === target.resume)
          ? undefined
          : target.resume;
        try {
          const launch = await launchArgs(this.#options.env, {
            kind,
            dir: target.cwd,
            model: target.model,
            permissionMode: target.permissionMode,
            allowedCommands: target.allowedCommands,
            prompt: target.instructions,
            resume,
            timeoutMs: 60000,
          });
          if (launch.resumed) p.resume = resume;
          if (launch.resumed) this.#save(p);
          const result = await this.#call('agent.start_in_new_workspace', {
            name: p.name,
            kind,
            cwd: p.cwd,
            hidden: true,
            label: (target.group ?? 'norn') + ' · ' + target.title,
            args: launch.args,
            timeout_ms: 60000,
          });
          if (!isRecord(result.agent) || result.agent.name !== p.name || typeof result.agent.terminal_id !== 'string')
            throw unreachable('start result');
          p.terminal = result.agent.terminal_id;
          this.#save(p);
        } catch (e) {
          if (transient(e) || this.store.failed) throw e;
          p.state = e.refusal && e.refusal !== 'agent_name_taken' ? 'cleanup' : 'failed';
          this.#save(p);
          if (p.state === 'cleanup') await this.#cleanup(p);
          throw failure('start_failed', 'launch failed');
        }
      }
      await this.#finish(p);
      return { process: p.process };
    });
  }
  // A missing launch response is never a reason to issue a second start.
  // Reconcile the exact operation name, then pin the terminal and native session.
  async #finish(p: Registration) {
    // Only a real resume or takeover has an existing conversation. Fresh starts
    // let the journal capture its boundary even if the CLI already shows an ID.
    if (p.name) p.session = p.resume;
    else if (!p.session) throw failure('start_failed', 'session_required');
    const a = (await this.#snapshot()).agents.find((a) => (p.name ? a.name === p.name : a.pane_id === p.ref));
    if (
      !a ||
      a.agent !== p.kind ||
      (p.terminal && a.terminal_id !== p.terminal) ||
      (p.session && a.agent_session?.value && a.agent_session.value !== p.session)
    ) {
      throw unreachable('operation identity unconfirmed');
    }
    p.ref = a.pane_id;
    p.terminal = a.terminal_id;
    try {
      if (p.state === 'creating') {
        if (a.remote_answers) throw Error('already claimed');
        p.state = 'claiming';
        this.#save(p);
      }
      if (p.state === 'claiming') {
        if (!a.remote_answers) await this.#control(p, 'pane.set_remote_answers', { pane_id: p.ref, enabled: true });
        p.state = 'claimed';
        this.#save(p);
      }
      await this.#open(p);
      const { server, report, streams } = await this.#info();
      this.#checkStream(p, streams);
      if (report.kinds[p.kind].length || report.progressOnly.includes(p.kind))
        throw unreachable('missing integration capability');
      const current = (await this.#snapshot()).agents.find((a) => same(p, a));
      if (!current?.remote_answers) throw Error('claim lost');
      // A final reply that raced the preview must not silently fall before the takeover boundary.
      if (!p.name && selector(current) !== p.selector) throw Error('preview changed');
      const pending = current.request_ids?.length ? await this.#requests(p) : [];
      this.store.tx(() => {
        p.state = 'live';
        const resume = p.resume === p.session ? p.resume : undefined;
        this.store.append(p, { type: 'started', operationId: p.operation, kind: p.kind, cwd: p.cwd, resume });
        if (!resume && p.session) this.store.append(p, { type: 'resume', resume: p.session });
        if (!p.name && current.agent_status === 'working') {
          p.turn = { joined: [] };
          this.store.append(p, { type: 'turn.started' });
        }
        for (const r of pending) opened(this.store, p, r);
        this.store.save(p);
      });
      this.#verified.set(p.process, server);
      this.#wake();
    } catch (e) {
      if (transient(e) || this.store.failed) throw e;
      if (e.refusal === 'history_conflict') this.#pause(p, 'history_conflict');
      if (e.code === 'process_not_found' || (!p.name && p.state !== 'claimed')) {
        p.state = 'failed';
        this.#save(p);
      } else {
        p.state = 'cleanup';
        this.#save(p);
        await this.#cleanup(p);
      }
      throw failure('start_failed', e.refusal === 'session_required' ? 'session_required' : 'registration failed');
    }
    await this.#drain(p);
  }
  async #cleanup(p: Registration) {
    const failed = p.state === 'cleanup';
    const agents = (await this.#snapshot()).agents;
    if (failed && p.name && !p.ref) {
      const created = agents.find(
        (a) => a.name === p.name && a.agent === p.kind && (!p.terminal || p.terminal === a.terminal_id),
      );
      if (created) {
        p.ref = created.pane_id;
        p.terminal = created.terminal_id;
        p.session = created.agent_session?.value;
        this.#save(p);
      }
    }
    const a = agents.find((a) => same(p, a));
    if (a && (!failed || !p.name || a.name === p.name)) {
      if (p.log) await this.#open(p);
      try {
        if ((failed && p.name) || p.cleanup === 'closed') {
          if (failed || a.remote_answers) await this.#control(p, 'pane.close', { pane_id: p.ref });
        } else if (a.remote_answers)
          await this.#control(p, 'pane.set_remote_answers', { pane_id: p.ref, enabled: false });
      } catch (e) {
        if (e.code !== 'process_not_found') throw e;
        if (!failed) return;
      }
    }
    this.store.tx(() => {
      if (failed) p.state = 'failed';
      else exit(this.store, p, p.cleanup);
      this.store.save(p);
    });
  }
  async #end(p: Registration, how: 'closed' | 'detached') {
    if (p.state === 'exited' || p.state === 'failed') return;
    if (p.state === 'live') {
      const { report, streams } = await this.#info();
      this.#checkStream(p, streams);
      if (report.kinds[p.kind].length) throw unreachable('missing integration capability');
      await this.#drain(p);
      if (p.state !== 'live' || !(await this.#verify(p))) return;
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
    if (p.state !== 'live' || p.cleanup) return;
    const { report, streams } = await this.#info();
    this.#checkStream(p, streams);
    if (report.kinds[p.kind].length || report.progressOnly.includes(p.kind))
      throw unreachable('missing integration capability');
    await this.#drain(p);
    if (p.state !== 'live') return;
    return this.#verify(p);
  }
  deliver(process: string, input: Input, options?: { intoRunningTurn?: boolean }): Promise<DeliverResult> {
    return this.#run<DeliverResult>(async () => {
      const p = this.#record(process);
      const db = this.store.db;
      const earlier = db.prepare('select status from deliveries where process=? and input=?').get(process, input.id);
      if (earlier?.status === 'delivered') return { delivered: true };
      if (earlier) throw failure('timed_out', 'uncertain delivery');
      if (p.state === 'live' && (!p.log || !p.binding)) throw unreachable('registration missing');
      const a = await this.#current(p);
      if (!a) return { delivered: false, reason: 'gone' };
      if (p.requests.length || a.request_ids?.length || a.agent_status === 'blocked')
        return { delivered: false, reason: 'waiting' };
      if ((p.turn || a.agent_status === 'working') && !options?.intoRunningTurn)
        return { delivered: false, reason: 'busy' };
      this.store.tx(() => {
        db.prepare("insert into deliveries values(?,?,'sending')").run(process, input.id);
      });
      try {
        const r = await this.#control(p, 'agent.prompt', { target: p.ref, text: input.text });
        if (r.type !== 'agent_prompted' || !isRecord(r.agent) || r.agent.terminal_id !== p.terminal)
          throw Error('uncertain');
      } catch (e) {
        if (e.code === 'process_not_found') {
          db.prepare('delete from deliveries where process=? and input=?').run(process, input.id);
          return { delivered: false, reason: 'gone' };
        }
        const known = new Map<string, 'waiting' | 'busy' | 'gone'>([
          ['agent_blocked', 'waiting'],
          ['agent_not_ready', 'busy'],
          ['agent_not_found', 'gone'],
          ['pane_not_found', 'gone'],
        ]).get(e.refusal);
        if (known) {
          db.prepare('delete from deliveries where process=? and input=?').run(process, input.id);
          return { delivered: false, reason: known };
        }
        db.prepare("update deliveries set status='unknown' where process=? and input=?").run(process, input.id);
        throw failure('timed_out', 'uncertain delivery');
      }
      this.store.tx(() => {
        db.prepare("update deliveries set status='delivered' where process=? and input=?").run(process, input.id);
        if (p.turn) p.turn.joined.push(input.id);
        else {
          p.turn = { input: input.id, joined: [] };
          this.store.append(p, { type: 'turn.started', input: input.id });
        }
        this.store.save(p);
      });
      return { delivered: true };
    });
  }
  answer(process: string, id: string, answer: Answer) {
    return this.#run(async () => {
      const p = this.#record(process);
      if (!(await this.#current(p)) || !p.requests.includes(id) || !(await this.#requests(p)).some((r) => r.id === id))
        throw failure('request_not_found', 'request no longer pending');
      await this.#control(p, 'agent.answer', { target: p.ref, request_id: Number(id), ...answer });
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
  caller(env: NodeJS.ProcessEnv, ref?: string) {
    return this.#run(async () => {
      const pane = ref ?? env.HERDR_PANE_ID;
      if (!pane) return { reason: '没有在 Herdr 的 pane 里运行（没有 HERDR_PANE_ID）' };
      if (!ref && (env.HERDR_SESSION || 'default') !== this.#options.session)
        throw failure('invalid_params', 'Herdr session 不匹配');
      const matches = (await this.#snapshot()).agents.filter((a) => a.pane_id === pane);
      const rows = this.store.records().filter((p) => p.ref === pane && p.state !== 'exited');
      if (matches.length !== 1 || rows.length > 1) throw failure('invalid_params', 'Agent 已失效或映射冲突');
      const a = matches[0],
        p = rows[0];
      if (!p && !a.remote_answers) return { agent: selector(a) };
      if (!p || p.state !== 'live' || p.paused || p.cleanup || !a.remote_answers || !same(p, a))
        throw failure('invalid_params', 'Agent 实例已更换、认领冲突或正在接管');
      return { process: p.process };
    });
  }
  async latestReply(ref: string) {
    return this.#run(async () => {
      const a = (await this.#snapshot()).agents.find((a) => selector(a) === ref);
      if (!a || a.remote_answers) throw failure('invalid_params', 'Agent 已更换');
      return a.reply_seq ? (this.#options.preview?.(a.pane_id, a.reply_seq) ?? null) : null;
    });
  }
  processes(): Promise<ProcessInfo[]> {
    return this.#run(async () => this.#processes(await this.#snapshot()));
  }
  #processes(snapshot: Snapshot) {
    const records = this.store.records();
    return listedAgents(snapshot).map((a, i): ProcessInfo => {
      const raw = snapshot.agents[i] as Agent;
      const p = records.find((p) => p.state === 'live' && !p.paused && a.claimed && same(p, raw));
      const common = {
        displayRef: a.ref,
        kind: a.kind,
        title: raw.title ?? a.name,
        cwd: a.cwd,
        status: a.status,
        labels: a.labels,
        hidden: !!a.hidden || (!p && (a.claimed || records.some((x) => x.ref === a.ref))),
        resume: a.session,
      };
      return p ? { ...common, attached: true, process: p.process } : { ...common, attached: false, ref: selector(raw) };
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
