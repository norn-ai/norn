// DurableRuntime owns all managed operations. The CLI supplies read-only queries and the network relay.
import fs from 'node:fs';

import { invalid, string } from '../../machines/machine-tools.ts';
import type { Runtime, AgentNetwork, NetworkCenter, RuntimeContext } from '../../machines/runtime.ts';
import { runtimeErrorCodes } from './terminal.ts';
import type { Queries, RuntimeErrorCode } from './terminal.ts';
import { herdrResult, runHerdr } from './program.ts';
import { listedAgents, reply, request, toolCall } from './mapping.ts';
import type { HerdrReply, HerdrRequest, HerdrSnapshot, HerdrToolCall } from './mapping.ts';
import { herdrUpdater } from './update.ts';
import { Relay, relayMethods } from './relay.ts';

// The settings of the herdr runtime in the client's config: bin, the path of the herdr program (absolute, or under the home directory
// with ~/), session, the herdr session whose agents the runtime runs, and update, whether norn may update that installation.
export type HerdrSettings = { bin: string; session: string; update: boolean };
const defaultSettings: HerdrSettings = { bin: '~/.local/bin/herdr', session: 'default', update: false };
const sessionName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The settings of a config entry, checked; an entry without settings takes the defaults.
export function herdrSettings(settings: unknown): HerdrSettings {
  if (settings === undefined) return defaultSettings;
  if (!isObject(settings))
    throw Error('herdr 运行时的 settings 必须是对象：{"bin": Herdr 程序的路径, "session": Herdr session 名称}');
  const { bin = defaultSettings.bin, session = defaultSettings.session, update = defaultSettings.update } = settings;
  if (typeof bin !== 'string' || !/^(~\/|\/)/.test(bin))
    throw Error('herdr 运行时的 settings.bin 必须是 Herdr 程序的绝对路径或 ~/ 开头的路径');
  if (typeof session !== 'string' || !sessionName.test(session))
    throw Error('herdr 运行时的 settings.session 必须是 Herdr session 名称：英文字母、数字、- 和 _，字母或数字开头');
  if (typeof update !== 'boolean') throw Error('herdr 运行时的 settings.update 必须为布尔值');
  return { bin, session, update };
}

export default function herdr(settings: unknown, context: RuntimeContext): Runtime {
  const options = { ...herdrSettings(settings), ...context };
  const terminal = herdrQueries(options);
  return {
    name: 'herdr',
    fields: ['HERDR_PANE_ID', 'HERDR_SESSION'],
    network: terminal.network,
    updater: herdrUpdater(options),
    updateEnabled: options.update,
    open: async ({ create, ...scope }) => {
      const { DurableRuntime } = await import('./durable-runtime.ts');
      const { databasePath } = await import('./runtime-store.ts');
      return DurableRuntime.open(
        {
          ...options,
          ...scope,
          preview: async (agent, seq) => {
            const last = (await terminal.replies({ agent, after: seq - 1 })).find((r) => r.seq === seq);
            return last ? { text: last.text, truncated: last.truncated } : null;
          },
        },
        create && !fs.existsSync(databasePath({ ...options, ...scope })),
      );
    },
  };
}

