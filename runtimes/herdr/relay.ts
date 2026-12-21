import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { forwardLimitMs, callNoticeOf } from '../../machines/link.ts';
import { invalid, name } from '../../machines/machine-tools.ts';
import type { ClientApi, Methods, CallNotice } from '../../machines/link.ts';
import type { NetworkCenter } from '../../machines/runtime.ts';
// The client's side of the agent network. A Herdr server reaches the agents of other machines through a relay that registers with it over
// its JSON API (server.relay.register, see "Agents on other machines" in Herdr's socket API docs); the Bridge client of each machine is
// that relay for its machine's Herdr. Relay keeps the registration and carries what Herdr hands it to the control plane (see network.ts),
// which routes it by machine name; relayMethods are what the control plane asks of the client in turn, each on a connection of its own to
// this machine's Herdr. Only Node's built-in modules, like the rest of the client.

// The socket of the JSON API of Herdr session session, where `herdr --session <session>` finds it: in the herdr directory of
// $XDG_CONFIG_HOME, else of ~/.config, at its top for the session default and in sessions/<session> for any other. env is the environment
// of the user's login shell (see loginEnvironment in machine.ts), which the Herdr server of this machine shares.
export function herdrSocket(session: string, env: NodeJS.ProcessEnv) {
  const configDir = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  const herdrDir = path.join(configDir, 'herdr');
  if (session === 'default') return path.join(herdrDir, 'herdr.sock');
  return path.join(herdrDir, 'sessions', session, 'herdr.sock');
}

const coded = (code: string, message: string) => Object.assign(Error(message), { code });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}
// Calls onLine with each line that arrives on connection.
function readLines(connection: net.Socket, onLine: (line: string) => void) {
  let received = '';
  connection.setEncoding('utf8');
  connection.on('data', (chunk: string) => {
    received += chunk;
    let end = received.indexOf('\n');
    while (end >= 0) {
      const line = received.slice(0, end);
      received = received.slice(end + 1);
      onLine(line);
      end = received.indexOf('\n');
    }
  });
}

// Sends request as one line on a new connection to the Herdr API at socket and resolves to the first line it answers, a JSON object.
// Rejects with code herdr_unreachable when nothing listens there or Herdr closes the connection without an answer, as a live handoff
// does with the requests it has not answered; herdr_invalid_response for an answer that is not a JSON object; and timed_out after timeoutMs.
// The connection closes in every case.
export function askHerdr(socket: string, request: object, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<object>((resolve, reject) => {
    const connection = net.createConnection({ path: socket, signal });
    let settled = false;
    let writeStarted = false;
    const settle = (error: Error | null, response?: object) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(Object.assign(error, { notSent: !writeStarted }));
      else resolve(response!);
    };
    const timer = setTimeout(() => settle(coded('timed_out', `Herdr ${timeoutMs / 1000} 秒内没有回答`)), timeoutMs);
    connection.on('connect', () => {
      if (settled) return;
      // Once write starts, even a socket error cannot rule out delivery.
      writeStarted = true;
      connection.write(JSON.stringify(request) + '\n');
    });
    readLines(connection, (line) => {
      const response = parsed(line);
      if (isObject(response)) settle(null, response);
      else settle(coded('herdr_invalid_response', 'Herdr 的回答不是 JSON 对象'));
    });
    connection.on('error', (e: NodeJS.ErrnoException) =>
      settle(coded('herdr_unreachable', `连不上 Herdr（${socket}：${e.code ?? e.message}）`)),
    );
    connection.on('close', () => settle(coded('herdr_unreachable', 'Herdr 没有回答就关闭了连接')));
  });
}

// What the control plane asks of the client for the agent network (see ClientApi in link.ts): runRequest runs a request that the Herdr of
// another machine handed its relay, and deliverNotice hands a notice of a call to the calling agent here. Both go to the Herdr of session
// session, the one of the runtime that serves them; env is as for herdrSocket.
export function relayMethods(
  session: string,
  env: NodeJS.ProcessEnv,
): Pick<Methods<ClientApi>, 'runRequest' | 'deliverNotice'> {
  const socket = () => herdrSocket(name(session, 'session'), env);
  return {
    async runRequest({ request, timeoutMs = 12000 }) {
      if (!isObject(request)) throw invalid('request');
      return { response: await askHerdr(socket(), request, timeoutMs) };
    },
    async deliverNotice({ notice, timeoutMs = 12000 }) {
      const params = callNoticeOf(notice);
      if (!params) throw invalid('notice');
      const request = { id: 'relay:notice', method: 'agent.deliver_call_notice', params };
      return { response: await askHerdr(socket(), request, timeoutMs) };
    },
  };
}

