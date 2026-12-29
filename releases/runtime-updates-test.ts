import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fakeRoot } from '../testing/releases.ts';
import { RuntimeUpdates } from './runtime-updates.ts';
import type { RuntimeRequest, RuntimeResult } from '../machines/runtime-update.ts';

function setup(t: test.TestContext) {
  const dir = fakeRoot();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const online = new Set(['a', 'b']);
  const calls: string[] = [];
  let result: RuntimeResult = { state: 'running', message: 'waiting' };
  const deps = {
    dir,
    source: { site: '', repo: '' },
    sources: [
      {
        name: 'demo',
        repo: 'example/demo',
        resolve: async (_source: unknown, to?: string) => {
          calls.push('resolve');
          return { commit: to ?? 'latest', assets: {}, metadata: {} };
        },
      },
    ],
    machines: () => ['a', 'b', 'c'].map((id) => ({ id, name: id, enabled: true, updateRuntime: 'demo' })),
    connection: (id: string) => (online.has(id) ? { runtime: 'demo', runtimeUpdate: true } : undefined),
    call: async (id: string, _name: string, r: RuntimeRequest): Promise<RuntimeResult> => {
      calls.push([id, r.action, r.action === 'probe' ? '' : r.target.commit].join('/'));
      return r.action === 'probe' ? { state: 'ready', message: '' } : result;
    },
  };
  return {
    deps,
    online,
    calls,
    set: (state: RuntimeResult['state']) => {
      result = { state, message: state };
    },
  };
}
test('only one starts, a lost connection holds the slot across restart and an unknown outcome stops the plan', async (t) => {
  const { deps, online, calls, set } = setup(t);
  const cp = new RuntimeUpdates(deps);
  cp.start();
  await cp.tick();
  assert.throws(() => cp.start(), /正在/);
  online.delete('a');
  const next = new RuntimeUpdates(deps);
  await next.tick();
  online.add('a');
  set('unknown');
  await next.tick();
  await next.tick();
  assert.equal(next.plan?.state, 'failed');
  assert.deepEqual(
    calls.filter((s) => /start|status/.test(s)),
    ['a/start/latest', 'a/status/latest'],
  );
});
test('reconnecting clients only get the current target, including after restart', async (t) => {
  const { deps, online, calls, set } = setup(t);
  const cp = new RuntimeUpdates(deps);
  set('done');
  cp.start('demo', 'a'.repeat(12));
  await cp.tick();
  assert.equal(cp.plan?.state, 'done');
  assert.equal(cp.plan?.machines[2].state, 'pending');
  cp.start();
  await cp.tick();
  online.add('c');
  await new RuntimeUpdates(deps).tick();
  assert.deepEqual(
    calls.filter((s) => s.includes('start')),
    ['a/start/aaaaaaaaaaaa', 'b/start/aaaaaaaaaaaa', 'a/start/latest', 'b/start/latest', 'c/start/latest'],
  );
});
test('no network access when all skip, including clients with no update capability', async (t) => {
  const { deps, online, calls, set } = setup(t);
  online.add('c');
  const cp = new RuntimeUpdates({
    ...deps,
    connection: (id) => ({ runtime: 'demo', runtimeUpdate: id !== 'c' }),
    call: async () => ({ state: 'skipped', message: 'disabled' }),
  });
  cp.start();
  await cp.tick();
  assert.deepEqual(calls, []);
  assert.deepEqual(
    cp.plan?.machines.map((m) => m.state),
    ['skipped', 'skipped', 'skipped'],
  );
});
test('a replacement without the capability gets no RPC and cannot authorize the next machine', async (t) => {
  const { deps, calls } = setup(t);
  let now = 0;
  const cp = new RuntimeUpdates({ ...deps, now: () => now });
  cp.start();
  await cp.tick();
  cp.deps.connection = () => ({ runtime: 'demo', runtimeUpdate: false });
  await cp.tick();
  assert.equal(cp.plan?.state, 'running');
  now = 7200000;
  await cp.tick();
  assert.equal(cp.plan?.state, 'failed');
  assert.equal(cp.plan?.machines[0].state, 'unknown');
  assert.deepEqual(
    calls.filter((c) => c.includes('status')),
    [],
  );
});
test('a failure stops even the clients that were offline when the plan started', async (t) => {
  const { deps, calls, online, set } = setup(t);
  const cp = new RuntimeUpdates(deps);
  set('failed');
  cp.start();
  await cp.tick();
  online.add('c');
  await new RuntimeUpdates(deps).tick();
  assert.equal(cp.plan?.state, 'failed');
  assert.deepEqual(
    calls.filter((c) => c.includes('start')),
    ['a/start/latest'],
  );
});

