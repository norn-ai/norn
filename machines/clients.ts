import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { link, protocol, closeCodes } from './link.ts';
import { serviceName } from './services.ts';
import type { ClientApi, ControlApi, Methods, Peer } from './link.ts';
import { isReleaseId } from '../releases/release.ts';
import type { Release } from '../releases/release.ts';
import type { Store } from './storage.ts';
import type { Machine } from './contracts.ts';
// The clients of the machines (see client.ts). Each dials the console's port at /api/client with its machine's token in an
// Authorization header and stays connected over one WebSocket (see link.ts). A token is shown once, when the console generates it; the
// machine keeps only its SHA-256 (tokenHash), and a new token drops the connection that used the old one. A connection gets in after a
// hello with the client's protocol version; one of another version is refused, and the machine shows why until a client gets in. A
// machine has one client at a time: a newer one that gets in replaces the older, which then stops (see client.ts), so a restarted
// client takes over at once instead of after the old connection times out. Whatever the control plane refuses or ends, it does with a
// close code and a short reason (see closeCodes) that the client logs, never with a plain HTTP error that it could not see. What a client
// asks of the control plane (see methods) is for the machine of its connection: the token proves the machine, and nothing the client
// sends can name another. What the control plane does on a machine goes to the client of that machine (see call).
const digest = (token: string) => crypto.createHash('sha256').update(String(token)).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && crypto.timingSafeEqual(a, b);
const offline = (m: Machine) =>
  Object.assign(Error(`机器 ${m.name} 离线：它的 Bridge 客户端没有连上`), { code: 'client_offline' });
// What a client may ask of the control plane besides its hello, as functions of the machine of its connection and the params.
export type Asked = {
  [K in Exclude<keyof ControlApi, 'hello'>]?: (
    m: Machine,
    params: ControlApi[K]['params'],
  ) => ControlApi[K]['result'] | Promise<ControlApi[K]['result']>;
};
type Options = {
  allowedHost?: (req: IncomingMessage) => boolean;
  release?: () => Release | null;
  methods?: Asked;
  initialize?: (id: string) => boolean;
  left?: (id: string) => void;
  joined?: (m: Machine) => void;
  heartbeatMs?: number;
  helloMs?: number;
  graceMs?: number;
  now?: () => number;
};
// The client of a machine that is in, on WebSocket ws.
type Live = {
  generation: string;
  ws: WebSocket;
  peer: Peer<ClientApi>;
  name: string;
  host: string;
  since: number;
  services: string[];
  ownerChannel?: string;
  runtime?: string;
  runtimeUpdate?: boolean;
  release: string | null;
  failedReleases: string[];
};
// The connection of a machine's client as the console shows it (see status), with the release that the client runs (null when it does not
// run an installed release) and, while it is in, the releases that did not come up on its machine.
export type ClientStatus =
  | { state: 'online'; host: string; since: number; release: string | null; failedReleases: string[] }
  | { state: 'refused'; error: string; release: string | null }
  | { state: 'offline' };
// What is wrong when machines offer the owner channel together.
const overlap = (machines: Machine[]) =>
  `所有者通道同时由 ${machines
    .map((m) => m.name)
    .sort()
    .join('、')} 提供，配置有误，暂时不能使用`;
// The service names of a hello: the valid ones, each once, as many as a client could have a sensible use for. A client of this protocol sends an array; anything else is no services.
const announced = (services: unknown) =>
  Array.isArray(services)
    ? [...new Set(services.filter((s): s is string => typeof s === 'string' && serviceName.test(s)))].slice(0, 64)
    : [];
// The name of the owner channel in a hello: one that is a channel name (see OwnerChannel), else none.
const announcedChannel = (name: unknown) =>
  typeof name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(name) ? name : undefined;
// The name of the runtime in a hello: one that is a runtime name (see Runtime), else none.
const announcedRuntime = announcedChannel;
// The release of a hello: the id of a release (see release.ts), else null, which a client says that runs no installed release.
const announcedRelease = (release: unknown) => (isReleaseId(release) ? release : null);
// The failed releases of a hello: the ids of releases, each once, no more than a launcher keeps (see launcher.mts).
const announcedFailures = (failed: unknown) =>
  Array.isArray(failed) ? [...new Set(failed.filter(isReleaseId))].slice(-20) : [];
