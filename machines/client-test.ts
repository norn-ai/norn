import { fakeCaller, fakeRuntimeConfig } from '../testing/fake-runtime.ts';
import test from 'node:test';
import { runtimeErrorCodes } from './agent-runtime.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import type { WebSocket as WsSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { link, protocol, closeCodes } from './link.ts';
import type { ControlApi, Peer } from './link.ts';
import { sender, configText, serve, consoleUrl, readConfig } from './client.ts';
import { herdrSocket } from '../runtimes/herdr/relay.ts';
import { fakeHerdrApi } from '../runtimes/herdr/fake-herdr-api.ts';
import type { ClientApi } from './link.ts';
import {
  assert,
  bridgeClient,
  bridgeDir,
  clientEnv,
  type ClientProcess,
  clientsFixture,
  configFile,
  dial,
  type Json,
  later,
  loose,
  schedule,
  spawned,
  stopClients,
  until,
  removeDir,
} from '../testing/fixtures.ts';
// The frames that arrive on ws, parsed; wait(check) resolves to the first one that check accepts.
type Frames = Json[] & { wait: (check: (frame: Json) => unknown) => Promise<Json> };
function framesOf(ws: { addEventListener(type: 'message', listener: (e: { data: Json }) => void): void }): Frames {
  const frames: Json[] = [];
  ws.addEventListener('message', (e) => frames.push(JSON.parse(e.data)));
  return Object.assign(frames, {
    wait: (check: (frame: Json) => unknown) => until(() => frames.find(check), 'a frame'),
  });
}
// What norn schedule prints while the client of its machine is not connected to the control plane.
const notConnected =
  'norn schedule: 本机的 Bridge 客户端没有连上控制面：请稍后重试，一直这样时请所有者查看这台机器上客户端的日志\n';
