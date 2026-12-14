import { enqueue, publicText, uuid } from '../store/core.ts';
import { startAgentSession } from './agent-start.ts';
import {
  blockedReason,
  closeAgentQuietly,
  exitedReason,
  finalReply,
  removeTemporaryWorkspace,
} from './independent-run.ts';
import { SteadyWatch, claimedAgent, confirmedGone, turnEnded, waits } from '../machines/agent-state.ts';
import type { Operations, Store } from '../store/core.ts';
import type { ApiRunRecords } from './api-run-records.ts';
import type { ApiRun, ApiRunFailure, AgentConfig, Kind, Machine, Project } from '../store/state.ts';
import type { MachineRuntime } from '../machines/machine-runtime.ts';
import type { AgentState } from '../machines/runtime.ts';
import type { ClientApi, TranscriptResult } from '../machines/link.ts';
import type { LaunchKnowledgeBase } from '../capabilities/agent-spec.ts';
import type { Owner } from '../sessions/owners.ts';

// Runs that a service asks for through the interface (POST /api/runs): the service names an agent configuration and gives a prompt, Bridge
// starts a fresh agent of that configuration in a temporary workspace, follows it to the end of its turn, and hands back its final reply, or
// why the run failed. Then Bridge closes the agent and removes the workspace. It is the independent run of an automation task (see Schedules)
// without the chat, the schedule and the routing: the caller picks the configuration, and the shared steps are in independent-run.ts. A run is
// one turn; a service that needs more submits another run.
//
// The service gets the result by asking for the run, with a wait of up to a minute so that it need not poll: a request that is held for as
// long as a run takes would not survive a restart of the control plane or a proxy on the way. Every run leaves a record for 7 days, which keeps
// what it takes to read its conversation later (see readTranscript), also after its workspace is gone. A run that the control plane's
// restart interrupts fails as interrupted, and its agent and workspace are released when the machine can be reached.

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
const interruptedReason = 'Bridge 重启，这次运行中断了';
const promptFailedReason = '任务没有发给 Agent';
const groupName = '接口运行';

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
  ...(r.reply && { reply: r.reply }),
  ...(r.failure && { failure: r.failure }),
  ...(r.reason && { reason: r.reason }),
});
const listedOf = (r: ApiRun): RunListed => {
  const { reply, ...rest } = viewOf(r);
  return { ...rest, ...(reply && { replyHead: [...reply].slice(0, replyHeadLimit).join('') }) };
};
const isOver = (r: ApiRun) => r.state === 'done' || r.state === 'failed';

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
  runtime: MachineRuntime;
  prepareWorkspace: Operations['prepareWorkspace'];
  removeWorkspace: Operations['removeWorkspace'];
  prepareLaunch: Operations['prepareLaunch'];
  placeSkills?: (m: Machine, cwd: string, kind: Kind, skills: string[]) => Promise<string[]>;
  knowledgeForProject?: (project: Project | undefined) => LaunchKnowledgeBase[];
  machine: (id: string) => Machine;
  online: (m: Machine) => boolean;
  readTranscript: (
    m: Machine,
    params: ClientApi['readTranscript']['params'],
    options?: { timeoutMs?: number },
  ) => Promise<TranscriptResult>;
  now?: () => number;
};

export class ApiRuns {
  declare store: Store;
  declare deps: Deps;
  declare now: () => number;
  declare queues: Map<string, Promise<unknown>>;
  declare starts: Map<string, Promise<unknown>>;
  declare live: Map<string, ApiRun>;
  declare waiters: Map<string, Set<() => void>>;
  declare blocked: SteadyWatch;

  constructor(store: Store, deps: Deps) {
    this.store = store;
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.queues = new Map();
    this.starts = new Map();
    this.live = new Map();
    this.waiters = new Map();
    this.blocked = new SteadyWatch();
    this.interrupt();
  }

