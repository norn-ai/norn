// The herdr runtime: norn's runtime interface (see runtime.ts) on top of the herdr program and its socket API, in one herdr session of the
// machine. An agent's reference is the id of its pane. Each group of agents gets a workspace labelled with the group, and each agent a tab
// labelled with its title, in whose root pane it starts. Claiming an agent turns on the remote answers of its pane, which herdr turns off
// when the agent exits, is released or another agent takes the pane.
import { invalid, local, string } from '../../machine-tools.ts';
import { decisions, runtimeErrorCodes } from '../../runtime.ts';
import type {
  AgentNetwork,
  NetworkCenter,
  RequestAnswer,
  Runtime,
  RuntimeContext,
  RuntimeErrorCode,
  StartParams,
} from '../../runtime.ts';
import { herdrResult, runHerdr } from './program.ts';
import { agentState, answerArguments, listedAgents, reply, request, toolCall } from './mapping.ts';
import type {
  HerdrAgent,
  HerdrOpened,
  HerdrReply,
  HerdrRequest,
  HerdrSnapshot,
  HerdrToolCall,
  HerdrWorkspaces,
} from './mapping.ts';
import { Relay, relayMethods } from './relay.ts';

// The settings of the herdr runtime in the client's config: bin, the path of the herdr program (absolute, or under the home directory
// with ~/), and session, the herdr session whose agents the runtime runs.
export type HerdrSettings = { bin: string; session: string };
const defaultSettings: HerdrSettings = { bin: '~/.local/bin/herdr', session: 'default' };
const sessionName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// The settings of a config entry, checked; an entry without settings takes the defaults.
export function herdrSettings(settings: unknown): HerdrSettings {
  if (settings === undefined) return defaultSettings;
  if (!isObject(settings))
    throw Error('herdr 运行时的 settings 必须是对象：{"bin": Herdr 程序的路径, "session": Herdr session 名称}');
  const { bin = defaultSettings.bin, session = defaultSettings.session } = settings;
  if (typeof bin !== 'string' || !/^(~\/|\/)/.test(bin))
    throw Error('herdr 运行时的 settings.bin 必须是 Herdr 程序的绝对路径或 ~/ 开头的路径');
  if (typeof session !== 'string' || !sessionName.test(session))
    throw Error('herdr 运行时的 settings.session 必须是 Herdr session 名称：英文字母、数字、- 和 _，字母或数字开头');
  return { bin, session };
}

export default function herdr(settings: unknown, context: RuntimeContext): Runtime {
  return herdrRuntime({ ...herdrSettings(settings), ...context });
}

// What the runtime runs with: its settings, what the client gives it, and busyWaitMs, how long a start tries again while herdr refuses
// to start the agent because the shell of its new pane is still busy starting (agent_pane_busy).
export type HerdrOptions = HerdrSettings & RuntimeContext & { busyWaitMs?: number };
// herdr's result for args, or a rejection with herdr's own code.
type HerdrCommand = <T>(args: string[], timeoutMs?: number) => Promise<T>;
// How long herdr waits for a new agent to be ready, and how long a start may take in all unless the call says otherwise: opening its
// place, waiting for a busy shell and herdr's wait. Any other call takes at most 12 s unless it says otherwise (see run in
// machine-tools.ts).
const readyTimeoutMs = 60000;
const startTimeoutMs = 90000;
const busyPollMs = 250;

// The time left until a deadline timeoutMs from now, which each command of a start gets as its own timeout.
function countdown(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  return () => Math.max(deadline - Date.now(), 0);
}

