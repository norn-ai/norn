import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { findRelease, downloadTo, sourceFrom } from './github.ts';
import { assert, type Thrown } from '../testing/fixtures.ts';
import { fakeGitHub, fakeProxy, fakeRoot } from '../testing/releases.ts';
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
    await downloadTo(github.source, latest.url, file);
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
    await assert.rejects(downloadTo(assetless.source, release.url, path.join(root, 'asset')), /回答 404/);
    await assert.rejects(findRelease(bad.source), new RegExp(`norn-${a} 的 .sha256 不是 SHA-256`));
    await assert.rejects(findRelease(limited.source), /GitHub 对 .*\/releases\/latest 回答 429/);
  } finally {
    for (const github of [none, foreign, partial, assetless, bad, limited]) github.close();
    fs.rmSync(root, { recursive: true });
  }
});
test('with BRIDGE_GITHUB_PROXY the requests to GitHub go through that proxy: the latest redirect, the .sha256 and the asset, with their redirects to storage; without it they go straight, and the other requests of the process never go through it', async () => {
  const github = await fakeGitHub([{ id: a, body: 'asset of a' }]);
  const proxy = await fakeProxy();
  const root = fakeRoot();
  try {
    const proxied = sourceFrom({ BRIDGE_GITHUB_URL: github.url, BRIDGE_GITHUB_PROXY: proxy.url });
    const release = await findRelease(proxied);
    await downloadTo(proxied, release.url, path.join(root, 'asset'));
    assert.equal(fs.readFileSync(path.join(root, 'asset'), 'utf8'), 'asset of a');
    assert.deepEqual(proxy.requests, [
      `${github.url}/norn-ai/norn/releases/latest`,
      `${release.url}.sha256`,
      `${github.url}/objects/norn-${a}.tar.gz.sha256`,
      release.url,
      `${github.url}/objects/norn-${a}.tar.gz`,
    ]);
    assert.ok(github.requests.every((r) => r.userAgent === 'norn'));

    await (await fetch(`${github.url}/elsewhere`)).text();
    const direct = sourceFrom({ BRIDGE_GITHUB_URL: github.url });
    await downloadTo(direct, (await findRelease(direct)).url, path.join(root, 'direct'));
    assert.equal(fs.readFileSync(path.join(root, 'direct'), 'utf8'), 'asset of a');
    assert.equal(github.requests.length, 11);
    assert.equal(proxy.requests.length, 5, 'nothing else went through the proxy');
  } finally {
    proxy.close();
    github.close();
    fs.rmSync(root, { recursive: true });
  }
});
test('the repository, the address of GitHub and the proxy to it come from BRIDGE_RELEASE_REPO, BRIDGE_GITHUB_URL and BRIDGE_GITHUB_PROXY, else norn-ai/norn on github.com, reached straight; a proxy that is no http(s) address is refused, since Node would go around it', () => {
  assert.deepEqual(sourceFrom({}), { repo: 'norn-ai/norn', site: 'https://github.com', proxy: undefined });
  assert.deepEqual(
    sourceFrom({
      BRIDGE_RELEASE_REPO: 'someone/norn',
      BRIDGE_GITHUB_URL: 'http://127.0.0.1:9/',
      BRIDGE_GITHUB_PROXY: 'http://proxy.example:3128',
    }),
    { repo: 'someone/norn', site: 'http://127.0.0.1:9', proxy: 'http://proxy.example:3128' },
  );
  for (const proxy of ['proxy.example:3128', 'socks5://proxy.example:1080', 'no address'])
    assert.throws(
      () => sourceFrom({ BRIDGE_GITHUB_PROXY: proxy }),
      /BRIDGE_GITHUB_PROXY 应为代理的 http\(s\) 地址/,
      proxy,
    );
});
