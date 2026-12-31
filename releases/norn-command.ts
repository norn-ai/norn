import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { locate } from '../machines/command-agent.ts';
import { clientSocket, sender, configPath, readConfig } from '../machines/client.ts';
import { stateDir } from './state-dir.ts';
import { ClientRelease, announcedRelease, releaseUrl } from './follow.ts';
import { currentRelease, failedReleases, forgetFailed, layout, readTrial, startTrial } from './launcher.mts';
import { installation } from './release.ts';
import type { Installation } from './release.ts';
import type { ConsoleState } from '../server/console-state.ts';
import type { MachineUpdate, UpdateRecord } from './updates.ts';
// The norn command (bin/norn.ts), for the owner on a machine (see docs/releases.md): `norn update` on the host of the control plane, and
// `norn client update` on any installed machine. It also dispatches the commands that agents use (task, message, schedule, skill,
// goal, setting, knowledge and call) to the main of their own module, each loaded with a dynamic import so that running update or client update never
// loads them. It uses only Node's built-in modules itself, like the client, so that it runs on every machine.

export type Output = { write(text: string): unknown };
// What the command uses of its surroundings, which a test replaces: where it writes, how it waits and the clock that it waits by, the
// installation that it runs from, how it restarts the client of this machine, and the agent commands it dispatches to, keyed by their
// subcommand name.
export type Deps = {
  env: NodeJS.ProcessEnv;
  out: Output;
  err: Output;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  installed: Installation | null;
  restartClient: () => Promise<void>;
  commands: Record<string, (argv: string[]) => Promise<number>>;
};

// The agent commands, each behind a dynamic import so that norn update and norn client update, which every machine must be able to run
// without node_modules, never load a subcommand's own dependencies.
const defaultCommands: Deps['commands'] = {
  task: async (argv) => (await import('../tasks/task-command.ts')).main(argv),
  goal: async (argv) => (await import('../goals/command.ts')).main(argv),
  setting: async (argv) => (await import('../settings/command.ts')).main(argv),
  message: async (argv) => (await import('../messages/message-command.ts')).main(argv),
  schedule: async (argv) => (await import('../schedules/schedule-command.ts')).main(argv),
  skill: async (argv) => (await import('../skill-platform/skill-command.ts')).main(argv),
  knowledge: async (argv) => (await import('../knowledge/command.ts')).main(argv),
  call: async (argv) => (await import('../machines/service-command.ts')).main(argv),
};

const usage = `用法：
  norn update [--to <提交>]
  norn update --runtime <名称> [--to <提交>]
  norn client update
  norn task | goal | setting | message | schedule | skill | knowledge | call ...
  norn -h | --help

norn update         在控制面所在的机器上运行。先更新 norn，成功后更新已开启的运行时。--to 单独使用时只更新 norn
                    到指定提交。--runtime 只更新指定运行时。两者一起使用时将该运行时切换到指定提交
                    （完整的提交哈希或者至少前 12 位），回滚也用它。它用本机状态目录里的访问密钥请本机的控制面
                    （http://127.0.0.1:$PORT，PORT 不设时是 8080）更新，然后跟到更新结束，写出每台机器的情况。
norn client update  让这台机器的客户端跟上控制面运行的发布版，不管客户端是否在运行、是否连着控制面，也包括以前在这台
                    机器上没能运行起来的发布版：从控制面取来并检查能加载，再让 systemd（Linux）或 launchd（macOS）
                    以它重启客户端，等到客户端连上控制面。
norn task、norn goal、norn setting、norn message、norn schedule、norn skill、norn knowledge、norn call
                    给 Agent 用的命令：各自的用法见 norn <子命令> --help。

退出码：0 成功；1 失败，标准错误里写一行原因；2 用法错误。
`;

// The services that run the client of a machine, which keep the names they had before releases (renaming them is a change of its own).
const clientUnit = 'herdr-bridge-client.service',
  clientJob = 'dev.herdr.bridge-client';
// Restarts the client of this machine through its service, which starts it when it is not running.
function restartClientService() {
  const [program, args] =
    process.platform === 'darwin'
      ? ['launchctl', ['kickstart', '-k', `gui/${process.getuid!()}/${clientJob}`]]
      : ['systemctl', ['--user', 'restart', clientUnit]];
  return new Promise<void>((resolve, reject) =>
    execFile(program, args, (e, _stdout, stderr) =>
      e ? reject(Error(`${program} ${args.join(' ')} 失败：${stderr.trim() || e.message}`)) : resolve(),
    ),
  );
}

