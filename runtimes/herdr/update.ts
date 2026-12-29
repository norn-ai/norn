// A client stages both images in a private directory. Once it asks the service manager to start the worker,
// only the worker writes status, even when the client loses the manager's reply.
import fs from 'node:fs';
import path from 'node:path';
import { replaceFile, run } from '../../machines/machine-tools.ts';
import type { RuntimeContext } from '../../machines/runtime.ts';
import type { RuntimeAsset, RuntimeResult, RuntimeUpdater } from '../../machines/runtime-update.ts';
import { digestOf } from '../../releases/release.ts';
import type { HerdrSettings } from './herdr.ts';
import { herdrProtocol, linuxTarget, macTarget } from './platform.ts';

const operation = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const unknown = (dir: string): RuntimeResult => ({ state: 'unknown', message: `Herdr 交接结果不明，请检查 ${dir}` });
const statusFile = (dir: string) => path.join(dir, 'status.json');
function readStatus(dir: string): RuntimeResult {
  try {
    const { state, message } = JSON.parse(fs.readFileSync(statusFile(dir), 'utf8'));
    if (['running', 'skipped', 'failed', 'done', 'unknown'].includes(state) && typeof message === 'string')
      return { state, message };
  } catch {}
  return unknown(dir);
}

type Host = { platform: string; arch: string; run: typeof run };
const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function herdrUpdater(
  { bin, session, update, env: clientEnv, log }: HerdrSettings & RuntimeContext,
  host: Host = { platform: process.platform, arch: process.arch, run },
): RuntimeUpdater {
  const mac = host.platform === 'darwin' && host.arch === 'arm64';
  const linux = host.platform === 'linux' && host.arch === 'x64';
  const home = clientEnv.HOME ?? '';
  // The service manager may have a different default configuration directory from the client's shell.
  const env: NodeJS.ProcessEnv = {
    ...clientEnv,
    XDG_CONFIG_HOME: clientEnv.XDG_CONFIG_HOME || path.join(home, '.config'),
  };
  const executable = bin.startsWith('~/') ? path.join(home, bin.slice(2)) : bin;
  const root = path.join(home, '.local/state/herdr-bridge/herdr-updates');
  const preparing = new Set<string>();

  function probe(): RuntimeResult {
    if (!update) return { state: 'skipped', message: '未开启 Herdr 更新' };
    if (!mac && !linux) return { state: 'skipped', message: `不支持 ${host.platform} ${host.arch}` };
    if (!path.isAbsolute(home)) return { state: 'failed', message: '客户端缺少有效的 HOME' };
    const file = fs.lstatSync(executable, { throwIfNoEntry: false });
    if (!file) return { state: 'skipped', message: `未安装 Herdr（${executable}）` };
    if (!file.isFile()) return { state: 'failed', message: `${executable} 不是普通文件` };
    fs.accessSync(executable, fs.constants.X_OK);
    return { state: 'ready', message: '可以更新 Herdr' };
  }

  const label = (dir: string) => 'local.norn.herdr-' + path.basename(dir);
  const domain = () => 'gui/' + process.getuid!();
  async function status(dir: string): Promise<RuntimeResult> {
    const current = readStatus(dir);
    if (current.state !== 'running' || preparing.has(dir)) return current;
    try {
      const result = mac
        ? await host.run('launchctl', ['print', domain() + '/' + label(dir)], { env })
        : await host.run('systemctl', ['--user', 'is-active', label(dir) + '.service'], { env });
      if (result.code === 0 && (!mac || /^\s*state = running\s*$/m.test(result.stdout))) return current;
    } catch {}
    // The worker might have finished between reading status and asking the manager.
    const last = readStatus(dir);
    return last.state === 'running' ? unknown(dir) : last;
  }

  async function checked(program: string, args: string[]) {
    const result = await host.run(program, args, { env });
    if (result.code !== 0) throw Error(`${program} 执行失败：${result.stderr}`);
    return result.stdout;
  }

  function launch(dir: string) {
    const args = ['/usr/bin/env', 'python3', path.join(dir, 'handoff.py'), dir];
    const vars = ['HOME', 'PATH', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'].filter(
      (key) => env[key] !== undefined,
    );
    if (linux)
      return checked('systemd-run', [
        '--user',
        '--collect',
        '--unit=' + label(dir),
        ...vars.map((key) => '--setenv=' + key),
        ...args,
      ]);
    const plist = path.join(dir, 'handoff.plist');
    fs.writeFileSync(
      plist,
      `<plist version="1.0"><dict>
<key>Label</key><string>${label(dir)}</string>
<key>ProgramArguments</key><array>${args.map((arg) => '<string>' + xml(arg) + '</string>').join('')}</array>
<key>EnvironmentVariables</key><dict>${vars.map((key) => `<key>${key}</key><string>${xml(env[key]!)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/>
<key>LaunchOnlyOnce</key><true/>
</dict></plist>\n`,
    );
    return checked('launchctl', ['bootstrap', domain(), plist]);
  }

  async function prepare(dir: string, { sha256, size }: RuntimeAsset, download: Parameters<RuntimeUpdater>[1]) {
    const write = (state: RuntimeResult['state'], message: string) =>
      replaceFile(statusFile(dir), JSON.stringify({ state, message }));
    try {
      const previous = await digestOf(executable);
      if (previous === sha256) return write('skipped', 'Herdr 已是目标版本');
      const old = path.join(dir, 'old');
      const next = path.join(dir, 'new');
      await download(sha256, next);
      if (fs.statSync(next).size !== size || (await digestOf(next)) !== sha256)
        throw Error('Herdr 下载文件的大小或 SHA-256 不符');
      fs.chmodSync(next, 0o700);
      if (mac) {
        await checked('codesign', ['--verify', '--strict', next]);
        if ((await checked('xattr', [next])).split('\n').includes('com.apple.quarantine'))
          throw Error('Herdr 下载文件带有 macOS 隔离属性');
      }
      await fs.promises.copyFile(executable, old);
      fs.chmodSync(old, 0o700);
      if ((await digestOf(old)) !== previous) throw Error('备份时 Herdr 文件发生变化');
      fs.copyFileSync(path.join(import.meta.dirname, 'handoff.py'), path.join(dir, 'handoff.py'));
      fs.writeFileSync(
        path.join(dir, 'request.json'),
        JSON.stringify({ bin: executable, session, previous, sha256, protocol: herdrProtocol }),
      );
      write('running', '正在启动 Herdr 交接任务');
    } catch (e) {
      return write('failed', e.message);
    }
    await launch(dir);
  }

  return async (request, download) => {
    try {
      if (request.action === 'probe') return probe();
      const { id, target } = request;
      if (!operation.test(id) || !path.isAbsolute(home)) throw Error('Herdr 更新任务目录无效');
      const dir = path.join(root, id);
      if (request.action === 'status' || fs.existsSync(dir)) return status(dir);
      const eligible = probe();
      if (eligible.state !== 'ready') return eligible;
      const asset = target.assets[mac ? macTarget : linuxTarget];
      if (
        !asset ||
        !/^[a-f0-9]{64}$/.test(asset.sha256) ||
        !('protocol' in target.metadata) ||
        target.metadata.protocol !== herdrProtocol
      )
        throw Error('Herdr 发布文件或协议不匹配');
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      for (const previous of fs.readdirSync(root).filter((name) => operation.test(name))) {
        const other = path.join(root, previous);
        if (['running', 'unknown'].includes(readStatus(other).state)) return unknown(other);
      }
      fs.mkdirSync(dir, { mode: 0o700 });
      const started = { state: 'running', message: '正在准备 Herdr 交接文件' } as const;
      replaceFile(statusFile(dir), JSON.stringify(started));
      preparing.add(dir);
      void prepare(dir, asset, download)
        .catch((e) => log(`Herdr 交接任务 ${id}：${e.message}`))
        .finally(() => preparing.delete(dir));
      return started;
    } catch (e) {
      return { state: 'failed', message: e.message };
    }
  };
}
