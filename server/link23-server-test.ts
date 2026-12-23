import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agent, journalServer } from '../runtimes/herdr/fake-herdr-events.ts';
import {
  assert,
  bridgeClient,
  bridgeServer,
  bridgeDir,
  configFile,
  freePort,
  later,
  until,
  removeDir,
} from '../testing/fixtures.ts';
import type { ClientProcess } from '../testing/fixtures.ts';

test('server and client stay idle for a minute and distinguish startup, failure, recovery, enable and disconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-e2e-')),
    state = path.join(dir, 'state'),
    trace = path.join(dir, 'trace');
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, BRIDGE_CLIENT_SOCKET: path.join(dir, 'local.sock') };
  fs.mkdirSync(state);
  fs.writeFileSync(trace, '');
  fs.writeFileSync(
    path.join(state, 'state.json'),
    JSON.stringify({ machines: [{ id: 'm', name: 'machine-a', enabled: true }] }),
  );
  const count = (name: string) =>
    fs
      .readFileSync(trace, 'utf8')
      .split('\n')
      .filter((x) => x === name).length;
  const port = await freePort();
  const server = await bridgeServer(state, port, {
    HOME: dir,
    BRIDGE_URL: '',
    LINK_TRACE: trace,
    NODE_OPTIONS: '--import=' + path.join(bridgeDir, 'testing/link23-clock.mjs'),
  });
  const herdr = await journalServer(env);
  let client: ClientProcess | undefined;
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object) =>
      (
        await fetch('http://127.0.0.1:' + port + '/api/' + p, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        })
      ).json() as Promise<any>;
    const status = async () => (await api('state')).machines[0];
    const { config } = await api('machines/token', { id: 'm' });
    const file = configFile(dir, 'client.json', config);
    assert.equal(count('machine_offline'), 1);
    herdr.state.before = (m) => (m === 'agent.events.info' ? null : undefined);
    client = bridgeClient(file, env);
    await until(() => count('fault') > 0, 'client reports the local fault', 4000);
    await until(async () => (await status()).state === 'error', 'server displays fault', 2000);
    assert.equal(count('runtime_unreachable'), 1);
    assert.equal(count('machine_offline'), 2);
    assert.equal(count('flush'), 1);
    herdr.state.before = () => undefined;
    await until(async () => (await status()).state === 'connected', 'client retries after five seconds', 8500);
    assert.equal(count('snapshot'), 1);
    assert.equal(count('recover'), 1);
    assert.equal(count('flush'), 2);
    await api('machines/disconnect', { id: 'm' });
    assert.equal((await status()).state, 'disabled');
    await api('machines/connect', { id: 'm' });
    await until(async () => (await status()).state === 'connected' && count('recover') === 2, 'reenabled');
    assert.equal(count('flush'), 4);
    client.kill();
    await client.exited;
    await until(() => count('machine_offline') === 4, 'current generation left', 2000);
    herdr.state.agents.push(agent(1));
    client = bridgeClient(file, {
      ...env,
      LINK_TRACE: trace,
      NODE_OPTIONS: '--import=' + path.join(bridgeDir, 'testing/link23-client-clock.mjs'),
    });
    await until(() => count('snapshot') === 2, 'fresh snapshot', 3000);
    await until(
      async () => {
        const s = await status();
        return s.state === 'connecting' && s.agents?.length === 1;
      },
      'initial snapshot',
      1000,
    );
    await until(async () => (await status()).state === 'connected', 'recovered', 2000);
    const info = () => herdr.api.requests.filter((x) => x.method === 'agent.events.info').length;
    const before = info(),
      lists = count('processes');
    server.kill('SIGUSR2');
    await until(() => count('minute') === 1, 'control plane minute');
    for (let i = 1; i <= 3; i++) {
      const reads = count('runtimeEvents');
      client.kill('SIGUSR2');
      await until(() => count('tick') === i, 'advance client');
      if (i < 3) await until(() => count('runtimeEvents') === reads + 1, 'renew long poll', 2000);
    }
    await later(100);
    assert.equal((await status()).state, 'connected');
    assert.equal(count('processes') - lists, 0);
    assert.equal(count('networkAgents'), 0);
    assert.equal(info() - before, 0);
    assert.equal(count('snapshot'), 2);
    // The control plane that could not read the events of the machine reads them again at its next tick, and a read that comes back ends
    // the failure: no listing of the agents is needed, which herdr may answer slowly while the events of the machine come back at once.
    server.kill('SIGHUP');
    await until(() => count('almost') === 1, 'before retry');
    assert.equal((await status()).state, 'error');
    const reads = count('runtimeEvents');
    server.kill('SIGCONT');
    await until(() => count('runtimeEvents') === reads + 1, 'the tick reads the events again', 2000);
    client.kill('SIGUSR2');
    await until(async () => (await status()).state === 'connected', 'a read that comes back', 2000);
    assert.deepEqual([count('processes') - lists, count('runtime_unreachable')], [0, 1]);
    // A fault that the client reports is the client's to end: a listing of the agents that the control plane makes itself, which may get
    // through while the runtime still fails what the client asks of it, does not end it.
    const recovered = count('recover');
    server.kill('SIGWINCH');
    await until(() => count('winch') === 1, 'the client says that herdr is out of reach');
    assert.equal(count('runtime_unreachable'), 2);
    assert.equal((await status()).state, 'error');
    server.kill('SIGUSR2');
    await until(() => count('minute') === 2, 'another control plane minute');
    await later(200);
    assert.deepEqual([count('recover'), (await status()).state], [recovered, 'error']);
  } finally {
    client?.kill();
    await client?.exited;
    await server.stop();
    await herdr.api.close();
    removeDir(dir);
  }
});

