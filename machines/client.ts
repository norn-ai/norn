import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { link, protocol, closeCodes } from './link.ts';
import { CommandWatch } from './command-watch.ts';
import { agentKinds } from './contracts.ts';
import type { Kind } from './contracts.ts';
import { methods, loginEnvironment, stripped } from './machine.ts';
import type { ClientApi, ControlApi, Identity, Methods, Peer } from './link.ts';
import type { OwnerChannel } from './owner-channel.ts';
import type { Runtime } from './runtime.ts';
import { parseOwnerChannel, loadOwnerChannel } from './owner-channel-client.ts';
import type { OwnerChannelConfig } from './owner-channel-client.ts';
import type { Locator } from './command-agent.ts';
import type { LocalRuntime } from './agent-runtime.ts';
import { checked, parseRuntime, loadRuntime, runtimeMethods } from './runtime-client.ts';
import type { RuntimeConfig } from './runtime-client.ts';
import { parseServices } from './services.ts';
import type { Service } from './services.ts';
import { ClientRelease, releaseUrl } from '../releases/follow.ts';
import { installation, releaseOf, saveBody } from '../releases/release.ts';
import { keepNornWrapper } from '../releases/norn-wrapper.ts';
// The Bridge client of a machine (bin/bridge-client.ts runs it, one per machine, as a user service). It dials the control plane at
// the url of its config with the machine's token and stays connected over one WebSocket (see link.ts and clients.ts), does on this
// machine what the control plane asks of it with a fixed set of methods (see machine.ts), and passes the requests of norn schedule,
// norn skill and norn message on this machine on to the control plane (see serve). It uses only Node's built-in modules, Node's own
// WebSocket among them, so a copy of the Bridge directory without node_modules runs it. It logs to stderr.

// The config file: BRIDGE_CLIENT_CONFIG, else herdr-bridge/client.json in the user's config directory.
export const configPath = (env = process.env) =>
  env.BRIDGE_CLIENT_CONFIG ||
  path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'herdr-bridge', 'client.json');
// BRIDGE_URL: the console's public origin, http(s) without path, query or fragment; a trailing / is dropped. Unset means none. It is the
// origin that configText gives a client when the browser reached the console by another address.
export function consoleUrl(value: string | undefined) {
  if (!value) return '';
  let u;
  try {
    u = new URL(value);
  } catch {}
  if (
    !u ||
    !['http:', 'https:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.pathname !== '/' ||
    u.search ||
    u.hash
  )
    throw Error('BRIDGE_URL 应为 http(s) 地址，不带路径、查询参数和 #，例如 http://host:8080');
  return u.origin;
}
// The config file for a token, which the console shows once: the client endpoint of the control plane at origin, http(s)://host[:port].
export const configText = (origin: string, token: string) =>
  JSON.stringify({ url: origin.replace(/^http/, 'ws') + '/api/client', token }, null, 2) + '\n';
// The url, the token and the runtime of the config file: runtime is the module that runs the agents of this machine and the settings that
// the module takes (see runtime-client.ts); without it the runtime is the herdr module, with its default settings. On the machine that has
// the owner channel, ownerChannel is the module that implements it and the settings that the module takes (see owner-channel-client.ts). services are the local HTTP services that the client offers
// agents by name (see services.ts), each with its token. It holds tokens, so no one else may read it.
export type Config = {
  url: string;
  token: string;
  runtime?: RuntimeConfig;
  ownerChannel?: OwnerChannelConfig;
  services?: Record<string, Service>;
};
export function readConfig(file: string): Config {
  let mode: number;
  try {
    mode = fs.statSync(file).mode;
  } catch (e) {
    throw Error(`读不到配置文件 ${file}：${e.code || e.message}`);
  }
  if (mode & 0o077)
    throw Error(
      `配置文件 ${file} 的权限是 ${(mode & 0o777).toString(8)}，其他用户也能读到 token，改成 600：chmod 600 ${file}`,
    );
  let c;
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw Error(`配置文件 ${file} 不是有效的 JSON：${e.message}`);
  }
  const url = URL.parse(c?.url);
  if (!url || !['ws:', 'wss:'].includes(url.protocol) || url.hash)
    throw Error(
      `配置文件 ${file} 的 url 必须是 ws:// 或 wss:// 开头的控制面地址，例如 ws://<控制面地址>:8080/api/client`,
    );
  if (typeof c.token !== 'string' || !c.token) throw Error(`配置文件 ${file} 缺少 token`);
  if (c.herdr !== undefined)
    throw Error(
      `配置文件 ${file} 的 herdr 已经不用了：把它移到 runtime.settings.bin，写成 "runtime": {"settings": {"bin": ${JSON.stringify(c.herdr)}}}`,
    );
  return {
    url: url.href,
    token: c.token,
    ...(c.runtime !== undefined && { runtime: parseRuntime(file, c.runtime) }),
    ...(c.ownerChannel !== undefined && { ownerChannel: parseOwnerChannel(file, c.ownerChannel) }),
    ...(c.services !== undefined && { services: parseServices(file, c.services) }),
  };
}
// The Unix socket on which the client takes the requests of norn schedule, norn skill, norn message, norn task, norn call and
// norn knowledge: BRIDGE_CLIENT_SOCKET, else herdr-bridge/client.sock in ~/.local/state. They all find it from the home directory alone,
// not from XDG_RUNTIME_DIR or XDG_STATE_HOME:
// the user service of the client and the panes of Herdr where agents run the commands may have different values of them, or only one of
// them may have one.
export const clientSocket = (env = process.env) =>
  env.BRIDGE_CLIENT_SOCKET || path.join(os.homedir(), '.local', 'state', 'herdr-bridge', 'client.sock');
