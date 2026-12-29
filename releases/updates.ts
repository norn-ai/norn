import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { readTrial, startTrial } from './launcher.mts';
import { stage, check, prune, stagedDigest, assetFile, isReleaseId } from './release.ts';
import type { Installation, Release } from './release.ts';
import type { Published } from './github.ts';
import type { Machine } from '../machines/contracts.ts';
// How the control plane updates itself and the machines to a release (see docs/releases.md), when the owner asks for it (POST /api/update,
// `norn update`): it finds the release on GitHub and answers; then it stages the release and checks that it loads, before it tells anyone;
// then it has the client of every connected machine prepare the release from it; once all of them are ready, or after prepareMs (a machine
// asleep may hold a connection that answers nothing), it switches to the release on trial (see launcher.mts) and restarts. The clients
// switch once they see that the control plane runs it (see follow.ts). A client that says that it cannot prepare the release stops the
// update: a client that cannot run the release that the control plane runs may be refused by it, and a machine that nobody reaches but
// through its client, such as one without ssh, would then be stranded.
//
// The record of the latest update is kept in the state directory (update.json), and tells how the update goes while it lasts. The control
// plane that wrote it last stops right after it switches, and may be stopped in the middle of an update, so it is the control plane that
// starts after it that tells how the update ended and writes that into the record (see status).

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
  state: 'staging' | 'preparing' | 'switching' | 'done' | 'failed';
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
  // Starts an update to the latest release, or to that of commit to, and resolves once the control plane found the release on GitHub: to
  // the release and the one that the control plane runs now. The rest goes on after it answered (see finish), and the record of the update
  // tells how it goes, since downloading the release can take minutes, longer than a request should wait. It rejects, having told no one,
  // when the control plane is not installed from releases, updates already, runs the explicitly requested release, or cannot find it.
  async start(to?: string) {
    const { installed, find, log, now } = this.deps;
    if (!installed) throw Error('控制面不是按发布版安装的（见 docs/releases.md），不能自己更新');
    if (this.busy) throw Error(`正在更新到 ${this.busy}，等它结束再试`);
    this.busy = to ?? '最新的发布版';
    let release: Published;
    try {
      release = await find(to);
      if (release.id === installed.release && to === undefined) {
        this.busy = null;
        return { release: release.id, from: installed.release, unchanged: true };
      }
      if (release.id === installed.release) throw Error(`控制面已经在运行 ${release.id}`);
    } catch (e) {
      this.busy = null;
      throw e;
    }
    this.busy = release.id;
    const record: UpdateRecord = {
      release: release.id,
      from: installed.release,
      startedAt: now(),
      state: 'staging',
      machines: [],
    };
    this.save(record);
    log(`开始从 ${installed.release} 更新到 ${release.id}`);
    void this.finish(record, release);
    return { release: release.id, from: installed.release };
  }
  // Stages the release and checks that it loads before any client hears of it, then has the clients prepare it, and switches to it once
  // they are ready. A release that the control plane cannot stage or load fails the update, and the control plane stays as it was.
  async finish(record: UpdateRecord, published: Published) {
    const { installed, download, connected, prepare, prepareMs, restart, log } = this.deps;
    try {
      const dir = await stage(installed!.root, published, (file) => download(published.url, file));
      await check(dir, 'server');
      prune(installed!.root);
    } catch (e) {
      this.fail(record, `控制面没能准备好 ${published.id}：${e.message}`);
      return;
    }
    const release: Release = { id: published.id, sha256: published.sha256 },
      machines = connected();
    record.state = 'preparing';
    record.machines = machines.map((m) => ({ id: m.id, name: m.name, state: 'preparing' }));
    this.save(record);
    log(`控制面准备好了 ${release.id}，等 ${machines.length} 台机器准备`);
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
      this.fail(record, `${failed.map((m) => m.name).join('、')} 没能准备好 ${release.id}，控制面留在 ${record.from}`);
      return;
    }
    record.state = 'switching';
    this.save(record);
    log(`控制面切换到 ${release.id} 并重启`);
    startTrial(installed!.root, 'server', { release: release.id, previous: record.from });
    restart();
  }
  // Ends the update in this control plane, which stays on the release it runs, with why.
  fail(record: UpdateRecord, error: string) {
    record.state = 'failed';
    record.error = error;
    this.save(record);
    this.deps.log(error, 'error');
    this.busy = null;
  }
  // The latest update as the console shows it, null when there was none. Once the control plane can tell how an update that no control
  // plane works on any more ended (see ended), it writes that into the record: update.json then says how the update ended, and it stays so
  // whatever current names later, as after the owner pointed it back by hand.
  status(): UpdateRecord | null {
    const record = this.read();
    if (!record || this.busy) return record;
    const outcome = this.ended(record);
    if (outcome.state !== record.state) this.save(outcome);
    return outcome;
  }
  // How the update of record went, once no control plane works on it, told from the release that this control plane runs. One that was
  // staging or preparing ended when the control plane restarted. One that was switching is done once the control plane runs its release and
  // the launcher passed the trial, and failed when the control plane runs the release before it, which the launcher went back to; while
  // the trial lasts it is still switching. One that ended stays as it is.
  ended(record: UpdateRecord): UpdateRecord {
    const running = this.deps.installed?.release;
    if (record.state === 'staging') return { ...record, state: 'failed', error: '控制面在准备发布版的过程中重启了' };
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
