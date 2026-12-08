import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { link, protocol } from './link.ts';
import type { ControlApi } from './link.ts';
import { machineRuntime } from './machine-runtime.ts';
import { fakeHerdrProgram } from '../runtimes/herdr/fake-herdr-program.ts';
import type { ClientApi } from './link.ts';
import {
  assert,
  clientsFixture,
  dial,
  emptySession,
  machineFixture,
  scriptedHerdr,
  type Thrown,
  until,
} from '../testing/fixtures.ts';
// Whether no process has id pid any more.
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
};
test('the runtime operations of the control plane run on the machine through the runtime of its client, which keeps the codes of the runtime and the timeout of each call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-')),
    home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const program = scriptedHerdr(dir),
    f = await machineFixture({ herdr: program.bin, env: { HOME: home } }),
    m = f.m;
  try {
    assert.deepEqual(await f.runtime.list(m), []);
    assert.deepEqual(program.calls().at(-1)!.args, ['--session', 'default', 'api', 'snapshot']);
    await assert.rejects(
      f.runtime.prompt(m, 'w1:p1', 'hi'),
      (e: Thrown) => e.code === 'agent_blocked' && e.message === 'agent w1:p1 is blocked',
    );
    // The interrupt takes 0.3 s: it fails under the timeout that the call carries and succeeds above it.
    await assert.rejects(
      f.call(m, 'agentInterrupt', { agent: 'w1:p1' }, { timeoutMs: 100 }),
      (e: Thrown) => e.timedOut === true && e.message === 'herdr 在 0.1 秒内没有结束，已终止',
    );
    await f.call(m, 'agentInterrupt', { agent: 'w1:p1' }, { timeoutMs: 5000 });
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
});
test('a client that a test starts without a HOME runs in a temporary home of its own, removed once it exits, and without the CLAUDE_CONFIG_DIR and CODEX_HOME of the test: the control plane writes and prunes under ~/ of a client, and the home of the developer holds the skill store of the client of this machine, which the agents here link to', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-home-'));
  // A herdr that records the variables it runs with.
  const program = fakeHerdrProgram(dir);
  program.answer([], { result: { type: 'session_snapshot', snapshot: emptySession } });
  const f = await machineFixture({ herdr: program.bin });
  let home = '';
  try {
    await f.runtime.list(f.m);
    const seen = program.calls().at(-1)!;
    home = seen.env.HOME;
    assert.notEqual(home, os.homedir());
    assert.ok(home.includes('bridge-client-home'));
    assert.ok(fs.statSync(home).isDirectory());
    assert.deepEqual([seen.env.CLAUDE_CONFIG_DIR, seen.env.CODEX_HOME], [undefined, undefined]);
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
  assert.equal(fs.existsSync(home), false);
});
test('a command that runs past the timeout the control plane gave it is killed by the client with the processes it started, and the request fails as timed out; the control plane waits for an answer a little longer than that timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-timeout-')),
    f = await machineFixture({ herdr: scriptedHerdr(dir).bin });
  try {
    const started = Date.now();
    await assert.rejects(
      f.call(f.m, 'agentPrompt', { agent: 'w2:p1', text: 'hi' }, { timeoutMs: 500 }),
      (e: Thrown) => e.timedOut === true && e.message === 'herdr 在 0.5 秒内没有结束，已终止',
    );
    assert.ok(Date.now() - started < 3000);
    const pids = ['pid', 'child'].map((n) => Number(fs.readFileSync(path.join(dir, n), 'utf8')));
    await until(() => pids.every(gone), 'the command and its child are gone');
  } finally {
    await f.close();
    fs.rmSync(dir, { recursive: true });
  }
  // A client that never answers: the request carries its timeout, and the control plane gives up graceMs after it.
  const g = await clientsFixture({ graceMs: 300 });
  try {
    const ws = await dial(g.url, g.token),
      got: ClientApi['agentList']['params'][] = [];
    await link<ClientApi, ControlApi>(ws, {
      ping: () => ({}),
      agentList: (params) => {
        got.push(params);
        return new Promise(() => {});
      },
    }).call('hello', { protocol, host: 'h', services: [], runtime: 'herdr', release: null, failedReleases: [] });
    const started = Date.now();
    await assert.rejects(
      g.clients.call(g.store.data.machines[0], 'agentList', {}, { timeoutMs: 200 }),
      (e: Thrown) => e.timedOut === true && e.message === '请求超时：agentList',
    );
    const waited = Date.now() - started;
    assert.ok(waited >= 450 && waited < 2000, String(waited));
    assert.deepEqual(got, [{ timeoutMs: 200 }]);
    ws.close();
    await until(() => !g.clients.online('m'), 'the client is gone');
  } finally {
    g.close();
  }
});
test('a request for a machine whose client is not in fails at once and says that the machine is offline; one whose connection ends before the answer fails then, and the client still ends the command at its timeout', async () => {
  const f = await clientsFixture(),
    m = f.store.data.machines[0];
  try {
    const started = Date.now(),
      offline = (e: Thrown) =>
        e.code === 'client_offline' && e.message === '机器 machine-b 离线：它的 Bridge 客户端没有连上';
    await assert.rejects(f.clients.call(m, 'agentList', {}), offline);
    await assert.rejects(machineRuntime((...a) => f.clients.call(...a)).list(m), offline);
    assert.ok(Date.now() - started < 200);
    assert.equal(f.clients.online('m'), false);
  } finally {
    f.close();
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-drop-')),
    g = await machineFixture({ herdr: scriptedHerdr(dir).bin });
  try {
    const pending = g.call(g.m, 'agentPrompt', { agent: 'w2:p1', text: 'hi' }, { timeoutMs: 1500 });
    await until(() => fs.existsSync(path.join(dir, 'pid')), 'the command runs');
    g.clients.drop('m', '测试断开');
    await assert.rejects(pending, /连接已断开/);
    const pids = ['pid', 'child'].map((n) => Number(fs.readFileSync(path.join(dir, n), 'utf8')));
    await until(() => pids.every(gone), 'the command and its child are gone', 5000);
  } finally {
    await g.close();
    fs.rmSync(dir, { recursive: true });
  }
});
