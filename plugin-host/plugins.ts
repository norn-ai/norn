import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { enqueue, publicText } from '../store/core.ts';
import type { Settings } from '../settings/settings.ts';
import type { Store } from '../server/storage.ts';
import type {
  PluginActions,
  PluginManifest,
  PluginPackage,
  PluginInfo,
  PluginCommand,
  CommandAnswer,
  PluginRequest,
  PluginResponse,
  PluginNote,
} from './api.ts';
import { PluginJournal, type Fact } from './journal.ts';
import { PluginProcess } from './process.ts';
import { checkPackage, extract, registration, matches } from './package.ts';

type Options = {
  store: Store;
  settings: Pick<Settings<string>, 'define' | 'list' | 'onChange'>;
  actions: (name: string) => PluginActions;
  disable: (name: string) => Promise<void>;
  alert: (message: string) => void;
  eventMs?: number;
  requestMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  retryWait?: (ms: number, signal: AbortSignal) => Promise<void>;
};
type Installed = {
  manifest: PluginManifest;
  enabled: boolean;
  process?: PluginProcess;
  draining?: Promise<void>;
  retry?: AbortController;
  restart?: NodeJS.Timeout;
  failures: number;
};
const unavailable = () => Object.assign(Error('插件暂不可用'), { status: 503 });
const brief = (e: unknown) => publicText(e instanceof Error ? e.message : e).slice(0, 500);
const responseError = (e: Error & { status?: number; timedOut?: boolean }): PluginResponse => ({
  status: e.timedOut ? 504 : (e.status ?? 503),
  body: { error: brief(e) },
});

export class Plugins {
  readonly journal: PluginJournal;
  #deps: Options;
  #installed = new Map<string, Installed>();
  #invalid = new Set<string>();
  #replacing = new Map<string, PluginManifest>();
  #starting = new Map<string, PluginProcess>();
  #changing = new Set<string>();
  #changes = new Map<string, Promise<unknown>>();
  #stopped = false;