export function herdrRuntime({ bin, session, env, log, busyWaitMs = 10000 }: HerdrOptions): Runtime {
  async function herdrCommand<T>(args: string[], timeoutMs?: number): Promise<T> {
    const ran = await runHerdr(bin, session, args, { env, timeoutMs }).catch((e) => {
      throw notRun(e, bin);
    });
    return herdrResult(ran) as T;
  }
  const places = placeOpener(herdrCommand);

  // The params are checked before anything opens. A pane whose agent did not start is closed again.
  async function start(params: StartParams & { timeoutMs?: number }) {
    const left = countdown(params.timeoutMs ?? startTimeoutMs);
    const dir = local(params.cwd, 'cwd');
    const kind = string(params.kind, 'kind');
    const name = string(params.name, 'name');
    const command = strings(params.command, 'command');
    const place = { group: string(params.group, 'group'), title: string(params.title, 'title'), dir };
    const pane = await places.open(place, left);
    const agentInPane = ['agent', 'start', name, '--kind', kind, '--pane', pane];
    const args = [...agentInPane, '--timeout', String(readyTimeoutMs), '--', ...command];
    try {
      await startInPane(args, left);
    } catch (e) {
      await herdrCommand(['pane', 'close', pane]).catch((closing) =>
        log(`没能关闭启动失败的 Agent 所在的 pane ${pane}：${closing.message}`),
      );
      throw e;
    }
    return pane;
  }

  // A new pane's shell may still be starting, and herdr refuses a pane whose shell is busy. An agent that herdr started but that waits for
  // a confirmation such as a trust prompt reports agent_not_ready once herdr's wait runs out: it runs, and prompts say it is blocked.
  async function startInPane(args: string[], left: () => number) {
    for (let waited = 0; ; waited += busyPollMs) {
      try {
        await herdrCommand(args, left());
        return;
      } catch (e) {
        if (e.code === 'agent_not_ready') return;
        if (e.code !== 'agent_pane_busy' || waited >= busyWaitMs) throw e;
      }
      await pause(busyPollMs);
    }
  }

  return {
    name: 'herdr',
    start: neutral(start),
    list: neutral(async ({ timeoutMs } = {}) => {
      const { snapshot } = await herdrCommand<{ snapshot: HerdrSnapshot }>(['api', 'snapshot'], timeoutMs);
      return listedAgents(snapshot);
    }),
    prompt: neutral(async ({ agent, text, timeoutMs }) => {
      const args = ['agent', 'prompt', string(agent, 'agent'), string(text, 'text')];
      const prompted = await herdrCommand<{ agent: HerdrAgent }>(args, timeoutMs);
      return agentState(prompted.agent);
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
    answer: neutral(async ({ agent, request: id, answer, timeoutMs }) => {
      const args = ['agent', 'answer', string(agent, 'agent'), String(requestId(id))];
      await herdrCommand([...args, ...answerArguments(checked(answer))], timeoutMs);
    }),
    interrupt: neutral(async ({ agent, timeoutMs }) => {
      await herdrCommand(['agent', 'send-keys', string(agent, 'agent'), 'esc'], timeoutMs);
    }),
    close: neutral(async ({ agent, timeoutMs }) => {
      await herdrCommand(['pane', 'close', string(agent, 'agent')], timeoutMs);
    }),
    claim: neutral(async ({ agent, timeoutMs }) => {
      await herdrCommand(['pane', 'remote-answers', string(agent, 'agent'), 'on'], timeoutMs);
    }),
    release: neutral(async ({ agent, timeoutMs }) => {
      await herdrCommand(['pane', 'remote-answers', string(agent, 'agent'), 'off'], timeoutMs);
    }),
    // herdr puts the pane's id into the environment of what runs in it, and the session into that of a session other than default.
    caller(processEnv) {
      const pane = processEnv.HERDR_PANE_ID;
      if (!pane) return { reason: '没有在 Herdr 的 pane 里运行（没有 HERDR_PANE_ID）' };
      const where = processEnv.HERDR_SESSION || 'default';
      if (where !== session)
        return { reason: `这个 Agent 在 Herdr session ${where} 里，这台机器的 Bridge 客户端用的是 session ${session}` };
      return { agent: pane };
    },
    network: herdrNetwork(session, env, log, herdrCommand),
  };
}

// Opens the place of a new agent and resolves to its pane: a tab in the workspace whose label is the group, or a new workspace with that
// label, whose first tab gets the title. herdr's --cwd needs a directory that exists, or it falls back to the home directory. One place
// opens at a time, so that starts of one group at the same time create its workspace once. Each command gets the time that left() says
// is left of the start.
type Place = { group: string; title: string; dir: string };
function placeOpener(herdrCommand: HerdrCommand) {
  let opening: Promise<unknown> = Promise.resolve();

  async function openPlace({ group, title, dir }: Place, left: () => number) {
    const { workspaces } = await herdrCommand<HerdrWorkspaces>(['workspace', 'list'], left());
    const workspace = workspaces.find((w) => w.label === group);
    if (workspace) {
      const inWorkspace = ['tab', 'create', '--workspace', workspace.workspace_id];
      const args = [...inWorkspace, '--cwd', dir, '--label', title, '--no-focus'];
      const tab = await herdrCommand<HerdrOpened>(args, left());
      return tab.root_pane.pane_id;
    }
    const args = ['workspace', 'create', '--cwd', dir, '--label', group, '--no-focus'];
    const created = await herdrCommand<HerdrOpened>(args, left());
    await herdrCommand(['tab', 'rename', created.tab.tab_id, title], left());
    return created.root_pane.pane_id;
  }

  return {
    open(place: Place, left: () => number) {
      const opened = opening.then(() => openPlace(place, left));
      opening = opened.catch(() => {});
      return opened;
    },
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
  const methods = relayMethods(env);
  return {
    join(machine, reach) {
      center = reach;
      relay.follow({ name: machine, session });
    },
    leave() {
      relay.stop();
    },
    run: neutral(async ({ request, timeoutMs }) => {
      const { response } = await methods.runRequest({ session, request, timeoutMs });
      return response;
    }),
    deliver: neutral(async ({ notice, timeoutMs }) => {
      const { response } = await methods.deliverNotice({ session, notice, timeoutMs });
      return response;
    }),
    agents: neutral(async ({ timeoutMs } = {}) => {
      const { agents } = await herdrCommand<{ agents: object[] }>(['agent', 'list'], timeoutMs);
      return agents;
    }),
  };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const coded = (code: RuntimeErrorCode, message: string) => Object.assign(Error(message), { code });

// herdr's codes that norn has under another name (see runtime.ts). The codes that norn shares with herdr keep their name, and any other
// code of herdr is runtime_refused.
const herdrCodes: Record<string, RuntimeErrorCode> = {
  pane_not_found: 'agent_not_found',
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

function strings(v: unknown, what: string) {
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) throw invalid(what);
  return v as string[];
}

const isSeq = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function afterArguments(after: unknown) {
  if (after === undefined) return [];
  if (!isSeq(after)) throw invalid('after');
  return ['--after', String(after)];
}

function requestId(id: unknown) {
  if (!isSeq(id)) throw invalid('request');
  return id;
}

// answer, once it is one of the two shapes of RequestAnswer.
function checked(answer: RequestAnswer): RequestAnswer {
  if (!isObject(answer)) throw invalid('answer');
  if ('answers' in answer) {
    const lists = isObject(answer.answers) ? Object.values(answer.answers) : [null];
    if (!lists.every((list) => Array.isArray(list) && list.every((s) => typeof s === 'string')))
      throw invalid('answers');
    return answer;
  }
  if (!decisions.includes(answer.decision)) throw invalid('decision');
  if (answer.message !== undefined && typeof answer.message !== 'string') throw invalid('message');
  return answer;
}
