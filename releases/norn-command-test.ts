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
// What a run of norn wrote and the status it ended with. Time passes only while norn sleeps, so a run that follows an update for many
// minutes takes none.
async function norn(argv: string[], deps: Partial<Deps>) {
  let out = '',
    err = '',
    clock = 0;
  const status = await main(argv, {
    // Without this a test run would reach the client that this machine really runs, since an unknown command is passed on to it.
    env: { BRIDGE_CLIENT_SOCKET: '/nonexistent/client.sock' },
    out: { write: (s: string) => (out += s) },
    err: { write: (s: string) => (err += s) },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    ...deps,
  });
  return { status, out, err };
}
// A control plane on a port of this machine that answers what a test gives it: answer(method, path, body) resolves to [status, JSON], or
// to down, for a control plane that cannot be reached, as while it restarts: the connection is closed without an answer.
const down = 'down';
async function fakeServer(
  answer: (method: string, path: string, body: Json) => [number, Json] | typeof down | Promise<[number, Json]>,
) {
  const requests: { method: string; path: string; body: Json; authorization?: string }[] = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method!, path: req.url!, body, authorization: req.headers.authorization });
    const answered = await answer(req.method!, req.url!, body);
    if (answered === down) return req.socket.destroy();
    const [status, data] = answered;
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
  for (const name of ['task', 'goal', 'setting', 'message', 'schedule', 'skill', 'knowledge', 'call'])
    assert.match(help.out, new RegExp(`norn ${name}\\b`), name);
  for (const argv of [[], ['deploy'], ['update', '--to'], ['update', 'now'], ['client'], ['client', 'update', 'x']]) {
    const wrong = await norn(argv, {});
    assert.equal(wrong.status, 2, argv.join(' '));
    assert.match(wrong.err, /用法：/);
  }
});
test('norn dispatches task, message, schedule, skill, knowledge and call to the main of their own module, passing the rest of argv as it is and resolving to its exit code', async () => {
  for (const name of ['task', 'goal', 'setting', 'message', 'schedule', 'skill', 'knowledge', 'call']) {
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
// The state of a control plane that updates from release w to x with two machines, machine-a and machine-b: the update in state, with
// what each machine answered (none while the control plane stages the release), and the releases that their clients run.
const machinesOn = (a: string, b: string) => [
  { name: 'machine-a', client: { state: 'online', release: a, failedReleases: [] } },
  { name: 'machine-b', client: { state: 'online', release: b, failedReleases: [] } },
];
const updateTo = (state: string, machineStates: string[]) => ({
  release: x,
  from: w,
  state,
  machines: machineStates.map((s, n) => ({ id: 'm' + n, name: ['machine-a', 'machine-b'][n], state: s })),
});
const stateOf = (running: string, update: Json, machines: Json[] = machinesOn(running, running)) => ({
  release: { id: running },
  update,
  machines,
});
// A control plane that answers the request for an update, then each look at its state with the steps in turn, each as many times as it
// says; the last one stays.
async function updatingServer(steps: [number, Json | typeof down][]) {
  const looks = steps.flatMap(([times, step]) => Array<Json | typeof down>(times).fill(step));
  return fakeServer((method, p) => {
    if (method === 'POST' && p === '/api/update') return [200, { release: x, from: w }];
    if (p === '/api/runtime-update') return [200, { id: 'run' }];
    const step = looks.length > 1 ? looks.shift() : looks[0];
    return step === down
      ? down
      : [200, { ...step, runtimeUpdate: { id: 'run', runtime: 'demo', state: 'done', machines: [] } }];
  });
}
// The access key of a control plane in a new state directory, with what norn needs to reach the control plane on port.
function accessKey() {
  const state = fakeRoot();
  fs.writeFileSync(path.join(state, 'access-key'), 'the-key\n');
  return {
    env: (port: number) => ({ BRIDGE_STATE: state, PORT: String(port) }),
    remove: () => fs.rmSync(state, { recursive: true }),
  };
}
test('norn update asks the control plane of this host for the update with the access key from its state directory, then follows it to the end: the control plane staging the release, what each machine answered, the restart of the control plane, and which machines run the release', async () => {
  const key = accessKey();
  const done = updateTo('done', ['ready', 'ready']);
  const cp = await updatingServer([
    [1, stateOf(w, updateTo('staging', []))],
    [1, stateOf(w, updateTo('preparing', ['ready', 'preparing']))],
    [1, stateOf(w, updateTo('switching', ['ready', 'ready']))],
    // The control plane restarts.
    [1, down],
    [1, stateOf(x, updateTo('switching', ['ready', 'ready']), machinesOn(w, w))],
    [1, stateOf(x, done, machinesOn(x, w))],
    // machine-b, which prepared the release, is restarting into it: norn waits for it rather than call it offline.
    [1, stateOf(x, done, [machinesOn(x, x)[0], { name: 'machine-b', client: { state: 'offline' } }])],
    [1, stateOf(x, done)],
  ]);
  try {
    const run = await norn(['update', '--to', x], { env: key.env(cp.port) });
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
        `开始更新到 ${x}（控制面现在运行 ${w}）`,
        `控制面准备好了 ${x}，请 machine-a、machine-b 准备`,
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
    key.remove();
  }
});
test('norn update follows the update for as long as the control plane says that it goes on and reports how it really ended: a download from GitHub of a quarter of an hour, clients that answer late, and a restart in which the launcher takes its full three minutes are an update in progress, not a failure', async () => {
  const key = accessKey();
  try {
    for (const [end, status, err] of [
      [stateOf(x, updateTo('done', ['ready', 'ready'])), 0, ''],
      [
        stateOf(w, {
          ...updateTo('failed', ['ready', 'ready']),
          error: `${x} 没能在控制面上正常运行，控制面回到了 ${w}`,
        }),
        1,
        `norn: ${x} 没能在控制面上正常运行，控制面回到了 ${w}\n`,
      ],
    ] as const) {
      // norn looks every two seconds: fifteen minutes of staging, a minute in which machine-b does not answer, three and a half minutes in
      // which the control plane cannot be reached, and the half minute of the trial.
      const cp = await updatingServer([
        [450, stateOf(w, updateTo('staging', []))],
        [30, stateOf(w, updateTo('preparing', ['ready', 'preparing']))],
        [1, stateOf(w, updateTo('switching', ['ready', 'ready']))],
        [105, down],
        [15, stateOf(x, updateTo('switching', ['ready', 'ready']))],
        [1, end],
      ]);
      try {
        const run = await norn(['update'], { env: key.env(cp.port) });
        assert.deepEqual([run.status, run.err], [status, err]);
        assert.match(
          run.out,
          new RegExp(`^开始更新到 ${x}（控制面现在运行 ${w}）\n控制面准备好了 ${x}，请 machine-a、machine-b 准备\n`),
        );
        assert.equal(cp.requests.filter((r) => r.path === '/api/runtime-update').length, status === 0 ? 1 : 0);
        if (status === 0)
          assert.match(run.out, new RegExp(`控制面已运行 ${x}\nmachine-a：已运行 ${x}\nmachine-b：已运行 ${x}\n`));
      } finally {
        cp.close();
      }
    }
  } finally {
    key.remove();
  }
});
test('norn update ends with status 1 and why once it could not reach the control plane for four minutes, as when the control plane does not come back after the switch', async () => {
  const key = accessKey();
  const cp = await updatingServer([
    [2, stateOf(w, updateTo('preparing', ['ready', 'ready']))],
    [1, stateOf(w, updateTo('switching', ['ready', 'ready']))],
    [1, down],
  ]);
  try {
    const run = await norn(['update'], { env: key.env(cp.port) });
    assert.equal(run.status, 1);
    assert.match(run.out, new RegExp(`控制面切换到 ${x} 并重启\n$`));
    assert.match(run.err, /^norn: 4 分钟读不到控制面的状态，不知道更新的结果：连不上本机的控制面/);
    // Four minutes of looks every two seconds, after the three that the control plane answered.
    assert.ok(cp.requests.filter((r) => r.method === 'GET').length > 3 + 120);
  } finally {
    cp.close();
    key.remove();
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
        ? [200, { release: x, from: w }]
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
        ? [200, { release: x, from: w }]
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
    // Another update took the place of this one, so norn cannot tell how this one ended.
    const replaced = await updatingServer([[1, stateOf(w, { ...updateTo('preparing', []), release: w })]]);
    const lost = await norn(['update'], { env: { BRIDGE_STATE: state, PORT: String(replaced.port) } });
    assert.deepEqual([lost.status, lost.err], [1, 'norn: 控制面没有这次更新的记录，不知道更新的结果\n']);
    replaced.close();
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
test('a default update skips unchanged norn before updating the runtime, while --runtime alone passes the requested commit and reports failures', async () => {
  const key = accessKey();
  for (const explicit of [false, true]) {
    const cp = await fakeServer((_method, p) => {
      if (p === '/api/update') return [200, { release: x, from: x, unchanged: true }];
      if (p === '/api/runtime-update') return [200, { id: 'run' }];
      return [
        200,
        {
          runtimeUpdate: {
            id: 'run',
            runtime: 'demo',
            state: explicit ? 'failed' : 'done',
            error: 'failed verification',
            machines: [
              { name: 'a', state: 'skipped', message: 'disabled' },
              { name: 'b', state: 'pending', message: 'offline' },
            ],
          },
        },
      ];
    });
    try {
      const result = await norn(explicit ? ['update', '--runtime', 'demo', '--to', x] : ['update'], {
        env: key.env(cp.port),
      });
      assert.equal(result.status, explicit ? 1 : 0, result.err);
      assert.deepEqual(
        cp.requests.filter((r) => r.method === 'POST').map((r) => [r.path, r.body]),
        explicit
          ? [['/api/runtime-update', { runtime: 'demo', to: x }]]
          : [
              ['/api/update', {}],
              ['/api/runtime-update', {}],
            ],
      );
      assert.match(result.out, /a.*跳过.*disabled/);
      assert.match(result.out, /b.*待更新/);
      if (explicit) assert.match(result.err, /failed verification/);
    } finally {
      cp.close();
    }
  }
  key.remove();
});

test('norn update succeeds with runtime updates disabled, an offline machine and an unreachable runtime source', async () => {
  const { RuntimeUpdates } = await import('./runtime-updates.ts');
  const key = accessKey();
  let attempts = 0;
  const plans = new RuntimeUpdates({
    dir: key.env(0).BRIDGE_STATE,
    machines: () => ['online', 'offline'].map((id) => ({ id, name: id, enabled: true })),
    connection: (id) => (id === 'online' ? { runtime: 'demo', runtimeUpdate: true } : undefined),
    call: async () => ({ state: 'skipped', message: 'disabled' }),
    source: { repo: '', site: '' },
    sources: [
      {
        name: 'demo',
        repo: 'example/demo',
        resolve: async () => {
          attempts++;
          throw Error('offline');
        },
      },
    ],
  });
  const cp = await fakeServer(async (_, p) => {
    if (p === '/api/update') return [200, { release: x, from: x, unchanged: true }];
    if (p === '/api/runtime-update') return [200, plans.start()];
    await plans.tick();
    return [200, { runtimeUpdate: plans.plan }];
  });
  try {
    const result = await norn(['update'], { env: key.env(cp.port) });
    assert.equal(result.status, 0, result.err);
    assert.equal(attempts, 0);
    assert.deepEqual(
      plans.plan?.machines.map((m) => m.state),
      ['skipped', 'skipped'],
    );
  } finally {
    cp.close();
    key.remove();
  }
});

test('runtime update names the machine and elapsed wait while disconnected, then exits on the two-hour deadline', async () => {
  const { RuntimeUpdates } = await import('./runtime-updates.ts');
  const key = accessKey();
  let now = 0;
  const plans = new RuntimeUpdates({
    dir: key.env(0).BRIDGE_STATE,
    now: () => now,
    machines: () => [{ id: 'a', name: 'machine-a', enabled: true, updateRuntime: 'demo' }],
    connection: () => (now === 0 ? { runtime: 'demo', runtimeUpdate: true } : undefined),
    call: async (_id, _name, request) => ({ state: request.action === 'probe' ? 'ready' : 'running', message: 'ok' }),
    source: { repo: '', site: '' },
    sources: [{ name: 'demo', repo: 'example/demo', resolve: async () => ({ commit: x, metadata: {}, assets: {} }) }],
  });
  const cp = await fakeServer(async (_, p) => {
    if (p === '/api/runtime-update') return [200, plans.start()];
    await plans.tick();
    now += 60 * 60000;
    return [200, { runtimeUpdate: plans.plan }];
  });
  try {
    const result = await norn(['update', '--runtime', 'demo'], { env: key.env(cp.port) });
    assert.equal(result.status, 1);
    assert.match(result.out, /machine-a.*已等待 60 分钟/);
    assert.match(result.err, /machine-a.*2 小时/);
  } finally {
    cp.close();
    key.remove();
  }
});
