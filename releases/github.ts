import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { assetName, isReleaseId } from './release.ts';
import type { Release } from './release.ts';
// Where the control plane finds the releases that the workflow published (see docs/releases.md): the release pages and downloads of the
// repository on github.com. Not the GitHub API: without a token it allows 60 requests an hour per address, and a control plane whose
// address others share finds them used up. Only the control plane comes here, and only when the owner asks for an update: clients fetch
// releases from the control plane.

// The repository (owner/name), the address of GitHub and the proxy that reaches it: BRIDGE_RELEASE_REPO and BRIDGE_GITHUB_URL, for a fork
// or a test, and BRIDGE_GITHUB_PROXY, for a control plane that reaches github.com only through a proxy.
export type Source = { repo: string; site: string; proxy?: string };
export const sourceFrom = (env: NodeJS.ProcessEnv): Source => ({
  repo: env.BRIDGE_RELEASE_REPO || 'norn-ai/norn',
  site: (env.BRIDGE_GITHUB_URL || 'https://github.com').replace(/\/$/, ''),
  proxy: proxyFrom(env.BRIDGE_GITHUB_PROXY),
});

// BRIDGE_GITHUB_PROXY: the http(s) address of a proxy, such as http://proxy.example:3128; unset means none. Node goes around a proxy
// address that it cannot use, such as host:port without http://, without a word, so such a value is refused here. The error does not
// repeat the value, which may hold a password.
function proxyFrom(value: string | undefined) {
  if (!value) return undefined;
  let protocol;
  try {
    protocol = new URL(value).protocol;
  } catch {}
  if (protocol !== 'http:' && protocol !== 'https:')
    throw Error('BRIDGE_GITHUB_PROXY 应为代理的 http(s) 地址，例如 http://proxy.example:3128');
  return value;
}

// A release as GitHub publishes it: its id, the SHA-256 that its .sha256 holds, and where its asset downloads from.
export type Published = Release & { url: string };

type Options = { proxy?: string; timeoutMs?: number; redirect?: 'follow' | 'manual' };
// As many redirects as fetch follows.
const maxRedirects = 20;
// GETs url, through proxy when one is given, following its redirects unless redirect is manual. timeoutMs bounds all of it, reading the
// body of the answer included. An answer of 400 or more rejects with its status, and the page that comes with it is left out: GitHub
// answers with HTML.
export async function get(url: string, { proxy, timeoutMs = 30000, redirect = 'follow' }: Options = {}) {
  const signal = AbortSignal.timeout(timeoutMs);
  let at = url;
  let res = await request(at, proxy, signal);
  let redirects = 0;
  while (redirect === 'follow' && isRedirect(res)) {
    res.destroy();
    redirects += 1;
    if (redirects > maxRedirects) throw Error(`GitHub 对 ${url} 的跳转超过 ${maxRedirects} 次`);
    at = new URL(res.headers.location!, at).href;
    res = await request(at, proxy, signal);
  }
  if (res.statusCode! >= 400) {
    res.destroy();
    throw Object.assign(Error(`GitHub 对 ${url} 回答 ${res.statusCode}`), { status: res.statusCode });
  }
  return res;
}

// A redirect that says where to go, which fetch would follow.
const isRedirect = (res: IncomingMessage) =>
  [301, 302, 303, 307, 308].includes(res.statusCode!) && res.headers.location !== undefined;

// One GET of url, which follows no redirect. With proxy, the request goes through an agent of Node's own that asks the proxy for an
// http:// address and tunnels to an https:// one with CONNECT. That agent serves this request alone, so no other request of the process
// goes through the proxy; without one, the request takes the agent that all others take. The global switch NODE_USE_ENV_PROXY is not
// used for this: it would send every request of the process through the proxy, those to Feishu and to the model service included.
// When signal aborts, because the time is up, it ends the request, or the answer once that has begun, with its reason: the TimeoutError
// that fetch gave too.
function request(url: string, proxy: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  const client = new URL(url).protocol === 'http:' ? http : https;
  const agent = proxy ? new client.Agent({ proxyEnv: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } }) : undefined;
  return new Promise<IncomingMessage>((resolve, reject) => {
    let answer: IncomingMessage | undefined;
    const req = client.get(url, { agent, headers: { 'user-agent': 'norn' } }, (res) => {
      answer = res;
      resolve(res);
    });
    req.on('error', reject);
    signal.addEventListener('abort', () => (answer ?? req).destroy(signal.reason), { once: true });
  });
}

// The release to update to: the latest one when to is not given, else the one of commit to, the whole hash or its first 12 hex digits at
// least, which name its tag. Rejects with why when there is none, or it lacks its .sha256, or that holds no SHA-256.
export async function findRelease(source: Source, to?: string): Promise<Published> {
  let id: string;
  if (to === undefined) id = await latestRelease(source);
  else if (/^[0-9a-f]{12,40}$/.test(to)) id = to.slice(0, 12);
  else throw Error(`--to 应为提交哈希，至少 12 位小写十六进制数字：${to.slice(0, 50)}`);
  const url = `${source.site}/${source.repo}/releases/download/norn-${id}/${assetName(id)}`;
  let digestFile: string;
  try {
    digestFile = await text(await get(url + '.sha256', { proxy: source.proxy }));
  } catch (e) {
    if (e.status !== 404) throw e;
    throw Error(
      to === undefined
        ? `发布版 norn-${id} 缺少 .sha256`
        : `GitHub 上没有提交 ${to} 的发布版 norn-${id}，或者它缺少 .sha256`,
    );
  }
  const sha256 = digestFile.split(/\s/)[0];
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw Error(`发布版 norn-${id} 的 .sha256 不是 SHA-256`);
  return { id, sha256, url };
}

// The id of the latest release. github.com answers /releases/latest with a redirect to the page of the tag of the latest release, which
// names it, so the redirect is read and not followed; a repository without releases redirects to its list of releases instead.
export async function latestTag(source: Source) {
  const url = `${source.site}/${source.repo}/releases/latest`;
  const res = await get(url, { proxy: source.proxy, redirect: 'manual' });
  res.destroy();
  const location = res.headers.location;
  if (res.statusCode! < 300 || !location) throw Error(`GitHub 对 ${url} 回答 ${res.statusCode}，没有指向最新的发布版`);
  const tag = /\/releases\/tag\/([^/]+)$/.exec(new URL(location, url).pathname)?.[1];
  if (!tag) throw Error(`仓库 ${source.repo} 还没有发布版`);
  return decodeURIComponent(tag);
}
async function latestRelease(source: Source) {
  const name = await latestTag(source),
    id = name.replace(/^norn-/, '');
  if (!name.startsWith('norn-') || !isReleaseId(id)) throw Error(`最新的发布版 ${name} 不是 norn 的发布版`);
  return id;
}

// Downloads url from the GitHub of source, following GitHub's redirect to its storage, into file.
export async function downloadTo(source: Source, url: string, file: string) {
  await pipeline(await get(url, { proxy: source.proxy, timeoutMs: 600000 }), fs.createWriteStream(file));
}
