import { failedReleases, failures, forgetFailed, markFailed, startTrial } from './launcher.mts';
import { stage, check, prune, releaseOf, signalUp, saveBody } from './release.ts';
import type { Installation, Release } from './release.ts';
// How the client of a machine keeps to the release that the control plane runs (see docs/releases.md). It learns that release from the
// answer to its hello, or, when the control plane refuses it for another protocol, from the release endpoints, which no version changes
// (see the history of protocol in link.ts): GET <base> answers the release, GET <base>/<id> its asset, both with the machine's token. It
// fetches releases only from the control plane, never from GitHub. It uses only Node's built-in modules, like the client.

// The base of the release endpoints for a client whose config has url, the client endpoint of the control plane (ws(s)://<host>/api/client):
// the same address over http(s), with /release after its path.
export function releaseUrl(url: string) {
  const u = new URL(url);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = u.pathname.replace(/\/$/, '') + '/release';
  u.search = '';
  u.hash = '';
  return u.href;
}

async function get(url: string, token: string, timeoutMs: number) {
  const res = await fetch(url, {
    headers: { authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.ok || res.status === 404) return res;
  const answer = await res.text().catch(() => '');
  throw Error(`控制面回答 ${res.status}：${answer.slice(0, 200)}`);
}

// The release that the control plane at base runs, or null when it runs none that is installed (it answers 404 then).
export async function announcedRelease(base: string, token: string) {
  const res = await get(base, token, 30000);
  if (res.status === 404) return null;
  const release = releaseOf(await res.json());
  if (!release) throw Error('控制面回答的发布版无效');
  return release;
}

// Downloads the asset of release id from the control plane at base into file.
async function fetchAsset(base: string, token: string, id: string, file: string) {
  const res = await get(`${base}/${id}`, token, 600000);
  if (res.status === 404) throw Error(`控制面没有 ${id} 的安装包`);
  await saveBody(res, file);
}

type Deps = {
  // The installed release that the client runs, null for a client that runs from a checkout, which never updates itself.
  installed: Installation | null;
  base: string;
  token: string;
  log: (line: string) => void;
  // Ends the process once it switched: its service starts it again, and the launcher runs the release it switched to.
  exit: () => void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};
// How long a release that could not be fetched or staged waits before the client tries it again: a refused client asks at every
// reconnect, every 30 seconds at most, and should not download the asset that often.
const retryMs = 5 * 60000;
// How long after its latest failure here a client that the control plane refuses tries that release again (see follow): long enough that
// a release that cannot run here does not keep the machine switching back and forth, short enough that a passing outage strands no one.
const retryFailedMs = 30 * 60000;
export class ClientRelease {
  declare deps: Required<Deps>;
  declare following: Promise<void> | null;
  declare lastFailure: { id: string; at: number } | null;
  declare reported: Set<string>;
  constructor(deps: Deps) {
    this.deps = { env: process.env, now: Date.now, ...deps };
    this.following = null;
    this.lastFailure = null;
    this.reported = new Set();
  }
  // What the hello says of releases (see ControlApi in link.ts).
  hello() {
    const { installed } = this.deps;
    return {
      release: installed?.release ?? null,
      failedReleases: installed ? failedReleases(installed.root, 'client') : [],
    };
  }
  // A hello succeeded, whose answer names release, the one that the control plane runs: the client is up, and follows it.
  connected(release: Release | null) {
    const { installed, env } = this.deps;
    if (installed) signalUp(installed.release, env);
    void this.follow(release);
  }
  // The control plane refused the client for another protocol: it asks for the release outside the protocol, and follows it.
  async refused() {
    if (!this.deps.installed) return;
    try {
      await this.follow(await announcedRelease(this.deps.base, this.deps.token), { refused: true });
    } catch (e) {
      this.deps.log(`没能向控制面问到它运行的发布版：${e.message}`);
    }
  }
  // Switches to release, the one that the control plane runs, when it is another than this client's: it stages and checks it, starts its
  // trial (see launcher.mts) and exits; one switch runs at a time. A release whose latest trial here failed is passed over by a client that
  // the control plane lets in, which works as it is. A client that the control plane refuses cannot work at all with its own release, and
  // the failure may have come from outside the release (a network that was down, a control plane that went back during the trial), so it
  // tries the release again once retryFailedMs passed since that failure.
  follow(release: Release | null, { refused = false } = {}) {
    const { installed, log, now } = this.deps;
    if (!installed || !release || release.id === installed.release) return Promise.resolve();
    const failure = failures(installed.root, 'client').find((f) => f.release === release.id);
    if (failure && !(refused && now() - failure.at >= retryFailedMs)) {
      const key = `${failure.release} ${failure.at} ${refused}`;
      if (!this.reported.has(key))
        log(
          refused
            ? `控制面运行 ${release.id}，拒绝了这台机器的客户端；${failedHere(release.id)}，失败 30 分钟后再试`
            : `控制面运行 ${release.id}，${failedHere(release.id)}，不切换过去`,
        );
      this.reported.add(key);
      return Promise.resolve();
    }
    if (this.following) return this.following;
    if (this.lastFailure?.id === release.id && now() - this.lastFailure.at < retryMs) return Promise.resolve();
    this.following = this.switchTo(installed, release).finally(() => {
      this.following = null;
    });
    return this.following;
  }
  async switchTo(installed: Installation, release: Release) {
    try {
      await this.ready(installed, release);
    } catch (e) {
      this.lastFailure = { id: release.id, at: this.deps.now() };
      this.deps.log(`没能切换到控制面运行的 ${release.id}：${e.message}`);
      return;
    }
    this.deps.log(`切换到控制面运行的 ${release.id}，退出后由服务以它重新启动`);
    startTrial(installed.root, 'client', { release: release.id, previous: installed.release });
    this.deps.exit();
  }
  // Stages release from the control plane, without switching to it, for the control plane that is about to switch (see Updates). The
  // update is the owner's decision to try the release, so one that failed here before is tried again: its failure is forgotten, and the
  // client follows it once the control plane runs it. One that does not load here fails again, and stops the update.
  async prepare(release: Release) {
    const { installed } = this.deps;
    if (!installed) throw coded('not_installed', '这台机器的客户端不是按发布版安装的，不会自己更新');
    if (release.id === installed.release) return {};
    forgetFailed(installed.root, 'client', release.id);
    await this.ready(installed, release);
    return {};
  }
  // Stages release and checks that it loads; one that does not load here counts as failed here, as one that did not come up.
  async ready(installed: Installation, release: Release) {
    const { base, token } = this.deps;
    const dir = await stage(installed.root, release, (file) => fetchAsset(base, token, release.id, file));
    try {
      await check(dir, 'client');
    } catch (e) {
      markFailed(installed.root, 'client', release.id, this.deps.now());
      throw e;
    }
    prune(installed.root);
  }
}
const failedHere = (id: string) => `${id} 之前在这台机器上没能正常运行`;
const coded = (code: string, message: string) => Object.assign(Error(message), { code });
