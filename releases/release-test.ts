import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { installation, stage, check, prune, assetFile, stagedDigest, releaseOf } from './release.ts';
import { layout, pointCurrent, startTrial } from './launcher.mts';
import { stateDir } from '../store/core.ts';
import { assert, bridgeDir, type Thrown } from '../testing/fixtures.ts';
import { fakeRoot, fakeRelease, idOf, packedRelease } from '../testing/releases.ts';
const [a, b] = [idOf(10), idOf(11)];
test('a code directory is installed as a release when it is versions/<id> of an installation with a release.json that names that id, also when it is reached through current; the state directory of an installed control plane is beside the versions, not in them', () => {
  const root = fakeRoot();
  try {
    const dir = fakeRelease(root, a);
    pointCurrent(root, a);
    const installed = { root: fs.realpathSync(root), release: a, commit: a.padEnd(40, '0') };
    assert.deepEqual(installation(dir), installed);
    assert.deepEqual(installation(layout(root).current), installed);
    assert.equal(stateDir({}, installation(dir)), path.join(fs.realpathSync(root), 'state'));
    assert.equal(stateDir({ BRIDGE_STATE: '/elsewhere' }, installation(dir)), '/elsewhere');
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ release: b, commit: 'x' }));
    assert.equal(installation(dir), null);
    fs.rmSync(path.join(dir, 'release.json'));
    assert.equal(installation(dir), null);
    const elsewhere = path.join(root, 'checkout');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'release.json'), JSON.stringify({ release: 'checkout', commit: 'x' }));
    assert.equal(installation(elsewhere), null);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('a release is what names an id of twelve hex digits and a SHA-256, and nothing else', () => {
  const sha256 = 'a'.repeat(64);
  assert.deepEqual(releaseOf({ id: a, sha256, more: 1 }), { id: a, sha256 });
  for (const v of [
    null,
    {},
    { id: a },
    { id: 'A'.repeat(12), sha256 },
    { id: a, sha256: 'x' },
    { id: '../' + a, sha256 },
  ])
    assert.equal(releaseOf(v), null, JSON.stringify(v));
});
test('staging a release fetches its asset, keeps it when its SHA-256 is the one named, and unpacks it into versions/<id>; a release staged already is not fetched again', async () => {
  const root = fakeRoot(),
    packed = packedRelease(a);
  try {
    let fetched = 0;
    const fetchAsset = async (file: string) => {
      fetched++;
      fs.copyFileSync(packed.file, file);
    };
    const dir = await stage(root, packed.release, fetchAsset);
    assert.equal(dir, path.join(root, 'versions', a));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8')).release, a);
    assert.ok(fs.existsSync(path.join(dir, 'bin', 'bridge-client.ts')));
    assert.deepEqual(fs.readFileSync(assetFile(root, a)), fs.readFileSync(packed.file));
    assert.equal(stagedDigest(root, a), packed.release.sha256);
    assert.equal(await stage(root, packed.release, fetchAsset), dir);
    assert.equal(fetched, 1);
    assert.deepEqual(fs.readdirSync(path.join(root, 'versions')), [a]);
    assert.deepEqual(fs.readdirSync(path.join(root, 'assets')).sort(), [`norn-${a}.tar.gz`, `norn-${a}.tar.gz.sha256`]);
  } finally {
    fs.rmSync(root, { recursive: true });
    packed.remove();
  }
});
test('staging fails and leaves nothing behind when the asset cannot be fetched, has another SHA-256 than the one named, or holds another release', async () => {
  const packed = packedRelease(a),
    other = packedRelease(b);
  const cases: [string, Parameters<typeof stage>[1], Parameters<typeof stage>[2], RegExp][] = [
    [
      'not fetched',
      packed.release,
      async () => {
        throw Error('连不上');
      },
      /连不上/,
    ],
    [
      'another digest',
      { id: a, sha256: 'f'.repeat(64) },
      async (file) => fs.copyFileSync(packed.file, file),
      new RegExp(`${a} 的安装包校验不一致`),
    ],
    [
      'another release',
      { id: a, sha256: other.release.sha256 },
      async (file) => fs.copyFileSync(other.file, file),
      new RegExp(`安装包里是 ${b}，不是 ${a}`),
    ],
  ];
  try {
    for (const [what, release, fetchAsset, error] of cases) {
      const root = fakeRoot();
      try {
        await assert.rejects(stage(root, release, fetchAsset), (e: Thrown) => error.test(e.message), what);
        assert.deepEqual(fs.readdirSync(path.join(root, 'versions')), [], what);
        assert.deepEqual(fs.readdirSync(path.join(root, 'assets')), [], what);
      } finally {
        fs.rmSync(root, { recursive: true });
      }
    }
  } finally {
    packed.remove();
    other.remove();
  }
});
test('a staged release is checked by starting the entry of a role with --check, which fails with what it wrote on stderr', async () => {
  const root = fakeRoot();
  try {
    await check(fakeRelease(root, a), 'server');
    await assert.rejects(
      check(fakeRelease(root, b, { check: 'fail' }), 'client'),
      (e: Thrown) => e.message === `${b} 在这台机器上加载不了：cannot load ${b}`,
    );
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('pruning keeps the release of current, those of a trial and the most recently staged others, and removes the rest with their assets and what an interrupted staging left', async () => {
  const root = fakeRoot();
  try {
    const ids = [...Array(8).keys()].map(idOf);
    for (const [n, id] of ids.entries()) {
      fakeRelease(root, id);
      fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
      fs.writeFileSync(assetFile(root, id), '');
      fs.writeFileSync(assetFile(root, id) + '.sha256', '');
      const at = new Date(Date.UTC(2026, 0, 1 + n));
      fs.utimesSync(path.join(root, 'versions', id), at, at);
    }
    const leftover = path.join(root, 'versions', `.${idOf(9)}.123.part`);
    fs.mkdirSync(leftover);
    const old = new Date(Date.now() - 2 * 3600000);
    fs.utimesSync(leftover, old, old);
    startTrial(root, 'server', { release: ids[2], previous: ids[1] });
    pointCurrent(root, ids[0]);
    prune(root, 2);
    const kept = [ids[0], ids[1], ids[2], ids[6], ids[7]];
    assert.deepEqual(fs.readdirSync(path.join(root, 'versions')).sort(), [...kept].sort());
    assert.deepEqual(
      fs.readdirSync(path.join(root, 'assets')).sort(),
      kept.flatMap((id) => [`norn-${id}.tar.gz`, `norn-${id}.tar.gz.sha256`]).sort(),
    );
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
test('the entries of this repository load with --check and exit 0 at once: the client without reading its config, the control plane before it touches its state directory or listens', async () => {
  const scratch = fakeRoot(),
    state = path.join(scratch, 'state');
  // Were --check ignored, the control plane would make this state directory and listen on a port of its own choosing.
  Object.assign(process.env, {
    BRIDGE_STATE: state,
    PORT: '0',
    BIND: '127.0.0.1',
    BRIDGE_CLIENT_CONFIG: path.join(scratch, 'none.json'),
  });
  try {
    await check(bridgeDir, 'client', 20000);
    await check(bridgeDir, 'server', 20000);
    assert.equal(fs.existsSync(state), false);
  } finally {
    fs.rmSync(scratch, { recursive: true });
  }
});
