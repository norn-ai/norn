// Tests of runtime-client.ts (see package.json): the runtime entry of the config file, loading the runtime module, and the link methods
// that answer through it; run with node --test. Nothing here runs herdr or touches the real home directory.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime, parseRuntime, runtimeMethods } from './runtime-client.ts';
import type { AgentState, Runtime, RuntimeContext } from './runtime.ts';

const file = '/etc/bridge/client.json';
const context: RuntimeContext = { env: {}, log: () => {} };
type Thrown = Error & { code?: string };

const state: AgentState = { ref: 'a1', status: 'idle', claimed: true, requestIds: [], stateSeq: 3 };

// A runtime whose operations record what they were asked, and answer fixed things.
function fakeRuntime(extra: Partial<Runtime> = {}) {
  const calls: [string, unknown][] = [];
  const record =
    <R>(name: string, result: R) =>
    async (params?: unknown) => {
      calls.push([name, params]);
      return result;
    };
  const runtime: Runtime = {
    name: 'fake-runtime',
    start: record('start', 'a1'),
    list: record('list', [{ ...state, labels: ['工作区'] }]),
    prompt: record('prompt', state),
    replies: record('replies', [{ seq: 4, text: '好了', truncated: false }]),
    toolCalls: record('toolCalls', [
      { seq: 5, callId: 'c1', phase: 'start' as const, toolName: 'Bash', failed: false },
    ]),
    requests: record('requests', []),
    answer: record('answer', undefined),
    interrupt: record('interrupt', undefined),
    close: record('close', undefined),
    claim: record('claim', undefined),
    release: record('release', undefined),
    caller: () => ({ agent: 'a1' }),
    ...extra,
  };
  return { runtime, calls };
}

// A module file in a new directory that goes when the test ends, with source as its text.
function moduleFile(t: TestContext, source: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const module = path.join(dir, 'runtime.mjs');
  fs.writeFileSync(module, source);
  return { dir, module };
}
const runtimeSource = (body: string) => `export default (settings) => ({ name: 'module-runtime', ${body} });`;
const operations = `
  start: async () => 'a', list: async () => [], prompt: async () => ({}), replies: async () => [], toolCalls: async () => [],
  requests: async () => [], answer: async () => {}, interrupt: async () => {}, close: async () => {}, claim: async () => {},
  release: async () => {}, caller: () => ({ reason: 'none' })`;

test('the runtime entry may be left out, and takes a module, settings or both; the module is an absolute path or one under the home directory', () => {
  assert.deepEqual(parseRuntime(file, {}), {});
  assert.deepEqual(parseRuntime(file, { settings: { bin: '/opt/herdr' } }), { settings: { bin: '/opt/herdr' } });
  assert.deepEqual(parseRuntime(file, { module: '~/runtime.ts', settings: {} }), {
    module: '~/runtime.ts',
    settings: {},
  });
  for (const [entry, message] of [
    ['runtime.ts', `配置文件 ${file} 的 runtime 必须是 {"module": 模块文件的路径, "settings": {…}}，两项都可以不写`],
    [null, `配置文件 ${file} 的 runtime 必须是 {"module": 模块文件的路径, "settings": {…}}，两项都可以不写`],
    [{ module: 'runtime.ts' }, `配置文件 ${file} 的 runtime.module 必须是模块文件的绝对路径或 ~/ 开头的路径`],
    [{ module: 7 }, `配置文件 ${file} 的 runtime.module 必须是模块文件的绝对路径或 ~/ 开头的路径`],
    [{ settings: 'x' }, `配置文件 ${file} 的 runtime.settings 必须是对象`],
  ] as [unknown, string][])
    assert.throws(() => parseRuntime(file, entry), { message }, JSON.stringify(entry));
});