// Only the locator is interpreted here. The package sees the original argv, including all global flags.
type PluginAnswer = { exitCode: 0 | 1 | 2; text: string; result?: unknown; note?: string };
const pluginRequest = sender<{
  list: { request: {}; answer: { name: string; enabled: boolean }[] };
  help: { request: { name: string; argv: string[] }; answer: PluginAnswer };
  run: { request: { name: string; argv: string[] }; answer: PluginAnswer };
}>('plugins');

async function external(deps: Deps, name: string, argv: string[]) {
  const socket = clientSocket(deps.env);
  const help = argv.length === 1 && ['-h', '--help'].includes(argv[0]);
  const index = argv.indexOf('--agent');
  const ref = index < 0 ? undefined : argv[index + 1];
  try {
    const answer = help
      ? await pluginRequest(socket, 'help', { name, argv })
      : await pluginRequest(socket, 'run', { name, argv }, await locate(deps.env, ref));
    const text = !answer.exitCode && argv.includes('--json') ? JSON.stringify(answer.result, null, 2) : answer.text;
    (answer.exitCode ? deps.err : deps.out).write(text + '\n');
    if (answer.note) deps.err.write(answer.note + '\n');
    return answer.exitCode;
  } catch (e) {
    deps.err.write(e.message + '\n');
    return 1;
  }
}

// Runs norn with argv and resolves to its exit status.
export async function main(argv: string[], given: Partial<Deps> = {}) {
  const deps: Deps = {
    env: process.env,
    out: process.stdout,
    err: process.stderr,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => performance.now(),
    installed: installation(),
    restartClient: restartClientService,
    commands: defaultCommands,
    ...given,
  };
  if (argv.length === 1 && (argv[0] === '-h' || argv[0] === '--help')) {
    deps.out.write(usage);
    try {
      const names = await pluginRequest(clientSocket(deps.env), 'list', {});
      if (names.length)
        deps.out.write(
          '\n插件命令\n' +
            names
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name, enabled }) => '  norn ' + name + (enabled ? ' --help' : '（已停用）') + '\n')
              .join(''),
        );
    } catch {
      // Built-in help remains available on a machine without a connected client.
    }
    return 0;
  }
  if (argv.length >= 1 && Object.hasOwn(deps.commands, argv[0])) return deps.commands[argv[0]](argv.slice(1));
  const command = parse(argv);
  if (!command) {
    const name = argv[0];
    if (
      name &&
      !['client', 'update'].includes(name) &&
      /^[a-z0-9][a-z0-9-]*$/.test(name) &&
      fs.existsSync(clientSocket(deps.env))
    )
      return external(deps, name, argv.slice(1));
    deps.err.write(usage);
    return 2;
  }
  try {
    if (command.client) return await updateClient(deps);
    if (command.runtime) return await updateRuntime(command.runtime, command.to, deps);
    const status = await update(command.to, deps);
    if (status !== 0 || command.to) return status;
    return await updateRuntime(undefined, undefined, deps);
  } catch (e) {
    deps.err.write(`norn: ${e.message}\n`);
    return 1;
  }
}

function parse(argv: string[]) {
  if (argv.length === 2 && argv[0] === 'client' && argv[1] === 'update') return { client: true };
  if (argv[0] !== 'update') return null;
  if (argv.length === 1) return { client: false };
  if (argv[1] === '--runtime' && argv[2] && (argv.length === 3 || (argv.length === 5 && argv[3] === '--to' && argv[4])))
    return { client: false, runtime: argv[2], to: argv[4] };
  if (argv.length === 3 && argv[1] === '--to' && argv[2]) return { client: false, to: argv[2] };
  return null;
}

// How often the command looks at the state of the control plane or the client.
const pollMs = 2000;
// How long one look at the state of the control plane may take: a control plane that does not answer in time counts as one that cannot be
// reached.
const lookMs = 10000;
// How long norn update keeps looking while it cannot reach the control plane. The control plane does not answer while it restarts, which
// lasts the longest when its new release never comes up: the launcher waits three minutes for it, then goes back to the release before it
// (see launcher.mts) and the service starts that a few seconds later. Four minutes cover that; a control plane that stays away longer ends
// the command.
const unreachableMs = 240000;