  constructor(deps: Options) {
    this.#deps = deps;
    this.journal = new PluginJournal(path.join(deps.store.dir, 'tasks.db'));
    this.journal.db.exec(
      'create table if not exists plugin_packages(name text primary key, current text, previous text)',
    );
    // Treat installations from before the activation marker as confirmed. They may already have migrated data.
    if (!this.journal.db.prepare("select 1 from pragma_table_info('plugin_packages') where name='confirmed'").get())
      this.journal.db.exec('alter table plugin_packages add column confirmed integer not null default 1');
    this.journal.wake = () => {
      if (!this.#stopped) for (const p of this.#installed.values()) this.#drain(p);
    };
    deps.settings.onChange = (setting) => {
      const p = this.#installed.get(setting.source);
      if (!p || setting.key !== 'plugin-' + setting.source) return;
      p.enabled = setting.value === 'on';
      this.#subscribe(p);
      const name = p.manifest.name;
      if (!p.enabled) this.#starting.get(name)?.child.kill('SIGKILL');
      const disabled = p.enabled ? undefined : deps.disable(name);
      void enqueue(this.#changes, name, async () => {
        await this.#stop(p);
        await disabled;
        if (p.enabled) await this.#run(p);
      }).catch((e) => this.#report(name, brief(e)));
    };
  }

  #subscribe(p: Installed) {
    const { name, events } = p.manifest;
    if (p.enabled) this.journal.subscriptions.set(name, new Set(events));
    else this.journal.subscriptions.delete(name);
  }
  #register(p: Installed) {
    const { manifest } = p;
    const settings = this.#deps.settings.define(registration(manifest));
    p.enabled = settings[0].value === 'on';
    this.#installed.set(manifest.name, p);
    this.#subscribe(p);
  }

  #manifests(name?: string) {
    return [...this.#installed.values()].map((p) => p.manifest).filter((m) => m.name !== name);
  }

  publishMessage(event: Extract<Fact, { type: 'message.received' }>) {
    const topic = this.#deps.store.data.topics.find(
      (t) => t.appId === event.appId && t.messageIds.includes(event.messageId),
    );
    this.journal.publish(event, topic?.id);
  }

  // Finish registration and replay before serving requests. Opening a package can take much longer,
  // so only requests for that package wait for its process.
  start() {
    for (const row of this.journal.db.prepare('select name,current from plugin_packages order by name').all()) {
      const name = String(row.name);
      try {
        const manifest = checkPackage(JSON.parse(String(row.current)), this.#manifests(name));
        if (manifest.name !== name) throw Error('安装记录与包名不一致');
        this.#register({ manifest, enabled: true, failures: 0 });
      } catch (e) {
        this.#invalid.add(name);
        this.#report(name, '登记失败，' + brief(e));
      }
    }
    this.#deps.store.connect(this.journal);
    for (const event of this.journal.pendingMessages()) this.publishMessage(event);
    for (const name of this.#invalid) this.#disable(name);
    for (const [name, p] of this.#installed) {
      if (p.enabled) void enqueue(this.#changes, name, () => this.#run(p));
      else this.#disable(name);
    }
  }

  #disable(name: string) {
    void this.#deps.disable(name).catch((e) => this.#report(name, brief(e)));
  }

  #report(name: string, message: string) {
    this.journal.error(name, message);
    this.#deps.alert('插件 ' + name + '：' + message);
  }

  #schedule(p: Installed) {
    if (this.#stopped || !p.enabled || p.restart || this.#installed.get(p.manifest.name) !== p) return;
    const delay = Math.min(30000, 100 * 2 ** Math.min(9, p.failures++));
    p.restart = setTimeout(() => {
      p.restart = undefined;
      void enqueue(this.#changes, p.manifest.name, () => this.#run(p));
    }, delay);
  }
  // A replacement installed while disabled has never been started. On first activation (also after
  // a control-plane restart) keep its predecessor available until a runner has actually accepted it.
  async #rollback(p: Installed) {
    const name = p.manifest.name;
    const saved = this.journal.db
      .prepare('select previous from plugin_packages where name=? and confirmed=0')
      .get(name);
    if (!saved?.previous) return false;
    const pkg: PluginPackage = JSON.parse(String(saved.previous));
    const manifest = checkPackage(pkg, this.#manifests(name));
    if (manifest.name !== name) throw Error('上一版包名不一致');
    const restored: Installed = { manifest, enabled: true, failures: 0 };
    try {
      await this.#launch(restored, pkg);
      if (!p.enabled) throw unavailable();
      this.#register(restored);
      this.journal.db
        .prepare('update plugin_packages set current=previous,previous=null,confirmed=1 where name=?')
        .run(name);
      this.#drain(restored);
      return true;
    } catch (e) {
      await this.#stop(restored);
      throw e;
    }
  }

  async #run(p: Installed) {
    if (this.#stopped || !p.enabled || p.process || this.#installed.get(p.manifest.name) !== p) return;
    try {
      await this.#launch(p, this.read(p.manifest.name));
      this.journal.db
        .prepare('update plugin_packages set confirmed=1 where name=? and confirmed=0')
        .run(p.manifest.name);
      this.#drain(p);
    } catch (e) {
      if (!this.#stopped && p.enabled) {
        if (!p.failures) {
          let message = brief(e);
          try {
            if (await this.#rollback(p)) {
              this.#report(p.manifest.name, '启动失败，已退回上一版。' + message);
              return;
            }
          } catch (previousError) {
            message += '。上一版也未能启动，' + brief(previousError);
          }
          if (this.#stopped || !p.enabled) return;
          this.#report(p.manifest.name, message);
        }
        this.#schedule(p);
      }
    }
  }

  async #launch(p: Installed, pkg: PluginPackage) {
    const name = p.manifest.name;
    const root = path.join(this.#deps.store.dir, 'plugins', name);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const code = extract(root, pkg);
    const actions = this.#deps.actions(name);
    const active = () => {
      if (!p.enabled || p.process !== child || this.#stopped || this.#installed.get(name) !== p) throw unavailable();
    };
    const now = this.#deps.now ?? Date.now;
    let runningSince: number | undefined;
    let starting = true;
    const child = new PluginProcess(
      {
        api: (request) => {
          // A package can read its configuration while opening its own data directory.
          if (!starting || request.method !== 'GET' || !p.enabled || this.#stopped) active();
          return actions.api(request);
        },
        send: (input) => {
          active();
          if (!child.handlers.includes('event')) throw Error('提交输入需要 event 处理函数');
          return actions.send(input);
        },
        withdraw: (request) => {
          active();
          return actions.withdraw(request);
        },
      },
      (reason) => {
        fs.rmSync(code, { recursive: true, force: true });
        if (p.process !== child) return;
        p.process = undefined;
        if (!p.enabled || this.#stopped || this.#changing.has(name)) return;
        // Do not reset on successful calls. A process can serve a few requests on each pass through a crash loop.
        if (runningSince !== undefined && now() - runningSince >= 60000) p.failures = 0;
        if (!p.failures) this.#report(name, reason);
        else this.journal.error(name, reason);
        this.#schedule(p);
      },
      (line, level) => this.#deps.store.log('插件', name + '：' + line, level),
      this.#deps.heartbeatMs,
    );
    this.#starting.set(name, child);
    try {
      await child.start(p.manifest, path.join(code, p.manifest.entry), dataDir);
      if (this.#stopped || !p.enabled || !child.child.connected) throw unavailable();
      runningSince = now();
      starting = false;
      p.process = child;
    } catch (e) {
      await child.stop();
      throw e;
    } finally {
      this.#starting.delete(name);
    }
  }

  async #stop(p: Installed) {
    p.retry?.abort();
    clearTimeout(p.restart);
    p.restart = undefined;
    const child = p.process;
    p.process = undefined;
    await child?.stop();
    await p.draining;
  }
  async stop() {
    this.#stopped = true;
    for (const child of this.#starting.values()) child.child.kill('SIGKILL');
    this.#deps.settings.onChange = undefined;
    await Promise.allSettled(this.#changes.values());
    await Promise.all([...this.#installed.values()].map((p) => this.#stop(p)));
    this.journal.db.close();
  }

  #info(p: Installed): PluginInfo {
    return {
      manifest: p.manifest,
      enabled: p.enabled,
      running: !!p.process?.child.connected && !p.process.child.killed,
      ...this.journal.status(p.manifest.name),
    };
  }
  list(): PluginInfo[] {
    const items = [...this.#installed.values()].map((p) => this.#info(p));
    for (const name of this.#invalid)
      items.push({ manifest: { name }, invalid: true, enabled: false, running: false, ...this.journal.status(name) });
    return items;
  }
  read(name: string): PluginPackage {
    const row = this.journal.db.prepare('select current from plugin_packages where name=?').get(name);
    if (!row) throw Error('插件不存在');
    return JSON.parse(String(row.current));
  }
  owns(source: unknown) {
    return typeof source === 'string' && (this.#installed.has(source) || this.#invalid.has(source));
  }

  // Reserve both sets of routes until the replacement or its predecessor is ready.
  async install(pkg: PluginPackage) {
    const { name } = pkg;
    if (this.#changing.size) throw Error('正在更换插件');
    const old = this.#installed.get(name);
    const m = checkPackage(pkg, this.#manifests(name));
    if (!this.owns(name) && this.#deps.settings.list().some((s) => s.source === name)) throw Error('设置来源已被使用');
    this.#replacing.set(name, m);
    this.#changing.add(name);
    try {
      return await enqueue(this.#changes, name, async () => {
        if (old) await this.#stop(old);
        const candidate: Installed = { manifest: m, enabled: old?.enabled ?? true, failures: 0 };
        try {
          if (candidate.enabled) await this.#launch(candidate, pkg);
          if (old && old.enabled !== candidate.enabled) throw unavailable();
          this.#register(candidate);
          this.journal.db
            .prepare(
              `insert into plugin_packages(name,current,confirmed) values(?,?,?)
            on conflict(name) do update set previous=case when confirmed then current else previous end,
            current=excluded.current,confirmed=excluded.confirmed`,
            )
            .run(name, JSON.stringify(pkg), Number(!!candidate.process));
          this.#invalid.delete(name);
          this.#drain(candidate);
          return this.#info(candidate);
        } catch (e) {
          await this.#stop(candidate);
          if (old) {
            this.#installed.set(name, old);
            this.#subscribe(old);
            await this.#run(old);
          }
          this.#report(name, (old ? '更新失败，已退回上一版。' : '安装失败。') + brief(e));
          throw e;
        }
      });
    } finally {
      this.#replacing.delete(name);
      this.#changing.delete(name);
    }
  }

  async remove(name: string) {
    const p = this.#installed.get(name);
    if ((!p && !this.#invalid.has(name)) || this.#changing.size) throw Error('插件不存在或正在更换');
    this.#changing.add(name);
    try {
      if (p) {
        p.enabled = false;
        this.#subscribe(p);
        this.#starting.get(name)?.child.kill('SIGKILL');
        await this.#deps.disable(name);
        await enqueue(this.#changes, name, () => this.#stop(p));
      }
      this.#deps.settings.define({ source: name, settings: [] });
      this.journal.db.prepare('delete from plugin_packages where name=?').run(name);
      this.#installed.delete(name);
      this.#invalid.delete(name);
    } finally {
      this.#changing.delete(name);
    }
  }

  #drain(p: Installed) {
    const child = p.process;
    if (!p.enabled || !child?.child.connected || child.child.killed || p.draining || this.#stopped) return;
    const name = p.manifest.name;
    const event = this.journal.next(name);
    if (!event) return;
    p.draining = (async () => {
      let failure: string | undefined;
      try {
        await child.call('event', event, this.#deps.eventMs ?? 30000);
      } catch (e) {
        failure = brief(e) || '处理失败';
      }
      if (this.#stopped || !p.enabled || this.#changing.has(name)) return;
      const wait = this.journal.finish(name, event.cursor, failure);
      if (wait) {
        // Keep this reader occupied so that newly committed events and arriving requests cannot bypass the delay.
        const retry = (p.retry = new AbortController());
        try {
          if (this.#deps.retryWait) await this.#deps.retryWait(wait, retry.signal);
          else await delay(wait, undefined, { signal: retry.signal });
        } catch (e) {
          if (!retry.signal.aborted) throw e;
        } finally {
          p.retry = undefined;
        }
      } else if (failure) this.#report(name, '跳过事件 ' + event.cursor + '，已连续失败 5 次。' + failure);
    })().finally(() => {
      p.draining = undefined;
      // A crashed process may have been replaced during the delay.
      this.#drain(p);
    });
  }

  // Capture the high water mark once. Later events must not starve a request on a busy installation.
  async #ready(name: string, accepts: (manifest: PluginManifest) => boolean) {
    const timeout = this.#deps.requestMs ?? 30000;
    const end = performance.now() + timeout;
    const pending = this.#deps.store.pendingTransfer;
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(Error('等待插件超时'), { timedOut: true })), timeout);
    });
    try {
      if (this.#stopped || this.#installed.get(name)?.enabled === false) throw unavailable();
      if (pending) await Promise.race([pending, expired]);
      if (this.#stopped) throw unavailable();
      const through = this.journal.through(name);
      const opening = this.#changes.get(name);
      if (opening) await Promise.race([opening, expired]);
      const p = this.#installed.get(name);
      if (this.#stopped || !p?.enabled || !p.process || !accepts(p.manifest)) throw unavailable();
      const child = p.process;
      while (this.journal.status(name).cursor < through) {
        this.#drain(p);
        if (!p.draining) throw unavailable();
        await Promise.race([p.draining, expired]);
        if (p.process !== child || child.child.killed || !child.child.connected || this.#changing.has(name))
          throw unavailable();
      }
      return { child, ms: Math.max(1, end - performance.now()) };
    } finally {
      clearTimeout(timer);
    }
  }

  active() {
    return this.journal.subscriptions.size > 0;
  }
  commands() {
    return [...this.#installed.values()].flatMap(({ manifest, enabled }) =>
      (manifest.commands ?? []).map((name) => ({ name, enabled })),
    );
  }
  #routes() {
    return [...this.#manifests(), ...this.#replacing.values()];
  }
  async command(request: PluginCommand): Promise<CommandAnswer> {
    const accepts = (m: PluginManifest) => !!m.commands?.includes(request.name);
    const p = this.#routes().find(accepts);
    if (!p) return { exitCode: 2, text: '未知命令：' + request.name + '，用法见 norn --help' };
    const { child, ms } = await this.#ready(p.name, accepts);
    const answer = await child.call('command', request, ms);
    if (!answer || ![0, 1, 2].includes(answer.exitCode) || typeof answer.text !== 'string')
      throw Error('插件命令回答无效');
    return answer;
  }
  route(path: string) {
    if (!path.startsWith('/api/')) return;
    for (const p of this.#routes()) {
      const route = p.http?.find((r) => matches(r.prefix, path.slice(5)));
      if (route) return { name: p.name, auth: route.auth };
    }
  }
  async http(request: PluginRequest): Promise<PluginResponse> {
    const route = this.route(request.path.split('?')[0]);
    if (!route) return { status: 404, body: { error: '接口不存在' } };
    try {
      // Recheck ownership and authentication after the wait. A console request must not cross
      // into a replacement route that now requires an access key.
      const path = request.path.split('?')[0].slice(5);
      const { child, ms } = await this.#ready(
        route.name,
        (m) => !!m.http?.some((r) => r.auth === route.auth && matches(r.prefix, path)),
      );
      const result = await child.call('http', request, ms);
      if (!result || !Number.isInteger(result.status) || result.status < 200 || result.status > 599)
        throw Error('插件接口回答无效');
      return result;
    } catch (e) {
      return responseError(e);
    }
  }
  async note(input: PluginNote) {
    const ordered = [...this.#installed.values()].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
    const notes = await Promise.all(
      ordered.map(async (p) => {
        const child = p.process;
        if (!p.enabled || !child?.handlers.includes('note')) return;
        try {
          const answer = await child.call('note', input, 1000);
          if (p.enabled && p.process === child && typeof answer?.note === 'string') return answer.note;
        } catch {}
      }),
    );
    return notes.filter(Boolean).join('\n') || undefined;
  }
}
