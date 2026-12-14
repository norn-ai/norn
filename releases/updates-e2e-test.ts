import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { pack } from './pack.ts';
import { stage } from './release.ts';
import { currentRelease, failedReleases, pointCurrent, readTrial } from './launcher.mts';
import type { Role } from './launcher.mts';
import { assert, bridgeDir, clientEnv, freePort, spawned, until, type Json, removeDir } from '../testing/fixtures.ts';
import { fakeGitHub, fakeNpm, fakeRoot, workingTreeRepo } from '../testing/releases.ts';
// Installs the release packed in file into a new installation, as a machine is installed by hand: the release staged with its asset,
// current pointing at it, and the launcher at the root.
async function install(release: { id: string; sha256: string; file: string }) {
  const root = fakeRoot();
  await stage(root, release, async (file) => fs.copyFileSync(release.file, file));
  pointCurrent(root, release.id);
  fs.copyFileSync(path.join(bridgeDir, 'releases', 'launcher.mts'), path.join(root, 'launcher.mts'));
  return root;
}
// The service of role on the installation at root, as systemd runs it: the launcher, started again 0.2 s after any exit until stop(). Its
// trials are short (up within 30 s, then 1 s of running), for a test to wait for them.
function service(root: string, role: Role, env: NodeJS.ProcessEnv) {
  const script = path.join(root, `service-${role}.mjs`),
    launcher = pathToFileURL(path.join(root, 'launcher.mts')).href;
  fs.writeFileSync(
    script,
    `import { launch } from ${JSON.stringify(launcher)};
const run = launch(${JSON.stringify(root)}, ${JSON.stringify(role)}, { limitMs: 30000, settleMs: 1000 });
process.on('SIGTERM', () => run.stop('SIGTERM'));
process.exitCode = await run.done;
`,
  );
  let child: ChildProcess,
    stopped = false,
    log = '';
  const start = () => {
    child = spawn(process.execPath, [script], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr!.on('data', (d) => {
      log += d;
    });
    child.once('exit', () => {
      if (!stopped) setTimeout(start, 200);
    });
  };
  start();
  return {
    log: () => log,
    async stop() {
      stopped = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      const killing = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited;
      clearTimeout(killing);
    },
  };
}
const digest = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
test('with two real releases, a control plane and the clients of two machines installed from the first, one of them on the host of the control plane: an update that the owner asks for brings all of them to the latest release, and an update to the commit of the first brings them back', async () => {
  const repo = workingTreeRepo(),
    npm = fakeNpm(),
    out = fakeRoot(),
    home = fakeRoot(),
    elsewhereHome = fakeRoot();
  const first = await pack(repo.dir, out, npm.env);
  repo.commit('another release');
  const second = await pack(repo.dir, out, npm.env);
  const github = await fakeGitHub([
    { id: first.id, file: first.file },
    { id: second.id, file: second.file },
  ]);
  const host = await install(first),
    elsewhere = await install(first),
    port = await freePort(),
    origin = `http://127.0.0.1:${port}`;
  fs.mkdirSync(path.join(host, 'state'));
  fs.writeFileSync(
    path.join(host, 'state', 'state.json'),
    JSON.stringify({
      machines: [
        { id: 'a', name: 'machine-a', enabled: true, tokenHash: digest('token-a') },
        { id: 'b', name: 'machine-b', enabled: true, tokenHash: digest('token-b') },
      ],
    }),
  );
  const outside = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BRIDGE_|HERDR_|NORN_)/.test(k)));
  // Each machine has its own home, where its client keeps the norn command.
  const client = (root: string, name: string, machineHome: string) => {
    const config = path.join(root, 'client.json');
    fs.writeFileSync(config, JSON.stringify({ url: `ws://127.0.0.1:${port}/api/client`, token: 'token-' + name }), {
      mode: 0o600,
    });
    return service(
      root,
      'client',
      clientEnv({
        BRIDGE_CLIENT_CONFIG: config,
        BRIDGE_CLIENT_SOCKET: path.join(root, 'client.sock'),
        HOME: machineHome,
      }),
    );
  };
  const services = [
    service(host, 'server', {
      ...outside,
      HOME: home,
      PORT: String(port),
      BIND: '127.0.0.1',
      BRIDGE_GITHUB_URL: github.url,
    }),
    client(host, 'a', home),
    client(elsewhere, 'b', elsewhereHome),
  ];
  const state = async (): Promise<Json> => {
    const key = fs.readFileSync(path.join(host, 'state', 'access-key'), 'utf8').trim();
    const r = await fetch(origin + '/api/state', { headers: { authorization: 'Bearer ' + key } });
    return r.json();
  };
  // Every part runs release id: the control plane, whose update (if any) is done, and the clients of both machines, whose trials passed.
  const all = (id: string) => async () => {
    try {
      const s = await state();
      return (
        s.release?.id === id &&
        (!s.update || s.update.state === 'done') &&
        s.machines.every((m: Json) => m.client.state === 'online' && m.client.release === id) &&
        [host, elsewhere].every((root) => currentRelease(root) === id && !readTrial(root, 'client')) &&
        !readTrial(host, 'server')
      );
    } catch {
      return false;
    }
  };
  // How the record of the latest update in the state directory of the control plane says that it went, null without one.
  const recorded = () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(host, 'state', 'update.json'), 'utf8')).state;
    } catch {
      return null;
    }
  };
  const update = async (body: object) => {
    const key = fs.readFileSync(path.join(host, 'state', 'access-key'), 'utf8').trim();
    const r = await fetch(origin + '/api/update', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    await until(all(first.id), 'everything runs the first release', 30000);
    assert.deepEqual(await update({}), { status: 200, body: { release: second.id, from: first.id } });
    // The control plane writes how the update ended into its record once the launcher passed its trial, also when nobody asks for the state.
    await until(() => recorded() === 'done', 'the record of the update says that it is done', 90000);
    await until(all(second.id), 'everything runs the latest release', 90000);
    const done = (await state()).update;
    assert.deepEqual(
      [done.release, done.from, done.state, done.machines.map((m: Json) => m.state)],
      [second.id, first.id, 'done', ['ready', 'ready']],
    );
    // The asset came from GitHub's storage once, for the control plane: the machine elsewhere fetched it from the control plane.
    assert.equal(github.requests.filter((r) => r.url === `/objects/norn-${second.id}.tar.gz`).length, 1);
    // The owner rolls back with norn on the host of the control plane, which follows the update to its end. It is the norn command that the
    // client of the host keeps on its PATH, as the owner runs it.
    const rollback = await spawned(path.join(home, '.local', 'bin', 'norn'), ['update', '--to', first.id], {
      ...outside,
      HOME: home,
      PORT: String(port),
    });
    assert.equal(rollback.status, 0, rollback.stderr);
    assert.match(
      rollback.stdout,
      new RegExp(
        `^开始更新到 ${first.id}（控制面现在运行 ${second.id}）\n控制面准备好了 ${first.id}，请 machine-a、machine-b 准备\n`,
      ),
    );
    assert.match(
      rollback.stdout,
      new RegExp(`控制面已运行 ${first.id}\nmachine-a：已运行 ${first.id}\nmachine-b：已运行 ${first.id}\n$`),
    );
    await until(all(first.id), 'everything is back on the first release', 90000);
    for (const root of [host, elsewhere]) assert.deepEqual(failedReleases(root, 'client'), []);
    assert.deepEqual(failedReleases(host, 'server'), []);
  } catch (e) {
    for (const s of services) console.error(s.log());
    throw e;
  } finally {
    await Promise.all(services.map((s) => s.stop()));
    github.close();
    for (const done of [repo.remove, npm.remove]) done();
    for (const dir of [out, home, elsewhereHome, host, elsewhere]) removeDir(dir);
  }
});
