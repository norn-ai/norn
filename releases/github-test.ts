import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { findRelease, downloadTo } from './github.ts';
import { assert, type Thrown } from '../testing/fixtures.ts';
import { fakeGitHub, fakeRoot } from '../testing/releases.ts';
const [a, b, c] = ['0f9e8d7c6b5a', '0000000aaaaa', '0000000bbbbb'];
test('the latest release is the one GitHub names latest, with the URL of its asset and the SHA-256 that its .sha256 holds; the asset downloads through the redirect that GitHub answers with', async () => {
  const github = await fakeGitHub([
    { id: a, body: 'asset of a' },
    { id: b, body: 'asset of b' },
  ]);
  const root = fakeRoot();
  try {
    const latest = await findRelease(github.source);
    assert.deepEqual(latest, {
      id: b,
      sha256: github.digest(b),
      url: `${github.url}/download/norn-${b}/norn-${b}.tar.gz`,
    });
    const file = path.join(root, 'asset');
    await downloadTo(latest.url, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'asset of b');
    assert.ok(github.requests.every((r) => r.userAgent === 'norn'));
    assert.ok(github.requests.some((r) => r.url.startsWith('/objects/')));
  } finally {
    github.close();
    fs.rmSync(root, { recursive: true });
  }
});
test('a release is found by its commit, the whole hash or a prefix of at least seven hex digits; one that no release has, or that two have, or that is no commit is refused with why', async () => {
  const github = await fakeGitHub([{ id: a }, { id: b }, { id: c }], { other: ['v1.0'] });
  try {
    assert.equal((await findRelease(github.source, a + 'd'.repeat(28))).id, a);
    assert.equal((await findRelease(github.source, a.slice(0, 7))).id, a);
    for (const [to, error] of [
      ['1234567', /没有找到提交 1234567 的发布版/],
      ['0000000', /0000000 对应不止一个发布版/],
      ['xyz', /应为提交哈希/],
      ['0f9e8d', /应为提交哈希/],
    ] as const)
      await assert.rejects(findRelease(github.source, to), (e: Thrown) => error.test(e.message), to);
  } finally {
    github.close();
  }
});
test('a repository without releases, a release without its asset or its .sha256, and a digest that is not a SHA-256 are refused with why', async () => {
  const none = await fakeGitHub([]);
  const partial = await fakeGitHub([{ id: a, missing: 'sha256' }]);
  const bad = await fakeGitHub([{ id: a, digest: 'not a digest' }]);
  try {
    await assert.rejects(findRelease(none.source), /还没有发布版/);
    await assert.rejects(findRelease(partial.source), new RegExp(`norn-${a} 缺少安装包或它的 .sha256`));
    await assert.rejects(findRelease(bad.source), new RegExp(`norn-${a} 的 .sha256 不是 SHA-256`));
  } finally {
    for (const github of [none, partial, bad]) github.close();
  }
});
