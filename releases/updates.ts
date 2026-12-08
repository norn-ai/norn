import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { readTrial, startTrial } from './launcher.mts';
import { stage, check, prune, stagedDigest, assetFile, isReleaseId } from './release.ts';
import type { Installation, Release } from './release.ts';
import type { Published } from './github.ts';
import type { Machine } from '../store/state.ts';
// How the control plane updates itself and the machines to a release (see docs/releases.md), when the owner asks for it (POST /api/update,
// `norn update`): it stages the release from GitHub and checks that it loads, before it tells anyone; then it has the client of every
// connected machine prepare the release from it; once all of them are ready, or after prepareMs (a machine asleep may hold a connection
// that answers nothing), it switches to the release on trial (see launcher.mts) and restarts. The clients switch once they see that the
// control plane runs it (see follow.ts). A client that says that it cannot prepare the release stops the update: a client that cannot run
// the release that the control plane runs may be refused by it, and a machine that nobody reaches but through its client, such as one
// without ssh, would then be stranded.
//
// The record of the latest update is kept in the state directory (update.json), so that the control plane that starts after the switch
// can tell how it ended: it runs the release (done, once its trial passed), or the one before it, because the launcher went back.

// How each connected machine answered: ready, failed (with why), skipped (its client runs no installed release, so it never follows), or
// no_answer within the time given.
export type MachineUpdate = {
  id: string;
  name: string;
  state: 'preparing' | 'ready' | 'failed' | 'skipped' | 'no_answer';
  error?: string;
};
export type UpdateRecord = {
  release: string;
  from: string;
  startedAt: number;
  state: 'preparing' | 'switching' | 'done' | 'failed';
  error?: string;
  machines: MachineUpdate[];
};
type Deps = {
  // The installed release that the control plane runs, null for one that runs from a checkout, which never updates itself.
  installed: Installation | null;
  // Where the record of the latest update is kept.
  file: string;
  // The release on GitHub: the latest one, or that of commit to (see findRelease), and how its asset downloads.
  find: (to?: string) => Promise<Published>;
  download: (url: string, file: string) => Promise<void>;
  connected: () => Machine[];
  prepare: (m: Machine, release: Release, timeoutMs: number) => Promise<unknown>;
  // Stops the control plane as SIGTERM does; its service starts it again, on the release that current names.
  restart: () => void;
  log: (message: string, level?: 'info' | 'error') => void;
  prepareMs?: number;
  now?: () => number;
};
// The path of the release endpoints, under the client endpoint (see answerRelease).
export const releasePath = '/api/client/release';