// The control plane of this host, reached with the access key of its state directory.
function controlPlane(deps: Deps) {
  const keyFile = path.join(stateDir(deps.env, deps.installed), 'access-key');
  let key: string;
  try {
    key = fs.readFileSync(keyFile, 'utf8').trim();
  } catch {
    throw Error(`读不到访问密钥 ${keyFile}：norn update 要在控制面所在的机器上运行`);
  }
  const origin = `http://127.0.0.1:${deps.env.PORT || 8080}`;
  return async <T>(p: string, body?: object): Promise<T> => {
    let res: Response;
    try {
      res = await fetch(origin + p, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + key },
        body: body && JSON.stringify(body),
        // A look at the state is bounded. The request for an update is answered once the control plane found the release on GitHub, which
        // the control plane bounds itself.
        signal: body ? undefined : AbortSignal.timeout(lookMs),
      });
    } catch (e) {
      throw Error(`连不上本机的控制面 ${origin}：${e.cause?.code ?? e.message}`);
    }
    const answer = (await res.json()) as T & { error?: string };
    if (!res.ok) throw Error(answer.error || `控制面回答 ${res.status}`);
    return answer;
  };
}
type ControlPlane = ReturnType<typeof controlPlane>;
// What norn reads of the answers of the control plane: the update that it started, and the state (see ConsoleState).
type Started = { release: string; from: string; unchanged?: boolean };
type State = Pick<ConsoleState, 'update' | 'machines' | 'runtimeUpdate'>;

// What a machine answered when it was asked to prepare (see MachineUpdate in updates.ts), once it answered.
const prepared = (m: MachineUpdate) =>
  ({
    preparing: '还在准备',
    ready: '准备好了',
    failed: `没能准备好：${m.error}`,
    skipped: `跳过：${m.error}`,
    no_answer: '没有回答，之后自己跟上',
  })[m.state];

// Asks the control plane of this host for the update, then follows it: the control plane staging the release, what each machine answered,
// the switch, and whether the machines run the release once the control plane does. Resolves to 1 when a machine could not run it.
async function update(to: string | undefined, deps: Deps) {
  const call = controlPlane(deps),
    { release, from, unchanged } = await call<Started>('/api/update', to ? { to } : {});
  if (unchanged) {
    deps.out.write(`norn 已运行 ${release}，跳过\n`);
    return 0;
  }
  deps.out.write(`开始更新到 ${release}（控制面现在运行 ${from}）\n`);
  const done = await followUpdate(release, call, deps);
  deps.out.write(`控制面已运行 ${release}\n`);
  const ready = done.machines.filter((m) => m.state === 'ready').map((m) => m.name);
  return followMachines(release, new Set(ready), call, deps);
}

async function updateRuntime(runtime: string | undefined, to: string | undefined, deps: Deps) {
  const call = controlPlane(deps);
  const { id } = await call<{ id: string }>('/api/runtime-update', { runtime, to });
  const reported = new Map<string, string>();
  const labels = {
    pending: '待更新',
    ready: '已就绪',
    running: '更新中',
    done: '已更新',
    skipped: '跳过',
    failed: '失败',
    unknown: '结果不明',
  };
  let target: string | undefined;
  for (;;) {
    const plan = (await readState(call, deps)).runtimeUpdate;
    if (!plan || plan.id !== id) throw Error('控制面没有这次运行时更新的记录，结果不明');
    if (plan.target && !target) {
      target = plan.target.commit;
      deps.out.write(`${plan.runtime} 目标提交 ${target}\n`);
    }
    for (const m of plan.machines) {
      const line = `${m.name}：${labels[m.state]}（${m.message}）\n`;
      if (line !== reported.get(m.name)) deps.out.write(line);
      reported.set(m.name, line);
    }
    if (plan.state === 'failed') throw Error(plan.error ?? '运行时更新失败');
    if (plan.state === 'done') return 0;
    await deps.sleep(pollMs);
  }
}

// Follows the update to release until the control plane says that it is done, and resolves to its record; rejects with why when it
// failed. It waits for as long as the control plane says that the update goes on, since downloading the release and the answers of the
// clients take what they take: a limit of its own would call an update failed that is still going, or that succeeded.
async function followUpdate(release: string, call: ControlPlane, deps: Deps): Promise<UpdateRecord> {
  const reported = new Map<string, string>();
  let staged = false,
    switching = false;
  for (;;) {
    const progress = (await readState(call, deps)).update;
    if (progress?.release !== release) throw Error('控制面没有这次更新的记录，不知道更新的结果');
    if (!staged && progress.state !== 'staging' && progress.state !== 'failed') {
      staged = true;
      const names = progress.machines.map((m) => m.name);
      deps.out.write(
        `控制面准备好了 ${release}，` +
          (names.length ? `请 ${names.join('、')} 准备\n` : '没有客户端在线的机器要准备\n'),
      );
    }
    for (const m of progress.machines)
      if (m.state !== 'preparing' && reported.get(m.id) !== m.state) {
        reported.set(m.id, m.state);
        deps.out.write(`${m.name}：${prepared(m)}\n`);
      }
    if (progress.state === 'failed') throw Error(progress.error ?? '更新失败');
    if (progress.state === 'switching' && !switching) {
      switching = true;
      deps.out.write(`控制面切换到 ${release} 并重启\n`);
    }
    if (progress.state === 'done') return progress;
    await deps.sleep(pollMs);
  }
}

