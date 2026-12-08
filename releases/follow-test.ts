import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ClientRelease, releaseUrl, announcedRelease } from './follow.ts';
import { currentRelease, failedReleases, failures, layout, markFailed, pointCurrent, readTrial } from './launcher.mts';
import { assetFile } from './release.ts';
import { assert, type Thrown } from '../testing/fixtures.ts';
import { fakeRoot, fakeRelease, idOf, packedRelease } from '../testing/releases.ts';
const [w, x, y] = [idOf(0xaa), idOf(0xbb), idOf(0xcc)];
test('the release endpoints of a control plane are under the URL of the client endpoint of the config, over http(s) for ws(s)', () => {
  assert.equal(releaseUrl('ws://192.0.2.1:8080/api/client'), 'http://192.0.2.1:8080/api/client/release');
  assert.equal(
    releaseUrl('wss://bridge.example.com/prefix/api/client/'),
    'https://bridge.example.com/prefix/api/client/release',
  );
});
// A control plane that answers only the release endpoints, for the token tok: the release it runs (none until set) and the assets of
// releases, whose requests it counts; failing makes every download answer 500.
async function fakeControlPlane(assets: Record<string, string>) {
  const state = { running: null as object | null, failing: false, downloads: 0 };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer tok') {
      res.writeHead(401);
      return res.end('{"error":"token 无效"}');
    }
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/api/client/release') {
      res.writeHead(state.running ? 200 : 404);
      return res.end(JSON.stringify(state.running ?? { error: '控制面不是按发布版安装的' }));
    }
    const id = url.pathname.replace('/api/client/release/', '');
    state.downloads++;
    if (state.failing || !assets[id]) {
      res.writeHead(state.failing ? 500 : 404);
      return res.end('{}');
    }
    res.end(fs.readFileSync(assets[id]));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/client`;
  return Object.assign(state, { base: releaseUrl(url), close: () => server.close() });
}
// An installation that runs release w, with the client of it as the client of a machine sees it, given the control plane cp.
function installed(base: string, now = () => Date.now()) {
  const root = fakeRoot();
  fakeRelease(root, w);
  pointCurrent(root, w);
  const logged: string[] = [],
    exits: number[] = [],
    up = path.join(root, 'up-file');
  const release = new ClientRelease({
    installed: { root, release: w, commit: w },
    base,
    token: 'tok',
    log: (line) => logged.push(line),
    exit: () => exits.push(1),
    env: { NORN_UP_FILE: up },
    now,
  });
  return { root, release, logged, exits, up };
}
test('a client that learns that the control plane runs another release fetches it from the control plane with its token, checks it and switches to it on trial, then exits for its service to start it; its own release, none, or one that did not come up here leave it as it is', async () => {
  const packed = packedRelease(x),
    cp = await fakeControlPlane({ [x]: packed.file });
  const f = installed(cp.base);
  try {
    assert.deepEqual(f.release.hello(), { release: w, failedReleases: [] });
    await f.release.follow(null);
    await f.release.follow({ id: w, sha256: 'a'.repeat(64) });
    assert.equal(cp.downloads, 0);
    f.release.connected({ id: w, sha256: 'a'.repeat(64) });
    assert.equal(fs.readFileSync(f.up, 'utf8'), w);
    await f.release.follow(packed.release);
    assert.deepEqual(fs.readFileSync(assetFile(f.root, x)), fs.readFileSync(packed.file));
    assert.deepEqual(readTrial(f.root, 'client'), { release: x, previous: w });
    assert.equal(currentRelease(f.root), x);
    assert.deepEqual(f.exits, [1]);
    assert.match(f.logged.join('\n'), new RegExp(`切换到控制面运行的 ${x}`));
    // A release that did not come up here is not taken again, which it says once.
    pointCurrent(f.root, w);
    markFailed(f.root, 'client', y);
    assert.deepEqual(f.release.hello(), { release: w, failedReleases: [y] });
    await f.release.follow({ id: y, sha256: 'a'.repeat(64) });
    await f.release.follow({ id: y, sha256: 'a'.repeat(64) });
    assert.equal(f.logged.filter((line) => line.includes(`${y} 之前在这台机器上没能正常运行`)).length, 1);
    assert.equal(cp.downloads, 1);
  } finally {
    cp.close();
    packed.remove();
    fs.rmSync(f.root, { recursive: true });
  }
});
test('a release that does not load on the machine is not switched to and counts as failed there; one that cannot be fetched is tried again only after a while', async () => {
  const broken = packedRelease(x, { check: 'fail' }),
    good = packedRelease(y),
    cp = await fakeControlPlane({ [x]: broken.file, [y]: good.file });
  let now = 0;
  const f = installed(cp.base, () => now);
  try {
    await f.release.follow(broken.release);
    assert.deepEqual(failures(f.root, 'client'), [{ release: x, at: 0 }]);
    assert.equal(currentRelease(f.root), w);
    assert.deepEqual(f.exits, []);
    assert.match(
      f.logged.join('\n'),
      new RegExp(`没能切换到控制面运行的 ${x}：${x} 在这台机器上加载不了：cannot load ${x}`),
    );
    cp.failing = true;
    await f.release.follow(good.release);
    await f.release.follow(good.release);
    assert.equal(cp.downloads, 2);
    cp.failing = false;
    now += 5 * 60000;
    await f.release.follow(good.release);
    assert.equal(currentRelease(f.root), y);
    assert.deepEqual(f.exits, [1]);
  } finally {
    cp.close();
    broken.remove();
    good.remove();
    fs.rmSync(f.root, { recursive: true });
  }
});
test('a client refused for another protocol asks the control plane for its release outside the protocol, with its token, and follows it; a control plane that runs no installed release answers none', async () => {
  const packed = packedRelease(x),
    cp = await fakeControlPlane({ [x]: packed.file });
  const f = installed(cp.base);
  try {
    assert.equal(await announcedRelease(cp.base, 'tok'), null);
    await assert.rejects(announcedRelease(cp.base, 'wrong'), /401/);
    cp.running = packed.release;
    assert.deepEqual(await announcedRelease(cp.base, 'tok'), packed.release);
    await f.release.refused();
    assert.equal(currentRelease(f.root), x);
    assert.deepEqual(f.exits, [1]);
  } finally {
    cp.close();
    packed.remove();
    fs.rmSync(f.root, { recursive: true });
  }
});
test('a client that the control plane refuses follows a release that failed on its machine again, 30 minutes after its last failure there at the soonest, since its own release cannot work with that control plane anyway; a client that is let in keeps passing it over', async () => {
  const packed = packedRelease(x),
    cp = await fakeControlPlane({ [x]: packed.file });
  let now = 10_000_000;
  const f = installed(cp.base, () => now);
  try {
    cp.running = packed.release;
    markFailed(f.root, 'client', x, now);
    now += 29 * 60000;
    await f.release.refused();
    await f.release.refused();
    assert.equal(currentRelease(f.root), w);
    assert.equal(cp.downloads, 0);
    assert.equal(
      f.logged.filter((line) => line.includes(`${x} 之前在这台机器上没能正常运行，失败 30 分钟后再试`)).length,
      1,
    );
    now += 2 * 60000;
    await f.release.follow(packed.release);
    assert.equal(currentRelease(f.root), w, 'a client that is let in does not take it again');
    await f.release.refused();
    assert.equal(cp.downloads, 1);
    assert.deepEqual(readTrial(f.root, 'client'), { release: x, previous: w });
    assert.equal(currentRelease(f.root), x);
    assert.deepEqual(f.exits, [1]);
  } finally {
    cp.close();
    packed.remove();
    fs.rmSync(f.root, { recursive: true });
  }
});
test('a client prepares a release that the control plane names without switching to it; one that failed here before is tried again, since the owner asked for the update, and a client that runs no installed release prepares nothing and never follows', async () => {
  const packed = packedRelease(x),
    broken = packedRelease(y, { check: 'fail' }),
    cp = await fakeControlPlane({ [x]: packed.file, [y]: broken.file });
  const f = installed(cp.base);
  try {
    assert.deepEqual(await f.release.prepare({ id: w, sha256: 'a'.repeat(64) }), {});
    assert.equal(cp.downloads, 0);
    assert.deepEqual(await f.release.prepare(packed.release), {});
    assert.ok(fs.existsSync(path.join(layout(f.root).versions, x, 'release.json')));
    assert.equal(currentRelease(f.root), w);
    assert.equal(readTrial(f.root, 'client'), null);
    assert.deepEqual(f.exits, []);
    await assert.rejects(f.release.prepare(broken.release), (e: Thrown) => e.message.includes('加载不了'));
    assert.deepEqual(failedReleases(f.root, 'client'), [y]);
    // An update that the owner asked for tries a release that failed here again: one that still does not load fails the prepare again,
    // and one that failed its trial before is prepared, and is no longer failed here.
    await assert.rejects(f.release.prepare(broken.release), (e: Thrown) => e.message.includes('加载不了'));
    assert.equal(cp.downloads, 2);
    markFailed(f.root, 'client', x);
    assert.deepEqual(await f.release.prepare(packed.release), {});
    assert.deepEqual(failedReleases(f.root, 'client'), [y]);
    const checkout = new ClientRelease({
      installed: null,
      base: cp.base,
      token: 'tok',
      log: () => {},
      exit: () => assert.fail('a checkout never switches'),
    });
    assert.deepEqual(checkout.hello(), { release: null, failedReleases: [] });
    await assert.rejects(checkout.prepare(packed.release), (e: Thrown) => e.code === 'not_installed');
    cp.running = packed.release;
    await checkout.follow(packed.release);
    await checkout.refused();
  } finally {
    cp.close();
    packed.remove();
    broken.remove();
    fs.rmSync(f.root, { recursive: true });
  }
});
