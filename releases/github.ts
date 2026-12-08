import { assetName, isReleaseId, saveBody } from './release.ts';
import type { Release } from './release.ts';
// Where the control plane finds the releases that the workflow published (see docs/releases.md): the GitHub releases of the repository,
// read through the GitHub API without a token, which a public repository needs no more than the 60 requests an hour that it allows. Only
// the control plane comes here, and only when the owner asks for an update: clients fetch releases from the control plane.

// The repository (owner/name) and the address of the GitHub API: BRIDGE_RELEASE_REPO and BRIDGE_GITHUB_API, for a fork or a test.
export type Source = { repo: string; api: string };
export const sourceFrom = (env: NodeJS.ProcessEnv): Source => ({
  repo: env.BRIDGE_RELEASE_REPO || 'norn-ai/norn',
  api: (env.BRIDGE_GITHUB_API || 'https://api.github.com').replace(/\/$/, ''),
});
// A release as GitHub publishes it: its id, the SHA-256 that its .sha256 holds, and where its asset downloads from.
export type Published = Release & { url: string };
type Described = { tag_name?: unknown; assets?: { name?: unknown; browser_download_url?: unknown }[] };

const headers = { accept: 'application/vnd.github+json', 'user-agent': 'norn' };

async function get(url: string, timeoutMs = 30000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const answer = await res.text().catch(() => '');
    throw Object.assign(Error(`GitHub 回答 ${res.status}：${answer.slice(0, 200)}`), { status: res.status });
  }
  return res;
}

// The release to update to: the latest one when to is not given, else the one of commit to, the whole hash or a prefix of at least seven
// hex digits, among the 100 latest releases. Rejects with why when there is none, or several, or the release lacks its asset or its
// .sha256.
export async function findRelease(source: Source, to?: string): Promise<Published> {
  const releases = `${source.api}/repos/${source.repo}/releases`;
  if (to === undefined) {
    try {
      return await published((await (await get(`${releases}/latest`)).json()) as Described);
    } catch (e) {
      throw e.status === 404 ? Error(`仓库 ${source.repo} 还没有发布版`) : e;
    }
  }
  if (!/^[0-9a-f]{7,40}$/.test(to)) throw Error(`--to 应为提交哈希，至少 7 位小写十六进制数字：${to.slice(0, 50)}`);
  const listed = (await (await get(`${releases}?per_page=100`)).json()) as Described[],
    tag = `norn-${to.slice(0, 12)}`,
    found = listed.filter((r) => typeof r.tag_name === 'string' && r.tag_name.startsWith(tag));
  if (!found.length) throw Error(`没有找到提交 ${to} 的发布版（在最近 100 个发布版里找的）`);
  if (found.length > 1) throw Error(`${to} 对应不止一个发布版，请多写几位提交哈希`);
  return published(found[0]);
}

// The release that GitHub describes, with the SHA-256 that its .sha256 holds.
async function published(described: Described): Promise<Published> {
  const tag = String(described.tag_name),
    id = tag.replace(/^norn-/, '');
  if (!isReleaseId(id)) throw Error(`${tag} 不是 norn 的发布版`);
  const url = (name: string) => {
    const asset = described.assets?.find((a) => a.name === name)?.browser_download_url;
    return typeof asset === 'string' ? asset : null;
  };
  const asset = url(assetName(id)),
    digestUrl = url(assetName(id) + '.sha256');
  if (!asset || !digestUrl) throw Error(`发布版 ${tag} 缺少安装包或它的 .sha256`);
  const sha256 = (await (await get(digestUrl)).text()).split(/\s/)[0];
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw Error(`发布版 ${tag} 的 .sha256 不是 SHA-256`);
  return { id, sha256, url: asset };
}

// Downloads url, following GitHub's redirect to its storage, into file.
export async function downloadTo(url: string, file: string) {
  await saveBody(await get(url, 600000), file);
}
