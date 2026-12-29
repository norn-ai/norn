import { runtimeFailure } from '../machines/machine-runtime.ts';
// Fake runtimes for tests: a runtime module for the commands, and in-memory runtimes for the control plane (see fakeRuntimes).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FakeAgentRuntime } from './fake-agent-runtime.ts';
import { conversationRequired } from '../machines/agent-runtime.ts';
import type { AgentRuntime, ProcessInfo, StartSpec, RuntimeEventBody } from '../machines/agent-runtime.ts';
import type { Machine } from '../machines/contracts.ts';
import type { LaunchOptions } from '../runtimes/herdr/launch.ts';

import type { AgentReply, AgentRequest, ListedAgent, Queries, ToolCall } from '../runtimes/herdr/terminal.ts';

// A runtime module for tests of the commands (norn task, norn message, norn schedule), which ask the runtime of the client's config
// file which agent runs them (see command-agent.ts). The agent it finds is the one in FAKE_AGENT of the command's environment; without
// it the runtime says there is none. The other operations are never called.
const moduleSource = `
const refuse = async () => { throw Error('not used by the command tests'); };
export default () => ({
  name: 'fake-runtime',
  fields:['FAKE_AGENT'],open:async()=>({
 retry:refuse,cancel:refuse,start:refuse,attach:refuse,deliver:refuse,answer:refuse,interrupt:refuse,close:refuse,detach:refuse,
 processes:async()=>[],head:()=>'test:0',acknowledge(){},events:refuse,stop:refuse,latestReply:refuse,
 caller:async(env,ref)=>({agent:ref??env.FAKE_AGENT})}),
});
`;

// The config file of a client whose runtime is that module, in a directory of its own that goes when the process ends.
let configFile: string | undefined;
export function fakeRuntimeConfig() {
  if (configFile) return configFile;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fake-runtime-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(module, moduleSource);
  configFile = path.join(dir, 'client.json');
  const config = { url: 'ws://127.0.0.1:9/api/client', token: 't', runtime: { module } };
  fs.writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  return configFile;
}

// In-memory runtimes for the tests of the control plane, which reach them through fake clients (see client): runtimeMethods of a runtime
// that keeps its agents, replies, tool calls and requests in memory. The fake's own fields are the runtime of every machine that hosts
// does not name; hosts[machine id] is the runtime of another machine. Every operation is recorded in calls as [operation, params without
// timeoutMs], its timeoutMs in timeouts and its machine in machines.
// - start adds an idle, unclaimed agent with stateSeq 1 under the next reference a1, a2…, labelled with its title and group.
// - list gives the agents as they are, and prompt the agent as it is; both are the objects that the test can change. An agent whose
//   reference is in stalled takes the text of a prompt into its terminal but never starts on it, so that prompt rejects with
//   prompt_not_started, as the runtime says it must (see Runtime.prompt).
// - replies and toolCalls give those of the agent after the cursor, requests those it waits on, and answer removes the request it answers,
//   or rejects with request_not_found.
// - interrupt only succeeds, close removes the agent, claim marks it claimed or rejects with agent_not_found when there is none, and
//   release drops the claim.
// - an attach of an agent that has no session is refused before the claim, as the client of a machine refuses it (see DurableRuntime.attach).
// - on[operation] replaces the next call of that operation: it gets the params and run, which does what the runtime does otherwise.
// - stream(ref).restart() restarts the runtime under adopted agent ref once committed: the agent is gone, and attaching what its exit names
//   (see the exited event) finds none until the function that it returns brings the agent back, under the reference <ref>+, since a
//   reference names one process here.
// - with closesLate set, a runtime that took an answer does not say yet that the request closed: a test says it with stream(ref).emit.
// - a runtime with down rejects every operation with that message, or with down itself when it is an Error, such as the error of a client
//   that is offline.
export type FakeHost = {
  agents: ListedAgent[];
  replies: Record<string, FakeReply[]>;
  toolCalls: Record<string, FakeToolCall[]>;
  requests: Record<string, AgentRequest[]>;
  stalled?: string[];
  down?: string | Error;
};
// A reply or a tool call as a test writes it: one that says nothing about truncated or failed is neither.
type FakeReply = Omit<AgentReply, 'truncated'> & { truncated?: boolean };
type FakeToolCall = Omit<ToolCall, 'failed'> & { failed?: boolean };
type Terminal = Omit<Queries, 'network'> & {
  start(params: Params): Promise<string>;
  prompt(params: Params): Promise<ListedAgent>;
  answer(params: Params): Promise<void>;
  interrupt(params: Params): Promise<void>;
  close(params: Params): Promise<void>;
  claim(params: Params): Promise<void>;
  release(params: Params): Promise<void>;
};
export type Operation = keyof Terminal;
// The params of an operation as the test reads them.
type Params = Record<string, any>;
export type FakeHook = (params: Params, run: (params: Params) => Promise<unknown>) => unknown;

