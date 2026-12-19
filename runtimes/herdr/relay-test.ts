// Tests of relay.ts, the client's side of the agent network, and of the network end to end with network.ts and clients.ts (see
// package.json); run with node --test. Every Herdr here is a fake on a Unix socket in a temporary directory (see fake-herdr-api.ts).
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { Relay, herdrSocket, relayMethods } from './relay.ts';
import { fakeHerdrApi } from './fake-herdr-api.ts';
import { Network } from '../../machines/network.ts';
import { Clients } from '../../machines/clients.ts';
import { Store } from '../../server/storage.ts';
import { link, protocol, forwardLimitMs } from '../../machines/link.ts';
import type { ClientApi, ControlApi, Peer, CallNotice } from '../../machines/link.ts';

// JSON as the tests read it.
type Json = any;
type Thrown = Error & { code?: string };
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Polls check every 20 ms until it gives something truthy and resolves to that; fails naming what after ms.
async function until<T>(check: () => T, what: string, ms = 5000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await later(20)) {
    const value = check();
    if (value) return value;
  }
  assert.fail('timed out waiting until ' + what);
}
// A temporary directory that goes when the test ends.
function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-relay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// The environment of a client whose Herdr has its config under dir.
const envIn = (dir: string) => ({ HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config') });
const read = { id: 'cli:agent:read', method: 'agent.read', params: { target: 'reviewer', source: 'recent' } };
const get = { id: 'cli:agent:get', method: 'agent.get', params: { target: 'reviewer' } };
const notice: CallNotice = {
  pane_id: 'w1:p1',
  agent: 'claude',
  call_id: 3,
  text: '[herdr] call 3 finished: codex agent reviewer@machine-a (pane w1:p2@machine-a) ended its turn with a reply. Read it with: herdr agent replies reviewer@machine-a --after 12',
};
// The relay's reply to message id, once it came.
const replyTo = (herdr: { replies: Json[] }, id: number) =>
  until(() => herdr.replies.find((r) => r.id === id), 'the reply to ' + id);
// A Relay for env whose log lines go to logs, with short waits between attempts and for the control plane; it stops when the test ends.
function relayFor(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  center: () => Peer<ControlApi> | null = () => null,
  reconnectWaitMs = 50,
) {
  const logs: string[] = [];
  const relay = new Relay({ env, center, log: (line) => logs.push(line), retryMs: 20, reconnectWaitMs });
  t.after(() => relay.stop());
  return { relay, logs };
}
// A fake link to the control plane: answer(method, params) answers each request, which asked records with its options.
function fakeCenter(answer: (method: string, params: Json) => Promise<unknown>) {
  const asked: [string, Json, Json][] = [];
  const center = {
    call(method: string, params: Json, options: Json) {
      asked.push([method, params, options]);
      return answer(method, params);
    },
  } as unknown as Peer<ControlApi>;
  return { center, asked };
}

test('the socket of a Herdr session is where `herdr --session <name>` finds it: under $XDG_CONFIG_HOME/herdr, else ~/.config/herdr, the session default at the top and any other in sessions/<name>', () => {
  const xdg = { XDG_CONFIG_HOME: '/x/config', HOME: '/home/me' };
  assert.equal(herdrSocket('default', xdg), '/x/config/herdr/herdr.sock');
  assert.equal(herdrSocket('work', xdg), '/x/config/herdr/sessions/work/herdr.sock');
  assert.equal(herdrSocket('default', { HOME: '/home/me' }), '/home/me/.config/herdr/herdr.sock');
  assert.equal(herdrSocket('work', { HOME: '/home/me' }), '/home/me/.config/herdr/sessions/work/herdr.sock');
});

test('runRequest sends a request as it is to the Herdr of the session on a connection of its own and resolves to the response as Herdr wrote it, success or error; deliverNotice hands a notice to it with agent.deliver_call_notice', async (t) => {
  const env = envIn(tempDir(t));
  const herdr = await fakeHerdrApi(herdrSocket('work', env), {
    answer: (request) =>
      request.method === 'agent.get'
        ? { error: { code: 'agent_not_found', message: 'agent reviewer not found' } }
        : request.method === 'agent.read'
          ? { result: { type: 'pane_read', read: { text: 'hi' } } }
          : { result: { type: 'ok' } },
  });
  t.after(() => herdr.close());
  const methods = relayMethods('work', env);
  assert.deepEqual(await methods.runRequest({ request: read, timeoutMs: 2000 }), {
    response: { id: 'cli:agent:read', result: { type: 'pane_read', read: { text: 'hi' } } },
  });
  assert.deepEqual(await methods.runRequest({ request: get, timeoutMs: 2000 }), {
    response: { id: 'cli:agent:get', error: { code: 'agent_not_found', message: 'agent reviewer not found' } },
  });
  // Only the fields of the notice go to Herdr.
  const extra = { ...notice, machine: 'machine-b' } as CallNotice;
  assert.deepEqual(await methods.deliverNotice({ notice: extra, timeoutMs: 2000 }), {
    response: { id: 'relay:notice', result: { type: 'ok' } },
  });
  assert.deepEqual(herdr.requests, [
    read,
    get,
    { id: 'relay:notice', method: 'agent.deliver_call_notice', params: notice },
  ]);
  assert.equal(herdr.registrations.length, 0);
});

test('runRequest and deliverNotice reject with herdr_unreachable when no Herdr listens or it closes the connection without an answer, herdr_invalid_response for an answer that is not a JSON object, timed_out after their timeout, and invalid_params for params that are not as ClientApi has them', async (t) => {
  const env = envIn(tempDir(t));
  let answer: Json = null;
  const herdr = await fakeHerdrApi(herdrSocket('work', env), { answer: () => answer });
  t.after(() => herdr.close());
  const methods = relayMethods('work', env);
  const gone = relayMethods('gone', env);
  // The methods resolve or reject asynchronously, which their type, that of any method of a client, leaves open.
  const rejects = (answer: unknown, code: string, message: RegExp) =>
    assert.rejects(Promise.resolve(answer), (e: Thrown) => {
      assert.equal(e.code, code);
      assert.match(e.message, message);
      return true;
    });
  await rejects(
    gone.runRequest({ request: read, timeoutMs: 2000 }),
    'herdr_unreachable',
    /^连不上 Herdr（.*\/config\/herdr\/sessions\/gone\/herdr\.sock：ENOENT）$/,
  );
  await rejects(gone.deliverNotice({ notice, timeoutMs: 2000 }), 'herdr_unreachable', /ENOENT/);
  await rejects(
    methods.runRequest({ request: read, timeoutMs: 2000 }),
    'herdr_unreachable',
    /^Herdr 没有回答就关闭了连接$/,
  );
  for (const line of ['not json', '[1]', '"ok"']) {
    answer = line;
    await rejects(
      methods.runRequest({ request: read, timeoutMs: 2000 }),
      'herdr_invalid_response',
      /^Herdr 的回答不是 JSON 对象$/,
    );
  }
  answer = new Promise(() => {});
  await rejects(methods.deliverNotice({ notice, timeoutMs: 100 }), 'timed_out', /^Herdr 0\.1 秒内没有回答$/);
  const invalid = (answer: unknown) => rejects(answer, 'invalid_params', /^参数无效：/);
  for (const session of ['', '..', 'a/b', 3])
    await invalid(relayMethods(session as string, env).runRequest({ request: read, timeoutMs: 2000 }));
  await invalid(methods.runRequest({ request: 'x' as unknown as object, timeoutMs: 2000 }));
  for (const bad of [{}, { ...notice, call_id: 'x' }, { ...notice, text: null }])
    await invalid(methods.deliverNotice({ notice: bad as CallNotice, timeoutMs: 2000 }));
});

test('the relay registers with the Herdr of its session under the machine name once it knows them, waits for a socket that is missing, registers again whenever that connection ends, as a live handoff ends it, and does nothing new for the same machine again', async (t) => {
  const env = envIn(tempDir(t));
  const { relay, logs } = relayFor(t, env);
  relay.follow({ name: 'machine-b', session: 'default' });
  await until(() => logs.length >= 2, 'two attempts');
  assert.match(logs[0], /^连不上本机的 Herdr（.*\/config\/herdr\/herdr\.sock：ENOENT），0\.02 秒后重新注册 relay$/);
  const herdr = await fakeHerdrApi(herdrSocket('default', env));
  t.after(() => herdr.close());
  await until(() => herdr.relay, 'the relay registers');
  assert.deepEqual(herdr.registrations, ['machine-b']);
  herdr.dropRelay();
  await until(() => herdr.relay, 'the relay registers again');
  assert.deepEqual(herdr.registrations, ['machine-b', 'machine-b']);
  assert.ok(logs.includes('已注册为本机 Herdr（session default）的 relay，机器名 machine-b'), logs.join('\n'));
  assert.ok(logs.includes('与本机 Herdr 的 relay 连接断开，0.02 秒后重新注册 relay'), logs.join('\n'));
  // The same machine again, as each hello tells it, changes nothing.
  relay.follow({ name: 'machine-b', session: 'default' });
  await later(150);
  assert.deepEqual(herdr.registrations, ['machine-b', 'machine-b']);
});

test('the relay gives up on a machine name that Herdr refuses until it gets another, tries again while another relay is registered, and registers again for a new name or session, leaving the old registration', async (t) => {
  const env = envIn(tempDir(t));
  const herdr = await fakeHerdrApi(herdrSocket('default', env), {
    register: (machine) =>
      machine.includes(' ')
        ? {
            error: {
              code: 'invalid_machine_name',
              message: 'machine names are 1 to 64 ASCII letters, digits, -, _, or .',
            },
          }
        : null,
  });
  const work = await fakeHerdrApi(herdrSocket('work', env));
  t.after(() => Promise.all([herdr.close(), work.close()]));
  const { relay, logs } = relayFor(t, env);
  relay.follow({ name: 'my laptop', session: 'default' });
  await until(() => logs.length, 'a log line');
  await later(150);
  assert.deepEqual(herdr.registrations, ['my laptop']);
  assert.deepEqual(logs, [
    '本机 Herdr 不接受机器名「my laptop」（invalid_machine_name：machine names are 1 to 64 ASCII letters, digits, -, _, or .）：机器名只能由 1 到 64 个英文字母、数字、-、_ 或 . 组成，在管理台给这台机器改名之前，它上面的 Agent 不能和其他机器上的 Agent 互相调用',
  ]);
  // Another relay holds the server: the relay tries again until it lets go.
  const other = net.connect(herdr.socket);
  other.write(JSON.stringify({ id: 'relay', method: 'server.relay.register', params: { machine: 'old' } }) + '\n');
  await until(() => herdr.relay, 'the other relay registers');
  relay.follow({ name: 'machine-b', session: 'default' });
  await until(() => herdr.registrations.filter((n) => n === 'machine-b').length >= 2, 'two attempts');
  assert.ok(
    logs.includes(
      '本机 Herdr 拒绝了 relay 注册（relay_already_registered：a relay for machine machine-b is already registered），0.02 秒后重新注册 relay',
    ),
    logs.join('\n'),
  );
  other.destroy();
  await until(
    () => logs.includes('已注册为本机 Herdr（session default）的 relay，机器名 machine-b'),
    'the relay registers',
  );
  // A rename: the old connection goes, and the new name registers.
  relay.follow({ name: 'cpu3', session: 'default' });
  await until(() => herdr.registrations.at(-1) === 'cpu3' && herdr.relay, 'the new name registers');
  // A new session: the relay moves to the Herdr of that session.
  relay.follow({ name: 'cpu3', session: 'work' });
  await until(() => work.relay, 'the relay registers with the Herdr of session work');
  await until(() => !herdr.relay, 'the old registration ends');
  assert.deepEqual(work.registrations, ['cpu3']);
});

test('the relay carries what its Herdr hands it to the control plane: forwards, answered in any order, the network listing as an agent_list response, and a notice, which it accepts once the control plane took it', async (t) => {
  const env = envIn(tempDir(t));
  const herdr = await fakeHerdrApi(herdrSocket('default', env));
  t.after(() => herdr.close());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agents = [{ machine: 'machine-a', pane_id: 'w1:p2', name: 'reviewer', agent: 'codex', agent_status: 'idle' }];
  const { center, asked } = fakeCenter(async (method, params) => {
    if (method === 'forward' && params.request.method === 'agent.read') await gate;
    if (method === 'forward')
      return { response: { id: params.request.id, result: { type: 'ok', for: params.request.method } } };
    if (method === 'listAgents') return { agents };
    return {};
  });
  const { relay } = relayFor(t, env, () => center);
  relay.follow({ name: 'machine-b', session: 'default' });
  await until(() => herdr.relay, 'the relay registers');
  herdr.send({ type: 'forward', id: 7, machine: 'machine-a', request: read });
  herdr.send({ type: 'forward', id: 8, machine: 'machine-a', request: get });
  assert.deepEqual(await replyTo(herdr, 8), {
    type: 'answer',
    id: 8,
    response: { id: 'cli:agent:get', result: { type: 'ok', for: 'agent.get' } },
  });
  release();
  assert.deepEqual(await replyTo(herdr, 7), {
    type: 'answer',
    id: 7,
    response: { id: 'cli:agent:read', result: { type: 'ok', for: 'agent.read' } },
  });
  assert.deepEqual(
    herdr.replies.map((r) => r.id),
    [8, 7],
  );
  herdr.send({ type: 'list_agents', id: 9 });
  assert.deepEqual(await replyTo(herdr, 9), {
    type: 'answer',
    id: 9,
    response: { result: { type: 'agent_list', agents } },
  });
  herdr.send({ type: 'notice', id: 10, machine: 'machine-a', ...notice });
  assert.deepEqual(await replyTo(herdr, 10), { type: 'accepted', id: 10 });
  assert.deepEqual(asked, [
    ['forward', { machine: 'machine-a', request: read }, { timeoutMs: forwardLimitMs(read) + 30000 }],
    ['forward', { machine: 'machine-a', request: get }, { timeoutMs: forwardLimitMs(get) + 30000 }],
    ['listAgents', {}, { timeoutMs: 15000 }],
    ['notice', { machine: 'machine-a', notice }, { timeoutMs: 60000 }],
  ]);
});

test('the relay refuses what it cannot carry: as offline when the client is still not connected after the wait, as unknown_machine when the control plane says so, as offline for every other failure, and a message of a type it does not know', async (t) => {
  const env = envIn(tempDir(t));
  const herdr = await fakeHerdrApi(herdrSocket('default', env));
  t.after(() => herdr.close());
  let center: Peer<ControlApi> | null = null;
  const { relay, logs } = relayFor(t, env, () => center);
  relay.follow({ name: 'machine-b', session: 'default' });
  await until(() => herdr.relay, 'the relay registers');
  const notConnected = '本机的 Bridge 客户端没有连上控制面';
  herdr.send({ type: 'forward', id: 1, machine: 'machine-a', request: read });
  herdr.send({ type: 'list_agents', id: 2 });
  herdr.send({ type: 'notice', id: 3, machine: 'machine-a', ...notice });
  for (const id of [1, 2, 3])
    assert.deepEqual(await replyTo(herdr, id), { type: 'refused', id, reason: 'offline', message: notConnected });
  const failures: Record<string, object> = {
    gpu9: { code: 'unknown_machine', message: 'Bridge 里没有叫 gpu9 的机器' },
    cpu3: { code: 'offline', message: '机器 cpu3 离线：它的 Bridge 客户端没有连上' },
    cpu4: { code: 'disconnected', message: '连接已断开' },
    cpu5: { timedOut: true, message: '请求超时：forward' },
    cpu6: { code: 'invalid_params', message: '转发的请求无效' },
  };
  center = fakeCenter(async (_method, params) => {
    throw Object.assign(Error(), failures[params.machine]);
  }).center;
  const refusals: [string, string, string][] = [
    ['gpu9', 'unknown_machine', 'Bridge 里没有叫 gpu9 的机器'],
    ['cpu3', 'offline', '机器 cpu3 离线：它的 Bridge 客户端没有连上'],
    ['cpu4', 'offline', '本机的 Bridge 客户端与控制面的连接在回答之前断开了'],
    ['cpu5', 'offline', '控制面没有及时回答'],
    ['cpu6', 'offline', '转发的请求无效'],
  ];
  let id = 10;
  for (const [machine, reason, message] of refusals) {
    herdr.send({ type: 'forward', id: ++id, machine, request: read });
    assert.deepEqual(await replyTo(herdr, id), { type: 'refused', id, reason, message }, machine);
    herdr.send({ type: 'notice', id: ++id, machine, ...notice });
    assert.deepEqual(await replyTo(herdr, id), { type: 'refused', id, reason, message }, machine);
  }
  herdr.send({ type: 'ping', id: 30 });
  assert.deepEqual(await replyTo(herdr, 30), {
    type: 'refused',
    id: 30,
    reason: 'offline',
    message: '这个 Bridge 客户端不认识 relay 消息 ping',
  });
  // A line that is not a message is only logged: it has no id to reply to.
  herdr.relay!.write('not json\n');
  herdr.send({ type: 'forward', machine: 'machine-a', request: read });
  await until(() => logs.filter((l) => l.startsWith('本机 Herdr 发来的 relay 消息无效')).length === 2, 'two log lines');
  assert.equal(herdr.replies.length, 14);
});

test('a message that comes while the client is reconnecting to the control plane waits for it, so a restart of the control plane or of this client is not an offline machine', async (t) => {
  const env = envIn(tempDir(t));
  const herdr = await fakeHerdrApi(herdrSocket('default', env));
  t.after(() => herdr.close());
  let center: Peer<ControlApi> | null = null;
  const { relay } = relayFor(t, env, () => center, 5000);
  relay.follow({ name: 'machine-b', session: 'default' });
  await until(() => herdr.relay, 'the relay registers');
  herdr.send({ type: 'forward', id: 1, machine: 'machine-a', request: read });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(herdr.replies.length, 0, 'no refusal while the client reconnects');
  center = fakeCenter(async () => ({ response: { id: 'cli:agent:read', result: { type: 'ok' } } })).center;
  assert.deepEqual(await replyTo(herdr, 1), {
    type: 'answer',
    id: 1,
    response: { id: 'cli:agent:read', result: { type: 'ok' } },
  });
});

// The control plane in this process, wired as server.ts wires it (Clients with the methods of Network), with machines machine-a and
// machine-b, whose runtimes work in the herdr sessions of sessions. machine(name) starts the client of a machine as client.ts does: a link
// over a WebSocket with the methods of relayMethods, which says hello and has a Relay follow the machine of the answer under the session of
// its own runtime, and a fake Herdr of that session for it. The
// agents that the client of a machine lists for the network (networkAgents) are its entry in listed, by machine id. When the test ends,
// the clients go first and the state directory last, once the control plane has logged that they left.
async function networkFixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-relay-'));
  const store = new Store(path.join(dir, 'state'));
  store.data.machines.push(
    { id: 'm1', name: 'machine-a', enabled: true },
    { id: 'm2', name: 'machine-b', enabled: true },
  );
  const sessions: Record<string, string> = { 'machine-a': 'default', 'machine-b': 'work' };
  const listed = new Map<string, object[]>();
  let network!: Network;
  const clients = new Clients(store.machines, {
    methods: {
      forward: (m, params) => network.forward(m, params),
      listAgents: (m) => network.listAgents(m),
      notice: (m, params) => network.notice(m, params),
    },
  });
  network = new Network(store.machines, {
    call: (...args) => clients.call(...args),
    online: (m) => clients.online(m.id),
    now: Date.now,
  });
  const server = http.createServer((_req, res) => res.end()).on('upgrade', (...args) => clients.upgrade(...args));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/client`;
  const tokens = new Map(store.data.machines.map((m) => [m.name, clients.issue(m)]));
  const stops: (() => unknown)[] = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    await until(() => store.data.machines.every((m) => !clients.online(m.id)), 'every client is gone');
    clients.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  async function machine(name: string, answer?: (request: Json) => Json) {
    const env = { HOME: dir, XDG_CONFIG_HOME: path.join(dir, name) };
    const { id } = store.data.machines.find((m) => m.name === name)!,
      session = sessions[name];
    const herdr = await fakeHerdrApi(herdrSocket(session, env), { answer });
    let current: { ws: WebSocket; peer: Peer<ControlApi> } | null = null;
    const center = () => (current?.ws.readyState === WebSocket.OPEN ? current.peer : null);
    const relay = new Relay({ env, center, log: () => {}, retryMs: 20 });
    async function connect() {
      const ws = new WebSocket(url, { headers: { authorization: 'Bearer ' + tokens.get(name) } });
      await new Promise((resolve) => ws.addEventListener('open', resolve));
      const networkAgents = async () => ({ agents: listed.get(id) ?? [] });
      const peer = link<ClientApi, ControlApi>(ws, {
        ping: () => ({}),
        ...relayMethods(session, env),
        networkAgents,
      });
      const hello = await peer.call('hello', {
        protocol,
        host: name,
        services: [],
        runtime: 'herdr',
        release: null,
        failedReleases: [],
      });
      current = { ws, peer };
      relay.follow({ name: hello.machine.name, session });
    }
    await connect();
    await until(() => herdr.relay, name + ' registers its relay');
    stops.push(() => {
      relay.stop();
      current?.ws.close();
      return herdr.close();
    });
    return {
      herdr,
      connect,
      disconnect: () => current?.ws.close(),
    };
  }
  return { store, clients, network, listed, machine };
}

test('end to end: a request that the Herdr of machine-b hands its relay for machine-a runs as it is on the Herdr of machine-a, and its answers come back in the order that Herdr gives them', async (t) => {
  const f = await networkFixture(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const machineA = await f.machine('machine-a', async (request) => {
    if (request.method === 'agent.read') await gate;
    return { result: { type: 'ok', for: request.method } };
  });
  const machineB = await f.machine('machine-b');
  machineB.herdr.send({ type: 'forward', id: 1, machine: 'machine-a', request: read });
  machineB.herdr.send({ type: 'forward', id: 2, machine: 'machine-a', request: get });
  assert.deepEqual(await replyTo(machineB.herdr, 2), {
    type: 'answer',
    id: 2,
    response: { id: 'cli:agent:get', result: { type: 'ok', for: 'agent.get' } },
  });
  assert.equal(machineB.herdr.replies.length, 1);
  release();
  assert.deepEqual(await replyTo(machineB.herdr, 1), {
    type: 'answer',
    id: 1,
    response: { id: 'cli:agent:read', result: { type: 'ok', for: 'agent.read' } },
  });
  assert.deepEqual(machineA.herdr.requests, [read, get]);
  assert.deepEqual(machineA.herdr.registrations, ['machine-a']);
  assert.deepEqual(machineB.herdr.registrations, ['machine-b']);
});

test('end to end: a forward for a machine that Bridge does not know is refused as unknown_machine and one for a machine whose client is not in as offline, at once; one in flight is refused as offline once the client of the target or of the caller drops', async (t) => {
  const f = await networkFixture(t);
  f.store.data.machines.push({ id: 'm3', name: 'cpu3', enabled: true });
  const machineA = await f.machine('machine-a', () => new Promise(() => {}));
  const machineB = await f.machine('machine-b');
  machineB.herdr.send({ type: 'forward', id: 1, machine: 'gpu9', request: read });
  machineB.herdr.send({ type: 'forward', id: 2, machine: 'cpu3', request: read });
  assert.deepEqual(await replyTo(machineB.herdr, 1), {
    type: 'refused',
    id: 1,
    reason: 'unknown_machine',
    message: 'Bridge 里没有叫 gpu9 的机器',
  });
  assert.deepEqual(await replyTo(machineB.herdr, 2), {
    type: 'refused',
    id: 2,
    reason: 'offline',
    message: '机器 cpu3 离线：它的 Bridge 客户端没有连上',
  });
  assert.deepEqual(machineA.herdr.requests, []);
  // The Herdr of machine-a never answers; the client of machine-b drops first, then that of machine-a.
  machineB.herdr.send({ type: 'forward', id: 3, machine: 'machine-a', request: read });
  await until(() => machineA.herdr.requests.length === 1, 'the request reaches machine-a');
  machineB.disconnect();
  assert.deepEqual(await replyTo(machineB.herdr, 3), {
    type: 'refused',
    id: 3,
    reason: 'offline',
    message: '本机的 Bridge 客户端与控制面的连接在回答之前断开了',
  });
  await machineB.connect();
  machineB.herdr.send({ type: 'forward', id: 4, machine: 'machine-a', request: read });
  await until(() => machineA.herdr.requests.length === 2, 'the request reaches machine-a again');
  machineA.disconnect();
  assert.deepEqual(await replyTo(machineB.herdr, 4), {
    type: 'refused',
    id: 4,
    reason: 'offline',
    message: 'machine-a 的 Bridge 客户端在回答之前断开了',
  });
  await until(() => !f.clients.online('m1'), 'machine-a is offline');
  machineB.herdr.send({ type: 'forward', id: 5, machine: 'machine-a', request: read });
  assert.deepEqual(await replyTo(machineB.herdr, 5), {
    type: 'refused',
    id: 5,
    reason: 'offline',
    message: '机器 machine-a 离线：它的 Bridge 客户端没有连上',
  });
});

test('end to end: the network listing holds the agents of both machines, each with its machine', async (t) => {
  const f = await networkFixture(t);
  await f.machine('machine-a');
  const machineB = await f.machine('machine-b');
  f.listed.set('m1', [{ pane_id: 'w1:p2', name: 'reviewer', agent: 'codex', agent_status: 'idle' }]);
  f.listed.set('m2', [{ pane_id: 'w1:p1', name: 'lead', agent: 'claude', agent_status: 'working' }]);
  machineB.herdr.send({ type: 'list_agents', id: 1 });
  assert.deepEqual(await replyTo(machineB.herdr, 1), {
    type: 'answer',
    id: 1,
    response: {
      result: {
        type: 'agent_list',
        agents: [
          { pane_id: 'w1:p2', name: 'reviewer', agent: 'codex', agent_status: 'idle', machine: 'machine-a' },
          { pane_id: 'w1:p1', name: 'lead', agent: 'claude', agent_status: 'working', machine: 'machine-b' },
        ],
      },
    },
  });
});

test("end to end: a notice from the Herdr of the target reaches the caller's Herdr through agent.deliver_call_notice and is accepted then; one for a caller whose client is not in is accepted once kept, and goes when that client is back", async (t) => {
  const f = await networkFixture(t);
  const machineA = await f.machine('machine-a');
  const machineB = await f.machine('machine-b');
  const delivered = { id: 'relay:notice', method: 'agent.deliver_call_notice', params: notice };
  machineA.herdr.send({ type: 'notice', id: 1, machine: 'machine-b', ...notice });
  assert.deepEqual(await replyTo(machineA.herdr, 1), { type: 'accepted', id: 1 });
  assert.deepEqual(machineB.herdr.requests, [delivered]);
  machineB.disconnect();
  await until(() => !f.clients.online('m2'), 'machine-b is offline');
  const later = { ...notice, call_id: 4 };
  machineA.herdr.send({ type: 'notice', id: 2, machine: 'machine-b', ...later });
  assert.deepEqual(await replyTo(machineA.herdr, 2), { type: 'accepted', id: 2 });
  assert.deepEqual(
    f.store.data.notices.map((k) => [k.machineId, k.notice]),
    [['m2', later]],
  );
  await machineB.connect();
  // What server.ts does once a poll of the machine succeeded.
  await f.network.flush(f.store.data.machines[1]);
  assert.deepEqual(machineB.herdr.requests, [delivered, { ...delivered, params: later }]);
  assert.deepEqual(f.store.data.notices, []);
});