  // A run that was starting or running when the control plane stopped is over: the caller that waited is gone with the connection, and the
  // state of the agent is not followed any more. Its agent and workspace are released by tick, once the machine can be reached.
  interrupt() {
    for (const run of this.deps.records.unfinished()) {
      if (!isOver(run)) {
        Object.assign(run, { state: 'failed', failure: 'interrupted', reason: interruptedReason, endedAt: this.now() });
        if (run.agent || run.cwd) run.leftover = true;
        this.deps.records.save(run);
        this.store.log('接口运行', `接口运行 ${run.id.slice(0, 8)} 在 Bridge 重启时被中断，已标记失败`, 'error');
      }
      if (run.leftover) this.live.set(run.id, run);
    }
  }

  // submit: records a run of the configuration that body.config names, by name or ID, and starts its agent in the background. Resolves to the
  // run's id once the run is recorded; whether the agent starts is in the run. Rejects with a code of statuses.
  async submit(body: Record<string, unknown>) {
    const fields = checked(body);
    const { agentConfigs, machines } = this.store.data;
    const config =
      agentConfigs.find((c) => c.id === fields.config) ?? agentConfigs.find((c) => c.name === fields.config);
    if (!config) throw refused('config_not_found', `没有名为「${fields.config}」的 Agent 配置`);
    const machine = machines.find((m) => m.id === config.machineId);
    if (!machine?.enabled || !this.deps.online(machine))
      throw refused(
        'machine_offline',
        `Agent 配置「${config.name}」所在的机器${machine ? ` ${machine.name}` : ''}不在线`,
      );
    const id = uuid();
    const run: ApiRun = {
      id,
      configId: config.id,
      configName: config.name,
      ...(fields.label && { label: fields.label }),
      machineId: machine.id,
      kind: config.kind,
      state: 'starting',
      startedAt: this.now(),
      timeoutMs: fields.timeoutMs,
      agentName: `api-run-${id.slice(0, 8)}`,
      workspaceId: `api-run-${id}`,
    };
    this.live.set(id, run);
    this.deps.records.save(run);
    this.starts.set(
      id,
      enqueue(this.queues, id, () => this.start(run, config, machine, fields.prompt)).catch((e) =>
        this.store.log('接口运行', `接口运行 ${id.slice(0, 8)} 出错，${brief(e)}`, 'error'),
      ),
    );
    return { id };
  }

  // Resolves when the start of run id is over: its agent has its prompt, or the run failed. Only tests need to wait for it.
  async started(id: string) {
    await this.starts.get(id);
  }

  // Starts the agent of run and gives it the prompt. A failure at any step ends the run with its reason and releases what was made.
  async start(run: ApiRun, config: AgentConfig, m: Machine, prompt: string) {
    if (run.state !== 'starting') return;
    try {
      await startAgentSession(
        this.store,
        {
          runtime: this.deps.runtime,
          prepareWorkspace: this.deps.prepareWorkspace,
          prepareLaunch: this.deps.prepareLaunch,
          placeSkills: this.deps.placeSkills,
          knowledgeForProject: this.deps.knowledgeForProject,
        },
        {
          machine: m,
          binding: { name: groupName },
          group: groupName,
          config,
          project: undefined,
          workspaceId: run.workspaceId,
          agentName: run.agentName,
          title: run.label || config.name,
          onWorkspace: (dir) => {
            run.cwd = dir;
            this.deps.records.save(run);
          },
          onAgent: (ref) => {
            run.agent = ref;
            this.deps.records.save(run);
          },
        },
      );
    } catch (e) {
      return this.fail(run, m, 'start_failed', `Agent 启动失败：${brief(e)}`);
    }
    let prompted: AgentState;
    try {
      prompted = await this.deps.runtime.prompt(m, run.agent!, prompt);
    } catch (e) {
      const blocked = e.code === 'agent_blocked';
      return this.fail(run, m, blocked ? 'blocked' : 'start_failed', blocked ? blockedReason : promptFailedReason);
    }
    Object.assign(run, { state: 'running', stateSeq: prompted.stateSeq, replySeq: prompted.replySeq ?? 0 });
    if (prompted.session) run.session = prompted.session;
    this.deps.records.save(run);
  }

