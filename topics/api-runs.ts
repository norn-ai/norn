import { failureWords } from '../sessions/handoff.ts';
import { enqueue, publicText, uuid } from '../store/core.ts';
import type { Store } from './storage.ts';
import { clip } from '../feishu/request-cards.ts';
import { backgroundFallback, runResult, type Conclusion } from '../sessions/run-result.ts';
import {
  blockedReason,
  exitedReason,
  interruptedReason,
  promptFailedReason,
  restartFailedReason,
} from './independent-run.ts';
import type { ApiRunRecords } from './api-run-records.ts';
import type { ApiRun, ApiRunFailure } from './contracts.ts';
import type { AgentConfig } from '../capabilities/contracts.ts';
import type { Machine } from '../capabilities/contracts.ts';
import type { TranscriptResult } from '../capabilities/machine-files.ts';
import type { MachineFiles } from '../capabilities/machine-files.ts';
import type { Caller, Commands } from '../capabilities/commands.ts';
import type { Sessions } from '../sessions/sessions.ts';
import type { SessionEvent, SessionEventType } from '../sessions/session-types.ts';
import type { AgentSpecs } from '../capabilities/agent-spec.ts';

// Runs that a service asks for through the interface (POST /api/runs): the service names an agent configuration and gives a prompt, Bridge
// starts a fresh agent of that configuration in a temporary workspace, follows it to the end of its turn, and hands back its final reply, or
// why the run failed. Then Bridge closes the agent and removes the workspace. A run is one turn; a service that needs more submits another
// run.
//
// A run is a session of its own (see sessions/sessions.ts) with one input, the prompt, whose id is the run's id. The capability layer turns
// the configuration into the start of the agent in a temporary workspace (see AgentSpecs), the session layer starts and follows the agent,
// and the session layer reads the events of the session for the run as the external consumer api-run:<id>, keeping how far it got: the
// start and end of its turn, any continuation boundaries, and what fails it. So a run goes on across a restart of the control plane, which
// fails only a run whose session was not open yet. The run closes its session once it is over, and removes the workspace once the session
// is closed.
//
// The service gets the result by asking for the run, with a wait of up to a minute so that it need not poll: a request that is held for as
// long as a run takes would not survive a restart of the control plane or a proxy on the way. Every run leaves a record for 7 days, which keeps
// what it takes to read its conversation later (see readTranscript), also after its workspace is gone.

export const defaultTimeoutMs = 15 * 60000;
export const maxTimeoutMs = 4 * 60 * 60000;
const minTimeoutMs = 10000;
export const replyLimit = 16000;
const replyHeadLimit = 200;
const promptLimit = 80000;
const labelLimit = 100;
export const retentionMs = 7 * 24 * 3600000;
const maxWaitSeconds = 60;
const listDefault = 50;
const listMost = 200;
const conversationMost = 100;
const readTimeoutMs = 15000;
const groupName = '接口运行';
// The label that marks the sessions of runs, with the run's id under run.
const pluginLabel = 'api-run';
// What norn task bind tells the agent of a run (see register).
const bindRefusal = '这个 Agent 属于服务经接口发起的一次运行，会随这次运行一起结束，不能绑定到话题';
// The events of its session that a run reads.
const consumedTypes: SessionEventType[] = ['turn.started', 'turn.ended', 'request.opened', 'stuck', 'failed', 'closed'];
// The external consumer under which the session layer reads the events of the session of run id for it (see read).
export const consumerOf = (id: string) => `api-run:${id}`;

// What a refusal says to the caller, by the code of its error, and the status that goes with it.
const statuses = {
  invalid_request: 400,
  config_not_found: 404,
  run_not_found: 404,
  no_conversation: 404,
  machine_offline: 409,
} as const;
type Refusal = keyof typeof statuses;
const refused = (code: Refusal, message: string) => Object.assign(Error(message), { code });
const isRefusal = (code: unknown): code is Refusal => typeof code === 'string' && Object.hasOwn(statuses, code);