export class Clients {
  declare store: Store;
  declare allowedHost: NonNullable<Options['allowedHost']>;
  declare release: NonNullable<Options['release']>;
  declare methods: Asked;
  declare initialize: NonNullable<Options['initialize']>;
  declare left: NonNullable<Options['left']>;
  declare joined: NonNullable<Options['joined']>;
  declare heartbeatMs: number;
  declare helloMs: number;
  declare graceMs: number;
  declare now: () => number;
  declare startedAt: number;
  declare lostAt: Map<string, number>;
  declare live: Map<string, Live>;
  declare refusals: Map<string, { error: string; release: string | null }>;
  declare lastChannel: string | null;
  declare lastOpensDocsAt: boolean;
  declare server: WebSocketServer;
  declare timer: NodeJS.Timeout;
  // allowedHost(req): whether the Host of the request is one the console answers to. methods: what a client may ask of the control
  // plane once it said hello, by name (see link.ts): functions of the machine of its connection, as the state has it then, and the params.
  // Every heartbeatMs the control plane pings each client, which must answer within the next heartbeatMs; a connection must say hello within
  // helloMs. joined(m) is called with the machine of each client that got in. A request of call waits graceMs longer than its timeout.
  // release() is the release that the control plane runs, which the answer to a hello names.
  constructor(
    store: Store,
    {
      allowedHost = () => true,
      release = () => null,
      methods = {},
      initialize = () => false,
      left = () => {},
      joined = () => {},
      heartbeatMs = 15000,
      helloMs = 10000,
      graceMs = 5000,
      now = Date.now,
    }: Options = {},
  ) {
    Object.assign(this, {
      store,
      allowedHost,
      release,
      methods,
      initialize,
      left,
      joined,
      heartbeatMs,
      helloMs,
      graceMs,
      now,
    });
    this.startedAt = now();
    this.lostAt = new Map();
    this.live = new Map();
    this.refusals = new Map();
    this.lastChannel = null;
    this.lastOpensDocsAt = true;
    this.server = new WebSocketServer({ noServer: true });
    this.timer = setInterval(() => {
      for (const c of this.live.values())
        c.peer.call('ping', {}, { timeoutMs: heartbeatMs }).catch((e) => {
          if (e.timedOut && this.idOn(c.ws) !== undefined) c.ws.terminate();
        });
    }, heartbeatMs);
  }
  // Makes a new token for machine m and returns it, keeping only its hash; the client that used the old one is dropped.
  issue(m: Machine) {
    const token = crypto.randomBytes(32).toString('base64url');
    m.tokenHash = digest(token).toString('hex');
    this.store.save();
    this.drop(m.id, 'token 已重新生成');
    this.refusals.delete(m.id);
    this.store.log('机器连接', m.name + '：生成了新的客户端 token，旧 token 已失效');
    return token;
  }
  machineOf(token: string) {
    const d = digest(token);
    return this.store.data.machines.find((m) => m.tokenHash && same(Buffer.from(m.tokenHash, 'hex'), d));
  }
  // Sends the request method with params to the client of machine m and resolves to its answer (see machine.ts). params get timeoutMs,
  // which the client gives what it runs for the request, and the request waits graceMs longer for the answer. Rejects at once with the code
  // client_offline while no client of m is in, with the error of the client and its code, and when the connection ends before the answer.
  // A request that ran out of time, on either side, rejects with timedOut.
  call<K extends keyof ClientApi>(
    m: Machine,
    method: K,
    params: ClientApi[K]['params'],
    { timeoutMs = 12000 } = {},
  ): Promise<ClientApi[K]['result']> {
    const c = this.live.get(m.id);
    if (!c) return Promise.reject(offline(m));
    return c.peer
      .call(method, { ...params, timeoutMs }, { timeoutMs: timeoutMs + this.graceMs })
      .then((result) => {
        if (this.live.get(m.id) !== c) throw offline(m);
        return result;
      })
      .catch((e) => {
        if (this.live.get(m.id) !== c)
          throw Object.assign(Error('连接已断开'), { code: 'disconnected', superseded: this.live.has(m.id) });
        throw e.code === 'timed_out' ? Object.assign(e, { timedOut: true }) : e;
      });
  }
  online(id: string) {
    return this.live.has(id);
  }
  // Since when the client of machine id has been out, or undefined while it is in: from when its connection ended, and for a machine whose
  // client has not been in since the control plane started, from the start, since every client was out when the control plane began and
  // dials again (as it does after an update, which restarts the control plane and then the clients). What waits for a client that is
  // expected back uses it to tell a client that just dropped from one that is gone (see Topics.holdable).
  offlineSince(id: string) {
    if (this.live.has(id)) return undefined;
    return this.lostAt.get(id) ?? this.startedAt;
  }
  // The machines whose client is in, enabled or not: each of them follows the release of the control plane.
  connected() {
    return this.store.data.machines.filter((m) => this.live.has(m.id));
  }
  // The machines that are enabled and whose client is in, with the names of the services that each announced in its hello (see ServiceCalls).
  offers() {
    return this.store.data.machines.flatMap((machine) => {
      const c = this.live.get(machine.id);
      return machine.enabled && c ? [{ machine, services: c.services }] : [];
    });
  }
  // The machine, enabled and online, whose client announced an owner channel, or null when none did. It throws when several did, which is a
  // config error: Bridge cannot tell which of them the owner means.
  owner(): Machine | null {
    const by = this.store.data.machines.filter((machine) => machine.enabled && this.live.get(machine.id)?.ownerChannel);
    if (by.length > 1) throw Error(overlap(by) + '：请所有者让一台机器去掉它');
    return by[0] ?? null;
  }
  // The name of the owner channel as the latest hello that announced one gave it, which stays while no machine has one: the refs of what
  // the channel's messages were kept as start with it. Null before any hello announced one since Bridge started.
  channelName() {
    return this.lastChannel;
  }
  // Whether that channel opens the docs of messages that the owner sent without it (docAccessAt in OwnerChannel). True before any hello
  // announced a channel since Bridge started, so that the card of a draft stays the same through a restart; a send that needs it needs the
  // machine of the channel as well (see official-way.ts), whose hello has told by then.
  opensDocsAt() {
    return this.lastOpensDocsAt;
  }
  // The name of the runtime that the client of machine id announced in its hello, while that client is in; none otherwise.
  runtimeName(id: string) {
    return this.live.get(id)?.runtime;
  }
  // online with the host the client runs on and since when; else refused with why its last hello failed; else offline.
  status(id: string): ClientStatus {
    const c = this.live.get(id);
    if (c)
      return { state: 'online', host: c.host, since: c.since, release: c.release, failedReleases: c.failedReleases };
    const refusal = this.refusals.get(id);
    return refusal ? { state: 'refused', ...refusal } : { state: 'offline' };
  }
  // The http server's upgrade event: only /api/client becomes a WebSocket. Neither the socket of an upgrade request nor a WebSocket of
  // the ws package has a listener for its error event, which would then end the process: a peer that resets the connection or sends a
  // frame no client may send is only disconnected, and ws closes the WebSocket itself.
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    // A request that a server received has its url.
    if (new URL(req.url!, 'http://localhost').pathname !== '/api/client') {
      socket.on('error', () => {});
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    this.server.handleUpgrade(req, socket, head, (ws) => {
      ws.on('error', () => {});
      if (!this.allowedHost(req)) return ws.close(closeCodes.host, '不允许的 Host');
      const token = req.headers.authorization?.replace(/^Bearer /, '') || '';
      if (!this.machineOf(token)) return ws.close(closeCodes.token, 'token 无效');
      // The params of a request are the client's JSON as it arrives, which each method checks where it reads it.
      const asked = Object.fromEntries(
        Object.entries(this.methods).map(([name, f]) => {
          const answer = f as (m: Machine, params: unknown) => unknown;
          return [name, (params: unknown) => answer(this.machineOn(ws), params)];
        }),
      ) as Partial<Methods<ControlApi>>;
      const timer = setTimeout(() => ws.close(closeCodes.hello, '没有及时完成握手'), this.helloMs),
        peer: Peer<ClientApi> = link<ControlApi, ClientApi>(ws, {
          ...asked,
          hello: (params) => {
            clearTimeout(timer);
            return this.hello(token, ws, peer, params);
          },
        });
      ws.on('close', () => {
        clearTimeout(timer);
        const id = this.idOn(ws);
        if (id == null) return;
        this.store.log('机器连接', this.live.get(id)!.name + ' 的客户端已断开');
        this.live.delete(id);
        this.lostAt.set(id, this.now());
        this.left(id);
      });
    });
  }
  // The token is looked up again: a new token, or the machine's removal, may have come since the upgrade.
  hello(
    token: string,
    ws: WebSocket,
    peer: Peer<ClientApi>,
    {
      protocol: version,
      host,
      services,
      ownerChannel,
      docAccessAt,
      runtime,
      runtimeUpdate,
      runtimeUpdateEnabled,
      release,
      failedReleases,
    }: ControlApi['hello']['params'],
  ) {
    const m = this.machineOf(token);
    if (!m) {
      ws.close(closeCodes.token, 'token 无效');
      throw Error('token 无效');
    }
    if (this.idOn(ws) != null) throw Error('已经完成握手');
    if (version !== protocol) {
      const reason = `版本不一致：控制面协议 ${protocol}，客户端协议 ${Number.isSafeInteger(version) ? version : '未知'}`;
      if (this.refusals.get(m.id)?.error !== reason)
        this.store.log('机器连接', `${m.name}：客户端被拒绝，${reason}`, 'error');
      this.refusals.set(m.id, { error: reason, release: announcedRelease(release) });
      ws.close(closeCodes.version, reason);
      throw Error(reason);
    }
    const old = this.live.get(m.id),
      c: Live = {
        generation: crypto.randomUUID(),
        ws,
        peer,
        name: m.name,
        host: typeof host === 'string' ? host.slice(0, 100) : '',
        since: Date.now(),
        services: announced(services),
        ownerChannel: announcedChannel(ownerChannel),
        runtime: announcedRuntime(runtime),
        runtimeUpdate: runtimeUpdate === true,
        release: announcedRelease(release),
        failedReleases: announcedFailures(failedReleases),
      };
    // Only an accepted hello can opt this machine in while it is offline.
    const updateRuntime = c.runtimeUpdate && runtimeUpdateEnabled === true ? c.runtime : undefined;
    if (m.updateRuntime !== updateRuntime) {
      const previous = m.updateRuntime;
      m.updateRuntime = updateRuntime;
      try {
        this.store.save();
      } catch (error) {
        m.updateRuntime = previous;
        throw error;
      }
    }
    this.live.set(m.id, c);
    this.refusals.delete(m.id);
    this.lostAt.delete(m.id);
    old?.ws.close(closeCodes.replaced, '这台机器的另一个客户端已连接');
    this.store.log('机器连接', `${m.name} 的客户端已连接（${c.host}）${old ? '，替换了之前的连接' : ''}`);
    for (const name of c.services) {
      const others = this.offers().filter((o) => o.machine.id !== m.id && o.services.includes(name));
      if (others.length)
        this.store.log(
          '服务',
          `服务「${name}」同时由 ${[m.name, ...others.map((o) => o.machine.name)].join('、')} 提供，配置有误，暂时不能调用`,
          'error',
        );
    }
    if (c.ownerChannel) {
      this.lastChannel = c.ownerChannel;
      this.lastOpensDocsAt = docAccessAt === true;
      const others = this.store.data.machines.filter(
        (x) => x.id !== m.id && x.enabled && this.live.get(x.id)?.ownerChannel,
      );
      if (others.length) this.store.log('所有者通道', overlap([m, ...others]), 'error');
    }
    this.joined(m);
    return {
      create: this.initialize(m.id),
      generation: c.generation,
      machine: { id: m.id, name: m.name },
      heartbeatMs: this.heartbeatMs,
      release: this.release(),
    };
  }
  // The id of the machine whose client is in on ws, if any.
  idOn(ws: WebSocket) {
    for (const [id, c] of this.live) if (c.ws === ws) return id;
  }
  // The machine of the client on ws; throws before its hello, and once the machine is removed.
  machineOn(ws: WebSocket) {
    const id = this.idOn(ws);
    if (id == null) throw Error('客户端还没有完成握手');
    const m = this.store.data.machines.find((x) => x.id === id);
    if (!m) throw Error('机器连接不存在');
    return m;
  }
  // Ends the connection of the client of machine id with code and reason; the client dials again, except after replaced (see client.ts).
  drop(id: string, reason: string, code = closeCodes.token) {
    const c = this.live.get(id);
    if (c) {
      this.store.log('机器连接', c.name + ' 的客户端已断开');
      this.live.delete(id);
      this.lostAt.set(id, this.now());
      this.left(id);
      c.ws.close(code, reason);
    }
  }
  // Drops the client of a machine that is being removed.
  remove(id: string) {
    this.drop(id, '机器已移除');
    this.refusals.delete(id);
  }
  close() {
    clearInterval(this.timer);
    for (const c of this.live.values()) c.ws.close(1001, '控制面正在停止');
  }
}