  // Follows the running runs of machine m from each poll of its agents (see refresh in server.ts), which also tells the session of each agent
  // so that the conversation can be read whatever becomes of the run. Never rejects.
  sync(m: Machine, agents: AgentState[]) {
    const running = [...this.live.values()].filter((r) => r.state === 'running' && r.machineId === m.id);
    return Promise.all(
      running.map((run) => {
        const agent = run.agent ? claimedAgent(agents, run.agent) : undefined;
        if (agent?.session && agent.session !== run.session) {
          run.session = agent.session;
          this.deps.records.save(run);
        }
        const timedOut = this.now() - run.startedAt >= run.timeoutMs;
        // A run has nobody to answer anything, so every wait for an answer counts.
        const waitSeq = agent && waits(agent) ? agent.stateSeq : undefined;
        const blocked = agent ? this.blocked.confirmed(run.id, waitSeq) : false;
        const finished = agent ? turnEnded(run.stateSeq, agent) : false;
        if (agent && !timedOut && !blocked && !finished) return;
        return enqueue(this.queues, run.id, async () => {
          if (run.state !== 'running') return;
          if (this.now() - run.startedAt >= run.timeoutMs) return this.timeOut(run, m);
          if (!agent) {
            if (await confirmedGone(this.deps.runtime, m, run.agent!)) await this.fail(run, m, 'exited', exitedReason);
            return;
          }
          if (blocked) return this.fail(run, m, 'blocked', blockedReason);
          if (finished) await this.finish(run, m, agent);
        }).catch((e) =>
          this.store.log('接口运行', `接口运行 ${run.id.slice(0, 8)} 跟进状态出错，${brief(e)}`, 'error'),
        );
      }),
    );
  }

  // The run's agent ended its turn: its final reply is the result.
  async finish(run: ApiRun, m: Machine, agent: AgentState) {
    let reply = '';
    try {
      reply = await finalReply(this.deps.runtime, m, run.agent!, agent, run.replySeq ?? 0, replyLimit);
    } catch (e) {
      this.store.log('接口运行', `接口运行 ${run.id.slice(0, 8)} 未能读取最终回复，${brief(e)}`, 'error');
    }
    if (agent.session) run.session = agent.session;
    await this.release(run, m);
    Object.assign(run, { state: 'done', endedAt: this.now(), ...(reply && { reply }) });
    this.settle(run);
  }

  async timeOut(run: ApiRun, m: Machine) {
    await this.fail(run, m, 'timeout', `运行超过 ${spoken(run.timeoutMs)}超时，已中止`);
  }

  // Ends run as failed with the reason, after releasing its agent and workspace.
  async fail(run: ApiRun, m: Machine, failure: ApiRunFailure, reason: string) {
    await this.release(run, m);
    Object.assign(run, { state: 'failed', failure, reason, endedAt: this.now() });
    this.store.log('接口运行', `接口运行 ${run.id.slice(0, 8)} 失败，${reason}`, 'error');
    this.settle(run);
  }

  // Closes the agent of run and removes its temporary workspace, as far as it has them. The record keeps the directory, which the reading of
  // the conversation uses to find the session.
  async release(run: ApiRun, m: Machine) {
    const { runtime, removeWorkspace } = this.deps;
    const short = run.id.slice(0, 8);
    if (run.agent) {
      await closeAgentQuietly(runtime, m, run.agent, (e) =>
        this.store.log('接口运行', `接口运行 ${short} 未能关闭 Agent ${run.agent}，${brief(e)}`, 'error'),
      );
    }
    if (run.cwd) {
      await removeTemporaryWorkspace(removeWorkspace, m, { project: undefined, workspaceId: run.workspaceId }, (e) =>
        this.store.log('接口运行', `接口运行 ${short} 未能清理临时工作目录，${brief(e)}`, 'error'),
      );
    }
    delete run.agent;
    this.blocked.forget(run.id);
  }

