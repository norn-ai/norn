import fs from 'node:fs';
import path from 'node:path';
import { enqueue, publicText } from '../store/core.ts';
import type { Settings } from '../settings/settings.ts';
import type { Store } from './storage.ts';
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
} from './plugin-api.ts';
import { PluginJournal } from './plugin-journal.ts';
import { PluginProcess } from './plugin-process.ts';
import { checkPackage, extract, registration, matches } from './plugin-package.ts';

type Options = {
  store: Store;
  settings: Pick<Settings<string>, 'define' | 'list' | 'onChange'>;
  actions: (name: string) => PluginActions;
  disable: (name: string) => Promise<void>;
  alert: (message: string) => void;
  eventMs?: number;
};
type Installed = {
  manifest: PluginManifest;
  enabled: boolean;
  process?: PluginProcess;
  draining?: Promise<void>;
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
  #changing = new Set<string>();
  #changes = new Map<string, Promise<unknown>>();
  #stopped = false;

  constructor(deps: Options) {
    this.#deps = deps;
    this.journal = new PluginJournal(path.join(deps.store.dir, 'tasks.db'));
    this.journal.db.exec(
      'create table if not exists plugin_packages(name text primary key, current text, previous text)',
    );
    this.journal.wake = () => {
      if (!this.#stopped) for (const p of this.#installed.values()) this.#drain(p);
    };
    deps.settings.onChange = (setting) => {
      const p = this.#installed.get(setting.source);
      if (!p || setting.key !== 'plugin-' + setting.source) return;
      p.enabled = setting.value === 'on';
      this.#subscribe(p);
      const name = p.manifest.name;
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

  async start() {
    for (const row of this.journal.db.prepare('select current from plugin_packages').all()) {
      this.#register({ manifest: checkPackage(JSON.parse(String(row.current)), []), enabled: true, failures: 0 });
    }
    this.#deps.store.connect(this.journal);
    await Promise.all(
      [...this.#installed.values()].map(async (p) => {
        if (p.enabled) await this.#run(p);
        else await this.#deps.disable(p.manifest.name);
      }),
    );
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
    const saved = this.journal.db.prepare('select previous from plugin_packages where name=?').get(name);
    if (!saved?.previous) return false;
    const pkg: PluginPackage = JSON.parse(String(saved.previous));
    const manifest = checkPackage(
      pkg,
      this.list()
        .map((x) => x.manifest)
        .filter((m) => m.name !== name),
    );
    const restored: Installed = { manifest, enabled: true, failures: 0 };
    try {
      await this.#launch(restored, pkg);
      if (!p.enabled) throw unavailable();
      this.#register(restored);
      this.journal.db.prepare('update plugin_packages set current=previous,previous=null where name=?').run(name);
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
      () => {
        fs.rmSync(code, { recursive: true, force: true });
        if (p.process !== child) return;
        p.process = undefined;
        this.#schedule(p);
      },
    );
    try {
      await child.start(p.manifest, path.join(code, p.manifest.entry), dataDir);
      if (this.#stopped || !p.enabled || !child.child.connected) throw unavailable();
      starting = false;
      p.process = child;
    } catch (e) {
      await child.stop();
      throw e;
    }
  }

  async #stop(p: Installed) {
    clearTimeout(p.restart);
    p.restart = undefined;
    const child = p.process;
    p.process = undefined;
    await child?.stop();
    await p.draining;
  }
  async stop() {
    this.#stopped = true;
    this.#deps.settings.onChange = undefined;
    await Promise.allSettled(this.#changes.values());
    await Promise.all([...this.#installed.values()].map((p) => this.#stop(p)));
    this.journal.db.close();
  }

  #info(p: Installed): PluginInfo {
    return {
      manifest: p.manifest,
      enabled: p.enabled,
      running: Boolean(p.process),
      ...this.journal.status(p.manifest.name),
    };
  }
  list() {
    return [...this.#installed.values()].map((p) => this.#info(p));
  }
  read(name: string): PluginPackage {
    const row = this.journal.db.prepare('select current from plugin_packages where name=?').get(name);
    if (!row) throw Error('插件不存在');
    return JSON.parse(String(row.current));
  }
  owns(source: unknown) {
    return typeof source === 'string' && this.#installed.has(source);
  }

  // Reserve routes during replacement. Calls see either a ready process or an explicit unavailable response.
  async install(pkg: PluginPackage) {
    const { name } = pkg;
    if (this.#changing.size) throw Error('正在更换插件');
    const old = this.#installed.get(name);
    const m = checkPackage(
      pkg,
      this.list()
        .map((p) => p.manifest)
        .filter((x) => x.name !== name),
    );
    if (!old && this.#deps.settings.list().some((s) => s.source === name)) throw Error('设置来源已被使用');
    this.#changing.add(name);
    try {
      return await enqueue(this.#changes, name, async () => {
        if (old) await this.#stop(old);
        const candidate: Installed = { manifest: m, enabled: old?.enabled ?? true, failures: 0 };
        try {
          if (candidate.enabled) await this.#launch(candidate, pkg);
          this.#register(candidate);
          this.journal.db
            .prepare(
              `insert into plugin_packages(name,current) values(?,?)
            on conflict(name) do update set previous=current,current=excluded.current`,
            )
            .run(name, JSON.stringify(pkg));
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
      this.#changing.delete(name);
    }
  }

  async remove(name: string) {
    const p = this.#installed.get(name);
    if (!p || this.#changing.size) throw Error('插件不存在或正在更换');
    this.#changing.add(name);
    try {
      p.enabled = false;
      this.#subscribe(p);
      await this.#deps.disable(name);
      await enqueue(this.#changes, name, () => this.#stop(p));
      this.#deps.settings.define({ source: name, settings: [] });
      this.journal.db.prepare('delete from plugin_packages where name=?').run(name);
      this.#installed.delete(name);
    } finally {
      this.#changing.delete(name);
    }
  }

  #drain(p: Installed) {
    const child = p.process;
    if (!p.enabled || !child || p.draining || this.#stopped) return;
    const name = p.manifest.name;
    const event = this.journal.next(name);
    if (!event) return;
    p.draining = (async () => {
      let failure: string | undefined;
      try {
        await child.call('event', event, this.#deps.eventMs ?? 30000);
        p.failures = 0;
      } catch (e) {
        failure = brief(e) || '处理失败';
      }
      if (this.#stopped || !p.enabled || this.#changing.has(name)) return;
      const advanced = this.journal.finish(name, event.cursor, failure);
      if (advanced && failure) this.#report(name, '跳过事件 ' + event.cursor + '，已连续失败 5 次。' + failure);
    })().finally(() => {
      p.draining = undefined;
      if (p.process === child && child.child.connected && !child.child.killed) this.#drain(p);
    });
  }

  // Capture the high water mark once. Later events must not starve a request on a busy installation.
  async #ready(p: Installed | undefined) {
    if (!p?.enabled || !p.process || this.#changing.has(p.manifest.name)) throw unavailable();
    const name = p.manifest.name,
      child = p.process;
    const end = performance.now() + 30000;
    const through = this.journal.through(name);
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(Error('等插件处理事件超时'), { timedOut: true })), 30000);
    });
    try {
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
  async command(request: PluginCommand): Promise<CommandAnswer> {
    const p = [...this.#installed.values()].find((p) => p.manifest.commands?.includes(request.name));
    if (!p) throw Error('未知命令：' + request.name);
    const { child, ms } = await this.#ready(p);
    const answer = await child.call('command', request, ms);
    if (!answer || ![0, 1, 2].includes(answer.exitCode) || typeof answer.text !== 'string')
      throw Error('插件命令回答无效');
    return answer;
  }
  route(path: string) {
    if (!path.startsWith('/api/')) return;
    for (const p of this.#installed.values()) {
      const route = p.manifest.http?.find((r) => matches(r.prefix, path.slice(5)));
      if (route) return { plugin: p, auth: route.auth };
    }
  }
  async http(request: PluginRequest): Promise<PluginResponse> {
    const route = this.route(request.path.split('?')[0]);
    if (!route) return { status: 404, body: { error: '接口不存在' } };
    try {
      const { child, ms } = await this.#ready(route.plugin);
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