// Every enabled machine whose client is not connected is paused in the session layer, which is what tells the owner of a topic that waits
// on it (see OutageNotices): the control plane pauses every machine as it starts, and pauses again each one whose client drops. A machine
// that the owner adds or enables while its client is not connected has to be paused too, or a topic that waits on it waits unheard.
test('a machine that the owner adds or enables while its client is not connected is paused at once, as every machine is when the control plane starts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-new-machine-')),
    state = path.join(dir, 'state'),
    trace = path.join(dir, 'trace');
  fs.mkdirSync(state);
  fs.writeFileSync(trace, '');
  fs.writeFileSync(path.join(state, 'state.json'), JSON.stringify({ machines: [] }));
  const count = (name: string) =>
    fs
      .readFileSync(trace, 'utf8')
      .split('\n')
      .filter((x) => x === name).length;
  const port = await freePort();
  const server = await bridgeServer(state, port, {
    HOME: dir,
    BRIDGE_URL: '',
    LINK_TRACE: trace,
    NODE_OPTIONS: '--import=' + path.join(bridgeDir, 'testing/link23-clock.mjs'),
  });
  try {
    const key = fs.readFileSync(path.join(state, 'access-key'), 'utf8').trim();
    const api = async (p: string, body?: object) =>
      (
        await fetch('http://127.0.0.1:' + port + '/api/' + p, {
          method: body ? 'POST' : 'GET',
          headers: { authorization: 'Bearer ' + key },
          body: body && JSON.stringify(body),
        })
      ).json() as Promise<any>;
    assert.equal(count('machine_offline'), 0);
    const { id } = await api('machines/save', { name: 'machine-a', enabled: true });
    assert.equal(count('machine_offline'), 1, 'the new machine is paused');
    const { id: other } = await api('machines/save', { name: 'machine-c', enabled: false });
    assert.equal(count('machine_offline'), 2, 'a disabled machine is paused as it is saved, as before');
    await api('machines/connect', { id: other });
    assert.equal(count('machine_offline'), 3, 'the machine that the owner enabled is paused');
    assert.equal(typeof id, 'string');
  } finally {
    await server.stop();
    removeDir(dir);
  }
});
