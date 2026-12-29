import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digestOf } from './release.ts';
import { buffer } from 'node:stream/consumers';
import { get, latestTag, downloadTo, type Source } from './github.ts';
import type { Machine } from '../machines/contracts.ts';
import type {
  RuntimeSource,
  RuntimeRequest,
  RuntimeResult,
  RuntimeAsset,
  RuntimeTarget,
} from '../machines/runtime-update.ts';

type Deps = {
  dir: string;
  source: Source;
  release?: string;
  now?: () => number;
  sources: RuntimeSource[];
  machines: () => Machine[];
  connection: (id: string) => { runtime?: string; runtimeUpdate?: boolean; release?: string | null } | undefined;
  call: (id: string, runtime: string, request: RuntimeRequest) => Promise<RuntimeResult>;
};
type Progress = {
  id: string;
  name: string;
  state: RuntimeResult['state'] | 'pending';
  message: string;
  reportedAt?: number;
};
const executing = (m: Progress) => m.state === 'running';
const stopped = (plan: RuntimePlan) => plan.state === 'failed';
export type RuntimePlan = {
  id: string;
  runtime: string;
  to?: string;
  state: 'preparing' | 'running' | 'done' | 'failed';
  target?: RuntimeTarget;
  machines: Progress[];
  error?: string;
};