// How long the relay waits for the control plane: for a forward, as long as the forward may take on the other machine (see forwardLimitMs)
// and carryMs more, above the 5 s that the control plane itself adds for the client of that machine (see Clients.call); for the listing,
// which the control plane gathers from the clients of the machines, listMs; and for a notice, which the control plane delivers or keeps, noticeMs.
const carryMs = 30000;
const listMs = 15000;
const noticeMs = 60000;
const maxRetryMs = 30000;
// How long a message waits for the client to be connected to the control plane before it is refused as offline. A deploy restarts the
// client and then the control plane, which leaves the client without a control plane for some seconds; an agent whose call to another
// machine came then read it as that machine being offline (2026-12-08). Herdr waits for the relay's reply as long as the relay stays
// registered, so the wait costs the caller only time.
const reconnectWaitMs = 30000;
// How often a waiting message looks whether the client is connected again.
const reconnectPollMs = 200;
// The machine as the hello names it: its name in Bridge, under which the relay registers, and its Herdr session.
type Machine = { name: string; session: string };
type Options = {
  env: NodeJS.ProcessEnv;
  center: () => NetworkCenter | null;
  log: (line: string) => void;
  retryMs?: number;
  reconnectWaitMs?: number;
};
// A message of Herdr's relay protocol, as the relay reads it.
type Message = Record<string, unknown> & { id: number };

// The registration of this client as the relay of its machine's Herdr, which lasts as long as its connection: Herdr's live handoff replaces
// the server process and ends it, so the relay registers again whenever it ends, after retryMs at first, doubling up to 30 s while Herdr
// cannot be reached or refuses. A name that Herdr does not take as a machine name (invalid_machine_name) is logged and not tried again: the
// machine takes no part in the network until it is renamed. It needs the machine's name and session from the hello (see follow), and
// registers whether or not the client is connected to the control plane: what Herdr hands it meanwhile is refused as offline. env is as for
// herdrSocket; center is the link to the control plane while the client is connected, else null.
export class Relay {
  declare env: NodeJS.ProcessEnv;
  declare center: () => NetworkCenter | null;
  declare log: (line: string) => void;
  declare retryMs: number;
  declare waitMs: number;
  declare reconnectWaitMs: number;
  declare machine: Machine | null;
  declare connection: net.Socket | null;
  declare timer: NodeJS.Timeout | undefined;
  constructor({ env, center, log, retryMs = 1000, reconnectWaitMs: reconnectWait = reconnectWaitMs }: Options) {
    this.env = env;
    this.center = center;
    this.log = log;
    this.retryMs = retryMs;
    this.waitMs = retryMs;
    this.reconnectWaitMs = reconnectWait;
    this.machine = null;
    this.connection = null;
    this.timer = undefined;
  }

  // Registers under machine, which each hello names, unless the relay is registered or trying to register under the same name and session
  // already; a new name or session ends the registration under the old ones.
  follow(machine: Machine) {
    if (typeof machine?.name !== 'string' || typeof machine.session !== 'string') {
      this.log('控制面没有告诉客户端机器名和 Herdr session，不注册 relay');
      return;
    }
    const same = this.machine?.name === machine.name && this.machine.session === machine.session;
    if (same) return;
    this.machine = { name: machine.name, session: machine.session };
    this.disconnect();
    this.waitMs = this.retryMs;
    this.register();
  }

  stop() {
    this.machine = null;
    this.disconnect();
  }

  disconnect() {
    clearTimeout(this.timer);
    const connection = this.connection;
    this.connection = null;
    connection?.destroy();
  }

