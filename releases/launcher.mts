// The launcher of an installed machine. The service of each role (the control plane, `server`, and the client of a machine, `client`)
// runs `node <root>/launcher.mts <role>`, where root is the installation (~/apps/norn), and the launcher runs the entry of that role in the
// release that `current` names. It is copied to the root once, when the machine is installed, and stays there while releases come and
// go: it is what brings a machine back when a release does not come up, so it must not depend on any release, and it must not change with
// them. It uses only Node's built-in modules and imports nothing else.
//
// Releases import the helpers below from their own copy of this file, so what they write and what the installed launcher reads are the
// same only while this file stays as it is. Changing it means installing the new launcher on every machine by hand (see docs/releases.md),
// which is why a test pins its digest.
//
// An installation:
//   versions/<release>/          one directory per release, as its asset unpacks
//   current                      a link to versions/<release>, relative, which the services run
//   update/trial-<role>.json     {release, previous}: a role switched to release and has not shown yet that it comes up
//   update/failed-<role>.json    [{release, at}]: the releases whose latest trial failed for the role here, latest failure last
//   update/up-<role>             what the running entry of the role writes once it is up (see upFileVariable)
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type Role = 'client' | 'server';
export const roles: readonly Role[] = ['client', 'server'];
// The entry of each role, relative to the directory of a release.
export const entries: Record<Role, string> = { client: 'bin/bridge-client.ts', server: 'bin/bridge-server.ts' };
// The environment variable that names the file the entry writes once it is up: the client once its hello succeeded, the control plane
// once it listens. The launcher removes the file before it starts the entry, so only this run's signal counts.
export const upFileVariable = 'NORN_UP_FILE';
// A switch that has not shown yet that it comes up: the release the role switched to, and the one it ran before, which it goes back to.
export type Trial = { release: string; previous: string };
// A release whose latest trial failed here, and when, in milliseconds since 1970: a refused client tries it again after a while (see
// follow.ts), since the failure may have come from outside the release, such as a network that was down.
export type Failure = { release: string; at: number };
// The most failed releases that a role remembers.
const failedLimit = 20;

export function layout(root: string) {
  const update = path.join(root, 'update');
  return {
    versions: path.join(root, 'versions'),
    current: path.join(root, 'current'),
    update,
    trial: (role: Role) => path.join(update, `trial-${role}.json`),
    failed: (role: Role) => path.join(update, `failed-${role}.json`),
    up: (role: Role) => path.join(update, `up-${role}`),
  };
}

// The release that current names, or null when there is no current.
export function currentRelease(root: string) {
  try {
    return path.basename(fs.readlinkSync(layout(root).current));
  } catch {
    return null;
  }
}