const brief = (e: Error | undefined) => publicText(e?.message).split('\n')[0].slice(0, 200);

// How long a run may take, in the words of a failure: whole minutes as minutes, anything else in seconds.
const spoken = (ms: number) => (ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${ms / 1000} 秒`);

// A run as the caller reads it: its configuration by name, and what it came to. list leaves out the reply, which can be long, and shows
// its start instead.
export type RunView = {
  id: string;
  config: string;
  label?: string;
  state: ApiRun['state'];
  startedAt: number;
  endedAt?: number;
  reply?: string;
  failure?: ApiRunFailure;
  reason?: string;
};
export type RunListed = Omit<RunView, 'reply'> & { replyHead?: string };
const viewOf = (r: ApiRun): RunView => ({
  id: r.id,
  config: r.configName,
  ...(r.label && { label: r.label }),
  state: r.state,
  startedAt: r.startedAt,
  ...(r.endedAt !== undefined && { endedAt: r.endedAt }),
  // The latest reply of a run that is not done yet is not its answer.
  ...(r.state === 'done' && r.reply && { reply: r.reply }),
  ...(r.failure && { failure: r.failure }),
  ...(r.reason && { reason: r.reason }),
});
const listedOf = (r: ApiRun): RunListed => {
  const { reply, ...rest } = viewOf(r);
  return { ...rest, ...(reply && { replyHead: [...reply].slice(0, replyHeadLimit).join('') }) };
};
const isOver = (r: ApiRun) => r.state === 'done' || r.state === 'failed';
const short = (r: ApiRun) => r.id.slice(0, 8);

type Fields = { config: string; prompt: string; label?: string; timeoutMs: number };
// The submission that body is, once checked.
function checked(body: Record<string, unknown>): Fields {
  const { config, prompt, label, timeoutSeconds } = body;
  if (typeof config !== 'string' || !config.trim())
    throw refused('invalid_request', 'config 应为 Agent 配置的名称或 ID');
  if (typeof prompt !== 'string' || !prompt.trim()) throw refused('invalid_request', 'prompt 不能为空');
  if (prompt.length > promptLimit) throw refused('invalid_request', `prompt 超过 ${promptLimit} 个字符`);
  if (label !== undefined && (typeof label !== 'string' || label.length > labelLimit))
    throw refused('invalid_request', `label 应为不超过 ${labelLimit} 个字符的文字`);
  let timeoutMs = defaultTimeoutMs;
  if (timeoutSeconds !== undefined) {
    const limits = [minTimeoutMs / 1000, maxTimeoutMs / 1000];
    if (
      !Number.isInteger(timeoutSeconds) ||
      (timeoutSeconds as number) < limits[0] ||
      (timeoutSeconds as number) > limits[1]
    )
      throw refused('invalid_request', `timeoutSeconds 应为 ${limits[0]} 到 ${limits[1]} 之间的整数`);
    timeoutMs = (timeoutSeconds as number) * 1000;
  }
  return { config: config.trim(), prompt, ...(label?.trim() && { label: label.trim() }), timeoutMs };
}

type Deps = {
  records: ApiRunRecords;
  sessions: Pick<
    Sessions,
    'finalReply' | 'open' | 'send' | 'subscribe' | 'close' | 'consume' | 'forget' | 'get' | 'list' | 'settled'
  >;
  agentSpecs: Pick<AgentSpecs, 'agentSpec' | 'releaseWorkspace'>;
  machine: (id: string) => Machine;
  online: (m: Machine, kind?: string) => boolean;
  readTranscript: MachineFiles['readTranscript'];
  now?: () => number;
};

// What fails a run whose session closed while the run was not over. Only the run itself closes its session, once it is over, so a session
// that closes under a running run was closed by someone else, and the run reports that as an unexpected exit of its agent.
const closedUnderRun: [ApiRunFailure, string] = ['exited', exitedReason];

// What fails a run when its input fails, by the reason of the session event (see SessionEventBody).
const failureOf: Record<string, [ApiRunFailure, string]> = {
  exited: ['exited', exitedReason],
  closed: closedUnderRun,
  not_delivered: ['start_failed', promptFailedReason],
  kind_unsupported: ['start_failed', failureWords.kind_unsupported],
  start_failed: ['start_failed', restartFailedReason],
};

export class ApiRuns {
  #store: Store;
  #deps: Deps;
  #now: () => number;
  // In memory: the queue of each run, so that what is done for one run (its start, its events, its timeout) never overlaps.
  #queues = new Map<string, Promise<unknown>>();
  // In memory: the start of each run since this control plane started, which tests wait for (see started).
  #starts = new Map<string, Promise<unknown>>();
  // The runs that are not over, and those that are over while their workspace is not removed yet, as the records hold them.
  #live = new Map<string, ApiRun>();
  // In memory: the callers that wait for a run to be over (see wait), and what stops the reading of each run's events.
  #waiters = new Map<string, Set<() => void>>();
  #readings = new Map<string, () => void>();
  // In memory: the work under way, which settled waits for.
  #pending = new Set<Promise<unknown>>();
  #stopped = false;

  constructor(store: Store, deps: Deps) {
    this.#store = store;
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  // Goes on with the runs that the records hold as not over, or as not released yet (see resume).
  start() {
    for (const run of this.#deps.records.unfinished()) {
      this.#live.set(run.id, run);
      const resumed = this.#queue(run.id, () => this.#resume(run)).catch((e) =>
        this.#log(`接口运行 ${short(run)} 重启后没能接着处理，${brief(e)}`),
      );
      this.#track(resumed);
    }
  }

  // Stops reading the events of the runs. Work under way is left as it is; the records let the next ApiRuns go on.
  stop() {
    this.#stopped = true;
    for (const stop of this.#readings.values()) stop();
    this.#readings.clear();
  }

  // Resolves once the runs and their sessions have done all that follows from what happened so far. For tests.
  async settled() {
    for (;;) {
      await this.#deps.sessions.settled();
      await new Promise((resolve) => setImmediate(resolve));
      if (this.#pending.size === 0) return;
      await Promise.allSettled([...this.#pending]);
    }
  }

  // submit: records a run of the configuration that body.config names, by name or ID, and starts its agent in the background. Resolves to the
  // run's id once the run is recorded; whether the agent starts is in the run. Rejects with a code of statuses.
  async submit(body: Record<string, unknown>) {
    const fields = checked(body);
    const { agentConfigs, machines } = this.#store.data;
    const config =
      agentConfigs.find((c) => c.id === fields.config) ?? agentConfigs.find((c) => c.name === fields.config);
    if (!config) throw refused('config_not_found', `没有名为「${fields.config}」的 Agent 配置`);
    const machine = machines.find((m) => m.id === config.machineId);
    if (!machine?.enabled || !this.#deps.online(machine))
      throw refused(
        'machine_offline',
        `Agent 配置「${config.name}」所在的机器${machine ? ` ${machine.name}` : ''}不在线`,
      );
    if (!this.#deps.online(machine, config.kind))
      throw refused('machine_offline', `机器 ${machine.name} 的运行时不支持 ${config.kind}`);
    const id = uuid();
    const run: ApiRun = {
      id,
      configId: config.id,
      configName: config.name,
      ...(fields.label && { label: fields.label }),
      machineId: machine.id,
      kind: config.kind,
      state: 'starting',
      startedAt: this.#now(),
      timeoutMs: fields.timeoutMs,
      workspaceId: `api-run-${id}`,
    };
    this.#live.set(id, run);
    this.#deps.records.save(run);
    const starting = this.#queue(id, () => this.#begin(run, config, fields.prompt)).catch((e) =>
      this.#log(`接口运行 ${id.slice(0, 8)} 出错，${brief(e)}`),
    );
    this.#starts.set(id, this.#track(starting));
    return { id };
  }

  // Resolves when the start of run id is over: its session has the prompt, or the run failed. Only tests need to wait for it.
  async started(id: string) {
    await this.#starts.get(id);
  }

  // In the queue of run: prepares the agent of config in the run's temporary workspace, opens the run's session, subscribes to it and gives
  // it the prompt. The session is recorded once all of that is done, so a run that a restart finds without one lost its start. A failure at
  // any step ends the run with its reason and releases what was made.
  async #begin(run: ApiRun, config: AgentConfig, prompt: string) {
    if (run.state !== 'starting') return;
    const title = run.label || config.name;
    let spec;
    try {
      spec = await this.#deps.agentSpecs.agentSpec(config, { workspace: run.workspaceId, title, group: groupName });
    } catch (e) {
      return this.#fail(run, 'start_failed', `Agent 启动失败：${brief(e)}`);
    }
    run.cwd = spec.start.cwd;
    this.#deps.records.save(run);
    let session: string;
    try {
      const labels = { plugin: pluginLabel, run: run.id };
      ({ session } = await this.#deps.sessions.open({ title, labels, agent: spec }));
    } catch (e) {
      return this.#fail(run, 'start_failed', `Agent 启动失败：${brief(e)}`);
    }
    try {
      await this.#deps.sessions.subscribe(session, { external: consumerOf(run.id) }, consumedTypes);
      await this.#deps.sessions.send(session, { id: run.id, text: prompt });
    } catch (e) {
      run.session = session;
      return this.#fail(run, 'start_failed', `${promptFailedReason}：${brief(e)}`);
    }
    run.session = session;
    this.#deps.records.save(run);
    this.#read(run);
  }

  // In the queue of run, after a restart of the control plane (see start): a run that is over goes on releasing what it used; a run with a
  // session reads its events on from where it got; a run whose session was not open yet when the control plane stopped fails as
  // interrupted, since its start is lost.
  async #resume(run: ApiRun) {
    if (isOver(run)) return this.#release(run);
    if (!run.session) return this.#interrupt(run);
    this.#read(run);
  }

  // A run that the control plane's restart cut short: it fails as interrupted, and the session that its start may have opened is closed.
  // Its workspace is released once the machine can be reached.
  async #interrupt(run: ApiRun) {
    const opened = await this.#deps.sessions.list({ labels: { plugin: pluginLabel, run: run.id }, open: true });
    for (const { session } of opened) {
      await this.#deps.sessions
        .close(session)
        .catch((e) => this.#log(`接口运行 ${short(run)} 未能关闭会话，${brief(e)}`));
    }
    this.#end(run, 'failed', 'interrupted', interruptedReason);
    await this.#release(run);
  }

  // Has the session layer read the events of the session of run for it, which handles each in the run's queue (see handle), until the run is
  // over (see end). The session layer keeps how far the run got, and gives an event again when its handling failed (see Sessions.consume).
  #read(run: ApiRun) {
    if (this.#stopped || this.#readings.has(run.id) || !run.session) return;
    const handle = (event: SessionEvent) => this.#track(this.#queue(run.id, () => this.#handle(run, event)));
    this.#readings.set(run.id, this.#deps.sessions.consume(consumerOf(run.id), handle));
  }

  // In the queue of run: what an event of its session means for it, saved. An event that comes again after a restart finds the run as the
  // event left it, and changes nothing more.
  async #handle(run: ApiRun, event: SessionEvent) {
    switch (event.type) {
      case 'turn.started':
        if (run.state === 'starting' && event.inputs.includes(run.id)) run.state = 'running';
        break;
      case 'turn.ended': {
        if (isOver(run)) break;
        const result = runResult(
          this.#deps.sessions,
          event,
          run.id,
          run.background,
          run.startedAt + run.timeoutMs,
          (text) => clip(text, replyLimit),
        );
        if (result) {
          if ('wait' in result) run.background = result.wait;
          else if (result.unconfirmed) await this.#fail(run, 'unconfirmed', result.note!);
          else await this.#finish(run, result);
        }
        break;
      }
      case 'stuck':
        if (event.reason !== 'terminal') break;
      // Fall through. A run has nobody to answer a terminal prompt or a remote request.
      case 'request.opened':
        if (isOver(run)) break;
        if (run.background) await this.#finish(run, backgroundFallback(run.background, 'blocked'));
        else await this.#fail(run, 'blocked', blockedReason);
        break;
      case 'failed':
        if (!isOver(run) && event.inputs.includes(run.id)) await this.#fail(run, ...failureOf[event.reason]);
        break;
      case 'closed':
        if (!isOver(run)) this.#end(run, 'failed', ...closedUnderRun);
        await this.#release(run);
        break;
    }
    this.#deps.records.save(run);
  }

  async #finish(run: ApiRun, { reply, note }: Conclusion) {
    run.reply = reply;
    this.#end(run, 'done', undefined, note);
    await this.#release(run);
  }

  async #timeOut(run: ApiRun) {
    if (run.background) return this.#finish(run, backgroundFallback(run.background, 'timeout'));
    await this.#fail(run, 'timeout', `运行超过 ${spoken(run.timeoutMs)}超时，已中止`);
  }

  // Ends run as failed with the reason, and releases what it used.
  async #fail(run: ApiRun, failure: ApiRunFailure, reason: string) {
    this.#end(run, 'failed', failure, reason);
    await this.#release(run);
  }

  // A run is over: it is recorded, and whoever waits for it is answered. The run is recorded as releasing what it used, in the same save, so
  // that a restart before that is released goes on with it (see release): its session, and its workspace, also one whose preparation never
  // answered (see AgentSpecs.releaseWorkspace). Stop reading now. Release retires the consumer and retries on failure.
  #end(run: ApiRun, state: 'done' | 'failed', failure?: ApiRunFailure, reason?: string) {
    Object.assign(run, { state, endedAt: this.#now(), ...(failure && { failure }), ...(reason && { reason }) });
    run.releasing = true;
    this.#deps.records.save(run);
    this.#readings.get(run.id)?.();
    this.#readings.delete(run.id);
    if (state === 'failed') this.#log(`接口运行 ${short(run)} 失败，${reason}`);
    for (const wake of this.#waiters.get(run.id) ?? []) wake();
  }

  // In the queue of run, once it is over: releases what it used, as far as it can now. The session goes first: closing it closes the agent,
  // and the run keeps the id of the agent's conversation. Then the temporary workspace is released (see AgentSpecs.releaseWorkspace); a
  // workspace is never removed while its session is open. A release that has to wait for its machine to be enabled and online, and one
  // that failed, is tried again by the next tick, or after a restart; one whose machine is gone has nothing left to remove. The run leaves
  // the runs in memory once nothing is left.
  async #release(run: ApiRun) {
    if (run.releasing) {
      if (run.session && !(await this.#closeSession(run))) return;
      // A restart between saving the outcome and forgetting the subscription
      // must retry both steps of cleanup, even if the session already closed.
      try {
        await this.#deps.sessions.forget(consumerOf(run.id));
      } catch (e) {
        this.#log(`接口运行 ${short(run)} 没能停止读会话，${brief(e)}`);
        return;
      }
      try {
        await this.#deps.agentSpecs.releaseWorkspace(run.workspaceId);
        delete run.releasing;
      } catch (e) {
        if (e.code === 'machine_offline') return;
        this.#log(`接口运行 ${short(run)} 未能清理临时工作目录，${brief(e)}`);
      }
      this.#deps.records.save(run);
    }
    if (!run.releasing) this.#live.delete(run.id);
  }

  // Closes the session of run, also one that is closed already, and keeps the id of the agent's conversation in the run, so that the
  // conversation can be read after the session is gone. Returns whether the session is closed; one that cannot be closed now is closed later.
  async #closeSession(run: ApiRun) {
    try {
      await this.#deps.sessions.close(run.session!);
    } catch (e) {
      if (e.code !== 'session_not_found') {
        this.#log(`接口运行 ${short(run)} 未能关闭会话，${brief(e)}`);
        return false;
      }
    }
    if (!run.conversation) {
      const session = await this.#sessionState(run.session!);
      if (session?.conversation) {
        run.conversation = session.conversation;
        this.#deps.records.save(run);
      }
    }
    return true;
  }

  // The session as the session layer has it now, or nothing once it is gone.
  async #sessionState(session: string) {
    try {
      return await this.#deps.sessions.get(session);
    } catch (e) {
      if (e.code === 'session_not_found') return undefined;
      throw e;
    }
  }

  #queue<T>(id: string, task: () => T | Promise<T>) {
    return enqueue(this.#queues, id, task);
  }

  #track<T>(work: Promise<T>) {
    this.#pending.add(work);
    work.finally(() => this.#pending.delete(work)).catch(() => {});
    return work;
  }

  #log(line: string) {
    this.#store.log('接口运行', line, 'error');
  }

  // Every 10 seconds: ends the runs that took too long, also those whose machine is gone, releases what the runs that are over have not
  // released yet, and drops the records of runs that ended more than 7 days ago. Never rejects.
  async tick() {
    try {
      this.prune();
    } catch (e) {
      // Retention can wait for the next tick. Live runs still need their deadlines checked.
      this.#log('清理过期运行记录失败，下一次调度时重试，' + brief(e));
    }
    const tasks: Promise<unknown>[] = [];
    for (const run of this.#live.values()) {
      if (!isOver(run) && this.#now() - run.startedAt >= run.timeoutMs) {
        tasks.push(
          this.#queue(run.id, async () => {
            if (!isOver(run)) await this.#timeOut(run);
          }),
        );
      } else if (isOver(run) && run.releasing) {
        tasks.push(this.#queue(run.id, () => this.#release(run)));
      }
    }
    const done = tasks.map((task) => task.catch((e) => this.#log(`接口运行出错，${brief(e)}`)));
    await this.#track(Promise.all(done));
  }

  prune() {
    this.#deps.records.prune(this.#now() - retentionMs);
  }

  // Whether caller, the agent of a command (see capabilities/commands.ts), is held by the session of a run, by the session's labels.
  holds(caller: Pick<Caller, 'labels'>) {
    return caller.labels?.plugin === pluginLabel && Boolean(caller.labels.run);
  }

  // The runs' rule for norn task bind, which the topics register: the agent of a run ends with the run, so it cannot bind itself to a topic.
  register(commands: Commands) {
    commands.guard('tasks', (caller) => (this.holds(caller) ? bindRefusal : undefined), ['bind']);
  }

  record(id: string) {
    const run = this.#live.get(id) ?? this.#deps.records.find(id);
    if (!run) throw refused('run_not_found', `没有这次运行：${id}（运行记录只保留 7 天）`);
    return run;
  }

  get(id: string) {
    return viewOf(this.record(id));
  }

  // wait: run id as get answers it, once it is over or after ms, whichever comes first.
  async wait(id: string, ms: number) {
    const run = this.record(id);
    if (isOver(run) || ms <= 0) return viewOf(run);
    await new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.#waiters.get(id)?.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.#waiters.set(id, (this.#waiters.get(id) ?? new Set()).add(wake));
    });
    return viewOf(this.record(id));
  }

  // list: the runs of the last 7 days, newest first, of the configuration that config names (by name or ID) when it is given, at most limit.
  list({ config, limit }: { config?: unknown; limit?: unknown }) {
    this.prune();
    if (config !== undefined && typeof config !== 'string') throw refused('invalid_request', 'config 应为文字');
    if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > listMost))
      throw refused('invalid_request', `limit 应为 1 到 ${listMost} 的整数`);
    const newest = this.#deps.records.list(config || undefined, (limit as number | undefined) ?? listDefault);
    return { runs: newest.map((r) => listedOf(this.#live.get(r.id) ?? r)) };
  }

  // conversation: the latest entries of the conversation of run id, oldest first, read on its machine: the conversation that the run kept, or
  // while its session is there, the one that the session knows.
  async conversation(id: string, limit: unknown) {
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > conversationMost)
      throw refused('invalid_request', `limit 应为 1 到 ${conversationMost} 的整数`);
    const run = this.record(id);
    const session = run.session && !run.conversation ? await this.#sessionState(run.session) : undefined;
    const conversation = run.conversation ?? session?.conversation;
    if (!conversation) throw refused('no_conversation', '这次运行还没有会话，没有对话可读');
    const m = this.#deps.machine(run.machineId);
    let result: TranscriptResult;
    try {
      result = await this.#deps.readTranscript(
        m,
        { kind: run.kind, sessionId: conversation, ...(run.cwd && { cwd: run.cwd }), limit: limit as number },
        { timeoutMs: readTimeoutMs },
      );
    } catch (e) {
      if (e.code === 'client_offline')
        throw refused('machine_offline', `机器 ${m.name} 的客户端不在线，读不了它上面的对话`);
      throw e;
    }
    if (!result.found) throw refused('no_conversation', `没有找到这次运行的对话记录：会话文件不在 ${m.name} 上`);
    return { id, entries: result.entries, incomplete: result.incomplete };
  }

  // The answer to a request of /api/runs, which path is the rest of (such as /<id> or /<id>/conversation): the status and the body. A refusal
  // answers with its code and message; an error that is not one is the server's.
  async answer(
    method: string,
    path: string,
    query: URLSearchParams,
    read: () => Promise<Record<string, unknown>>,
  ): Promise<{ status: number; body: object }> {
    try {
      return await this.route(method, path, query, read);
    } catch (e) {
      const code: unknown = e.code;
      if (!isRefusal(code)) throw e;
      return { status: statuses[code], body: { error: publicText(e.message).slice(0, 1200), code } };
    }
  }

  async route(method: string, path: string, query: URLSearchParams, read: () => Promise<Record<string, unknown>>) {
    const parts = path.split('/').filter(Boolean);
    if (parts.length === 0 && method === 'POST') return { status: 202, body: await this.submit(await read()) };
    if (parts.length === 0 && method === 'GET') {
      const limit = query.get('limit');
      return {
        status: 200,
        body: this.list({
          ...(query.has('config') && { config: query.get('config') }),
          ...(limit !== null && { limit: whole(limit) }),
        }),
      };
    }
    if (parts.length === 1 && method === 'GET') {
      const seconds = query.get('wait');
      const wait = seconds === null ? 0 : whole(seconds);
      if (!Number.isInteger(wait) || wait < 0 || wait > maxWaitSeconds)
        throw refused('invalid_request', `wait 应为 0 到 ${maxWaitSeconds} 的整数（秒）`);
      return { status: 200, body: await this.wait(parts[0], wait * 1000) };
    }
    if (parts.length === 2 && parts[1] === 'conversation' && method === 'GET') {
      const limit = query.get('limit');
      return { status: 200, body: await this.conversation(parts[0], limit === null ? conversationMost : whole(limit)) };
    }
    return { status: 404, body: { error: '接口不存在' } };
  }
}

// A number that a query gave as text, or NaN for one that is not a whole number written in digits.
const whole = (text: string) => (/^\d+$/.test(text) ? Number(text) : NaN);