  register() {
    const machine = this.machine;
    if (!machine) return;
    let socket;
    try {
      socket = herdrSocket(name(machine.session, 'session'), this.env);
    } catch {
      this.log(`Herdr session「${machine.session}」无效，不注册 relay`);
      return;
    }
    const connection = net.createConnection(socket);
    this.connection = connection;
    let registered = false;
    let failure = '本机 Herdr 没有回答 relay 注册就关闭了连接';
    connection.on('connect', () => {
      const request = { id: 'relay', method: 'server.relay.register', params: { machine: machine.name } };
      connection.write(JSON.stringify(request) + '\n');
    });
    readLines(connection, (line) => {
      if (registered) {
        this.receive(connection, line);
        return;
      }
      const response = parsed(line);
      if (isObject(response) && isObject(response.result)) {
        registered = true;
        this.waitMs = this.retryMs;
        this.log(`已注册为本机 Herdr（session ${machine.session}）的 relay，机器名 ${machine.name}`);
        return;
      }
      const error = isObject(response) && isObject(response.error) ? response.error : {};
      const refusal = `${error.code ?? '回答无效'}：${error.message ?? line.slice(0, 200)}`;
      if (error.code === 'invalid_machine_name') {
        this.log(
          `本机 Herdr 不接受机器名「${machine.name}」（${refusal}）：机器名只能由 1 到 64 个英文字母、数字、-、_ 或 . 组成，` +
            '在管理台给这台机器改名之前，它上面的 Agent 不能和其他机器上的 Agent 互相调用',
        );
        this.connection = null;
      } else failure = `本机 Herdr 拒绝了 relay 注册（${refusal}）`;
      connection.destroy();
    });
    connection.on('error', (e: NodeJS.ErrnoException) => {
      failure = `连不上本机的 Herdr（${socket}：${e.code ?? e.message}）`;
    });
    connection.on('close', () => {
      // Ended by follow, stop or a name that Herdr does not take.
      if (this.connection !== connection) return;
      this.connection = null;
      this.retry(registered ? '与本机 Herdr 的 relay 连接断开' : failure);
    });
  }

  retry(reason: string) {
    const waitMs = this.waitMs;
    this.waitMs = Math.min(waitMs * 2, maxRetryMs);
    this.log(`${reason}，${waitMs / 1000} 秒后重新注册 relay`);
    this.timer = setTimeout(() => this.register(), waitMs);
  }

  // Replies on connection to the message of line, once the control plane answered; a line without the id of a message is only logged.
  receive(connection: net.Socket, line: string) {
    const message = parsed(line);
    if (!isObject(message) || typeof message.id !== 'number') {
      this.log(`本机 Herdr 发来的 relay 消息无效：${line.slice(0, 200)}`);
      return;
    }
    void this.reply(message as Message).then((reply) => {
      if (!connection.destroyed) connection.write(JSON.stringify(reply) + '\n');
    });
  }

  // The reply to message, which it never rejects: what the relay cannot carry is refused, as offline unless the control plane named the
  // machine unknown. A message that comes while the client is not connected to the control plane waits up to reconnectWaitMs for it to be
  // connected again. The control plane checks the fields of a forward and a notice (see Network).
  async reply(message: Message): Promise<object> {
    const id = message.id;
    const center = await this.connectedCenter();
    if (!center) return { type: 'refused', id, reason: 'offline', message: '本机的 Bridge 客户端没有连上控制面' };
    try {
      if (message.type === 'forward') {
        const params = { machine: message.machine as string, request: message.request as object };
        const timeoutMs = forwardLimitMs(params.request) + carryMs;
        const { response } = await center.call('forward', params, { timeoutMs });
        return { type: 'answer', id, response };
      }
      if (message.type === 'list_agents') {
        const { agents } = await center.call('listAgents', {}, { timeoutMs: listMs });
        return { type: 'answer', id, response: { result: { type: 'agent_list', agents } } };
      }
      if (message.type === 'notice') {
        const { machine, pane_id, agent, call_id, text } = message;
        const params = { machine: machine as string, notice: { pane_id, agent, call_id, text } as CallNotice };
        await center.call('notice', params, { timeoutMs: noticeMs });
        return { type: 'accepted', id };
      }
      return { type: 'refused', id, reason: 'offline', message: `这个 Bridge 客户端不认识 relay 消息 ${message.type}` };
    } catch (e) {
      return { type: 'refused', id, ...refusal(e) };
    }
  }

  // The link to the control plane, once the client is connected to it, or null when it is still not after reconnectWaitMs.
  async connectedCenter(): Promise<NetworkCenter | null> {
    const deadline = Date.now() + this.reconnectWaitMs;
    let center = this.center();
    while (!center && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, reconnectPollMs));
      center = this.center();
    }
    return center;
  }
}

// The reason and the message of a refusal for what the control plane refused, or for a request to it that failed.
function refusal(e: { code?: string; timedOut?: boolean; message?: string }) {
  if (e.code === 'unknown_machine') return { reason: 'unknown_machine', message: e.message };
  if (e.code === 'disconnected')
    return { reason: 'offline', message: '本机的 Bridge 客户端与控制面的连接在回答之前断开了' };
  if (e.timedOut) return { reason: 'offline', message: '控制面没有及时回答' };
  return { reason: 'offline', message: e.message };
}
