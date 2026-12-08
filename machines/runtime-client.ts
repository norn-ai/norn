import os from 'node:os';
import { pathToFileURL } from 'node:url';
import herdr from '../runtimes/herdr/herdr.ts';
import type { Methods, ClientApi } from './link.ts';
import type { Runtime, RuntimeContext, RuntimeFactory } from './runtime.ts';
// What the client of a machine does with the runtime (see runtime.ts): reads its entry in the config file, loads the module it names,
// and answers the control plane's requests through the runtime. It uses only Node's built-in modules, like the client.

// The runtime entry of the config file: module, the file of a runtime module, and settings, which the module's function takes. Without a
// module the runtime is the herdr module that ships with norn, and settings are its own (see HerdrSettings).
export type RuntimeConfig = { module?: string; settings?: unknown };

export type RuntimeMethods = Pick<
  Methods<ClientApi>,
  | 'agentStart'
  | 'agentList'
  | 'agentPrompt'
  | 'agentReplies'
  | 'agentToolCalls'
  | 'agentRequests'
  | 'agentAnswer'
  | 'agentInterrupt'
  | 'agentClose'
  | 'agentClaim'
  | 'agentRelease'
  | 'runRequest'
  | 'deliverNotice'
  | 'networkAgents'
>;

const operations = [
  'start',
  'list',
  'prompt',
  'replies',
  'toolCalls',
  'requests',
  'answer',
  'interrupt',
  'close',
  'claim',
  'release',
  'caller',
] as const;
const networkOperations = ['join', 'leave', 'run', 'deliver', 'agents'] as const;
const runtimeName = /^[a-z][a-z0-9-]{0,31}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const coded = (code: string, message: string) => Object.assign(Error(message), { code });

// The runtime entry of the config file at file, checked: the module's path is absolute, or under the home directory with ~/.
export function parseRuntime(file: string, entry: unknown): RuntimeConfig {
  if (!isObject(entry))
    throw Error(`配置文件 ${file} 的 runtime 必须是 {"module": 模块文件的路径, "settings": {…}}，两项都可以不写`);
  const { module, settings } = entry;
  if (module !== undefined && (typeof module !== 'string' || !/^(~\/|\/)/.test(module)))
    throw Error(`配置文件 ${file} 的 runtime.module 必须是模块文件的绝对路径或 ~/ 开头的路径`);
  if (settings !== undefined && !isObject(settings)) throw Error(`配置文件 ${file} 的 runtime.settings 必须是对象`);
  return { ...(module !== undefined && { module }), ...(settings !== undefined && { settings }) };
}

// Makes the runtime of config, the herdr module when it names no module. It rejects with a reason that names the module: the client does
// not start with a runtime that it cannot load.
export async function loadRuntime(
  config: RuntimeConfig | undefined,
  context: RuntimeContext,
  home = os.homedir(),
): Promise<Runtime> {
  const file = config?.module?.replace(/^~\//, home + '/');
  const failed = (reason: string) => Error(`没能加载运行时的模块 ${file ?? '（自带的 herdr）'}：${reason}`);
  let runtime: Partial<Runtime>;
  try {
    const create: RuntimeFactory = file ? (await import(pathToFileURL(file).href)).default : herdr;
    if (typeof create !== 'function') throw Error('模块的默认导出必须是创建运行时的函数');
    runtime = create(config?.settings, context);
  } catch (e) {
    throw failed(e.message);
  }
  const problem = flaw(runtime);
  if (problem) throw failed(problem);
  return runtime as Runtime;
}

// What is wrong with the runtime that a module made, or null when nothing is.
function flaw(runtime: Partial<Runtime>) {
  if (!isObject(runtime) || typeof runtime.name !== 'string') return '模块的运行时缺少 name';
  if (!runtimeName.test(runtime.name))
    return `模块的运行时名 ${runtime.name} 不合法：小写字母、数字和连字符，字母开头，最多 32 个字符`;
  for (const operation of operations)
    if (typeof runtime[operation] !== 'function') return `模块的运行时缺少 ${operation} 方法`;
  const network = runtime.network;
  if (network === undefined) return null;
  if (!isObject(network)) return '模块的运行时的 network 必须是对象';
  for (const operation of networkOperations)
    if (typeof network[operation] !== 'function') return `模块的运行时的 network 缺少 ${operation} 方法`;
  return null;
}

// The methods of the runtime of a client: each is the operation of the runtime that it is named for. runRequest, deliverNotice and
// networkAgents are those of the agent network, which a runtime may lack; the reply of the runtime is the response that the first two
// resolve to.
export function runtimeMethods(runtime: Runtime): RuntimeMethods {
  const network = () => {
    if (!runtime.network) throw coded('runtime_refused', `运行时 ${runtime.name} 没有 Agent 网络`);
    return runtime.network;
  };
  return {
    agentStart: async (params) => ({ agent: await runtime.start(params) }),
    agentList: async (params) => ({ agents: await runtime.list(params) }),
    agentPrompt: (params) => runtime.prompt(params),
    agentReplies: async (params) => ({ replies: await runtime.replies(params) }),
    agentToolCalls: async (params) => ({ toolCalls: await runtime.toolCalls(params) }),
    agentRequests: async (params) => ({ requests: await runtime.requests(params) }),
    agentAnswer: async (params) => {
      await runtime.answer(params);
      return {};
    },
    agentInterrupt: async (params) => {
      await runtime.interrupt(params);
      return {};
    },
    agentClose: async (params) => {
      await runtime.close(params);
      return {};
    },
    agentClaim: async (params) => {
      await runtime.claim(params);
      return {};
    },
    agentRelease: async (params) => {
      await runtime.release(params);
      return {};
    },
    runRequest: async ({ request, timeoutMs }) => ({ response: await network().run({ request, timeoutMs }) }),
    deliverNotice: async ({ notice, timeoutMs }) => ({ response: await network().deliver({ notice, timeoutMs }) }),
    networkAgents: async ({ timeoutMs }) => ({ agents: await network().agents({ timeoutMs }) }),
  };
}