// Only the current plan survives. A completed plan can still have offline machines to catch up.
export class RuntimeUpdates {
  deps: Deps;
  file: string;
  plan?: RuntimePlan;
  busy = false;
  dirty = false;
  constructor(deps: Deps) {
    this.deps = deps;
    this.file = path.join(deps.dir, 'runtime-update.json');
    if (fs.existsSync(this.file)) this.plan = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    // The first start request requires a durable running record. A preparation
    // interrupted before that point needs a fresh decision from the owner.
    if (this.plan?.state === 'preparing') {
      this.plan.state = 'failed';
      this.plan.error = '控制面重启前没有开始，请重新运行';
      try {
        this.save(this.plan);
      } catch {
        // Leave the failure visible and let the timer retry instead of aborting startup.
        this.dirty = true;
      }
    }
  }
  save(plan: RuntimePlan) {
    fs.writeFileSync(this.file + '.tmp', JSON.stringify(plan), { mode: 0o600 });
    fs.renameSync(this.file + '.tmp', this.file);
    this.dirty = false;
  }
  active() {
    return this.busy || this.plan?.state === 'running' || this.plan?.state === 'preparing';
  }
  start(runtime = this.deps.sources[0].name, to?: string) {
    if (this.active()) throw Error('正在更新运行时');
    if (!this.deps.sources.some((s) => s.name === runtime)) throw Error('运行时不支持更新');
    if (to !== undefined && (typeof to !== 'string' || !/^[0-9a-f]{12,40}$/.test(to)))
      throw Error('--to 应为至少 12 位小写十六进制提交哈希');
    const id = randomUUID();
    const plan: RuntimePlan = {
      id,
      runtime,
      to,
      state: 'preparing',
      machines: this.deps
        .machines()
        .filter((m) => m.enabled)
        .map(({ id, name, updateRuntime }) =>
          updateRuntime === runtime
            ? { id, name, state: 'pending', message: '等待连接' }
            : { id, name, state: 'skipped', message: '客户端未声明启用该运行时更新' },
        ),
    };
    this.save(plan);
    this.plan = plan;
    return { id };
  }
  asset(machine: string, sha: string) {
    const p = this.plan;
    if (
      !p?.machines.some((m) => m.id === machine && m.state === 'running') ||
      !/^[a-f0-9]{64}$/.test(sha) ||
      !Object.values(p.target!.assets).some((a) => a.sha256 === sha)
    )
      return;
    return path.join(this.deps.dir, 'runtime-assets', sha);
  }
  async resolve(plan: RuntimePlan) {
    const source = this.deps.sources.find((s) => s.name === plan.runtime);
    if (!source) throw Error('没有该运行时的发布源');
    const github = { ...this.deps.source, repo: source.repo };
    const url = (tag: string, name: string) => [github.site, github.repo, 'releases/download', tag, name].join('/');
    return source.resolve(
      {
        latest: () => latestTag(github),
        read: async (tag, name) => buffer(await get(url(tag, name), github)),
        cache: (tag, name, asset) => this.cache(asset, url(tag, name)),
      },
      plan.to,
    );
  }
  async cache(asset: RuntimeAsset, url: string) {
    const dir = path.join(this.deps.dir, 'runtime-assets');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, asset.sha256);
    const matches = async (f: string) => fs.statSync(f).size === asset.size && (await digestOf(f)) === asset.sha256;
    if (fs.existsSync(file) && (await matches(file))) return;
    try {
      await downloadTo(this.deps.source, url, file + '.part');
      if (!(await matches(file + '.part'))) throw Error('运行时文件大小或 SHA-256 不匹配');
      fs.renameSync(file + '.part', file);
    } finally {
      fs.rmSync(file + '.part', { force: true });
    }
  }
  now() {
    return this.deps.now?.() ?? Date.now();
  }
  // A lost start reply is indistinguishable from a lost connection during the operation.
  // Only a report from the client resets this clock. A restart or a new connection cannot.
  waitForReport(m: Progress) {
    const minutes = Math.max(0, Math.floor((this.now() - m.reportedAt!) / 60000));
    if (!Number.isFinite(m.reportedAt) || minutes >= 120) {
      m.state = 'unknown';
      m.message = Number.isFinite(m.reportedAt)
        ? '连续 2 小时未收到客户端报告，交接结果不明'
        : '缺少有效的上次报告时间，交接结果不明';
      throw Error(m.name + '：' + m.message);
    }
    m.message = `等待客户端报告结果，已等待 ${minutes} 分钟`;
  }
  eligible(m: Progress) {
    const client = this.deps.connection(m.id);
    if (this.deps.release && client?.release && client.release !== this.deps.release) return;
    return client;
  }
  async request(plan: RuntimePlan, m: Progress, request: RuntimeRequest) {
    const machine = this.deps.machines().find((item) => item.id === m.id);
    if (request.action === 'status') {
      // A client following a different release can still read its local record.
      const client = this.deps.connection(m.id);
      if (client?.runtime !== plan.runtime || !client.runtimeUpdate) return this.waitForReport(m);
    } else {
      if (!machine?.enabled || machine.updateRuntime !== plan.runtime) {
        m.state = 'skipped';
        m.message = '机器或运行时更新已停用';
        return;
      }
      const client = this.eligible(m);
      if (!client) {
        m.state = 'pending';
        m.message = '等待客户端连接并跟上 norn';
        return;
      }
      if (client.runtime !== plan.runtime || !client.runtimeUpdate) {
        m.state = 'skipped';
        m.message = '客户端未提供该运行时的更新功能';
        return;
      }
    }
    if (request.action === 'start') {
      const starting: Progress = { ...m, state: 'running', message: '正在启动', reportedAt: this.now() };
      try {
        this.save({ ...plan, state: 'running', machines: plan.machines.map((item) => (item === m ? starting : item)) });
      } catch (error) {
        m.state = 'failed';
        m.message = '未能保存执行记录，未发出请求：' + error.message;
        throw Error(m.name + '：' + m.message);
      }
      plan.state = 'running';
      Object.assign(m, starting);
    }
    try {
      const result = await this.deps.call(m.id, plan.runtime, request);
      if (plan.state === 'failed') return;
      if (
        request.action === 'probe'
          ? !['ready', 'skipped', 'failed', 'unknown'].includes(result.state)
          : !['running', 'done', 'skipped', 'failed', 'unknown'].includes(result.state)
      )
        throw Error('运行时更新回答无效');
      m.state = result.state;
      m.message = result.message;
      if (result.state === 'running') m.reportedAt = this.now();
    } catch (e) {
      if (plan.state === 'failed') return;
      if (e.code === 'disconnected' || e.code === 'client_offline' || e.timedOut) {
        if (request.action !== 'probe') return this.waitForReport(m);
        m.message = '等待客户端连接';
        m.state = 'pending';
        return;
      }
      m.state = request.action === 'probe' ? 'failed' : 'unknown';
      m.message = e.message;
    }
    if (m.state === 'unknown' || m.state === 'failed') throw Error(m.name + '：' + m.message);
  }
  // Machine removal may race an outstanding status RPC. End that plan synchronously
  // and let a late answer observe the failure without writing over a newer plan.
  checkMachine() {
    const plan = this.plan;
    const running = plan?.machines.find(executing);
    if (!plan || !running || this.deps.machines().some((m) => m.id === running.id && m.enabled)) return;
    running.state = 'unknown';
    running.message = '机器已停用或移除，交接结果不明';
    plan.state = 'failed';
    plan.error = running.name + '：' + running.message;
    this.busy = false;
    this.dirty = true;
    this.save(plan);
  }
  async tick() {
    const p = this.plan;
    this.checkMachine();
    if (this.busy || !p) return;
    // Retry writes even when a completed or failed plan has no more RPCs to make.
    // A failed progress write must not prevent the next status check or its deadline.
    if (this.dirty && p.state !== 'running') this.save(p);
    if (p.state === 'failed') return;
    if (p.state === 'done' && !p.machines.some((m) => m.state === 'pending' && this.eligible(m))) return;
    const before = JSON.stringify(p);
    this.busy = true;
    try {
      const running = p.machines.find(executing);
      if (running) {
        await this.request(p, running, { action: 'status', id: p.id, target: p.target! });
        if (stopped(p) || executing(running)) return;
      }
      for (const m of p.machines) {
        if (m.state === 'pending') await this.request(p, m, { action: 'probe' });
      }
      if (!p.target && p.machines.some((m) => m.state === 'ready' || m.state === 'pending')) {
        p.target = await this.resolve(p);
      }
      for (const m of p.machines) {
        if (m.state !== 'ready') continue;
        await this.request(p, m, { action: 'start', id: p.id, target: p.target! });
        if (stopped(p) || executing(m)) return;
      }
      p.state = 'done';
    } catch (e) {
      p.state = 'failed';
      p.error = e.message;
    } finally {
      if (this.plan === p) {
        this.busy = false;
        if (this.dirty || JSON.stringify(p) !== before) {
          this.dirty = true;
          this.save(p);
        }
      }
    }
  }
}
