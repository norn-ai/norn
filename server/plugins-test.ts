import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Settings } from '../settings/settings.ts';
import { Store } from './storage.ts';
import { Plugins } from './plugins.ts';
import { until, removeDir } from '../testing/fixtures.ts';
import type { PluginManifest, PluginActions } from './plugin-api.ts';

function pack(name: string, code: string, fields: Partial<PluginManifest> = {}) {
  const manifest: PluginManifest = {
    apiVersion: 1,
    name,
    entry: 'index.mjs',
    commands: [name],
    events: ['topic.opened'],
    ...fields,
  };
  return {
    name,
    files: {
      'plugin.json': Buffer.from(JSON.stringify(manifest)).toString('base64'),
      'index.mjs': Buffer.from(code).toString('base64'),
    },
  };
}
const echo = `export default async () => {
  const seen=[];
  return {
    async event(e){seen.push(e)},
    async command({argv}){return {exitCode:0,text:'ok', result:{seen,argv}}},
    async note(){return {note:'extra'}},
    async http(request){return {status:201,body:request}}
  }
}`;
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-'));
  const settings = new Settings(path.join(dir, 'tasks.db'), { own: [], log() {} });
  const alerts: string[] = [];
  const api: PluginActions['api'] = async () => ({ status: 200, body: {} });
  let host: Plugins;
  let store: Store;
  function open() {
    store = new Store(dir);
    host = new Plugins({
      store,
      settings,
      actions: () => ({
        api,
        send: async () => {
          throw Error();
        },
        withdraw: async () => [],
      }),
      disable: async () => {},
      alert: (message) => alerts.push(message),
      eventMs: 400,
    });
    return host.start();
  }
  t.after(async () => {
    await host.stop();
    settings.close();
    removeDir(dir);
  });
  return {
    open,
    get host() {
      return host;
    },
    get store() {
      return store;
    },
    settings,
    alerts,
    dir,
    publish(topicId: string) {
      store.stage({ type: 'topic.opened', topicId, at: 1 });
      store.save();
    },
    async read(name = 'echo') {
      const reply = await host.command({ name, argv: ['--help'], caller: null });
      if (reply.exitCode) throw Error(reply.text);
      return reply.result as any;
    },
  };
}
test('restart after the state rename recovers the outstanding event exactly once in the journal', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  const cut = t.mock.method(f.host.journal, 'transfer', () => {
    throw Error('cut');
  });
  assert.throws(() => f.publish('child'), /cut/);
  cut.mock.restore();
  await f.host.stop();
  await f.open();
  assert.deepEqual(
    (await f.read()).seen.map((e: any) => e.topicId),
    ['child'],
  );
  await f.host.stop();
  await f.open();
  assert.deepEqual((await f.read()).seen, []);
});
test('restart after handling but before acknowledgement replays the same cursor', async (t) => {
  const f = fixture(t);
  await f.open();
  const file = path.join(f.dir, 'seen');
  await f.host.install(
    pack(
      'echo',
      `import fs from 'node:fs';
    ${echo.replace(
      'seen.push(e)',
      `seen.push(e); if(!fs.existsSync(${JSON.stringify(file)})){
      fs.writeFileSync(${JSON.stringify(file)},String(e.cursor)); await new Promise(()=>{});
    }`,
    )}`,
    ),
  );
  f.publish('a');
  await until(() => fs.existsSync(file), 'external effect');
  await f.host.stop();
  await f.open();
  assert.equal((await f.read()).seen[0].cursor, Number(fs.readFileSync(file)));
});
test('first command sees topic.opened and repeated flags in original order', async (t) => {
  const f = fixture(t);
  await f.open();
  await f.host.install(pack('echo', echo));
  f.publish('child');
  const { seen, argv } = await f.read();
  assert.equal(seen[0].topicId, 'child');
  assert.deepEqual(argv, ['--help']);
});
for (const [name, fail] of [
  ['crash', 'process.exit(1)'],
  ['loop', 'for (;;) {}'],
  ['throw', "throw Error('bad')"],
]) {
  test(name + ' in an event leaves other plugins responsive and skips only after five failures', async (t) => {
    const f = fixture(t);
    await f.open();
    const file = JSON.stringify(path.join(f.dir, 'attempts'));
    await f.host.install(
      pack(
        'bad',
        `import fs from 'node:fs';${echo.replace('seen.push(e)', `if(e.topicId==='bad'){fs.appendFileSync(${file},'x');${fail}} else seen.push(e)`)}`,
      ),
    );
    await f.host.install(pack('echo', echo));
    f.publish('bad');
    f.publish('good');
    assert.equal((await f.read()).seen.length, 2);
    await until(() => f.alerts.length > 0, 'owner notified', 15000);
    assert.equal(fs.readFileSync(JSON.parse(file), 'utf8'), 'xxxxx');
    await until(() => f.host.list().find((p) => p.manifest.name === 'bad')?.running, 'restart');
    assert.equal((await f.read('bad')).seen.at(-1).topicId, 'good');
  });
}
test('a broken upgrade rejects concurrent commands and restores the old package and routes', async (t) => {
  const f = fixture(t);
  await f.open();
  const original = pack('echo', echo, { http: [{ prefix: 'example', auth: 'bearer' }] });
  await f.host.install(original);
  const changed = f.host.install(pack('echo', "throw Error('startup')"));
  await assert.rejects(f.read());
  await assert.rejects(changed);
  assert.deepEqual(f.host.read('echo'), original);
  assert.equal((await f.host.http({ method: 'GET', path: '/api/example/test?q=1' })).status, 201);
  assert.deepEqual((await f.read()).argv, ['--help']);
  assert.ok(f.alerts.length);
});
test('disabling removes notes, commands and HTTP service without deleting the package', async (t) => {
  const f = fixture(t);
  await f.open();
  const original = pack('echo', echo, { http: [{ prefix: 'example', auth: 'bearer' }] });
  await f.host.install(original);
  const note = { when: 'turn' as const, topicId: 'a', session: 'a', text: 'hello', openedByOwner: true };
  assert.equal(await f.host.note(note), 'extra');
  f.settings.set('plugin-echo', 'off', 'test');
  assert.equal(await f.host.note(note), undefined);
  await assert.rejects(f.read());
  assert.equal((await f.host.http({ method: 'GET', path: '/api/example' })).status, 503);
  assert.deepEqual(f.host.read('echo'), original);
});