// How long the client waits for the control plane to answer a request of a command; the command waits a little longer for the client.
export const forwardMs = 60000;
const notConnected = '本机的 Bridge 客户端没有连上控制面：请稍后重试，一直这样时请所有者查看这台机器上客户端的日志';
// The most that a request of a command may carry, in characters: one of norn message carries the images and files of a draft as base64,
// up to 50 MiB of them (see draftLimits in outbound-cards.ts), which stays under the 100 MiB that the control plane takes in one frame; the
// others carry short text only.
const requestLimit = (kind: string) =>
  kind === 'messages' ? 72 * 1024 * 1024 : kind === 'knowledge' ? 256 * 1024 : 100000;
// The kinds of command that the client takes on its socket and passes on to the control plane (see serve).
const commandKinds = [
  'schedules',
  'skills',
  'messages',
  'tasks',
  'goals',
  'plugins',
  'settings',
  'services',
  'knowledge',
] as const;
export type CommandKind = (typeof commandKinds)[number];
const commandPath = new RegExp(`^/(${commandKinds.join('|')})/([a-z]+)$`);
// The path of a hook of an agent, by the kind of the agent, and the most characters of its event, whose command can carry a whole file.
const hookPath = new RegExp(`^/hooks/(${agentKinds.join('|')})$`);
const hookLimit = 8 * 1024 * 1024;
// The text of req, or null once it is longer than limit.
async function textOf(req: http.IncomingMessage, limit: number) {
  let s = '';
  req.setEncoding('utf8');
  for await (const b of req) if (s.length <= limit) s += b;
  return s.length > limit ? null : s;
}
// The fields of the environment of an agent by which the runtime finds it (see Runtime.fields), as its hook sends them: a header
// x-norn-field of the form NAME=value for each. A shell script writes these more easily than the locator of the commands.
const hookFields = (req: http.IncomingMessage): NodeJS.ProcessEnv =>
  Object.fromEntries(
    (req.headersDistinct['x-norn-field'] ?? []).map((field) => {
      const at = field.indexOf('=');
      return [field.slice(0, at), field.slice(at + 1)];
    }),
  );
