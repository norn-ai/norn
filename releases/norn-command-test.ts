import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { main } from './norn-command.ts';
import type { Deps } from './norn-command.ts';
import { currentRelease, failedReleases, layout, markFailed, pointCurrent, readTrial } from './launcher.mts';
import { assert, type Json } from '../testing/fixtures.ts';
import { fakeRoot, fakeRelease, idOf, packedRelease } from '../testing/releases.ts';
const [w, x] = [idOf(0xaa), idOf(0xbb)];
// What a run of norn wrote and the status it ended with.
async function norn(argv: string[], deps: Partial<Deps>) {
  let out = '',
    err = '';
  const status = await main(argv, {
    out: { write: (s: string) => (out += s) },
    err: { write: (s: string) => (err += s) },
    sleep: async () => {},
    ...deps,
  });
  return { status, out, err };
}
// A control plane on a port of this machine that answers what a test gives it: answer(method, path, body) resolves to [status, JSON].
async function fakeServer(
  answer: (method: string, path: string, body: Json) => [number, Json] | Promise<[number, Json]>,
) {
  const requests: { method: string; path: string; body: Json; authorization?: string }[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method!, path: req.url!, body, authorization: req.headers.authorization });
    const [status, data] = await answer(req.method!, req.url!, body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, requests, close: () => server.close() };
}
test('norn prints its usage with --help and exits 0, listing every subcommand, and takes anything else that it does not know as a usage error, exit 2', async () => {
  const help = await norn(['--help'], {});
  assert.equal(help.status, 0);
  assert.match(help.out, /norn update \[--to <提交>\]/);
  assert.match(help.out, /norn client update/);
  for (const name of ['task', 'message', 'schedule', 'skill', 'knowledge', 'call'])
    assert.match(help.out, new RegExp(`norn ${name}\\b`), name);
  for (const argv of [[], ['deploy'], ['update', '--to'], ['update', 'now'], ['client'], ['client', 'update', 'x']]) {
    const wrong = await norn(argv, {});
    assert.equal(wrong.status, 2, argv.join(' '));
    assert.match(wrong.err, /用法：/);
  }
});
test('norn dispatches task, message, schedule, skill, knowledge and call to the main of their own module, passing the rest of argv as it is and resolving to its exit code', async () => {
  for (const name of ['task', 'message', 'schedule', 'skill', 'knowledge', 'call']) {
    const calls: string[][] = [];
    const commands: Deps['commands'] = {
      [name]: async (argv: string[]) => {
        calls.push(argv);
        return 7;
      },
    };
    const run = await norn([name, 'foo', '--bar', 'baz'], { commands });
    assert.equal(run.status, 7, name);
    assert.deepEqual(calls, [['foo', '--bar', 'baz']], name);
  }
});
test('norn update asks the control plane of this host for the update with the access key from its state directory, then follows it to the end: what each machine answered, the restart of the control plane, and which machines run the release', async () => {
  const state = fakeRoot();
  fs.writeFileSync(path.join(state, 'access-key'), 'the-key\n');
  const machines = (a: string, b: string) => [
    { name: 'machine-a', client: { state: 'online', release: a, failedReleases: [] } },
    { name: 'machine-b', client: { state: 'online', release: b, failedReleases: [] } },
  ];
  const update = (state: string, machineStates: string[]) => ({
    release: x,
    from: w,
    state,
    machines: machineStates.map((s, n) => ({ id: 'm' + n, name: ['machine-a', 'machine-b'][n], state: s })),
  });
  const states = [
    { release: { id: w }, update: update('preparing', ['ready', 'preparing']), machines: machines(w, w) },
    { release: { id: w }, update: update('switching', ['ready', 'ready']), machines: machines(w, w) },
    { release: { id: x }, update: update('done', ['ready', 'ready']), machines: machines(x, w) },
    // machine-b, which prepared the release, is restarting into it: norn waits for it rather than call it offline.
    {
      release: { id: x },
      update: update('done', ['ready', 'ready']),
      machines: [machines(x, x)[0], { name: 'machine-b', client: { state: 'offline' } }],
    },
    { release: { id: x }, update: update('done', ['ready', 'ready']), machines: machines(x, x) },
  ];
  const cp = await fakeServer((method, p) => {
    if (method === 'POST' && p === '/api/update')
      return [200, { release: x, from: w, machines: ['machine-a', 'machine-b'] }];
    return [200, states.length > 1 ? states.shift() : states[0]];
  });
  try {
    const run = await norn(['update', '--to', x], {
      env: { BRIDGE_STATE: state, PORT: String(cp.port) },
    });
    assert.equal(run.status, 0, run.err);
    assert.deepEqual(cp.requests[0], {
      method: 'POST',
      path: '/api/update',
      body: { to: x },
      authorization: 'Bearer the-key',
    });
    assert.equal(
      run.out,
      [
        `控制面准备好了 ${x}（现在运行 ${w}），请 machine-a、machine-b 准备`,
        'machine-a：准备好了',
        'machine-b：准备好了',
        `控制面切换到 ${x} 并重启`,
        `控制面已运行 ${x}`,
        `machine-a：已运行 ${x}`,
        `machine-b：已运行 ${x}`,
        '',
      ].join('\n'),
    );
  } finally {
    cp.close();
    fs.rmSync(state, { recursive: true });
  }
});
test('norn update ends with status 1 and why when the control plane refuses it, when the update fails, when a machine does not run the release, or when there is no access key here', async () => {
  const state = fakeRoot();
  try {
    assert.deepEqual(await norn(['update'], { env: { BRIDGE_STATE: state, PORT: '9' } }), {
      status: 1,
      out: '',
      err: `norn: 读不到访问密钥 ${path.join(state, 'access-key')}：norn update 要在控制面所在的机器上运行\n`,
    });
    fs.writeFileSync(path.join(state, 'access-key'), 'the-key');
    const refusing = await fakeServer(() => [400, { error: `控制面已经在运行 ${x}` }]);
    assert.deepEqual(await norn(['update'], { env: { BRIDGE_STATE: state, PORT: String(refusing.port) } }), {
      status: 1,
      out: '',
      err: `norn: 控制面已经在运行 ${x}\n`,
    });
    refusing.close();
    const failing = await fakeServer((method) =>
      method === 'POST'
        ? [200, { release: x, from: w, machines: ['machine-a'] }]
        : [
            200,
            {
              release: { id: w },
              update: {
                release: x,
                from: w,
                state: 'failed',
                error: `machine-a 没能准备好 ${x}，控制面留在 ${w}`,
                machines: [{ id: 'm0', name: 'machine-a', state: 'failed', error: '下载失败' }],
              },
              machines: [],
            },
          ],
    );
    const failed = await norn(['update'], { env: { BRIDGE_STATE: state, PORT: String(failing.port) } });
    assert.equal(failed.status, 1);
    assert.match(failed.out, /machine-a：没能准备好：下载失败/);
    assert.equal(failed.err, `norn: machine-a 没能准备好 ${x}，控制面留在 ${w}\n`);
    failing.close();
    const behind = await fakeServer((method) =>
      method === 'POST'
        ? [200, { release: x, from: w, machines: ['machine-a'] }]
        : [
            200,
            {
              release: { id: x },
              update: {
                release: x,
                from: w,
                state: 'done',
                machines: [{ id: 'm0', name: 'machine-a', state: 'ready' }],
              },
              machines: [
                { name: 'machine-a', client: { state: 'online', release: w, failedReleases: [x] } },
                { name: 'machine-c', client: { state: 'offline' } },
              ],
            },
          ],
    );
    const lagging = await norn(['update'], { env: { BRIDGE_STATE: state, PORT: String(behind.port) } });
    assert.equal(lagging.status, 1);
    assert.match(lagging.out, new RegExp(`machine-a：还在运行 ${w}，${x} 在这台机器上没能运行起来`));
    assert.match(lagging.out, /machine-c：客户端不在线，连上后自己跟上/);
    behind.close();
  } finally {
    fs.rmSync(state, { recursive: true });
  }
});
// An installed client of release w whose control plane runs release x, which it serves at the release endpoints, and a service manager
// that, asked to restart the client, does what the launcher would with the release: up, or failed.
async function clientMachine(outcome: 'up' | 'failed') {
  const root = fakeRoot(),
    packed = packedRelease(x),
    authorizations: (string | undefined)[] = [];
  fakeRelease(root, w);
  pointCurrent(root, w);
  const cp = http.createServer((req, res) => {
    authorizations.push(req.headers.authorization);
    if (req.url === '/api/client/release') return res.end(JSON.stringify(packed.release));
    if (req.url === `/api/client/release/${x}`) return res.end(fs.readFileSync(packed.file));
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((r) => cp.listen(0, '127.0.0.1', r));
  const config = path.join(root, 'client.json'),
    url = `ws://127.0.0.1:${(cp.address() as AddressInfo).port}/api/client`;
  fs.writeFileSync(config, JSON.stringify({ url, token: 'tok' }), { mode: 0o600 });
  const restarts: string[] = [];
  const restartClient = async () => {
    restarts.push(currentRelease(root)!);
    const trial = readTrial(root, 'client');
    if (outcome === 'up') {
      fs.writeFileSync(layout(root).up('client'), x);
      fs.rmSync(layout(root).trial('client'));
    } else {
      markFailed(root, 'client', x);
      pointCurrent(root, trial!.previous);
      fs.rmSync(layout(root).trial('client'));
    }
  };
  return {
    root,
    authorizations,
    restarts,
    deps: {
      env: { BRIDGE_CLIENT_CONFIG: config },
      installed: { root, release: w, commit: w },
      restartClient,
    } satisfies Partial<Deps>,
    close() {
      cp.close();
      packed.remove();
      fs.rmSync(root, { recursive: true });
    },
  };
}
test('norn client update brings this machine to the release of the control plane by hand, also one that failed here before: it stages it from the control plane, switches on trial, has the service restart the client and waits until it is up', async () => {
  const m = await clientMachine('up');
  try {
    markFailed(m.root, 'client', x);
    const run = await norn(['client', 'update'], m.deps);
    assert.equal(run.status, 0, run.err);
    assert.deepEqual(m.restarts, [x]);
    assert.deepEqual(failedReleases(m.root, 'client'), []);
    assert.equal(currentRelease(m.root), x);
    assert.equal(run.out, `控制面运行 ${x}，这台机器的客户端运行 ${w}\n准备好了 ${x}，重启客户端\n客户端已运行 ${x}\n`);
    assert.ok(m.authorizations.every((a) => a === 'Bearer tok'));
  } finally {
    m.close();
  }
});
test('norn client update ends with status 1 when the release does not come up and the launcher goes back, and on a machine that is not installed from releases', async () => {
  const m = await clientMachine('failed');
  try {
    const run = await norn(['client', 'update'], m.deps);
    assert.equal(run.status, 1);
    assert.equal(run.err, `norn: ${x} 没能在这台机器上运行起来，客户端回到了 ${w}\n`);
    assert.equal(currentRelease(m.root), w);
    const checkout = await norn(['client', 'update'], { ...m.deps, installed: null });
    assert.deepEqual(checkout, {
      status: 1,
      out: '',
      err: 'norn: 这台机器不是按发布版安装的（见 docs/releases.md），没有可以更新的安装\n',
    });
  } finally {
    m.close();
  }
});
