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
  const cp = new RuntimeUpdates(deps);
  cp.start();
  await cp.tick();
  deps.connection = () => ({ runtime: 'demo', runtimeUpdate: false });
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