export type HerdrOptions = Pick<HerdrSettings, 'bin' | 'session'> & RuntimeContext;
// herdr's result for args, or a rejection with herdr's own code.
type HerdrCommand = <T>(args: string[], timeoutMs?: number) => Promise<T>;
export function herdrQueries({ bin, session, env, log }: HerdrOptions): Queries {
  async function herdrCommand<T>(args: string[], timeoutMs?: number): Promise<T> {
    const ran = await runHerdr(bin, session, args, { env, timeoutMs }).catch((e) => {
      throw notRun(e, bin);
    });
    return herdrResult(ran) as T;
  }

  return {
    list: neutral(async ({ timeoutMs } = {}) => {
      const { snapshot } = await herdrCommand<{ snapshot: HerdrSnapshot }>(['api', 'snapshot'], timeoutMs);
      return listedAgents(snapshot);
    }),
    replies: neutral(async ({ agent, after, timeoutMs }) => {
      const args = ['agent', 'replies', string(agent, 'agent'), ...afterArguments(after)];
      const { replies } = await herdrCommand<{ replies: HerdrReply[] }>(args, timeoutMs);
      return replies.map(reply);
    }),
    toolCalls: neutral(async ({ agent, after, timeoutMs }) => {
      const args = ['agent', 'tool-calls', string(agent, 'agent'), ...afterArguments(after)];
      const { tool_calls } = await herdrCommand<{ tool_calls: HerdrToolCall[] }>(args, timeoutMs);
      return tool_calls.map(toolCall);
    }),
    requests: neutral(async ({ agent, timeoutMs }) => {
      const args = ['agent', 'requests', string(agent, 'agent')];
      const { requests } = await herdrCommand<{ requests: HerdrRequest[] }>(args, timeoutMs);
      return requests.map(request);
    }),
    network: herdrNetwork(session, env, log, herdrCommand),
  };
}

// The agent network through herdr's socket API: the relay registers with the herdr of the session (see relay.ts). The agents that the
// network lists are those of `herdr agent list`, which the herdr of another machine shows as they are.
function herdrNetwork(
  session: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  herdrCommand: HerdrCommand,
): AgentNetwork {
  let center: () => NetworkCenter | null = () => null;
  const relay = new Relay({ env, center: () => center(), log });
  const methods = relayMethods(session, env);
  return {
    join(machine, reach) {
      center = reach;
      relay.follow({ name: machine, session });
    },
    leave() {
      relay.stop();
    },
    run: neutral(async ({ request, timeoutMs }) => {
      const { response } = await methods.runRequest({ request, timeoutMs });
      return response;
    }),
    deliver: neutral(async ({ notice, timeoutMs }) => {
      const { response } = await methods.deliverNotice({ notice, timeoutMs });
      return response;
    }),
    agents: neutral(async ({ timeoutMs } = {}) => {
      const { agents } = await herdrCommand<{ agents: object[] }>(['agent', 'list'], timeoutMs);
      return agents;
    }),
  };
}

const coded = (code: RuntimeErrorCode, message: string) => Object.assign(Error(message), { code });

// herdr's codes that norn has under another name (see runtime.ts). The codes that norn shares with herdr keep their name, and any other
// code of herdr is runtime_refused.
const herdrCodes: Record<string, RuntimeErrorCode> = {
  pane_not_found: 'agent_not_found',
  agent_not_running: 'agent_not_found',
  server_not_running: 'runtime_unreachable',
  herdr_unreachable: 'runtime_unreachable',
  herdr_invalid_response: 'runtime_invalid_response',
  timeout: 'timed_out',
};
const isRuntimeCode = (code: unknown): code is RuntimeErrorCode => runtimeErrorCodes.includes(code as RuntimeErrorCode);

function runtimeError(e: { code?: unknown; message?: string }) {
  const code = herdrCodes[String(e.code)] ?? (isRuntimeCode(e.code) ? e.code : 'runtime_refused');
  return coded(code, e.message ?? String(e));
}

// operation, rejecting with norn's codes only.
function neutral<P extends unknown[], R>(operation: (...params: P) => Promise<R>) {
  return async (...params: P): Promise<R> => {
    try {
      return await operation(...params);
    } catch (e) {
      throw runtimeError(e);
    }
  };
}

// A failure to run the program at all, or to finish it in time (see run in machine-tools.ts).
function notRun(e: { code?: string; message: string }, bin: string) {
  if (e.code === 'timed_out' || e.code === 'invalid_params') return e;
  return coded('runtime_unreachable', `没能运行 Herdr 程序 ${bin}：${e.message}`);
}

const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function afterArguments(after: unknown) {
  if (after === undefined) return [];
  if (!isSeq(after)) throw invalid('after');
  return ['--after', String(after)];
}