function failWrites(
  t: test.TestContext,
  cp: RuntimeUpdates,
  when: (plan: import('./runtime-updates.ts').RuntimePlan) => boolean,
) {
  const rename = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === cp.file && when(JSON.parse(fs.readFileSync(from, 'utf8'))))
      throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' });
    rename(from, to);
  });
}
test('ENOSPC while starting keeps the previous plan public and on disk', async (t) => {
  const { deps, set } = setup(t);
  const cp = new RuntimeUpdates(deps);
  set('done');
  cp.start();
  await cp.tick();
  const previous = cp.plan;
  failWrites(t, cp, () => true);
  assert.throws(() => cp.start(), /ENOSPC/);
  assert.equal(cp.plan, previous);
  assert.deepEqual(new RuntimeUpdates(deps).plan, JSON.parse(JSON.stringify(previous)));
  assert.equal(cp.active(), false);
});
test('ENOSPC before dispatch never exposes running or sends the start request', async (t) => {
  const { deps, calls } = setup(t);
  const cp = new RuntimeUpdates(deps);
  cp.start();
  let visible: string | undefined;
  failWrites(t, cp, (p) => {
    if (p.state !== 'running') return false;
    visible = cp.plan?.state;
    return true;
  });
  await cp.tick();
  assert.equal(visible, 'preparing');
  assert.equal(cp.plan?.state, 'failed');
  assert.equal(cp.plan?.machines[0].state, 'failed');
  assert.match(cp.plan?.error ?? '', /ENOSPC/);
  assert.equal(
    calls.some((c) => c.includes('start')),
    false,
  );
});
for (const terminal of ['done', 'failed'] as const)
  test('ENOSPC retries a terminal ' + terminal + ' on every tick without another RPC', async (t) => {
    const { deps, calls, set } = setup(t);
    const cp = new RuntimeUpdates(deps);
    cp.start();
    await cp.tick();
    set(terminal);
    const hook = failWrites(t, cp, (p) => p.state === terminal);
    await assert.rejects(cp.tick(), /ENOSPC/);
    const sent = calls.length;
    assert.equal(cp.plan?.state, terminal);
    assert.equal(new RuntimeUpdates(deps).plan?.state, 'running');
    await assert.rejects(cp.tick(), /ENOSPC/);
    hook.mock.restore();
    await cp.tick();
    assert.equal(new RuntimeUpdates(deps).plan?.state, terminal);
    assert.equal(calls.length, sent);
  });

for (const removed of [true, false])
  test(
    'a running machine that is ' + (removed ? 'deleted' : 'disabled') + ' immediately releases the plan',
    async (t) => {
      const { deps, online, calls } = setup(t);
      const cp = new RuntimeUpdates(deps);
      cp.start();
      await cp.tick();
      online.delete('a');
      const machines = deps.machines();
      if (removed) machines.shift();
      else machines[0].enabled = false;
      deps.machines = () => machines;
      await cp.tick();
      assert.equal(cp.plan?.state, 'failed');
      assert.equal(cp.plan?.machines[0].state, 'unknown');
      assert.equal(cp.active(), false);
      assert.deepEqual(
        calls.filter((c) => c.includes('start')),
        ['a/start/latest'],
      );
      assert.doesNotThrow(() => cp.start());
    },
  );
test('disable during a status RPC ends the plan immediately and a late answer cannot replace the next plan', async (t) => {
  const { deps } = setup(t);
  const cp = new RuntimeUpdates(deps);
  cp.start();
  await cp.tick();
  const pending = Promise.withResolvers<RuntimeResult>();
  deps.call = () => pending.promise;
  const tick = cp.tick();
  const machines = deps.machines();
  machines[0].enabled = false;
  deps.machines = () => machines;
  await cp.tick();
  assert.equal(cp.plan?.state, 'failed');
  assert.equal(cp.active(), false);
  const next = cp.start();
  pending.resolve({ state: 'done', message: 'late' });
  await tick;
  assert.equal(cp.plan?.id, next.id);
  assert.equal(new RuntimeUpdates(deps).plan?.id, next.id);
});
test('the two-hour reporting deadline survives a restart and a real report resets it', async (t) => {
  const { deps, online, calls } = setup(t);
  let now = 10000;
  const options = { ...deps, now: () => now };
  const cp = new RuntimeUpdates(options);
  cp.start();
  await cp.tick();
  online.delete('a');
  now += 60 * 60000;
  await cp.tick();
  assert.match(cp.plan!.machines[0].message, /等待.*60 分钟/);
  online.add('a');
  await cp.tick();
  online.delete('a');
  now += 90 * 60000;
  await cp.tick();
  assert.equal(cp.plan?.state, 'running');
  const next = new RuntimeUpdates(options);
  now += 30 * 60000;
  await next.tick();
  assert.equal(next.plan?.state, 'failed');
  assert.match(next.plan?.error ?? '', /a.*2 小时/);
  assert.equal(next.active(), false);
  next.start();
  assert.deepEqual(
    calls.filter((c) => c.includes('start')),
    ['a/start/latest'],
  );
});
test('a lost start and repeated RPC timeouts use the dispatch time, with no replay', async (t) => {
  const { deps, calls } = setup(t);
  let now = 1;
  const original = deps.call;
  deps.call = async (...args) => {
    const result = await original(...args);
    if (args[2].action !== 'probe') throw Object.assign(Error('timeout'), { timedOut: true });
    return result;
  };
  const options = { ...deps, now: () => now };
  const cp = new RuntimeUpdates(options);
  cp.start();
  await cp.tick();
  now += 7200000;
  const next = new RuntimeUpdates(options);
  await next.tick();
  assert.equal(next.plan?.state, 'failed');
  assert.equal(next.plan?.machines[0].state, 'unknown');
  assert.deepEqual(
    calls.filter((c) => c.includes('start')),
    ['a/start/latest'],
  );
});
test('only a status request can cross releases, even if opt-in changed since dispatch', async (t) => {
  const { deps, calls, set } = setup(t);
  let release = 'current';
  const cp = new RuntimeUpdates({
    ...deps,
    release: 'current',
    connection: () => ({ runtime: 'demo', runtimeUpdate: true, release }),
  });
  cp.start();
  await cp.tick();
  release = 'older';
  set('done');
  const machines = deps.machines();
  machines[0].updateRuntime = '';
  deps.machines = () => machines;
  await cp.tick();
  assert.equal(cp.plan?.machines[0].state, 'done');
  assert.ok(calls.includes('a/status/latest'));
  assert.equal(cp.plan?.machines[1].state, 'pending');
  assert.deepEqual(
    calls.filter((c) => c.includes('start')),
    ['a/start/latest'],
  );
});