  // A run is over: whoever waits for it is answered, and the record is saved.
  settle(run: ApiRun) {
    this.deps.records.save(run);
    if (!run.leftover) this.live.delete(run.id);
    for (const wake of this.waiters.get(run.id) ?? []) wake();
  }

  // Every 10 seconds: ends the runs that took too long, also those whose machine is gone and which no poll reaches, releases what the runs
  // that a restart interrupted left on machines that can be reached, and drops the records of runs that ended more than 7 days ago. Never rejects.
  tick() {
    this.prune();
    const tasks: Promise<unknown>[] = [];
    for (const run of this.live.values()) {
      const m = this.store.data.machines.find((x) => x.id === run.machineId);
      if (!m) continue;
      if (!isOver(run) && this.now() - run.startedAt >= run.timeoutMs) {
        tasks.push(
          enqueue(this.queues, run.id, async () => {
            if (!isOver(run)) await this.timeOut(run, m);
          }),
        );
      } else if (run.leftover && m.enabled && this.deps.online(m)) {
        tasks.push(
          enqueue(this.queues, run.id, async () => {
            if (!run.leftover) return;
            delete run.leftover;
            await this.release(run, m);
            this.deps.records.save(run);
            this.live.delete(run.id);
          }),
        );
      }
    }
    return Promise.all(
      tasks.map((t) => t.catch((e) => this.store.log('接口运行', `接口运行出错，${brief(e)}`, 'error'))),
    );
  }

  prune() {
    this.deps.records.prune(this.now() - retentionMs);
  }

  // The runs' answer to who holds the agent with reference ref on machine machineId (see sessions/owners.ts): the run that starts or runs
  // it, or that a restart interrupted before its agent was released (see interrupt); or nothing. No topic may adopt such an agent.
  holding(machineId: string, ref: string): Owner | undefined {
    const run = [...this.live.values()].find((r) => r.machineId === machineId && r.agent === ref);
    return run && { kind: 'api-run', runId: run.id };
  }

  record(id: string) {
    const run = this.live.get(id) ?? this.deps.records.find(id);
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
        this.waiters.get(id)?.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.waiters.set(id, (this.waiters.get(id) ?? new Set()).add(wake));
    });
    return viewOf(run);
  }

  // list: the runs of the last 7 days, newest first, of the configuration that config names (by name or ID) when it is given, at most limit.
  list({ config, limit }: { config?: unknown; limit?: unknown }) {
    this.prune();
    if (config !== undefined && typeof config !== 'string') throw refused('invalid_request', 'config 应为文字');
    if (limit !== undefined && (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > listMost))
      throw refused('invalid_request', `limit 应为 1 到 ${listMost} 的整数`);
    const newest = this.deps.records.list(config || undefined, (limit as number | undefined) ?? listDefault);
    return { runs: newest.map((r) => listedOf(this.live.get(r.id) ?? r)) };
  }

  // conversation: the latest entries of the conversation of run id, oldest first, read on its machine from the session that the record kept.
  async conversation(id: string, limit: unknown) {
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > conversationMost)
      throw refused('invalid_request', `limit 应为 1 到 ${conversationMost} 的整数`);
    const run = this.record(id);
    if (!run.session) throw refused('no_conversation', '这次运行还没有会话，没有对话可读');
    const m = this.deps.machine(run.machineId);
    let result: TranscriptResult;
    try {
      result = await this.deps.readTranscript(
        m,
        { kind: run.kind, sessionId: run.session, ...(run.cwd && { cwd: run.cwd }), limit: limit as number },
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