test('without a module the runtime is the herdr module, with the settings of the entry or its defaults', async () => {
  const defaults = await loadRuntime(undefined, context);
  assert.equal(defaults.name, 'herdr');
  assert.equal(typeof defaults.network?.join, 'function');
  assert.deepEqual(defaults.caller({ HERDR_PANE_ID: 'w1:p1' }), { agent: 'w1:p1' });
  const named = await loadRuntime({ settings: { session: 'work' } }, context);
  assert.deepEqual(named.caller({ HERDR_PANE_ID: 'w1:p1', HERDR_SESSION: 'work' }), { agent: 'w1:p1' });
  assert.ok('reason' in named.caller({ HERDR_PANE_ID: 'w1:p1' }));
  await assert.rejects(loadRuntime({ settings: { bin: 'herdr' } }, context), {
    message: /没能加载运行时的模块 （自带的 herdr）：herdr 运行时的 settings.bin 必须是/,
  });
});

test('the module of the entry makes the runtime from its settings and what the client gives it; a ~/ path is under the home directory', async (t) => {
  const { dir, module } = moduleFile(
    t,
    `export default (settings, context) => ({ name: settings.name, log: context.log, ${operations} });`,
  );
  const lines: string[] = [];
  const runtime = await loadRuntime({ module, settings: { name: 'mine' } }, { env: {}, log: (l) => lines.push(l) });
  assert.equal(runtime.name, 'mine');
  (runtime as unknown as { log: (l: string) => void }).log('hello');
  assert.deepEqual(lines, ['hello']);
  const home = await loadRuntime({ module: '~/runtime.mjs', settings: { name: 'at-home' } }, context, dir);
  assert.equal(home.name, 'at-home');
});

test('a module that cannot make a runtime is refused with a reason that names it: no function, a failure, a bad name, a missing operation', async (t) => {
  const refused = async (source: string, reason: RegExp) => {
    const { module } = moduleFile(t, source);
    await assert.rejects(loadRuntime({ module, settings: {} }, context), (e: Thrown) => {
      assert.ok(e.message.startsWith(`没能加载运行时的模块 ${module}：`), e.message);
      assert.match(e.message, reason);
      return true;
    });
  };
  await refused('export default 3;', /默认导出必须是创建运行时的函数/);
  await refused('export default () => { throw Error("boom"); };', /boom/);
  await refused('export default () => ({});', /缺少 name/);
  await refused(runtimeSource(`${operations}`).replace('module-runtime', 'Bad Name'), /运行时名 Bad Name 不合法/);
  await refused(runtimeSource(operations.replace('claim: async () => {},', '')), /缺少 claim 方法/);
  await refused(
    runtimeSource(`${operations}, network: { join() {}, leave() {}, run() {} }`),
    /network 缺少 deliver 方法/,
  );
  await refused(
    runtimeSource(`${operations}, network: { join() {}, leave() {}, run() {}, deliver() {} }`),
    /network 缺少 agents 方法/,
  );
  await assert.rejects(loadRuntime({ module: path.join(os.tmpdir(), 'gone-runtime.mjs') }, context), {
    message: /没能加载运行时的模块 .*gone-runtime\.mjs：/,
  });
});

test('each link method reaches its operation of the runtime with the params it was given, and lists come back under their names', async () => {
  const { runtime, calls } = fakeRuntime();
  const methods = runtimeMethods(runtime);
  const start = {
    kind: 'claude' as const,
    name: 'n',
    cwd: '~/x',
    group: 'g',
    title: 't',
    command: ['claude'],
    timeoutMs: 90000,
  };
  assert.deepEqual(await methods.agentStart(start), { agent: 'a1' });
  assert.deepEqual(await methods.agentList({ timeoutMs: 5 }), { agents: [{ ...state, labels: ['工作区'] }] });
  assert.deepEqual(await methods.agentPrompt({ agent: 'a1', text: '你好' }), state);
  assert.deepEqual(await methods.agentReplies({ agent: 'a1', after: 3 }), {
    replies: [{ seq: 4, text: '好了', truncated: false }],
  });
  assert.deepEqual(await methods.agentToolCalls({ agent: 'a1' }), {
    toolCalls: [{ seq: 5, callId: 'c1', phase: 'start', toolName: 'Bash', failed: false }],
  });
  assert.deepEqual(await methods.agentRequests({ agent: 'a1' }), { requests: [] });
  const answer = { decision: 'allow' as const };
  assert.deepEqual(await methods.agentAnswer({ agent: 'a1', request: 2, answer }), {});
  assert.deepEqual(await methods.agentInterrupt({ agent: 'a1' }), {});
  assert.deepEqual(await methods.agentClose({ agent: 'a1' }), {});
  assert.deepEqual(await methods.agentClaim({ agent: 'a1' }), {});
  assert.deepEqual(await methods.agentRelease({ agent: 'a1' }), {});
  assert.deepEqual(calls, [
    ['start', start],
    ['list', { timeoutMs: 5 }],
    ['prompt', { agent: 'a1', text: '你好' }],
    ['replies', { agent: 'a1', after: 3 }],
    ['toolCalls', { agent: 'a1' }],
    ['requests', { agent: 'a1' }],
    ['answer', { agent: 'a1', request: 2, answer }],
    ['interrupt', { agent: 'a1' }],
    ['close', { agent: 'a1' }],
    ['claim', { agent: 'a1' }],
    ['release', { agent: 'a1' }],
  ]);
});