test('a lost connection still times out while writes of progress are failing', async (t) => {
  const { deps, online } = setup(t);
  let now = 0;
  const cp = new RuntimeUpdates({ ...deps, now: () => now });
  cp.start();
  await cp.tick();
  online.delete('a');
  const hook = failWrites(t, cp, () => true);
  now += 60000;
  await assert.rejects(cp.tick(), /ENOSPC/);
  now += 7200000;
  await assert.rejects(cp.tick(), /ENOSPC/);
  assert.equal(cp.active(), false);
  assert.equal(cp.plan?.machines[0].state, 'unknown');
  hook.mock.restore();
  await cp.tick();
  assert.equal(new RuntimeUpdates(deps).plan?.state, 'failed');
});

test('a running record without a usable deadline cannot hold subsequent updates forever', async (t) => {
  const { deps, online } = setup(t);
  const cp = new RuntimeUpdates(deps);
  cp.start();
  await cp.tick();
  const disk = JSON.parse(fs.readFileSync(cp.file, 'utf8'));
  delete disk.machines[0].reportedAt;
  fs.writeFileSync(cp.file, JSON.stringify(disk));
  online.delete('a');
  const restarted = new RuntimeUpdates(deps);
  await restarted.tick();
  assert.equal(restarted.plan?.machines[0].state, 'unknown');
  assert.equal(restarted.active(), false);
});

test('a restart fails a preparing plan before any request and lets the owner start over', async (t) => {
  const { deps, calls } = setup(t);
  const first = new RuntimeUpdates(deps);
  const { id } = first.start();
  const next = new RuntimeUpdates(deps);
  assert.equal(next.active(), false);
  assert.equal(next.plan?.state, 'failed');
  assert.equal(next.plan?.error, '控制面重启前没有开始，请重新运行');
  const saved = JSON.parse(fs.readFileSync(first.file, 'utf8'));
  assert.equal(saved.state, 'failed');
  assert.equal(saved.error, next.plan?.error);
  await next.tick();
  assert.deepEqual(calls, []);
  assert.notEqual(next.start().id, id);
});

test('a restart can retry saving an interrupted preparation after ENOSPC without dispatching', async (t) => {
  const { deps, calls } = setup(t);
  const first = new RuntimeUpdates(deps);
  first.start();
  const hook = failWrites(t, first, () => true);
  const next = new RuntimeUpdates(deps);
  assert.equal(next.plan?.state, 'failed');
  await assert.rejects(next.tick(), /ENOSPC/);
  hook.mock.restore();
  await next.tick();
  assert.equal(JSON.parse(fs.readFileSync(first.file, 'utf8')).state, 'failed');
  assert.deepEqual(calls, []);
});

test('a definite result after more than two hours of downtime still counts', async (t) => {
  const { deps, calls, set } = setup(t);
  const first = new RuntimeUpdates({ ...deps, now: () => 0 });
  first.start();
  await first.tick();
  set('done');
  const next = new RuntimeUpdates({ ...deps, now: () => 3 * 3600000 });
  await next.tick();
  assert.equal(next.plan?.state, 'done');
  assert.equal(next.plan?.machines[0].state, 'done');
  assert.deepEqual(
    calls.filter((c) => c.startsWith('a/')),
    ['a/probe/', 'a/start/latest', 'a/status/latest'],
  );
});