const coded = (code: string, message: string) => Object.assign(Error(message), { code });
const after = (list: { seq: number }[], seq: number | undefined) => list.filter((x) => x.seq > (seq ?? 0));

function mapped<A extends unknown[], T>(method: string, call: (...args: A) => Promise<T>) {
  return async (...args: A) => {
    try {
      return await call(...args);
    } catch (e) {
      throw runtimeFailure(method, e);
    }
  };
}
export function fakeRuntimes() {
  const fake = {
    agents: [] as ListedAgent[],
    unowned: new Set<string>(),
    replies: {} as FakeHost['replies'],
    toolCalls: {} as FakeHost['toolCalls'],
    requests: {} as FakeHost['requests'],
    stalled: [] as string[],
    down: undefined as FakeHost['down'],
    hosts: {} as Record<string, FakeHost>,
    calls: [] as [Operation, Params][],
    timeouts: [] as (number | undefined)[],
    machines: [] as string[],
    started: 0,
    on: {} as Partial<Record<Operation, FakeHook>>,
    closesLate: false,
    // The link methods of the runtime of machine machineId, as its client answers them.
    launch: async (_id: string, _params: LaunchOptions): Promise<{ args: string[]; resumed: boolean }> => ({
      args: [],
      resumed: false,
    }),
    log: (id: string) => source(id).log,
    owns: (id: string, ref: string) => source(id).tracked.has(ref),
    of: (id: string) => source(id).runtime,
    commit: async (m: Machine) => source(m.id).commit(),
    stream(ref: string) {
      const machine = [...sources.values()].find((x) => x.tracked.has(ref));
      if (!machine) throw Error('no registered process ' + ref);
      return machine.stream(ref);
    },
    processes: mapped('processes', async (m: Machine) => {
      const a = await terminal(m.id).list();
      return { agents: a.map(info), head: source(m.id).log.head() };
    }),
    latestReply: mapped('latestReply', async (m: Machine, ref: string) => {
      const a = host(m.id).agents.find((x) => x.ref === ref);
      if (!a?.replySeq) return null;
      return (await terminal(m.id).replies({ agent: ref, after: a.replySeq - 1 })).at(-1) ?? null;
    }),
    info,
  };

  function operations(host: FakeHost): Record<Operation, (params: Params) => Promise<unknown>> {
    const agentOf = (ref: string) => {
      const agent = host.agents.find((x) => x.ref === ref);
      if (!agent) throw coded('agent_not_found', `no agent ${ref}`);
      return agent;
    };
    return {
      async start({ kind, name, group, title }) {
        const ref = 'a' + ++fake.started;
        const agent = {
          ref,
          kind,
          name,
          status: 'idle',
          claimed: false,
          requestIds: [],
          stateSeq: 1,
          labels: [title, group],
        };
        host.agents.push(agent as ListedAgent);
        return ref;
      },
      list: async () => host.agents,
      async prompt({ agent }) {
        const prompted = agentOf(agent);
        if (host.stalled?.includes(agent))
          throw coded('prompt_not_started', `agent ${agent} did not start on the prompt`);
        return prompted;
      },
      replies: async ({ agent, after: seq }) =>
        after(host.replies[agent] ?? [], seq).map((r) => ({ truncated: false, ...r })),
      toolCalls: async ({ agent, after: seq }) =>
        after(host.toolCalls[agent] ?? [], seq).map((c) => ({ failed: false, ...c })),
      requests: async ({ agent }) => host.requests[agent] ?? [],
      async answer({ agent, request }) {
        const waiting = host.requests[agent] ?? [];
        if (!waiting.some((r) => r.id === request)) throw coded('request_not_found', `no request ${request}`);
        host.requests[agent] = waiting.filter((r) => r.id !== request);
      },
      async interrupt() {},
      async close({ agent }) {
        host.agents = host.agents.filter((x) => x.ref !== agent);
      },
      async claim({ agent }) {
        agentOf(agent).claimed = true;
      },
      async release({ agent }) {
        const found = host.agents.find((x) => x.ref === agent);
        if (found) found.claimed = false;
      },
    };
  }

  function terminal(machineId: string): Terminal {
    const run =
      (operation: Operation) =>
      async (params: Params = {}) => {
        const { timeoutMs, ...rest } = params;
        fake.calls.push([operation, rest]);
        fake.timeouts.push(timeoutMs);
        fake.machines.push(machineId);
        await null;
        const host = fake.hosts[machineId] ?? fake;
        if (host.down) throw host.down instanceof Error ? host.down : Error(host.down);
        const own = (p: Params) => operations(host)[operation](p);
        const hook = fake.on[operation];
        if (!hook) return own(rest);
        delete fake.on[operation];
        return hook(rest, own);
      };
    return {
      start: run('start'),
      list: run('list'),
      prompt: run('prompt'),
      replies: run('replies'),
      toolCalls: run('toolCalls'),
      requests: run('requests'),
      answer: run('answer'),
      interrupt: run('interrupt'),
      close: run('close'),
      claim: run('claim'),
      release: run('release'),
    } as Terminal;
  }

  function host(id: string): FakeHost {
    return fake.hosts[id] ?? fake;
  }
  function info(a: ListedAgent): ProcessInfo {
    const common = {
      displayRef: a.ref,
      title: a.name,
      kind: a.kind,
      cwd: a.cwd,
      status: a.status,
      resume: a.session,
      hidden: !!a.hidden,
      labels: a.labels,
    };
    return a.claimed ? { ...common, attached: true, process: a.ref } : { ...common, attached: false, ref: a.ref };
  }
  const sources = new Map<string, ReturnType<typeof build>>();
  function source(id: string) {
    if (!sources.has(id)) sources.set(id, build(id));
    return sources.get(id)!;
  }
  function build(id: string) {
    const log = new FakeAgentRuntime(id);
    const tracked = new Map<string, { blocked: boolean; requests: Set<number> }>();
    const operations = new Map<string, string>();
    // What an attach finds the agent of a process that a restart ended with, and the reference that the agent has once it is back.
    const restored = new Map<string, string>();
    const current = () => terminal(id);
    async function register(target: StartSpec | string, operationId: string = crypto.randomUUID()) {
      const prior = operations.get(operationId);
      if (prior) return { process: prior };
      let ref: string;
      let resume: string | undefined;
      const attach = typeof target === 'string';
      if (attach) {
        ref = restored.get(target) ?? target;
        const taken = host(id).agents.find((a) => a.ref === ref);
        if (restored.has(target) && !taken) throw coded('runtime_unreachable', 'agent_not_restored');
        if (restored.has(target) && taken?.claimed) throw coded('start_failed', 'Agent 已被接管');
        if (taken && !taken.session) throw coded('start_failed', conversationRequired);
      } else {
        if (fake.started > 0 && host(id).agents.length === 0)
          await new Promise<void>((resolve) => setImmediate(resolve));
        const { kind, cwd, model, permissionMode, allowedCommands, instructions } = target;
        const requested =
          target.resume && (await current().list()).some((a) => a.kind === kind && a.session === target.resume)
            ? undefined
            : target.resume;
        const launch = await fake.launch(id, {
          kind,
          dir: cwd,
          ...(model && { model }),
          ...(permissionMode && kind === 'claude' && { permissionMode }),
          ...(allowedCommands && { allowedCommands }),
          ...(instructions && { prompt: instructions }),
          ...(requested && { resume: requested }),
        });
        if (launch.resumed) resume = requested;
        ref = await current().start({
          kind,
          cwd,
          name: 'norn-' + crypto.randomUUID().slice(0, 8),
          command: launch.args,
          title: target.title,
          group: target.group ?? 'norn',
          timeoutMs: 90000,
        });
      }
      operations.set(operationId, ref);
      try {
        await current().claim({ agent: ref });
      } catch (e) {
        if (!attach) await current().close({ agent: ref });
        throw e;
      }
      const a = host(id).agents.find((x) => x.ref === ref);
      tracked.set(ref, { blocked: false, requests: new Set() });
      log.emit(ref, {
        type: 'started',
        operationId,
        kind: a?.kind ?? '',
        cwd: a?.cwd ?? '',
        ...(resume && { resume }),
      });
      if (a?.status === 'working') log.emit(ref, { type: 'turn.started' });
      return { process: ref };
    }
    async function end(agent: string, release: boolean) {
      if (release) await current().release({ agent });
      else await current().close({ agent });
      tracked.delete(agent);
      log.exit(agent, release ? 'detached' : 'closed');
    }
    const pending = new Set<string>();
    const delivered = new Set<string>();
    const runtime: AgentRuntime = {
      retry: log.retry.bind(log),
      cancel: async (operation) => {
        const ref = operations.get(operation);
        if (ref) await end(ref, false);
      },
      start: register,
      attach: register,
      events: log.events.bind(log),
      async deliver(agent, input) {
        if (delivered.has(input.id)) return { delivered: true };
        const p = tracked.get(agent);
        if (!p) return { delivered: false, reason: 'gone' };
        if (p.blocked || p.requests.size) return { delivered: false, reason: 'waiting' };
        if (log.inTurn(agent) && input.text.startsWith('/')) return { delivered: false, reason: 'busy' };
        try {
          if (pending.has(input.id)) throw coded('not_delivered', 'interrupted');
          pending.add(input.id);
          await current().prompt({ agent, text: input.text });
          const result = await log.deliver(agent, input);
          if (result.delivered) delivered.add(input.id);
          return result;
        } catch (e) {
          if (
            ['agent_blocked', 'agent_not_ready', 'agent_busy', 'client_offline', 'runtime_unreachable'].includes(e.code)
          )
            pending.delete(input.id);
          if (e.code === 'agent_blocked') return { delivered: false, reason: 'waiting' };
          if (e.code === 'agent_not_ready' || e.code === 'agent_busy') return { delivered: false, reason: 'busy' };
          if (e.code === 'agent_not_found') return { delivered: false, reason: 'gone' };
          throw runtimeFailure('deliver', e);
        }
      },
      answer: async (agent, request, answer) => {
        await current().answer({ agent, request: Number(request), answer });
        if (fake.closesLate) return;
        if (tracked.get(agent)?.requests.delete(Number(request)))
          log.emit(agent, { type: 'request.closed', request, how: 'answered' });
      },
      interrupt: (agent) => current().interrupt({ agent }),
      close: (agent) => end(agent, false),
      detach: (agent) => end(agent, true),
    };
    // Tests queue facts in source order. A commit never reads a process list to infer a turn boundary.
    const facts: (() => void)[] = [];
    function commit() {
      for (const fact of facts.splice(0)) fact();
    }
    function stream(ref: string) {
      const p = tracked.get(ref)!;
      function emit(event: RuntimeEventBody) {
        facts.push(() => {
          if (event.type === 'stuck') p.blocked = true;
          if (event.type === 'turn.started' || event.type === 'request.opened' || event.type === 'turn.ended')
            p.blocked = false;
          if (event.type === 'request.opened') p.requests.add(Number(event.request.id));
          if (event.type === 'request.closed') p.requests.delete(Number(event.request));
          log.emit(ref, event);
        });
      }
      return {
        emit,
        terminalTurn() {
          if (!log.inTurn(ref)) emit({ type: 'turn.started' });
        },
        reply(text: string, truncated = false) {
          emit({ type: 'reply', text, phase: 'final', ...(truncated && { truncated: true }) });
        },
        finish(text?: string) {
          facts.push(() => {
            p.blocked = false;
            log.endTurn(ref, log.turnInput(ref), text);
          });
        },
        exit() {
          const h = host(id);
          h.agents = h.agents.filter((a) => a.ref !== ref || !a.claimed);
          facts.push(() => {
            tracked.delete(ref);
            log.exit(ref);
          });
        },
        restart() {
          const h = host(id);
          const agent = h.agents.find((a) => a.ref === ref)!;
          h.agents = h.agents.filter((a) => a !== agent);
          facts.push(() => {
            tracked.delete(ref);
            restored.set(log.restart(ref), ref + '+');
          });
          return () => {
            h.agents.push({ ...agent, ref: ref + '+', status: 'idle', claimed: false });
          };
        },
        open(n: number) {
          const r = host(id).requests[ref]?.find((r) => r.id === n);
          if (!r) throw Error('missing request ' + n);
          emit({
            type: 'request.opened',
            request: {
              ...r,
              id: String(n),
              questions:
                r.kind === 'question'
                  ? r.questions.map(({ multiSelect, ...q }) => ({ ...q, multiple: multiSelect }))
                  : undefined,
            },
          });
        },
        withdraw(n: number) {
          emit({ type: 'request.closed', request: String(n), how: 'withdrawn' });
        },
        tools(...calls: FakeToolCall[]) {
          for (const c of calls)
            emit({
              type: 'tool',
              name: c.toolName,
              call: c.callId,
              phase: c.phase,
              ...(c.title && { title: c.title }),
              ...(c.failed && { failed: true }),
            });
        },
      };
    }
    const guarded: AgentRuntime = {
      start: mapped('start', runtime.start),
      attach: mapped('attach', runtime.attach),
      deliver: runtime.deliver,
      close: mapped('close', runtime.close),
      detach: mapped('detach', runtime.detach),
      interrupt: mapped('interrupt', runtime.interrupt),
      answer: mapped('answer', runtime.answer),
      retry: mapped('retry', runtime.retry),
      cancel: mapped('cancel', runtime.cancel),
      async *events(after, options) {
        try {
          yield* runtime.events(after, options);
        } catch (e) {
          throw runtimeFailure('runtimeEvents', e);
        }
      },
    };
    return { runtime: guarded, log, stream, commit, tracked };
  }
  return fake;
}
export type FakeRuntimes = ReturnType<typeof fakeRuntimes>;

export const fakeCaller = async ({ env, ref }: import('../machines/command-agent.ts').Locator) => {
  const agent = ref ?? env.FAKE_AGENT;
  return agent ? { agent } : { reason: 'no agent runs this command' };
};
