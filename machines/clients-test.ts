import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fakeRuntimeConfig } from '../testing/fake-runtime.ts';
import { link, protocol, closeCodes } from './link.ts';
import type { ControlApi } from './link.ts';
import { configText } from './client.ts';
import type { Machine } from './contracts.ts';
import type { Log } from '../store/core.ts';
import type { ClientStatus } from './clients.ts';
import type { ClientApi } from './link.ts';
import {
  type Answer,
  assert,
  bridgeClient,
  bridgeServer,
  type ClientProcess,
  clientsFixture,
  configFile,
  dial,
  freePort,
  type Json,
  later,
  schedule,
  until,
  removeDir,
} from '../testing/fixtures.ts';
// The code and the reason with which ws closes.
const closeOf = (ws: WebSocket) =>
  new Promise<[number, string]>((r) => ws.addEventListener('close', (e) => r([e.code, e.reason])));
// The frames that arrive on ws, parsed; wait(check) resolves to the first one that check accepts.
type Frames = Json[] & { wait: (check: (frame: Json) => unknown) => Promise<Json> };
function framesOf(ws: { addEventListener(type: 'message', listener: (e: { data: Json }) => void): void }): Frames {
  const frames: Json[] = [];
  ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
  return Object.assign(frames, {
    wait: (check: (frame: Json) => unknown) => until(() => frames.find(check), 'a frame'),
  });
}
const hello = (ws: WebSocket, params: object) => ws.send(JSON.stringify({ id: 1, method: 'hello', params }));
test('a hello names the release that the client runs and the releases that did not come up on its machine, which the status of the machine shows, and its answer the release that the control plane runs; a refused client shows its release too, and the connected machines are those whose client is in, enabled or not', async () => {
  const running = { id: '0f9e8d7c6b5a', sha256: 'e'.repeat(64) },
    f = await clientsFixture({ release: () => running });
  try {
    const other = { id: 'm2', name: 'machine-c', enabled: false };
    f.store.data.machines.push(other);
    const otherToken = f.clients.issue(other);
    assert.deepEqual(f.clients.connected(), []);
    const stale = await dial(f.url, f.token),
      closed = closeOf(stale);
    hello(stale, { protocol: protocol + 1, host: 'old', release: '111111111111' });
    await closed;
    assert.equal((f.clients.status('m') as Extract<ClientStatus, { state: 'refused' }>).release, '111111111111');
    const ws = await dial(f.url, f.token),
      frames = framesOf(ws);
    hello(ws, {
      protocol,
      host: 'machine-b-host',
      release: '222222222222',
      failedReleases: ['333333333333', 'not a release', 4, '../444444444444'],
    });
    assert.deepEqual((await frames.wait((x) => x.id === 1)).result.release, running);
    const s = f.clients.status('m') as Extract<ClientStatus, { state: 'online' }>;
    assert.deepEqual([s.release, s.failedReleases], ['222222222222', ['333333333333']]);
    const plain = await dial(f.url, otherToken),
      plainFrames = framesOf(plain);
    hello(plain, { protocol, host: 'machine-c-host', release: 'checkout' });
    await plainFrames.wait((x) => x.id === 1);
    const c = f.clients.status('m2') as Extract<ClientStatus, { state: 'online' }>;
    assert.deepEqual([c.release, c.failedReleases], [null, []]);
    assert.deepEqual(
      f.clients.connected().map((m) => m.id),
      ['m', 'm2'],
    );
    ws.close();
    plain.close();
    await until(() => !f.clients.connected().length, 'no client is in');
  } finally {
    f.close();
  }
});
test("the control plane takes a client at /api/client only from an allowed Host, with its machine's token and after a hello with its protocol; it refuses with a close code and a reason, and a machine keeps the reason of a refused version, logged once, until a client gets in", async () => {
  let hostAllowed = false;
  const f = await clientsFixture({ allowedHost: () => hostAllowed, helloMs: 200 });
  try {
    assert.deepEqual(await closeOf(await dial(f.url, f.token)), [closeCodes.host, '不允许的 Host']);
    hostAllowed = true;
    await assert.rejects(dial(f.url.replace('/api/client', '/api/other'), f.token), /not upgraded/);
    for (const token of [undefined, 'wrong', f.token + 'x'])
      assert.deepEqual(await closeOf(await dial(f.url, token)), [closeCodes.token, 'token 无效'], token);
    assert.deepEqual(await closeOf(await dial(f.url, f.token)), [closeCodes.hello, '没有及时完成握手']);
    const refused = (p: string | number) => `版本不一致：控制面协议 ${protocol}，客户端协议 ${p}`;
    assert.equal(closeCodes.version, 4002);
    for (const p of ['1'.repeat(300), 22, protocol + 1, protocol + 1]) {
      const ws = await dial(f.url, f.token),
        closed = closeOf(ws);
      const response = framesOf(ws);
      hello(ws, { protocol: p, host: 'old' });
      await until(() => ws.readyState === WebSocket.CLOSED || response.length > 0, 'protocol handshake');
      assert.equal(response[0]?.result, undefined);
      assert.deepEqual(await closed, [closeCodes.version, refused(typeof p === 'number' ? p : '未知')]);
    }
    assert.deepEqual(f.clients.status('m'), { state: 'refused', error: refused(protocol + 1), release: null });
    assert.deepEqual(f.clients.status('other'), { state: 'offline' });
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.level === 'error').map((l) => l.message),
      [
        `machine-b：客户端被拒绝，${refused('未知')}`,
        `machine-b：客户端被拒绝，${refused(22)}`,
        `machine-b：客户端被拒绝，${refused(protocol + 1)}`,
      ],
    );
    const ws = await dial(f.url, f.token),
      frames = framesOf(ws);
    hello(ws, { protocol, host: 'machine-b-host' });
    assert.deepEqual(await frames.wait((x) => x.id === 1), {
      id: 1,
      result: {
        generation: f.clients.live.get('m')!.generation,
        create: false,
        machine: { id: 'm', name: 'machine-b' },
        heartbeatMs: 15000,
        release: null,
      },
    });
    // Online, which the line checks.
    const s = f.clients.status('m') as Extract<ClientStatus, { state: 'online' }>;
    assert.deepEqual([s.state, s.host], ['online', 'machine-b-host']);
    assert.ok(Math.abs(s.since - Date.now()) < 5000);
    ws.close();
    await until(() => f.clients.status('m').state === 'offline', 'the client is offline');
  } finally {
    f.close();
  }
});
test('a client names its services in its hello; the control plane keeps the valid names of each machine that is enabled and online, logs a name that two machines offer, and forgets a machine that is gone', async () => {
  const f = await clientsFixture();
  try {
    const other: Machine = { id: 'n', name: 'machine-a', enabled: true };
    f.store.data.machines.push(other);
    const token2 = f.clients.issue(other);
    const a = await dial(f.url, f.token);
    hello(a, { protocol, host: 'a', services: ['notes', 'wiki', 'notes', 'Bad_Name', 3, 'x'.repeat(40)] });
    await framesOf(a).wait((x) => x.id === 1);
    assert.deepEqual(
      f.clients.offers().map((o) => [o.machine.name, o.services]),
      [['machine-b', ['notes', 'wiki']]],
    );
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '服务'),
      [],
    );
    const b = await dial(f.url, token2);
    hello(b, { protocol, host: 'b', services: ['notes'], runtime: 'herdr' });
    await framesOf(b).wait((x) => x.id === 1);
    assert.deepEqual(
      f.clients.offers().map((o) => [o.machine.name, o.services]),
      [
        ['machine-b', ['notes', 'wiki']],
        ['machine-a', ['notes']],
      ],
    );
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '服务').map((l) => [l.level, l.message]),
      [['error', '服务「notes」同时由 machine-a、machine-b 提供，配置有误，暂时不能调用']],
    );
    other.enabled = false;
    assert.deepEqual(
      f.clients.offers().map((o) => o.machine.name),
      ['machine-b'],
    );
    a.close();
    await until(() => f.clients.offers().length === 0, 'no machine offers anything');
    const c = await dial(f.url, f.token);
    hello(c, { protocol, host: 'c' });
    await framesOf(c).wait((x) => x.id === 1);
    assert.deepEqual(
      f.clients.offers().map((o) => o.services),
      [[]],
    );
    c.close();
    b.close();
    await until(
      () => f.store.data.machines.every((m) => f.clients.status(m.id).state !== 'online'),
      'the clients are gone',
    );
  } finally {
    f.close();
  }
});
test('a client names its owner channel in its hello; the control plane routes to the one enabled machine online that has one, refuses while two do and logs it, and remembers the name while no machine has one', async () => {
  const f = await clientsFixture();
  try {
    const other: Machine = { id: 'n', name: 'machine-a', enabled: true };
    f.store.data.machines.push(other);
    const token2 = f.clients.issue(other);
    assert.deepEqual([f.clients.owner(), f.clients.channelName()], [null, null]);
    const a = await dial(f.url, f.token);
    hello(a, { protocol, host: 'a', services: [], ownerChannel: 'fake-chat', runtime: 'herdr' });
    await framesOf(a).wait((x) => x.id === 1);
    assert.deepEqual([f.clients.owner()?.name, f.clients.channelName()], ['machine-b', 'fake-chat']);
    const b = await dial(f.url, token2);
    hello(b, { protocol, host: 'b', services: [], ownerChannel: 'Not A Name' });
    await framesOf(b).wait((x) => x.id === 1);
    assert.equal(f.clients.owner()?.name, 'machine-b', 'a name that is no channel name is no owner channel');
    b.close();
    await until(() => f.clients.status('n').state === 'offline', 'the client of machine-a is gone');
    const c = await dial(f.url, token2);
    hello(c, { protocol, host: 'c', ownerChannel: 'other-chat' });
    await framesOf(c).wait((x) => x.id === 1);
    assert.throws(() => f.clients.owner(), {
      message: '所有者通道同时由 machine-a、machine-b 提供，配置有误，暂时不能使用：请所有者让一台机器去掉它',
    });
    assert.deepEqual(
      f.store.data.logs.filter((l) => l.kind === '所有者通道').map((l) => [l.level, l.message]),
      [['error', '所有者通道同时由 machine-a、machine-b 提供，配置有误，暂时不能使用']],
    );
    other.enabled = false;
    assert.equal(f.clients.owner()?.name, 'machine-b');
    a.close();
    await until(() => f.clients.status('m').state === 'offline', 'the client of machine-b is gone');
    assert.deepEqual([f.clients.owner(), f.clients.channelName()], [null, 'other-chat']);
    c.close();
    await until(() => f.clients.status('n').state === 'offline', 'the client of machine-a is gone');
  } finally {
    f.close();
  }
});
test('a client says in its hello whether its owner channel opens the docs of messages that it did not send, and what the last one said stays while it is out', async () => {
  const f = await clientsFixture();
  try {
    // Until a client says so, nothing tells, and the cards of the drafts from before a restart stay as they are.
    assert.equal(f.clients.opensDocsAt(), true);
    const cases: [object, boolean][] = [
      [{ ownerChannel: 'fake-chat' }, false],
      [{ ownerChannel: 'fake-chat', docAccessAt: true }, true],
      // A client without a channel says nothing about it.
      [{}, true],
      [{ ownerChannel: 'fake-chat', docAccessAt: 'yes' }, false],
      [{ docAccessAt: true }, false],
    ];
    for (const [said, opens] of cases) {
      const ws = await dial(f.url, f.token);
      hello(ws, { protocol, host: 'a', services: [], runtime: 'herdr', ...said });
      await framesOf(ws).wait((x) => x.id === 1);
      assert.equal(f.clients.opensDocsAt(), opens, JSON.stringify(said));
      ws.close();
      await until(() => f.clients.status('m').state === 'offline', 'the client is gone');
      assert.equal(f.clients.opensDocsAt(), opens, JSON.stringify(said));
    }
  } finally {
    f.close();
  }
});
test('a client names its runtime in its hello; the control plane keeps the name of each machine while its client is in, and none for a name that is no runtime name or a client that left', async () => {
  const f = await clientsFixture();
  try {
    assert.equal(f.clients.runtimeName('m'), undefined);
    const a = await dial(f.url, f.token);
    hello(a, { protocol, host: 'a', services: [], runtime: 'herdr' });
    await framesOf(a).wait((x) => x.id === 1);
    assert.equal(f.clients.runtimeName('m'), 'herdr');
    a.close();
    await until(() => f.clients.status('m').state === 'offline', 'the client is gone');
    assert.equal(f.clients.runtimeName('m'), undefined);
    const b = await dial(f.url, f.token);
    hello(b, { protocol, host: 'b', services: [], runtime: 'Not A Name' });
    await framesOf(b).wait((x) => x.id === 1);
    assert.equal(f.clients.runtimeName('m'), undefined);
    b.close();
    await until(() => f.clients.status('m').state === 'offline', 'the second client is gone');
  } finally {
    f.close();
  }
});
test('a peer that sends a frame no client may send, with or without the right token, or drops a request for another path, does not bring the control plane down', async () => {
  const f = await clientsFixture(),
    port = Number(new URL(f.url).port);
  const upgrade = (p: string, token: string) =>
    [
      `GET ${p} HTTP/1.1`,
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      'Authorization: Bearer ' + token,
      '',
      '',
    ].join('\r\n');
  try {
    // A text frame without a mask, which a client must never send.
    for (const token of [f.token, 'wrong']) {
      const s = net.connect(port, '127.0.0.1'),
        closed = new Promise((r) => s.on('close', r));
      let got = '';
      s.on('data', (d) => {
        got += d.toString('latin1');
      });
      s.on('error', () => {});
      s.write(upgrade('/api/client', token));
      await until(() => got.startsWith('HTTP/1.1 101'), 'the upgrade');
      s.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
      await closed;
    }
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.write(upgrade('/api/other', f.token));
    s.resetAndDestroy();
    await later(100);
    const ws = await dial(f.url, f.token);
    await link<ClientApi, ControlApi>(ws, { ping: () => ({}) }).call('hello', {
      protocol,
      host: 'h',
      services: [],
      runtime: 'herdr',
      release: null,
      failedReleases: [],
    });
    assert.equal(f.clients.status('m').state, 'online');
    ws.close();
    await until(() => f.clients.status('m').state === 'offline', 'the client is offline');
  } finally {
    f.close();
  }
});
test('the control plane pings each client every heartbeat and drops one that does not answer within it; a machine is offline once its client is gone', async () => {
  const f = await clientsFixture({ heartbeatMs: 100 });
  try {
    const answering = await dial(f.url, f.token),
      result = await link<ClientApi, ControlApi>(answering, { ping: () => ({}) }).call('hello', {
        protocol,
        host: 'a',
        services: [],
        runtime: 'herdr',
        release: null,
        failedReleases: [],
      });
    assert.equal(result.heartbeatMs, 100);
    await later(450);
    assert.equal(f.clients.status('m').state, 'online');
    answering.close();
    await until(() => f.clients.status('m').state === 'offline', 'the closed client is offline');
    const mute = await dial(f.url, f.token),
      frames = framesOf(mute),
      closed = closeOf(mute);
    hello(mute, { protocol, host: 'b' });
    await frames.wait((x) => x.method === 'ping');
    assert.equal(f.clients.status('m').state, 'online');
    assert.equal((await closed)[0], 1006);
    await until(() => f.clients.status('m').state === 'offline', 'the mute client is offline');
    assert.deepEqual(
      f.store.data.logs.map((l) => l.message),
      [
        'machine-b：生成了新的客户端 token，旧 token 已失效',
        'machine-b 的客户端已连接（a）',
        'machine-b 的客户端已断开',
        'machine-b 的客户端已连接（b）',
        'machine-b 的客户端已断开',
      ],
    );
  } finally {
    f.close();
  }
});
test("a machine's client gets in with the token that the console generates and the state keeps only as a hash; the console shows it online with its host, refused with the reason of a version mismatch, or offline; a newer client of the machine replaces the older, which exits; a new token drops the client of the old one, which is refused from then on; the client reconnects after the control plane restarts, and removing the machine drops it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-server-')),
    state = path.join(dir, 'state'),
    port = await freePort(),
    clients: ClientProcess[] = [];
  fs.mkdirSync(state);
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-b', enabled: false }] }),
  );
  let server = await bridgeServer(state, port, { BRIDGE_URL: '' });
  // The clients of the machine run on this one host, where norn schedule finds the socket of the one that is in.
  const socket = path.join(dir, 'client.sock'),
    start = (config: string, env: Record<string, string> = { BRIDGE_CLIENT_SOCKET: socket }) => {
      const c = bridgeClient(config, env);
      clients.push(c);
      return c;
    },
    origin = `http://127.0.0.1:${port}`;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object): Promise<Answer> => {
      const r = await fetch(`${origin}/api/${p}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key },
        body: body && JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const machine = async () => (await api('state')).body.machines[0],
      online = async () => {
        const m = await machine();
        return m.client.state === 'online' && m;
      };
    let m = await machine();
    assert.equal(m.hasToken, false);
    assert.deepEqual(m.client, { state: 'offline' });
    assert.deepEqual(await api('machines/token', { id: 'gone' }), { status: 400, body: { error: '机器连接不存在' } });
    // The config holds the address that the console was reached at.
    const issued = await api('machines/token', { id: 'm' });
    assert.equal(issued.status, 200);
    assert.deepEqual(Object.keys(issued.body), ['config']);
    const { url, token } = JSON.parse(issued.body.config);
    assert.equal(url, `ws://127.0.0.1:${port}/api/client`);
    assert.match(token, /^[\w-]{43}$/);
    const saved = fs.readFileSync(path.join(state, 'state.json'), 'utf8');
    assert.ok(!saved.includes(token));
    assert.equal(JSON.parse(saved).machines[0].tokenHash, crypto.createHash('sha256').update(token).digest('hex'));
    m = await machine();
    assert.equal(m.hasToken, true);
    assert.equal('tokenHash' in m, false);
    // A client of another protocol version is refused, and the console shows why.
    const stale = await dial(url, token),
      staleClosed = closeOf(stale),
      mismatch = `版本不一致：控制面协议 ${protocol}，客户端协议 ${protocol + 1}`;
    hello(stale, { protocol: protocol + 1, host: 'old' });
    assert.deepEqual(await staleClosed, [closeCodes.version, mismatch]);
    assert.deepEqual((await machine()).client, { state: 'refused', error: mismatch, release: null });
    // The client with the token gets in; one with another token does not.
    const config = configFile(
        dir,
        'client.json',
        JSON.stringify({
          ...JSON.parse(issued.body.config),
          runtime: JSON.parse(fs.readFileSync(fakeRuntimeConfig(), 'utf8')).runtime,
        }),
      ),
      first = start(config);
    m = await until(online, 'the client is online');
    assert.equal(m.client.host, os.hostname());
    const wrong = start(configFile(dir, 'wrong.json', configText(origin, 'not-the-token')), {
      BRIDGE_CLIENT_SOCKET: path.join(dir, 'wrong.sock'),
    });
    await until(() => wrong.log.includes('（4001：token 无效）'), 'the wrong token is refused');
    wrong.kill();
    // A second client of the machine replaces the first, which stops; the socket is the second's, and it reaches the control plane, which
    // answers for the machine of its connection (disconnected from bridging).
    const second = start(config);
    assert.equal(await first.exited, 0);
    assert.match(first.log, /这台机器的另一个客户端已连接/);
    await until(() => second.log.includes('已连接控制面'), 'the second client is in');
    assert.equal((await machine()).client.state, 'online');
    assert.deepEqual(await schedule({ socket }, ['list']), {
      code: 1,
      out: '',
      err: 'norn schedule: Bridge 已断开机器 machine-b 的桥接\n',
    });
    // A new token drops the client of the old one, which is refused from then on.
    const renewed = JSON.parse((await api('machines/token', { id: 'm' })).body.config);
    assert.notEqual(renewed.token, token);
    await until(() => second.log.includes('（4001：token 已重新生成）'), 'the client of the old token is dropped');
    await until(() => second.log.includes('（4001：token 无效）'), 'the old token is refused');
    assert.deepEqual((await machine()).client, { state: 'offline' });
    second.kill();
    // The client of the new token gets in, and again after the control plane restarts.
    const third = start(configFile(dir, 'renewed.json', configText(origin, renewed.token)));
    await until(online, 'the client of the new token is online');
    await server.stop();
    server = await bridgeServer(state, port, { BRIDGE_URL: '' });
    await until(online, 'the client is back after the restart', 15000);
    await until(() => third.log.split('已连接控制面').length === 3, 'the client says it is connected again');
    // Removing the machine drops its client.
    assert.equal((await api('machines/remove', { id: 'm' })).status, 200);
    await until(() => third.log.includes('（4001：机器已移除）'), 'the client of the removed machine is dropped');
    const logs = (await api('state')).body.logs.filter((l: Log) => l.kind === '机器连接').map((l: Log) => l.message);
    for (const message of [
      `machine-b：客户端被拒绝，${mismatch}`,
      `machine-b 的客户端已连接（${os.hostname()}）`,
      `machine-b 的客户端已连接（${os.hostname()}），替换了之前的连接`,
      'machine-b：生成了新的客户端 token，旧 token 已失效',
      'machine-b 的客户端已断开',
    ])
      assert.ok(logs.includes(message), message);
  } finally {
    for (const c of clients) c.kill();
    await server.stop();
    removeDir(dir);
  }
});
test('a machine has been offline since its connection ended, or since the control plane started when no client came in yet, and not at all while its client is in', async () => {
  const clock = { at: 1000 },
    f = await clientsFixture({ now: () => clock.at });
  try {
    assert.equal(f.clients.offlineSince('m'), 1000, 'a client that never came in counts from the start');
    clock.at = 5000;
    const a = await dial(f.url, f.token);
    hello(a, { protocol, host: 'a', services: [] });
    await framesOf(a).wait((x) => x.id === 1);
    assert.equal(f.clients.offlineSince('m'), undefined);
    clock.at = 9000;
    a.close();
    await until(() => f.clients.status('m').state === 'offline', 'the client is gone');
    assert.equal(f.clients.offlineSince('m'), 9000);
  } finally {
    f.close();
  }
});
test('replacement ignores the previous connection’s late answer and close', async () => {
  const left: string[] = [];
  const f = await clientsFixture({ left: (id) => left.push(id) });
  try {
    const connect = async () => {
      const ws = await dial(f.url, f.token);
      const frames = framesOf(ws);
      hello(ws, { protocol, host: 'test' });
      return { ws, generation: (await frames.wait((x) => x.id === 1)).result.generation };
    };
    const first = await connect();
    const old = f.clients.live.get('m')!;
    const closed = closeOf(first.ws);
    let finish!: () => void;
    old.peer.call = () =>
      new Promise((resolve) => {
        finish = () => resolve({} as never);
      });
    const pending = f.clients.call(f.store.data.machines[0], 'retry', { process: 'old' });
    const current = await connect();
    assert.notEqual(current.generation, first.generation);
    assert.equal((await closed)[0], closeCodes.replaced);
    finish();
    await assert.rejects(pending, { code: 'disconnected', superseded: true });
    assert.deepEqual(left, []);
    assert.equal(f.clients.live.get('m')!.generation, current.generation);
    current.ws.close();
    await until(() => left.length > 0, 'current client left');
    assert.deepEqual(left, ['m']);
  } finally {
    f.close();
  }
});

test('accepted hellos persist the opted-in runtime and clear it on opt-out or a missing flag', async () => {
  const f = await clientsFixture();
  try {
    for (const flag of [true, false, true, undefined]) {
      const ws = await dial(f.url, f.token),
        frames = framesOf(ws);
      hello(ws, { protocol, runtime: 'demo', runtimeUpdate: true, runtimeUpdateEnabled: flag });
      await frames.wait((x) => x.id === 1);
      ws.close();
      await until(() => !f.clients.online('m'), 'client offline');
      const disk = JSON.parse(fs.readFileSync(path.join(f.store.dir, 'state.json'), 'utf8'));
      assert.equal(disk.machines[0].updateRuntime, flag ? 'demo' : undefined);
    }
  } finally {
    f.close();
  }
});