// Takes the requests of the norn commands on socket, which only this user may open, in a directory that it creates 0700: POST /<kind>/<op>
// with a JSON body, for each kind of command (see commandKinds). While the client is connected (peer() returns the link of its connection,
// else null), each goes to the control plane as the request <kind> {op, body}, which the control plane answers for the machine of that
// connection (see Clients); the client does not look into it, so what it may ask is up to the control plane, which answers only reads of
// skills that come this way. Answers 200 with the result, 400 with what the control plane
// refused or when it did not answer within forwardMs, 503 while the client is not connected. A socket already at that path is one that an
// earlier client left (see run). Resolves to the server once it listens.
// POST /hooks/<kind> is no request of a command: the hook of an agent of that kind sends its event here (see before-command.sh) and gives
// the agent what it gets back, as it is. answerHook says what that is (see CommandWatch.answer); with nothing to say, and when anything goes
// wrong, the answer is 204 without a body, so that the agent goes on.
export async function serve(
  socket: string,
  peer: () => Peer<ControlApi> | null,
  resolve?: (locator: Locator) => Promise<Identity>,
  { resolveMs = 5000, answerHook }: { resolveMs?: number; answerHook?: CommandWatch['answer'] } = {},
) {
  const answer = (res: http.ServerResponse, code: number, data: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };
  const hook = async (req: http.IncomingMessage, kind: Kind) => {
    const input = await textOf(req, hookLimit);
    if (input === null || !answerHook || !resolve) return null;
    return answerHook(kind, input, () => resolve({ env: hookFields(req), optional: false }));
  };
  const server = http.createServer(async (req, res) => {
    // A request that a server received has its url.
    const pathname = req.method === 'POST' ? new URL(req.url!, 'http://localhost').pathname : '';
    const [, kind] = hookPath.exec(pathname) ?? [];
    if (kind) {
      const said = await hook(req, kind as Kind).catch(() => null);
      return said === null ? res.writeHead(204).end() : res.end(said);
    }
    const [, method, op] = commandPath.exec(pathname) ?? [];
    if (!op) return answer(res, 404, { error: '接口不存在' });
    const s = await textOf(req, requestLimit(method));
    let body;
    if (s === null) return answer(res, 400, { error: '请求内容过大' });
    try {
      body = JSON.parse(s || '{}');
    } catch {
      return answer(res, 400, { error: '请求内容不是 JSON' });
    }
    const p = peer();
    if (!p) return answer(res, 503, { error: notConnected });
    // The pattern of the path lets only the kinds of command through.
    try {
      let caller;
      if (method !== 'skills' && method !== 'services' && !(method === 'plugins' && (op === 'list' || op === 'help'))) {
        if (!resolve) throw Error('本机运行时尚未就绪');
        const header = req.headers['x-norn-locator'];
        if (typeof header !== 'string') throw Error('缺少调用方定位信息');
        let locator: Locator;
        try {
          locator = JSON.parse(Buffer.from(header, 'base64').toString());
        } catch {
          throw Error('调用方定位信息无效');
        }
        if (
          !locator?.env ||
          typeof locator.env !== 'object' ||
          Array.isArray(locator.env) ||
          (locator.ref !== undefined && (typeof locator.ref !== 'string' || !locator.ref))
        )
          throw Error('调用方定位信息无效');
        const optional =
          method === 'tasks' && (op === 'agents' || op === 'history') && !locator.ref && locator.optional === true;
        let timer: NodeJS.Timeout | undefined;
        try {
          caller = await Promise.race([
            resolve({ env: locator.env, ref: locator.ref, optional }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error('识别调用方超时')), resolveMs);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if ('reason' in caller && !optional) throw Error(caller.reason);
      }
      answer(
        res,
        200,
        await p.call(method as CommandKind, { op, body, ...(caller && { caller }) }, { timeoutMs: forwardMs }),
      );
    } catch (e) {
      answer(res, 400, { error: e.timedOut ? `控制面 ${forwardMs / 1000} 秒内没有回答` : String(e.message) });
    }
  });
  await fs.promises.mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  await fs.promises.rm(socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  fs.chmodSync(socket, 0o600);
  return server;
}
// The operations of a command, such as norn task, as the module that answers it defines them: the request and the answer of each, by the
// name of the operation. The client passes them on without looking into them (see serve).
export type CommandOps = Record<string, { request: object; answer: unknown }>;
// Where a command writes: process.stdout and process.stderr, or what a test puts in their place.
export type Output = { write(text: string): unknown };
// What a command of kind, such as tasks, sends to the client on socket: operation op with body, typed by the operations O of the command
// (see send).
export function sender<O extends CommandOps>(kind: CommandKind) {
  return <K extends keyof O & string>(socket: string, op: K, body: O[K]['request'], locator?: Locator) =>
    send(socket, `/${kind}/${op}`, body, locator) as Promise<O[K]['answer']>;
}
// Sends the request of a command, path with body, to the client on socket (see serve), on a connection of its own, and resolves to Bridge's
// answer; rejects with what Bridge or the client refused, when no client listens there, or when the agent's sandbox forbids the connection
// (that of a Codex started without its network, see Topics). The client answers within forwardMs; this waits 5 seconds longer, for a client
// that does not answer at all.
function send(socket: string, path: string, body: object, locator?: Locator) {
  return new Promise<unknown>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        socketPath: socket,
        agent: false,
        path,
        method: 'POST',
        headers: {
          ...(locator && { 'x-norn-locator': Buffer.from(JSON.stringify(locator)).toString('base64') }),
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
        },
        timeout: path === '/plugins/list' ? 1000 : forwardMs + 5000,
      },
      (res) => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          s += d;
        });
        res.on('end', () => {
          let r;
          try {
            r = JSON.parse(s);
          } catch {
            return reject(Error('本机的 Bridge 客户端的回答不是 JSON'));
          }
          if (res.statusCode !== 200) return reject(Error(r.error || '本机的 Bridge 客户端回答 ' + res.statusCode));
          if (typeof r?.nornCommandNote === 'string' && 'value' in r) {
            process.stderr.write(r.nornCommandNote + '\n');
            return resolve(r.value);
          }
          resolve(r);
        });
      },
    );
    req.on('timeout', () => req.destroy(Error('本机的 Bridge 客户端没有回答')));
    req.on('error', (e: NodeJS.ErrnoException) =>
      reject(
        ['ENOENT', 'ECONNREFUSED'].includes(e.code)
          ? Error(`连不上本机的 Bridge 客户端（${socket}）：客户端没有运行，或者没有打开这个 socket`)
          : ['EACCES', 'EPERM'].includes(e.code)
            ? Error(
                `没有权限连接本机的 Bridge 客户端（${socket}）：如果命令运行在 Agent 的沙箱里，需要在沙箱外运行这条命令`,
              )
            : e,
      ),
    );
    req.end(data);
  });
}
// The console's API at BRIDGE_URL with the access key BRIDGE_ACCESS_KEY, which the management operations of a command use from wherever
// the owner runs them, as the console's own requests do: api(p, body) sends body to /api/<p>, or reads it without one, and resolves to the
// answer; it rejects with what the control plane refused or when it cannot be reached. what names the management that needs the two
// variables, as in 管理 skill or norn knowledge preload, for the refusal when one is not set.
export function consoleApi(env: NodeJS.ProcessEnv, what: string) {
  const url = env.BRIDGE_URL?.replace(/\/+$/, ''),
    key = env.BRIDGE_ACCESS_KEY;
  if (!url || !key)
    throw Error(
      `${what} 要设置 BRIDGE_URL（管理台的地址，例如 http://<控制面>:8080）和 BRIDGE_ACCESS_KEY（管理台的访问密钥）`,
    );
  return async (p: string, body?: object) => {
    let res: Response;
    try {
      res = await fetch(`${url}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(body),
      });
    } catch (e) {
      throw Error(`连不上控制面 ${url}：${e.cause?.code || e.cause?.message || e.message}`);
    }
    // The console's answer, as it arrives.
    let r: any;
    try {
      r = await res.json();
    } catch {
      throw Error(`控制面的回答不是 JSON（HTTP ${res.status}）`);
    }
    if (!res.ok) throw Error(r.error || '控制面回答 ' + res.status);
    return r;
  };
}
// Connects and stays connected until the process ends. After a connection ends or fails it dials again 1 s later, doubling the wait up
// to 30 s, and from 1 s again once a hello succeeds. It dials again after a refusal too (a wrong token or another protocol version), so
// it gets in by itself once the other side is fixed. A connection on which nothing arrives for three heartbeats, which the control plane
// names in its answer to the hello, is given up as dead. A client that another client of its machine replaced stops instead of dialing
// again at once, so that two clients with one token do not take the machine from each other in a tight loop; its service starts it again
// a few seconds later (see the units in docs/setup.md). It ends the process then with process.exit, which unlike closing
// the server of serve leaves its socket where it is: the client that replaced it may run on this machine and have put its own socket at
// that path already. methods are what the control plane may ask of the client (see link.ts), and joined is called with the machine that
// each successful hello names. release keeps the client to the release that the control plane runs (see ClientRelease): the hello says
// what it runs, each successful hello tells it the release of the control plane, and each refusal for another protocol has it ask for
// that release outside the protocol. Returns a function that returns the link of the connection while one is in, else null (see serve).
export function run(
  {
    url,
    token,
    services = {},
    ownerChannel,
    docAccessAt,
    runtime,
    runtimeUpdate,
    runtimeUpdateEnabled,
  }: Pick<Config, 'url' | 'token' | 'services'> & {
    ownerChannel?: string;
    docAccessAt?: boolean;
    runtime: string;
    runtimeUpdate?: boolean;
    runtimeUpdateEnabled?: boolean;
  },
  log: (s: string) => void,
  methods: (signal: AbortSignal) => Methods<ClientApi>,
  release: Pick<ClientRelease, 'hello' | 'connected' | 'refused'>,
  joined: (hello: ControlApi['hello']['result'], peer: Peer<ControlApi>, signal: AbortSignal) => void = () => {},
) {
  let wait = 1000,
    current: { ws: WebSocket; peer: Peer<ControlApi> } | null = null;
  const connect = () => {
    const connection = new AbortController();
    const ws = new WebSocket(url, { headers: { authorization: 'Bearer ' + token } }),
      peer = link<ClientApi, ControlApi>(ws, methods(connection.signal));
    let opened = false,
      done = false,
      silence = 0,
      timer: NodeJS.Timeout | undefined;
    const again = (what: string) => {
      connection.abort();
      done = true;
      clearTimeout(timer);
      const s = wait;
      wait = Math.min(wait * 2, 30000);
      log(`${what}，${s / 1000} 秒后重连`);
      setTimeout(connect, s);
    };
    const watch = () => {
      if (!silence) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (done) return;
        again(`控制面 ${silence / 1000} 秒没有消息`);
        ws.close();
      }, silence);
    };
    ws.addEventListener('message', watch);
    ws.addEventListener('open', async () => {
      opened = true;
      try {
        const r = await peer.call(
          'hello',
          {
            protocol,
            host: os.hostname(),
            services: Object.keys(services),
            ...(ownerChannel && { ownerChannel }),
            ...(docAccessAt && { docAccessAt }),
            runtime,
            ...(runtimeUpdate && { runtimeUpdate: true, runtimeUpdateEnabled: runtimeUpdateEnabled === true }),
            ...release.hello(),
          },
          { timeoutMs: 10000 },
        );
        wait = 1000;
        silence = 3 * r.heartbeatMs;
        watch();
        current = { ws, peer };
        log(`已连接控制面，机器「${r.machine.name}」`);
        joined(r, peer, connection.signal);
        release.connected(r.release);
      } catch {
        ws.close();
      }
    });
    ws.addEventListener('close', (e) => {
      if (done) return;
      const what = opened
        ? `与控制面的连接断开（${e.code}${e.reason ? '：' + e.reason : ''}）`
        : `没有连上控制面 ${url}`;
      if (e.code === closeCodes.replaced) {
        done = true;
        clearTimeout(timer);
        log(what + '，不再重连');
        process.exit(0);
      }
      if (e.code === closeCodes.version) void release.refused();
      again(what);
    });
  };
  connect();
  return () => (current?.ws.readyState === WebSocket.OPEN ? current.peer : null);
}
// Node 24 sends fetch and WebSocket through http_proxy and the like only when NODE_USE_ENV_PROXY=1 or --use-env-proxy turns that on.
// The client connects to the control plane directly (a machine's proxy is for the outside, and may not reach it), so it does not run
// with either.
function envProxy(env: NodeJS.ProcessEnv) {
  return env.NODE_USE_ENV_PROXY === '1'
    ? 'NODE_USE_ENV_PROXY=1'
    : [...process.execArgv, ...(env.NODE_OPTIONS || '').split(/\s+/)].includes('--use-env-proxy')
      ? '--use-env-proxy'
      : '';
}
// The usage of bridge-client (see main): what it is, where its config and socket come from, and the rule that a second client on the
// same machine replaces the one already running, which is why it must never dial the control plane just to show this text.
const usage = `用法：
  bridge-client
  bridge-client -h | --help
  bridge-client --check

每台运行 Agent 的机器上的 Bridge 客户端，一台机器一份，通常由该机器上的 systemd 用户服务启动。不带参数时，它读配置文件，
连上控制面，并把自己登记为这台机器现在的客户端；运行期间按控制面的要求在这台机器上做事，并把 norn schedule、
norn skill、norn message、norn task、norn goal、norn setting、norn call 和 norn knowledge 的请求转给控制面。

同一台机器上，用同一份配置再启动一份客户端，会替换掉正在运行的那一份：被替换的那一份收到控制面的断开，退出且不再重连，
这台机器会离线到替换它的那一份连上为止。在确认没有正在运行的客户端需要保留之前，不要在这台机器上再启动一份。

配置文件：BRIDGE_CLIENT_CONFIG 指定的路径；不设时为 \${XDG_CONFIG_HOME:-~/.config}/herdr-bridge/client.json。

其他环境变量：
  BRIDGE_CLIENT_SOCKET  本机 socket 的路径，norn schedule 等命令连它来找这台机器的客户端；不设时为 ~/.local/state/herdr-bridge/client.sock。
  NODE_USE_ENV_PROXY=1，或者 NODE_OPTIONS 里带 --use-env-proxy  客户端必须直接连接控制面，不能经过代理；设了会拒绝启动，提示去掉它。

-h, --help  只打印这段说明，退出码 0，不读配置文件，不连接控制面。
--check     只加载客户端的代码，加载成功时退出码 0，不读配置文件，不连接控制面；机器准备一个发布版时用它检查发布版能不能在这台机器上运行。

带其他任何参数都是用法错误：这段说明打印到标准错误，退出码 2，同样不读配置文件，不连接控制面。
`;
// The commands of the methods run with the environment of the user's shell, which the client takes once, at its start (see
// loginEnvironment): a change of the shell's startup files reaches them once the client restarts. When the shell fails, they run with the
// client's own environment, where Herdr is still found at its path, but programs that only the shell's PATH has, such as git, may not be.
export async function main(argv: string[], env = process.env) {
  // --help and -h must win before anything else touches the config or the network: this command is often run only to see its usage, and
  // running it with the real config would otherwise replace the real client of this machine (see usage above).
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) {
    process.stdout.write(usage);
    return;
  }
  // A staged release also verifies the dynamically loaded runtime and SQLite without opening the client configuration.
  if (argv.length === 1 && argv[0] === '--check') {
    await import('../runtimes/herdr/durable-runtime.ts');
    const { DatabaseSync } = await import('node:sqlite');
    if (typeof DatabaseSync !== 'function') throw Error('node:sqlite unavailable');
    return;
  }
  if (argv.length) {
    process.stderr.write(`bridge-client: 未知的参数：${argv.join(' ')}\n${usage}`);
    process.exitCode = 2;
    return;
  }
  const log = (s: string) => console.error('bridge-client: ' + s),
    proxy = envProxy(env),
    installed = installation();
  // The norn command on the PATH of this machine runs the installed release with this client's Node.js (see norn-wrapper.ts). It is kept
  // before anything that may stop the client, since norn update and norn client update work without a running client.
  keepNornWrapper(installed, { home: os.homedir(), node: process.execPath, log });
  if (proxy) {
    log(`客户端要直接连接控制面，不能经过代理：去掉 ${proxy} 再启动`);
    process.exitCode = 1;
    return;
  }
  let config: Config;
  try {
    config = readConfig(configPath(env));
  } catch (e) {
    log(e.message);
    process.exitCode = 1;
    return;
  }
  let ownerChannel: OwnerChannel | undefined;
  try {
    ownerChannel = config.ownerChannel && (await loadOwnerChannel(config.ownerChannel));
  } catch (e) {
    log(e.message);
    process.exitCode = 1;
    return;
  }
  let shellEnv: NodeJS.ProcessEnv;
  try {
    shellEnv = await loginEnvironment(env);
  } catch (e) {
    log(`没能取得登录 shell 的环境，命令按客户端自己的环境运行：${e.message}`);
    shellEnv = stripped(env);
  }
  // The connection to the control plane, once run dials it.
  let peer: ReturnType<typeof run> = () => null;
  const commandWatch = new CommandWatch({ peer: () => peer() });
  let runtime: Runtime;
  try {
    runtime = await loadRuntime(config.runtime, {
      env: shellEnv,
      log,
      watchesCommands: () => commandWatch.refresh(),
    });
  } catch (e) {
    log(e.message);
    process.exitCode = 1;
    return;
  }
  // Without its socket the client runs on, and only norn schedule, norn skill, norn message, norn task, norn call and
  // norn knowledge fail on this machine. The runtime joins the agent network under the name of the machine that each hello gives.
  const socket = clientSocket(env);
  // The client of an installed release follows the release of the control plane and exits to switch to it, for its service to start it
  // again (see follow.ts); one that runs from a checkout never updates itself.
  const release = new ClientRelease({
    installed,
    base: releaseUrl(config.url),
    token: config.token,
    log,
    exit: () => process.exit(0),
  });
  let active: LocalRuntime | undefined;
  let opening: Promise<LocalRuntime> | undefined;
  let bound: string | undefined;
  let publish: () => void = () => {};
  // What the runtime said last of its agents being out of reach (see Runtime.open): what the control plane shows and since when; nothing
  // once it said that they are back. Every connection to the control plane says it first, as the control plane counts a machine offline
  // until its client tells it more.
  let fault: { error: string; since: number } | undefined;
  const local = () => {
    if (!active) throw Object.assign(Error('本机运行时尚未就绪'), { code: 'runtime_unreachable' });
    return active;
  };
  // Bind before hello so that a replacement can take commands as soon as it announces the connection.
  await serve(
    socket,
    () => peer(),
    ({ env, ref, optional }) => {
      const fields = Object.fromEntries(
        runtime.fields.filter((k) => typeof env[k] === 'string').map((k) => [k, env[k]]),
      );
      return local().caller(fields, ref, optional);
    },
    { answerHook: (...event) => commandWatch.answer(...event) },
  ).catch((e) =>
    log(
      `没能打开 norn schedule、norn skill、norn message、norn task、norn goal、norn setting、norn call 和 norn knowledge 用的 socket ${socket}：${e.message}`,
    ),
  );
  peer = run(
    {
      ...config,
      ownerChannel: ownerChannel?.name,
      docAccessAt: typeof ownerChannel?.docAccessAt === 'function',
      runtime: runtime.name,
      runtimeUpdate: !!runtime.updater,
      runtimeUpdateEnabled: runtime.updateEnabled,
    },
    log,
    (signal) => ({
      ping: () => ({}),
      ...methods({ env: shellEnv, ownerChannel, services: config.services }),
      ...runtimeMethods(runtime, local, signal),
      runtimeUpdate: ({ runtime: name, request }) => {
        if (name !== runtime.name || !runtime.updater) throw Error('运行时不支持更新');
        return runtime.updater(request, async (sha256, file) => {
          if (!/^[0-9a-f]{64}$/.test(sha256)) throw Error('无效的 SHA-256');
          const url = new URL('runtime-assets/' + sha256, releaseUrl(config.url));
          const response = await fetch(url, {
            headers: { authorization: 'Bearer ' + config.token },
            redirect: 'error',
            signal: AbortSignal.timeout(600000),
          });
          if (!response.ok) throw Error('下载运行时失败，控制面回答 ' + response.status);
          await saveBody(response, file);
        });
      },
      prepareRelease: ({ release: named }) => {
        const valid = releaseOf(named);
        if (!valid) throw Object.assign(Error('发布版无效'), { code: 'invalid_params' });
        return release.prepare(valid);
      },
    }),
    release,
    ({ machine, generation, create }, center, signal) => {
      runtime.network?.join(machine.name, () => peer());
      commandWatch.follow(signal);
      let revision = 0;
      let retry: NodeJS.Timeout | undefined;
      let last = '';
      // When this connection last told the control plane of a fault: a fault whose words change is told again no sooner than 5 seconds
      // after, so that a runtime whose state flaps cannot flood the control plane, which writes every open session of the machine for each.
      let faultSentAt = -Infinity;
      const again = (id: number) => {
        if (!signal.aborted && id === revision) retry = setTimeout(() => void report(), 5000);
      };
      // Tells the control plane how the runtime is: unavailable, when the runtime says so (see fault) or cannot be opened; else a snapshot
      // of its agents and the head of its events. Each is sent once to a connection, and again only when it changed. A snapshot that cannot
      // be taken or sent now waits and is tried again: the runtime alone decides whether its agents are out of reach, and a listing fails
      // while herdr only answers slowly, as on 2026-12-23, when every such failure told the control plane that the runtime was unavailable.
      const report = async () => {
        const id = ++revision;
        clearTimeout(retry);
        if (signal.aborted) return;
        try {
          if (bound && bound !== machine.id) throw Error('运行时已绑定其他机器');
          if (!active) {
            bound = machine.id;
            opening ??= runtime
              .open({
                machine: machine.id,
                address: config.url,
                create,
                changed: (error, unavailableMs) => {
                  // A fault that the runtime says again, as a broken database does at the end of every operation, is the same fault: it
                  // keeps its start, and the control plane has heard of it.
                  if (error && fault?.error === error) return;
                  fault = error ? { error, since: Date.now() - (unavailableMs ?? 0) } : undefined;
                  publish();
                },
              })
              .then(checked)
              .finally(() => {
                opening = undefined;
              });
            active = await opening;
          }
        } catch (e) {
          if (signal.aborted || id !== revision) return;
          last = '';
          await center.call('runtimeStatus', { generation, error: e.message }).catch(() => {});
          return again(id);
        }
        if (fault) {
          const told = fault;
          const key = JSON.stringify(told);
          if (key !== last && Date.now() - faultSentAt >= 5000) {
            faultSentAt = Date.now();
            try {
              await center.call('runtimeStatus', {
                generation,
                error: told.error,
                unavailableMs: Date.now() - told.since,
              });
              if (fault === told) last = key;
            } catch {
              // Sent again with the next try.
            }
          }
          // The runtime finds its agents back only when something asks it: a listing every 5 seconds does, and one that works makes it say
          // that they are back (see Runtime.open), which reports again at once.
          await active.processes().catch(() => {});
          if (!signal.aborted && id === revision) again(id);
          return;
        }
        try {
          const snapshot = {
            agents: await active.processes(),
            head: active.head(),
            unavailable: active.unavailable,
          };
          if (signal.aborted || id !== revision) return;
          const key = JSON.stringify(snapshot);
          if (key === last) return;
          await center.call('runtimeStatus', { generation, ...snapshot });
          last = key;
        } catch (e) {
          if (signal.aborted || id !== revision) return;
          log(`本机运行时的快照没能交给控制面，5 秒后再试：${e.message}`);
          again(id);
        }
      };
      publish = () => void report();
      signal.addEventListener('abort', () => clearTimeout(retry));
      publish();
    },
  );
}
