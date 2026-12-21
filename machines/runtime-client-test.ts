// Tests of runtime-client.ts (see package.json): the runtime entry of the config file, loading the runtime module, and the link methods
// that answer through it; run with node --test. Nothing here runs herdr or touches the real home directory.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRuntime, parseRuntime, runtimeMethods } from './runtime-client.ts';
import type { Runtime, RuntimeContext } from './runtime.ts';

const file = '/etc/bridge/client.json';
const context: RuntimeContext = { env: {}, log: () => {} };
type Thrown = Error & { code?: string };

function networkMethods(network?: Runtime['network']) {
  return runtimeMethods(
    {
      network,
      name: 'fake',
      fields: [],
      open: async () => {
        throw Error();
      },
    },
    () => {
      throw Error();
    },
    new AbortController().signal,
  );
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
const operations = 'open: async () => {}, fields:[]';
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
  assert.deepEqual(defaults.fields, ['HERDR_PANE_ID', 'HERDR_SESSION']);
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
  await refused(runtimeSource(operations.replace('open: async () => {},', '')), /缺少 open 方法/);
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
  const methods = networkMethods(network);
  assert.deepEqual(await methods.networkAgents({ timeoutMs: 600 }), { agents: [{ pane_id: 'w1:p1' }] });
  const request = { id: 'r', method: 'agent.get', params: {} };
  assert.deepEqual(await methods.runRequest({ request, timeoutMs: 700 }), {
    response: { id: 'r', result: { type: 'ok' } },
  });
  const notice = { pane_id: 'w1:p1', agent: 'claude', call_id: 7, text: 'done' };
  await assert.rejects(
    async () => methods.deliverNotice({ notice, timeoutMs: 800 }),
    (e: Thrown) => e.code === 'runtime_unreachable',
  );
  assert.deepEqual(calls, [
    ['agents', { timeoutMs: 600 }],
    ['run', { request, timeoutMs: 700 }],
    ['deliver', { notice, timeoutMs: 800 }],
  ]);
  const without = networkMethods();
  await assert.rejects(
    async () => without.networkAgents({}),
    (e: Thrown) => e.code === 'runtime_refused',
  );
  await assert.rejects(
    async () => without.runRequest({ request }),
    (e: Thrown) => e.code === 'runtime_refused',
  );
  await assert.rejects(
    async () => without.deliverNotice({ notice }),
    (e: Thrown) => e.code === 'runtime_refused',
  );
});
