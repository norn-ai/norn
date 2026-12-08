import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { findRelease, downloadTo, sourceFrom } from './github.ts';
import { assert, type Thrown } from '../testing/fixtures.ts';
import { fakeGitHub, fakeRoot } from '../testing/releases.ts';
const [a, b] = ['0f9e8d7c6b5a', '0000000bbbbb'];
test('the latest release is the tag that github.com redirects /releases/latest to, read without following the redirect and without the GitHub API; its .sha256 and its asset come from the download address of that tag, through the redirect to storage', async () => {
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
      url: `${github.url}/norn-ai/norn/releases/download/norn-${b}/norn-${b}.tar.gz`,
    });
    const file = path.join(root, 'asset');
    await downloadTo(latest.url, file);
    assert.equal(fs.readFileSync(file, 'utf8'), 'asset of b');
    assert.ok(github.requests.every((r) => r.userAgent === 'norn'));
    assert.ok(github.requests.some((r) => r.url.startsWith('/objects/')));
    assert.ok(!github.requests.some((r) => r.url.includes('/releases/tag/')), 'the redirect of latest is not followed');
    assert.ok(!github.requests.some((r) => r.url.startsWith('/repos/')), 'no request goes to the GitHub API');
  } finally {
    github.close();
    fs.rmSync(root, { recursive: true });
  }
});
test('a release is found by its commit, the whole hash or its first 12 hex digits at least, which name its tag; a commit that has no release, or a shorter prefix or what is no commit, is refused with why', async () => {
  const github = await fakeGitHub([{ id: a }, { id: b }]);
  try {
    assert.equal((await findRelease(github.source, a + 'd'.repeat(28))).id, a);
    assert.equal((await findRelease(github.source, a)).id, a);
    for (const [to, error] of [
      ['123456789abc', /没有提交 123456789abc 的发布版 norn-123456789abc/],
      ['0f9e8d7', /至少 12 位/],
      ['xyz', /应为提交哈希/],
      ['0F9E8D7C6B5A', /应为提交哈希/],
    ] as const)
      await assert.rejects(findRelease(github.source, to), (e: Thrown) => error.test(e.message), to);
  } finally {
    github.close();
  }
});
test('a repository without releases, a latest release that is not norn’s, a release without its .sha256 or its asset, a digest that is not a SHA-256 and an answer of GitHub that is an error are refused with why', async () => {
  const none = await fakeGitHub([]);
  const foreign = await fakeGitHub([{ id: a }], { latest: 'v1.0' });
  const partial = await fakeGitHub([{ id: a, missing: 'sha256' }]);
  const assetless = await fakeGitHub([{ id: a, missing: 'asset' }]);
  const bad = await fakeGitHub([{ id: a, digest: 'not a digest' }]);
  const limited = await fakeGitHub([{ id: a }], { status: 429 });
  const root = fakeRoot();
  try {
    await assert.rejects(findRelease(none.source), /仓库 norn-ai\/norn 还没有发布版/);
    await assert.rejects(findRelease(foreign.source), /最新的发布版 v1.0 不是 norn 的发布版/);
    await assert.rejects(findRelease(partial.source), new RegExp(`发布版 norn-${a} 缺少 .sha256`));
    const release = await findRelease(assetless.source);
    await assert.rejects(downloadTo(release.url, path.join(root, 'asset')), /回答 404/);
    await assert.rejects(findRelease(bad.source), new RegExp(`norn-${a} 的 .sha256 不是 SHA-256`));
    await assert.rejects(findRelease(limited.source), /GitHub 对 .*\/releases\/latest 回答 429/);
  } finally {
    for (const github of [none, foreign, partial, assetless, bad, limited]) github.close();
    fs.rmSync(root, { recursive: true });
  }
});
test('the repository and the address of GitHub come from BRIDGE_RELEASE_REPO and BRIDGE_GITHUB_URL, for a fork or a test, else norn-ai/norn on github.com', () => {
  assert.deepEqual(sourceFrom({}), { repo: 'norn-ai/norn', site: 'https://github.com' });
  assert.deepEqual(sourceFrom({ BRIDGE_RELEASE_REPO: 'someone/norn', BRIDGE_GITHUB_URL: 'http://127.0.0.1:9/' }), {
    repo: 'someone/norn',
    site: 'http://127.0.0.1:9',
  });
});