// Points current at release. A new link replaces the old one by a rename, so that a service that starts at that moment finds one or the other,
// never none.
export function pointCurrent(root: string, release: string) {
  const current = layout(root).current,
    temporary = `${current}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  fs.symlinkSync(path.join('versions', release), temporary);
  fs.renameSync(temporary, current);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value) + '\n');
  fs.renameSync(temporary, file);
}

export function readTrial(root: string, role: Role): Trial | null {
  const trial = readJson(layout(root).trial(role)) as Partial<Trial> | null;
  if (typeof trial?.release !== 'string' || typeof trial.previous !== 'string') return null;
  return { release: trial.release, previous: trial.previous };
}

// Switches role to trial.release: the trial first, then current, so that the launcher that starts the release knows it is on trial.
export function startTrial(root: string, role: Role, trial: Trial) {
  writeJson(layout(root).trial(role), trial);
  pointCurrent(root, trial.release);
}

// Ends the trial of release, unless another switch replaced it meanwhile.
function endTrial(root: string, role: Role, release: string) {
  if (readTrial(root, role)?.release === release) fs.rmSync(layout(root).trial(role), { force: true });
}

// The releases whose latest trial failed for role here, each with the time of that failure, the latest failure last.
export function failures(root: string, role: Role): Failure[] {
  const failed = readJson(layout(root).failed(role));
  if (!Array.isArray(failed)) return [];
  return failed.filter((f): f is Failure => typeof f?.release === 'string' && Number.isFinite(f.at));
}

export const failedReleases = (root: string, role: Role) => failures(root, role).map((f) => f.release);

// Remembers that release failed for role here at the time at, in place of an earlier failure of it.
export function markFailed(root: string, role: Role, release: string, at = Date.now()) {
  const others = failures(root, role).filter((f) => f.release !== release);
  writeJson(layout(root).failed(role), [...others, { release, at }].slice(-failedLimit));
}

export function forgetFailed(root: string, role: Role, release: string) {
  writeJson(
    layout(root).failed(role),
    failures(root, role).filter((f) => f.release !== release),
  );
}

// Goes back from the release of trial: it is failed for role here, and current names the release before it again, unless a switch to
// yet another release came meanwhile.
function fallBack(root: string, role: Role, trial: Trial) {
  markFailed(root, role, trial.release);
  if (currentRelease(root) === trial.release) pointCurrent(root, trial.previous);
  endTrial(root, role, trial.release);
}

type Options = { limitMs?: number; settleMs?: number; log?: (line: string) => void };
// Runs the entry of role in the release of current. done resolves to the status with which the launcher exits: that of the entry, or 1
// when a trial failed. stop(signal) passes a signal on to the entry, which the service manager sends to stop the service.
//
// A release on trial (see Trial) passes once it signalled up and then kept running for settleMs; it fails when it exits before that, or
// does not signal up within limitMs, when the launcher stops it. Exiting because it switched to another release (its own trial is gone
// then) and being stopped are not failures: a trial that a stop interrupts goes on at the next start.
export function launch(
  root: string,
  role: Role,
  { limitMs = 180000, settleMs = 30000, log = (line) => console.error('norn-launcher: ' + line) }: Options = {},
) {
  const files = layout(root),
    release = currentRelease(root);
  if (!release) {
    log(`${root} 里没有 current，不知道运行哪个发布版`);
    return { stop: () => {}, done: Promise.resolve(1) };
  }
  let trial = readTrial(root, role);
  if (trial && trial.release !== release) {
    endTrial(root, role, trial.release);
    trial = null;
  }
  fs.mkdirSync(files.update, { recursive: true });
  fs.rmSync(files.up(role), { force: true });
  const child = spawn(process.execPath, [path.join(files.versions, release, entries[role])], {
    stdio: 'inherit',
    env: { ...process.env, [upFileVariable]: files.up(role) },
  });
  let stopping = false;
  const exited = new Promise<number>((resolve) => {
    child.once('exit', (code) => resolve(code ?? 1));
    child.once('error', (e) => {
      log(`没能启动 ${release}：${e.message}`);
      resolve(1);
    });
  });
  const stop = (signal: NodeJS.Signals) => {
    stopping = true;
    child.kill(signal);
  };
  const done = trial ? watch(trial) : exited;
  return { stop, done };

  async function watch(trial: Trial) {
    const passed = await settled();
    if (passed) {
      // A release that came up here is no longer failed here, whatever made it fail before.
      forgetFailed(root, role, trial.release);
      endTrial(root, role, trial.release);
      log(`${trial.release} 已经正常运行`);
      return exited;
    }
    if (!stopping && readTrial(root, role)?.release === trial.release) {
      child.kill('SIGTERM');
      const killing = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(killing);
      fallBack(root, role, trial);
      log(`${trial.release} 没有正常运行起来，回到 ${trial.previous}，之后不再自动切换到 ${trial.release}`);
      return 1;
    }
    return exited;
  }

  // Whether the entry signalled up within limitMs and kept running for settleMs after that. The time is taken from a monotonic clock, which
  // stands still while the machine sleeps: the time of day jumps ahead when a Mac wakes, and a release that was coming up would fail for it.
  async function settled() {
    let finished = false;
    void exited.then(() => {
      finished = true;
    });
    const start = performance.now();
    let upAt: number | null = null;
    while (!finished && !stopping) {
      const now = performance.now();
      if (upAt === null && fs.existsSync(files.up(role))) upAt = now;
      if (upAt !== null && now - upAt >= settleMs) return true;
      if (upAt === null && now - start >= limitMs) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }
}

const usage = `用法：node launcher.mts client|server

运行这台机器上 current 指向的发布版里对应角色的入口（client 是机器上的客户端，server 是控制面），由 systemd 或 launchd 的服务启动。
`;

async function main(args: string[]) {
  const role = roles.find((r) => r === args[0]);
  if (args.length !== 1 || !role) {
    process.stderr.write(usage);
    process.exitCode = 2;
    return;
  }
  const run = launch(path.dirname(fileURLToPath(import.meta.url)), role);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => run.stop(signal));
  process.exitCode = await run.done;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