test('BRIDGE_URL must be an http(s) origin; a trailing slash is dropped', () => {
  for (const [v, origin] of [
    ['http://bridge.example:8080/', 'http://bridge.example:8080'],
    ['https://bridge.example', 'https://bridge.example'],
    ['', ''],
    [undefined, ''],
  ])
    assert.equal(consoleUrl(v), origin);
  for (const v of [
    'http://bridge.example/admin',
    'http://bridge.example/?x=1',
    'http://bridge.example/#a',
    'ftp://bridge.example',
    'bridge.example:8080',
    'http://user:pw@bridge.example',
    'not a url',
  ])
    assert.throws(() => consoleUrl(v), /BRIDGE_URL/, v);
});
test('the client loads the owner channel module of its config, names the channel in its hello and answers the owner methods through it; without the entry it names none and answers channel_unconfigured', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const module = path.join(dir, 'channel.mjs');
  fs.writeFileSync(
    module,
    `export default (settings) => ({
      name: 'fake-chat',
      message: async () => ({}), chat: async () => ({}), reply: async () => ({}), image: async () => ({}), file: async () => ({}),
      send: async ({ text }) => ({ messageId: settings.prefix + text, at: 1, owner: 'o' }),
      ...(settings.docs && { docAccessAt: async () => ({ docs: [] }) }),
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const reply = (c: { ws: WsSocket }, h: { id: number }) =>
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
  const clients = [
    bridgeClient(
      configFile(
        dir,
        'client.json',
        JSON.stringify({ url, token: 't', ownerChannel: { module, settings: { prefix: 'sent:' } } }),
      ),
      { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
    ),
  ];
  try {
    const c = await until(() => connections[0], 'a connection'),
      h = await c.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(h.params, {
      protocol,
      host: os.hostname(),
      services: [],
      ownerChannel: 'fake-chat',
      runtime: 'herdr',
      runtimeUpdate: true,
      runtimeUpdateEnabled: false,
      release: null,
      failedReleases: [],
    });
    reply(c, h);
    c.ws.send(
      JSON.stringify({ id: 5, method: 'ownerSend', params: { chatId: 'c', clientId: 'k', text: 'hi', mentions: [] } }),
    );
    assert.deepEqual(await c.frames.wait((x) => x.id === 5 && !x.method), {
      id: 5,
      result: { messageId: 'sent:hi', at: 1, owner: 'o' },
    });
    clients.push(
      bridgeClient(configFile(dir, 'plain.json', JSON.stringify({ url, token: 't' })), {
        BRIDGE_CLIENT_SOCKET: path.join(dir, 'plain.sock'),
      }),
    );
    const plain = await until(() => connections[1], 'a second connection'),
      hp = await plain.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(hp.params, {
      protocol,
      host: os.hostname(),
      services: [],
      runtime: 'herdr',
      runtimeUpdate: true,
      runtimeUpdateEnabled: false,
      release: null,
      failedReleases: [],
    });
    reply(plain, hp);
    plain.ws.send(JSON.stringify({ id: 6, method: 'ownerChat', params: { chatId: 'c' } }));
    const refused = await plain.frames.wait((x) => x.id === 6 && !x.method);
    assert.equal(refused.error.code, 'channel_unconfigured');
    const settings = { prefix: '', docs: true };
    clients.push(
      bridgeClient(
        configFile(dir, 'docs.json', JSON.stringify({ url, token: 't', ownerChannel: { module, settings } })),
        { BRIDGE_CLIENT_SOCKET: path.join(dir, 'docs.sock') },
      ),
    );
    const docs = await until(() => connections[2], 'a third connection'),
      { params } = await docs.frames.wait((x) => x.method === 'hello');
    assert.deepEqual([params.ownerChannel, params.docAccessAt], ['fake-chat', true]);
  } finally {
    for (const client of clients) client.kill();
    wss.close();
    removeDir(dir);
  }
});
test('a client whose owner channel module cannot be loaded logs why and exits without connecting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-'));
  try {
    const config = configFile(
      dir,
      'client.json',
      JSON.stringify({
        url: 'ws://127.0.0.1:9/api/client',
        token: 't',
        ownerChannel: { module: path.join(dir, 'gone.mjs') },
      }),
    );
    const r = spawnSync(process.execPath, [path.join(bridgeDir, 'bin', 'bridge-client.ts')], {
      env: clientEnv({ BRIDGE_CLIENT_CONFIG: config, HOME: dir }),
      encoding: 'utf8',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /bridge-client: 没能加载所有者通道的模块 .*gone\.mjs：/);
  } finally {
    removeDir(dir);
  }
});
test('the client announces the names of the services of its config in its hello and answers callService for them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const service = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('auth=' + req.headers.authorization + ' url=' + req.url);
  });
  await new Promise<void>((r) => service.listen(0, '127.0.0.1', r));
  const config = JSON.stringify({
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`,
    token: 'machine-token',
    services: {
      notes: { url: `http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`, token: 'service-secret' },
    },
  });
  const client = bridgeClient(configFile(dir, 'client.json', config), {
    BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'),
  });
  try {
    const c = await until(() => connections[0], 'a connection'),
      h = await c.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(h.params, {
      protocol,
      host: os.hostname(),
      services: ['notes'],
      runtime: 'herdr',
      runtimeUpdate: true,
      runtimeUpdateEnabled: false,
      release: null,
      failedReleases: [],
    });
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    c.ws.send(
      JSON.stringify({
        id: 5,
        method: 'callService',
        params: { service: 'notes', method: 'GET', path: '/items', query: [['a', '1']] },
      }),
    );
    assert.deepEqual(await c.frames.wait((x) => x.id === 5 && !x.method), {
      id: 5,
      result: {
        status: 200,
        contentType: 'text/plain',
        encoding: 'text',
        body: 'auth=Bearer service-secret url=/v1/items?a=1',
      },
    });
    c.ws.send(JSON.stringify({ id: 6, method: 'callService', params: { service: 'wiki', method: 'GET', path: '/' } }));
    const refused = await c.frames.wait((x) => x.id === 6 && !x.method);
    assert.equal(refused.error.code, 'service_unknown');
    assert.ok(!JSON.stringify(refused).includes('service-secret'));
  } finally {
    client.kill();
    wss.close();
    service.close();
    removeDir(dir);
  }
});
test('the client dials the URL of its config with its token, says hello with its protocol and host, answers pings and refuses other methods; it reconnects after the control plane drops it or goes silent, logs why, ignores proxy variables and exits once another client of its machine replaces it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; req: http.IncomingMessage; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws, req) => connections.push({ ws, req, frames: framesOf(ws) }));
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      configText(`http://127.0.0.1:${(wss.address() as AddressInfo).port}`, 'machine-token'),
    ),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  const connection = (n: number) => until(() => connections[n], 'connection ' + (n + 1)),
    welcome = (c: (typeof connections)[number], h: Json, heartbeatMs: number) =>
      c.ws.send(
        JSON.stringify({
          id: h.id,
          result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs },
        }),
      );
  try {
    let c = await connection(0);
    assert.equal(c.req.url, '/api/client');
    assert.equal(c.req.headers.authorization, 'Bearer machine-token');
    let h = await c.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(h.params, {
      protocol,
      host: os.hostname(),
      services: [],
      runtime: 'herdr',
      runtimeUpdate: true,
      runtimeUpdateEnabled: false,
      release: null,
      failedReleases: [],
    });
    welcome(c, h, 60000);
    await until(() => client.log.includes('已连接控制面，机器「machine-b」'), 'the client says it is connected');
    c.ws.send(JSON.stringify({ id: 1, method: 'ping', params: {} }));
    c.ws.send(JSON.stringify({ id: 2, method: 'exec', params: { argv: ['id'] } }));
    assert.deepEqual(await c.frames.wait((x) => x.id === 1 && !x.method), { id: 1, result: {} });
    assert.deepEqual(await c.frames.wait((x) => x.id === 2 && !x.method), {
      id: 2,
      error: { message: '不支持的操作：exec', code: 'unknown_method' },
    });
    // Dropped with a reason, it dials again a second later.
    c.ws.close(closeCodes.token, 'token 已重新生成');
    c = await connection(1);
    h = await c.frames.wait((x) => x.method === 'hello');
    welcome(c, h, 100);
    // Nothing from the control plane for three heartbeats: it gives up on the connection and dials again.
    c = await connection(2);
    h = await c.frames.wait((x) => x.method === 'hello');
    welcome(c, h, 60000);
    assert.match(client.log, /与控制面的连接断开（4001：token 已重新生成），1 秒后重连/);
    assert.match(client.log, /控制面 0\.3 秒没有消息，1 秒后重连/);
    c.ws.close(closeCodes.replaced, '这台机器的另一个客户端已连接');
    assert.equal(await client.exited, 0);
    assert.match(client.log, /与控制面的连接断开（4004：这台机器的另一个客户端已连接），不再重连/);
    assert.equal(connections.length, 3);
  } finally {
    client.kill();
    wss.close();
    removeDir(dir);
  }
});
test("the client registers as the relay of its machine's Herdr, at the socket of the session that its hello names under the XDG_CONFIG_HOME of its login shell, again after Herdr ends that connection, and under the new name once the control plane drops it for a rename; it runs the requests of other machines on that Herdr", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-relay-client-')),
    home = path.join(dir, 'home'),
    env = { HOME: home, XDG_CONFIG_HOME: path.join(dir, 'config') };
  fs.mkdirSync(home);
  const f = await clientsFixture(),
    herdr = await fakeHerdrApi(herdrSocket('default', env));
  const client = bridgeClient(configFile(dir, 'client.json', JSON.stringify({ url: f.url, token: f.token })), {
    ...env,
    BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock'),
  });
  try {
    await until(() => herdr.relay, 'the client registers as relay');
    assert.deepEqual(herdr.registrations, ['machine-b']);
    // A live handoff of Herdr ends the connection; the client registers again.
    herdr.dropRelay();
    await until(() => herdr.registrations.length === 2 && herdr.relay, 'the client registers again');
    const m = f.store.data.machines[0],
      request = { id: 'cli:agent:get', method: 'agent.get', params: { target: 'reviewer' } };
    assert.deepEqual(await f.clients.call(m, 'runRequest', { request }), {
      response: { id: 'cli:agent:get', result: { type: 'ok' } },
    });
    assert.deepEqual(herdr.requests, [request]);
    // A rename, as saving the machine in the console does it.
    m.name = 'cpu3';
    f.clients.drop(m.id, '机器的名称已修改', closeCodes.changed);
    await until(() => herdr.registrations.at(-1) === 'cpu3' && herdr.relay, 'the client registers as cpu3');
    assert.match(client.log, /与控制面的连接断开（4006：机器的名称已修改），1 秒后重连/);
    assert.deepEqual(herdr.registrations, ['machine-b', 'machine-b', 'cpu3']);
  } finally {
    client.kill();
    await until(() => f.clients.status('m').state !== 'online', 'the client is gone');
    await herdr.close();
    f.close();
    removeDir(dir);
  }
});
test("the client does not start without a config file it can use or with Node's proxy support turned on; the config the console hands out points at the client endpoint of the control plane", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-'));
  try {
    assert.deepEqual(JSON.parse(configText('http://bridge.example:8080', 't')), {
      url: 'ws://bridge.example:8080/api/client',
      token: 't',
    });
    assert.deepEqual(JSON.parse(configText('https://bridge.example', 't')), {
      url: 'wss://bridge.example/api/client',
      token: 't',
    });
    const run = (env: Record<string, string>) => {
      const r = spawnSync(process.execPath, [path.join(bridgeDir, 'bin', 'bridge-client.ts')], {
        env: clientEnv(env),
        encoding: 'utf8',
        timeout: 5000,
      });
      return [r.status, r.stderr] as const;
    };
    const good = configFile(dir, 'good.json', configText('http://127.0.0.1:9', 't'));
    for (const [env, error] of [
      [{ BRIDGE_CLIENT_CONFIG: path.join(dir, 'none.json') }, `读不到配置文件 ${path.join(dir, 'none.json')}`],
      [{ XDG_CONFIG_HOME: dir }, `读不到配置文件 ${path.join(dir, 'herdr-bridge', 'client.json')}`],
      [
        { BRIDGE_CLIENT_CONFIG: configFile(dir, 'open.json', configText('http://127.0.0.1:9', 't'), 0o644) },
        '权限是 644，其他用户也能读到 token，改成 600',
      ],
      [{ BRIDGE_CLIENT_CONFIG: configFile(dir, 'text.json', 'url=ws://x') }, '不是有效的 JSON'],
      [
        {
          BRIDGE_CLIENT_CONFIG: configFile(
            dir,
            'http.json',
            JSON.stringify({ url: 'http://127.0.0.1:9/api/client', token: 't' }),
          ),
        },
        'url 必须是 ws:// 或 wss:// 开头的控制面地址',
      ],
      [
        {
          BRIDGE_CLIENT_CONFIG: configFile(
            dir,
            'empty.json',
            JSON.stringify({ url: 'ws://127.0.0.1:9/api/client', token: '' }),
          ),
        },
        '缺少 token',
      ],
      [{ BRIDGE_CLIENT_CONFIG: good, NODE_USE_ENV_PROXY: '1' }, 'NODE_USE_ENV_PROXY'],
      [{ BRIDGE_CLIENT_CONFIG: good, NODE_OPTIONS: '--use-env-proxy' }, '--use-env-proxy'],
    ] satisfies [Record<string, string>, string][]) {
      const [status, stderr] = run(env);
      assert.equal(status, 1, stderr);
      assert.ok(stderr.startsWith('bridge-client: ') && stderr.includes(error), stderr);
    }
  } finally {
    removeDir(dir);
  }
});
test('the client finds its runtime in its config file as runtime: a module, settings or both; a config without it has none, and the old herdr key is refused with where to move it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    machine = { url: 'ws://127.0.0.1:9/api/client', token: 't' },
    file = path.join(dir, 'client.json'),
    read = (more: object) => readConfig(configFile(dir, 'client.json', JSON.stringify({ ...machine, ...more })));
  try {
    assert.equal(readConfig(configFile(dir, 'plain.json', JSON.stringify(machine))).runtime, undefined);
    assert.deepEqual(read({ runtime: { settings: { bin: '/opt/herdr', session: 'work' } } }).runtime, {
      settings: { bin: '/opt/herdr', session: 'work' },
    });
    assert.deepEqual(read({ runtime: { module: '~/runtime.ts', settings: { a: 1 } } }).runtime, {
      module: '~/runtime.ts',
      settings: { a: 1 },
    });
    assert.throws(() => read({ runtime: { module: 'runtime.ts' } }), {
      message: `配置文件 ${file} 的 runtime.module 必须是模块文件的绝对路径或 ~/ 开头的路径`,
    });
    assert.throws(() => read({ runtime: { settings: [] } }), {
      message: `配置文件 ${file} 的 runtime.settings 必须是对象`,
    });
    assert.throws(() => read({ herdr: '/opt/herdr/bin/herdr' }), {
      message: `配置文件 ${file} 的 herdr 已经不用了：把它移到 runtime.settings.bin，写成 "runtime": {"settings": {"bin": "/opt/herdr/bin/herdr"}}`,
    });
  } finally {
    removeDir(dir);
  }
});
test('the client loads the runtime module of its config, names the runtime in its hello, answers the runtime methods through it with its error codes, and joins the agent network of the module under the name that each hello gives', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const joins = path.join(dir, 'joins');
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `import fs from 'node:fs';
    const refuse = async () => { throw Object.assign(Error('no such agent'), { code: 'agent_not_found' }); };
    export default (settings) => ({
      name: 'fake-runtime',
 fields:['FAKE_AGENT'],open:async({changed})=>({
 retry:refuse,cancel:refuse,start:async p=>({process:settings.prefix+p.title}),attach:refuse,processes:async()=>[],head:()=>'s:0',acknowledge(){},
 events:refuse,latestReply:refuse,caller:async env=>{fs.writeFileSync(settings.joins+'.caller',JSON.stringify(env)); throw Error('caller refused')},answer:refuse,interrupt:async(process)=>{
 if(process==='freeze'){changed('unreachable',30021);return}
 if(process==='slow'){changed();await new Promise(r=>setTimeout(r,60));return}
 throw Object.assign(Error('fixture '+process),{code:process})
},deliver:refuse,close:refuse,detach:refuse,stop:refuse}),
      network: {
        join: (machine, center) => fs.appendFileSync(settings.joins, machine + ':' + (center() === null) + '\\n'),
        leave() {},
        run: async ({ request }) => ({ echoed: request }),
        deliver: async () => { throw Object.assign(Error('no herdr'), { code: 'runtime_unreachable' }); },
        agents: async () => [{ id: 'listed' }],
      },
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      JSON.stringify({ url, token: 't', runtime: { module, settings: { prefix: 'agent-', joins } } }),
    ),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  // The socket response and stderr are independent. Wait for every log byte before asserting secrecy.
  const drained = new Promise<void>((resolve) => client.once('close', () => resolve()));
  try {
    const c = await until(() => connections[0], 'a connection'),
      h = await c.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(h.params, {
      protocol,
      host: os.hostname(),
      services: [],
      runtime: 'fake-runtime',
      release: null,
      failedReleases: [],
    });
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    await until(() => fs.existsSync(joins), 'the runtime joins the network');
    assert.equal(fs.readFileSync(joins, 'utf8'), 'machine-b:false\n');
    const ask = async (id: number, method: string, params: object) => {
      c.ws.send(JSON.stringify({ id, method, params }));
      return c.frames.wait((x) => x.id === id && !x.method);
    };
    const first = await c.frames.wait((x) => x.method === 'runtimeStatus');
    c.ws.send(JSON.stringify({ id: first.id, result: {} }));
    await assert.rejects(
      sender('tasks')(
        path.join(dir, 'client.sock'),
        'agents',
        {},
        { optional: true, env: { FAKE_AGENT: 'declared', SECRET: 'private-marker' } },
      ),
      /caller refused/,
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(joins + '.caller', 'utf8')), { FAKE_AGENT: 'declared' });
    let pushed = 0;
    c.ws.on('message', (data) => {
      if (JSON.parse(String(data)).method === 'runtimeStatus') pushed++;
    });
    const spec = { kind: 'claude', cwd: '/tmp', title: 'review' };
    assert.deepEqual(await ask(5, 'start', { spec, operationId: 'op' }), {
      id: 5,
      result: { process: 'agent-review' },
    });
    assert.deepEqual(await ask(6, 'processes', {}), { id: 6, result: { agents: [], head: 's:0' } });
    assert.deepEqual(await ask(7, 'attach', { ref: 'a1', operationId: 'attach' }), {
      id: 7,
      error: { message: 'no such agent', code: 'agent_not_found' },
    });
    assert.deepEqual(await ask(11, 'interrupt', { process: 'slow', timeoutMs: 2000 }), { id: 11, result: {} });
    assert.equal(pushed, 0);
    await ask(51, 'interrupt', { process: 'freeze' });
    const outage = await c.frames.wait((x) => x.method === 'runtimeStatus' && x.params.error === 'unreachable');
    // The outage that the runtime reported 30021 ms long has gone on while the client sent it, by a few milliseconds on a busy machine.
    assert.ok(
      outage.params.unavailableMs >= 30021 && outage.params.unavailableMs < 31021,
      String(outage.params.unavailableMs),
    );
    c.ws.send(JSON.stringify({ id: outage.id, result: {} }));
    for (const [i, code] of runtimeErrorCodes.entries()) {
      const id = 12 + i;
      assert.deepEqual(await ask(id, 'interrupt', { process: code }), {
        id,
        error: { code, message: 'fixture ' + code },
      });
    }
    const request = { id: 'r', method: 'agent.get', params: {} };
    assert.deepEqual(await ask(8, 'runRequest', { request }), {
      id: 8,
      result: { response: { echoed: request } },
    });
    assert.deepEqual(
      await ask(9, 'deliverNotice', { notice: { pane_id: 'w1:p1', agent: 'claude', call_id: 1, text: 't' } }),
      { id: 9, error: { message: 'no herdr', code: 'runtime_unreachable' } },
    );
    assert.deepEqual(await ask(10, 'networkAgents', {}), { id: 10, result: { agents: [{ id: 'listed' }] } });
  } finally {
    client.kill();
    await drained;
    wss.close();
    removeDir(dir);
    assert.doesNotMatch(client.log, /private-marker|declared/);
  }
});
test('a client whose runtime module cannot be loaded, or whose config still has the herdr key, logs why and exits without connecting', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-'));
  try {
    const exits = (runtime: object) => {
      const config = configFile(
        dir,
        'client.json',
        JSON.stringify({ url: 'ws://127.0.0.1:9/api/client', token: 't', ...runtime }),
      );
      return spawnSync(process.execPath, [path.join(bridgeDir, 'bin', 'bridge-client.ts')], {
        env: clientEnv({ BRIDGE_CLIENT_CONFIG: config, HOME: dir }),
        encoding: 'utf8',
      });
    };
    const gone = exits({ runtime: { module: path.join(dir, 'gone.mjs') } });
    assert.equal(gone.status, 1, gone.stderr);
    assert.match(gone.stderr, /bridge-client: 没能加载运行时的模块 .*gone\.mjs：/);
    const badSettings = exits({ runtime: { settings: { session: 'a b' } } });
    assert.equal(badSettings.status, 1, badSettings.stderr);
    assert.match(badSettings.stderr, /没能加载运行时的模块 （自带的 herdr）：herdr 运行时的 settings.session/);
    const old = exits({ herdr: '/opt/herdr' });
    assert.equal(old.status, 1, old.stderr);
    assert.match(old.stderr, /bridge-client: 配置文件 .* 的 herdr 已经不用了：把它移到 runtime\.settings\.bin/);
  } finally {
    removeDir(dir);
  }
});
test('the client finds its owner channel in its config file as ownerChannel: the module and the settings it takes; a config without it has none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    machine = { url: 'ws://127.0.0.1:9/api/client', token: 't' },
    file = path.join(dir, 'client.json'),
    read = (ownerChannel: unknown) =>
      readConfig(configFile(dir, 'client.json', JSON.stringify({ ...machine, ownerChannel })));
  try {
    assert.equal(readConfig(configFile(dir, 'plain.json', JSON.stringify(machine))).ownerChannel, undefined);
    assert.deepEqual(read({ module: '/srv/channel.ts', settings: { token: 'x' } }).ownerChannel, {
      module: '/srv/channel.ts',
      settings: { token: 'x' },
    });
    assert.deepEqual(read({ module: '~/channel.ts' }).ownerChannel, { module: '~/channel.ts', settings: {} });
    assert.throws(() => read('channel.ts'), {
      message: `配置文件 ${file} 的 ownerChannel 必须是 {"module": 模块文件的路径, "settings": {…}}`,
    });
    assert.throws(() => read({ module: 'channel.ts' }), {
      message: `配置文件 ${file} 的 ownerChannel.module 必须是模块文件的绝对路径或 ~/ 开头的路径`,
    });
  } finally {
    removeDir(dir);
  }
});
test('bridge-client --help and -h print its usage and exit 0 without reading the config file or connecting to the control plane; any other argument is a usage error on exit 2, also without connecting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: WsSocket[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push(ws));
  // The config points at a server that is actually listening, so that a client which ignored --help and dialed it anyway would show up
  // in connections: the point of this test is that it never does.
  const config = configFile(
    dir,
    'client.json',
    configText(`http://127.0.0.1:${(wss.address() as AddressInfo).port}`, 't'),
  );
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(bridgeDir, 'bin', 'bridge-client.ts'), ...args], {
      env: clientEnv({ BRIDGE_CLIENT_CONFIG: config, HOME: dir }),
      encoding: 'utf8',
      timeout: 5000,
    });
  try {
    for (const flag of ['--help', '-h']) {
      const r = run([flag]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stderr, '');
      assert.match(r.stdout, /^用法：/);
      assert.match(r.stdout, /BRIDGE_CLIENT_CONFIG/);
      assert.match(r.stdout, /BRIDGE_CLIENT_SOCKET/);
      assert.match(r.stdout, /替换/);
    }
    const bad = run(['--bogus']);
    assert.equal(bad.status, 2, bad.stdout);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /^bridge-client: /);
    assert.match(bad.stderr, /用法：/);
  } finally {
    // Nothing ever dialed wss, not even the real client would have taken this long to say hello.
    assert.equal(connections.length, 0);
    wss.close();
    removeDir(dir);
  }
});
test("the client and norn run on Node alone: bin/bridge-client.ts, bin/norn.ts and everything they import, including the agent commands that norn dispatches to (task, message, schedule, skill, knowledge and call) through its dynamic import, load only Node's built-in modules and each other, never a package", () => {
  // Node erases the type-only imports of a .ts file, which load nothing. A dynamic import('...') counts here as an import of its
  // target too, since norn-command.ts reaches each agent command that way (see Deps.commands in norn-command.ts): a machine without
  // node_modules must still be able to run every one of these commands, not only norn update and norn client update.
  const imports = (bin: string) => {
    const seen = new Set<string>(),
      visit = (file: string) => {
        if (seen.has(file)) return;
        seen.add(file);
        for (const [, spec] of fs
          .readFileSync(file, 'utf8')
          .matchAll(/(?:^import\b(?!\s+type\b)[^'"]*?|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm)) {
          if (spec.startsWith('node:')) continue;
          // The image compression loads its two plain JavaScript libraries on first use, so that a client without node_modules still runs.
          if (file.endsWith('machines/compress-image.ts') && ['pngjs', 'jpeg-js'].includes(spec)) continue;
          assert.ok(/^\.\.?\//.test(spec), `${path.relative(bridgeDir, file)} imports ${spec}`);
          visit(path.resolve(path.dirname(file), spec));
        }
      };
    visit(path.join(bridgeDir, 'bin', bin));
    return [...seen].map((f) => path.relative(bridgeDir, f)).sort();
  };
  const client = [
      'machines/client.ts',
      'machines/agent-hooks.ts',
      'machines/command-watch.ts',
      'runtimes/herdr/command-hook.ts',
      'runtimes/herdr/launch.ts',
      'runtimes/herdr/durable-runtime.ts',
      'runtimes/herdr/runtime-store.ts',
      'runtimes/herdr/admission.ts',
      'runtimes/herdr/journal.ts',
      'store/core.ts',
      'machines/agent-runtime.ts',
      'machines/link.ts',
      'machines/machine-tools.ts',
      'machines/machine.ts',
      'machines/compress-image.ts',
      'machines/read-image.ts',
      'machines/owner-channel-client.ts',
      'machines/repos.ts',
      'machines/runtime-client.ts',
      'runtimes/herdr/terminal.ts',
      'releases/follow.ts',
      'releases/launcher.mts',
      'releases/norn-wrapper.ts',
      'releases/release.ts',
      'runtimes/herdr/herdr.ts',
      'runtimes/herdr/platform.ts',
      'runtimes/herdr/update.ts',
      'runtimes/herdr/mapping.ts',
      'runtimes/herdr/program.ts',
      'runtimes/herdr/relay.ts',
      'machines/services.ts',
      'machines/contracts.ts',
      'machines/transcript.ts',
      'machines/workspace.ts',
    ],
    sorted = (files: string[]) => [...files, ...client].sort();
  assert.deepEqual(imports('bridge-client.ts'), sorted(['bin/bridge-client.ts']));
  assert.deepEqual(
    imports('norn.ts'),
    sorted([
      'bin/norn.ts',
      'releases/norn-command.ts',
      'tasks/task-command.ts',
      'tasks/waiting-lines.ts',
      'machines/command-agent.ts',
      'messages/message-command.ts',
      'feishu/outbound-cards.ts',
      'feishu/request-cards.ts',
      'sessions/requests.ts',
      'feishu/message-cards.ts',
      'feishu/card-text.ts',
      'schedules/schedule-command.ts',
      'schedules/cron.ts',
      'schedules/names.ts',
      'skill-platform/skill-command.ts',
      'goals/command.ts',
      'goals/values.ts',
      'settings/command.ts',
      'settings/definitions.ts',
      'knowledge/command.ts',
      'machines/service-command.ts',
      'releases/state-dir.ts',
    ]),
  );
});
test('the client answers norn schedule and norn skill on its socket, 0600 in a directory 0700 that it creates and in place of a socket left by an earlier client: POST /schedules/<op> and /skills/<op> with a JSON body go to the control plane as the requests schedules and skills {op, body} with 60 seconds to answer; it answers 200 with the result, 400 with what the control plane refused or when it did not answer in time, 503 while the client is not connected, and 404 for anything else', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    socket = path.join(dir, 'state', 'herdr-bridge', 'client.sock'),
    stale = path.join(dir, 'stale.sock'),
    calls: unknown[][] = [];
  let peer: Peer<ControlApi> | null = null,
    answer: () => unknown;
  const server = await serve(socket, () => peer, fakeCaller);
  const raw = (method: string, p: string, body: string) =>
    new Promise<[number | undefined, Json]>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: socket,
          method,
          path: p,
          headers: {
            'x-norn-locator': Buffer.from(JSON.stringify({ env: { FAKE_AGENT: 'w1:p1' } })).toString('base64'),
          },
          agent: false,
        },
        (res) => {
          let s = '';
          res.on('data', (d) => {
            s += d;
          });
          res.on('end', () => resolve([res.statusCode, JSON.parse(s)]));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  try {
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
    // A socket that an earlier client left when it ended.
    execFileSync(process.execPath, [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(stale)},()=>process.exit(0))`,
    ]);
    assert.ok(fs.existsSync(stale));
    const replaced = await serve(stale, () => null);
    assert.deepEqual(await schedule({ socket: stale }, ['list']), { code: 1, out: '', err: notConnected });
    replaced.close();
    assert.deepEqual(await schedule({ socket }, ['list']), { code: 1, out: '', err: notConnected });
    assert.equal((await raw('POST', '/schedules/list', '{}'))[0], 503);
    peer = {
      call: loose<Peer<ControlApi>['call']>(async (...args) => {
        calls.push(args);
        return answer();
      }),
    };
    answer = () => ({ binding: { id: 'b', name: '助手' }, topicId: 't', schedules: [] });
    assert.deepEqual(await schedule({ socket }, ['list', '--json']), {
      code: 0,
      out: JSON.stringify(answer(), null, 2) + '\n',
      err: '',
    });
    assert.deepEqual(calls, [
      ['schedules', { op: 'list', body: {}, caller: { agent: 'w1:p1' } }, { timeoutMs: 60000 }],
    ]);
    assert.deepEqual(await raw('POST', '/skills/read', '{"name":"alpha"}'), [200, answer()]);
    assert.deepEqual(calls.at(-1), ['skills', { op: 'read', body: { name: 'alpha' } }, { timeoutMs: 60000 }]);
    answer = () => {
      throw Object.assign(Error('定时任务不存在'), { code: 'x' });
    };
    assert.deepEqual(await schedule({ socket }, ['pause', 'x']), {
      code: 1,
      out: '',
      err: 'norn schedule: 定时任务不存在\n',
    });
    answer = () => {
      throw Object.assign(Error('请求超时：schedules'), { timedOut: true });
    };
    assert.deepEqual(await schedule({ socket }, ['list']), {
      code: 1,
      out: '',
      err: 'norn schedule: 控制面 60 秒内没有回答\n',
    });
    for (const [method, p] of [
      ['GET', '/schedules/list'],
      ['POST', '/schedules/'],
      ['POST', '/schedules/LIST'],
      ['POST', '/run'],
      ['POST', '/schedules/list/x'],
      ['GET', '/skills/list'],
      ['POST', '/skills/'],
      ['POST', '/skill/list'],
      ['POST', '/skills/list/x'],
    ])
      assert.deepEqual(await raw(method, p, '{}'), [404, { error: '接口不存在' }], method + ' ' + p);
    assert.deepEqual(await raw('POST', '/schedules/list', 'not json'), [400, { error: '请求内容不是 JSON' }]);
    assert.deepEqual(await raw('POST', '/schedules/list', 'x'.repeat(100001)), [400, { error: '请求内容过大' }]);
    // norn message carries up to 50 MiB of images and files as base64, so its requests may be larger than the others, up to their own limit.
    answer = () => ({ ok: true });
    assert.deepEqual(await raw('POST', '/messages/reply', JSON.stringify({ data: 'x'.repeat(70 * 1024 * 1024) })), [
      200,
      { ok: true },
    ]);
    assert.equal((calls.pop() as [string, { body: { data: string } }])[1].body.data.length, 70 * 1024 * 1024);
    assert.deepEqual(await raw('POST', '/messages/reply', 'x'.repeat(72 * 1024 * 1024 + 1)), [
      400,
      { error: '请求内容过大' },
    ]);
    assert.equal(calls.length, 4);
    // A body that arrives in pieces, one of them ending inside a character, is read as the text it is.
    answer = () => ({});
    const text = Buffer.from(JSON.stringify({ task: '定时任务' }));
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: socket,
          method: 'POST',
          path: '/schedules/add',
          headers: {
            'x-norn-locator': Buffer.from(JSON.stringify({ env: { FAKE_AGENT: 'w1:p1' } })).toString('base64'),
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        },
      );
      req.on('error', reject);
      req.write(text.subarray(0, 10));
      setTimeout(() => req.end(text.subarray(10)), 50);
    });
    assert.deepEqual(calls.at(-1)![1], { op: 'add', caller: { agent: 'w1:p1' }, body: { task: '定时任务' } });
  } finally {
    server.close();
    removeDir(dir);
  }
});
test('a client passes norn schedule on over its connection, and the control plane answers it for the machine of that connection: the clients of two machines each reach their own, what the control plane refuses comes back as it is, a connection must say hello first, and a client that is not connected says so', async () => {
  const seen: unknown[] = [],
    f = await clientsFixture({
      methods: {
        schedules: (m, params) => {
          seen.push([m.id, params]);
          if ((params.body as { id?: string }).id === 'gone') throw Error('定时任务不存在');
          return { binding: { id: 'b', name: m.name }, topicId: 't', schedules: [] };
        },
      },
    });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    started: ClientProcess[] = [];
  const start = (name: string, token: string) => {
    const socket = path.join(dir, name + '.sock');
    started.push(
      bridgeClient(
        configFile(
          dir,
          name + '.json',
          JSON.stringify({
            runtime: JSON.parse(fs.readFileSync(fakeRuntimeConfig(), 'utf8')).runtime,
            url: f.url,
            token,
          }),
        ),
        {
          BRIDGE_CLIENT_SOCKET: socket,
        },
      ),
    );
    return { socket };
  };
  try {
    const raw = await dial(f.url, f.token);
    await assert.rejects(
      link<ClientApi, ControlApi>(raw, {}).call('schedules', { op: 'list', body: {} }),
      /客户端还没有完成握手/,
    );
    raw.close();
    const m2 = { id: 'm2', name: 'machine-a', enabled: true };
    f.store.data.machines.push(m2);
    const a = start('a', f.token),
      b = start('b', f.clients.issue(m2)),
      wrong = start('wrong', 'not-the-token');
    // A client opens its socket while it connects, so being online does not mean that its socket is there yet.
    await until(
      () =>
        ['m', 'm2'].every((id) => f.clients.status(id).state === 'online') &&
        [a, b, wrong].every((c) => fs.existsSync(c.socket)),
      'both clients are online and all three have their sockets',
    );
    const listed = (name: string) => ({
      code: 0,
      out: JSON.stringify({ binding: { id: 'b', name }, topicId: 't', schedules: [] }, null, 2) + '\n',
      err: '',
    });
    assert.deepEqual(await schedule(a, ['list', '--json']), listed('machine-b'));
    assert.deepEqual(await schedule(b, ['list', '--json']), listed('machine-a'));
    assert.deepEqual(await schedule(b, ['pause', 'gone']), {
      code: 1,
      out: '',
      err: 'norn schedule: 定时任务不存在\n',
    });
    assert.deepEqual(await schedule(wrong, ['list']), { code: 1, out: '', err: notConnected });
    assert.deepEqual(seen, [
      ['m', { op: 'list', caller: { agent: 'w1:p1' }, body: {} }],
      ['m2', { op: 'list', caller: { agent: 'w1:p1' }, body: {} }],
      ['m2', { op: 'pause', caller: { agent: 'w1:p1' }, body: { id: 'gone' } }],
    ]);
  } finally {
    await stopClients(f, started);
    removeDir(dir);
  }
});
test('without BRIDGE_CLIENT_SOCKET the client and norn schedule find the socket from the home directory alone, so that the service and the panes of Herdr agree whatever XDG_RUNTIME_DIR or XDG_STATE_HOME each has; a client that cannot open its socket logs why and stays connected', async () => {
  const f = await clientsFixture({
      methods: { schedules: (m) => ({ binding: { id: 'b', name: m.name }, topicId: 't', schedules: [] }) },
    }),
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-home-')),
    started = [];
  const config = configFile(
      dir,
      'client.json',
      JSON.stringify({
        runtime: JSON.parse(fs.readFileSync(fakeRuntimeConfig(), 'utf8')).runtime,
        url: f.url,
        token: f.token,
      }),
    ),
    socket = path.join(dir, '.local', 'state', 'herdr-bridge', 'client.sock');
  try {
    const first = bridgeClient(config, {
      HOME: dir,
      XDG_RUNTIME_DIR: path.join(dir, 'run-service'),
      XDG_STATE_HOME: path.join(dir, 'state-service'),
    });
    started.push(first);
    await until(
      () => f.clients.status('m').state === 'online' && fs.existsSync(socket),
      'the client is online with its socket',
    );
    const r = await spawned(
      process.execPath,
      [path.join(bridgeDir, 'bin', 'norn.ts'), 'schedule', 'list'],
      clientEnv({
        HOME: dir,
        XDG_RUNTIME_DIR: path.join(dir, 'run-pane'),
        XDG_STATE_HOME: path.join(dir, 'state-pane'),
        BRIDGE_CLIENT_CONFIG: config,
        FAKE_AGENT: 'w1:p1',
      }),
    );
    assert.deepEqual(r, { status: 0, stdout: '绑定「machine-b」上没有定时任务。\n', stderr: '' });
    first.kill();
    await first.exited;
    await until(() => f.clients.status('m').state === 'offline', 'the first client is gone');
    const long = path.join(dir, 's'.repeat(120), 'client.sock'),
      second = bridgeClient(config, { BRIDGE_CLIENT_SOCKET: long });
    started.push(second);
    await until(() => f.clients.status('m').state === 'online', 'the second client is online');
    // The control plane counts the client online once it answers the hello, which races with the client failing to open its socket and
    // with its stderr reaching this process: the line is waited for, and the client is still online after it.
    await until(
      () =>
        second.log.includes(
          `bridge-client: 没能打开 norn schedule、norn skill、norn message、norn task、norn goal、norn setting、norn call 和 norn knowledge 用的 socket ${long}：`,
        ),
      'the second client logs why it has no socket',
    );
    assert.equal(f.clients.status('m').state, 'online');
  } finally {
    await stopClients(f, started);
    removeDir(dir);
  }
});

test('socket rejects missing or failed locators and never trusts a supplied caller', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loc-')),
    socket = path.join(dir, 's');
  const sent: any[] = [];
  const peer = {
    call: async (_: string, p: any) => {
      sent.push(p);
      return true;
    },
  } as unknown as Peer<ControlApi>;
  const server = await serve(
    socket,
    () => peer,
    async ({ ref, env }) => {
      if (env.HERDR_PANE_ID === 'error') throw Error('resolve failed');
      if (env.HERDR_PANE_ID === 'hang') await new Promise((resolve) => setTimeout(resolve, 150));
      if (env.HERDR_PANE_ID === 'shell') return { reason: 'shell' };
      return { process: 'real' };
    },
    { resolveMs: 40 },
  );
  t.after(() => {
    server.close();
    removeDir(dir);
  });
  const send = (op: string, loc?: object) =>
    new Promise<any>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: socket,
          method: 'POST',
          path: '/tasks/' + op,
          headers: loc
            ? { 'x-norn-locator': 'malformed' in loc ? '!' : Buffer.from(JSON.stringify(loc)).toString('base64') }
            : {},
          agent: false,
        },
        (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve(JSON.parse(body)));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ caller: { process: 'forged' }, process: 'forged' }));
    });
  assert.match((await send('agents')).error, /缺少调用方/);
  assert.match((await send('history', { malformed: true })).error, /无效/);
  assert.match((await send('history', { env: { HERDR_PANE_ID: 'error' }, optional: true })).error, /resolve failed/);
  assert.match((await send('agents', { env: [] })).error, /无效/);
  assert.match((await send('bind', { env: { HERDR_PANE_ID: 'shell' }, optional: true })).error, /shell/);
  assert.equal(sent.length, 0);
  await send('agents', { env: {}, caller: { process: 'forged' } });
  assert.deepEqual(sent[0].caller, { process: 'real' });
  assert.equal(await send('history', { env: { HERDR_PANE_ID: 'shell' }, optional: true }), true);
  assert.match((await send('agents', { env: { HERDR_PANE_ID: 'hang' }, optional: true })).error, /超时/);
  assert.equal(sent.length, 2);
});

test('client rejects an incomplete runtime at open before publishing a snapshot', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const joins = path.join(dir, 'joins');
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `export default () => ({name:'fake-runtime',fields:[],open:async()=>({start(){},cancel(){},attach(){},deliver(){},answer(){},processes:async()=>[],head:()=>'s:0'})})`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      JSON.stringify({ url, token: 't', runtime: { module, settings: { prefix: 'agent-', joins } } }),
    ),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  try {
    const c = await until(() => connections[0], 'a connection'),
      h = await c.frames.wait((x) => x.method === 'hello');
    assert.deepEqual(h.params, {
      protocol,
      host: os.hostname(),
      services: [],
      runtime: 'fake-runtime',
      release: null,
      failedReleases: [],
    });
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    const frame = await c.frames.wait((x) => x.method === 'runtimeStatus');
    assert.match(frame.params.error, /缺少 retry/);
    assert.equal(frame.params.agents, undefined);
  } finally {
    client.kill();
    await client.exited;
    wss.close();
    removeDir(dir);
  }
});
// The runtime itself decides whether its agents are out of reach and says so through changed (see DurableRuntime.troubled): a listing of
// the agents that fails, as one does while herdr answers slowly, only makes the snapshot wait, and the control plane hears no outage.
test('a failed listing of the agents makes the snapshot wait and reports no outage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const failing = path.join(dir, 'failing');
  const head = path.join(dir, 'head');
  fs.writeFileSync(head, 's:0');
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `import fs from 'node:fs';
    const refuse = async () => { throw Object.assign(Error('no such agent'), { code: 'agent_not_found' }); };
    export default (settings) => ({
      name: 'fake-runtime',
      fields: [],
      open: async ({ changed }) => ({
        retry: refuse, cancel: refuse, start: refuse, attach: refuse, events: refuse, latestReply: refuse, caller: refuse,
        answer: refuse, deliver: refuse, close: refuse, detach: refuse, stop: refuse, acknowledge() {},
        head: () => fs.readFileSync(settings.head, 'utf8'),
        processes: async () => {
          if (fs.existsSync(settings.failing))
            throw Object.assign(Error('server_unavailable'), { code: 'runtime_unreachable' });
          return [];
        },
        interrupt: async () => changed(),
      }),
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(
      dir,
      'client.json',
      JSON.stringify({ url, token: 't', runtime: { module, settings: { failing, head } } }),
    ),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  try {
    const c = await until(() => connections[0], 'a connection'),
      h = await c.frames.wait((x) => x.method === 'hello');
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    const first = await c.frames.wait((x) => x.method === 'runtimeStatus');
    assert.equal(first.params.head, 's:0');
    c.ws.send(JSON.stringify({ id: first.id, result: {} }));
    const ask = async (id: number, method: string, params: object) => {
      c.ws.send(JSON.stringify({ id, method, params }));
      return c.frames.wait((x) => x.id === id && !x.method);
    };
    fs.writeFileSync(failing, '');
    fs.writeFileSync(head, 's:1');
    await ask(5, 'interrupt', { process: 'p' });
    fs.rmSync(failing);
    fs.writeFileSync(head, 's:2');
    await ask(6, 'interrupt', { process: 'p' });
    const next = await c.frames.wait((x) => x.method === 'runtimeStatus' && x.params.head === 's:2');
    c.ws.send(JSON.stringify({ id: next.id, result: {} }));
    const statuses = c.frames.filter((x) => x.method === 'runtimeStatus');
    assert.deepEqual(
      statuses.filter((x) => 'error' in x.params),
      [],
    );
  } finally {
    client.kill();
    await client.exited;
    wss.close();
    removeDir(dir);
  }
});

// A runtime says once that its agents are out of reach, and the control plane can lose the link meanwhile, as when it restarts: the next
// connection has to say so again, or the control plane, which counts a machine offline until its client tells it more, tells the owner
// that the client lost the control plane rather than herdr.
test('every new connection tells the control plane that the runtime is out of reach until the runtime says it is back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const failing = path.join(dir, 'failing');
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `import fs from 'node:fs';
    const refuse = async () => { throw Object.assign(Error('no such agent'), { code: 'agent_not_found' }); };
    export default (settings) => ({
      name: 'fake-runtime',
      fields: [],
      open: async ({ changed }) => ({
        retry: refuse, cancel: refuse, start: refuse, attach: refuse, events: refuse, latestReply: refuse, caller: refuse,
        answer: refuse, deliver: refuse, close: refuse, detach: refuse, stop: refuse, acknowledge() {},
        head: () => 's:0',
        processes: async () => {
          if (fs.existsSync(settings.failing))
            throw Object.assign(Error('server_unavailable'), { code: 'runtime_unreachable' });
          return [];
        },
        interrupt: async (process) => {
          if (process === 'lost') changed('norn 客户端与 herdr 断开连接', 40000);
          else changed();
        },
      }),
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(dir, 'client.json', JSON.stringify({ url, token: 't', runtime: { module, settings: { failing } } })),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  // The next connection of the client, answered as a machine of the control plane; resolves to it and its first runtimeStatus.
  const connected = async (n: number) => {
    const c = await until(() => connections[n], 'connection ' + n),
      h = await c.frames.wait((x) => x.method === 'hello');
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    const status = await c.frames.wait((x) => x.method === 'runtimeStatus');
    c.ws.send(JSON.stringify({ id: status.id, result: {} }));
    return { c, status: status.params };
  };
  const ask = async (c: { ws: WsSocket; frames: Frames }, id: number, process: string) => {
    c.ws.send(JSON.stringify({ id, method: 'interrupt', params: { process } }));
    return c.frames.wait((x) => x.id === id && !x.method);
  };
  try {
    const first = await connected(0);
    assert.equal(first.status.head, 's:0');
    fs.writeFileSync(failing, '');
    await ask(first.c, 5, 'lost');
    await first.c.frames.wait((x) => x.method === 'runtimeStatus' && 'error' in x.params);
    first.c.ws.close();
    const second = await connected(1);
    assert.equal(second.status.error, 'norn 客户端与 herdr 断开连接');
    assert.ok(second.status.unavailableMs >= 40000, String(second.status.unavailableMs));
    second.c.ws.close();
    const third = await connected(2);
    assert.equal(third.status.error, 'norn 客户端与 herdr 断开连接');
    fs.rmSync(failing);
    await ask(third.c, 7, 'back');
    const back = await third.c.frames.wait((x) => x.method === 'runtimeStatus' && 'head' in x.params);
    assert.equal(back.params.head, 's:0');
  } finally {
    client.kill();
    await client.exited;
    wss.close();
    removeDir(dir);
  }
});

// A runtime whose database broke says so at the end of every operation, also of the listing with which the client asks it whether its
// agents are back. The client said each of these at once, as a new fault with a new start: some two thousand reports in two seconds, each of
// which made the control plane write every open session of the machine again.
test('a fault that the runtime says again and again is told to the control plane once, with the start it had first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `const refuse = async () => { throw Object.assign(Error('no such agent'), { code: 'agent_not_found' }); };
    export default () => ({
      name: 'fake-runtime',
      fields: [],
      open: async ({ changed }) => {
        let broken = false;
        return {
          retry: refuse, cancel: refuse, start: refuse, attach: refuse, events: refuse, latestReply: refuse, caller: refuse,
          answer: refuse, deliver: refuse, close: refuse, detach: refuse, stop: refuse, acknowledge() {},
          head: () => 's:0',
          processes: async () => {
            if (!broken) return [];
            changed('runtime.db unavailable');
            throw Object.assign(Error('runtime.db unavailable'), { code: 'runtime_unreachable' });
          },
          interrupt: async () => {
            broken = true;
            changed('runtime.db unavailable');
          },
        };
      },
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(dir, 'client.json', JSON.stringify({ url, token: 't', runtime: { module, settings: {} } })),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  try {
    const c = await until(() => connections[0], 'connection');
    const h = await c.frames.wait((x) => x.method === 'hello');
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    // The control plane answers every status at once, as it does.
    c.ws.on('message', (data) => {
      const frame = JSON.parse(String(data));
      if (frame.method === 'runtimeStatus') c.ws.send(JSON.stringify({ id: frame.id, result: {} }));
    });
    await c.frames.wait((x) => x.method === 'runtimeStatus');
    c.ws.send(JSON.stringify({ id: 5, method: 'interrupt', params: { process: 'p' } }));
    await c.frames.wait((x) => x.method === 'runtimeStatus' && 'error' in x.params);
    await later(2000);
    const faults = c.frames.filter((x) => x.method === 'runtimeStatus' && 'error' in x.params);
    assert.equal(faults.length, 1);
  } finally {
    client.kill();
    await client.exited;
    wss.close();
    removeDir(dir);
  }
});

test('a runtime that cannot be opened is told to the control plane as unavailable, with why, and opened again 5 seconds later', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-client-')),
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' }),
    connections: { ws: WsSocket; frames: Frames }[] = [];
  await new Promise((r) => wss.once('listening', r));
  wss.on('connection', (ws) => connections.push({ ws, frames: framesOf(ws) }));
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(
    module,
    `export default () => ({
      name: 'fake-runtime',
      fields: [],
      open: async () => { throw Error('runtime.db unavailable'); },
    });\n`,
  );
  const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/api/client`;
  const client = bridgeClient(
    configFile(dir, 'client.json', JSON.stringify({ url, token: 't', runtime: { module, settings: {} } })),
    { BRIDGE_CLIENT_SOCKET: path.join(dir, 'client.sock') },
  );
  try {
    const c = await until(() => connections[0], 'connection');
    const h = await c.frames.wait((x) => x.method === 'hello');
    c.ws.send(JSON.stringify({ id: h.id, result: { machine: { id: 'm', name: 'machine-b' }, heartbeatMs: 60000 } }));
    const status = await c.frames.wait((x) => x.method === 'runtimeStatus');
    assert.equal(status.params.error, 'runtime.db unavailable');
  } finally {
    client.kill();
    await client.exited;
    wss.close();
    removeDir(dir);
  }
});