// The state of the control plane, looked at again every pollMs while the control plane cannot be reached, as while it restarts. Rejects
// once it could not be reached for unreachableMs.
async function readState(call: ControlPlane, deps: Deps) {
  const since = deps.now();
  for (;;) {
    try {
      return await call<State>('/api/state');
    } catch (e) {
      if (deps.now() - since >= unreachableMs)
        throw Error(`${unreachableMs / 60000} 分钟读不到控制面的状态，不知道更新的结果：${e.message}`);
    }
    await deps.sleep(pollMs);
  }
}

type Client = State['machines'][number]['client'];
// Waits up to two minutes until every machine runs release or failed it there, then writes where each one is. A machine that prepared the
// release (ready) is waited for also while its client is not online, since it is restarting into the release; a machine that did not
// prepare it is waited for only while its client is online, because one that is not online follows the release whenever it comes back.
async function followMachines(release: string, ready: Set<string>, call: ControlPlane, deps: Deps) {
  let machines: State['machines'] = [];
  const settled = ({ name, client }: State['machines'][number]) => {
    if (client.state !== 'online') return !ready.has(name);
    return client.release === release || client.failedReleases.includes(release);
  };
  for (let round = 0; round < 60; round++) {
    const state = await call<State>('/api/state').catch(() => null);
    if (state) machines = state.machines;
    if (state && machines.every(settled)) break;
    await deps.sleep(pollMs);
  }
  let failed = false;
  for (const { name, client } of machines) {
    let line: string;
    if (client.state === 'offline') line = '客户端不在线，连上后自己跟上';
    else if (client.state === 'refused') line = `客户端被拒绝：${client.error}，它会自己跟上`;
    else if (client.release === release) line = `已运行 ${release}`;
    else if (client.failedReleases.includes(release)) {
      failed = true;
      line = `还在运行 ${client.release}，${release} 在这台机器上没能运行起来`;
    } else line = `还在运行 ${client.release}，还没有跟上`;
    deps.out.write(`${name}：${line}\n`);
  }
  return failed ? 1 : 0;
}

// Brings the client of this machine to the release of the control plane by hand: stages and checks it, switches on trial and has the
// service restart the client, then waits until the client is up with it or the launcher went back.
async function updateClient(deps: Deps) {
  const { installed } = deps;
  if (!installed) throw Error('这台机器不是按发布版安装的（见 docs/releases.md），没有可以更新的安装');
  const { root } = installed,
    config = readConfig(configPath(deps.env)),
    base = releaseUrl(config.url),
    release = await announcedRelease(base, config.token);
  if (!release) throw Error('控制面不是按发布版安装的，没有可以跟上的发布版');
  const running = currentRelease(root) ?? installed.release;
  deps.out.write(`控制面运行 ${release.id}，这台机器的客户端运行 ${running}\n`);
  // Asked by hand, the release is tried again even if it did not come up here before.
  forgetFailed(root, 'client', release.id);
  const follower = new ClientRelease({
    installed,
    base,
    token: config.token,
    log: (line) => deps.err.write(line + '\n'),
    exit: () => {},
  });
  await follower.ready(installed, release);
  if (running !== release.id) startTrial(root, 'client', { release: release.id, previous: running });
  const up = layout(root).up('client');
  fs.rmSync(up, { force: true });
  deps.out.write(`准备好了 ${release.id}，重启客户端\n`);
  await deps.restartClient();
  // The launcher gives a release three minutes to come up and thirty seconds more to stay: four minutes cover both.
  for (let round = 0; round < 120; round++) {
    if (failedReleases(root, 'client').includes(release.id))
      throw Error(`${release.id} 没能在这台机器上运行起来，客户端回到了 ${currentRelease(root)}`);
    const isUp = fs.existsSync(up) && fs.readFileSync(up, 'utf8') === release.id;
    if (isUp && readTrial(root, 'client')?.release !== release.id) {
      deps.out.write(`客户端已运行 ${release.id}\n`);
      return 0;
    }
    await deps.sleep(pollMs);
  }
  throw Error(`4 分钟内没有等到客户端以 ${release.id} 连上控制面，看客户端的日志`);
}
