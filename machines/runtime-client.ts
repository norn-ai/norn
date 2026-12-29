import { agentKinds, permissionModes } from './contracts.ts';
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

import type { LocalRuntime, RuntimeEvent } from './agent-runtime.ts';
export type RuntimeMethods = Pick<
  Methods<ClientApi>,
  | 'start'
  | 'attach'
  | 'deliver'
  | 'answer'
  | 'retry'
  | 'interrupt'
  | 'close'
  | 'detach'
  | 'processes'
  | 'latestReply'
  | 'runtimeEvents'
  | 'cancelOperation'
  | 'cancelEvents'
  | 'runRequest'
  | 'deliverNotice'
  | 'networkAgents'
>;
const operations = [
  'cancel',
  'start',
  'attach',
  'deliver',
  'answer',
  'retry',
  'interrupt',
  'close',
  'detach',
  'events',
  'head',
  'acknowledge',
  'processes',
  'latestReply',
  'caller',
  'stop',
] as const;
export function checked(runtime: LocalRuntime) {
  const missing = operations.filter((op) => typeof runtime?.[op] !== 'function');
  if (missing.length) throw Error('模块的运行时缺少 ' + missing.join(', '));
  return runtime;
}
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
  if (typeof runtime.open !== 'function') return '模块的运行时缺少 open 方法';
  if (!Array.isArray(runtime.fields) || runtime.fields.some((x) => typeof x !== 'string' || !x))
    return '模块的运行时缺少 fields';
  if (runtime.updater !== undefined && typeof runtime.updater !== 'function') return '模块的运行时 updater 应为函数';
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
export function runtimeMethods(runtime: Runtime, local: () => LocalRuntime, signal: AbortSignal): RuntimeMethods {
  let owner: string | undefined;
  let waiting: { reader: string; controller: AbortController } | undefined;
  const requireId = (id: string) => {
    if (typeof id !== 'string' || !id) throw coded('invalid_params', '缺少操作或进程 ID');
    return id;
  };
  const done = async (p: Promise<void>) => {
    await p;
    return {};
  };

  const network = () => {
    if (!runtime.network) throw coded('runtime_refused', `运行时 ${runtime.name} 没有 Agent 网络`);
    return runtime.network;
  };
  return {
    start: ({ spec, operationId }) => {
      requireId(operationId);
      if (
        !agentKinds.includes(spec?.kind) ||
        typeof spec.cwd !== 'string' ||
        !/^([/]|~[/])/.test(spec.cwd) ||
        typeof spec.title !== 'string' ||
        !spec.title ||
        [spec.group, spec.instructions, spec.resume, spec.model].some(
          (v) => v !== undefined && typeof v !== 'string',
        ) ||
        (spec.permissionMode !== undefined && !permissionModes.includes(spec.permissionMode)) ||
        (spec.allowedCommands !== undefined &&
          (!Array.isArray(spec.allowedCommands) || spec.allowedCommands.some((c) => typeof c !== 'string')))
      )
        throw coded('invalid_params', '启动参数无效');
      return local().start(spec, operationId);
    },
    attach: ({ ref, operationId }) => {
      requireId(operationId);
      return local().attach(ref, operationId);
    },
    deliver: ({ process, input }) => {
      requireId(input?.id);
      requireId(process);
      requireId(input.text);
      return local().deliver(process, input);
    },
    answer: ({ process, request, answer }) => {
      requireId(request);
      return done(local().answer(process, request, answer));
    },
    retry: ({ process }) => done(local().retry(requireId(process))),
    interrupt: ({ process }) => done(local().interrupt(process)),
    close: ({ process }) => done(local().close(process)),
    detach: ({ process }) => done(local().detach(process)),
    processes: async () => {
      const r = local();
      return { agents: await r.processes(), head: r.head(), unavailable: r.unavailable };
    },
    latestReply: ({ ref }) => local().latestReply(ref),
    cancelOperation: ({ operation }) => done(local().cancel(requireId(operation))),
    cancelEvents: ({ reader }) => {
      if (owner === reader) {
        owner = undefined;
        waiting?.controller.abort();
      }
      return {};
    },
    async runtimeEvents({ after, reader }) {
      signal.throwIfAborted();
      requireId(reader);
      if ((owner && reader !== owner) || (waiting && !waiting.controller.signal.aborted))
        throw coded('invalid_params', 'runtime reader already active');
      const r = local(),
        controller = new AbortController();
      owner = reader;
      waiting = { reader, controller };
      const timer = setTimeout(() => controller.abort(), 25000);
      try {
        const previous = after ?? r.head().split(':')[0] + ':0';
        if (after) r.acknowledge(after);
        const events: RuntimeEvent[] = [];
        let bytes = Buffer.byteLength(JSON.stringify({ previous, events }));
        const stop = AbortSignal.any([signal, controller.signal]);
        let head: string | undefined;
        for await (const event of r.events(after, { signal: stop })) {
          if (stop.aborted) break;
          head ??= r.head();
          let item = event;
          let size = Buffer.byteLength(JSON.stringify(item)) + 1;
          if (events.length && bytes + size > 8 * 1024 * 1024) break;
          // Reserve space for the RPC envelope below the 100 MiB WebSocket limit.
          if (bytes + size + 1024 > 100 * 1024 * 1024) {
            const { process, cursor, at } = event;
            const gap = { process, cursor, at, type: 'journal', status: 'gap', reason: 'event_too_large' } as const;
            item = event.metadataTruncated ? gap : { ...gap, turnId: event.turnId, deliveries: event.deliveries };
            if (bytes + Buffer.byteLength(JSON.stringify(item)) + 1025 > 100 * 1024 * 1024) item = gap;
            size = Buffer.byteLength(JSON.stringify(item)) + 1;
          }
          bytes += size;
          events.push(item);
          if (event.cursor === head || events.length === 100) break;
        }
        return { previous, events };
      } finally {
        clearTimeout(timer);
        controller.abort();
        if (waiting?.controller === controller) waiting = undefined;
      }
    },
    runRequest: async ({ request, timeoutMs }) => ({ response: await network().run({ request, timeoutMs }) }),
    deliverNotice: async ({ notice, timeoutMs }) => ({ response: await network().deliver({ notice, timeoutMs }) }),
    networkAgents: async ({ timeoutMs }) => ({ agents: await network().agents({ timeoutMs }) }),
  };
}