export class Updates {
  declare deps: Required<Deps>;
  // The release that an update in this process is going to, while it lasts.
  declare busy: string | null;
  constructor(deps: Deps) {
    this.deps = { prepareMs: 60000, now: Date.now, ...deps };
    this.busy = null;
  }
  // The release that the control plane runs with the SHA-256 of its asset, which the clients need to follow it; null when it runs none
  // that is installed, or the installation does not hold its asset.
  running(): Release | null {
    const { installed } = this.deps;
    const sha256 = installed && stagedDigest(installed.root, installed.release);
    return installed && sha256 ? { id: installed.release, sha256 } : null;
  }
  // Starts an update to the latest release, or to that of commit to, and resolves once the control plane staged it and the clients are
  // asked to prepare it: to the release, the one before it and the machines asked. It rejects, having told no one, when the control plane
  // is not installed from releases, updates already, runs that release, or cannot stage the release or load it.
  async start(to?: string) {
    const { installed, find, download, connected, log, now } = this.deps;
    if (!installed) throw Error('控制面不是按发布版安装的（见 docs/releases.md），不能自己更新');
    if (this.busy) throw Error(`正在更新到 ${this.busy}，等它结束再试`);
    this.busy = to ?? '最新的发布版';
    let release: Published;
    try {
      release = await find(to);
      if (release.id === installed.release) throw Error(`控制面已经在运行 ${release.id}`);
      this.busy = release.id;
      const dir = await stage(installed.root, release, (file) => download(release.url, file));
      await check(dir, 'server');
      prune(installed.root);
    } catch (e) {
      this.busy = null;
      throw e;
    }
    const machines = connected(),
      record: UpdateRecord = {
        release: release.id,
        from: installed.release,
        startedAt: now(),
        state: 'preparing',
        machines: machines.map((m) => ({ id: m.id, name: m.name, state: 'preparing' })),
      };
    this.save(record);
    log(`开始从 ${installed.release} 更新到 ${release.id}，等 ${machines.length} 台机器准备`);
    void this.finish(record, machines, { id: release.id, sha256: release.sha256 });
    return { release: release.id, from: installed.release, machines: machines.map((m) => m.name) };
  }
  async finish(record: UpdateRecord, machines: Machine[], release: Release) {
    const { installed, prepare, prepareMs, restart, log } = this.deps;
    let waiting = true;
    const answer = (n: number, fields: Omit<MachineUpdate, 'id' | 'name'>) => {
      if (!waiting) return;
      Object.assign(record.machines[n], fields);
      this.save(record);
    };
    const answers = machines.map((m, n) =>
      prepare(m, release, prepareMs).then(
        () => answer(n, { state: 'ready' }),
        (e) => answer(n, answered(e)),
      ),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(answers), new Promise((r) => (timer = setTimeout(r, prepareMs)))]);
    clearTimeout(timer);
    waiting = false;
    for (const m of record.machines) if (m.state === 'preparing') m.state = 'no_answer';
    const failed = record.machines.filter((m) => m.state === 'failed');
    if (failed.length) {
      record.state = 'failed';
      record.error = `${failed.map((m) => m.name).join('、')} 没能准备好 ${release.id}，控制面留在 ${record.from}`;
      this.save(record);
      log(record.error, 'error');
      this.busy = null;
      return;
    }
    record.state = 'switching';
    this.save(record);
    log(`控制面切换到 ${release.id} 并重启`);
    startTrial(installed!.root, 'server', { release: release.id, previous: record.from });
    restart();
  }
  // The latest update as the console shows it. An update that was switching ended once the control plane runs its release and the trial
  // passed (done), or failed when the control plane runs the release before it, which the launcher went back to. One that was preparing in
  // a control plane that restarted since ended there.
  status(): UpdateRecord | null {
    const record = this.read();
    if (!record || this.busy) return record;
    const running = this.deps.installed?.release;
    if (record.state === 'preparing') return { ...record, state: 'failed', error: '控制面在客户端准备的过程中重启了' };
    if (record.state !== 'switching') return record;
    if (running === record.from)
      return {
        ...record,
        state: 'failed',
        error: `${record.release} 没能在控制面上正常运行，控制面回到了 ${record.from}`,
      };
    if (running === record.release && readTrial(this.deps.installed!.root, 'server')?.release !== record.release)
      return { ...record, state: 'done' };
    return record;
  }
  read(): UpdateRecord | null {
    try {
      return JSON.parse(fs.readFileSync(this.deps.file, 'utf8'));
    } catch {
      return null;
    }
  }
  save(record: UpdateRecord) {
    fs.mkdirSync(path.dirname(this.deps.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.deps.file + '.tmp', JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(this.deps.file + '.tmp', this.deps.file);
  }
  // Answers GET of the release endpoints (releasePath), for a request that carried a machine's token (see server.ts): the release that the
  // control plane runs, {id, sha256}, and under it /<id> the asset of a release that the control plane holds. Clients of every version
  // rely on them, so they never change (see the history of protocol in link.ts).
  answerRelease(pathname: string, res: ServerResponse) {
    const json = (code: number, data: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const { installed } = this.deps;
    if (pathname === releasePath) {
      const running = this.running();
      return running ? json(200, running) : json(404, { error: '控制面运行的不是一个完整安装的发布版' });
    }
    const id = pathname.slice(releasePath.length + 1);
    if (!installed || !isReleaseId(id) || !stagedDigest(installed.root, id))
      return json(404, { error: '控制面没有这个发布版' });
    const file = assetFile(installed.root, id);
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': fs.statSync(file).size,
      'cache-control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  }
}
// What a client's refusal to prepare means for the update: a machine that runs no installed release never follows, so it is passed over,
// and one that the request did not reach, or that did not answer in time, counts as not answering, as one that is asleep.
function answered(e: { code?: unknown; timedOut?: boolean; message: string }): Omit<MachineUpdate, 'id' | 'name'> {
  if (e.code === 'not_installed') return { state: 'skipped', error: e.message };
  if (e.timedOut || e.code === 'client_offline' || e.code === 'disconnected') return { state: 'no_answer' };
  return { state: 'failed', error: e.message };
}
