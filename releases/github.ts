import { assetName, isReleaseId, saveBody } from './release.ts';
import type { Release } from './release.ts';
// Where the control plane finds the releases that the workflow published (see docs/releases.md): the release pages and downloads of the
// repository on github.com. Not the GitHub API: without a token it allows 60 requests an hour per address, and a control plane whose
// address others share finds them used up. Only the control plane comes here, and only when the owner asks for an update: clients fetch
// releases from the control plane.

// The repository (owner/name) and the address of GitHub: BRIDGE_RELEASE_REPO and BRIDGE_GITHUB_URL, for a fork or a test.
export type Source = { repo: string; site: string };
export const sourceFrom = (env: NodeJS.ProcessEnv): Source => ({
  repo: env.BRIDGE_RELEASE_REPO || 'norn-ai/norn',
  site: (env.BRIDGE_GITHUB_URL || 'https://github.com').replace(/\/$/, ''),
});
// A release as GitHub publishes it: its id, the SHA-256 that its .sha256 holds, and where its asset downloads from.
export type Published = Release & { url: string };

type Options = { timeoutMs?: number; redirect?: 'follow' | 'manual' };
// GETs url. An answer of 400 or more rejects with its status, and the page that comes with it is left out: GitHub answers with HTML.
async function get(url: string, { timeoutMs = 30000, redirect = 'follow' }: Options = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'norn' },
    redirect,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status >= 400) {
    await res.body?.cancel();
    throw Object.assign(Error(`GitHub 对 ${url} 回答 ${res.status}`), { status: res.status });
  }
  return res;
}

// The release to update to: the latest one when to is not given, else the one of commit to, the whole hash or its first 12 hex digits at
// least, which name its tag. Rejects with why when there is none, or it lacks its .sha256, or that holds no SHA-256.
export async function findRelease(source: Source, to?: string): Promise<Published> {
  let id: string;
  if (to === undefined) id = await latestRelease(source);
  else if (/^[0-9a-f]{12,40}$/.test(to)) id = to.slice(0, 12);
  else throw Error(`--to 应为提交哈希，至少 12 位小写十六进制数字：${to.slice(0, 50)}`);
  const url = `${source.site}/${source.repo}/releases/download/norn-${id}/${assetName(id)}`;
  let text: string;
  try {
    text = await (await get(url + '.sha256')).text();
  } catch (e) {
    if (e.status !== 404) throw e;
    throw Error(
      to === undefined
        ? `发布版 norn-${id} 缺少 .sha256`
        : `GitHub 上没有提交 ${to} 的发布版 norn-${id}，或者它缺少 .sha256`,
    );
  }
  const sha256 = text.split(/\s/)[0];
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw Error(`发布版 norn-${id} 的 .sha256 不是 SHA-256`);
  return { id, sha256, url };
}

// The id of the latest release. github.com answers /releases/latest with a redirect to the page of the tag of the latest release, which
// names it, so the redirect is read and not followed; a repository without releases redirects to its list of releases instead.
async function latestRelease(source: Source) {
  const url = `${source.site}/${source.repo}/releases/latest`;
  const res = await get(url, { redirect: 'manual' });
  await res.body?.cancel();
  const location = res.headers.get('location');
  if (res.status < 300 || !location) throw Error(`GitHub 对 ${url} 回答 ${res.status}，没有指向最新的发布版`);
  const tag = /\/releases\/tag\/([^/]+)$/.exec(new URL(location, url).pathname)?.[1];
  if (!tag) throw Error(`仓库 ${source.repo} 还没有发布版`);
  const name = decodeURIComponent(tag),
    id = name.replace(/^norn-/, '');
  if (!name.startsWith('norn-') || !isReleaseId(id)) throw Error(`最新的发布版 ${name} 不是 norn 的发布版`);
  return id;
}

// Downloads url, following GitHub's redirect to its storage, into file.
export async function downloadTo(url: string, file: string) {
  await saveBody(await get(url, { timeoutMs: 600000 }), file);
}