test('the error of an operation reaches the control plane with its code, whichever operation failed', async () => {
  const failing = (code: string) => async () => {
    throw Object.assign(Error('出错了'), { code });
  };
  const { runtime } = fakeRuntime({
    start: failing('agent_not_ready'),
    prompt: failing('agent_blocked'),
    answer: failing('request_not_found'),
    claim: failing('agent_not_found'),
    list: failing('runtime_unreachable'),
  });
  const methods = runtimeMethods(runtime);
  const params = { agent: 'a1' };
  const rejection = (code: string) => (e: Thrown) => e.code === code && e.message === '出错了';
  await assert.rejects(
    async () => methods.agentStart({ kind: 'codex', name: 'n', cwd: '/x', group: 'g', title: 't', command: [] }),
    rejection('agent_not_ready'),
  );
  await assert.rejects(async () => methods.agentPrompt({ ...params, text: 'x' }), rejection('agent_blocked'));
  await assert.rejects(
    async () => methods.agentAnswer({ ...params, request: 1, answer: { decision: 'deny' } }),
    rejection('request_not_found'),
  );
  await assert.rejects(async () => methods.agentClaim(params), rejection('agent_not_found'));
  await assert.rejects(async () => methods.agentList({}), rejection('runtime_unreachable'));
});

test('networkAgents, runRequest and deliverNotice go through the network of the runtime and resolve to what it answers; a runtime without one refuses them', async () => {
  const calls: unknown[] = [];
  const network = {
    join: () => {},
    leave: () => {},
    agents: async (params: object) => {
      calls.push(['agents', params]);
      return [{ pane_id: 'w1:p1' }];
    },
    run: async (params: object) => {
      calls.push(['run', params]);
      return { id: 'r', result: { type: 'ok' } };
    },
    deliver: async (params: object) => {
      calls.push(['deliver', params]);
      throw Object.assign(Error('连不上'), { code: 'runtime_unreachable' });
    },
  };
  const methods = runtimeMethods(fakeRuntime({ network }).runtime);
  assert.deepEqual(await methods.networkAgents({ timeoutMs: 600 }), { agents: [{ pane_id: 'w1:p1' }] });
  const request = { id: 'r', method: 'agent.get', params: {} };
  assert.deepEqual(await methods.runRequest({ session: 'ignored', request, timeoutMs: 700 }), {
    response: { id: 'r', result: { type: 'ok' } },
  });
  const notice = { pane_id: 'w1:p1', agent: 'claude', call_id: 7, text: 'done' };
  await assert.rejects(
    async () => methods.deliverNotice({ session: 'ignored', notice, timeoutMs: 800 }),
    (e: Thrown) => e.code === 'runtime_unreachable',
  );
  assert.deepEqual(calls, [
    ['agents', { timeoutMs: 600 }],
    ['run', { request, timeoutMs: 700 }],
    ['deliver', { notice, timeoutMs: 800 }],
  ]);
  const without = runtimeMethods(fakeRuntime().runtime);
  await assert.rejects(
    async () => without.networkAgents({}),
    (e: Thrown) => e.code === 'runtime_refused',
  );
  await assert.rejects(
    async () => without.runRequest({ session: 'default', request }),
    (e: Thrown) => e.code === 'runtime_refused',
  );
  await assert.rejects(
    async () => without.deliverNotice({ session: 'default', notice }),
    (e: Thrown) => e.code === 'runtime_refused',
  );
});
