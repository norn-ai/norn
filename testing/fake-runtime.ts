// Fake runtimes for tests: a runtime module for the commands, and in-memory runtimes for the control plane (see fakeRuntimes).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeMethods } from '../machines/runtime-client.ts';
import type { RuntimeMethods } from '../machines/runtime-client.ts';
import type { AgentReply, AgentRequest, ListedAgent, Runtime, ToolCall } from '../machines/runtime.ts';

// A runtime module for tests of the commands (norn task, norn message, norn schedule), which ask the runtime of the client's config
// file which agent runs them (see command-agent.ts). The agent it finds is the one in FAKE_AGENT of the command's environment; without
// it the runtime says there is none. The other operations are never called.
const moduleSource = `
const refuse = async () => { throw Error('not used by the command tests'); };
export default () => ({
  name: 'fake-runtime',
  start: refuse, list: refuse, prompt: refuse, replies: refuse, toolCalls: refuse, requests: refuse,
  answer: refuse, interrupt: refuse, close: refuse, claim: refuse, release: refuse,
  caller: (env) => env.FAKE_AGENT ? { agent: env.FAKE_AGENT } : { reason: 'no agent runs this command' },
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
// - on[operation] replaces the next call of that operation: it gets the params and run, which does what the runtime does otherwise.
// - a runtime with down rejects every operation with that message, or with down itself when it is an Error, such as the error of a client
//   that is offline.
// runtimes[machine id], when set, is a runtime that answers for that machine in place of the in-memory one, such as the herdr runtime over
// a fake herdr program (see fake-herdr-program.ts); its operations are not recorded in calls.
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
export type Operation = Exclude<keyof Runtime, 'name' | 'caller' | 'network'>;
// The params of an operation as the test reads them.
type Params = Record<string, any>;
export type FakeHook = (params: Params, run: (params: Params) => Promise<unknown>) => unknown;

const coded = (code: string, message: string) => Object.assign(Error(message), { code });
const after = (list: { seq: number }[], seq: number | undefined) => list.filter((x) => x.seq > (seq ?? 0));

export function fakeRuntimes() {
  const fake = {
    agents: [] as ListedAgent[],
    replies: {} as FakeHost['replies'],
    toolCalls: {} as FakeHost['toolCalls'],
    requests: {} as FakeHost['requests'],
    stalled: [] as string[],
    down: undefined as FakeHost['down'],
    hosts: {} as Record<string, FakeHost>,
    runtimes: {} as Record<string, Runtime>,
    calls: [] as [Operation, Params][],
    timeouts: [] as (number | undefined)[],
    machines: [] as string[],
    started: 0,
    on: {} as Partial<Record<Operation, FakeHook>>,
    // The link methods of the runtime of machine machineId, as its client answers them.
    client: (machineId: string): RuntimeMethods => runtimeMethods(fake.runtimes[machineId] ?? runtimeOf(machineId)),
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
          replySeq: 0,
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

  function runtimeOf(machineId: string): Runtime {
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
      name: 'fake-runtime',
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
      caller: () => ({ reason: 'not used by the tests of the control plane' }),
    } as Runtime;
  }

  return fake;
}
export type FakeRuntimes = ReturnType<typeof fakeRuntimes>;