test('an entry can read the local API before registering its handlers', async (t) => {
  const f = fixture(t);
  await f.open();
  const code = echo.replace(
    'async () => {',
    `async ({actions})=>{
    const response=await actions.api({method:'GET',path:'/api/settings'});
    if(response.status!==200)throw Error('no settings');`,
  );
  assert.equal((await f.host.install(pack('echo', code))).running, true);
});

test('an upgrade while disabled stays stopped and falls back on first activation', async (t) => {
  const f = fixture(t);
  await f.open();
  const first = pack('echo', echo);
  await f.host.install(first);
  f.settings.set('plugin-echo', 'off', 'test');
  const changed = await f.host.install(pack('echo', "throw Error('broken')"));
  assert.equal(changed.running, false);
  f.settings.set('plugin-echo', 'on', 'test');
  await until(() => f.alerts.length > 0, 'upgrade reported');
  assert.deepEqual(f.host.read('echo'), first);
  assert.deepEqual((await f.read()).seen, []);
});

test('unsupported interfaces and conflicting names cannot displace a working package', async (t) => {
  const f = fixture(t);
  await f.open();
  const first = pack('echo', echo, { http: [{ prefix: 'items', auth: 'authorized' }] });
  await f.host.install(first);
  for (const other of [
    pack('echo', echo, { apiVersion: 2 as 1 }),
    pack('other', echo, { commands: ['task'] }),
    pack('other', echo, { commands: ['echo'] }),
    pack('other', echo, { http: [{ prefix: 'items/new', auth: 'bearer' }] }),
    pack('other', echo, { http: [{ prefix: 'topics', auth: 'authorized' }] }),
  ])
    await assert.rejects(f.host.install(other));
  assert.deepEqual(f.host.read('echo'), first);
  assert.deepEqual((await f.read()).seen, []);
});
