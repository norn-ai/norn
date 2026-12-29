import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Updates } from './updates.ts';
import type { UpdateRecord } from './updates.ts';
import { findRelease, downloadTo } from './github.ts';
import { currentRelease, pointCurrent, readTrial } from './launcher.mts';
import type { Release } from './release.ts';
import type { Machine } from '../machines/contracts.ts';
import { assert, coded, until } from '../testing/fixtures.ts';
import { fakeGitHub, fakeRoot, fakeRelease, idOf, packedRelease, type Plan } from '../testing/releases.ts';
const [w, x] = [idOf(0xaa), idOf(0xbb)];
const machines: Machine[] = [
  { id: 'm1', name: 'machine-a', enabled: true },
  { id: 'm2', name: 'machine-b', enabled: false },
];
// What a fake client answers to prepareRelease: ready, a refusal with the error given, or nothing at all.
type Answer = 'ready' | Error | 'silent';
// A control plane that runs release w of an installation, with GitHub publishing x (packed with plan), the clients of machines connected
// and answering prepareRelease as answers say, and a state directory for the record of updates.
async function controlPlane({ plan = {}, answers = {} }: { plan?: Plan; answers?: Record<string, Answer> } = {}) {
  const root = fakeRoot(),
    packed = packedRelease(x, plan),
    github = await fakeGitHub([{ id: x, file: packed.file }]);
  fakeRelease(root, w);
  pointCurrent(root, w);
  const prepared: { machine: string; release: Release; timeoutMs: number }[] = [],
    restarts: number[] = [],
    logged: string[] = [];
  const updates = (release = w) =>
    new Updates({
      installed: { root, release, commit: release },
      file: path.join(root, 'state', 'update.json'),
      find: (to) => findRelease(github.source, to),
      download: (url, file) => downloadTo(github.source, url, file),
      connected: () => machines,
      prepare: async (m, release, timeoutMs) => {
        prepared.push({ machine: m.name, release, timeoutMs });
        const answer = answers[m.name] ?? 'ready';
        if (answer === 'silent') return new Promise(() => {});
        if (answer instanceof Error) throw answer;
        return {};
      },
      restart: () => restarts.push(1),
      log: (message) => logged.push(message),
      prepareMs: 300,
    });
  return {
    root,
    packed,
    github,
    prepared,
    restarts,
    logged,
    updates,
    close() {
      github.close();
      packed.remove();
      fs.rmSync(root, { recursive: true });
    },
  };
}
test('an update stages the release from GitHub and checks that it loads before anyone hears of it, then has every connected client prepare it and, once all are ready, switches the control plane to it on trial and restarts it', async () => {
  const cp = await controlPlane();
  try {
    const updates = cp.updates();
    assert.deepEqual(await updates.start(), { release: x, from: w });
    await until(() => cp.restarts.length, 'the control plane restarts');
    assert.deepEqual(
      cp.prepared.map((p) => [p.machine, p.release.id, p.release.sha256, p.timeoutMs]),
      machines.map((m) => [m.name, x, cp.packed.release.sha256, 300]),
    );
    assert.deepEqual(readTrial(cp.root, 'server'), { release: x, previous: w });
    assert.equal(currentRelease(cp.root), x);
    const status = updates.status()!;
    assert.deepEqual(
      [status.release, status.from, status.state, status.machines.map((m) => m.state)],
      [x, w, 'switching', ['ready', 'ready']],
    );
    assert.match(cp.logged.join('\n'), new RegExp(`控制面切换到 ${x}`));
  } finally {
    cp.close();
  }
});
test('the control plane answers a request for an update once it found the release on GitHub, without waiting for the download, which can take minutes: the update is staging until the control plane staged and checked the release, and only then are the clients asked', async () => {
  const cp = await controlPlane();
  let began!: () => void, allow!: () => void;
  const downloading = new Promise<void>((r) => (began = r)),
    allowed = new Promise<void>((r) => (allow = r));
  try {
    const updates = new Updates({
      ...cp.updates().deps,
      download: async (url, file) => {
        began();
        await allowed;
        await downloadTo(cp.github.source, url, file);
      },
    });
    const answer = updates.start();
    await downloading;
    // The download is held: an answer that waited for it would lose the race to the next turn of the event loop.
    const first = await Promise.race([answer, new Promise((r) => setImmediate(() => r('waiting for the download')))]);
    assert.deepEqual(first, { release: x, from: w });
    const staging = updates.status()!;
    assert.deepEqual([staging.release, staging.from, staging.state, staging.machines], [x, w, 'staging', []]);
    assert.deepEqual(cp.prepared, []);
    allow();
    await until(() => cp.restarts.length, 'the control plane restarts');
    assert.deepEqual(
      cp.prepared.map((p) => p.machine),
      ['machine-a', 'machine-b'],
    );
  } finally {
    allow();
    cp.close();
  }
});
test('a release that does not load on the control plane fails the update with why before any client hears of it, and leaves the control plane as it was, free to update again', async () => {
  const cp = await controlPlane({ plan: { check: 'fail' } });
  try {
    const updates = cp.updates();
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await updates.start(), { release: x, from: w });
      await until(() => updates.status()?.state === 'failed', 'the update failed');
      assert.match(updates.status()!.error!, new RegExp(`${x} 在这台机器上加载不了`));
      assert.deepEqual(cp.prepared, []);
      assert.deepEqual(cp.restarts, []);
      assert.equal(currentRelease(cp.root), w);
    }
  } finally {
    cp.close();
  }
});
test('a client that cannot prepare the release stops the update, which says which and why; a client that does not answer in time is not waited for, and one that runs no installed release is passed over', async () => {
  const refusing = await controlPlane({
    answers: { 'machine-b': Error(`${x} 在这台机器上加载不了：cannot load ${x}`) },
  });
  try {
    const updates = refusing.updates();
    await updates.start();
    await until(() => updates.status()?.state === 'failed', 'the update failed');
    const status = updates.status()!;
    assert.equal(status.error, `machine-b 没能准备好 ${x}，控制面留在 ${w}`);
    assert.deepEqual(status.machines[1], {
      id: 'm2',
      name: 'machine-b',
      state: 'failed',
      error: `${x} 在这台机器上加载不了：cannot load ${x}`,
    });
    assert.deepEqual(refusing.restarts, []);
    assert.equal(currentRelease(refusing.root), w);
    assert.equal(readTrial(refusing.root, 'server'), null);
  } finally {
    refusing.close();
  }
  const slow = await controlPlane({
    answers: { 'machine-a': 'silent', 'machine-b': coded('not_installed', '不是按发布版安装的') },
  });
  try {
    const updates = slow.updates();
    await updates.start();
    await until(() => slow.restarts.length, 'the control plane restarts without waiting longer');
    assert.deepEqual(
      updates.status()!.machines.map((m) => m.state),
      ['no_answer', 'skipped'],
    );
  } finally {
    slow.close();
  }
});
test('one update runs at a time, the control plane does not update to the release it runs, and one that runs no installed release does not update at all', async () => {
  const cp = await controlPlane({ answers: { 'machine-a': 'silent' } });
  try {
    const updates = cp.updates();
    await updates.start();
    await assert.rejects(updates.start(), new RegExp(`正在更新到 ${x}`));
    await until(() => cp.restarts.length, 'the first update switches');
    assert.deepEqual(await cp.updates(x).start(), { release: x, from: x, unchanged: true });
    await assert.rejects(cp.updates(x).start(x), new RegExp(`控制面已经在运行 ${x}`));
    const checkout = new Updates({ ...cp.updates().deps, installed: null });
    await assert.rejects(checkout.start(), /控制面不是按发布版安装的/);
    assert.equal(checkout.running(), null);
  } finally {
    cp.close();
  }
});
test('the control plane that starts after a switch tells from the release it runs how the update ended and writes it into update.json, where it then stays: switching while the trial lasts, then done; failed when the launcher went back to the release before it, or when the control plane restarted while it or the clients prepared', async () => {
  const cp = await controlPlane();
  const file = path.join(cp.root, 'state', 'update.json');
  const recorded = (): UpdateRecord => JSON.parse(fs.readFileSync(file, 'utf8'));
  try {
    await cp.updates().start();
    await until(() => cp.restarts.length, 'the control plane restarts');
    const after = cp.updates(x);
    assert.equal(after.status()!.state, 'switching');
    assert.equal(recorded().state, 'switching');
    fs.rmSync(path.join(cp.root, 'update', 'trial-server.json'));
    assert.equal(after.status()!.state, 'done');
    assert.equal(recorded().state, 'done');
    // An update that ended stays as it ended, even once current names the release before it again, as after the owner pointed it back by
    // hand: the launcher passed the release, so it did not fail.
    pointCurrent(cp.root, w);
    assert.equal(cp.updates(w).status()!.state, 'done');
    // The control plane runs the release before the update from here on.
    const record = recorded();
    const cases: [UpdateRecord['state'], string][] = [
      ['switching', `${x} 没能在控制面上正常运行，控制面回到了 ${w}`],
      ['preparing', '控制面在客户端准备的过程中重启了'],
      ['staging', '控制面在准备发布版的过程中重启了'],
    ];
    for (const [state, error] of cases) {
      fs.writeFileSync(file, JSON.stringify({ ...record, state }));
      const ended = cp.updates(w).status()!;
      assert.deepEqual([ended.state, ended.error], ['failed', error], state);
      assert.deepEqual([recorded().state, recorded().error], ['failed', error], state);
    }
  } finally {
    cp.close();
  }
});
test('the control plane answers the release endpoints of its clients: the release that it runs with the SHA-256 of its asset, and the asset of a release that it holds; anything else is not found', async () => {
  const cp = await controlPlane();
  const server = http.createServer((req, res) => updates.answerRelease(new URL(req.url!, 'http://x').pathname, res));
  const updates = cp.updates();
  try {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/client/release`;
    // The release that it runs has no asset here yet, as after an installation by hand without one: no client can follow it.
    assert.equal(updates.running(), null);
    assert.equal((await fetch(base)).status, 404);
    await updates.start();
    await until(() => cp.restarts.length, 'the update switched');
    const now = cp.updates(x);
    server.removeAllListeners('request');
    server.on('request', (req, res) => now.answerRelease(new URL(req.url!, 'http://x').pathname, res));
    assert.deepEqual(await (await fetch(base)).json(), cp.packed.release);
    const asset = await fetch(`${base}/${x}`);
    assert.equal(asset.headers.get('content-type'), 'application/gzip');
    assert.deepEqual(Buffer.from(await asset.arrayBuffer()), fs.readFileSync(cp.packed.file));
    for (const missing of [`${base}/${w}`, `${base}/../state`, `${base}/x`])
      assert.equal((await fetch(missing)).status, 404);
  } finally {
    server.close();
    cp.close();
  }
});
