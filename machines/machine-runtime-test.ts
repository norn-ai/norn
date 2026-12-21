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
  removeDir,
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
test('a client that a test starts without a HOME runs in a temporary home of its own, removed once it exits, and without the CLAUDE_CONFIG_DIR and CODEX_HOME of the test: the control plane writes and prunes under ~/ of a client, and the home of the developer holds the skill store of the client of this machine, which the agents here link to', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-home-'));
  // A herdr that records the variables it runs with.
  const program = fakeHerdrProgram(dir);
  program.answer([], { result: { type: 'session_snapshot', snapshot: emptySession } });
  const f = await machineFixture({ herdr: program.bin });
  let home = '';
  try {
    await f.call(f.m, 'networkAgents', {});
    const seen = program.calls().at(-1)!;
    home = seen.env.HOME;
    assert.notEqual(home, os.homedir());
    assert.ok(home.includes('bridge-client-home'));
    assert.ok(fs.statSync(home).isDirectory());
    assert.deepEqual([seen.env.CLAUDE_CONFIG_DIR, seen.env.CODEX_HOME], [undefined, undefined]);
  } finally {
    await f.close();
    removeDir(dir);
  }
  assert.equal(fs.existsSync(home), false);
});
test('a command that runs past the timeout the control plane gave it is killed by the client with the processes it started, and the request fails as timed out; the control plane waits for an answer a little longer than that timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-timeout-')),
    f = await machineFixture({ herdr: hanging(dir) });
  try {
    const started = Date.now();
    await assert.rejects(
      f.call(f.m, 'networkAgents', {}, { timeoutMs: 500 }),
      (e: Thrown) => e.timedOut === true && e.message === 'herdr 在 0.5 秒内没有结束，已终止',
    );
    assert.ok(Date.now() - started < 3000);
    const pids = ['pid', 'child'].map((n) => Number(fs.readFileSync(path.join(dir, n), 'utf8')));
    await until(() => pids.every(gone), 'the command and its child are gone');
  } finally {
    await f.close();
    removeDir(dir);
  }
  // A client that never answers: the request carries its timeout, and the control plane gives up graceMs after it.
  const g = await clientsFixture({ graceMs: 300 });
  try {
    const ws = await dial(g.url, g.token),
      got: ClientApi['processes']['params'][] = [],
      interrupts: unknown[] = [];
    await link<ClientApi, ControlApi>(ws, {
      ping: () => ({}),
      interrupt: (params) => {
        interrupts.push(params);
        return {};
      },
      processes: (params) => {
        got.push(params);
        return new Promise(() => {});
      },
    }).call('hello', { protocol, host: 'h', services: [], runtime: 'herdr', release: null, failedReleases: [] });
    const started = Date.now();
    await assert.rejects(
      g.clients.call(g.store.data.machines[0], 'processes', {}, { timeoutMs: 200 }),
      (e: Thrown) => e.timedOut === true && e.message === '请求超时：processes',
    );
    const waited = Date.now() - started;
    assert.ok(waited >= 450 && waited < 2000, String(waited));
    assert.deepEqual(got, [{ timeoutMs: 200 }]);
    await machineRuntime(g.clients.call.bind(g.clients)).of(g.store.data.machines[0]).interrupt('p1');
    assert.deepEqual(interrupts, [{ process: 'p1', timeoutMs: 12000 }]);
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
    await assert.rejects(f.clients.call(m, 'processes', {}), offline);
    await assert.rejects(machineRuntime((...a) => f.clients.call(...a)).processes(m), offline);
    assert.ok(Date.now() - started < 200);
    assert.equal(f.clients.online('m'), false);
  } finally {
    f.close();
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-drop-')),
    g = await machineFixture({ herdr: hanging(dir) });
  try {
    const pending = g.call(g.m, 'networkAgents', {}, { timeoutMs: 1500 });
    await until(() => fs.existsSync(path.join(dir, 'pid')), 'the command runs');
    g.clients.drop('m', '测试断开');
    await assert.rejects(pending, /连接已断开/);
    const pids = ['pid', 'child'].map((n) => Number(fs.readFileSync(path.join(dir, n), 'utf8')));
    await until(() => pids.every(gone), 'the command and its child are gone', 5000);
  } finally {
    await g.close();
    removeDir(dir);
  }
});

function hanging(dir: string) {
  const program = fakeHerdrProgram(dir);
  program.answer(['agent', 'list'], { hang: true });
  return program.bin;
}
