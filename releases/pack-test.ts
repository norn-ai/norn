import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pack } from './pack.ts';
import { stage, check, assetName } from './release.ts';
import { assert } from '../testing/fixtures.ts';
import { fakeRoot, fakeNpm, workingTreeRepo } from '../testing/releases.ts';
test('a release is packed from the commit of a checkout: its files, the built console, the production packages and a release.json that names its id and commit, as norn-<id>.tar.gz with its SHA-256; staged on a machine, its control plane and its client load', async () => {
  const repo = workingTreeRepo(),
    npm = fakeNpm(),
    out = fakeRoot(),
    root = fakeRoot();
  try {
    const packed = await pack(repo.dir, out, npm.env),
      id = repo.first.slice(0, 12);
    assert.deepEqual(packed, { id, file: path.join(out, assetName(id)), sha256: packed.sha256 });
    assert.equal(fs.readFileSync(packed.file + '.sha256', 'utf8'), `${packed.sha256}  ${assetName(id)}\n`);
    assert.match(npm.log(), / ci --omit=dev --ignore-scripts/);
    const listed = execFileSync('tar', ['-tzf', packed.file], { encoding: 'utf8' }).split('\n');
    for (const file of [
      './release.json',
      './bin/bridge-server.ts',
      './web/dist/index.html',
      './node_modules',
      './package-lock.json',
    ])
      assert.ok(listed.includes(file), file);
    assert.equal(
      listed.some((file) => file.startsWith('./state/') || file.startsWith('./.git/')),
      false,
    );
    const dir = await stage(root, packed, async (file) => fs.copyFileSync(packed.file, file));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8')), {
      release: id,
      commit: repo.first,
    });
    await check(dir, 'server');
    await check(dir, 'client');
    await assert.rejects(pack(repo.dir, out, { ...npm.env, PATH: '/nonexistent' }));
    fs.rmSync(path.join(repo.dir, 'web', 'dist'), { recursive: true });
    await assert.rejects(pack(repo.dir, out, npm.env), /先运行 npm run build/);
  } finally {
    for (const done of [repo.remove, npm.remove]) done();
    for (const dir of [out, root]) fs.rmSync(dir, { recursive: true });
  }
});
